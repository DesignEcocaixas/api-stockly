const express = require('express');
const { stocklyPool } = require('../config/db');
const nodemailer = require('nodemailer');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');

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
      ORDER BY (p.ordem_exibicao IS NULL) ASC, p.ordem_exibicao ASC, p.data_pedido DESC, p.id DESC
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

// Reordenar cards de compras (Drag & Drop)
router.put('/reordenar', async (req, res) => {
  const idsRaw = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const ids = Array.from(
    new Set(idsRaw.map(v => Number(v)).filter(n => Number.isInteger(n) && n > 0))
  );

  if (ids.length < 2) {
    return res.status(400).json({ error: 'Envie ao menos 2 pedidos para reordenar.' });
  }

  const conn = await stocklyPool.getConnection();
  try {
    await conn.beginTransaction();

    const placeholders = ids.map(() => '?').join(',');
    let [atuais] = await conn.query(
      `SELECT id, ordem_exibicao FROM pedidos_compra WHERE id IN (${placeholders})`,
      ids
    );

    const valores = atuais.map(r => r.ordem_exibicao);
    const precisaNormalizar =
      valores.some(v => v === null || v === undefined) ||
      new Set(valores).size !== valores.length;

    if (precisaNormalizar) {
      await conn.query(`
        UPDATE pedidos_compra p
        JOIN (
          SELECT id,
                 ROW_NUMBER() OVER (
                   ORDER BY (ordem_exibicao IS NULL) ASC, ordem_exibicao ASC, data_pedido DESC, id DESC
                 ) AS seq
          FROM pedidos_compra
        ) ord ON ord.id = p.id
        SET p.ordem_exibicao = ord.seq
        WHERE p.id > 0
      `);

      [atuais] = await conn.query(
        `SELECT id, ordem_exibicao FROM pedidos_compra WHERE id IN (${placeholders})`,
        ids
      );
    }

    const idsExistentes = new Set(atuais.map(r => Number(r.id)));
    const idsValidos = ids.filter(id => idsExistentes.has(id));
    const slotsOrdenados = atuais
      .map(r => Number(r.ordem_exibicao))
      .sort((a, b) => a - b);

    const ordensAtualizadas = [];
    for (let i = 0; i < idsValidos.length; i++) {
      const id = idsValidos[i];
      const novaOrdem = slotsOrdenados[i];
      await conn.query(
        'UPDATE pedidos_compra SET ordem_exibicao = ? WHERE id = ?',
        [novaOrdem, id]
      );
      ordensAtualizadas.push({ id, ordem_exibicao: novaOrdem });
    }

    await conn.commit();
    res.json({ ok: true, ordens: ordensAtualizadas });
  } catch (err) {
    await conn.rollback();
    console.error('Erro ao reordenar pedidos de compra:', err);
    res.status(500).json({ error: 'Não foi possível salvar a nova ordem dos pedidos.' });
  } finally {
    conn.release();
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

    const [[ordRow]] = await conn.query(
      'SELECT COALESCE(MIN(ordem_exibicao), 1) - 1 AS prox_ordem FROM pedidos_compra'
    );
    const ordemInicial = Number(ordRow?.prox_ordem ?? 0);

    const [pedRes] = await conn.query(
      `INSERT INTO pedidos_compra (fornecedor_id, categoria_id, data_pedido, previsao_entrega, observacao, criado_por, ordem_exibicao)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [fornecedor_id, categoria_id, data_pedido, previsao_entrega || null, observacao || null, req.user.id, ordemInicial]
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

const fmtDataBRRel = (valor) => {
  if (!valor) return '-';
  if (valor instanceof Date && !Number.isNaN(valor.getTime())) {
    const d = String(valor.getDate()).padStart(2, '0');
    const m = String(valor.getMonth() + 1).padStart(2, '0');
    const y = valor.getFullYear();
    return `${d}/${m}/${y}`;
  }
  const str = String(valor).trim();
  const matchIso = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (matchIso) return `${matchIso[3]}/${matchIso[2]}/${matchIso[1]}`;
  return str;
};

const limparParaPdfCompras = (txt = '') =>
  String(txt ?? '-')
    .replace(/→/g, '->')
    .replace(/•/g, '-')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '');

const STATUS_PEDIDO_LABEL = {
  ABERTO: 'A Caminho',
  PARCIAL: 'Parcial',
  CONCLUIDO: 'Concluído',
  CANCELADO: 'Cancelado'
};

const STATUS_ITEM_LABEL = {
  PENDENTE: 'Pendente',
  PARCIAL: 'Parcial',
  ENTREGUE: 'Entregue',
  SEM_SALDO: 'Sem Saldo',
  CANCELADO: 'Cancelado'
};

// ==================== EDITAR PEDIDO DE COMPRA ====================
router.put('/:id', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const pedidoId = Number(req.params.id);
    const categoriaId = Number(req.body.categoria_id);
    const fornecedorId = Number(req.body.fornecedor_id);
    const dataPedido = String(req.body.data_pedido || '').slice(0, 10);
    const previsaoEntrega = req.body.previsao_entrega ? String(req.body.previsao_entrega).slice(0, 10) : null;
    const observacao = String(req.body.observacao || '').trim() || null;
    const itensPayload = Array.isArray(req.body.itens) ? req.body.itens : [];

    if (!pedidoId || !categoriaId || !fornecedorId || !dataPedido || !itensPayload.length) {
      return res.status(400).json({ error: 'Preencha categoria, fornecedor, data e ao menos 1 item.' });
    }

    await conn.beginTransaction();

    const [[pedidoAtual]] = await conn.query(
      'SELECT * FROM pedidos_compra WHERE id = ? FOR UPDATE',
      [pedidoId]
    );
    if (!pedidoAtual) {
      await conn.rollback();
      return res.status(404).json({ error: 'Pedido não encontrado.' });
    }
    if (pedidoAtual.status === 'CANCELADO') {
      await conn.rollback();
      return res.status(400).json({ error: 'Não é possível editar um pedido cancelado.' });
    }

    const [itensAtuais] = await conn.query(
      'SELECT * FROM pedido_itens WHERE pedido_id = ? FOR UPDATE',
      [pedidoId]
    );
    const mapAtuais = new Map(itensAtuais.map(it => [Number(it.id), it]));
    const temRecebimento = itensAtuais.some(it => Number(it.qtd_recebida || 0) > 0);

    if (temRecebimento && Number(pedidoAtual.categoria_id) !== categoriaId) {
      await conn.rollback();
      return res.status(400).json({
        error: 'Não é possível alterar a categoria de um pedido que já possui recebimentos.'
      });
    }

    const idsMantidos = new Set();

    // Valida itens enviados
    for (const item of itensPayload) {
      const insumoId = Number(item.insumo_id);
      const qtdPedida = Number(item.qtd_pedida);
      const itemId = item.id ? Number(item.id) : null;

      if (!insumoId || !Number.isFinite(qtdPedida) || qtdPedida <= 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'Informe insumo e quantidade válida em todos os itens.' });
      }

      if (itemId && mapAtuais.has(itemId)) {
        const atual = mapAtuais.get(itemId);
        const recebida = Number(atual.qtd_recebida || 0);

        if (recebida > 0 && Number(atual.insumo_id) !== insumoId) {
          await conn.rollback();
          return res.status(400).json({
            error: 'Não é possível trocar o insumo de um item que já teve recebimento registrado.'
          });
        }
        if (qtdPedida < recebida) {
          await conn.rollback();
          return res.status(400).json({
            error: `A quantidade pedida (${qtdPedida}) não pode ser menor que a já recebida (${recebida}).`
          });
        }
        idsMantidos.add(itemId);
      }
    }

    // Remove itens retirados (bloqueia se já tiver recebimento)
    for (const atual of itensAtuais) {
      if (!idsMantidos.has(Number(atual.id))) {
        if (Number(atual.qtd_recebida || 0) > 0) {
          await conn.rollback();
          return res.status(400).json({
            error: 'Não é possível remover um item que já possui recebimento registrado.'
          });
        }
        await conn.query('DELETE FROM pedido_itens WHERE id = ?', [atual.id]);
      }
    }

    // Atualiza itens existentes e insere novos
    for (const item of itensPayload) {
      const insumoId = Number(item.insumo_id);
      const qtdPedida = Number(item.qtd_pedida);
      const itemId = item.id ? Number(item.id) : null;

      if (itemId && mapAtuais.has(itemId)) {
        const atual = mapAtuais.get(itemId);
        const recebida = Number(atual.qtd_recebida || 0);
        let novoStatusItem = atual.status_item;

        if (novoStatusItem !== 'SEM_SALDO') {
          if (recebida >= qtdPedida) novoStatusItem = 'ENTREGUE';
          else if (recebida > 0) novoStatusItem = 'PARCIAL';
          else novoStatusItem = 'PENDENTE';
        }

        await conn.query(
          `UPDATE pedido_itens
           SET insumo_id = ?, qtd_pedida = ?, status_item = ?
           WHERE id = ? AND pedido_id = ?`,
          [insumoId, qtdPedida, novoStatusItem, itemId, pedidoId]
        );
      } else {
        await conn.query(
          `INSERT INTO pedido_itens (pedido_id, insumo_id, qtd_pedida, qtd_recebida, status_item)
           VALUES (?, ?, ?, 0, 'PENDENTE')`,
          [pedidoId, insumoId, qtdPedida]
        );
      }
    }

    // Recalcula o status geral do pedido
    const [itensFinais] = await conn.query(
      'SELECT qtd_pedida, qtd_recebida, status_item FROM pedido_itens WHERE pedido_id = ?',
      [pedidoId]
    );

    const todosConcluidos = itensFinais.length > 0 && itensFinais.every(it =>
      ['ENTREGUE', 'SEM_SALDO'].includes(it.status_item)
    );
    const algumRecebido = itensFinais.some(it =>
      Number(it.qtd_recebida || 0) > 0 || ['PARCIAL', 'ENTREGUE', 'SEM_SALDO'].includes(it.status_item)
    );

    const novoStatusPedido = todosConcluidos ? 'CONCLUIDO' : (algumRecebido ? 'PARCIAL' : 'ABERTO');

    await conn.query(
      `UPDATE pedidos_compra
       SET categoria_id = ?, fornecedor_id = ?, data_pedido = ?,
           previsao_entrega = ?, observacao = ?, status = ?
       WHERE id = ?`,
      [categoriaId, fornecedorId, dataPedido, previsaoEntrega, observacao, novoStatusPedido, pedidoId]
    );

    await conn.commit();
    agendarTreinoLeila('editar_pedido', 3000);

    res.json({
      ok: true,
      id: pedidoId,
      codigo_pedido: pedidoAtual.codigo_pedido || `#${pedidoId}`,
      status: novoStatusPedido,
      message: `Pedido ${pedidoAtual.codigo_pedido || '#' + pedidoId} atualizado com sucesso!`
    });
  } catch (err) {
    await conn.rollback();
    console.error('Erro ao editar pedido:', err);
    res.status(500).json({ error: 'Não foi possível atualizar o pedido.' });
  } finally {
    conn.release();
  }
});

