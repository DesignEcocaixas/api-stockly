const express = require('express');
const path = require('path');
const { spawn } = require('child_process');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { stocklyPool, ecoflowPool } = require('../config/db');

const router = express.Router();

const normalizar = (txt = '') =>
  String(txt)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

const limparMarkdown = (txt = '') =>
  String(txt).replace(/\*\*(.+?)\*\*/g, '$1').replace(/\*(.+?)\*/g, '$1');

const limparParaPdf = (txt = '') =>
  limparMarkdown(txt)
    .replace(/→/g, '->')
    .replace(/•/g, '-')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '');

const fmtDataBR = (iso) => {
  if (!iso) return '';
  const str = String(iso).slice(0, 10);
  const partes = str.split('-');
  if (partes.length !== 3) return str;
  return `${partes[2]}/${partes[1]}/${partes[0]}`;
};

const fmtQtd = (valor, unidade = '') => {
  const num = Number(valor || 0);
  const ajustado = unidade === 'pallet' ? Math.round(num * 2) / 2 : num;
  return ajustado.toLocaleString('pt-BR', {
    maximumFractionDigits: unidade === 'pallet' ? 1 : 2
  });
};

const parseJsonSafe = (val, fallback = null) => {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return fallback; }
};

const ALIASES_BASE = {
  klaibin: 'klabin',
  fortilane: 'fortilene',
  fortiline: 'fortilene',
  plast: 'plastpak',
  rigesa: 'rigezza'
};

function extrairMedida(texto) {
  const m = texto.match(/\b(\d{2,4})\s*(?:x|por|\*)\s*(\d{2,4})\b/i);
  if (!m) return null;
  return {
    direta: `${m[1]} x ${m[2]}`,
    invertida: `${m[2]} x ${m[1]}`
  };
}

const normChapa = (txt = '') =>
  normalizar(txt).replace(/\s*x\s*/g, 'x').replace(/\s+/g, ' ').trim();

function extrairCodigoChapa(textoNorm, medidaMatch) {
  if (medidaMatch?.direta) return medidaMatch.direta;

  const stop = new Set([
    'pardo', 'parda', 'branco', 'branca', 'de', 'do', 'da', 'com', 'para',
    'que', 'qual', 'quais', 'em', 'no', 'na', 'essa', 'esta', 'uma', 'um',
    'caixa', 'caixas', 'modelo', 'modelos', 'se', 'faz', 'fazem'
  ]);

  const mChapa = textoNorm.match(/\b(?:chapa|tamanho)\s+(?:de\s+|do\s+|da\s+)?([a-z0-9][a-z0-9._/-]{0,24})\b/);
  if (mChapa && !stop.has(mChapa[1])) {
    return mChapa[1].toUpperCase();
  }

  const mCod = textoNorm.match(/\b([a-z]{1,2}\d{1,3})\b/);
  if (mCod && !stop.has(mCod[1])) return mCod[1].toUpperCase();

  return null;
}

function bateValorChapa(valorCampo, chaves) {
  const campoNorm = normChapa(valorCampo);
  if (!campoNorm) return false;

  for (const chave of chaves) {
    const c = normChapa(chave);
    if (!c) continue;
    if (campoNorm === c) return true;
    const esc = c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Limite de palavra impede que "c1" dê falso positivo em "c10" ou "c12"
    if (new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(campoNorm)) return true;
  }
  return false;
}

async function buscarCaixasPorChapa(chavesBusca) {
  const resultados = [];
  const vistos = new Set();

  const adicionar = (chapa, referencia, detalhe, origem) => {
    const refLimpa = String(referencia || '').trim();
    if (!refLimpa) return;
    const chave = normalizar(refLimpa);
    if (vistos.has(chave)) return;
    vistos.add(chave);
    resultados.push({
      chapa: String(chapa || '').trim(),
      referencia: refLimpa,
      detalhe: String(detalhe || '-').trim() || '-',
      origem
    });
  };

  // 1. Consulta na tabela `insumos` (modelo -> chapa, chapa_modelos -> modelos feitos)
  try {
    const [rowsInsumos] = await stocklyPool.query(`
      SELECT modelo, medida, material, chapa_modelos
      FROM insumos
      WHERE ativo = 1
        AND chapa_modelos IS NOT NULL
        AND TRIM(chapa_modelos) <> ''
      ORDER BY modelo ASC, medida ASC
    `);

    for (const r of rowsInsumos) {
      if (bateValorChapa(r.modelo, chavesBusca) || bateValorChapa(r.medida, chavesBusca)) {
        const detalhe = [r.medida, r.material !== 'NA' ? r.material : null].filter(Boolean).join(' • ') || '-';
        const modelos = String(r.chapa_modelos)
          .split(/[,;\n]+/)
          .map(m => m.trim())
          .filter(Boolean);

        for (const mod of modelos) {
          adicionar(r.modelo, mod, detalhe, 'Catálogo');
        }
      }
    }
  } catch (insErr) {
    console.warn('Assistente: aviso ao consultar insumos (modelo/chapa_modelos):', insErr.message);
  }

  // 2. Consulta na base aprendida no Stockly (`assistente_chapa_caixas`)
  try {
    const [rowsAprendidas] = await stocklyPool.query(`
      SELECT chapa_codigo, chapa_normalizada, modelo_caixa, observacao
      FROM assistente_chapa_caixas
      ORDER BY modelo_caixa ASC
    `);

    for (const r of rowsAprendidas) {
      if (bateValorChapa(r.chapa_codigo, chavesBusca) || bateValorChapa(r.chapa_normalizada, chavesBusca)) {
        adicionar(r.chapa_codigo, r.modelo_caixa, r.observacao || '-', 'Aprendido');
      }
    }
  } catch (stErr) {
    console.warn('Assistente: aviso ao consultar assistente_chapa_caixas:', stErr.message);
  }

  return resultados;
}

const SINONIMOS_COLUNAS = {
  'qualidade': 'material',
  'nome material': 'modelo',
  'sugestao': 'sug. compra',
  'sugestao de compra': 'sug. compra',
  'sug compra': 'sug. compra',
  'saldo': 'saldo atual',
  'estoque minimo': 'minimo',
  'previsao': 'prev. entrega',
  'previsao de entrega': 'prev. entrega',
  'prev entrega': 'prev. entrega',
  'obs': 'observacao',
  'ref': 'modelos da chapa',
  'referencia': 'modelos da chapa',
  'codigo referencia': 'modelos da chapa',
  'chapa modelos': 'modelos da chapa',
  'unidade estoque': 'un. estoque',
  'unidade de estoque': 'un. estoque',
  'unidade compra': 'un. compra',
  'unidade de compra': 'un. compra',
  'prazo': 'prazo medio'
};

