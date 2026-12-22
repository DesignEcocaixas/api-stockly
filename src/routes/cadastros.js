const express = require('express');
const { stocklyPool } = require('../config/db');

const router = express.Router();

// Metadados gerais (categorias, fornecedores e insumos ativos)
router.get('/meta', async (req, res) => {
  try {
    const [categorias] = await stocklyPool.query(
      'SELECT * FROM categorias_insumo WHERE ativo = 1 ORDER BY id'
    );
    const [fornecedores] = await stocklyPool.query(`
      SELECT f.*, c.nome AS categoria_principal
      FROM fornecedores f
      LEFT JOIN categorias_insumo c ON c.id = f.categoria_principal_id
      WHERE f.ativo = 1
      ORDER BY f.nome
    `);
    const [insumos] = await stocklyPool.query(`
      SELECT i.*, c.nome AS categoria, c.slug AS categoria_slug,
             c.unidade_estoque, c.unidade_compra, c.usa_qualidade,
             COALESCE(
               (SELECT GROUP_CONCAT(DISTINCT f.nome ORDER BY f.nome SEPARATOR ', ')
                FROM estoque_saldos es
                JOIN fornecedores f ON f.id = es.fornecedor_id AND f.ativo = 1
                WHERE es.insumo_id = i.id),
               (SELECT GROUP_CONCAT(DISTINCT f2.nome ORDER BY f2.nome SEPARATOR ', ')
                FROM pedido_itens pi
                JOIN pedidos_compra p ON p.id = pi.pedido_id AND p.status <> 'CANCELADO'
                JOIN fornecedores f2 ON f2.id = p.fornecedor_id AND f2.ativo = 1
                WHERE pi.insumo_id = i.id)
             ) AS fornecedores,
             COALESCE(
               (SELECT es.fornecedor_id
                FROM estoque_saldos es
                JOIN fornecedores f ON f.id = es.fornecedor_id AND f.ativo = 1
                WHERE es.insumo_id = i.id
                ORDER BY es.id ASC
                LIMIT 1),
               (SELECT p.fornecedor_id
                FROM pedido_itens pi
                JOIN pedidos_compra p ON p.id = pi.pedido_id AND p.status <> 'CANCELADO'
                JOIN fornecedores f2 ON f2.id = p.fornecedor_id AND f2.ativo = 1
                WHERE pi.insumo_id = i.id
                ORDER BY p.data_pedido DESC, p.id DESC
                LIMIT 1)
             ) AS fornecedor_id,
             (SELECT COUNT(*) FROM estoque_saldos es WHERE es.insumo_id = i.id) AS qtd_registros_estoque
      FROM insumos i
      JOIN categorias_insumo c ON c.id = i.categoria_id
      WHERE i.ativo = 1
      ORDER BY i.categoria_id, FIELD(i.material, 'PARDO', 'BRANCO', 'NA'), i.modelo, i.medida
    `);
    const [saldosMeta] = await stocklyPool.query(`
      SELECT es.id AS estoque_id, es.insumo_id, es.fornecedor_id,
             es.saldo_atual, es.estoque_minimo, f.nome AS fornecedor
      FROM estoque_saldos es
      LEFT JOIN fornecedores f ON f.id = es.fornecedor_id
      ORDER BY es.id ASC
    `);

    const saldosPorInsumo = new Map();
    for (const s of saldosMeta) {
      if (!saldosPorInsumo.has(s.insumo_id)) saldosPorInsumo.set(s.insumo_id, []);
      saldosPorInsumo.get(s.insumo_id).push({
        estoque_id: s.estoque_id,
        fornecedor_id: s.fornecedor_id,
        fornecedor: s.fornecedor || null,
        saldo_atual: Number(s.saldo_atual || 0),
        estoque_minimo: Number(s.estoque_minimo || 0)
      });
    }

    const insumosComVinculos = insumos.map(i => ({
      ...i,
      vinculos_estoque: saldosPorInsumo.get(i.id) || []
    }));

    res.json({ categorias, fornecedores, insumos: insumosComVinculos });
  } catch (err) {
    console.error('Erro meta cadastros:', err);
    res.status(500).json({ error: 'Erro ao carregar cadastros base.' });
  }
});

// ==================== FORNECEDORES ====================
router.post('/fornecedores', async (req, res) => {
  try {
    const { nome, categoria_principal_id, contato, prazo_medio_dias, observacao } = req.body;
    if (!nome || !nome.trim()) {
      return res.status(400).json({ error: 'Informe o nome do fornecedor.' });
    }

    const [r] = await stocklyPool.query(
      `INSERT INTO fornecedores (nome, categoria_principal_id, contato, prazo_medio_dias, observacao)
       VALUES (?, ?, ?, ?, ?)`,
      [
        nome.trim(),
        categoria_principal_id || null,
        contato?.trim() || null,
        prazo_medio_dias ? Number(prazo_medio_dias) : null,
        observacao?.trim() || null
      ]
    );
    res.status(201).json({ id: r.insertId, nome: nome.trim() });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Já existe um fornecedor com este nome.' });
    }
    console.error('Erro criar fornecedor:', err);
    res.status(500).json({ error: 'Erro ao cadastrar fornecedor.' });
  }
});

