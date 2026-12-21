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
    res.json({ categorias, fornecedores, insumos });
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

  const temCampoFornecedor = Object.prototype.hasOwnProperty.call(req.body, 'fornecedor_id');
  const fornRaw = req.body.fornecedor_id;
  const fornecedorId = fornRaw !== '' && fornRaw !== null && fornRaw !== undefined
    ? Number(fornRaw)
    : null;

  if (temCampoFornecedor && fornecedorId !== null && (!Number.isInteger(fornecedorId) || fornecedorId <= 0)) {
    return res.status(400).json({ error: 'Fornecedor inválido.' });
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

    let message = 'Insumo atualizado.';

    if (temCampoFornecedor) {
      const [saldos] = await conn.query(
        'SELECT id, fornecedor_id FROM estoque_saldos WHERE insumo_id = ? FOR UPDATE',
        [id]
      );

      if (saldos.length === 0) {
        if (fornecedorId !== null) {
          await conn.query(
            `INSERT INTO estoque_saldos
              (insumo_id, fornecedor_id, saldo_atual, estoque_minimo, atualizado_por)
             VALUES (?, ?, 0, 1, ?)`,
            [Number(id), fornecedorId, req.user.id]
          );
          message = 'Insumo atualizado e vinculado ao Estoque.';
        }
      } else if (saldos.length === 1) {
        const atualForn = saldos[0].fornecedor_id !== null ? Number(saldos[0].fornecedor_id) : null;
        if (atualForn !== fornecedorId) {
          await conn.query(
            'UPDATE estoque_saldos SET fornecedor_id = ?, atualizado_por = ? WHERE id = ?',
            [fornecedorId, req.user.id, saldos[0].id]
          );
        }
      } else {
        message = 'Insumo atualizado. Como há mais de um registro no Estoque, os fornecedores não foram alterados.';
      }
    }

    await conn.commit();
    res.json({ message });
  } catch (err) {
    await conn.rollback();
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Já existe um insumo igual cadastrado.' });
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