function aplicarRemocaoColunas(q, relatorio, tabela) {
  if (!relatorio || !Array.isArray(relatorio.colunas) || relatorio.colunas.length <= 1) {
    return [];
  }

  const trechos = [];
  const regexes = [
    /(?:remov(?:er|endo|a)|tir(?:ar|ando|e)|exclu(?:ir|indo|a)|ocult(?:ar|ando|e)|omit(?:ir|indo|a)|desconsider(?:ar|ando|e))\s+(?:as?\s+colunas?\s+)?([^?.!]+)/g,
    /\bsem\s+(?:as?\s+colunas?\s+)?([^?.!]+)/g
  ];

  for (const rx of regexes) {
    let m;
    while ((m = rx.exec(q)) !== null) {
      trechos.push(m[1]);
    }
  }

  if (!trechos.length) return [];

  const candidatos = new Set();
  for (const trecho of trechos) {
    const limpo = trecho
      .replace(/\b(?:do relatorio|da planilha|no excel|no pdf|em excel|em pdf|por favor)\b/g, ' ')
      .trim();

    limpo
      .split(/[,;/]+|\s+e\s+|\s+ou\s+/)
      .map(t => normalizar(t).replace(/^a\s+coluna\s+|^as\s+colunas\s+|^coluna\s+/, '').trim())
      .filter(t => t && t !== 'estoque')
      .forEach(t => candidatos.add(SINONIMOS_COLUNAS[t] || t));
  }

  if (!candidatos.size) return [];

  const indicesRemover = new Set();
  relatorio.colunas.forEach((col, idx) => {
    const colNorm = normalizar(col);
    for (const cand of candidatos) {
      if (
        colNorm === cand ||
        (cand.length >= 4 && colNorm.includes(cand)) ||
        (colNorm.length >= 4 && cand.includes(colNorm))
      ) {
        indicesRemover.add(idx);
        break;
      }
    }
  });

  // Garante que ao menos 1 coluna permaneça no relatório
  if (!indicesRemover.size || indicesRemover.size >= relatorio.colunas.length) {
    return [];
  }

  const removidas = relatorio.colunas.filter((_, idx) => indicesRemover.has(idx));
  relatorio.colunas = relatorio.colunas.filter((_, idx) => !indicesRemover.has(idx));
  relatorio.linhas = relatorio.linhas.map(row => row.filter((_, idx) => !indicesRemover.has(idx)));

  if (tabela && Array.isArray(tabela.colunas) && tabela.colunas.length > 1) {
    const removidasNorm = new Set(removidas.map(normalizar));
    const idxTabRemover = new Set();
    tabela.colunas.forEach((col, idx) => {
      const cNorm = normalizar(col);
      if (removidasNorm.has(cNorm) || Array.from(candidatos).some(c => c === cNorm || (c.length >= 4 && cNorm.includes(c)))) {
        idxTabRemover.add(idx);
      }
    });
    if (idxTabRemover.size > 0 && idxTabRemover.size < tabela.colunas.length) {
      tabela.colunas = tabela.colunas.filter((_, idx) => !idxTabRemover.has(idx));
      tabela.linhas = tabela.linhas.map(row => row.filter((_, idx) => !idxTabRemover.has(idx)));
    }
  }

  return removidas;
}

// ==================== 1. SUGESTÕES PROATIVAS ====================
router.get('/sugestoes', async (req, res) => {
  try {
    const [estoque] = await stocklyPool.query(`
      SELECT v.*, ap.chapas_por_pallet_medio, ap.consumo_diario_medio,
             ap.lote_padrao_compra, ap.minimo_sugerido
      FROM vw_estoque_alertas v
      LEFT JOIN assistente_padroes ap ON ap.insumo_id = v.insumo_id
      ORDER BY FIELD(v.estado_alerta, 'SEM_ESTOQUE', 'COMPRAR', 'OK'), v.categoria_id, v.material, v.medida
    `);

    const [transitoRows] = await stocklyPool.query(`
      SELECT pi.insumo_id,
             SUM(GREATEST(pi.qtd_pedida - pi.qtd_recebida, 0)) AS qtd_em_transito,
             MIN(p.previsao_entrega) AS proxima_entrega,
             GROUP_CONCAT(DISTINCT f.nome ORDER BY f.nome SEPARATOR ', ') AS fornecedores_pedido
      FROM pedido_itens pi
      JOIN pedidos_compra p ON p.id = pi.pedido_id
      JOIN fornecedores f ON f.id = p.fornecedor_id
      WHERE p.status IN ('ABERTO', 'PARCIAL')
        AND pi.status_item IN ('PENDENTE', 'PARCIAL')
      GROUP BY pi.insumo_id
    `);
    const transitoMap = new Map(transitoRows.map(r => [r.insumo_id, r]));

    let ecoflowResumo = { conectado: false, vol_30d: 0, vol_30d_anterior: 0, variacao_pct: 0, fator_demanda: 1 };
    let precosCaixas = [];

    try {
      const [[demanda]] = await ecoflowPool.query(`
        SELECT
          COALESCE(SUM(CASE WHEN ce.data_criacao >= DATE_SUB(CURDATE(), INTERVAL 30 DAY) THEN cei.quantidade ELSE 0 END), 0) AS vol_30d,
          COALESCE(SUM(CASE WHEN ce.data_criacao >= DATE_SUB(CURDATE(), INTERVAL 60 DAY)
                             AND ce.data_criacao < DATE_SUB(CURDATE(), INTERVAL 30 DAY) THEN cei.quantidade ELSE 0 END), 0) AS vol_30d_anterior
        FROM caderno_entregas ce
        JOIN caderno_entregas_itens cei ON ce.id = cei.caderno_id
        WHERE ce.data_criacao >= DATE_SUB(CURDATE(), INTERVAL 60 DAY)
      `);
      const volAtual = Number(demanda?.vol_30d || 0);
      const volAnt = Number(demanda?.vol_30d_anterior || 0);
      const variacaoPct = volAnt > 0 ? Number((((volAtual - volAnt) / volAnt) * 100).toFixed(1)) : 0;
      const fatorDemanda = Number(Math.min(1.4, Math.max(0.85, volAnt > 0 ? volAtual / volAnt : 1)).toFixed(2));
      ecoflowResumo = { conectado: true, vol_30d: volAtual, vol_30d_anterior: volAnt, variacao_pct: variacaoPct, fator_demanda: fatorDemanda };

      const [caixas] = await ecoflowPool.query(`
        SELECT c.modelo, c.preco_parda, c.preco_branca, f.nome AS fornecedor_nome
        FROM caixas c LEFT JOIN fornecedores f ON f.id = c.fornecedor_id
      `);
      precosCaixas = caixas || [];
    } catch (ecoErr) {
      console.warn('Assistente: aviso Ecoflow:', ecoErr.message);
    }

    const recomendacoes = [];
    for (const item of estoque) {
      const saldo = Number(item.saldo_atual || 0);
      const minimo = Number(item.estoque_minimo || 1);
      const emTransito = transitoMap.get(item.insumo_id);
      const qtdTransito = Number(emTransito?.qtd_em_transito || 0);
      const consumoDiario = Number(item.consumo_diario_medio || 0);
      const diasCobertura = consumoDiario > 0 ? Math.floor(saldo / consumoDiario) : null;

      const riscoCurtoPrazo = diasCobertura !== null && diasCobertura <= 7;
      if (item.estado_alerta === 'OK' && !riscoCurtoPrazo) continue;

      const baseSugestao = item.lote_padrao_compra
        ? Number(item.lote_padrao_compra)
        : (item.qtd_sugerida_compra ? Number(item.qtd_sugerida_compra) : null);

      let qtdRecomendada;
      if (baseSugestao) {
        const ajustada = baseSugestao * ecoflowResumo.fator_demanda;
        qtdRecomendada = item.categoria_slug === 'chapas'
          ? Math.max(500, Math.ceil(ajustada / 500) * 500)
          : Math.max(1, Math.ceil(ajustada));
      } else {
        const deficit = Math.max(1, Math.ceil((minimo * 1.5 - saldo) * ecoflowResumo.fator_demanda));
        qtdRecomendada = item.categoria_slug === 'chapas' ? deficit * 5000 : deficit;
      }

      const qtdLiquida = Math.max(0, qtdRecomendada - qtdTransito);
      let prioridade = 'ATENCAO';
      if (qtdTransito > 0 && qtdLiquida === 0) prioridade = 'EM_TRANSITO';
      else if (item.estado_alerta === 'SEM_ESTOQUE') prioridade = 'CRITICA';
      else if (item.estado_alerta === 'COMPRAR' || riscoCurtoPrazo) prioridade = 'ALTA';

      let refEcoflow = null;
      if (item.categoria_slug === 'chapas' && precosCaixas.length) {
        const modNorm = normalizar(item.modelo);
        const campoPreco = item.material === 'BRANCO' ? 'preco_branca' : 'preco_parda';
        const compativeis = precosCaixas
          .filter(c => c.modelo && normalizar(c.modelo).includes(modNorm) && Number(c[campoPreco]) > 0)
          .sort((a, b) => Number(a[campoPreco]) - Number(b[campoPreco]));
        if (compativeis.length) {
          refEcoflow = { fornecedor: compativeis[0].fornecedor_nome, modelo: compativeis[0].modelo, preco: Number(compativeis[0][campoPreco]) };
        }
      }

      const motivos = [];
      if (item.estado_alerta === 'SEM_ESTOQUE') {
        motivos.push(`Saldo zerado (mínimo: ${fmtQtd(minimo, item.unidade_estoque)} ${item.unidade_estoque}).`);
      } else if (item.estado_alerta === 'COMPRAR') {
        motivos.push(`Saldo em ${fmtQtd(saldo, item.unidade_estoque)} ${item.unidade_estoque} (mínimo: ${fmtQtd(minimo, item.unidade_estoque)}).`);
      }
      if (diasCobertura !== null) motivos.push(`Padrão de saída estima cobertura de ~${diasCobertura} dias.`);
      if (item.lote_padrao_compra) motivos.push(`Lote padrão aprendido: ${Number(item.lote_padrao_compra).toLocaleString('pt-BR')} ${item.unidade_compra}.`);
      if (qtdTransito > 0) {
        const prev = emTransito.proxima_entrega ? fmtDataBR(emTransito.proxima_entrega) : 'sem previsão';
        motivos.push(`Em trânsito: ${qtdTransito.toLocaleString('pt-BR')} ${item.unidade_compra} (${emTransito.fornecedores_pedido}, prev. ${prev}).`);
      }

      recomendacoes.push({
        estoque_id: item.estoque_id,
        insumo_id: item.insumo_id,
        categoria_id: item.categoria_id,
        categoria: item.categoria,
        material: item.material,
        medida: item.medida,
        modelo: item.modelo,
        fornecedor_id: item.fornecedor_id,
        fornecedor: item.fornecedor,
        saldo_atual: saldo,
        estoque_minimo: minimo,
        unidade_estoque: item.unidade_estoque,
        unidade_compra: item.unidade_compra,
        qtd_em_transito: qtdTransito,
        qtd_sugerida: qtdLiquida > 0 ? qtdLiquida : qtdRecomendada,
        prioridade,
        dias_cobertura: diasCobertura,
        ref_ecoflow: refEcoflow,
        justificativa: motivos.join(' ')
      });
    }

    const ordem = { CRITICA: 1, ALTA: 2, ATENCAO: 3, EM_TRANSITO: 4 };
    recomendacoes.sort((a, b) => ordem[a.prioridade] - ordem[b.prioridade]);

    res.json({
      gerado_em: new Date().toISOString(),
      ecoflow: ecoflowResumo,
      totais: {
        criticas: recomendacoes.filter(r => r.prioridade === 'CRITICA').length,
        altas: recomendacoes.filter(r => r.prioridade === 'ALTA').length,
        em_transito: recomendacoes.filter(r => r.prioridade === 'EM_TRANSITO').length,
        total: recomendacoes.length
      },
      recomendacoes
    });
  } catch (err) {
    console.error('Erro assistente sugestões:', err);
    res.status(500).json({ error: 'Não foi possível gerar sugestões de compra.' });
  }
});