router.put('/fornecedores/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { nome, categoria_principal_id, contato, prazo_medio_dias, observacao } = req.body;
    if (!nome || !nome.trim()) {
      return res.status(400).json({ error: 'Informe o nome do fornecedor.' });
    }

    await stocklyPool.query(
      `UPDATE fornecedores
       SET nome = ?, categoria_principal_id = ?, contato = ?, prazo_medio_dias = ?, observacao = ?
       WHERE id = ?`,
      [
        nome.trim(),
        categoria_principal_id || null,
        contato?.trim() || null,
        prazo_medio_dias ? Number(prazo_medio_dias) : null,
        observacao?.trim() || null,
        id
      ]
    );
    res.json({ message: 'Fornecedor atualizado.' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Já existe outro fornecedor com este nome.' });
    }
    console.error('Erro editar fornecedor:', err);
    res.status(500).json({ error: 'Erro ao atualizar fornecedor.' });
  }
});

router.delete('/fornecedores/:id', async (req, res) => {
  try {
    await stocklyPool.query('UPDATE fornecedores SET ativo = 0 WHERE id = ?', [req.params.id]);
    res.json({ message: 'Fornecedor desativado.' });
  } catch (err) {
    console.error('Erro desativar fornecedor:', err);
    res.status(500).json({ error: 'Erro ao desativar fornecedor.' });
  }
});

