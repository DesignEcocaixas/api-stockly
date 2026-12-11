const express = require('express');
const { stocklyPool } = require('../config/db');
const nodemailer = require('nodemailer');
const { agendarTreinoLeila } = require('../services/leilaTrainer');

const router = express.Router();

const ehMultiploMeio = (n) =>
  Number.isFinite(n) && n >= 0 && Math.abs(n * 2 - Math.round(n * 2)) < 1e-6;

// Listar pedidos (com filtros de mês, fornecedor, status, categoria)
router.get('/', async (req, res) => {
  try {
    const { status, fornecedor_id, categoria_id, mes } = req.query;
    const where = [];
    const params = [];

    if (status) { where.push('p.status = ?'); params.push(status); }
    if (fornecedor_id) { where.push('p.fornecedor_id = ?'); params.push(fornecedor_id); }
    if (categoria_id) { where.push('p.categoria_id = ?'); params.push(categoria_id); }
    if (mes) { where.push("DATE_FORMAT(p.data_pedido, '%Y-%m') = ?"); params.push(mes); }

    const [pedidos] = await stocklyPool.query(`
      SELECT p.*, f.nome AS fornecedor, c.nome AS categoria, c.unidade_compra, c.unidade_estoque,
             (SELECT MAX(r.data_recebimento)
              FROM recebimentos r
              JOIN pedido_itens pi2 ON pi2.id = r.pedido_item_id
              WHERE pi2.pedido_id = p.id) AS data_entrega
      FROM pedidos_compra p
      JOIN fornecedores f ON f.id = p.fornecedor_id
      JOIN categorias_insumo c ON c.id = p.categoria_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY p.data_pedido DESC, p.id DESC
    `, params);

    if (!pedidos.length) return res.json([]);

    const ids = pedidos.map(p => p.id);
    const [itens] = await stocklyPool.query(`
      SELECT pi.*, i.modelo, i.medida, i.material, i.chapa_modelos
      FROM pedido_itens pi
      JOIN insumos i ON i.id = pi.insumo_id
      WHERE pi.pedido_id IN (?)
      ORDER BY pi.id ASC
    `, [ids]);

    const mapa = new Map(pedidos.map(p => [p.id, { ...p, itens: [] }]));
    for (const item of itens) {
      mapa.get(item.pedido_id)?.itens.push(item);
    }

    res.json(Array.from(mapa.values()));
  } catch (err) {
    console.error('Erro listar compras:', err);
    res.status(500).json({ error: 'Erro ao listar pedidos de compra.' });
  }
});