// ==================== 2. BADGES (CHIPS) DINÂMICOS BASEADOS EM PADRÕES ====================
router.get('/chips', async (req, res) => {
  try {
    const chips = [];
    const vistos = new Set();
    const addChip = (label, pergunta, origem = 'padrao') => {
      const chave = normalizar(pergunta);
      if (vistos.has(chave) || chips.length >= 6) return;
      vistos.add(chave);
      chips.push({ label, pergunta, origem });
    };

    const [topPerguntas] = await stocklyPool.query(`
      SELECT pergunta, COUNT(*) AS freq
      FROM assistente_chat_logs
      WHERE respondida = 1 AND CHAR_LENGTH(pergunta) <= 60
      GROUP BY pergunta
      ORDER BY freq DESC, MAX(criado_em) DESC
      LIMIT 2
    `);
    for (const row of topPerguntas) {
      const lbl = row.pergunta.length > 26 ? row.pergunta.slice(0, 24) + '…' : row.pergunta;
      addChip(lbl, row.pergunta, 'frequente');
    }

    const [topCritico] = await stocklyPool.query(`
      SELECT v.medida, v.modelo, v.material, COALESCE(ap.consumo_diario_medio, 0) AS consumo
      FROM vw_estoque_alertas v
      LEFT JOIN assistente_padroes ap ON ap.insumo_id = v.insumo_id
      WHERE v.estado_alerta IN ('SEM_ESTOQUE', 'COMPRAR') AND v.medida IS NOT NULL
      ORDER BY consumo DESC, FIELD(v.estado_alerta, 'SEM_ESTOQUE', 'COMPRAR')
      LIMIT 1
    `);
    if (topCritico.length) {
      const c = topCritico[0];
      const mat = c.material !== 'NA' ? ` ${c.material.toLowerCase()}` : '';
      addChip(`Crítico: ${c.medida}`, `Estoque de ${c.medida}${mat}`, 'alerta');
    }

    const [topForn] = await stocklyPool.query(`
      SELECT f.nome, s.taxa_atraso_pct, s.total_pedidos_analisados
      FROM assistente_fornecedor_stats s
      JOIN fornecedores f ON f.id = s.fornecedor_id
      WHERE s.total_pedidos_analisados > 0
      ORDER BY s.taxa_atraso_pct DESC, s.total_pedidos_analisados DESC
      LIMIT 1
    `);
    if (topForn.length) {
      addChip(`Padrão ${topForn[0].nome}`, `Qual o padrão de prazo da ${topForn[0].nome}?`, 'padrao');
    }

    addChip('Sem estoque', 'Quais itens estão sem estoque?', 'base');
    addChip('Pedidos abertos', 'Pedidos em aberto', 'base');
    addChip('Relatório estoque', 'Gerar relatório de estoque geral', 'base');
    addChip('Fornecedores', 'Temos quantos fornecedores hoje?', 'base');

    res.json(chips);
  } catch (err) {
    console.error('Erro chips assistente:', err);
    res.status(500).json({ error: 'Erro ao carregar sugestões rápidas.' });
  }
});

// ==================== 3. HISTÓRICO SALVO (CONSULTA FUTURA VIA API) ====================
router.get('/chat/historico', async (req, res) => {
  try {
    const limite = Math.min(100, Math.max(5, Number(req.query.limite || 25)));
    const [rows] = await stocklyPool.query(`
      SELECT id, usuario_id, usuario_nome, pergunta, intencao, respondida,
             resposta_texto, resposta_tabela_json, resposta_acoes_json, criado_em
      FROM assistente_chat_logs
      WHERE resposta_texto IS NOT NULL
      ORDER BY id DESC
      LIMIT ?
    `, [limite]);

    const historico = rows.reverse().map(r => ({
      id: r.id,
      usuario_nome: r.usuario_nome || 'Equipe',
      pergunta: r.pergunta,
      intencao: r.intencao,
      respondida: Boolean(r.respondida),
      resposta: r.resposta_texto,
      tabela: parseJsonSafe(r.resposta_tabela_json, null),
      acoes: parseJsonSafe(r.resposta_acoes_json, []),
      criado_em: r.criado_em
    }));

    res.json(historico);
  } catch (err) {
    console.error('Erro histórico chat:', err);
    res.status(500).json({ error: 'Erro ao carregar histórico de conversas.' });
  }
});