// ==================== INSUMOS ====================
router.post('/insumos', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const {
      categoria_id, modelo, medida, material, chapa_modelos,
      iniciar_estoque, fornecedor_id, saldo_atual, estoque_minimo, qtd_sugerida_compra
    } = req.body;

    if (!categoria_id || !modelo?.trim()) {
      return res.status(400).json({ error: 'Informe categoria e modelo.' });
    }

    await conn.beginTransaction();

    const [ins] = await conn.query(
      `INSERT INTO insumos (categoria_id, modelo, medida, material, chapa_modelos)
       VALUES (?, ?, ?, ?, ?)`,
      [
        Number(categoria_id),
        modelo.trim(),
        medida?.trim() || null,
        material || 'NA',
        chapa_modelos?.trim() || null
      ]
    );

    if (iniciar_estoque) {
      await conn.query(
        `INSERT INTO estoque_saldos
          (insumo_id, fornecedor_id, saldo_atual, estoque_minimo, qtd_sugerida_compra, atualizado_por)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          ins.insertId,
          fornecedor_id ? Number(fornecedor_id) : null,
          Number(saldo_atual || 0),
          Number(estoque_minimo || 1),
          qtd_sugerida_compra ? Number(qtd_sugerida_compra) : null,
          req.user.id
        ]
      );
    }

    await conn.commit();
    res.status(201).json({ id: ins.insertId });
  } catch (err) {
    await conn.rollback();
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Este insumo (modelo + medida + material) já existe.' });
    }
    console.error('Erro criar insumo:', err);
    res.status(500).json({ error: 'Erro ao cadastrar insumo.' });
  } finally {
    conn.release();
  }
});

router.put('/insumos/:id', async (req, res) => {
  const { id } = req.params;
  const { categoria_id, modelo, medida, material, chapa_modelos } = req.body;
  if (!categoria_id || !modelo?.trim()) {
    return res.status(400).json({ error: 'Informe categoria e modelo.' });
  }

  const conn = await stocklyPool.getConnection();
  try {
    await conn.beginTransaction();

    await conn.query(
      `UPDATE insumos
       SET categoria_id = ?, modelo = ?, medida = ?, material = ?, chapa_modelos = ?
       WHERE id = ?`,
      [
        Number(categoria_id),
        modelo.trim(),
        medida?.trim() || null,
        material || 'NA',
        chapa_modelos?.trim() || null,
        id
      ]
    );

    if (Array.isArray(req.body.vinculos_estoque)) {
      const listaLimpa = req.body.vinculos_estoque.map(v => ({
        estoque_id: v.estoque_id ? Number(v.estoque_id) : null,
        fornecedor_id: v.fornecedor_id !== '' && v.fornecedor_id !== null && v.fornecedor_id !== undefined
          ? Number(v.fornecedor_id)
          : null
      }));

      // Impede duplicar o mesmo fornecedor no mesmo insumo
      const fornsVistos = new Set();
      for (const v of listaLimpa) {
        if (v.fornecedor_id !== null) {
          if (!Number.isInteger(v.fornecedor_id) || v.fornecedor_id <= 0) {
            await conn.rollback();
            return res.status(400).json({ error: 'Fornecedor inválido na lista de vínculos.' });
          }
          if (fornsVistos.has(v.fornecedor_id)) {
            await conn.rollback();
            return res.status(400).json({ error: 'Não é possível vincular o mesmo fornecedor mais de uma vez neste insumo.' });
          }
          fornsVistos.add(v.fornecedor_id);
        }
      }

      const [saldosAtuais] = await conn.query(
        `SELECT es.id, es.fornecedor_id, f.nome AS fornecedor_nome
         FROM estoque_saldos es
         LEFT JOIN fornecedores f ON f.id = es.fornecedor_id
         WHERE es.insumo_id = ? FOR UPDATE`,
        [id]
      );

      const mapAtuais = new Map(saldosAtuais.map(s => [Number(s.id), s]));
      const idsMantidos = new Set(
        listaLimpa
          .filter(v => v.estoque_id && mapAtuais.has(v.estoque_id))
          .map(v => v.estoque_id)
      );

      // 1. Remove vínculos excluídos (bloqueia apenas se já houver movimentações registradas)
      for (const atual of saldosAtuais) {
        if (!idsMantidos.has(Number(atual.id))) {
          const [[mov]] = await conn.query(
            'SELECT COUNT(*) AS total FROM movimentacoes_estoque WHERE estoque_saldo_id = ?',
            [atual.id]
          );
          if (Number(mov?.total || 0) > 0) {
            await conn.rollback();
            return res.status(400).json({
              error: `Não é possível remover "${atual.fornecedor_nome || 'Sem fornecedor'}" pois já há movimentações de estoque registradas. Troque o fornecedor em vez de remover.`
            });
          }
          await conn.query('DELETE FROM estoque_saldos WHERE id = ?', [atual.id]);
        }
      }

      // 2. Limpa temporariamente os fornecedores que vão mudar (evita conflito de chave única ao trocar entre linhas)
      const paraAtualizar = listaLimpa.filter(v => {
        if (!v.estoque_id || !mapAtuais.has(v.estoque_id)) return false;
        const atual = mapAtuais.get(v.estoque_id);
        const atualForn = atual.fornecedor_id !== null ? Number(atual.fornecedor_id) : null;
        return atualForn !== v.fornecedor_id;
      });

      for (const v of paraAtualizar) {
        await conn.query(
          'UPDATE estoque_saldos SET fornecedor_id = NULL, atualizado_por = ? WHERE id = ?',
          [req.user.id, v.estoque_id]
        );
      }

      // 3. Aplica os novos fornecedores mantendo saldo e histórico intactos
      for (const v of paraAtualizar) {
        await conn.query(
          'UPDATE estoque_saldos SET fornecedor_id = ?, atualizado_por = ? WHERE id = ?',
          [v.fornecedor_id, req.user.id, v.estoque_id]
        );
      }

      // 4. Insere novos fornecedores adicionados no modal
      for (const v of listaLimpa) {
        if (!v.estoque_id && v.fornecedor_id !== null) {
          await conn.query(
            `INSERT INTO estoque_saldos
              (insumo_id, fornecedor_id, saldo_atual, estoque_minimo, atualizado_por)
             VALUES (?, ?, 0, 1, ?)`,
            [Number(id), v.fornecedor_id, req.user.id]
          );
        }
      }
    }

    await conn.commit();
    res.json({ message: 'Insumo atualizado com sucesso!' });
  } catch (err) {
    await conn.rollback();
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Já existe um insumo ou vínculo igual cadastrado.' });
    }
    console.error('Erro editar insumo:', err);
    res.status(500).json({ error: 'Erro ao atualizar insumo.' });
  } finally {
    conn.release();
  }
});

router.delete('/insumos/:id', async (req, res) => {
  try {
    await stocklyPool.query('UPDATE insumos SET ativo = 0 WHERE id = ?', [req.params.id]);
    res.json({ message: 'Insumo desativado.' });
  } catch (err) {
    console.error('Erro desativar insumo:', err);
    res.status(500).json({ error: 'Erro ao desativar insumo.' });
  }
});

// ==================== AUDITORIA DE MOVIMENTAÇÕES ====================
router.get('/movimentacoes', async (req, res) => {
  try {
    const [rows] = await stocklyPool.query(`
      SELECT m.*, i.modelo, i.medida, i.material, i.chapa_modelos,
             c.nome AS categoria, c.unidade_estoque,
             COALESCE(f.nome, 'Sem fornecedor') AS fornecedor
      FROM movimentacoes_estoque m
      JOIN estoque_saldos es ON es.id = m.estoque_saldo_id
      JOIN insumos i ON i.id = es.insumo_id
      JOIN categorias_insumo c ON c.id = i.categoria_id
      LEFT JOIN fornecedores f ON f.id = es.fornecedor_id
      ORDER BY m.criado_em DESC, m.id DESC
      LIMIT 60
    `);
    res.json(rows);
  } catch (err) {
    console.error('Erro listar movimentações:', err);
    res.status(500).json({ error: 'Erro ao carregar histórico de movimentações.' });
  }
});

module.exports = router;