const express = require('express');
const { stocklyPool } = require('../config/db');
const { agendarTreinoLeila } = require('../services/leilaTrainer');

const router = express.Router();

const ehMultiploMeio = (n) =>
  Number.isFinite(n) && n >= 0 && Math.abs(n * 2 - Math.round(n * 2)) < 1e-6;

// Lista estoque com filtros (categoria, material, alerta, busca)
router.get('/', async (req, res) => {
  try {
    const { categoria, material, alerta, busca } = req.query;
    const where = [];
    const params = [];

    if (categoria) {
      where.push('categoria_slug = ?');
      params.push(categoria);
    }
    if (material) {
      where.push('material = ?');
      params.push(material.toUpperCase());
    }
    if (alerta) {
      where.push('estado_alerta = ?');
      params.push(alerta.toUpperCase());
    }
    if (busca) {
      where.push('(modelo LIKE ? OR medida LIKE ? OR fornecedor LIKE ? OR chapa_modelos LIKE ?)');
      const term = `%${busca.trim()}%`;
      params.push(term, term, term, term);
    }

    const sql = `
      SELECT * FROM vw_estoque_alertas
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY categoria_id, FIELD(material, 'PARDO', 'BRANCO', 'NA'),
               FIELD(estado_alerta, 'SEM_ESTOQUE', 'COMPRAR', 'OK'),
               modelo, medida
    `;

    const [rows] = await stocklyPool.query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error('Erro listar estoque:', err);
    res.status(500).json({ error: 'Erro ao consultar estoque.' });
  }
});

// Ajuste manual de saldo / estoque mínimo / qtd sugerida + auditoria
router.patch('/:id', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const { id } = req.params;
    const { saldo_atual, qtd_chapas, estoque_minimo, qtd_sugerida_compra, observacao, motivo } = req.body;

    await conn.beginTransaction();

    const [[atual]] = await conn.query(`
      SELECT es.*, c.unidade_estoque
      FROM estoque_saldos es
      JOIN insumos i ON i.id = es.insumo_id
      JOIN categorias_insumo c ON c.id = i.categoria_id
      WHERE es.id = ? FOR UPDATE
    `, [id]);

    if (!atual) {
      await conn.rollback();
      return res.status(404).json({ error: 'Item de estoque não encontrado.' });
    }

    const novoSaldo = saldo_atual !== undefined ? Number(saldo_atual) : Number(atual.saldo_atual);
    const novoMinimo = estoque_minimo !== undefined ? Number(estoque_minimo) : Number(atual.estoque_minimo);

    if (!Number.isFinite(novoSaldo) || novoSaldo < 0 || !Number.isFinite(novoMinimo) || novoMinimo < 0) {
      await conn.rollback();
      return res.status(400).json({ error: 'Informe valores numéricos válidos e maiores ou iguais a zero.' });
    }

    if (atual.unidade_estoque === 'pallet' && (!ehMultiploMeio(novoSaldo) || !ehMultiploMeio(novoMinimo))) {
      await conn.rollback();
      return res.status(400).json({
        error: 'Para pallets, informe apenas inteiros ou meio pallet (ex.: 0, 0.5, 1, 1.5).'
      });
    }

    const novaQtdChapas = qtd_chapas !== undefined
      ? (qtd_chapas === '' || qtd_chapas === null ? null : Number(qtd_chapas))
      : atual.qtd_chapas;

    if (novaQtdChapas !== null && (!Number.isInteger(novaQtdChapas) || novaQtdChapas < 0)) {
      await conn.rollback();
      return res.status(400).json({ error: 'Informe uma quantidade de chapas inteira e maior ou igual a zero.' });
    }

    const novaSugestao = qtd_sugerida_compra !== undefined
      ? (qtd_sugerida_compra === '' || qtd_sugerida_compra === null ? null : Number(qtd_sugerida_compra))
      : atual.qtd_sugerida_compra;
    const novaObs = observacao !== undefined ? observacao : atual.observacao;

    await conn.query(
      `UPDATE estoque_saldos
       SET saldo_atual = ?, qtd_chapas = ?, estoque_minimo = ?, qtd_sugerida_compra = ?, observacao = ?, atualizado_por = ?
       WHERE id = ?`,
      [novoSaldo, novaQtdChapas, novoMinimo, novaSugestao, novaObs, req.user.id, id]
    );

    const delta = Number((novoSaldo - Number(atual.saldo_atual)).toFixed(2));
    if (delta !== 0) {
      await conn.query(
        `INSERT INTO movimentacoes_estoque
          (estoque_saldo_id, tipo, saldo_anterior, quantidade_delta, saldo_posterior, motivo, usuario_id, usuario_nome)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          delta < 0 ? 'SAIDA_PRODUCAO' : 'AJUSTE_MANUAL',
          atual.saldo_atual,
          delta,
          novoSaldo,
          motivo || 'Atualização direta na tabela de estoque',
          req.user.id,
          req.user.nome
        ]
      );
    }

    await conn.commit();
    agendarTreinoLeila('ajuste_estoque', 3000);
    const [[atualizado]] = await stocklyPool.query(
      'SELECT * FROM vw_estoque_alertas WHERE estoque_id = ?',
      [id]
    );
    res.json(atualizado);
  } catch (err) {
    await conn.rollback();
    console.error('Erro atualizar estoque:', err);
    res.status(500).json({ error: 'Não foi possível atualizar o estoque.' });
  } finally {
    conn.release();
  }
});

module.exports = router;