// ==================== 4. ENSINAR SINÔNIMOS GLOBAIS (UM OU VÁRIOS) ====================
router.post('/sinonimos', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const origemRaw = String(req.body.termo_origem || '');
    const termoDestino = normalizar(req.body.termo_destino || '');
    const tipo = ['FORNECEDOR', 'MATERIAL', 'MEDIDA', 'GERAL'].includes(req.body.tipo)
      ? req.body.tipo
      : 'GERAL';

    const termosOrigem = Array.from(
      new Set(
        origemRaw
          .split(/[,;\n]+/)
          .map(t => normalizar(t).slice(0, 100))
          .filter(t => t && t !== termoDestino)
      )
    );

    if (!termosOrigem.length || !termoDestino) {
      return res.status(400).json({
        error: 'Informe ao menos uma palavra-chave válida (diferente do significado oficial) e o destino.'
      });
    }

    await conn.beginTransaction();

    for (const termo of termosOrigem) {
      await conn.query(`
        INSERT INTO assistente_sinonimos (termo_origem, termo_destino, tipo, origem, criado_por_nome)
        VALUES (?, ?, ?, 'MANUAL', ?)
        ON DUPLICATE KEY UPDATE
          termo_destino = VALUES(termo_destino),
          tipo = VALUES(tipo),
          origem = 'MANUAL'
      `, [termo, termoDestino, tipo, req.user.nome || 'Equipe']);
    }

    await conn.commit();

    const listaFmt = termosOrigem.map(t => `"${t}"`).join(', ');
    res.status(201).json({
      message:
        termosOrigem.length === 1
          ? `Aprendido globalmente: ${listaFmt} -> "${termoDestino}".`
          : `${termosOrigem.length} palavras-chave aprendidas globalmente (${listaFmt}) -> "${termoDestino}".`,
      total: termosOrigem.length,
      termos_origem: termosOrigem,
      termo_destino: termoDestino
    });
  } catch (err) {
    await conn.rollback();
    console.error('Erro salvar sinônimo:', err);
    res.status(500).json({ error: 'Não foi possível salvar o aprendizado.' });
  } finally {
    conn.release();
  }
});

// ==================== 4B. ENSINAR RELAÇÃO CHAPA -> CAIXAS (GLOBAL) ====================
router.post('/chapa-caixas', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const chapaCodigo = String(req.body.chapa || '').trim().toUpperCase().slice(0, 80);
    const chapaNorm = normChapa(chapaCodigo);
    const modelosRaw = String(req.body.modelos || '');
    const observacao = String(req.body.observacao || '').trim().slice(0, 255) || null;

    const modelos = Array.from(
      new Set(
        modelosRaw
          .split(/[,;\n]+/)
          .map(m => m.trim().slice(0, 160))
          .filter(Boolean)
      )
    );

    if (!chapaNorm || !modelos.length) {
      return res.status(400).json({
        error: 'Informe o código/tamanho da chapa e ao menos um modelo de caixa.'
      });
    }

    await conn.beginTransaction();

    for (const modelo of modelos) {
      await conn.query(`
        INSERT INTO assistente_chapa_caixas
          (chapa_codigo, chapa_normalizada, modelo_caixa, observacao, criado_por_nome)
        VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          chapa_codigo = VALUES(chapa_codigo),
          observacao = COALESCE(VALUES(observacao), observacao)
      `, [chapaCodigo, chapaNorm, modelo, observacao, req.user?.nome || 'Equipe']);
    }

    await conn.commit();

    res.status(201).json({
      message:
        modelos.length === 1
          ? `Aprendido: chapa ${chapaCodigo} -> "${modelos[0]}".`
          : `${modelos.length} modelos vinculados à chapa ${chapaCodigo} com sucesso!`,
      chapa: chapaCodigo,
      modelos
    });
  } catch (err) {
    await conn.rollback();
    console.error('Erro salvar chapa-caixas:', err);
    res.status(500).json({ error: 'Não foi possível salvar os modelos dessa chapa.' });
  } finally {
    conn.release();
  }
});