// ==================== RELATÓRIO DINÂMICO DE COMPRAS (EXCEL / PDF) ====================
router.post('/relatorio', async (req, res) => {
  try {
    const formato = req.body.formato;
    const pedidoIds = Array.isArray(req.body.pedido_ids)
      ? Array.from(new Set(req.body.pedido_ids.map(Number).filter(n => Number.isInteger(n) && n > 0)))
      : [];
    const incluirRecebimentos = req.body.incluir_recebimentos !== false;

    if (!['excel', 'pdf'].includes(formato)) {
      return res.status(400).json({ error: 'Formato inválido. Escolha excel ou pdf.' });
    }
    if (!pedidoIds.length) {
      return res.status(400).json({ error: 'Selecione ao menos 1 pedido para gerar o relatório.' });
    }

    const placeholders = pedidoIds.map(() => '?').join(',');

    const [pedidos] = await stocklyPool.query(`
      SELECT p.id, p.codigo_pedido, p.data_pedido, p.previsao_entrega, p.data_entrega,
             p.status, p.observacao,
             f.nome AS fornecedor, f.contato AS fornecedor_contato,
             c.nome AS categoria, c.unidade_compra, c.unidade_estoque
      FROM pedidos_compra p
      JOIN fornecedores f ON f.id = p.fornecedor_id
      JOIN categorias_insumo c ON c.id = p.categoria_id
      WHERE p.id IN (${placeholders})
      ORDER BY p.data_pedido DESC, p.id DESC
    `, pedidoIds);

    if (!pedidos.length) {
      return res.status(404).json({ error: 'Nenhum pedido encontrado para os IDs selecionados.' });
    }

    const [itens] = await stocklyPool.query(`
      SELECT pi.id, pi.pedido_id, pi.qtd_pedida, pi.qtd_recebida, pi.status_item, pi.observacao,
             i.material, i.medida, i.modelo
      FROM pedido_itens pi
      JOIN insumos i ON i.id = pi.insumo_id
      WHERE pi.pedido_id IN (${placeholders})
      ORDER BY pi.pedido_id DESC, pi.id ASC
    `, pedidoIds);

    let recebimentos = [];
    if (itens.length) {
      const itemIds = itens.map(it => it.id);
      const phItens = itemIds.map(() => '?').join(',');
      const [recRows] = await stocklyPool.query(`
        SELECT r.id, r.pedido_item_id, r.data_recebimento, r.qtd_entregue,
               r.qtd_entrada_estoque, r.nota_fiscal, r.observacao
        FROM recebimentos r
        WHERE r.pedido_item_id IN (${phItens})
        ORDER BY r.data_recebimento DESC, r.id DESC
      `, itemIds);
      recebimentos = recRows || [];
    }

    const recPorItem = new Map();
    for (const r of recebimentos) {
      if (!recPorItem.has(r.pedido_item_id)) recPorItem.set(r.pedido_item_id, []);
      recPorItem.get(r.pedido_item_id).push(r);
    }

    const itensPorPedido = new Map();
    for (const it of itens) {
      if (!itensPorPedido.has(it.pedido_id)) itensPorPedido.set(it.pedido_id, []);
      itensPorPedido.get(it.pedido_id).push(it);
    }

    const CATALOGO_COLUNAS = {
      codigo:          { label: 'Pedido',        val: (p) => p.codigo_pedido || `#${p.id}` },
      status:          { label: 'Status Pedido', val: (p) => STATUS_PEDIDO_LABEL[p.status] || p.status },
      fornecedor:      { label: 'Fornecedor',    val: (p) => p.fornecedor },
      categoria:       { label: 'Matéria-prima', val: (p) => p.categoria },
      data_pedido:     { label: 'Data Pedido',   val: (p) => fmtDataBRRel(p.data_pedido) },
      previsao:        { label: 'Prev. Entrega', val: (p) => fmtDataBRRel(p.previsao_entrega) },
      data_entrega:    { label: 'Últ. Entrega',  val: (p) => fmtDataBRRel(p.data_entrega) },
      material:        { label: 'Material',      val: (p, it) => (it?.material && it.material !== 'NA' ? it.material : '-') },
      item:            { label: 'Medida / Item', val: (p, it) => (it ? `${it.medida ? it.medida + ' - ' : ''}${it.modelo}` : '-') },
      qtd_pedida:      { label: 'Qtd. Pedida',   val: (p, it) => (it ? `${Number(it.qtd_pedida || 0).toLocaleString('pt-BR')} ${p.unidade_compra || ''}`.trim() : '-') },
      qtd_recebida:    { label: 'Qtd. Recebida', val: (p, it) => (it ? `${Number(it.qtd_recebida || 0).toLocaleString('pt-BR')} ${p.unidade_compra || ''}`.trim() : '-') },
      qtd_pendente:    { label: 'Falta Receber', val: (p, it) => (it ? `${Math.max(0, Number(it.qtd_pedida || 0) - Number(it.qtd_recebida || 0)).toLocaleString('pt-BR')} ${p.unidade_compra || ''}`.trim() : '-') },
      status_item:     { label: 'Status Item',   val: (p, it) => (it ? (STATUS_ITEM_LABEL[it.status_item] || it.status_item) : '-') },
      notas_fiscais:   { label: 'Notas Fiscais', val: (p, it) => {
        if (!it) return '-';
        const nfs = (recPorItem.get(it.id) || []).map(r => r.nota_fiscal).filter(Boolean);
        return nfs.length ? Array.from(new Set(nfs)).join(', ') : '-';
      }},
      observacao:      { label: 'Observação',    val: (p, it) => [p.observacao, it?.observacao].filter(Boolean).join(' | ') || '-' }
    };

    const chavesPadrao = Object.keys(CATALOGO_COLUNAS);
    const chavesSolicitadas = Array.isArray(req.body.colunas) && req.body.colunas.length
      ? req.body.colunas.filter(k => Boolean(CATALOGO_COLUNAS[k]))
      : chavesPadrao;
    const chavesAtivas = chavesSolicitadas.length ? chavesSolicitadas : chavesPadrao;

    const linhasDetalhadas = [];
    for (const p of pedidos) {
      const listaItens = itensPorPedido.get(p.id) || [];
      if (!listaItens.length) {
        linhasDetalhadas.push(chavesAtivas.map(k => CATALOGO_COLUNAS[k].val(p, null)));
      } else {
        for (const it of listaItens) {
          linhasDetalhadas.push(chavesAtivas.map(k => CATALOGO_COLUNAS[k].val(p, it)));
        }
      }
    }

    const colunasDetalhadas = chavesAtivas.map(k => CATALOGO_COLUNAS[k].label);
    const agora = new Date();
    const dataFmt = agora.toLocaleString('pt-BR');
    const stamp = agora.toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const geradoPor = req.user?.nome || 'Usuário Stockly';
    const resumoGeral = `${pedidos.length} pedido(s) selecionado(s)  •  ${itens.length} item(ns)  •  ${recebimentos.length} recebimento(s)`;

    // ==================== EXCEL (.xlsx) ====================
    if (formato === 'excel') {
      const wb = new ExcelJS.Workbook();
      wb.creator = 'Stockly';
      wb.created = agora;

      const aplicarEstiloTabela = (ws, tituloAba, colunas, linhas) => {
        const totalCols = colunas.length;
        ws.mergeCells(1, 1, 1, totalCols);
        const cTitle = ws.getCell(1, 1);
        cTitle.value = `STOCKLY  |  ${tituloAba.toUpperCase()}`;
        cTitle.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
        cTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2545' } };
        cTitle.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        ws.getRow(1).height = 30;

        ws.mergeCells(2, 1, 2, totalCols);
        const cMeta = ws.getCell(2, 1);
        cMeta.value = `${resumoGeral}  •  Gerado em ${dataFmt} por ${geradoPor}`;
        cMeta.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF475569' } };
        cMeta.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
        cMeta.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        ws.getRow(2).height = 20;

        ws.getRow(3).height = 8;

        const headerRow = ws.getRow(4);
        colunas.forEach((col, idx) => {
          const cell = headerRow.getCell(idx + 1);
          cell.value = col;
          cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF10B981' } };
          cell.alignment = { vertical: 'middle', horizontal: 'left' };
        });
        headerRow.height = 24;

        linhas.forEach((linha, rIdx) => {
          const row = ws.getRow(5 + rIdx);
          const isZebra = rIdx % 2 === 1;
          linha.forEach((val, cIdx) => {
            const cell = row.getCell(cIdx + 1);
            const texto = val === null || val === undefined ? '-' : String(val);
            cell.value = texto;
            cell.font = { name: 'Calibri', size: 10, color: { argb: 'FF0B2545' } };
            cell.alignment = { vertical: 'middle', horizontal: 'left' };
            cell.border = {
              bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
              right: { style: 'hair', color: { argb: 'FFE2E8F0' } }
            };
            if (isZebra) {
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
            }
            if (texto === 'Cancelado') {
              cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFB91C1C' } };
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF2F2' } };
            } else if (texto === 'Concluído' || texto === 'Entregue') {
              cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF047857' } };
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFECFDF5' } };
            } else if (texto === 'A Caminho' || texto === 'Pendente' || texto === 'Parcial') {
              cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFB45309' } };
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBEB' } };
            }
          });
          row.height = 20;
        });

        ws.columns.forEach((column, idx) => {
          const maxLen = Math.max(
            String(colunas[idx] || '').length,
            ...linhas.map(l => String(l[idx] ?? '').length)
          );
          column.width = Math.min(44, Math.max(12, maxLen + 4));
        });

        ws.autoFilter = {
          from: { row: 4, column: 1 },
          to: { row: 4 + linhas.length, column: totalCols }
        };
      };

      // Aba 1: Resumo dos Pedidos
      const wsResumo = wb.addWorksheet('Resumo dos Pedidos', { views: [{ state: 'frozen', ySplit: 4 }] });
      const colsResumo = [
        'Pedido', 'Fornecedor', 'Matéria-prima', 'Data Pedido', 'Prev. Entrega',
        'Últ. Entrega', 'Qtd. Itens', 'Total Pedido', 'Total Recebido', 'Progresso', 'Status', 'Observação'
      ];
      const linhasResumo = pedidos.map(p => {
        const its = itensPorPedido.get(p.id) || [];
        const totPed = its.reduce((a, b) => a + Number(b.qtd_pedida || 0), 0);
        const totRec = its.reduce((a, b) => a + Number(b.qtd_recebida || 0), 0);
        const pct = p.status === 'CONCLUIDO' ? 100 : (totPed > 0 ? Math.min(100, Math.round((totRec / totPed) * 100)) : 0);
        return [
          p.codigo_pedido || `#${p.id}`,
          p.fornecedor,
          p.categoria,
          fmtDataBRRel(p.data_pedido),
          fmtDataBRRel(p.previsao_entrega),
          fmtDataBRRel(p.data_entrega),
          String(its.length),
          `${totPed.toLocaleString('pt-BR')} ${p.unidade_compra || ''}`.trim(),
          `${totRec.toLocaleString('pt-BR')} ${p.unidade_compra || ''}`.trim(),
          `${pct}%`,
          STATUS_PEDIDO_LABEL[p.status] || p.status,
          p.observacao || '-'
        ];
      });
      aplicarEstiloTabela(wsResumo, 'Relatório de Compras — Resumo', colsResumo, linhasResumo);

      // Aba 2: Itens Detalhados (colunas dinâmicas)
      const wsItens = wb.addWorksheet('Itens Detalhados', { views: [{ state: 'frozen', ySplit: 4 }] });
      aplicarEstiloTabela(wsItens, 'Relatório de Compras — Itens Detalhados', colunasDetalhadas, linhasDetalhadas);

      // Aba 3: Recebimentos e Notas Fiscais (opcional)
      if (incluirRecebimentos && recebimentos.length) {
        const mapPed = new Map(pedidos.map(p => [p.id, p]));
        const mapItem = new Map(itens.map(it => [it.id, it]));
        const wsRec = wb.addWorksheet('Recebimentos e NFs', { views: [{ state: 'frozen', ySplit: 4 }] });
        const colsRec = ['Pedido', 'Fornecedor', 'Item', 'Data Recebimento', 'Nota Fiscal', 'Qtd. Entregue', 'Entrada Estoque', 'Observação'];
        const linhasRec = recebimentos.map(r => {
          const it = mapItem.get(r.pedido_item_id);
          const p = it ? mapPed.get(it.pedido_id) : null;
          return [
            p ? (p.codigo_pedido || `#${p.id}`) : '-',
            p?.fornecedor || '-',
            it ? `${it.medida ? it.medida + ' - ' : ''}${it.modelo}` : '-',
            fmtDataBRRel(r.data_recebimento),
            r.nota_fiscal || '-',
            `${Number(r.qtd_entregue || 0).toLocaleString('pt-BR')} ${p?.unidade_compra || ''}`.trim(),
            r.qtd_entrada_estoque !== null && r.qtd_entrada_estoque !== undefined
              ? `${Number(r.qtd_entrada_estoque).toLocaleString('pt-BR')} ${p?.unidade_estoque || ''}`.trim()
              : '-',
            r.observacao || '-'
          ];
        });
        aplicarEstiloTabela(wsRec, 'Relatório de Compras — Recebimentos & NFs', colsRec, linhasRec);
      }

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="stockly-compras-${stamp}.xlsx"`);
      await wb.xlsx.write(res);
      return res.end();
    }

    // ==================== PDF (.pdf) ====================
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="stockly-compras-${stamp}.pdf"`);

    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 30, bufferPages: true });
    doc.pipe(res);

    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const margin = 30;
    const usableW = pageW - margin * 2;
    const bottomLimit = pageH - 42;

    doc.rect(0, 0, pageW, 64).fill('#0B2545');
    doc.rect(0, 64, pageW, 4).fill('#10B981');
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(16).text('Stockly', margin, 15);
    doc.fillColor('#A7F3D0').font('Helvetica').fontSize(10).text('Relatório de Pedidos de Compra', margin, 36);
    doc.fillColor('#CBD5E1').font('Helvetica').fontSize(8.5)
      .text(`Gerado em: ${dataFmt}`, pageW - margin - 180, 18, { width: 180, align: 'right' })
      .text(`Por: ${limparParaPdfCompras(geradoPor)}`, pageW - margin - 180, 32, { width: 180, align: 'right' });

    let y = 80;
    doc.roundedRect(margin, y, usableW, 24, 4).fill('#ECFDF5');
    doc.fillColor('#0B2545').font('Helvetica-Bold').fontSize(8.5)
      .text(limparParaPdfCompras(resumoGeral), margin + 10, y + 8, { width: usableW - 20 });
    y += 34;

    const desenharTabelaPdf = (tituloSecao, cols, rows) => {
      if (y + 50 > bottomLimit) {
        doc.addPage();
        y = 34;
      }
      doc.fillColor('#0B2545').font('Helvetica-Bold').fontSize(10).text(limparParaPdfCompras(tituloSecao), margin, y);
      y += 16;

      const pesos = cols.map((c, idx) => {
        const sample = rows.slice(0, 35).map(l => String(l[idx] ?? '').length);
        const avg = sample.length ? sample.reduce((a, b) => a + b, 0) / sample.length : 8;
        return Math.min(30, Math.max(7, Math.max(c.length, avg)));
      });
      const somaPesos = pesos.reduce((a, b) => a + b, 0);
      const colWidths = pesos.map(p => (p / somaPesos) * usableW);

      const drawHeader = () => {
        doc.rect(margin, y, usableW, 20).fill('#0B2545');
        let x = margin;
        doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(7.5);
        cols.forEach((col, i) => {
          doc.text(limparParaPdfCompras(col), x + 4, y + 6, { width: colWidths[i] - 8, ellipsis: true, lineBreak: false });
          x += colWidths[i];
        });
        y += 20;
      };

      drawHeader();

      rows.forEach((linha, rIdx) => {
        doc.font('Helvetica').fontSize(7.5);
        const heights = linha.map((val, i) =>
          doc.heightOfString(limparParaPdfCompras(val), { width: Math.max(18, colWidths[i] - 8) })
        );
        const rowH = Math.max(17, Math.max(...heights) + 8);

        if (y + rowH > bottomLimit) {
          doc.addPage();
          y = 34;
          drawHeader();
        }
        if (rIdx % 2 === 1) {
          doc.rect(margin, y, usableW, rowH).fill('#F8FAFC');
        }

        let x = margin;
        linha.forEach((val, i) => {
          const txt = limparParaPdfCompras(val);
          let cor = '#0B2545';
          let bold = false;
          if (txt === 'Cancelado') { cor = '#B91C1C'; bold = true; }
          else if (txt === 'Concluído' || txt === 'Entregue') { cor = '#047857'; bold = true; }
          else if (txt === 'A Caminho' || txt === 'Parcial' || txt === 'Pendente') { cor = '#B45309'; bold = true; }

          doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.5).fillColor(cor)
            .text(txt, x + 4, y + 4, { width: Math.max(18, colWidths[i] - 8) });
          x += colWidths[i];
        });

        doc.moveTo(margin, y + rowH).lineTo(margin + usableW, y + rowH)
          .lineWidth(0.5).strokeColor('#E2E8F0').stroke();
        y += rowH;
      });
      y += 14;
    };

    desenharTabelaPdf('Itens dos Pedidos Selecionados', colunasDetalhadas, linhasDetalhadas);

    if (incluirRecebimentos && recebimentos.length) {
      const mapPed = new Map(pedidos.map(p => [p.id, p]));
      const mapItem = new Map(itens.map(it => [it.id, it]));
      const colsRec = ['Pedido', 'Fornecedor', 'Item', 'Data Rec.', 'NF', 'Entregue', 'Entrada Estoque', 'Obs.'];
      const linhasRec = recebimentos.map(r => {
        const it = mapItem.get(r.pedido_item_id);
        const p = it ? mapPed.get(it.pedido_id) : null;
        return [
          p ? (p.codigo_pedido || `#${p.id}`) : '-',
          p?.fornecedor || '-',
          it ? `${it.medida ? it.medida + ' - ' : ''}${it.modelo}` : '-',
          fmtDataBRRel(r.data_recebimento),
          r.nota_fiscal || '-',
          `${Number(r.qtd_entregue || 0).toLocaleString('pt-BR')} ${p?.unidade_compra || ''}`.trim(),
          r.qtd_entrada_estoque !== null && r.qtd_entrada_estoque !== undefined
            ? `${Number(r.qtd_entrada_estoque).toLocaleString('pt-BR')} ${p?.unidade_estoque || ''}`.trim()
            : '-',
          r.observacao || '-'
        ];
      });
      desenharTabelaPdf('Histórico de Recebimentos e Notas Fiscais', colsRec, linhasRec);
    }

    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.fillColor('#6B7280').font('Helvetica').fontSize(8)
        .text(
          `Stockly - Relatório de Compras  |  Página ${i + 1} de ${range.count}`,
          margin,
          pageH - 26,
          { width: usableW, align: 'right' }
        );
    }

    doc.end();
  } catch (err) {
    console.error('Erro gerar relatório de compras:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Falha ao gerar relatório de compras.' });
    }
  }
});

module.exports = router;