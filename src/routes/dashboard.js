const express = require('express');
const { stocklyPool } = require('../config/db');

const router = express.Router();

router.get('/resumo', async (req, res) => {
  try {
    const [
      [[kpisEstoque]],
      [[kpisCompras]],
      [alertasCriticos],
      [categorias],
      [chapasQualidade],
      [comprasPorCategoria]
    ] = await Promise.all([
      stocklyPool.query(`
        SELECT
          COALESCE(SUM(CASE WHEN categoria_slug = 'chapas' THEN saldo_atual ELSE 0 END), 0) AS total_pallets_chapas,
          COALESCE(SUM(CASE WHEN estado_alerta = 'COMPRAR' THEN 1 ELSE 0 END), 0) AS comprar,
          COALESCE(SUM(CASE WHEN estado_alerta = 'SEM_ESTOQUE' THEN 1 ELSE 0 END), 0) AS sem_estoque
        FROM vw_estoque_alertas
      `),
      stocklyPool.query(`
        SELECT
          COUNT(*) AS pedidos_abertos,
          COALESCE(SUM(CASE WHEN status = 'ABERTO' THEN 1 ELSE 0 END), 0) AS abertos,
          COALESCE(SUM(CASE WHEN status = 'PARCIAL' THEN 1 ELSE 0 END), 0) AS parciais,
          COALESCE(SUM(CASE WHEN previsao_entrega IS NOT NULL AND previsao_entrega < CURDATE() THEN 1 ELSE 0 END), 0) AS atrasados
        FROM pedidos_compra
        WHERE status IN ('ABERTO', 'PARCIAL')
      `),
      stocklyPool.query(`
        SELECT * FROM vw_estoque_alertas
        WHERE estado_alerta IN ('SEM_ESTOQUE', 'COMPRAR')
        ORDER BY FIELD(estado_alerta, 'SEM_ESTOQUE', 'COMPRAR'), categoria_id, material, medida
        LIMIT 30
      `),
      stocklyPool.query(`
        SELECT
          categoria_id,
          categoria,
          categoria_slug,
          COUNT(*) AS total_itens,
          COALESCE(SUM(CASE WHEN saldo_atual > 0 THEN 1 ELSE 0 END), 0) AS com_saldo,
          COALESCE(SUM(CASE WHEN estado_alerta = 'COMPRAR' THEN 1 ELSE 0 END), 0) AS comprar,
          COALESCE(SUM(CASE WHEN estado_alerta = 'SEM_ESTOQUE' THEN 1 ELSE 0 END), 0) AS sem_estoque
        FROM vw_estoque_alertas
        GROUP BY categoria_id, categoria, categoria_slug
        ORDER BY sem_estoque DESC, comprar DESC, total_itens DESC
      `),
      stocklyPool.query(`
        SELECT
          material,
          COUNT(*) AS total_itens,
          COALESCE(SUM(CASE WHEN saldo_atual > 0 THEN 1 ELSE 0 END), 0) AS com_saldo,
          COALESCE(SUM(saldo_atual), 0) AS total_pallets
        FROM vw_estoque_alertas
        WHERE categoria_slug = 'chapas'
        GROUP BY material
        ORDER BY FIELD(material, 'PARDO', 'BRANCO', 'NA')
      `),
      stocklyPool.query(`
        SELECT
          c.nome AS categoria,
          COUNT(p.id) AS total_pedidos,
          COALESCE(SUM(CASE WHEN p.previsao_entrega IS NOT NULL AND p.previsao_entrega < CURDATE() THEN 1 ELSE 0 END), 0) AS atrasados
        FROM pedidos_compra p
        JOIN categorias_insumo c ON c.id = p.categoria_id
        WHERE p.status IN ('ABERTO', 'PARCIAL')
        GROUP BY c.id, c.nome
        ORDER BY total_pedidos DESC
      `)
    ]);

    res.json({
      kpisEstoque,
      kpisCompras,
      alertasCriticos,
      detalhes: {
        categorias,
        chapasQualidade,
        comprasPorCategoria
      }
    });
  } catch (err) {
    console.error('Erro dashboard resumo:', err);
    res.status(500).json({ error: 'Erro ao carregar resumo do dashboard.' });
  }
});

module.exports = router;