// ==================== 5. CHAT INTERATIVO (COM SUPORTE A RELATÓRIOS & CHAPA->CAIXAS) ====================
router.post('/chat', async (req, res) => {
  try {
    const perguntaOriginal = String(req.body.pergunta || '').trim();
    if (!perguntaOriginal) {
      return res.status(400).json({ error: 'Digite uma pergunta para o assistente.' });
    }

    let q = normalizar(perguntaOriginal);

    const [sinonimosDb] = await stocklyPool.query(
      'SELECT id, termo_origem, termo_destino FROM assistente_sinonimos ORDER BY CHAR_LENGTH(termo_origem) DESC'
    );

    const sinonimosUsadosIds = [];
    for (const sin of sinonimosDb) {
      const escaped = sin.termo_origem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`\\b${escaped}\\b`, 'g');
      if (regex.test(q)) {
        q = q.replace(regex, sin.termo_destino);
        sinonimosUsadosIds.push(sin.id);
      }
    }
    for (const [errado, certo] of Object.entries(ALIASES_BASE)) {
      q = q.replace(new RegExp(`\\b${errado}\\b`, 'g'), certo);
    }

    if (sinonimosUsadosIds.length) {
      stocklyPool.query(
        'UPDATE assistente_sinonimos SET usos = usos + 1 WHERE id IN (?)',
        [sinonimosUsadosIds]
      ).catch(() => {});
    }

    // Detecta pedido explícito de exportação Excel/PDF no texto
    const querExcel = /\b(excel|xlsx|planilha|xls)\b/.test(q);
    const querPdf = /\b(pdf)\b/.test(q);
    const formatoSolicitado = querExcel ? 'excel' : (querPdf ? 'pdf' : null);
    const querEstoqueGeral =
      /\b(geral|todo|todos|tudo|completo|completa|relatorio)\b/.test(q) &&
      /\b(estoque|insumos|itens|chapas|relatorio|planilha|pdf|excel)\b/.test(q);

    const [fornecedores] = await stocklyPool.query('SELECT id, nome FROM fornecedores WHERE ativo = 1');
    const [categorias] = await stocklyPool.query('SELECT id, nome, slug FROM categorias_insumo WHERE ativo = 1');
    const [insumos] = await stocklyPool.query('SELECT DISTINCT modelo FROM insumos WHERE ativo = 1');

    const fornecedorMatch = fornecedores.find(f => q.includes(normalizar(f.nome)));
    const medidaMatch = extrairMedida(q);
    const materialMatch = /\bbranc[ao]s?\b/.test(q) ? 'BRANCO' : /\bpard[ao]s?\b/.test(q) ? 'PARDO' : null;

    const modelosOrdenados = insumos
      .map(i => i.modelo)
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    const modeloMatch = modelosOrdenados.find(m => q.includes(normalizar(m))) || null;

    const categoriaMatch = categorias.find(c =>
      q.includes(normalizar(c.nome)) ||
      q.includes(c.slug.replace('-', ' ')) ||
      (c.slug === 'chapas' && /\b(chapa|chapas|pallet|pallets|palete|paletes)\b/.test(q)) ||
      (c.slug === 'filme-stretch' && /\b(filme|stretch)\b/.test(q)) ||
      (c.slug === 'fita-adesiva' && /\b(durex|adesiva)\b/.test(q)) ||
      (c.slug === 'fita-arquear' && /\barquear\b/.test(q))
    );

    const entidades = {
      fornecedor: fornecedorMatch?.nome || null,
      medida: medidaMatch?.direta || null,
      modelo: modeloMatch,
      material: materialMatch,
      categoria: categoriaMatch?.nome || null,
      formato_solicitado: formatoSolicitado
    };

    const mencionaEstoque = /\b(estoque|saldo|pallet|pallets|palete|paletes)\b/.test(q);

    const modExato = modeloMatch && bateValorChapa(q, [modeloMatch]) ? modeloMatch : null;

    const perguntaChapaCaixas =
      /\b(caixa|caixas|modelo|modelos|referencia|referencias|produz|produzem|faz|fazem|serve|servem|usa|usam|fabrica|fabricar)\b/.test(q) &&
      (/\b(chapa|chapas|tamanho|[a-z]{1,2}\d{1,3})\b/.test(q) || Boolean(modExato) || Boolean(medidaMatch)) &&
      !mencionaEstoque &&
      !/\b(pedido|pedidos|sem estoque|zerado|zerados)\b/.test(q);

    let intencao = 'CONSULTA_ESTOQUE';
    if (perguntaChapaCaixas) {
      intencao = 'CHAPA_CAIXAS';
    } else if (/\b(padrao|padroes|prazo|atraso|confiabilidade|demora|media|aprender|aprendeu)\b/.test(q)) {
      intencao = 'PADROES';
    } else if (/\b(pedido|pedidos|chegando|transito|aberto|abertos|entrega|entregas|comprei)\b/.test(q)) {
      intencao = 'CONSULTA_PEDIDOS';
    } else if (/\b(sem estoque|zerado|zerados|faltando|acabou)\b/.test(q)) {
      intencao = 'SEM_ESTOQUE';
    } else if (/\b(comprar|abaixo do minimo|repor|reposicao|alerta|alertas)\b/.test(q)) {
      intencao = 'COMPRAR';
    } else if (
      /\bfornecedor(es)?\b/.test(q) &&
      !fornecedorMatch &&
      !medidaMatch &&
      !modeloMatch &&
      !mencionaEstoque
    ) {
      intencao = 'CONSULTA_FORNECEDORES';
    } else if (
      /\bcategoria(s)?\b/.test(q) &&
      !fornecedorMatch &&
      !medidaMatch &&
      !modeloMatch &&
      !mencionaEstoque
    ) {
      intencao = 'CONSULTA_CATEGORIAS';
    } else if (
      (/\bquantos?\s+insumos?\b/.test(q) || (/\b(catalogo|cadastrad[oa]s?)\b/.test(q) && /\binsumo(s)?\b/.test(q))) &&
      !fornecedorMatch &&
      !medidaMatch &&
      !modeloMatch &&
      !mencionaEstoque
    ) {
      intencao = 'CONSULTA_INSUMOS';
    }

    let resposta = '';
    let tabela = null;
    let relatorio = null;
    let acoes = [];
    let respondida = 1;
    let podeEnsinarChapa = false;
    let chapaSugerida = null;

    if (intencao === 'CHAPA_CAIXAS') {
      const chapaOrig = extrairCodigoChapa(normalizar(perguntaOriginal), extrairMedida(normalizar(perguntaOriginal)));
      const chapaExp = extrairCodigoChapa(q, medidaMatch);
      const chapaExibicao = modExato || chapaOrig || chapaExp || '';
      const chavesBusca = Array.from(
        new Set(
          modExato
            ? [modExato, medidaMatch?.direta, medidaMatch?.invertida].filter(Boolean)
            : [chapaOrig, chapaExp, medidaMatch?.direta, medidaMatch?.invertida].filter(Boolean)
        )
      );

      if (!chavesBusca.length) {
        respondida = 0;
        podeEnsinarChapa = true;
        resposta = 'Não identifiquei o código ou nome da chapa na pergunta. Informe algo como *"Quais caixas se faz com a chapa C1?"* ou clique abaixo para ensinar.';
      } else {
        const caixasEncontradas = await buscarCaixasPorChapa(chavesBusca);

        if (!caixasEncontradas.length) {
          respondida = 0;
          podeEnsinarChapa = true;
          chapaSugerida = chapaExibicao;
          resposta = `Ainda não sei quais caixas são produzidas com a chapa **${chapaExibicao}** (não encontrei modelos cadastrados para essa chapa nem na base aprendida). Clique abaixo para ensinar essa informação ao Stockly.`;
        } else {
          podeEnsinarChapa = true;
          chapaSugerida = chapaExibicao;
          resposta = `Com a chapa **${chapaExibicao}**, encontrei **${caixasEncontradas.length} modelo(s)** de caixa:`;

          const colunas = ['Chapa', 'Modelos da Chapa', 'Medida / Detalhe', 'Origem'];
          const linhas = caixasEncontradas.map(c => [c.chapa, c.referencia, c.detalhe, c.origem]);

          tabela = {
            colunas: ['Chapa', 'Modelos da Chapa', 'Origem'],
            linhas: caixasEncontradas.slice(0, 20).map(c => [c.chapa, c.referencia, c.origem])
          };

          relatorio = {
            titulo: `Caixas Produzidas com a Chapa ${chapaExibicao}`,
            subtitulo: `Consulta: "${perguntaOriginal}"`,
            resumo: limparMarkdown(resposta),
            colunas,
            linhas
          };
        }
      }
    } else if (intencao === 'PADROES') {
      const whereF = fornecedorMatch ? 'WHERE f.id = ?' : '';
      const paramsF = fornecedorMatch ? [fornecedorMatch.id] : [];

      const [stats] = await stocklyPool.query(`
        SELECT f.nome, s.prazo_real_medio_dias, s.taxa_atraso_pct,
               s.taxa_entrega_completa_pct, s.total_pedidos_analisados
        FROM fornecedores f
        LEFT JOIN assistente_fornecedor_stats s ON s.fornecedor_id = f.id
        ${whereF}
        ORDER BY COALESCE(s.total_pedidos_analisados, 0) DESC, f.nome
      `, paramsF);

      if (fornecedorMatch && stats.length) {
        const st = stats[0];
        if (st.total_pedidos_analisados > 0) {
          resposta = `Padrão aprendido para **${st.nome}** (${st.total_pedidos_analisados} pedidos analisados): prazo médio real de **${st.prazo_real_medio_dias || '-'} dias**, taxa de entrega completa de **${st.taxa_entrega_completa_pct}%** e índice de atraso de **${st.taxa_atraso_pct}%**.`;
        } else {
          resposta = `Ainda não há pedidos concluídos suficientes da **${st.nome}** para calcular o prazo real. Conforme registrar pedidos e recebimentos, clique em **Recalcular Padrões**.`;
        }
      } else if (stats.length) {
        resposta = `Resumo dos padrões globais aprendidos de **${stats.length} fornecedores**:`;
      } else {
        resposta = 'Os padrões ainda não foram processados. Clique no ícone de cérebro no topo do painel para rodar o aprendizado em Python.';
      }

      if (stats.length) {
        const colunas = ['Fornecedor', 'Prazo Real', 'Completude', 'Atraso', 'Pedidos'];
        const linhas = stats.map(s => [
          s.nome,
          s.prazo_real_medio_dias ? `${s.prazo_real_medio_dias} dias` : '-',
          s.taxa_entrega_completa_pct !== null ? `${s.taxa_entrega_completa_pct}%` : '-',
          s.taxa_atraso_pct !== null ? `${s.taxa_atraso_pct}%` : '-',
          String(s.total_pedidos_analisados || 0)
        ]);
        tabela = { colunas, linhas: linhas.slice(0, 20) };
        relatorio = {
          titulo: fornecedorMatch ? `Padrões de Fornecedor - ${fornecedorMatch.nome}` : 'Padrões de Desempenho dos Fornecedores',
          subtitulo: `Consulta: "${perguntaOriginal}"`,
          resumo: limparMarkdown(resposta),
          colunas,
          linhas
        };
      }
    } else if (intencao === 'CONSULTA_PEDIDOS') {
      const where = ["p.status IN ('ABERTO', 'PARCIAL')"];
      const params = [];
      if (fornecedorMatch) { where.push('p.fornecedor_id = ?'); params.push(fornecedorMatch.id); }
      if (medidaMatch) {
        where.push('(i.medida = ? OR i.medida = ?)');
        params.push(medidaMatch.direta, medidaMatch.invertida);
      }
      if (modeloMatch) { where.push('i.modelo = ?'); params.push(modeloMatch); }
      if (materialMatch) { where.push('i.material = ?'); params.push(materialMatch); }

      const [rows] = await stocklyPool.query(`
        SELECT p.codigo_pedido, f.nome AS fornecedor, c.nome AS categoria,
               p.data_pedido, p.previsao_entrega,
               i.medida, i.modelo, i.material,
               pi.qtd_pedida, pi.qtd_recebida, pi.status_item, c.unidade_compra
        FROM pedido_itens pi
        JOIN pedidos_compra p ON p.id = pi.pedido_id
        JOIN fornecedores f ON f.id = p.fornecedor_id
        JOIN insumos i ON i.id = pi.insumo_id
        JOIN categorias_insumo c ON c.id = p.categoria_id
        WHERE ${where.join(' AND ')}
        ORDER BY p.previsao_entrega IS NULL, p.previsao_entrega ASC
        LIMIT 300
      `, params);

      if (rows.length) {
        const totalFaltante = rows.reduce((s, r) => s + Math.max(0, Number(r.qtd_pedida) - Number(r.qtd_recebida)), 0);
        resposta = `Encontrei **${rows.length} item(ns)** em pedidos abertos${fornecedorMatch ? ` na **${fornecedorMatch.nome}**` : ''} (saldo pendente total: **${totalFaltante.toLocaleString('pt-BR')}**):`;

        tabela = {
          colunas: ['Pedido', 'Fornecedor', 'Item', 'Pendente', 'Prev.'],
          linhas: rows.slice(0, 20).map(r => [
            r.codigo_pedido || '-',
            r.fornecedor,
            `${r.medida || ''} ${r.modelo}`.trim(),
            `${Math.max(0, Number(r.qtd_pedida) - Number(r.qtd_recebida)).toLocaleString('pt-BR')} ${r.unidade_compra}`,
            fmtDataBR(r.previsao_entrega) || 'A definir'
          ])
        };

        relatorio = {
          titulo: `Pedidos de Compra em Aberto${fornecedorMatch ? ' - ' + fornecedorMatch.nome : ''}`,
          subtitulo: `Consulta: "${perguntaOriginal}"`,
          resumo: limparMarkdown(resposta),
          colunas: ['Pedido', 'Fornecedor', 'Categoria', 'Medida / Modelo', 'Pedido', 'Recebido', 'Pendente', 'Prev. Entrega', 'Status'],
          linhas: rows.map(r => {
            const pend = Math.max(0, Number(r.qtd_pedida) - Number(r.qtd_recebida));
            return [
              r.codigo_pedido || '-',
              r.fornecedor,
              r.categoria,
              `${r.medida || ''} ${r.modelo}${r.material !== 'NA' ? ' (' + r.material + ')' : ''}`.trim(),
              `${Number(r.qtd_pedida).toLocaleString('pt-BR')} ${r.unidade_compra}`,
              `${Number(r.qtd_recebida).toLocaleString('pt-BR')} ${r.unidade_compra}`,
              `${pend.toLocaleString('pt-BR')} ${r.unidade_compra}`,
              fmtDataBR(r.previsao_entrega) || 'A definir',
              r.status_item
            ];
          })
        };
      } else {
        resposta = `Não há pedidos em aberto${fornecedorMatch ? ` para **${fornecedorMatch.nome}**` : ''} com esses filtros no momento.`;
      }
    } else if (intencao === 'CONSULTA_FORNECEDORES') {
      const whereF = ['f.ativo = 1'];
      const paramsF = [];
      if (categoriaMatch) {
        whereF.push('f.categoria_principal_id = ?');
        paramsF.push(categoriaMatch.id);
      }

      const [rows] = await stocklyPool.query(`
        SELECT f.nome, c.nome AS categoria_principal, f.contato,
               f.prazo_medio_dias, f.observacao
        FROM fornecedores f
        LEFT JOIN categorias_insumo c ON c.id = f.categoria_principal_id
        WHERE ${whereF.join(' AND ')}
        ORDER BY f.nome ASC
      `, paramsF);

      if (!rows.length) {
        resposta = `Não encontrei fornecedores ativos${categoriaMatch ? ` na categoria **${categoriaMatch.nome}**` : ''}.`;
      } else {
        resposta = `Temos **${rows.length} fornecedor(es) ativo(s)** cadastrado(s)${categoriaMatch ? ` em **${categoriaMatch.nome}**` : ''}:`;
        tabela = {
          colunas: ['Fornecedor', 'Categoria', 'Prazo', 'Contato'],
          linhas: rows.slice(0, 20).map(r => [
            r.nome,
            r.categoria_principal || '-',
            r.prazo_medio_dias ? `${r.prazo_medio_dias} dias` : '-',
            r.contato || '-'
          ])
        };
        relatorio = {
          titulo: `Fornecedores Ativos${categoriaMatch ? ' - ' + categoriaMatch.nome : ''}`,
          subtitulo: `Consulta: "${perguntaOriginal}"`,
          resumo: limparMarkdown(resposta),
          colunas: ['Fornecedor', 'Categoria Principal', 'Prazo Médio', 'Contato', 'Observação'],
          linhas: rows.map(r => [
            r.nome,
            r.categoria_principal || '-',
            r.prazo_medio_dias ? `${r.prazo_medio_dias} dias` : '-',
            r.contato || '-',
            r.observacao || '-'
          ])
        };
      }
    } else if (intencao === 'CONSULTA_CATEGORIAS') {
      const [rows] = await stocklyPool.query(`
        SELECT c.nome, c.unidade_estoque, c.unidade_compra,
               COUNT(i.id) AS total_insumos
        FROM categorias_insumo c
        LEFT JOIN insumos i ON i.categoria_id = c.id AND i.ativo = 1
        WHERE c.ativo = 1
        GROUP BY c.id
        ORDER BY c.nome ASC
      `);

      if (!rows.length) {
        resposta = 'Não há categorias ativas cadastradas no momento.';
      } else {
        const totalInsumos = rows.reduce((s, r) => s + Number(r.total_insumos || 0), 0);
        resposta = `Temos **${rows.length} categoria(s) ativa(s)** cadastrada(s), somando **${totalInsumos} insumo(s)** no catálogo:`;
        const colunas = ['Categoria', 'Un. Estoque', 'Un. Compra', 'Insumos'];
        const linhas = rows.map(r => [
          r.nome,
          r.unidade_estoque,
          r.unidade_compra,
          String(r.total_insumos || 0)
        ]);
        tabela = { colunas, linhas };
        relatorio = {
          titulo: 'Categorias de Insumos Ativas',
          subtitulo: `Consulta: "${perguntaOriginal}"`,
          resumo: limparMarkdown(resposta),
          colunas,
          linhas
        };
      }
    } else if (intencao === 'CONSULTA_INSUMOS') {
      const whereI = ['i.ativo = 1'];
      const paramsI = [];
      if (categoriaMatch) {
        whereI.push('i.categoria_id = ?');
        paramsI.push(categoriaMatch.id);
      }

      const [rows] = await stocklyPool.query(`
        SELECT c.nome AS categoria, i.material, i.medida, i.modelo,
               i.chapa_modelos, c.unidade_estoque, c.unidade_compra
        FROM insumos i
        JOIN categorias_insumo c ON c.id = i.categoria_id
        WHERE ${whereI.join(' AND ')}
        ORDER BY c.nome ASC, i.material, i.medida, i.modelo
        LIMIT 500
      `, paramsI);

      if (!rows.length) {
        resposta = `Não encontrei insumos ativos${categoriaMatch ? ` na categoria **${categoriaMatch.nome}**` : ''}.`;
      } else {
        resposta = `Temos **${rows.length} insumo(s) ativo(s)** cadastrado(s)${categoriaMatch ? ` em **${categoriaMatch.nome}**` : ''}.`;
        if (rows.length > 20) {
          resposta += ` Exibindo os primeiros 20 no chat — exporte em **Excel** ou **PDF** abaixo para baixar o catálogo completo.`;
        }
        tabela = {
          colunas: ['Categoria', 'Medida', 'Modelo', 'Mat.'],
          linhas: rows.slice(0, 20).map(r => [
            r.categoria,
            r.medida || '-',
            r.modelo,
            r.material === 'NA' ? '-' : r.material
          ])
        };
        relatorio = {
          titulo: `Catálogo de Insumos${categoriaMatch ? ' - ' + categoriaMatch.nome : ''}`,
          subtitulo: `Consulta: "${perguntaOriginal}"`,
          resumo: limparMarkdown(resposta),
          colunas: ['Categoria', 'Material', 'Medida', 'Modelo', 'Modelos da Chapa', 'Un. Estoque', 'Un. Compra'],
          linhas: rows.map(r => [
            r.categoria,
            r.material === 'NA' ? '-' : r.material,
            r.medida || '-',
            r.modelo,
            r.chapa_modelos || '-',
            r.unidade_estoque,
            r.unidade_compra
          ])
        };
      }
    } else {
      const where = [];
      const params = [];

      if (intencao === 'SEM_ESTOQUE') where.push("v.estado_alerta = 'SEM_ESTOQUE'");
      if (intencao === 'COMPRAR') where.push("v.estado_alerta IN ('SEM_ESTOQUE', 'COMPRAR')");
      if (fornecedorMatch) { where.push('v.fornecedor_id = ?'); params.push(fornecedorMatch.id); }
      if (materialMatch) { where.push('v.material = ?'); params.push(materialMatch); }
      if (medidaMatch) {
        where.push('(v.medida = ? OR v.medida = ?)');
        params.push(medidaMatch.direta, medidaMatch.invertida);
      }
      if (modeloMatch) { where.push('v.modelo = ?'); params.push(modeloMatch); }
      if (categoriaMatch && !modeloMatch && !medidaMatch) {
        where.push('v.categoria_id = ?');
        params.push(categoriaMatch.id);
      }

      if (!where.length && !querEstoqueGeral) {
        respondida = 0;
        resposta = 'Não reconheci um fornecedor, medida, material ou modelo nessa pergunta. Você pode clicar em **Ensinar termo** abaixo ou pedir algo como *"Gerar Excel do estoque geral"*.';
      } else {
        const [rows] = await stocklyPool.query(`
          SELECT v.*, ap.chapas_por_pallet_medio, ap.consumo_diario_medio, ap.lote_padrao_compra
          FROM vw_estoque_alertas v
          LEFT JOIN assistente_padroes ap ON ap.insumo_id = v.insumo_id
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY FIELD(v.estado_alerta, 'SEM_ESTOQUE', 'COMPRAR', 'OK'), v.categoria_id, v.material, v.medida
          LIMIT 500
        `, params);

        if (!rows.length) {
          resposta = 'Não encontrei nenhum item no estoque com essa combinação de filtros.';
        } else {
          const totalSaldo = rows.reduce((s, r) => s + Number(r.saldo_atual || 0), 0);
          const unUnicas = new Set(rows.map(r => r.unidade_estoque));
          const unUnica = unUnicas.size === 1 ? rows[0].unidade_estoque : '';
          const unLabel = unUnica ? `${unUnica}(s)` : 'unidade(s) de estoque';

          const totalChapasEst = rows.reduce((s, r) =>
            r.chapas_por_pallet_medio ? s + Number(r.saldo_atual || 0) * Number(r.chapas_por_pallet_medio) : s, 0
          );

          const filtrosTxt = [
            intencao === 'SEM_ESTOQUE' ? 'Sem Estoque' : (intencao === 'COMPRAR' ? 'Alertas de Reposição' : null),
            fornecedorMatch?.nome,
            categoriaMatch?.nome,
            medidaMatch?.direta,
            modeloMatch,
            materialMatch
          ].filter(Boolean).join(' • ');

          resposta = `Encontrei **${rows.length} registro(s)**${filtrosTxt ? ` para **${filtrosTxt}**` : ' no **Estoque Geral**'}, somando **${fmtQtd(totalSaldo, unUnica)} ${unLabel}**.`;
          if (totalChapasEst > 0) {
            resposta += ` Pela média aprendida de chapas/pallet, isso equivale a ~**${Math.round(totalChapasEst).toLocaleString('pt-BR')} chapas**.`;
          }
          if (rows.length > 20) {
            resposta += ` Exibindo os primeiros 20 no chat — exporte em **Excel** ou **PDF** abaixo para baixar a lista completa (${rows.length} itens).`;
          }

          const statusFmt = (st) => st === 'SEM_ESTOQUE' ? 'Sem Estoque' : (st === 'COMPRAR' ? 'Comprar' : 'OK');

          tabela = {
            colunas: ['Item / Medida', 'Fornecedor', 'Saldo', 'Status'],
            linhas: rows.slice(0, 20).map(r => [
              `${r.medida ? r.medida + ' ' : ''}${r.modelo}${r.material !== 'NA' ? ' (' + r.material + ')' : ''}`.trim(),
              r.fornecedor,
              `${fmtQtd(r.saldo_atual, r.unidade_estoque)} ${r.unidade_estoque}`,
              statusFmt(r.estado_alerta)
            ])
          };

          relatorio = {
            titulo: filtrosTxt ? `Relatório de Estoque - ${filtrosTxt}` : 'Relatório Geral de Estoque',
            subtitulo: `Consulta: "${perguntaOriginal}"`,
            resumo: limparMarkdown(resposta),
            colunas: ['Categoria', 'Material', 'Medida', 'Modelo', 'Fornecedor', 'Saldo Atual', 'Mínimo', 'Sug. Compra', 'Status'],
            linhas: rows.map(r => [
              r.categoria,
              r.material === 'NA' ? '-' : r.material,
              r.medida || '-',
              r.modelo,
              r.fornecedor,
              `${fmtQtd(r.saldo_atual, r.unidade_estoque)} ${r.unidade_estoque}`,
              `${fmtQtd(r.estoque_minimo, r.unidade_estoque)} ${r.unidade_estoque}`,
              r.qtd_sugerida_compra ? `${Number(r.qtd_sugerida_compra).toLocaleString('pt-BR')} ${r.unidade_compra}` : '-',
              statusFmt(r.estado_alerta)
            ])
          };

          const critico = rows.find(r => r.estado_alerta !== 'OK');
          if (critico) {
            acoes.push({
              label: `Gerar pedido (${critico.medida || critico.modelo})`,
              categoria_id: critico.categoria_id,
              fornecedor_id: critico.fornecedor_id || 0,
              insumo_id: critico.insumo_id,
              qtd_sugerida: Number(critico.lote_padrao_compra || critico.qtd_sugerida_compra || 5000)
            });
          }
        }
      }
    }

    const colunasRemovidas = aplicarRemocaoColunas(q, relatorio, tabela);
    if (colunasRemovidas.length && resposta) {
      resposta += ` Colunas removidas: **${colunasRemovidas.join(', ')}**.`;
    }

    await stocklyPool.query(
      `INSERT INTO assistente_chat_logs
        (usuario_id, usuario_nome, pergunta, intencao, entidades_json, respondida,
         resposta_texto, resposta_tabela_json, resposta_acoes_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.user.id,
        req.user.nome,
        perguntaOriginal,
        intencao,
        JSON.stringify(entidades),
        respondida,
        resposta,
        tabela ? JSON.stringify(tabela) : null,
        acoes.length ? JSON.stringify(acoes) : null
      ]
    ).catch(e => console.warn('Aviso log chat:', e.message));

    res.json({
      intencao,
      entidades,
      resposta,
      tabela,
      relatorio,
      formato_solicitado: relatorio ? formatoSolicitado : null,
      acoes,
      pode_ensinar: respondida === 0 && !podeEnsinarChapa,
      pode_ensinar_chapa: podeEnsinarChapa,
      chapa_sugerida: chapaSugerida,
      encontrou_chapa: respondida === 1,
      pergunta_original: perguntaOriginal
    });
  } catch (err) {
    console.error('Erro no chat do assistente:', err);
    res.status(500).json({ error: 'Erro ao processar sua pergunta.' });
  }
});

// ==================== 6. GERADOR DE RELATÓRIOS (EXCEL E PDF) ====================
router.post('/relatorio', async (req, res) => {
  try {
    const { formato, titulo, subtitulo, resumo, colunas, linhas } = req.body;
    if (!['excel', 'pdf'].includes(formato) || !Array.isArray(colunas) || !Array.isArray(linhas) || !linhas.length) {
      return res.status(400).json({ error: 'Dados insuficientes para gerar o relatório.' });
    }

    const agora = new Date();
    const dataFmt = agora.toLocaleString('pt-BR');
    const stamp = agora.toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const tituloLimpo = titulo || 'Relatório Stockly';
    const geradoPor = req.user?.nome || 'Usuário Stockly';

    // ---------- EXCEL (.xlsx) ----------
    if (formato === 'excel') {
      const wb = new ExcelJS.Workbook();
      wb.creator = 'Stockly';
      wb.created = agora;

      const ws = wb.addWorksheet('Relatório', {
        views: [{ state: 'frozen', ySplit: 5 }]
      });

      const totalCols = colunas.length;

      ws.mergeCells(1, 1, 1, totalCols);
      const cTitle = ws.getCell(1, 1);
      cTitle.value = `STOCKLY  |  ${tituloLimpo.toUpperCase()}`;
      cTitle.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
      cTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2545' } };
      cTitle.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      ws.getRow(1).height = 30;

      ws.mergeCells(2, 1, 2, totalCols);
      const cMeta = ws.getCell(2, 1);
      cMeta.value = `${subtitulo ? subtitulo + '  •  ' : ''}Gerado em ${dataFmt} por ${geradoPor}`;
      cMeta.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF475569' } };
      cMeta.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
      cMeta.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      ws.getRow(2).height = 20;

      ws.mergeCells(3, 1, 3, totalCols);
      const cRes = ws.getCell(3, 1);
      cRes.value = limparMarkdown(resumo || `Total de registros: ${linhas.length}`);
      cRes.font = { name: 'Calibri', size: 10, color: { argb: 'FF0B2545' } };
      cRes.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFECFDF5' } };
      cRes.alignment = { vertical: 'middle', horizontal: 'left', indent: 1, wrapText: true };
      ws.getRow(3).height = 24;

      ws.getRow(4).height = 8;

      const headerRow = ws.getRow(5);
      colunas.forEach((col, idx) => {
        const cell = headerRow.getCell(idx + 1);
        cell.value = col;
        cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF10B981' } };
        cell.alignment = { vertical: 'middle', horizontal: 'left' };
        cell.border = {
          bottom: { style: 'thin', color: { argb: 'FF059669' } }
        };
      });
      headerRow.height = 24;

      linhas.forEach((linha, rIdx) => {
        const row = ws.getRow(6 + rIdx);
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

          if (texto === 'Sem Estoque') {
            cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFB91C1C' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF2F2' } };
          } else if (texto === 'Comprar') {
            cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFB45309' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBEB' } };
          } else if (texto === 'OK' || texto === 'ENTREGUE') {
            cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF047857' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFECFDF5' } };
          }
        });
        row.height = 20;
      });

      ws.columns.forEach((column, idx) => {
        const maxLen = Math.max(
          String(colunas[idx] || '').length,
          ...linhas.map(l => String(l[idx] ?? '').length)
        );
        column.width = Math.min(42, Math.max(12, maxLen + 4));
      });

      ws.autoFilter = {
        from: { row: 5, column: 1 },
        to: { row: 5 + linhas.length, column: totalCols }
      };

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="stockly-relatorio-${stamp}.xlsx"`);
      await wb.xlsx.write(res);
      return res.end();
    }

    // ---------- PDF (.pdf) ----------
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="stockly-relatorio-${stamp}.pdf"`);

    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 34,
      bufferPages: true
    });
    doc.pipe(res);

    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const margin = 34;
    const usableW = pageW - margin * 2;
    const bottomLimit = pageH - 46;

    doc.rect(0, 0, pageW, 66).fill('#0B2545');
    doc.rect(0, 66, pageW, 4).fill('#10B981');

    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(17)
      .text('Stockly', margin, 16);
    doc.fillColor('#A7F3D0').font('Helvetica').fontSize(10)
      .text(limparParaPdf(tituloLimpo), margin, 38, { width: usableW - 180 });

    doc.fillColor('#CBD5E1').font('Helvetica').fontSize(8.5)
      .text(`Gerado em: ${dataFmt}`, pageW - margin - 180, 20, { width: 180, align: 'right' })
      .text(`Por: ${limparParaPdf(geradoPor)}`, pageW - margin - 180, 34, { width: 180, align: 'right' });

    let y = 84;

    if (resumo || subtitulo) {
      const textoResumo = limparParaPdf([subtitulo, resumo].filter(Boolean).join('  |  '));
      const boxH = Math.max(26, doc.font('Helvetica').fontSize(8.5).heightOfString(textoResumo, { width: usableW - 18 }) + 14);
      doc.roundedRect(margin, y, usableW, boxH, 5).fill('#ECFDF5');
      doc.fillColor('#0B2545').font('Helvetica').fontSize(8.5)
        .text(textoResumo, margin + 9, y + 7, { width: usableW - 18 });
      y += boxH + 12;
    }

    const pesos = colunas.map((c, idx) => {
      const sample = linhas.slice(0, 40).map(l => String(l[idx] ?? '').length);
      const avg = sample.length ? sample.reduce((a, b) => a + b, 0) / sample.length : 8;
      return Math.min(34, Math.max(8, Math.max(c.length, avg)));
    });
    const somaPesos = pesos.reduce((a, b) => a + b, 0);
    const colWidths = pesos.map(p => (p / somaPesos) * usableW);

    const desenharHeaderTabela = () => {
      doc.rect(margin, y, usableW, 22).fill('#0B2545');
      let x = margin;
      doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8.5);
      colunas.forEach((col, i) => {
        doc.text(limparParaPdf(col), x + 5, y + 7, { width: colWidths[i] - 10, ellipsis: true, lineBreak: false });
        x += colWidths[i];
      });
      y += 22;
    };

    desenharHeaderTabela();

    linhas.forEach((linha, rIdx) => {
      doc.font('Helvetica').fontSize(8);
      const heights = linha.map((val, i) =>
        doc.heightOfString(limparParaPdf(val ?? '-'), { width: Math.max(20, colWidths[i] - 10) })
      );
      const rowH = Math.max(19, Math.max(...heights) + 9);

      if (y + rowH > bottomLimit) {
        doc.addPage();
        y = 36;
        desenharHeaderTabela();
      }

      if (rIdx % 2 === 1) {
        doc.rect(margin, y, usableW, rowH).fill('#F8FAFC');
      }

      let x = margin;
      linha.forEach((val, i) => {
        const txt = limparParaPdf(val ?? '-');
        let cor = '#0B2545';
        let bold = false;
        if (txt === 'Sem Estoque') { cor = '#B91C1C'; bold = true; }
        else if (txt === 'Comprar') { cor = '#B45309'; bold = true; }
        else if (txt === 'OK' || txt === 'ENTREGUE') { cor = '#047857'; bold = true; }

        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8).fillColor(cor)
          .text(txt, x + 5, y + 5, { width: Math.max(20, colWidths[i] - 10) });
        x += colWidths[i];
      });

      doc.moveTo(margin, y + rowH).lineTo(margin + usableW, y + rowH)
        .lineWidth(0.5).strokeColor('#E2E8F0').stroke();
      y += rowH;
    });

    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.fillColor('#6B7280').font('Helvetica').fontSize(8)
        .text(
          `Stockly - Controle Logístico  |  Total de registros: ${linhas.length}  |  Página ${i + 1} de ${range.count}`,
          margin,
          pageH - 28,
          { width: usableW, align: 'right' }
        );
    }

    doc.end();
  } catch (err) {
    console.error('Erro gerar relatório:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Falha ao gerar relatório.' });
    }
  }
});

// ==================== 7. DISPARAR APRENDIZADO EM PYTHON ====================
router.post('/treinar', async (req, res) => {
  const pythonBin = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
  const scriptPath = path.resolve(__dirname, '../../ml/aprender_padroes.py');

  const proc = spawn(pythonBin, [scriptPath], { windowsHide: true });
  let stdout = '';
  let stderr = '';

  proc.stdout.on('data', chunk => { stdout += chunk.toString(); });
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });

  proc.on('error', err => {
    console.error('Erro ao iniciar Python:', err.message);
    res.status(500).json({ error: `Python não encontrado (${pythonBin}).` });
  });

  proc.on('close', code => {
    if (code !== 0) {
      console.error('Erro script Python:', stderr);
      return res.status(500).json({ error: 'Falha ao executar aprendizado em Python.' });
    }
    try {
      res.json(JSON.parse(stdout.trim()));
    } catch {
      res.json({ ok: true, raw: stdout.trim() });
    }
  });
});

module.exports = router;