// Criar novo pedido com múltiplos itens
router.post('/', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const { fornecedor_id, categoria_id, data_pedido, previsao_entrega, observacao, itens } = req.body;
    if (!fornecedor_id || !categoria_id || !data_pedido || !Array.isArray(itens) || !itens.length) {
      return res.status(400).json({ error: 'Preencha fornecedor, categoria, data e ao menos 1 item.' });
    }

    await conn.beginTransaction();

    const [pedRes] = await conn.query(
      `INSERT INTO pedidos_compra (fornecedor_id, categoria_id, data_pedido, previsao_entrega, observacao, criado_por)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [fornecedor_id, categoria_id, data_pedido, previsao_entrega || null, observacao || null, req.user.id]
    );

    const pedidoId = pedRes.insertId;
    const codigo = `STK-${String(pedidoId).padStart(4, '0')}`;
    await conn.query('UPDATE pedidos_compra SET codigo_pedido = ? WHERE id = ?', [codigo, pedidoId]);

    for (const item of itens) {
      await conn.query(
        `INSERT INTO pedido_itens (pedido_id, insumo_id, qtd_pedida, observacao)
         VALUES (?, ?, ?, ?)`,
        [pedidoId, item.insumo_id, Number(item.qtd_pedida), item.observacao || null]
      );
    }

    await conn.commit();
    agendarTreinoLeila('novo_pedido', 3000);
    res.status(201).json({ id: pedidoId, codigo_pedido: codigo });
  } catch (err) {
    await conn.rollback();
    console.error('Erro criar pedido:', err);
    res.status(500).json({ error: 'Erro ao criar pedido de compra.' });
  } finally {
    conn.release();
  }
});

// Cancelar pedido de compra (mantém o registro no histórico)
router.patch('/:id/cancelar', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const { id } = req.params;
    const motivo = (req.body?.motivo || '').trim();

    await conn.beginTransaction();

    const [[pedido]] = await conn.query(
      'SELECT * FROM pedidos_compra WHERE id = ? FOR UPDATE',
      [id]
    );

    if (!pedido) {
      await conn.rollback();
      return res.status(404).json({ error: 'Pedido de compra não encontrado.' });
    }

    if (pedido.status === 'CANCELADO') {
      await conn.rollback();
      return res.status(400).json({ error: 'Este pedido já está cancelado.' });
    }

    if (pedido.status === 'CONCLUIDO') {
      await conn.rollback();
      return res.status(400).json({ error: 'Não é possível cancelar um pedido já concluído.' });
    }

    const novaObs = motivo
      ? [pedido.observacao, `Cancelado por ${req.user.nome}: ${motivo}`].filter(Boolean).join(' | ')
      : pedido.observacao;

    await conn.query(
      "UPDATE pedidos_compra SET status = 'CANCELADO', observacao = ? WHERE id = ?",
      [novaObs, id]
    );

    await conn.query(
      "UPDATE pedido_itens SET status_item = 'CANCELADO' WHERE pedido_id = ? AND status_item IN ('PENDENTE', 'PARCIAL')",
      [id]
    );

    await conn.commit();
    agendarTreinoLeila('cancelar_pedido', 3000);
    res.json({ message: 'Pedido cancelado com sucesso.' });
  } catch (err) {
    await conn.rollback();
    console.error('Erro cancelar pedido:', err);
    res.status(500).json({ error: 'Não foi possível cancelar o pedido.' });
  } finally {
    conn.release();
  }
});

// Excluir registro de compra permanentemente
router.delete('/:id', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const { id } = req.params;

    await conn.beginTransaction();

    const [[pedido]] = await conn.query(
      'SELECT id, codigo_pedido FROM pedidos_compra WHERE id = ? FOR UPDATE',
      [id]
    );

    if (!pedido) {
      await conn.rollback();
      return res.status(404).json({ error: 'Pedido de compra não encontrado.' });
    }

    await conn.query('DELETE FROM pedidos_compra WHERE id = ?', [id]);

    await conn.commit();
    agendarTreinoLeila('excluir_pedido', 3000);
    res.json({ message: `Pedido ${pedido.codigo_pedido || '#' + pedido.id} excluído permanentemente.` });
  } catch (err) {
    await conn.rollback();
    console.error('Erro excluir pedido:', err);
    res.status(500).json({ error: 'Não foi possível excluir o pedido.' });
  } finally {
    conn.release();
  }
});

// Registrar recebimento (parcial ou total) + entrada manual opcional no estoque
router.post('/itens/:itemId/recebimentos', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const { itemId } = req.params;
    const { data_recebimento, qtd_entregue, qtd_entrada_estoque, nota_fiscal, observacao, sem_saldo } = req.body;

    if (!data_recebimento || qtd_entregue === undefined) {
      return res.status(400).json({ error: 'Informe data do recebimento e quantidade entregue.' });
    }

    await conn.beginTransaction();

    const [[item]] = await conn.query(`
      SELECT pi.*, p.fornecedor_id, p.status AS status_pedido, c.unidade_estoque, c.slug AS categoria_slug
      FROM pedido_itens pi
      JOIN pedidos_compra p ON p.id = pi.pedido_id
      JOIN categorias_insumo c ON c.id = p.categoria_id
      WHERE pi.id = ? FOR UPDATE
    `, [itemId]);

    if (!item) {
      await conn.rollback();
      return res.status(404).json({ error: 'Item do pedido não encontrado.' });
    }

    if (item.status_pedido === 'CANCELADO' || item.status_item === 'CANCELADO') {
      await conn.rollback();
      return res.status(400).json({ error: 'Não é possível registrar recebimento em um pedido cancelado.' });
    }

    const qtdEntregueNum = Number(qtd_entregue);
    if (!Number.isFinite(qtdEntregueNum) || qtdEntregueNum < 0) {
      await conn.rollback();
      return res.status(400).json({ error: 'Informe uma quantidade entregue válida.' });
    }

    const entradaManual =
      qtd_entrada_estoque !== '' && qtd_entrada_estoque !== null && qtd_entrada_estoque !== undefined
        ? Number(qtd_entrada_estoque)
        : null;

    if (entradaManual !== null) {
      if (!Number.isFinite(entradaManual) || entradaManual < 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'Informe uma quantidade de entrada no estoque válida.' });
      }
      if (item.unidade_estoque === 'pallet' && !ehMultiploMeio(entradaManual)) {
        await conn.rollback();
        return res.status(400).json({
          error: 'A entrada manual de pallets deve ser múltipla de 0,5 (ex.: 0.5, 1, 1.5).'
        });
      }
    }

    const [recRes] = await conn.query(
      `INSERT INTO recebimentos
        (pedido_item_id, data_recebimento, qtd_entregue, qtd_entrada_estoque, nota_fiscal, observacao, registrado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [itemId, data_recebimento, qtdEntregueNum, entradaManual, nota_fiscal || null, observacao || null, req.user.id]
    );

    const novaQtdRecebida = Number(item.qtd_recebida) + qtdEntregueNum;
    let novoStatusItem = 'PARCIAL';
    if (sem_saldo) novoStatusItem = 'SEM_SALDO';
    else if (novaQtdRecebida >= Number(item.qtd_pedida)) novoStatusItem = 'ENTREGUE';
    else if (novaQtdRecebida <= 0) novoStatusItem = 'PENDENTE';

    await conn.query(
      'UPDATE pedido_itens SET qtd_recebida = ?, status_item = ? WHERE id = ?',
      [novaQtdRecebida, novoStatusItem, itemId]
    );

   const isChapa = item.categoria_slug === 'chapas';
    const entradaChapas = isChapa && qtdEntregueNum > 0 ? Math.round(qtdEntregueNum) : 0;
    const temEntradaSaldo = Boolean(entradaManual && entradaManual > 0);
    const temEntradaChapas = entradaChapas > 0;

    if (temEntradaSaldo || temEntradaChapas) {
      let [[saldoRow]] = await conn.query(
        'SELECT * FROM estoque_saldos WHERE insumo_id = ? AND fornecedor_id = ? FOR UPDATE',
        [item.insumo_id, item.fornecedor_id]
      );

      if (!saldoRow) {
        const [insSaldo] = await conn.query(
          'INSERT INTO estoque_saldos (insumo_id, fornecedor_id, saldo_atual, qtd_chapas, estoque_minimo, atualizado_por) VALUES (?, ?, 0, NULL, 1, ?)',
          [item.insumo_id, item.fornecedor_id, req.user.id]
        );
        saldoRow = { id: insSaldo.insertId, saldo_atual: 0, qtd_chapas: null };
      }

      const saldoAnterior = Number(saldoRow.saldo_atual);
      const saldoPosterior = temEntradaSaldo
        ? Number((saldoAnterior + entradaManual).toFixed(2))
        : saldoAnterior;

      const chapasAnterior = saldoRow.qtd_chapas !== null && saldoRow.qtd_chapas !== undefined
        ? Number(saldoRow.qtd_chapas)
        : 0;
      const chapasPosterior = temEntradaChapas
        ? chapasAnterior + entradaChapas
        : saldoRow.qtd_chapas;

      await conn.query(
        'UPDATE estoque_saldos SET saldo_atual = ?, qtd_chapas = ?, atualizado_por = ? WHERE id = ?',
        [saldoPosterior, chapasPosterior, req.user.id, saldoRow.id]
      );

      if (temEntradaSaldo) {
        const motivoParts = [
          `Recebimento pedido #${item.pedido_id}`,
          nota_fiscal ? `NF ${nota_fiscal}` : null,
          temEntradaChapas ? `+${entradaChapas} chapas` : null,
          observacao && String(observacao).trim() ? String(observacao).trim() : null
        ].filter(Boolean);

        await conn.query(
          `INSERT INTO movimentacoes_estoque
            (estoque_saldo_id, tipo, saldo_anterior, quantidade_delta, saldo_posterior, recebimento_id, motivo, usuario_id, usuario_nome)
           VALUES (?, 'ENTRADA_COMPRA', ?, ?, ?, ?, ?, ?, ?)`,
          [
            saldoRow.id, saldoAnterior, entradaManual, saldoPosterior, recRes.insertId,
            motivoParts.join(' - '),
            req.user.id, req.user.nome
          ]
        );
      }
    }

    const [itensPedido] = await conn.query(
      'SELECT status_item FROM pedido_itens WHERE pedido_id = ?',
      [item.pedido_id]
    );
    const todosFinalizados = itensPedido.every(i => ['ENTREGUE', 'SEM_SALDO', 'CANCELADO'].includes(i.status_item));
    const algumRecebido = itensPedido.some(i => ['PARCIAL', 'ENTREGUE', 'SEM_SALDO'].includes(i.status_item));
    const statusPedido = todosFinalizados ? 'CONCLUIDO' : (algumRecebido ? 'PARCIAL' : 'ABERTO');

    await conn.query('UPDATE pedidos_compra SET status = ? WHERE id = ?', [statusPedido, item.pedido_id]);

    await conn.commit();
    agendarTreinoLeila('recebimento', 2000);
    res.status(201).json({
      message: 'Recebimento registrado com sucesso.',
      status_item: novoStatusItem,
      status_pedido: statusPedido
    });
  } catch (err) {
    await conn.rollback();
    console.error('Erro registrar recebimento:', err);
    res.status(500).json({ error: 'Erro ao registrar recebimento.' });
  } finally {
    conn.release();
  }
});

// Enviar notificação do pedido por E-mail e/ou WhatsApp (com formatação e imagens)
router.post('/:id/notificar', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      enviar_email = false,
      enviar_whatsapp = false,
      email,
      assunto,
      telefone,
      mensagem_html = '',
      mensagem_whatsapp = '',
      imagens = []
    } = req.body || {};

    if (!enviar_email && !enviar_whatsapp) {
      return res.status(400).json({ error: 'Selecione ao menos um canal (WhatsApp ou E-mail).' });
    }

    const [[pedido]] = await stocklyPool.query(
      'SELECT id, codigo_pedido FROM pedidos_compra WHERE id = ?',
      [id]
    );
    if (!pedido) {
      return res.status(404).json({ error: 'Pedido de compra não encontrado.' });
    }

    const listaImgs = Array.isArray(imagens) ? imagens.slice(0, 6) : [];
    const resultado = { email: null, whatsapp: null };

    // ---------- 1. ENVIO POR E-MAIL (HTML + IMAGENS) ----------
    if (enviar_email) {
      if (!email || !String(email).includes('@')) {
        return res.status(400).json({ error: 'Informe um endereço de e-mail válido para o fornecedor.' });
      }
      if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
        return res.status(500).json({ error: 'SMTP não configurado no .env da API.' });
      }

      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 465),
        secure: String(process.env.SMTP_SECURE || 'true') === 'true',
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS
        }
      });

      const attachments = [];
      let galeriaHtml = '';

      listaImgs.forEach((img, idx) => {
        const match = String(img.dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (!match) return;
        const mime = match[1];
        const base64 = match[2];
        const ext = mime.split('/')[1].replace('jpeg', 'jpg');
        const cid = `stk-img-${Date.now()}-${idx}@stockly`;
        attachments.push({
          filename: img.nome || `anexo-${idx + 1}.${ext}`,
          content: Buffer.from(base64, 'base64'),
          contentType: mime,
          cid
        });
        galeriaHtml += `
          <div style="margin-top:12px;">
            <img src="cid:${cid}" alt="${img.nome || 'Anexo'}" style="max-width:100%;border-radius:8px;border:1px solid #e2e8f0;" />
          </div>
        `;
      });

      const htmlFinal = `
        <div style="font-family:Arial,Helvetica,sans-serif;color:#0B2545;max-width:640px;margin:0 auto;line-height:1.55;">
          <div style="background:#0B2545;color:#ffffff;padding:16px 20px;border-radius:10px 10px 0 0;border-bottom:4px solid #10B981;">
            <strong style="font-size:16px;">Stockly • Pedido de Compra ${pedido.codigo_pedido || '#' + pedido.id}</strong>
          </div>
          <div style="padding:20px;border:1px solid #e2e8f0;border-top:0;border-radius:0 0 10px 10px;background:#ffffff;font-size:14px;">
            ${mensagem_html}
            ${galeriaHtml}
            <hr style="border:0;border-top:1px solid #e2e8f0;margin:20px 0 10px;" />
            <div style="font-size:12px;color:#64748B;">
              Enviado por ${req.user?.nome || 'Equipe de Compras'} via Stockly.
            </div>
          </div>
        </div>
      `;

      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: String(email).trim(),
        subject: assunto || `Pedido de Compra ${pedido.codigo_pedido || '#' + pedido.id}`,
        html: htmlFinal,
        text: mensagem_whatsapp,
        attachments
      });

      resultado.email = { enviado: true, destino: String(email).trim() };
    }

    // ---------- 2. ENVIO POR WHATSAPP (API AUTOMÁTICA OU LINK WEB) ----------
    if (enviar_whatsapp) {
      let digitos = String(telefone || '').replace(/\D/g, '');
      if (digitos.length < 10) {
        return res.status(400).json({ error: 'Informe um número de WhatsApp válido com DDD.' });
      }
      if (digitos.length <= 11 && !digitos.startsWith('55')) {
        digitos = `55${digitos}`;
      }

      if (process.env.WHATSAPP_WEBHOOK_URL) {
        const respZap = await fetch(process.env.WHATSAPP_WEBHOOK_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(process.env.WHATSAPP_WEBHOOK_TOKEN
              ? { Authorization: `Bearer ${process.env.WHATSAPP_WEBHOOK_TOKEN}` }
              : {})
          },
          body: JSON.stringify({
            pedido_id: pedido.id,
            codigo_pedido: pedido.codigo_pedido,
            telefone: digitos,
            mensagem: mensagem_whatsapp,
            imagens: listaImgs
          })
        });

        if (!respZap.ok) {
          throw new Error('O serviço de automação do WhatsApp recusou o envio.');
        }
        resultado.whatsapp = { modo: 'api', enviado: true, destino: digitos };
      } else {
        const waUrl = `https://wa.me/${digitos}?text=${encodeURIComponent(mensagem_whatsapp)}`;
        resultado.whatsapp = { modo: 'web', enviado: false, url: waUrl, destino: digitos };
      }
    }

    res.json({ ok: true, resultado });
  } catch (err) {
    console.error('Erro ao notificar fornecedor:', err);
    res.status(500).json({ error: err.message || 'Falha ao enviar mensagem ao fornecedor.' });
  }
});

module.exports = router;