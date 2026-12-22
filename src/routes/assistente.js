const express = require('express');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { stocklyPool, ecoflowPool } = require('../config/db');
const { agendarTreinoLeila, executarTreinoAgora, getStatusTreino } = require('../services/leilaTrainer');
const {
  gerarVariacoesResposta,
  resolverVariacoesParaUso,
  gerarVariacoesEntidade,
  escolherVariacaoSemRepetir
} = require('../services/leilaVariacoes');

const router = express.Router();

const normalizar = (txt = '') =>
  String(txt)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

const normBusca = (txt = '') =>
  normalizar(txt)
    .replace(/×/g, 'x')
    .replace(/(\d),(\d)/g, '$1.$2')
    .replace(/\s+/g, ' ')
    .trim();

const normChapa = (txt = '') =>
  normBusca(txt).replace(/\s*x\s*/g, 'x').replace(/\s+/g, ' ').trim();

const splitModelosLista = (str = '') =>
  String(str || '')
    .split(/,\s+(?=\S)|,(?!\d)|[;\n]+/)
    .map(m => m.trim())
    .filter(Boolean);

const splitFrasesPorLinha = (str = '') =>
  String(str || '')
    .split(/[\r\n]+/)
    .map(m => m.trim())
    .filter(Boolean);

const limparMarkdown = (txt = '') =>
  String(txt).replace(/\*\*(.+?)\*\*/g, '$1').replace(/\*(.+?)\*/g, '$1');

const limparParaPdf = (txt = '') =>
  limparMarkdown(txt)
    .replace(/→/g, '->')
    .replace(/•/g, '-')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '');

const fmtDataBR = (valor) => {
  if (!valor) return '';

  if (valor instanceof Date && !Number.isNaN(valor.getTime())) {
    const d = String(valor.getDate()).padStart(2, '0');
    const m = String(valor.getMonth() + 1).padStart(2, '0');
    const y = valor.getFullYear();
    return `${d}/${m}/${y}`;
  }

  const str = String(valor).trim();
  const matchIso = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (matchIso) {
    return `${matchIso[3]}/${matchIso[2]}/${matchIso[1]}`;
  }

  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    const d = String(parsed.getDate()).padStart(2, '0');
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const y = parsed.getFullYear();
    return `${d}/${m}/${y}`;
  }

  return str;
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

const pick = (opcoes = []) =>
  opcoes[Math.floor(Math.random() * opcoes.length)] || '';

const primeiroNome = (user) => {
  const nome = String(user?.nome || '').trim().split(/\s+/)[0];
  if (!nome) return '';
  return nome.charAt(0).toUpperCase() + nome.slice(1).toLowerCase();
};

const saudacaoTurno = () => {
  try {
    const hora = Number(
      new Intl.DateTimeFormat('pt-BR', {
        hour: 'numeric',
        hour12: false,
        timeZone: 'America/Bahia'
      }).format(new Date())
    );
    if (hora >= 5 && hora < 12) return 'Bom dia';
    if (hora >= 12 && hora < 18) return 'Boa tarde';
    return 'Boa noite';
  } catch {
    return 'Olá';
  }
};

const INTENCOES_CONVERSACIONAIS = [
  'SAUDACAO',
  'AGRADECIMENTO',
  'AJUDA',
  'QUEM_E_DAVID',
  'QUEM_E_VOCE',
  'COMO_ESTA',
  'DESPEDIDA',
  'HORA_DATA',
  'PIADA',
  'ELOGIO_CANTADA',
  'DESCULPA',
  'HUMOR_PROVOCACAO',
  'HUMOR_TRABALHO',
  'HUMOR_IA'
];

const agoraBahia = () => {
  const agora = new Date();
  const fmtHora = new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'America/Bahia'
  }).format(agora);
  const fmtData = new Intl.DateTimeFormat('pt-BR', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    timeZone: 'America/Bahia'
  }).format(agora);
  const diaSemana = new Intl.DateTimeFormat('pt-BR', {
    weekday: 'short',
    timeZone: 'America/Bahia'
  }).format(agora).toLowerCase();
  return { hora: fmtHora, data: fmtData, diaSemana };
};

const mensagemAgradecimentoAprendizado = (user, tipo = 'geral', detalhe = '') => {
  const nome = primeiroNome(user);
  const chamar = nome ? `, ${nome}` : '';

  if (tipo === 'aprovacao') {
    return pick([
      `Obrigada pela confirmação${chamar}! Bom saber que acertei — vou manter esse padrão afiado.`,
      `Valeu por aprovar${chamar}! Confesso que faz bem pro ego de uma IA ouvir que acertou de primeira.`,
      `Obrigada${chamar}! Já marquei aqui que essa resposta tá redondinha pra toda a equipe.`
    ]);
  }

  if (tipo === 'chapa_caixas') {
    return pick([
      `Obrigada por me ensinar${chamar}! Já gravei a relação ${detalhe} na minha memória — da próxima vez respondo na lata.`,
      `Show, obrigada${chamar}! Anotado com sucesso (${detalhe}). Mais um ponto de QI logístico desbloqueado.`,
      `Valeu demais${chamar}! Atualizei minha base (${detalhe}) e agora toda a equipe já pode consultar comigo.`
    ]);
  }

  if (tipo === 'medida') {
    return pick([
      `Obrigada pela correção${chamar}! Já ajustei a medida (${detalhe}) no sistema pra não errar mais.`,
      `Valeu por avisar${chamar}! Medida atualizada (${detalhe}) — prometo não chutar milímetro errado de novo.`
    ]);
  }

  if (tipo === 'sinonimo') {
    return pick([
      `Obrigada por traduzir o dialeto da fábrica${chamar}! Já aprendi (${detalhe}) pra todo mundo aqui no Stockly.`,
      `Valeu${chamar}! Agora já falo a língua de vocês (${detalhe}) — pode testar no chat!`
    ]);
  }

  return pick([
    `Obrigada por me ensinar${chamar}! Já salvei certinho aqui e da próxima vez eu mando bem de primeira.`,
    `Valeu pela paciência${chamar}! Aprendizado registrado — tô ficando mais esperta a cada correção.`,
    `Obrigada${chamar}! Já atualizei minha memória com isso. Se eu vacilar em mais alguma coisa, pode puxar minha orelha no **?**.`
  ]);
};

const ALIASES_BASE = {
  klaibin: 'klabin',
  fortilane: 'fortilene',
  fortiline: 'fortilene',
  plast: 'plastpak',
  rigesa: 'rigezza'
};

function extrairMedida(texto) {
  const m = String(texto || '').replace(/×/g, 'x').match(/\b(\d{2,4})\s*(?:x|por|\*)\s*(\d{2,4})\b/i);
  if (!m) return null;
  return {
    direta: `${m[1]} x ${m[2]}`,
    invertida: `${m[2]} x ${m[1]}`
  };
}

function parseNumeroPt(raw, sufixo = '') {
  const s = String(raw || '').trim();
  if (!s) return null;

  let val;
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
    val = Number(s.replace(/\./g, ''));
  } else if (/^\d{1,3}(\.\d{3})+,\d+$/.test(s)) {
    val = Number(s.replace(/\./g, '').replace(',', '.'));
  } else {
    val = Number(s.replace(',', '.'));
  }

  if (!Number.isFinite(val)) return null;
  const suf = String(sufixo || '').trim().toLowerCase();
  if (suf === 'mil' || suf === 'k') val *= 1000;
  return val;
}

const LABEL_STATUS_ESTOQUE = {
  SEM_ESTOQUE: 'Sem Estoque',
  COMPRAR: 'Comprar',
  OK: 'OK'
};

function extrairFiltrosEstoque(qNorm = '') {
  // Remove medidas tipo "417 x 725" para não confundir com valores de saldo/chapas
  const q = String(qNorm || '')
    .replace(/\b\d{2,4}\s*(?:x|por|\*)\s*\d{2,4}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const NUM = '(\\d+(?:[.,]\\d+)?(?:\\.\\d{3})?)\\s*(mil|k)?';
  const UNID_SALDO = '(?:pallets?|paletes?|rolos?|baldes?|unidades?|un\\.?|litros?|kg|kilos?|quilos?|pacotes?|fardos?|galoes|galao|latas?|tubos?|bobinas?|caixas?)';

  const statusSet = new Set();
  const condicoes = []; // { sql, params, label }
  const labels = [];

  // ---------- 1. FILTRO DE STATUS (SEM_ESTOQUE | COMPRAR | OK) ----------
  const querSemEstoque = /\b(sem[\s_-]+estoque|zerad[oa]s?|esgotad[oa]s?|em\s+falta|faltando|acabou|sem\s+saldo)\b/.test(q);
  const querComprar = /\b(status\s+(?:de\s+|para\s+)?comprar|com\s+status\s+comprar|para\s+comprar|precisa(?:ndo)?\s+comprar|estoque\s+baixo|baixo\s+estoque|comprar|repor|reposicao)\b/.test(q);
  const querAbaixoMin = /\babaixo\s+do\s+minimo\b/.test(q);
  const querAlertas = /\b(alertas?|em\s+alerta|critic[oa]s?)\b/.test(q);
  const querStatusOk = /\b((?:status|situacao|alerta|estoque)\s+(?:esta\s+|estao\s+|como\s+|igual\s+a\s+)?ok|(?:apenas|so|somente|os|itens|chapas)\s+ok|estao\s+ok|estejam\s+ok|em\s+dia|norma(?:l|is)|estave(?:l|is))\b/.test(q);
  const querAcimaMin = /\bacima\s+do\s+minimo\b/.test(q);

  if (querSemEstoque) statusSet.add('SEM_ESTOQUE');
  if (querComprar || querAbaixoMin) statusSet.add('COMPRAR');
  if (querAlertas) {
    statusSet.add('SEM_ESTOQUE');
    statusSet.add('COMPRAR');
  }
  if (querStatusOk) statusSet.add('OK');

  const statusList = Array.from(statusSet);
  if (statusList.length) {
    labels.push(`Status: ${statusList.map(s => LABEL_STATUS_ESTOQUE[s] || s).join(' / ')}`);
  }

  // Comparações relativas entre Saldo e Mínimo
  if (querAcimaMin) {
    condicoes.push({ sql: 'v.saldo_atual > v.estoque_minimo', params: [], label: 'Saldo > Mínimo' });
    labels.push('Saldo acima do mínimo');
  }
  if (/\bsaldo\s+(?:igual\s+ao|no)\s+minimo\b/.test(q)) {
    condicoes.push({ sql: 'v.saldo_atual = v.estoque_minimo', params: [], label: 'Saldo = Mínimo' });
    labels.push('Saldo igual ao mínimo');
  }

  // ---------- 2. FILTRO DE QUANTIDADE DE CHAPAS (v.qtd_chapas) ----------
  let chapasMatched = false;
  const rxChapasRange1 = new RegExp(`\\b(?:(?:qtd\\.?|quantidade)\\s+(?:de\\s+)?chapas?\\s+)?(?:entre|de)\\s+${NUM}\\s+(?:e|a|ate)\\s+${NUM}\\s+chapas?\\b`);
  const rxChapasRange2 = new RegExp(`\\b(?:qtd\\.?|quantidade)\\s+(?:de\\s+)?chapas?\\s+(?:entre|de)\\s+${NUM}\\s+(?:e|a|ate)\\s+${NUM}\\b`);
  const mChRange = q.match(rxChapasRange1) || q.match(rxChapasRange2);
  if (mChRange) {
    const n1 = parseNumeroPt(mChRange[1], mChRange[2]);
    const n2 = parseNumeroPt(mChRange[3], mChRange[4]);
    if (n1 !== null && n2 !== null) {
      const lo = Math.min(n1, n2);
      const hi = Math.max(n1, n2);
      const lbl = `Qtd. Chapas: ${lo.toLocaleString('pt-BR')} a ${hi.toLocaleString('pt-BR')}`;
      condicoes.push({ sql: 'v.qtd_chapas BETWEEN ? AND ?', params: [lo, hi], label: lbl });
      labels.push(lbl);
      chapasMatched = true;
    }
  }

  if (!chapasMatched) {
    const opsChapas = [
      { rx: '(?:>=|maior(?:es)?\\s+ou\\s+igual\\s+a|pelo\\s+menos|a\\s+partir\\s+de|no\\s+minimo)', sqlOp: '>=', lblOp: '>=' },
      { rx: '(?:<=|menor(?:es)?\\s+ou\\s+igual\\s+a|ate|no\\s+maximo)', sqlOp: '<=', lblOp: '<=' },
      { rx: '(?:>|maior(?:es)?\\s+que|acima\\s+de|mais\\s+(?:de|que)|superior(?:es)?\\s+a)', sqlOp: '>', lblOp: '>' },
      { rx: '(?:<|menor(?:es)?\\s+que|abaixo\\s+de|menos\\s+(?:de|que)|inferior(?:es)?\\s+a)', sqlOp: '<', lblOp: '<' },
      { rx: '(?:=|igual\\s+a|exatamente)', sqlOp: '=', lblOp: '=' }
    ];
    for (const op of opsChapas) {
      const m1 = q.match(new RegExp(`\\b(?:qtd\\.?|quantidade)\\s+(?:de\\s+)?chapas?\\s+${op.rx}\\s+${NUM}\\b`));
      const m2 = q.match(new RegExp(`\\b${op.rx}\\s+${NUM}\\s+chapas?\\b`));
      const mm = m1 || m2;
      if (mm) {
        const val = parseNumeroPt(mm[1], mm[2]);
        if (val !== null) {
          const colExpr = (op.sqlOp === '<' || op.sqlOp === '<=') && val > 0 ? 'COALESCE(v.qtd_chapas, 0)' : 'v.qtd_chapas';
          const lbl = `Qtd. Chapas ${op.lblOp} ${val.toLocaleString('pt-BR')}`;
          condicoes.push({ sql: `${colExpr} ${op.sqlOp} ?`, params: [val], label: lbl });
          labels.push(lbl);
          chapasMatched = true;
          break;
        }
      }
    }
  }

  if (!chapasMatched) {
    if (/\b(sem\s+(?:qtd\.?|quantidade)\s+(?:de\s+)?chapas?|0\s+chapas?|zero\s+chapas?|(?:qtd\.?|quantidade)\s+(?:de\s+)?chapas?\s+(?:zerad[ao]|vazi[ao]|nula|0))\b/.test(q)) {
      condicoes.push({ sql: 'COALESCE(v.qtd_chapas, 0) = 0', params: [], label: 'Qtd. Chapas = 0' });
      labels.push('Qtd. Chapas = 0');
    } else if (/\bcom\s+(?:qtd\.?|quantidade)\s+(?:de\s+)?chapas?\b/.test(q)) {
      condicoes.push({ sql: 'v.qtd_chapas IS NOT NULL AND v.qtd_chapas > 0', params: [], label: 'Qtd. Chapas > 0' });
      labels.push('Com Qtd. Chapas > 0');
    }
  }

  // ---------- 3. FILTRO DE ESTOQUE MÍNIMO (v.estoque_minimo) ----------
  let minMatched = false;
  const mMinRange = q.match(new RegExp(`(?<!\\bno\\s)\\b(?:estoque\\s+)?minimo\\s+(?:entre|de)\\s+${NUM}\\s+(?:e|a|ate)\\s+${NUM}\\b`));
  if (mMinRange) {
    const n1 = parseNumeroPt(mMinRange[1], mMinRange[2]);
    const n2 = parseNumeroPt(mMinRange[3], mMinRange[4]);
    if (n1 !== null && n2 !== null) {
      const lo = Math.min(n1, n2);
      const hi = Math.max(n1, n2);
      const lbl = `Mínimo: ${lo.toLocaleString('pt-BR')} a ${hi.toLocaleString('pt-BR')}`;
      condicoes.push({ sql: 'v.estoque_minimo BETWEEN ? AND ?', params: [lo, hi], label: lbl });
      labels.push(lbl);
      minMatched = true;
    }
  }

  if (!minMatched) {
    const opsMin = [
      { rx: '(?:>=|maior\\s+ou\\s+igual\\s+a|a\\s+partir\\s+de)', sqlOp: '>=', lblOp: '>=' },
      { rx: '(?:<=|menor\\s+ou\\s+igual\\s+a|ate)', sqlOp: '<=', lblOp: '<=' },
      { rx: '(?:>|maior\\s+que|acima\\s+de|mais\\s+(?:de|que)|superior\\s+a)', sqlOp: '>', lblOp: '>' },
      { rx: '(?:<|menor\\s+que|abaixo\\s+de|menos\\s+(?:de|que)|inferior\\s+a)', sqlOp: '<', lblOp: '<' },
      { rx: '(?:=|igual\\s+a|de)', sqlOp: '=', lblOp: '=' }
    ];
    for (const op of opsMin) {
      const mm = q.match(new RegExp(`(?<!\\bno\\s)\\b(?:estoque\\s+)?minimo\\s+${op.rx}\\s+${NUM}\\b`));
      if (mm) {
        const val = parseNumeroPt(mm[1], mm[2]);
        if (val !== null) {
          const lbl = `Mínimo ${op.lblOp} ${val.toLocaleString('pt-BR')}`;
          condicoes.push({ sql: `v.estoque_minimo ${op.sqlOp} ?`, params: [val], label: lbl });
          labels.push(lbl);
          minMatched = true;
          break;
        }
      }
    }
    if (!minMatched) {
      const mm = q.match(new RegExp(`(?<!\\bno\\s)\\b(?:estoque\\s+)?minimo\\s+${NUM}\\b`));
      if (mm) {
        const val = parseNumeroPt(mm[1], mm[2]);
        if (val !== null) {
          const lbl = `Mínimo = ${val.toLocaleString('pt-BR')}`;
          condicoes.push({ sql: 'v.estoque_minimo = ?', params: [val], label: lbl });
          labels.push(lbl);
        }
      }
    }
  }

  // ---------- 4. FILTRO DE SALDO (v.saldo_atual — pallets, rolos, baldes, kg, un., etc.) ----------
  // Remove o trecho já lido de estoque mínimo para não capturar a unidade do mínimo como saldo
  const qSaldo = q
    .replace(
      new RegExp(`(?<!\\bno\\s)\\b(?:estoque\\s+)?minimo\\s+(?:(?:entre|de|>=|<=|>|<|=|maior\\s+ou\\s+igual\\s+a|menor\\s+ou\\s+igual\\s+a|maior\\s+que|menor\\s+que|acima\\s+de|abaixo\\s+de|mais\\s+de|menos\\s+de|ate|igual\\s+a)\\s+)?${NUM}(?:\\s+(?:e|a|ate)\\s+${NUM})?(?:\\s+${UNID_SALDO})?\\b`, 'g'),
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();

  let saldoMatched = false;
  const mSaldoRange =
    qSaldo.match(new RegExp(`\\bsaldo(?:\\s+atual|\\s+em\\s+${UNID_SALDO})?\\s+(?:entre|de)\\s+${NUM}\\s+(?:e|a|ate)\\s+${NUM}\\b`)) ||
    qSaldo.match(new RegExp(`\\b(?:entre|de)\\s+${NUM}\\s+(?:e|a|ate)\\s+${NUM}\\s+${UNID_SALDO}\\b`));

  if (mSaldoRange) {
    const n1 = parseNumeroPt(mSaldoRange[1], mSaldoRange[2]);
    const n2 = parseNumeroPt(mSaldoRange[3], mSaldoRange[4]);
    if (n1 !== null && n2 !== null) {
      const lo = Math.min(n1, n2);
      const hi = Math.max(n1, n2);
      const lbl = `Saldo: ${lo.toLocaleString('pt-BR')} a ${hi.toLocaleString('pt-BR')}`;
      condicoes.push({ sql: 'v.saldo_atual BETWEEN ? AND ?', params: [lo, hi], label: lbl });
      labels.push(lbl);
      saldoMatched = true;
    }
  }

  if (!saldoMatched) {
    const opsSaldo = [
      { rx: '(?:>=|maior(?:es)?\\s+ou\\s+igual\\s+a|pelo\\s+menos|a\\s+partir\\s+de|no\\s+minimo)', sqlOp: '>=', lblOp: '>=' },
      { rx: '(?:<=|menor(?:es)?\\s+ou\\s+igual\\s+a|ate|no\\s+maximo)', sqlOp: '<=', lblOp: '<=' },
      { rx: '(?:>|maior(?:es)?\\s+que|acima\\s+de|mais\\s+(?:de|que)|superior(?:es)?\\s+a)', sqlOp: '>', lblOp: '>' },
      { rx: '(?:<|menor(?:es)?\\s+que|abaixo\\s+de|menos\\s+(?:de|que)|inferior(?:es)?\\s+a)', sqlOp: '<', lblOp: '<' },
      { rx: '(?:=|igual\\s+a|exatamente)', sqlOp: '=', lblOp: '=' }
    ];
    for (const op of opsSaldo) {
      const m1 = qSaldo.match(new RegExp(`\\bsaldo(?:\\s+atual|\\s+em\\s+${UNID_SALDO})?\\s+${op.rx}\\s+${NUM}\\b`));
      const m2 = qSaldo.match(new RegExp(`\\b${op.rx}\\s+${NUM}\\s+${UNID_SALDO}\\b`));
      const mm = m1 || m2;
      if (mm) {
        const val = parseNumeroPt(mm[1], mm[2]);
        if (val !== null) {
          const lbl = `Saldo ${op.lblOp} ${val.toLocaleString('pt-BR')}`;
          condicoes.push({ sql: `v.saldo_atual ${op.sqlOp} ?`, params: [val], label: lbl });
          labels.push(lbl);
          saldoMatched = true;
          break;
        }
      }
    }
  }

  if (!saldoMatched) {
    const mSaldoEq =
      qSaldo.match(new RegExp(`\\bsaldo(?:\\s+atual|\\s+em\\s+${UNID_SALDO})?\\s+(?:de\\s+)?${NUM}\\b`)) ||
      qSaldo.match(new RegExp(`\\bcom\\s+${NUM}\\s+${UNID_SALDO}\\b`));
    if (mSaldoEq) {
      const val = parseNumeroPt(mSaldoEq[1], mSaldoEq[2]);
      if (val !== null) {
        const lbl = `Saldo = ${val.toLocaleString('pt-BR')}`;
        condicoes.push({ sql: 'v.saldo_atual = ?', params: [val], label: lbl });
        labels.push(lbl);
        saldoMatched = true;
      }
    } else if (/\b(com\s+saldo|saldo\s+positivo|disponive(?:l|is)\s+em\s+estoque)\b/.test(qSaldo)) {
      condicoes.push({ sql: 'v.saldo_atual > 0', params: [], label: 'Saldo > 0' });
      labels.push('Com saldo (> 0)');
      saldoMatched = true;
    }
  }

  return {
    statusList,
    condicoes,
    labels,
    temFiltro: statusList.length > 0 || condicoes.length > 0
  };
}

function extrairOrdenacaoEstoque(qNorm = '') {
  const q = String(qNorm || '').trim();

  // Aceita "organizado por ...", "separado por ...", "separe o relatório de estoque por ...", "em ordem de ..."
  let m = q.match(
    /\b(separ(?:ad[oa]s?|ar|e|a)|agrup(?:ad[oa]s?|ar|e|a)|divid(?:id[oa]s?|ir|e|a)|organiz(?:ad[oa]s?|ar|e|a)|orden(?:ad[oa]s?|ar|e|a)|classific(?:ad[oa]s?|ar|e|a))(?:\s+(?:o|a|os|as|tudo|isso|relatorio|planilha|itens|chapas|insumos|estoque|de|do|da|dos|das|em|sem|com)){0,6}\s+(?:por|em\s+ordem\s+de|pelo|pela)\s+([^?.!]+)/
  );

  let verbo = '';
  let trechoBruto = '';
  if (m) {
    verbo = m[1];
    trechoBruto = m[2];
  } else {
    const mOrd = q.match(/\b(?:em|por)\s+ordem\s+(?:de\s+)?([^?.!]+)/);
    if (mOrd) {
      verbo = 'ordenado';
      trechoBruto = mOrd[1];
    }
  }

  if (!trechoBruto) {
    return { temOrdenacao: false, agrupar: false, campoGrupo: null, criterios: [], direcao: null, label: '' };
  }

  // Corta o trecho se vier comando de remoção de coluna, formato ou outro filtro depois
  const trecho = trechoBruto
    .split(/\b(?:remov(?:er|endo|a)|tir(?:ar|ando|e)|exclu(?:ir|indo|a)|ocult(?:ar|ando|e)|sem\s+as?\s+colunas?|em\s+(?:excel|pdf|xlsx)|no\s+(?:excel|pdf)|com\s+status|com\s+saldo)\b/)[0]
    .trim();

  let direcaoExplicita = null;
  if (/\b(decrescente|desc|maior\s+(?:para|pro|ao)\s+(?:o\s+)?menor|do\s+maior|maiores?\s+primeiro|z\s*-\s*a)\b/.test(q)) {
    direcaoExplicita = 'DESC';
  } else if (/\b(crescente|asc|menor\s+(?:para|pro|ao)\s+(?:o\s+)?maior|do\s+menor|menores?\s+primeiro|alfabetica|a\s*-\s*z)\b/.test(q)) {
    direcaoExplicita = 'ASC';
  }

  const trechoLimpo = trecho
    .replace(
      /\b(em\s+ordem\s+)?(crescente|decrescente|asc|desc|alfabetica|do\s+maior\s+para\s+o\s+menor|do\s+menor\s+para\s+o\s+maior|maior\s+para\s+menor|menor\s+para\s+maior|maiores?\s+primeiro|menores?\s+primeiro|por\s+favor|pfv)\b/g,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();

  const partes = trechoLimpo
    .split(/[,;/]+|\s+e\s+(?:depois\s+)?(?:por\s+)?|\s+depois\s+(?:por\s+)?|\s+seguido\s+de\s+/)
    .map(p => p.trim())
    .filter(Boolean);

  const MAPA_CAMPOS = [
    { key: 'chapas',     rx: /^(?:(?:qtd\.?|quantidade)\s+(?:de\s+)?)?chapas?$/, label: 'Qtd. Chapas', colunaRelatorio: 'QTD Chapas', agrupavel: false, dirPadrao: 'DESC' },
    { key: 'material',   rx: /^(?:materi(?:al|ais)|qualidade|cor)$/,             label: 'Material',    colunaRelatorio: 'Material',   agrupavel: true,  dirPadrao: 'ASC' },
    { key: 'fornecedor', rx: /^fornecedor(?:es)?$/,                              label: 'Fornecedor',  colunaRelatorio: 'Fornecedor', agrupavel: true,  dirPadrao: 'ASC' },
    { key: 'saldo',      rx: /^(?:saldo(?:\s+atual|\s+em\s+pallets?)?|pallets?|paletes?|quantidades?|qtd\.?)$/, label: 'Saldo', colunaRelatorio: 'Saldo Atual', agrupavel: false, dirPadrao: 'DESC' },
    { key: 'minimo',     rx: /^(?:estoque\s+)?minimos?$/,                        label: 'Mínimo',      colunaRelatorio: 'Mínimo',     agrupavel: false, dirPadrao: 'DESC' },
    { key: 'status',     rx: /^(?:status|situacao|alertas?|estado)$/,            label: 'Status',      colunaRelatorio: 'Status',     agrupavel: true,  dirPadrao: 'ASC' },
    { key: 'categoria',  rx: /^(?:categorias?|materia[\s-]+prima)$/,             label: 'Categoria',   colunaRelatorio: 'Categoria',  agrupavel: true,  dirPadrao: 'ASC' },
    { key: 'medida',     rx: /^(?:medidas?|dimens(?:ao|oes))$/,                  label: 'Medida',      colunaRelatorio: 'Medida',     agrupavel: false, dirPadrao: 'ASC' },
    { key: 'modelo',     rx: /^(?:modelos?|tamanhos?|nomes?|itens?|item)$/,      label: 'Modelo',      colunaRelatorio: 'Modelo',     agrupavel: false, dirPadrao: 'ASC' }
  ];

  const criterios = [];
  const vistos = new Set();
  for (const p of partes) {
    const pLimpo = p.replace(/^(?:o|a|os|as|de|do|da|dos|das|por|pelo|pela)\s+/, '').trim();
    for (const campo of MAPA_CAMPOS) {
      if (campo.rx.test(pLimpo) && !vistos.has(campo.key)) {
        vistos.add(campo.key);
        criterios.push({
          ...campo,
          dir: direcaoExplicita || campo.dirPadrao
        });
        break;
      }
    }
  }

  if (!criterios.length) {
    return { temOrdenacao: false, agrupar: false, campoGrupo: null, criterios: [], direcao: null, label: '' };
  }

  const primeiro = criterios[0];
  const querSeparar = /^(separ|agrup|divid|organiz)/.test(verbo);
  const agrupar = Boolean(primeiro.agrupavel);

  const dirTxt = direcaoExplicita
    ? (direcaoExplicita === 'ASC' ? ' (crescente)' : ' (decrescente)')
    : '';
  const label = (querSeparar && agrupar ? 'Separado por ' : 'Ordenado por ') +
    criterios.map(c => c.label).join(' > ') +
    dirTxt;

  return {
    temOrdenacao: true,
    agrupar,
    campoGrupo: agrupar ? primeiro : null,
    criterios,
    direcao: direcaoExplicita,
    label
  };
}

function montarOrderByEstoque(ordenacao) {
  const MAPA_SQL = {
    material:   (dir) => `(v.material = 'NA') ASC, v.material ${dir}`,
    fornecedor: (dir) => `v.fornecedor ${dir}`,
    saldo:      (dir) => `v.saldo_atual ${dir}`,
    minimo:     (dir) => `v.estoque_minimo ${dir}`,
    chapas:     (dir) => `(v.qtd_chapas IS NULL) ASC, v.qtd_chapas ${dir}`,
    status:     (dir) => `FIELD(v.estado_alerta, 'SEM_ESTOQUE', 'COMPRAR', 'OK') ${dir}`,
    categoria:  (dir) => `v.categoria ${dir}`,
    medida:     (dir) => `(v.medida IS NULL OR v.medida = '') ASC, v.medida ${dir}`,
    modelo:     (dir) => `v.modelo ${dir}`
  };

  const clausulas = [];
  if (ordenacao?.criterios?.length) {
    for (const c of ordenacao.criterios) {
      const fn = MAPA_SQL[c.key];
      if (fn) clausulas.push(fn(c.dir === 'DESC' ? 'DESC' : 'ASC'));
    }
  }

  clausulas.push(
    "FIELD(v.estado_alerta, 'SEM_ESTOQUE', 'COMPRAR', 'OK')",
    'v.categoria_id',
    'v.material',
    'v.medida'
  );
  return clausulas.join(', ');
}

function hojeBahiaPartes() {
  const iso = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: 'America/Bahia'
  }).format(new Date());
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m, d, iso };
}

function criarDataUTC(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return dt;
}

function somarDiasUTC(dt, dias) {
  return new Date(dt.getTime() + dias * 86400000);
}

function fmtIsoUTC(dt) {
  return dt.toISOString().slice(0, 10);
}

function fmtBrUTC(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${d}/${m}/${y}`;
}

function parseDataBRStr(dStr, mStr, yStr, anoRef) {
  const d = Number(dStr);
  const m = Number(mStr);
  let y = yStr ? Number(yStr) : anoRef;
  if (y < 100) y += 2000;
  return criarDataUTC(y, m, d);
}

const MESES_PT = {
  janeiro: 1,
  fevereiro: 2,
  marco: 3,
  abril: 4,
  maio: 5,
  junho: 6,
  julho: 7,
  agosto: 8,
  setembro: 9,
  outubro: 10,
  novembro: 11,
  dezembro: 12
};

function extrairIntervaloDatas(textoNorm) {
  const q = String(textoNorm || '');
  const { y: anoAtual, m: mesAtual, d: diaAtual } = hojeBahiaPartes();
  const hoje = criarDataUTC(anoAtual, mesAtual, diaAtual);

  const porCriacao = /\b(feitos?|criad[oa]s?|emitid[oa]s?|lancad[oa]s?|realizad[oa]s?|comprad[oa]s?)\b/.test(q);
  const campo = porCriacao ? 'data_pedido' : 'previsao_entrega';

  // 1. Intervalo explícito: "de 16/12 a 20/12", "entre 16/12 e 07/01", "16/12 até 20/12"
  const mRange = q.match(
    /\b(?:de|entre|do\s+dia)?\s*(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\s*(?:a|ate|e|-)\s*(?:o\s+dia\s+|dia\s+)?(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/
  );
  if (mRange) {
    const [, d1, m1, y1, d2, m2, y2] = mRange;
    const dt1 = parseDataBRStr(d1, m1, y1, anoAtual);
    let dt2 = parseDataBRStr(d2, m2, y2 || y1, anoAtual);
    if (dt1 && dt2) {
      if (!y2 && dt2 < dt1) {
        dt2 = criarDataUTC(dt1.getUTCFullYear() + 1, dt2.getUTCMonth() + 1, dt2.getUTCDate());
      }
      return {
        inicio: fmtIsoUTC(dt1),
        fim: fmtIsoUTC(dt2),
        label: `${fmtBrUTC(dt1)} a ${fmtBrUTC(dt2)}`,
        campo
      };
    }
  }

  // 2. "até (o dia) DD/MM(/YYYY)" / "antes de DD/MM"
  const mAte = q.match(
    /\b(?:ate|antes\s+de|antes\s+do\s+dia)\s+(?:o\s+dia\s+|dia\s+)?(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/
  );
  if (mAte) {
    const [, d2, m2, y2] = mAte;
    let dt2 = parseDataBRStr(d2, m2, y2, anoAtual);
    if (dt2) {
      if (!y2 && dt2 < hoje && (hoje - dt2) / 86400000 > 180) {
        dt2 = criarDataUTC(anoAtual + 1, dt2.getUTCMonth() + 1, dt2.getUTCDate());
      }
      return {
        inicio: null,
        fim: fmtIsoUTC(dt2),
        label: `até ${fmtBrUTC(dt2)}`,
        campo
      };
    }
  }

  // 3. "a partir de / depois de / desde DD/MM(/YYYY)"
  const mDepois = q.match(
    /\b(?:a\s+partir\s+de|a\s+partir\s+do\s+dia|depois\s+de|depois\s+do\s+dia|desde)\s+(?:o\s+dia\s+|dia\s+)?(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/
  );
  if (mDepois) {
    const [, d1, m1, y1] = mDepois;
    const dt1 = parseDataBRStr(d1, m1, y1, anoAtual);
    if (dt1) {
      return {
        inicio: fmtIsoUTC(dt1),
        fim: null,
        label: `a partir de ${fmtBrUTC(dt1)}`,
        campo
      };
    }
  }

  // 4. Data única: "dia 18/12", "para 18/12", "no dia 18/12/2026"
  const mDia = q.match(
    /\b(?:para\s+o\s+dia|para\s+dia|para|pra|no\s+dia|do\s+dia|dia|em)\s+(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/
  );
  if (mDia) {
    const [, d1, m1, y1] = mDia;
    const dt1 = parseDataBRStr(d1, m1, y1, anoAtual);
    if (dt1) {
      const iso = fmtIsoUTC(dt1);
      return {
        inicio: iso,
        fim: iso,
        label: `dia ${fmtBrUTC(dt1)}`,
        campo
      };
    }
  }

  // 5. Dias relativos: hoje, amanhã, ontem
  if (/\bhoje\b/.test(q)) {
    const iso = fmtIsoUTC(hoje);
    return { inicio: iso, fim: iso, label: `hoje (${fmtBrUTC(hoje)})`, campo };
  }
  if (/\bamanha\b/.test(q)) {
    const dt = somarDiasUTC(hoje, 1);
    const iso = fmtIsoUTC(dt);
    return { inicio: iso, fim: iso, label: `amanhã (${fmtBrUTC(dt)})`, campo };
  }
  if (/\bontem\b/.test(q)) {
    const dt = somarDiasUTC(hoje, -1);
    const iso = fmtIsoUTC(dt);
    return { inicio: iso, fim: iso, label: `ontem (${fmtBrUTC(dt)})`, campo };
  }

  // 6. "próximos X dias" / "últimos X dias"
  const mProxDias = q.match(/\b(?:nos\s+)?proximos?\s+(\d{1,3})\s+dias?\b/);
  if (mProxDias) {
    const n = Number(mProxDias[1]);
    const dt2 = somarDiasUTC(hoje, n);
    return {
      inicio: fmtIsoUTC(hoje),
      fim: fmtIsoUTC(dt2),
      label: `próximos ${n} dias (${fmtBrUTC(hoje)} a ${fmtBrUTC(dt2)})`,
      campo
    };
  }

  const mUltDias = q.match(/\b(?:nos\s+)?ultimos?\s+(\d{1,3})\s+dias?\b/);
  if (mUltDias) {
    const n = Number(mUltDias[1]);
    const dt1 = somarDiasUTC(hoje, -n);
    return {
      inicio: fmtIsoUTC(dt1),
      fim: fmtIsoUTC(hoje),
      label: `últimos ${n} dias (${fmtBrUTC(dt1)} a ${fmtBrUTC(hoje)})`,
      campo
    };
  }

  // 7. Semanas (Segunda a Domingo no padrão PT-BR)
  const diaSem = hoje.getUTCDay(); // 0 = Dom, 1 = Seg ... 6 = Sáb
  const diffSeg = diaSem === 0 ? -6 : 1 - diaSem;
  const segundaAtual = somarDiasUTC(hoje, diffSeg);
  const domingoAtual = somarDiasUTC(segundaAtual, 6);

  if (/\b(?:proxima\s+semana|semana\s+que\s+vem|semana\s+seguinte)\b/.test(q)) {
    const seg = somarDiasUTC(segundaAtual, 7);
    const dom = somarDiasUTC(domingoAtual, 7);
    return {
      inicio: fmtIsoUTC(seg),
      fim: fmtIsoUTC(dom),
      label: `próxima semana (${fmtBrUTC(seg)} a ${fmtBrUTC(dom)})`,
      campo
    };
  }

  if (/\b(?:semana\s+passada|ultima\s+semana)\b/.test(q)) {
    const seg = somarDiasUTC(segundaAtual, -7);
    const dom = somarDiasUTC(domingoAtual, -7);
    return {
      inicio: fmtIsoUTC(seg),
      fim: fmtIsoUTC(dom),
      label: `semana passada (${fmtBrUTC(seg)} a ${fmtBrUTC(dom)})`,
      campo
    };
  }

  if (/\b(?:[dn]?essa|[dn]?esta|na|da|para\s+a|pra)\s+semana\b|\bsemana\s+atual\b/.test(q)) {
    return {
      inicio: fmtIsoUTC(segundaAtual),
      fim: fmtIsoUTC(domingoAtual),
      label: `essa semana (${fmtBrUTC(segundaAtual)} a ${fmtBrUTC(domingoAtual)})`,
      campo
    };
  }

  // 8. Meses relativos
  if (/\b(?:proximo\s+mes|mes\s+que\s+vem|mes\s+seguinte)\b/.test(q)) {
    const ini = criarDataUTC(anoAtual, mesAtual + 1, 1);
    const fim = criarDataUTC(anoAtual, mesAtual + 2, 0);
    return {
      inicio: fmtIsoUTC(ini),
      fim: fmtIsoUTC(fim),
      label: `próximo mês (${fmtBrUTC(ini)} a ${fmtBrUTC(fim)})`,
      campo
    };
  }

  if (/\b(?:mes\s+passado|ultimo\s+mes)\b/.test(q)) {
    const ini = criarDataUTC(anoAtual, mesAtual - 1, 1);
    const fim = criarDataUTC(anoAtual, mesAtual, 0);
    return {
      inicio: fmtIsoUTC(ini),
      fim: fmtIsoUTC(fim),
      label: `mês passado (${fmtBrUTC(ini)} a ${fmtBrUTC(fim)})`,
      campo
    };
  }

  if (/\b(?:[dn]?esse|[dn]?este|no|do|para\s+o|pro)\s+mes\b|\bmes\s+atual\b/.test(q)) {
    const ini = criarDataUTC(anoAtual, mesAtual, 1);
    const fim = criarDataUTC(anoAtual, mesAtual + 1, 0);
    return {
      inicio: fmtIsoUTC(ini),
      fim: fmtIsoUTC(fim),
      label: `esse mês (${fmtBrUTC(ini)} a ${fmtBrUTC(fim)})`,
      campo
    };
  }

  // 9. Mês por extenso: "em janeiro", "para dezembro", "janeiro de 2027"
  const mMesNome = q.match(
    /\b(?:em|de|do\s+mes\s+de|mes\s+de|para|pra)?\s*(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+(?:de\s+)?(\d{4}))?\b/
  );
  if (mMesNome) {
    const mesNum = MESES_PT[mMesNome[1]];
    let anoAlvo = mMesNome[2] ? Number(mMesNome[2]) : anoAtual;
    if (!mMesNome[2] && !porCriacao && mesNum < mesAtual) {
      anoAlvo += 1;
    }
    const ini = criarDataUTC(anoAlvo, mesNum, 1);
    const fim = criarDataUTC(anoAlvo, mesNum + 1, 0);
    return {
      inicio: fmtIsoUTC(ini),
      fim: fmtIsoUTC(fim),
      label: `${mMesNome[1]} de ${anoAlvo} (${fmtBrUTC(ini)} a ${fmtBrUTC(fim)})`,
      campo
    };
  }

  return null;
}

const RX_COMPARATIVO = /\b(compar(?:a|e|ar|acao|ativo)|diferenca\s+entre|versus|vs\.?|melhor\s+entre|qual\s+(?:e\s+)?melhor\b.*\bou\b|quem\s+(?:e\s+)?melhor\b.*\bou\b|lado\s+a\s+lado)\b/;

const RX_INICIO_SEGUNDA_PERGUNTA = /^(?:tambem\s+|tb\s+|tbm\s+|me\s+(?:diz|diga|fala|mostra|passa)\s+|quais?\s+|qual\s+|quanto[as]?\s+|como\s+|quem\s+|onde\s+|tem(?:os)?\s+|ha\s+|mostr[ae]r?\s+|exib[ae]r?\s+|ger[ae]r?\s+|list[ae]r?\s+|pedidos?\b|estoque\b|facas?\b|medidas?\b|prazos?\b|padroes?\b|padrao\b|sem\s+estoque\b|resumo\b|a\s+faca\b|o\s+estoque\b|os\s+pedidos?\b)/;

function detectarComparativo(qNorm, fornecedoresLista = []) {
  if (RX_COMPARATIVO.test(qNorm)) return true;
  if (/\b[a-z]{3,}\s+x\s+[a-z]{3,}\b/.test(qNorm)) return true;
  const fornsEncontrados = fornecedoresLista.filter(f => qNorm.includes(normalizar(f.nome)));
  if (
    fornsEncontrados.length >= 2 &&
    /\b(melhor|pior|rapid[oa]|atras[ao]|prazo|compar|diferenca|versus|vs|x)\b/.test(qNorm)
  ) {
    return true;
  }
  return false;
}

function dividirPerguntasCompostas(perguntaOriginal, fornecedoresLista = []) {
  const txt = String(perguntaOriginal || '').trim();
  if (txt.length < 14) return [txt];
  const q = normalizar(txt);

  if (detectarComparativo(q, fornecedoresLista)) return [txt];

  const mInterrog = txt.match(/^([^?]{6,}\?)\s*(.{6,})$/);
  if (mInterrog) {
    return [mInterrog[1].trim(), mInterrog[2].trim()];
  }

  const porSep = txt.split(/\s*[;\n]+\s*/).map(s => s.trim()).filter(s => s.length >= 8);
  if (porSep.length >= 2) {
    return porSep.slice(0, 2);
  }

  if (/\bentre\s+\d{1,2}[/-]\d{1,2}\s+e\s+\d{1,2}[/-]\d{1,2}\b/.test(q)) return [txt];
  if (/\b(remov(?:er|a)|tir(?:ar|e)|exclu(?:ir|a)|ocult(?:ar|e)|sem\s+as?\s+colunas?)\b/.test(q)) return [txt];

  const rxE = /(?:,\s*|\s+)e\s+(?:tambem\s+|também\s+)?/gi;
  let m;
  while ((m = rxE.exec(txt)) !== null) {
    const left = txt.slice(0, m.index).replace(/^[\s,]+|[\s,]+$/g, '');
    const right = txt.slice(m.index + m[0].length).replace(/^[\s,]+|[\s,]+$/g, '');
    if (left.length < 10 || right.length < 8) continue;

    const leftNorm = normalizar(left);
    const rightNorm = normalizar(right);

    if (/\bpard[ao]s?$/.test(leftNorm) && /^branc[ao]s?\b/.test(rightNorm)) continue;
    if (/\bbranc[ao]s?$/.test(leftNorm) && /^pard[ao]s?\b/.test(rightNorm)) continue;

    if (RX_INICIO_SEGUNDA_PERGUNTA.test(rightNorm)) {
      return [left, right];
    }
  }

  return [txt];
}

function dividirLadosComparativo(qNorm) {
  let limpo = String(qNorm || '')
    .replace(
      /^(?:me\s+)?(?:compar(?:a|e|ar)|fa(?:z|ca)\s+(?:um\s+)?comparativo(?:\s+d[eo]s?)?|qual\s+(?:e\s+)?a\s+diferenca\s+entre|diferenca\s+entre|qual\s+(?:e\s+)?melhor\s*(?:entre|:)?|quem\s+(?:e\s+)?melhor\s*(?:entre|:)?|comparativo\s+(?:entre|de|dos|das)?)\s*/,
      ''
    )
    .replace(/[?!.:]+$/g, '')
    .replace(/\b(?:nos?\s+ultimos?\s+\d+\s+dias?|n?ess[ae]\s+(?:semana|mes)|n?ess[ae]\s+periodo)\b.*$/, '')
    .trim();

  const separadores = [
    /\s+versus\s+/,
    /\s+vs\.?\s+/,
    /\s+contra\s+/,
    /\s+com\s+(?:a\s+|o\s+)?/,
    /\s+ou\s+(?:a\s+|o\s+)?/,
    /\s+e\s+(?:a\s+|o\s+)?/
  ];

  for (const sep of separadores) {
    const idx = limpo.search(sep);
    if (idx > 0) {
      const m = limpo.match(sep);
      const a = limpo.slice(0, idx).trim();
      const b = limpo.slice(idx + m[0].length).trim();
      if (a.length >= 2 && b.length >= 2) return [a, b];
    }
  }

  const mX = limpo.match(/^(.+?)\s+x\s+(.+)$/);
  if (mX && !(/\d$/.test(mX[1].trim()) && /^\d/.test(mX[2].trim()))) {
    return [mX[1].trim(), mX[2].trim()];
  }
  return [];
}

async function executarComparativo({
  perguntaOriginal,
  q,
  fornecedores,
  periodoMatch,
  fornecedorMatch
}) {
  // 1. COMPARATIVO DE FORNECEDORES
  const fornsEncontrados = fornecedores
    .filter(f => q.includes(normalizar(f.nome)))
    .sort((a, b) => q.indexOf(normalizar(a.nome)) - q.indexOf(normalizar(b.nome)))
    .slice(0, 3);

  if (fornsEncontrados.length >= 2) {
    const ids = fornsEncontrados.map(f => f.id);
    const ph = ids.map(() => '?').join(',');
    const { iso: hojeIso } = hojeBahiaPartes();

    const [statsRows] = await stocklyPool.query(`
      SELECT f.id, f.nome, f.prazo_medio_dias,
             s.prazo_real_medio_dias, s.taxa_atraso_pct,
             s.taxa_entrega_completa_pct, s.total_pedidos_analisados
      FROM fornecedores f
      LEFT JOIN assistente_fornecedor_stats s ON s.fornecedor_id = f.id
      WHERE f.id IN (${ph})
    `, ids);
    const statsMap = new Map(statsRows.map(r => [Number(r.id), r]));

    const wherePed = [`p.fornecedor_id IN (${ph})`, "p.status <> 'CANCELADO'"];
    const paramsPed = [...ids];
    if (periodoMatch) {
      if (periodoMatch.inicio && periodoMatch.fim) {
        wherePed.push('DATE(p.data_pedido) BETWEEN ? AND ?');
        paramsPed.push(periodoMatch.inicio, periodoMatch.fim);
      } else if (periodoMatch.inicio) {
        wherePed.push('DATE(p.data_pedido) >= ?');
        paramsPed.push(periodoMatch.inicio);
      } else if (periodoMatch.fim) {
        wherePed.push('DATE(p.data_pedido) <= ?');
        paramsPed.push(periodoMatch.fim);
      }
    }

    const [pedRows] = await stocklyPool.query(`
      SELECT p.fornecedor_id,
             COUNT(DISTINCT p.id) AS total_pedidos,
             COUNT(DISTINCT CASE WHEN p.status IN ('ABERTO', 'PARCIAL') THEN p.id END) AS pedidos_abertos,
             COUNT(DISTINCT CASE WHEN p.status IN ('ABERTO', 'PARCIAL') AND p.previsao_entrega IS NOT NULL AND DATE(p.previsao_entrega) < ? THEN p.id END) AS atrasados_abertos,
             COALESCE(SUM(pi.qtd_pedida), 0) AS vol_pedido,
             COALESCE(SUM(pi.qtd_recebida), 0) AS vol_recebido
      FROM pedidos_compra p
      LEFT JOIN pedido_itens pi ON pi.pedido_id = p.id AND pi.status_item <> 'CANCELADO'
      WHERE ${wherePed.join(' AND ')}
      GROUP BY p.fornecedor_id
    `, [hojeIso, ...paramsPed]);
    const pedMap = new Map(pedRows.map(r => [Number(r.fornecedor_id), r]));

    const [estRows] = await stocklyPool.query(`
      SELECT fornecedor_id,
             COUNT(*) AS posicoes,
             SUM(CASE WHEN estado_alerta = 'SEM_ESTOQUE' THEN 1 ELSE 0 END) AS zerados,
             COALESCE(SUM(CASE WHEN categoria_slug = 'chapas' THEN saldo_atual ELSE 0 END), 0) AS pallets,
             COALESCE(SUM(CASE WHEN categoria_slug = 'chapas' THEN COALESCE(qtd_chapas, 0) ELSE 0 END), 0) AS chapas
      FROM vw_estoque_alertas
      WHERE fornecedor_id IN (${ph})
      GROUP BY fornecedor_id
    `, ids);
    const estMap = new Map(estRows.map(r => [Number(r.fornecedor_id), r]));

    const dados = fornsEncontrados.map(f => {
      const st = statsMap.get(Number(f.id)) || {};
      const pd = pedMap.get(Number(f.id)) || {};
      const es = estMap.get(Number(f.id)) || {};
      return {
        nome: f.nome,
        prazoReal: st.prazo_real_medio_dias != null ? Number(st.prazo_real_medio_dias) : null,
        prazoCad: st.prazo_medio_dias != null ? Number(st.prazo_medio_dias) : null,
        atraso: st.taxa_atraso_pct != null ? Number(st.taxa_atraso_pct) : null,
        completude: st.taxa_entrega_completa_pct != null ? Number(st.taxa_entrega_completa_pct) : null,
        totalPedidos: Number(pd.total_pedidos || 0),
        abertos: Number(pd.pedidos_abertos || 0),
        atrasadosAbertos: Number(pd.atrasados_abertos || 0),
        volPedido: Number(pd.vol_pedido || 0),
        volRecebido: Number(pd.vol_recebido || 0),
        posicoes: Number(es.posicoes || 0),
        zerados: Number(es.zerados || 0),
        pallets: Number(es.pallets || 0),
        chapas: Number(es.chapas || 0)
      };
    });

    const comPrazo = dados.filter(d => d.prazoReal !== null).sort((a, b) => a.prazoReal - b.prazoReal);
    const comAtraso = dados.filter(d => d.atraso !== null).sort((a, b) => a.atraso - b.atraso);
    const porVolume = [...dados].sort((a, b) => b.volPedido - a.volPedido);

    const destaques = [];
    if (comPrazo.length >= 2 && comPrazo[0].prazoReal !== comPrazo[1].prazoReal) {
      destaques.push(`**${comPrazo[0].nome}** entrega mais rápido (**${comPrazo[0].prazoReal} dias** em média)`);
    }
    if (comAtraso.length >= 2 && comAtraso[0].atraso !== comAtraso[1].atraso) {
      destaques.push(`**${comAtraso[0].nome}** tem menor atraso (**${comAtraso[0].atraso}%**)`);
    }
    if (porVolume[0].volPedido > 0 && porVolume[0].volPedido !== porVolume[1].volPedido) {
      destaques.push(`**${porVolume[0].nome}** concentra o maior volume comprado (**${porVolume[0].volPedido.toLocaleString('pt-BR')}**)`);
    }

    const nomesLabel = dados.map(d => `**${d.nome}**`).join(' vs ');
    const periodoTxt = periodoMatch ? ` (${periodoMatch.label})` : '';
    const resposta = `Comparativo direto entre ${nomesLabel}${periodoTxt}:` +
      (destaques.length ? `\n• ${destaques.join('\n• ')}.` : '');

    const colunas = ['Indicador', ...dados.map(d => d.nome)];
    const linhas = [
      ['Prazo Real Médio', ...dados.map(d => d.prazoReal !== null ? `${d.prazoReal} dias` : (d.prazoCad !== null ? `${d.prazoCad}d (cad.)` : '-'))],
      ['Taxa de Atraso', ...dados.map(d => d.atraso !== null ? `${d.atraso}%` : '-')],
      ['Entrega Completa', ...dados.map(d => d.completude !== null ? `${d.completude}%` : '-')],
      [periodoMatch ? `Pedidos (${periodoMatch.label})` : 'Pedidos Analisados', ...dados.map(d => String(d.totalPedidos))],
      ['Em Aberto (Atrasados)', ...dados.map(d => `${d.abertos} (${d.atrasadosAbertos} atr.)`)],
      ['Volume Comprado', ...dados.map(d => d.volPedido.toLocaleString('pt-BR'))],
      ['Volume Recebido', ...dados.map(d => d.volRecebido.toLocaleString('pt-BR'))],
      ['Estoque Atual (Pallets)', ...dados.map(d => `${fmtQtd(d.pallets, 'pallet')} pl (${d.chapas.toLocaleString('pt-BR')} ch)`)],
      ['Itens Sem Estoque', ...dados.map(d => `${d.zerados} de ${d.posicoes}`)]
    ];

    return {
      ok: true,
      resposta,
      tabela: { colunas, linhas },
      relatorio: {
        titulo: `Comparativo de Fornecedores - ${dados.map(d => d.nome).join(' vs ')}`,
        subtitulo: `Consulta: "${perguntaOriginal}"`,
        resumo: limparMarkdown(resposta),
        colunas,
        linhas
      }
    };
  }

  // 2. COMPARATIVO PARDO vs BRANCO
  if (/\bpard[ao]s?\b/.test(q) && /\bbranc[ao]s?\b/.test(q)) {
    const whereM = ["material IN ('PARDO', 'BRANCO')"];
    const paramsM = [];
    if (fornecedorMatch) {
      whereM.push('fornecedor_id = ?');
      paramsM.push(fornecedorMatch.id);
    }

    const [rows] = await stocklyPool.query(`
      SELECT material,
             COUNT(*) AS posicoes,
             SUM(CASE WHEN saldo_atual > 0 THEN 1 ELSE 0 END) AS com_saldo,
             SUM(CASE WHEN estado_alerta = 'SEM_ESTOQUE' THEN 1 ELSE 0 END) AS sem_estoque,
             SUM(CASE WHEN estado_alerta = 'COMPRAR' THEN 1 ELSE 0 END) AS comprar,
             COALESCE(SUM(saldo_atual), 0) AS total_pallets,
             COALESCE(SUM(COALESCE(qtd_chapas, 0)), 0) AS total_chapas
      FROM vw_estoque_alertas
      WHERE ${whereM.join(' AND ')}
      GROUP BY material
    `, paramsM);

    const mapMat = new Map(rows.map(r => [r.material, r]));
    const pardo = mapMat.get('PARDO') || {};
    const branco = mapMat.get('BRANCO') || {};

    const plP = Number(pardo.total_pallets || 0);
    const plB = Number(branco.total_pallets || 0);
    const chP = Number(pardo.total_chapas || 0);
    const chB = Number(branco.total_chapas || 0);
    const fornTxt = fornecedorMatch ? ` (${fornecedorMatch.nome})` : '';

    const resposta = `Comparativo de estoque **Pardo vs Branco**${fornTxt}: hoje temos **${fmtQtd(plP, 'pallet')} pallet(s)** de **Pardo** (${chP.toLocaleString('pt-BR')} chapas) contra **${fmtQtd(plB, 'pallet')} pallet(s)** de **Branco** (${chB.toLocaleString('pt-BR')} chapas).`;

    const colunas = ['Indicador', 'Pardo', 'Branco'];
    const linhas = [
      ['Posições Cadastradas', String(pardo.posicoes || 0), String(branco.posicoes || 0)],
      ['Posições com Saldo', String(pardo.com_saldo || 0), String(branco.com_saldo || 0)],
      ['Total em Pallets', `${fmtQtd(plP, 'pallet')} pallet`, `${fmtQtd(plB, 'pallet')} pallet`],
      ['Total em Chapas', chP.toLocaleString('pt-BR'), chB.toLocaleString('pt-BR')],
      ['Abaixo do Mínimo', String(pardo.comprar || 0), String(branco.comprar || 0)],
      ['Sem Estoque', String(pardo.sem_estoque || 0), String(branco.sem_estoque || 0)]
    ];

    return {
      ok: true,
      resposta,
      tabela: { colunas, linhas },
      relatorio: {
        titulo: `Comparativo Pardo vs Branco${fornTxt}`,
        subtitulo: `Consulta: "${perguntaOriginal}"`,
        resumo: limparMarkdown(resposta),
        colunas,
        linhas
      }
    };
  }

  const lados = dividirLadosComparativo(q);

  // 3. COMPARATIVO DE FACAS (Ecoflow)
  if (/\bfacas?\b/.test(q) && lados.length === 2) {
    const facas = await carregarFacasEcoflow();
    const resA = buscarFacasNaPergunta(lados[0], lados[0], facas, {});
    const resB = buscarFacasNaPergunta(lados[1], lados[1], facas, {});

    if (resA.length && resB.length) {
      const fA = resA[0];
      const fB = resB.find(x => x.id !== fA.id) || resB[0];
      if (fA.id !== fB.id) {
        const resposta = `Comparativo direto entre as facas **${fA.nomeExibicao}** (${fA.categoriaFmt}) e **${fB.nomeExibicao}** (${fB.categoriaFmt}):`;
        const colunas = ['Campo', fA.nomeExibicao, fB.nomeExibicao];
        const linhas = [
          ['Tipo / Categoria', fA.categoriaFmt || 'Não informado', fB.categoriaFmt || 'Não informado'],
          ['Modelo', fA.modelo || 'Não informado', fB.modelo || 'Não informado'],
          ['Tam. Referência', fA.tamanho_referencia || 'Não informado', fB.tamanho_referencia || 'Não informado'],
          ['Medida', fA.medida || 'Não informado', fB.medida || 'Não informado'],
          ['Versão', fA.versao || 'Não informado', fB.versao || 'Não informado'],
          ['Componente', fA.componente || 'Não informado', fB.componente || 'Não informado'],
          ['Configuração', fA.configuracao || 'Não informado', fB.configuracao || 'Não informado'],
          ['Utilização', fA.utilizacao || 'Não informado', fB.utilizacao || 'Não informado'],
          ['Chapas Utilizadas', fA.chapasLista.join(', ') || 'Não informado', fB.chapasLista.join(', ') || 'Não informado']
        ];
        const imagens = [fA, fB]
          .filter(f => f.fotoUrl)
          .map(f => ({
            faca_id: f.id,
            titulo: f.nomeExibicao,
            subtitulo: [f.categoriaFmt, f.medida, f.configuracao].filter(Boolean).join(' • '),
            url: f.fotoUrl
          }));

        return {
          ok: true,
          resposta,
          tabela: { colunas, linhas },
          imagens,
          relatorio: {
            titulo: `Comparativo de Facas - ${fA.nomeExibicao} vs ${fB.nomeExibicao}`,
            subtitulo: `Consulta: "${perguntaOriginal}"`,
            resumo: limparMarkdown(resposta),
            colunas,
            linhas
          }
        };
      }
    }
  }

  // 4. COMPARATIVO DE CHAPAS
  const base = await carregarBaseChapaCaixas();
  let chapasComp = [];

  if (lados.length === 2) {
    const cA = identificarChapasNaPergunta(lados[0], base, extrairMedida(lados[0]));
    const cB = identificarChapasNaPergunta(lados[1], base, extrairMedida(lados[1]));
    if (cA.length && cB.length) {
      const escolhidaA = cA[0];
      const escolhidaB = cB.find(x => x.chapaNorm !== escolhidaA.chapaNorm) || cB[0];
      if (escolhidaA.chapaNorm !== escolhidaB.chapaNorm) {
        chapasComp = [escolhidaA, escolhidaB];
      }
    }
  }

  if (chapasComp.length < 2) {
    const qChapa = normChapa(q);
    const achadas = base.chapasCatalogo
      .filter(c => bateTermoExato(qChapa, c.chapaNorm))
      .sort((a, b) => qChapa.indexOf(a.chapaNorm) - qChapa.indexOf(b.chapaNorm));
    const unicas = [];
    for (const c of achadas) {
      if (!unicas.some(u => u.chapaNorm === c.chapaNorm)) unicas.push(c);
    }
    if (unicas.length >= 2) chapasComp = unicas.slice(0, 3);
  }

  if (chapasComp.length >= 2) {
    const detalhes = chapasComp.map(c => {
      const est = resumirEstoqueDaChapa(c.chapa, c.medidasLista, base.estoqueChapas);
      const caixas = base.vinculos.filter(v => v.chapaNorm === c.chapaNorm);
      const qtd2x = caixas.filter(v => v.qtdPorCaixa === 2).length;
      return {
        ...c,
        est,
        caixas,
        qtd2x,
        modelosSet: new Set(caixas.map(v => v.modeloBase))
      };
    });

    let emComumTxt = '';
    if (detalhes.length === 2) {
      const comuns = [...detalhes[0].modelosSet].filter(m => detalhes[1].modelosSet.has(m));
      if (comuns.length) {
        emComumTxt = ` Elas compartilham **${comuns.length} modelo(s)** em comum (${comuns.slice(0, 5).join(', ')}${comuns.length > 5 ? '…' : ''}).`;
      }
    }

    const resposta = `Comparativo entre as chapas ${detalhes.map(d => `**${d.chapa}**`).join(' vs ')}:${emComumTxt}`;
    const colunas = ['Característica', ...detalhes.map(d => d.chapa)];
    const linhas = [
      ['Medida (mm)', ...detalhes.map(d => d.medidaTexto === 'A confirmar' ? 'A confirmar' : `${d.medidaTexto} mm`)],
      ['Materiais', ...detalhes.map(d => d.materiais.length ? d.materiais.join(', ') : '-')],
      ['Saldo (Pallets)', ...detalhes.map(d => d.est ? `${fmtQtd(d.est.totalPallets, 'pallet')} pallet` : 'Sem cadastro')],
      ['QTD Chapas', ...detalhes.map(d => d.est && d.est.totalQtdChapas !== null ? d.est.totalQtdChapas.toLocaleString('pt-BR') : '-')],
      ['Modelos de Caixa', ...detalhes.map(d => `${d.caixas.length} modelo(s)${d.qtd2x ? ` (${d.qtd2x} em 2x)` : ''}`)],
      ['Exemplos de Caixas', ...detalhes.map(d => d.caixas.length ? d.caixas.slice(0, 4).map(v => v.modeloBase).join(', ') + (d.caixas.length > 4 ? '…' : '') : '-')]
    ];

    return {
      ok: true,
      resposta,
      tabela: { colunas, linhas },
      relatorio: {
        titulo: `Comparativo de Chapas - ${detalhes.map(d => d.chapa).join(' vs ')}`,
        subtitulo: `Consulta: "${perguntaOriginal}"`,
        resumo: limparMarkdown(resposta),
        colunas,
        linhas
      }
    };
  }

  return {
    ok: false,
    resposta: 'Não identifiquei dois itens distintos para comparar. Tente, por exemplo: *"Compara a Sapelba com a Klabin"*, *"Compara a chapa N35 com a N45"*, *"Compara a faca N35 com a N30"* ou *"Compara estoque pardo e branco"*.'
  };
}

function bateTermoExato(textoNorm, termoNorm) {
  if (!textoNorm || !termoNorm) return false;
  if (textoNorm === termoNorm) return true;
  const esc = termoNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(textoNorm);
}

function bateValorChapa(valorCampo, chaves) {
  const campoNorm = normChapa(valorCampo);
  if (!campoNorm) return false;

  for (const chave of chaves) {
    const c = normChapa(chave);
    if (!c) continue;
    if (bateTermoExato(campoNorm, c)) return true;
  }
  return false;
}

function extrairCodigoChapa(textoNorm, medidaMatch) {
  if (medidaMatch?.direta) return medidaMatch.direta;

  const stop = new Set([
    'pardo', 'parda', 'branco', 'branca', 'de', 'do', 'da', 'com', 'para',
    'que', 'qual', 'quais', 'em', 'no', 'na', 'essa', 'esta', 'uma', 'um',
    'caixa', 'caixas', 'modelo', 'modelos', 'se', 'faz', 'fazem', 'medida',
    'medidas', 'tamanho', 'tamanhos', 'estoque', 'saldo'
  ]);

  const mChapa = textoNorm.match(/\b(?:chapa|tamanho)\s+(?:de\s+|do\s+|da\s+)?([a-z0-9][a-z0-9._/-]{0,24})\b/);
  if (mChapa && !stop.has(mChapa[1])) {
    return mChapa[1].toUpperCase();
  }

  const mCod = textoNorm.match(/\b([a-z]{1,2}\d{1,3})\b/);
  if (mCod && !stop.has(mCod[1])) return mCod[1].toUpperCase();

  return null;
}

function parseInfoModelo(modeloRaw = '', observacao = '') {
  const raw = String(modeloRaw || '').trim();
  const obs = String(observacao || '').trim();
  const eh2x =
    /^2x\s+/i.test(raw) ||
    /\(\s*2\s*chapas?\s*\)/i.test(raw) ||
    /\b2\s*chapas?\b|\(\s*2x\s*\)/i.test(obs);

  const modeloBase = raw
    .replace(/^2x\s+/i, '')
    .replace(/\s*\(\s*2\s*chapas?\s*\)\s*/gi, '')
    .trim();

  const medidaObsMatch = obs.match(/Medidas?:\s*([^|]+)/i);
  const medidasObs = medidaObsMatch
    ? medidaObsMatch[1]
      .replace(/\s*mm\b/gi, '')
      .split(/\s*\/\s*/)
      .map(m => m.trim())
      .filter(Boolean)
    : [];

  return {
    modeloBase,
    qtdPorCaixa: eh2x ? 2 : 1,
    rotuloQtd: eh2x ? '2 chapas (2x)' : '1 chapa',
    medidasObs
  };
}

function formatarListaMedidas(medidas = []) {
  const limpas = Array.from(new Set(medidas.map(m => String(m || '').trim()).filter(Boolean)));
  const confirmadas = limpas.filter(m => normalizar(m) !== 'a confirmar');
  if (confirmadas.length) return confirmadas.join(' / ');
  return limpas.length ? 'A confirmar' : '-';
}

const STOPWORDS_APRENDIZADO = new Set([
  'o', 'a', 'os', 'as', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'nos', 'nas',
  'um', 'uma', 'uns', 'umas', 'e', 'ou', 'que', 'qual', 'quais', 'quanto', 'quantas',
  'quantos', 'para', 'pra', 'por', 'com', 'sem', 'se', 'me', 'diz', 'diga', 'fala',
  'leila', 'favor', 'hoje', 'agora', 'ai', 'ta', 'eh', 'ser', 'sao', 'foi', 'esta', 'estao'
]);

const normPerguntaKey = (txt = '') =>
  normBusca(txt)
    .replace(/[?!.,;:()[\]{}"'`´~^]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const extrairTokensSignificativos = (txt = '') => {
  const tokens = normPerguntaKey(txt)
    .split(' ')
    .filter(t => t.length >= 2 && !STOPWORDS_APRENDIZADO.has(t));
  return Array.from(new Set(tokens));
};

const extrairCodigosNumericos = (txt = '') =>
  Array.from(new Set(normPerguntaKey(txt).split(' ').filter(t => /\d/.test(t))));

async function buscarAprendizadoDireto(perguntaOriginal, qExpandida) {
  try {
    const [regras] = await stocklyPool.query(`
      SELECT id, pergunta_original, pergunta_normalizada, palavras_chave,
             resposta_corrigida, dados_json, aprovacoes, usos
      FROM assistente_aprendizado
      WHERE ativo = 1
        AND status = 'CORRIGIDA'
        AND tipo_correcao = 'RESPOSTA_DIRETA'
        AND resposta_corrigida IS NOT NULL
        AND TRIM(resposta_corrigida) <> ''
      ORDER BY atualizado_em DESC
      LIMIT 300
    `);

    if (!regras.length) return null;

    const pOrigNorm = normPerguntaKey(perguntaOriginal);
    const pExpNorm = normPerguntaKey(qExpandida);
    const tokensPergunta = extrairTokensSignificativos(pExpNorm);
    const codigosPergunta = extrairCodigosNumericos(pExpNorm).sort().join('|');

    // 1. Match exato pela pergunta normalizada
    for (const r of regras) {
      if (r.pergunta_normalizada === pOrigNorm || r.pergunta_normalizada === pExpNorm) {
        return r;
      }
    }

    // 2. Match explícito pelas palavras-chave / variações ensinadas (1 frase por linha, preservando vírgulas)
    for (const r of regras) {
      if (!r.palavras_chave) continue;
      const frases = splitFrasesPorLinha(r.palavras_chave).map(normPerguntaKey).filter(Boolean);
      for (const frase of frases) {
        const matchExatoCurto = frase.length >= 2 && (pOrigNorm === frase || pExpNorm === frase);
        const matchTrecho = frase.length >= 3 && (bateTermoExato(pOrigNorm, frase) || bateTermoExato(pExpNorm, frase));
        if (matchExatoCurto || matchTrecho) {
          return r;
        }
      }
    }

    // 3. Similaridade alta por tokens significativos (exige mesmos códigos numéricos, ex.: C1 != C2)
    let melhor = null;
    let melhorScore = 0;

    for (const r of regras) {
      const codigosRegra = extrairCodigosNumericos(r.pergunta_normalizada).sort().join('|');
      if (codigosRegra !== codigosPergunta) continue;

      const tokensRegra = extrairTokensSignificativos(r.pergunta_normalizada);
      if (tokensRegra.length < 2 || !tokensPergunta.length) continue;

      const setP = new Set(tokensPergunta);
      const comuns = tokensRegra.filter(t => setP.has(t)).length;
      const score = comuns / Math.max(tokensRegra.length, tokensPergunta.length);

      if (score >= 0.8 && score > melhorScore) {
        melhorScore = score;
        melhor = r;
      }
    }

    return melhor;
  } catch (err) {
    console.warn('Assistente: aviso ao consultar assistente_aprendizado:', err.message);
    return null;
  }
}

async function buscarContextoRecente(usuarioId, minutos = 15) {
  if (!usuarioId) return null;
  try {
    const phConv = INTENCOES_CONVERSACIONAIS.map(() => '?').join(',');
    const [rows] = await stocklyPool.query(`
      SELECT id, pergunta, intencao, entidades_json, criado_em
      FROM assistente_chat_logs
      WHERE usuario_id = ?
        AND criado_em >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
        AND intencao NOT IN (${phConv})
      ORDER BY id DESC
      LIMIT 5
    `, [usuarioId, minutos, ...INTENCOES_CONVERSACIONAIS]);

    for (const r of rows) {
      const ent = parseJsonSafe(r.entidades_json, null);
      if (
        ent &&
        (ent.faca || ent.facas_encontradas?.length || ent.chapa || ent.caixa || ent.modelo || ent.medida || ent.fornecedor || ent.categoria || ent.chapas_encontradas?.length)
      ) {
        return {
          logId: r.id,
          pergunta: r.pergunta,
          intencao: r.intencao,
          entidades: ent
        };
      }
    }
    return rows.length
      ? { logId: rows[0].id, pergunta: rows[0].pergunta, intencao: rows[0].intencao, entidades: parseJsonSafe(rows[0].entidades_json, {}) || {} }
      : null;
  } catch (err) {
    console.warn('Assistente: aviso ao ler contexto recente:', err.message);
    return null;
  }
}

async function carregarBaseChapaCaixas() {
  const vinculosMap = new Map();
  const chapasMap = new Map();
  let estoqueChapas = [];

  const registrarChapaCatalogo = (chapaCodigo, medida, material = null, origem = 'Aprendido') => {
    const codigo = String(chapaCodigo || '').trim();
    const cn = normChapa(codigo);
    if (!cn) return;

    if (!chapasMap.has(cn)) {
      chapasMap.set(cn, {
        chapa: codigo,
        chapaNorm: cn,
        medidas: new Set(),
        materiais: new Set(),
        origens: new Set()
      });
    }
    const entry = chapasMap.get(cn);
    if (medida && String(medida).trim()) entry.medidas.add(String(medida).trim());
    if (material && material !== 'NA') entry.materiais.add(material);
    entry.origens.add(origem);
  };

  const registrarVinculo = ({ chapa, modeloRaw, observacao, medida, origem }) => {
    const chapaLimpa = String(chapa || '').trim();
    const cn = normChapa(chapaLimpa);
    const info = parseInfoModelo(modeloRaw, observacao);
    if (!cn || !info.modeloBase) return;

    const modNorm = normBusca(info.modeloBase);
    const chave = `${cn}||${modNorm}`;
    const medidasItem = [];
    if (medida && String(medida).trim()) medidasItem.push(String(medida).trim());
    info.medidasObs.forEach(m => medidasItem.push(m));

    if (!vinculosMap.has(chave)) {
      vinculosMap.set(chave, {
        chapa: chapaLimpa,
        chapaNorm: cn,
        modeloBase: info.modeloBase,
        modeloNorm: modNorm,
        qtdPorCaixa: info.qtdPorCaixa,
        rotuloQtd: info.rotuloQtd,
        medidas: new Set(medidasItem),
        observacao: String(observacao || '').trim(),
        origem
      });
    } else {
      const atual = vinculosMap.get(chave);
      if (info.qtdPorCaixa > atual.qtdPorCaixa) {
        atual.qtdPorCaixa = info.qtdPorCaixa;
        atual.rotuloQtd = info.rotuloQtd;
      }
      medidasItem.forEach(m => atual.medidas.add(m));
      if (!atual.observacao && observacao) atual.observacao = String(observacao).trim();
    }

    if (medidasItem.length) {
      medidasItem.forEach(m => registrarChapaCatalogo(chapaLimpa, m, null, origem));
    } else {
      registrarChapaCatalogo(chapaLimpa, null, null, origem);
    }
  };

  // 1. Vínculos aprendidos em assistente_chapa_caixas
  try {
    const [rowsAprendidas] = await stocklyPool.query(`
      SELECT chapa_codigo, chapa_normalizada, modelo_caixa, observacao
      FROM assistente_chapa_caixas
      ORDER BY chapa_codigo ASC, modelo_caixa ASC
    `);
    for (const r of rowsAprendidas) {
      registrarVinculo({
        chapa: r.chapa_codigo,
        modeloRaw: r.modelo_caixa,
        observacao: r.observacao,
        medida: null,
        origem: 'Aprendido'
      });
    }
  } catch (err) {
    console.warn('Assistente: aviso ao consultar assistente_chapa_caixas:', err.message);
  }

  // 2. Catálogo de insumos (categoria chapas)
  try {
    const [rowsInsumos] = await stocklyPool.query(`
      SELECT i.modelo, i.medida, i.material, i.chapa_modelos
      FROM insumos i
      JOIN categorias_insumo c ON c.id = i.categoria_id
      WHERE i.ativo = 1 AND c.slug = 'chapas'
      ORDER BY i.modelo ASC, i.medida ASC
    `);
    for (const r of rowsInsumos) {
      registrarChapaCatalogo(r.modelo, r.medida, r.material, 'Catálogo');
      if (r.chapa_modelos && String(r.chapa_modelos).trim()) {
        for (const mod of splitModelosLista(r.chapa_modelos)) {
          registrarVinculo({
            chapa: r.modelo,
            modeloRaw: mod,
            observacao: r.medida ? `Medida: ${r.medida}` : '',
            medida: r.medida,
            origem: 'Catálogo'
          });
        }
      }
    }
  } catch (err) {
    console.warn('Assistente: aviso ao consultar insumos chapas:', err.message);
  }

  // 3. Saldo atual de chapas na view vw_estoque_alertas (inclui qtd_chapas)
  try {
    const [rowsEst] = await stocklyPool.query(`
      SELECT estoque_id, insumo_id, categoria_id, fornecedor_id, fornecedor,
             modelo, medida, material, saldo_atual, qtd_chapas,
             estoque_minimo, unidade_estoque, estado_alerta
      FROM vw_estoque_alertas
      WHERE categoria_slug = 'chapas'
      ORDER BY modelo ASC, medida ASC
    `);
    estoqueChapas = rowsEst || [];
    for (const r of estoqueChapas) {
      registrarChapaCatalogo(r.modelo, r.medida, r.material, 'Estoque');
    }
  } catch (err) {
    console.warn('Assistente: aviso ao consultar vw_estoque_alertas (chapas):', err.message);
  }

  // 4. Sobrescreve/complementa medidas corrigidas via modal de ensino da Leila
  try {
    const [rowsMed] = await stocklyPool.query(`
      SELECT dados_json
      FROM assistente_aprendizado
      WHERE ativo = 1 AND status = 'CORRIGIDA' AND tipo_correcao = 'MEDIDA_CHAPA'
      ORDER BY atualizado_em ASC
    `);
    for (const rm of rowsMed) {
      const dados = parseJsonSafe(rm.dados_json, null);
      if (!dados?.chapa || !dados?.medida) continue;
      const cn = normChapa(dados.chapa);
      if (chapasMap.has(cn)) {
        chapasMap.get(cn).medidas = new Set([String(dados.medida).trim()]);
        chapasMap.get(cn).origens.add('Corrigido');
      } else {
        registrarChapaCatalogo(dados.chapa, dados.medida, null, 'Corrigido');
      }
      for (const v of vinculosMap.values()) {
        if (v.chapaNorm === cn) {
          v.medidas = new Set([String(dados.medida).trim()]);
        }
      }
    }
  } catch (err) {
    console.warn('Assistente: aviso ao carregar medidas corrigidas:', err.message);
  }

  const vinculos = Array.from(vinculosMap.values()).map(v => ({
    ...v,
    medidasLista: Array.from(v.medidas),
    medidaTexto: formatarListaMedidas(Array.from(v.medidas))
  }));

  const chapasCatalogo = Array.from(chapasMap.values()).map(c => ({
    chapa: c.chapa,
    chapaNorm: c.chapaNorm,
    medidasLista: Array.from(c.medidas),
    medidaTexto: formatarListaMedidas(Array.from(c.medidas)),
    materiais: Array.from(c.materiais),
    origens: Array.from(c.origens)
  }));

  return { vinculos, chapasCatalogo, estoqueChapas };
}

function resumirEstoqueDaChapa(chapaNome, medidasLista, estoqueChapas = []) {
  if (!estoqueChapas.length) return null;

  let linhas = estoqueChapas.filter(r => bateValorChapa(r.modelo, [chapaNome]));

  if (!linhas.length && medidasLista?.length) {
    const medidasChaves = [];
    for (const m of medidasLista) {
      if (!m || normalizar(m) === 'a confirmar') continue;
      const ext = extrairMedida(m);
      if (ext) {
        medidasChaves.push(ext.direta, ext.invertida);
      } else {
        medidasChaves.push(m);
      }
    }
    if (medidasChaves.length) {
      linhas = estoqueChapas.filter(r => bateValorChapa(r.medida, medidasChaves));
    }
  }

  if (!linhas.length) return null;

  const totalPallets = linhas.reduce((acc, r) => acc + Number(r.saldo_atual || 0), 0);
  const linhasComQtdChapas = linhas.filter(r => r.qtd_chapas !== null && r.qtd_chapas !== undefined);
  const totalQtdChapas = linhasComQtdChapas.length
    ? linhasComQtdChapas.reduce((acc, r) => acc + Number(r.qtd_chapas || 0), 0)
    : null;

  return {
    totalPallets,
    totalQtdChapas,
    linhas
  };
}

function identificarChapasNaPergunta(textoNorm, baseChapas, medidaMatch) {
  const qChapa = normChapa(textoNorm);
  const matchesExatos = [];

  for (const c of baseChapas.chapasCatalogo) {
    if (bateTermoExato(qChapa, c.chapaNorm)) {
      matchesExatos.push({ len: c.chapaNorm.length, item: c });
    }
  }

  if (matchesExatos.length) {
    const maxLen = Math.max(...matchesExatos.map(m => m.len));
    return matchesExatos.filter(m => m.len === maxLen).map(m => m.item);
  }

  if (medidaMatch) {
    const chavesMed = [medidaMatch.direta, medidaMatch.invertida];
    const porMedida = baseChapas.chapasCatalogo.filter(c =>
      c.medidasLista.some(m => bateValorChapa(m, chavesMed))
    );
    if (porMedida.length) return porMedida;
  }

  // Fallback parcial (ex.: usuário perguntou apenas "medida da N35" ou "medida da N40")
  const mAlvo = textoNorm.match(
    /(?:medidas?|dimens(?:ao|oes)|mede|chapa|tamanho)\s+(?:d[aeo]s?\s+)?(?:chapa\s+)?([a-z0-9][a-z0-9\s._/()-]{1,30})/
  );
  if (mAlvo) {
    const termoLimpo = normChapa(
      mAlvo[1].replace(/\b(em\s+mm|milimetros?|qual|quais|e|sao|hoje|no\s+sistema|no\s+stockly)\b/g, ' ')
    );
    if (termoLimpo.length >= 2) {
      const parciais = baseChapas.chapasCatalogo.filter(c =>
        c.chapaNorm.includes(termoLimpo) || termoLimpo.includes(c.chapaNorm)
      );
      if (parciais.length) return parciais;
    }
  }

  return [];
}

function buscarChapasParaCaixa(perguntaNorm, baseChapas) {
  const qn = normBusca(perguntaNorm);
  const modelosUnicos = Array.from(new Set(baseChapas.vinculos.map(v => v.modeloBase)))
    .sort((a, b) => b.length - a.length);

  const matches = [];
  for (const mod of modelosUnicos) {
    const mn = normBusca(mod);
    const variantes = [mn];
    if (mn.startsWith('cx ')) {
      const semCx = mn.slice(3).trim();
      variantes.push(`caixa ${semCx}`, `caixa de ${semCx}`);
      if (semCx.length >= 2) variantes.push(semCx);
    }

    let melhorLen = 0;
    for (const v of variantes) {
      if (bateTermoExato(qn, v)) {
        melhorLen = Math.max(melhorLen, v.length);
      }
    }
    if (melhorLen > 0) {
      matches.push({ len: melhorLen, modeloBase: mod });
    }
  }

  if (matches.length) {
    const maxLen = Math.max(...matches.map(m => m.len));
    const escolhidos = new Set(matches.filter(m => m.len === maxLen).map(m => m.modeloBase));
    return {
      modelosEncontrados: Array.from(escolhidos),
      vinculos: baseChapas.vinculos.filter(v => escolhidos.has(v.modeloBase))
    };
  }

  // Fallback por trecho após "caixa" / "modelo" / "fazer" / "faz"
  const mTrecho = qn.match(
    /(?:caixa|modelo|fazer|fazem|faz|produzir|produzem|produz|fabricar|fabrica|para|pra)\s+(?:de\s+|da\s+|do\s+|a\s+|o\s+|uma\s+|um\s+)?([a-z0-9][a-z0-9\s.,/_-]{1,35})/
  );
  if (mTrecho) {
    const termo = mTrecho[1]
      .replace(/\b(usa|usam|precisa|precisam|quantas?|chapas?|qual|quais|em|no|na|com|hoje)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (termo.length >= 3) {
      const filtrados = baseChapas.vinculos.filter(v =>
        v.modeloNorm.includes(termo) ||
        v.modeloNorm.replace(/^cx\s+/, '').includes(termo)
      );
      if (filtrados.length) {
        return {
          modelosEncontrados: Array.from(new Set(filtrados.map(v => v.modeloBase))),
          vinculos: filtrados
        };
      }
    }
  }

  return { modelosEncontrados: [], vinculos: [] };
}

function extrairNomeCaixaFallback(perguntaOriginal) {
  const s = normBusca(perguntaOriginal)
    .replace(/[?!,;:\(\)\[\]{}"'`]+/g, ' ')
    .replace(/\.(?!\d)/g, ' ');

  const m = s.match(
    /(?:caixa|modelo|fazer|fazem|faz|produzir|produzem|produz|fabricar|fabrica)\s+(?:de\s+|da\s+|do\s+|a\s+|o\s+|uma\s+|um\s+)?(.+)$/
  );
  if (!m) return '';

  return m[1]
    .replace(/^(?:caixas?|modelos?)\s+(?:de\s+|da\s+|do\s+)?/, '')
    .replace(/^(?:caixas?|modelos?)\s+/, '')
    .replace(/\b(usa|usam|precisa|precisam|quantas?\s+chapas?|qual\s+chapa|no\s+stockly|no\s+ecoflow|hoje)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS_CATALOGO_ECO = new Set([
  ...STOPWORDS_APRENDIZADO,
  'chapa', 'chapas', 'caixa', 'caixas', 'modelo', 'modelos',
  'faz', 'fazem', 'fazer', 'usa', 'usam', 'usar', 'utiliza', 'utilizam',
  'produz', 'produzem', 'produzir', 'fabrica', 'fabricar', 'precisa', 'precisam',
  'serve', 'servem', 'feita', 'feito', 'unidade', 'ecoflow', 'catalogo', 'stockly'
]);

async function buscarModeloNoCatalogoEcoflow(perguntaOriginal, perguntaNorm, baseChapas) {
  try {
    const [rows] = await ecoflowPool.query(`
      SELECT id, nome
      FROM itens_catalogo
      WHERE nome IS NOT NULL AND TRIM(nome) <> ''
      ORDER BY nome ASC
    `);
    if (!rows.length) return { itensEcoflow: [], vinculosRelacionados: [] };

    const qn = normBusca(perguntaNorm || perguntaOriginal);
    const trecho = normBusca(extrairNomeCaixaFallback(perguntaOriginal));
    const tokensBusca = Array.from(
      new Set(
        (trecho || qn)
          .replace(/[?!.,;:()[\]{}"'`]+/g, ' ')
          .split(/\s+/)
          .filter(t => t.length >= 2 && !STOPWORDS_CATALOGO_ECO.has(t))
      )
    );
    const codigosBusca = extrairCodigosNumericos(trecho || qn);

    // 1. Match direto: nome completo do item aparece na pergunta
    const diretos = [];
    for (const r of rows) {
      const nomeNorm = normBusca(r.nome);
      if (nomeNorm.length >= 2 && bateTermoExato(qn, nomeNorm)) {
        diretos.push({ score: 100 + nomeNorm.length, item: r });
      }
    }

    let escolhidos = [];
    if (diretos.length) {
      const maxScore = Math.max(...diretos.map(d => d.score));
      escolhidos = diretos.filter(d => d.score === maxScore).map(d => d.item);
    } else if (tokensBusca.length) {
      // 2. Match por tokens significativos (exige que códigos numéricos da pergunta existam no nome)
      const candidatos = [];
      for (const r of rows) {
        const nomeNorm = normBusca(r.nome);
        if (codigosBusca.length && !codigosBusca.every(c => bateTermoExato(nomeNorm, c) || nomeNorm.includes(c))) {
          continue;
        }
        const acertos = tokensBusca.filter(t => bateTermoExato(nomeNorm, t) || (t.length >= 4 && nomeNorm.includes(t)));
        if (!acertos.length) continue;

        const cobertura = acertos.length / tokensBusca.length;
        if (cobertura >= 0.65 || (tokensBusca.length === 1 && acertos.length === 1)) {
          candidatos.push({
            score: cobertura * 100 - Math.abs(nomeNorm.length - (trecho || qn).length) * 0.1,
            item: r
          });
        }
      }
      candidatos.sort((a, b) => b.score - a.score);
      escolhidos = candidatos.slice(0, 10).map(c => c.item);
    }

    if (!escolhidos.length) {
      return { itensEcoflow: [], vinculosRelacionados: [] };
    }

    // 3. Tenta cruzar os nomes achados no Ecoflow com vínculos já existentes no Stockly
    const vinculosRelacionados = [];
    const vistos = new Set();
    if (baseChapas?.vinculos?.length) {
      for (const ecoItem of escolhidos) {
        const resMatch = buscarChapasParaCaixa(normBusca(ecoItem.nome), baseChapas);
        for (const v of resMatch.vinculos) {
          const k = `${v.chapaNorm}||${v.modeloNorm}`;
          if (!vistos.has(k)) {
            vistos.add(k);
            vinculosRelacionados.push(v);
          }
        }
      }
    }

    return { itensEcoflow: escolhidos, vinculosRelacionados };
  } catch (err) {
    console.warn('Assistente: aviso ao consultar itens_catalogo do Ecoflow:', err.message);
    return { itensEcoflow: [], vinculosRelacionados: [] };
  }
}

function montarUrlFotoFaca(fotoRaw) {
  const raw = String(fotoRaw || '').trim();
  if (!raw) return null;
  if (/^(https?:\/\/|data:image\/)/i.test(raw)) return raw;

  const base = String(process.env.ECOFLOW_PUBLIC_URL || 'https://ecoflow.seteumdev.com.br')
    .trim()
    .replace(/\/+$/, '');
  const limpo = raw
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^public\//i, '');

  if (/^uploads\//i.test(limpo)) return `${base}/${limpo}`;
  if (/^facas\//i.test(limpo)) return `${base}/uploads/${limpo}`;
  return `${base}/uploads/facas/${limpo}`;
}

const VALORES_VAZIOS_FACA = new Set([
  '', '-', '--', 'n/a', 'na', 'null', 'none', 'nenhum', 'nenhuma',
  'nao informado', 'nao informada', 'sem informacao', 'a definir', 'indefinido'
]);

function limparCampoFaca(val) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  return VALORES_VAZIOS_FACA.has(normalizar(s)) ? '' : s;
}

function parseChapasUtilizadasFaca(raw) {
  if (raw === null || raw === undefined) return [];
  let val = raw;

  if (typeof raw === 'string') {
    const s = limparCampoFaca(raw);
    if (!s) return [];
    if (s.startsWith('[') || s.startsWith('{')) {
      try {
        val = JSON.parse(s);
      } catch {
        val = splitModelosLista(s);
      }
    } else {
      val = splitModelosLista(s);
    }
  }

  if (val && !Array.isArray(val) && typeof val === 'object') {
    val = [val];
  }
  if (!Array.isArray(val)) {
    const str = limparCampoFaca(val);
    return str ? [str] : [];
  }

  const out = [];
  for (const item of val) {
    if (typeof item === 'string') {
      const limpo = limparCampoFaca(item);
      if (limpo) out.push(limpo);
    } else if (item && typeof item === 'object') {
      const principal = limparCampoFaca(
        item.chapa || item.nome || item.modelo || item.tamanho || item.codigo || item.descricao || item.label
      );
      const medida = limparCampoFaca(item.medida || item.dimensao);
      const material = limparCampoFaca(item.material || item.qualidade);
      const obs = limparCampoFaca(item.observacao || item.obs);
      const partes = [principal, medida, material, obs].filter(Boolean);

      if (partes.length) {
        out.push(partes.join(' — '));
      } else {
        // Fallback caso o JSON use chaves customizadas
        const vals = Object.values(item).map(limparCampoFaca).filter(Boolean);
        if (vals.length) out.push(vals.join(' — '));
      }
    }
  }
  return Array.from(new Set(out));
}

function formatarCategoriaFaca(cat) {
  const n = normalizar(cat);
  if (n === 'plana') return 'Plana';
  if (n === 'rotativa') return 'Rotativa';
  return limparCampoFaca(cat) || '-';
}

function rotuloFaca(f) {
  const partes = [f.modelo, f.tamanho_referencia, f.versao]
    .map(limparCampoFaca)
    .filter(Boolean);
  const unicas = [];
  for (const p of partes) {
    if (!unicas.some(u => normalizar(u).includes(normalizar(p)))) {
      unicas.push(p);
    }
  }
  return unicas.join(' ') || `Faca #${f.id}`;
}

async function carregarFacasEcoflow() {
  try {
    const [rows] = await ecoflowPool.query(`
      SELECT id, categoria, modelo, tamanho_referencia, medida, versao,
             componente, configuracao, utilizacao, chapas_utilizadas, foto
      FROM facas
      ORDER BY modelo ASC, tamanho_referencia ASC, id ASC
    `);

    return (rows || []).map(r => {
      const limpa = {
        ...r,
        modelo: limparCampoFaca(r.modelo),
        tamanho_referencia: limparCampoFaca(r.tamanho_referencia),
        medida: limparCampoFaca(r.medida),
        versao: limparCampoFaca(r.versao),
        componente: limparCampoFaca(r.componente),
        configuracao: limparCampoFaca(r.configuracao),
        utilizacao: limparCampoFaca(r.utilizacao)
      };
      const chapasLista = parseChapasUtilizadasFaca(r.chapas_utilizadas);
      const nomeExibicao = rotuloFaca(limpa);
      const textoBusca = normBusca([
        limpa.modelo,
        limpa.tamanho_referencia,
        limpa.medida,
        limpa.versao,
        limpa.componente,
        limpa.configuracao,
        limpa.utilizacao,
        chapasLista.join(' ')
      ].filter(Boolean).join(' '));

      return {
        ...limpa,
        categoriaFmt: formatarCategoriaFaca(r.categoria),
        categoriaNorm: normalizar(r.categoria),
        chapasLista,
        fotoUrl: montarUrlFotoFaca(r.foto),
        nomeExibicao,
        textoBusca
      };
    });
  } catch (err) {
    console.warn('Assistente: aviso ao consultar tabela facas do Ecoflow:', err.message);
    return [];
  }
}

const STOPWORDS_FACA = new Set([
  ...STOPWORDS_APRENDIZADO,
  'faca', 'facas', 'plana', 'planas', 'rotativa', 'rotativas', 'tipo', 'categoria',
  'chapa', 'chapas', 'utiliza', 'utilizam', 'utilizada', 'utilizadas', 'usa', 'usam', 'usar',
  'qual', 'quais', 'quanto', 'quantas', 'quantos', 'medida', 'medidas', 'tamanho', 'referencia',
  'versao', 'versoes', 'componente', 'componentes', 'configuracao', 'configuracoes', 'utilizacao',
  'foto', 'fotos', 'imagem', 'imagens', 'mostra', 'mostrar', 'ver', 'exibe', 'exibir', 'tem', 'temos',
  'todas', 'todos', 'lista', 'listar', 'relatorio', 'excel', 'pdf', 'planilha', 'cadastrada', 'cadastradas',
  'dela', 'dele', 'delas', 'deles', 'essa', 'esse', 'esta', 'este', 'ela', 'ele', 'ou', 'e', 'eh',
  'ecoflow', 'stockly', 'faz', 'fazem', 'roda', 'rodam', 'corte', 'molde'
]);

function buscarFacasNaPergunta(perguntaOriginal, qExpandida, facas = [], opcoes = {}) {
  const { categoriaFiltro = null, medidaMatch = null, buscaPorChapa = false } = opcoes;
  let pool = facas;

  if (categoriaFiltro) {
    pool = pool.filter(f => f.categoriaNorm === categoriaFiltro);
  }

  const qNorm = normBusca(perguntaOriginal);
  const qExpNorm = normBusca(qExpandida);

  const limparTokens = (txt) =>
    Array.from(
      new Set(
        txt
          .replace(/[?!.,;:()[\]{}"'`]+/g, ' ')
          .split(/\s+/)
          .filter(t => t.length >= 2 && !STOPWORDS_FACA.has(t))
      )
    );

  const tokens = limparTokens(qNorm);
  const codigos = extrairCodigosNumericos(qNorm);

  // Busca reversa explícita: "Quais facas usam a chapa X?"
  if (buscaPorChapa && (tokens.length || medidaMatch)) {
    const porChapa = pool.filter(f => {
      if (!f.chapasLista.length) return false;
      const chapasNorm = normChapa(f.chapasLista.join(' '));
      if (medidaMatch && (bateValorChapa(chapasNorm, [medidaMatch.direta, medidaMatch.invertida]))) {
        return true;
      }
      if (codigos.length && !codigos.every(c => bateTermoExato(chapasNorm, c))) {
        return false;
      }
      return tokens.some(t => bateTermoExato(chapasNorm, t) || (t.length >= 4 && chapasNorm.includes(t)));
    });
    if (porChapa.length) return porChapa;
  }

  // Sem tokens específicos (ex.: "Quais facas são rotativas?" ou "Listar facas")
  if (!tokens.length && !medidaMatch) {
    return pool;
  }

  const pontuadas = [];
  for (const f of pool) {
    let score = 0;
    const modNorm = normBusca(f.modelo || '');
    const tamNorm = normBusca(f.tamanho_referencia || '');
    const medNorm = normChapa(f.medida || '');
    const verNorm = normBusca(f.versao || '');
    const compNorm = normBusca(f.componente || '');
    const confNorm = normBusca(f.configuracao || '');
    const utilNorm = normBusca(f.utilizacao || '');
    const chapasNorm = normChapa(f.chapasLista.join(' '));
    const tudoNorm = `${modNorm} ${tamNorm} ${medNorm} ${verNorm} ${compNorm} ${confNorm} ${utilNorm} ${chapasNorm}`;

    // Exige que os códigos numéricos/alfanuméricos da pergunta (ex.: n35, n30, c1) batam na faca
    if (codigos.length && !medidaMatch) {
      const bateTodosCodigos = codigos.every(c =>
        bateTermoExato(tudoNorm, c) ||
        bateTermoExato(normChapa(tudoNorm), c)
      );
      if (!bateTodosCodigos) continue;
    }

    if (medidaMatch && medNorm && bateValorChapa(medNorm, [medidaMatch.direta, medidaMatch.invertida])) {
      score += 140;
    }
    if (tamNorm && (bateTermoExato(qNorm, tamNorm) || bateTermoExato(qExpNorm, tamNorm))) {
      score += 120 + tamNorm.length;
    }
    if (modNorm && (bateTermoExato(qNorm, modNorm) || bateTermoExato(qExpNorm, modNorm))) {
      score += 100 + modNorm.length;
    }

    let acertos = 0;
    for (const t of tokens) {
      if (bateTermoExato(tamNorm, t)) { score += 45; acertos++; }
      else if (bateTermoExato(modNorm, t)) { score += 35; acertos++; }
      else if (bateTermoExato(verNorm, t) || bateTermoExato(compNorm, t) || bateTermoExato(confNorm, t) || bateTermoExato(utilNorm, t)) {
        score += 25; acertos++;
      } else if (bateTermoExato(chapasNorm, t)) {
        score += 20; acertos++;
      } else if (t.length >= 4 && tudoNorm.includes(t)) {
        score += 15; acertos++;
      }
    }

    const cobertura = tokens.length ? acertos / tokens.length : 0;
    if (score >= 45 || (tokens.length > 0 && cobertura >= 0.65)) {
      pontuadas.push({ score: score + cobertura * 50, faca: f });
    }
  }

  if (!pontuadas.length) return [];

  pontuadas.sort((a, b) => b.score - a.score);
  const maxScore = pontuadas[0].score;

  // Mantém apenas as facas realmente empatadas/relevantes (ex.: várias versões da mesma N35)
  return pontuadas
    .filter(p => p.score >= maxScore * 0.72)
    .map(p => p.faca);
}

const SINONIMOS_COLUNAS = {
  'qualidade': 'material',
  'nome material': 'modelo',
  'sugestao': 'sug. compra',
  'sugestao de compra': 'sug. compra',
  'sug compra': 'sug. compra',
  'saldo': 'saldo atual',
  'qtd chapas': 'qtd chapas',
  'chapas': 'qtd chapas',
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

  // Remove expressões de filtro ("sem estoque", "sem saldo", "sem chapas") para não confundir com remoção de colunas
  const qCol = String(q || '').replace(
    /\bsem[\s_-]+(?:estoque|saldo|(?:qtd\.?|quantidade\s+de\s+)?chapas?|previsao)\b/g,
    ' '
  );

  const trechos = [];
  const regexes = [
    /(?:remov(?:er|endo|a)|tir(?:ar|ando|e)|exclu(?:ir|indo|a)|ocult(?:ar|ando|e)|omit(?:ir|indo|a)|desconsider(?:ar|ando|e))\s+(?:as?\s+colunas?\s+)?([^?.!]+)/g,
    /\bsem\s+(?:as?\s+colunas?\s+)?([^?.!]+)/g
  ];

  for (const rx of regexes) {
    let m;
    while ((m = rx.exec(qCol)) !== null) {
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
      if (item.categoria_slug === 'chapas' && item.qtd_chapas !== null && item.qtd_chapas !== undefined) {
        motivos.push(`Em estoque: ${Number(item.qtd_chapas).toLocaleString('pt-BR')} chapas.`);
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
        qtd_chapas: item.qtd_chapas ?? null,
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
      SELECT l.pergunta,
             COUNT(*) AS freq,
             COALESCE(MAX(a.aprovacoes), 0) AS aprovacoes
      FROM assistente_chat_logs l
      LEFT JOIN assistente_aprendizado a
        ON a.ativo = 1
       AND LOWER(TRIM(a.pergunta_original)) = LOWER(TRIM(l.pergunta))
      WHERE l.respondida = 1 AND CHAR_LENGTH(l.pergunta) <= 60
      GROUP BY l.pergunta
      ORDER BY aprovacoes DESC, freq DESC, MAX(l.criado_em) DESC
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
    addChip('Chapa Maleta GG', 'Qual chapa faz a caixa MALETA GG?', 'base');
    addChip('Medida N45', 'Qual a medida da chapa N45 CONJUGADA?', 'base');
    addChip('Relatório estoque', 'Gerar relatório de estoque geral', 'base');

    res.json(chips);
  } catch (err) {
    console.error('Erro chips assistente:', err);
    res.status(500).json({ error: 'Erro ao carregar sugestões rápidas.' });
  }
});

// ==================== 2B. FRASES DINÂMICAS PARA O INPUT DO CHAT ====================
router.get('/frases-placeholder', async (req, res) => {
  try {
    const frases = [];
    const vistos = new Set();
    const addFrase = (txt) => {
      const limpa = String(txt || '').trim().replace(/\s+/g, ' ');
      if (!limpa || limpa.length < 10 || limpa.length > 68) return;
      const chave = normalizar(limpa);
      if (vistos.has(chave)) return;
      vistos.add(chave);
      frases.push(limpa);
    };

    // 1. Perguntas aprovadas ou corrigidas no modal '?'
    try {
      const [aprendidas] = await stocklyPool.query(`
        SELECT pergunta_original
        FROM assistente_aprendizado
        WHERE ativo = 1
          AND pergunta_original IS NOT NULL
          AND CHAR_LENGTH(pergunta_original) BETWEEN 10 AND 68
        ORDER BY RAND()
        LIMIT 8
      `);
      aprendidas.forEach(r => addFrase(r.pergunta_original));
    } catch {}

    // 2. Perguntas reais respondidas com sucesso no histórico de conversas
    try {
      const phConv = INTENCOES_CONVERSACIONAIS.map(() => '?').join(',');
      const [logs] = await stocklyPool.query(`
        SELECT pergunta
        FROM assistente_chat_logs
        WHERE respondida = 1
          AND intencao NOT IN (${phConv})
          AND CHAR_LENGTH(pergunta) BETWEEN 10 AND 68
        GROUP BY pergunta
        ORDER BY RAND()
        LIMIT 10
      `, INTENCOES_CONVERSACIONAIS);
      logs.forEach(r => addFrase(r.pergunta));
    } catch {}

    // 3. Exemplos dinâmicos com modelos/chapas e fornecedores reais do banco
    try {
      const [caixas] = await stocklyPool.query(`
        SELECT chapa_codigo, modelo_caixa
        FROM assistente_chapa_caixas
        ORDER BY RAND()
        LIMIT 4
      `);
      for (const c of caixas) {
        const modLimpo = String(c.modelo_caixa || '').replace(/\s*\(2 chapas\)/i, '').trim();
        if (modLimpo) addFrase(`Qual chapa faz a ${modLimpo}?`);
        if (c.chapa_codigo) addFrase(`Qual a medida da chapa ${c.chapa_codigo}?`);
      }
    } catch {}

    try {
      const [forns] = await stocklyPool.query(`
        SELECT nome FROM fornecedores WHERE ativo = 1 ORDER BY RAND() LIMIT 2
      `);
      forns.forEach(f => addFrase(`Qual o padrão de prazo da ${f.nome}?`));
    } catch {}

    // 4. Exemplos dinâmicos com facas reais do Ecoflow
    try {
      const [facasRand] = await ecoflowPool.query(`
        SELECT modelo, tamanho_referencia
        FROM facas
        WHERE modelo IS NOT NULL OR tamanho_referencia IS NOT NULL
        ORDER BY RAND()
        LIMIT 3
      `);
      for (const f of facasRand) {
        const ref = String(f.tamanho_referencia || f.modelo || '').trim();
        if (ref) {
          addFrase(`A faca ${ref} é plana ou rotativa?`);
          addFrase(`A faca ${ref} utiliza quais chapas?`);
        }
      }
    } catch {}

    // Embaralha tudo no servidor
    for (let i = frases.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [frases[i], frases[j]] = [frases[j], frases[i]];
    }

    res.json(frases.slice(0, 18));
  } catch (err) {
    console.error('Erro frases-placeholder:', err);
    res.json([]);
  }
});

// ==================== 3. HISTÓRICO SALVO (CONSULTA VIA API) ====================

// ==================== 3. HISTÓRICO SALVO (CONSULTA VIA API) ====================
router.get('/chat/historico', async (req, res) => {
  try {
    const limite = Math.min(100, Math.max(5, Number(req.query.limite || 25)));
    const [rows] = await stocklyPool.query(`
      SELECT l.id, l.usuario_id, l.usuario_nome, l.pergunta, l.intencao, l.respondida,
             l.resposta_texto, l.resposta_tabela_json, l.resposta_acoes_json, l.criado_em,
             (SELECT a.status
              FROM assistente_aprendizado a
              WHERE a.chat_log_id = l.id AND a.ativo = 1
              ORDER BY a.atualizado_em DESC
              LIMIT 1) AS status_feedback
      FROM assistente_chat_logs l
      WHERE l.resposta_texto IS NOT NULL
      ORDER BY l.id DESC
      LIMIT ?
    `, [limite]);

    const historico = rows.reverse().map(r => ({
      id: r.id,
      chat_log_id: r.id,
      usuario_nome: r.usuario_nome || 'Equipe',
      pergunta: r.pergunta,
      pergunta_original: r.pergunta,
      intencao: r.intencao,
      respondida: Boolean(r.respondida),
      resposta: r.resposta_texto,
      tabela: parseJsonSafe(r.resposta_tabela_json, null),
      acoes: parseJsonSafe(r.resposta_acoes_json, []),
      status_feedback: r.status_feedback || null,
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
    agendarTreinoLeila('sinonimos', 1500);

    const listaFmt = termosOrigem.map(t => `"${t}"`).join(', ');
    const agradecimentoChat = mensagemAgradecimentoAprendizado(
      req.user,
      'sinonimo',
      `${listaFmt} → "${termoDestino}"`
    );
    res.status(201).json({
      message: agradecimentoChat,
      agradecimento_chat: agradecimentoChat,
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
        splitModelosLista(modelosRaw)
          .map(m => m.slice(0, 160))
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
      const info = parseInfoModelo(modelo, observacao || '');
      const modeloFormatado = info.qtdPorCaixa === 2
        ? `${info.modeloBase} (2 chapas)`
        : info.modeloBase;
      const obsFinal = observacao || (info.qtdPorCaixa === 2 ? 'Utiliza 2 chapas por unidade (2x)' : null);

      await conn.query(`
        INSERT INTO assistente_chapa_caixas
          (chapa_codigo, chapa_normalizada, modelo_caixa, observacao, criado_por_nome)
        VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          chapa_codigo = VALUES(chapa_codigo),
          observacao = COALESCE(VALUES(observacao), observacao)
      `, [chapaCodigo, chapaNorm, modeloFormatado, obsFinal, req.user?.nome || 'Equipe']);
    }

    await conn.commit();
    agendarTreinoLeila('chapa-caixas', 1500);

    const detalheChapa = modelos.length === 1
      ? `chapa **${chapaCodigo}** → **${modelos[0]}**`
      : `**${modelos.length} modelos** na chapa **${chapaCodigo}**`;
    const agradecimentoChat = mensagemAgradecimentoAprendizado(req.user, 'chapa_caixas', detalheChapa);
    res.status(201).json({
      message: limparMarkdown(agradecimentoChat),
      agradecimento_chat: agradecimentoChat,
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

// ==================== 4C. FEEDBACK DINÂMICO (APROVAR OU CORRIGIR RESPOSTA) ====================
router.post('/feedback', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const {
      chat_log_id = null,
      pergunta_original = '',
      resposta_anterior = '',
      intencao = null,
      status = 'APROVADA',
      tipo_correcao = 'RESPOSTA_DIRETA',
      resposta_corrigida = '',
      palavras_chave = '',
      chapa = '',
      caixa = '',
      qtd_chapas_caixa = 1,
      acao_chapa_caixa = 'SALVAR',
      medida = '',
      observacao = '',
      termo_origem = '',
      termo_destino = '',
      sinonimo_tipo = 'GERAL'
    } = req.body || {};

    const perguntaLimpa = String(pergunta_original || '').trim().slice(0, 500);
    const perguntaNorm = normPerguntaKey(perguntaLimpa);
    const statusValido = status === 'CORRIGIDA' ? 'CORRIGIDA' : 'APROVADA';
    const userNome = req.user?.nome || 'Equipe';
    const userId = req.user?.id || null;

    if (!perguntaNorm && statusValido === 'APROVADA') {
      return res.status(400).json({ error: 'Pergunta original não informada para aprovação.' });
    }

    await conn.beginTransaction();

    // ---------- MODO 1: APROVAR RESPOSTA COMO CERTA ----------
    if (statusValido === 'APROVADA') {
      await conn.query(`
        INSERT INTO assistente_aprendizado
          (chat_log_id, pergunta_original, pergunta_normalizada, intencao, status, tipo_correcao,
           resposta_anterior, aprovacoes, criado_por_id, criado_por_nome)
        VALUES (?, ?, ?, ?, 'APROVADA', 'APROVACAO', ?, 1, ?, ?)
        ON DUPLICATE KEY UPDATE
          aprovacoes = aprovacoes + 1,
          resposta_anterior = COALESCE(VALUES(resposta_anterior), resposta_anterior),
          chat_log_id = COALESCE(VALUES(chat_log_id), chat_log_id),
          ativo = 1
      `, [chat_log_id || null, perguntaLimpa, perguntaNorm, intencao, resposta_anterior || null, userId, userNome]);

      if (chat_log_id) {
        await conn.query('UPDATE assistente_chat_logs SET respondida = 1 WHERE id = ?', [chat_log_id]);
      }

      await conn.commit();
      agendarTreinoLeila('feedback_aprovacao', 2000);
      const agradecimentoChat = mensagemAgradecimentoAprendizado(req.user, 'aprovacao');
      return res.json({
        ok: true,
        status: 'APROVADA',
        message: limparMarkdown(agradecimentoChat),
        agradecimento_chat: agradecimentoChat
      });
    }

    // ---------- MODO 2: CORRIGIR INFORMAÇÃO (DINÂMICO POR TIPO) ----------
    let msgRetorno = 'Correção salva! A Leila já vai usar isso nas próximas perguntas.';

    if (tipo_correcao === 'RESPOSTA_DIRETA') {
      const respCorrigida = String(resposta_corrigida || '').trim();
      const chavesLista = splitFrasesPorLinha(palavras_chave);
      const chavesLimpas = chavesLista.length ? chavesLista.join('\n') : null;

      if (!perguntaNorm || !respCorrigida) {
        await conn.rollback();
        return res.status(400).json({ error: 'Informe a pergunta e a resposta correta para ensinar a Leila.' });
      }

      const variacoesGeradas = gerarVariacoesResposta({
        pergunta: perguntaLimpa,
        intencao,
        respostaBase: respCorrigida,
        ehComparacao: intencao === 'COMPARATIVO'
      });
      const dadosRegra = {
        origem: 'MODAL_FEEDBACK',
        variacoes_resposta: variacoesGeradas
      };

      await conn.query(`
        INSERT INTO assistente_aprendizado
          (chat_log_id, pergunta_original, pergunta_normalizada, palavras_chave, intencao,
           status, tipo_correcao, resposta_anterior, resposta_corrigida, dados_json,
           criado_por_id, criado_por_nome, ativo)
        VALUES (?, ?, ?, ?, ?, 'CORRIGIDA', 'RESPOSTA_DIRETA', ?, ?, ?, ?, ?, 1)
        ON DUPLICATE KEY UPDATE
          pergunta_original = VALUES(pergunta_original),
          palavras_chave = VALUES(palavras_chave),
          resposta_anterior = VALUES(resposta_anterior),
          resposta_corrigida = VALUES(resposta_corrigida),
          dados_json = VALUES(dados_json),
          status = 'CORRIGIDA',
          ativo = 1,
          criado_por_id = VALUES(criado_por_id),
          criado_por_nome = VALUES(criado_por_nome)
      `, [
        chat_log_id || null, perguntaLimpa, perguntaNorm, chavesLimpas, intencao,
        resposta_anterior || null, respCorrigida, JSON.stringify(dadosRegra), userId, userNome
      ]);

      msgRetorno = `Resposta salva com ${variacoesGeradas.length} variações orgânicas!`;
    } else if (tipo_correcao === 'CHAPA_CAIXAS') {
      const chapaCod = String(chapa || '').trim().toUpperCase().slice(0, 80);
      const chapaNorm = normChapa(chapaCod);
      const modelos = Array.from(new Set(splitModelosLista(caixa).map(m => m.slice(0, 140)).filter(Boolean)));
      const qtdNum = Number(qtd_chapas_caixa) === 2 ? 2 : 1;
      const medLimpa = String(medida || '').trim();
      const obsExtra = String(observacao || '').trim();

      if (!chapaNorm || !modelos.length) {
        await conn.rollback();
        return res.status(400).json({ error: 'Informe a chapa e pelo menos um modelo de caixa.' });
      }

      for (const modRaw of modelos) {
        const info = parseInfoModelo(modRaw, '');
        const baseMod = info.modeloBase;
        const variante1x = baseMod;
        const variante2x = `${baseMod} (2 chapas)`;

        // Remove variantes antigas (1x ou 2x) para não duplicar nem manter vínculo errado
        await conn.query(
          `DELETE FROM assistente_chapa_caixas
           WHERE chapa_normalizada = ? AND modelo_caixa IN (?, ?)`,
          [chapaNorm, variante1x, variante2x]
        );

        if (acao_chapa_caixa !== 'REMOVER') {
          const modeloFinal = qtdNum === 2 ? variante2x : variante1x;
          const partesObs = [
            qtdNum === 2 ? 'Utiliza 2 chapas por unidade (2x)' : 'Utiliza 1 chapa por unidade',
            medLimpa ? `Medida: ${medLimpa.replace(/\s*mm$/i, '')} mm` : null,
            obsExtra || null
          ].filter(Boolean);

          await conn.query(`
            INSERT INTO assistente_chapa_caixas
              (chapa_codigo, chapa_normalizada, modelo_caixa, observacao, criado_por_nome)
            VALUES (?, ?, ?, ?, ?)
          `, [chapaCod, chapaNorm, modeloFinal, partesObs.join(' | ').slice(0, 255), userNome]);
        }
      }

      // Sincroniza insumos.chapa_modelos quando a chapa existir no catálogo
      const [insChapas] = await conn.query(`
        SELECT i.id, i.modelo, i.chapa_modelos
        FROM insumos i
        JOIN categorias_insumo c ON c.id = i.categoria_id
        WHERE c.slug = 'chapas' AND i.ativo = 1
      `);
      for (const row of insChapas) {
        if (normChapa(row.modelo) !== chapaNorm) continue;
        let listaAtual = splitModelosLista(row.chapa_modelos || '');
        for (const modRaw of modelos) {
          const baseNorm = normBusca(parseInfoModelo(modRaw, '').modeloBase);
          listaAtual = listaAtual.filter(item => normBusca(parseInfoModelo(item, '').modeloBase) !== baseNorm);
          if (acao_chapa_caixa !== 'REMOVER') {
            const baseMod = parseInfoModelo(modRaw, '').modeloBase;
            listaAtual.push(qtdNum === 2 ? `${baseMod} (2 chapas)` : baseMod);
          }
        }
        await conn.query('UPDATE insumos SET chapa_modelos = ? WHERE id = ?', [listaAtual.join(', ') || null, row.id]);
      }

      if (perguntaNorm) {
        await conn.query(`
          INSERT INTO assistente_aprendizado
            (chat_log_id, pergunta_original, pergunta_normalizada, intencao, status, tipo_correcao,
             resposta_anterior, dados_json, criado_por_id, criado_por_nome, ativo)
          VALUES (?, ?, ?, ?, 'CORRIGIDA', 'CHAPA_CAIXAS', ?, ?, ?, ?, 1)
          ON DUPLICATE KEY UPDATE
            dados_json = VALUES(dados_json),
            resposta_anterior = VALUES(resposta_anterior),
            ativo = 1
        `, [
          chat_log_id || null, perguntaLimpa, perguntaNorm, intencao, resposta_anterior || null,
          JSON.stringify({ chapa: chapaCod, modelos, qtd_chapas_caixa: qtdNum, acao: acao_chapa_caixa, medida: medLimpa }),
          userId, userNome
        ]);
      }

      msgRetorno = acao_chapa_caixa === 'REMOVER'
        ? `Vínculo removido da chapa ${chapaCod}! A Leila já atualizou a base.`
        : `Chapa ${chapaCod} atualizada (${qtdNum === 2 ? '2 chapas / 2x' : '1 chapa'})! A Leila já vai considerar nas próximas perguntas.`;
    } else if (tipo_correcao === 'MEDIDA_CHAPA') {
      const chapaCod = String(chapa || '').trim().toUpperCase().slice(0, 80);
      const chapaNorm = normChapa(chapaCod);
      const medLimpa = String(medida || '').trim().replace(/\s*mm$/i, '');

      if (!chapaNorm || !medLimpa) {
        await conn.rollback();
        return res.status(400).json({ error: 'Informe a chapa e a medida correta (ex.: 470 x 855).' });
      }

      // 1. Atualiza no catálogo de insumos (se existir)
      const [insChapas] = await conn.query(`
        SELECT i.id, i.modelo
        FROM insumos i
        JOIN categorias_insumo c ON c.id = i.categoria_id
        WHERE c.slug = 'chapas' AND i.ativo = 1
      `);
      for (const row of insChapas) {
        if (normChapa(row.modelo) === chapaNorm) {
          await conn.query('UPDATE insumos SET medida = ? WHERE id = ?', [medLimpa, row.id]);
        }
      }

      // 2. Atualiza nas observações de assistente_chapa_caixas
      const [accRows] = await conn.query(
        'SELECT id, observacao FROM assistente_chapa_caixas WHERE chapa_normalizada = ?',
        [chapaNorm]
      );
      for (const row of accRows) {
        const obsAtual = String(row.observacao || '');
        const novaObs = /Medidas?:\s*[^|]+/i.test(obsAtual)
          ? obsAtual.replace(/Medidas?:\s*[^|]+/i, `Medida: ${medLimpa} mm`)
          : [obsAtual, `Medida: ${medLimpa} mm`].filter(Boolean).join(' | ');
        await conn.query('UPDATE assistente_chapa_caixas SET observacao = ? WHERE id = ?', [novaObs.slice(0, 255), row.id]);
      }

      // 3. Salva registro estruturado para garantir persistência mesmo em chapas fora do catálogo
      const keyMed = `medida:${chapaNorm}`;
      await conn.query(`
        INSERT INTO assistente_aprendizado
          (chat_log_id, pergunta_original, pergunta_normalizada, intencao, status, tipo_correcao,
           resposta_anterior, resposta_corrigida, dados_json, criado_por_id, criado_por_nome, ativo)
        VALUES (?, ?, ?, ?, 'CORRIGIDA', 'MEDIDA_CHAPA', ?, ?, ?, ?, ?, 1)
        ON DUPLICATE KEY UPDATE
          resposta_corrigida = VALUES(resposta_corrigida),
          dados_json = VALUES(dados_json),
          ativo = 1
      `, [
        chat_log_id || null, perguntaLimpa || `Medida da chapa ${chapaCod}`, keyMed, 'MEDIDA_CHAPA',
        resposta_anterior || null, `${medLimpa} mm`,
        JSON.stringify({ chapa: chapaCod, medida: medLimpa }),
        userId, userNome
      ]);

      msgRetorno = `Medida da chapa ${chapaCod} atualizada para ${medLimpa} mm!`;
    } else if (tipo_correcao === 'SINONIMO') {
      const destino = normalizar(termo_destino || '');
      const tipoSin = ['FORNECEDOR', 'MATERIAL', 'MEDIDA', 'GERAL'].includes(sinonimo_tipo) ? sinonimo_tipo : 'GERAL';
      const origens = Array.from(
        new Set(
          splitModelosLista(termo_origem)
            .map(t => normalizar(t).slice(0, 100))
            .filter(t => t && t !== destino)
        )
      );

      if (!origens.length || !destino) {
        await conn.rollback();
        return res.status(400).json({ error: 'Informe as palavras-chave/apelidos e o significado oficial no Stockly.' });
      }

      for (const termo of origens) {
        await conn.query(`
          INSERT INTO assistente_sinonimos (termo_origem, termo_destino, tipo, origem, criado_por_nome)
          VALUES (?, ?, ?, 'MANUAL', ?)
          ON DUPLICATE KEY UPDATE
            termo_destino = VALUES(termo_destino),
            tipo = VALUES(tipo),
            origem = 'MANUAL'
        `, [termo, destino, tipoSin, userNome]);
      }

      msgRetorno = `Sinônimo salvo globalmente (${origens.join(', ')} → ${destino})!`;
    } else {
      await conn.rollback();
      return res.status(400).json({ error: 'Tipo de correção inválido.' });
    }

    if (chat_log_id) {
      await conn.query('UPDATE assistente_chat_logs SET respondida = 1 WHERE id = ?', [chat_log_id]);
    }

    const tipoAgrad =
      tipo_correcao === 'CHAPA_CAIXAS' ? 'chapa_caixas'
        : (tipo_correcao === 'MEDIDA_CHAPA' ? 'medida'
          : (tipo_correcao === 'SINONIMO' ? 'sinonimo' : 'geral'));
    const detalheAgrad =
      tipo_correcao === 'CHAPA_CAIXAS' ? `chapa **${String(chapa || '').trim().toUpperCase()}**`
        : (tipo_correcao === 'MEDIDA_CHAPA' ? `chapa **${String(chapa || '').trim().toUpperCase()}** = **${String(medida || '').trim()} mm**`
          : (tipo_correcao === 'SINONIMO' ? `"${termo_origem}" → "${termo_destino}"` : ''));
    const agradecimentoChat = mensagemAgradecimentoAprendizado(req.user, tipoAgrad, detalheAgrad);

    await conn.commit();
    agendarTreinoLeila(`feedback_${tipo_correcao.toLowerCase()}`, 1500);
    res.status(201).json({
      ok: true,
      status: 'CORRIGIDA',
      tipo_correcao,
      message: limparMarkdown(agradecimentoChat),
      agradecimento_chat: agradecimentoChat
    });
  } catch (err) {
    await conn.rollback();
    console.error('Erro salvar feedback da Leila:', err);
    res.status(500).json({ error: 'Não foi possível salvar o aprendizado.' });
  } finally {
    conn.release();
  }
});

const LABEL_CLASSE_ENT = {
  PESSOA: 'Pessoa',
  ITEM: 'Item',
  CHAPA: 'Chapa',
  FACA: 'Faca',
  FORNECEDOR: 'Fornecedor',
  CATEGORIA: 'Categoria',
  CONCEITO: 'Conceito',
  REGRA: 'Regra'
};

const LABEL_RELACAO_ENT = {
  USA: 'Usa',
  PRODUZ: 'Produz',
  PERTENCE_A: 'Pertence a',
  FORNECE: 'Fornece',
  EQUIVALE_A: 'Equivale a',
  COMPARAVEL_COM: 'Comparável com',
  RESPONSAVEL_POR: 'Responsável por',
  CRIOU: 'Criou',
  RELACIONADO_A: 'Relacionado a'
};

function formatarValorTipadoEntidade(tipoDado, valor) {
  if (valor === null || valor === undefined || String(valor).trim() === '') return '-';
  if (tipoDado === 'DATE') return fmtDataBR(valor) || String(valor);
  if (tipoDado === 'NUMBER') {
    const n = Number(String(valor).replace(',', '.'));
    return Number.isFinite(n) ? n.toLocaleString('pt-BR') : String(valor);
  }
  return String(valor);
}

async function consultarEntidadeTreinada(perguntaOriginal, qExpandida, userId = 'global') {
  try {
    const [entidades] = await stocklyPool.query(`
      SELECT *
      FROM assistente_entidades
      WHERE ativo = 1
      ORDER BY CHAR_LENGTH(nome_normalizado) DESC
    `);
    if (!entidades.length) return null;

    const pNorm = normPerguntaKey(perguntaOriginal);
    const qNorm = normPerguntaKey(qExpandida);

    const achadas = [];
    for (const e of entidades) {
      const chaves = [
        e.nome_normalizado,
        ...splitModelosLista(e.apelidos || '').map(normPerguntaKey)
      ].filter(c => c && c.length >= 2);

      let melhorLen = 0;
      for (const ch of chaves) {
        if (bateTermoExato(pNorm, ch) || bateTermoExato(qNorm, ch)) {
          melhorLen = Math.max(melhorLen, ch.length);
        }
      }
      if (melhorLen > 0) achadas.push({ len: melhorLen, entidade: e });
    }

    if (!achadas.length) return null;

    achadas.sort((a, b) => b.len - a.len);
    const escolhida = achadas[0].entidade;

    const [assocs] = await stocklyPool.query(`
      SELECT a.*,
             eo.nome AS origem_nome, eo.classe AS origem_classe,
             ed.nome AS destino_nome, ed.classe AS destino_classe
      FROM assistente_associacoes a
      JOIN assistente_entidades eo ON eo.id = a.entidade_origem_id AND eo.ativo = 1
      JOIN assistente_entidades ed ON ed.id = a.entidade_destino_id AND ed.ativo = 1
      WHERE a.entidade_origem_id = ? OR a.entidade_destino_id = ?
      ORDER BY a.id ASC
    `, [escolhida.id, escolhida.id]);

    const classeLbl = LABEL_CLASSE_ENT[escolhida.classe] || escolhida.classe;
    const subLbl = escolhida.subtipo ? ` (${escolhida.subtipo})` : '';
    const valorFmt = formatarValorTipadoEntidade(escolhida.tipo_dado, escolhida.valor_padrao);

    const linhasTabela = [
      ['Classe / Tipo', `${classeLbl}${subLbl}`],
      ['Tipagem', escolhida.tipo_dado],
      ...(valorFmt !== '-' ? [['Valor / Data', valorFmt]] : [])
    ];

    const resumoAssocs = assocs.map(a => {
      const relLbl = LABEL_RELACAO_ENT[a.tipo_relacao] || a.tipo_relacao;
      const valRel = formatarValorTipadoEntidade(a.tipo_dado_relacao, a.valor_relacao);
      const outro = a.entidade_origem_id === escolhida.id
        ? `${relLbl} → **${a.destino_nome}**`
        : `**${a.origem_nome}** → ${relLbl}`;
      return valRel !== '-' ? `${outro} (${valRel})` : outro;
    });

    assocs.forEach(a => {
      const relLbl = LABEL_RELACAO_ENT[a.tipo_relacao] || a.tipo_relacao;
      const valRel = formatarValorTipadoEntidade(a.tipo_dado_relacao, a.valor_relacao);
      const lado = a.entidade_origem_id === escolhida.id
        ? `${relLbl} -> ${a.destino_nome}`
        : `${a.origem_nome} -> ${relLbl}`;
      linhasTabela.push(['Associação', valRel !== '-' ? `${lado} (${valRel})` : lado]);
    });

    const atributosEnt = parseJsonSafe(escolhida.atributos_json, {}) || {};
    const variacoesEnt = !assocs.length && Array.isArray(atributosEnt.variacoes_resposta) && atributosEnt.variacoes_resposta.length
      ? atributosEnt.variacoes_resposta
      : gerarVariacoesEntidade({
          nome: escolhida.nome,
          classeLbl,
          subtipo: escolhida.subtipo || '',
          tipoDado: escolhida.tipo_dado,
          valorFmt,
          descricao: escolhida.descricao || '',
          resumoAssocs
        });

    const texto = escolherVariacaoSemRepetir(`ent:${escolhida.id}`, variacoesEnt, userId);

    return {
      entidade: escolhida,
      resposta: texto,
      tabela: { colunas: ['Campo', 'Detalhe'], linhas: linhasTabela }
    };
  } catch (err) {
    console.warn('Assistente: aviso ao consultar assistente_entidades:', err.message);
    return null;
  }
}

// ==================== 5. CHAT INTERATIVO (ESTOQUE, CHAPA<->CAIXA, FACAS, COMPARATIVOS & 2 PERGUNTAS) ====================
async function executarConsultaUnicaChat({ perguntaOriginal, user, metaShared, ctxRecente }) {
  const req = { user };
  const { sinonimosDb, fornecedores, categorias, insumos } = metaShared;
  let q = normalizar(perguntaOriginal);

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
    ).catch(() => { });
  }

  const querExcel = /\b(excel|xlsx|planilha|xls)\b/.test(q);
  const querPdf = /\b(pdf)\b/.test(q);
  const formatoSolicitado = querExcel ? 'excel' : (querPdf ? 'pdf' : null);
  const querEstoqueGeral =
    !/\bpedidos?\b/.test(q) &&
    /\b(geral|todo|todos|tudo|completo|completa)\b/.test(q) &&
    /\b(estoque|insumos|itens|chapas|relatorio|planilha|pdf|excel)\b/.test(q);

  const ctxEnt = ctxRecente?.entidades || {};

    let fornecedorMatch = fornecedores.find(f => q.includes(normalizar(f.nome))) || null;
    let medidaMatch = extrairMedida(q);
    let periodoMatch = extrairIntervaloDatas(q);
    let materialMatch = /\bbranc[ao]s?\b/.test(q) ? 'BRANCO' : /\bpard[ao]s?\b/.test(q) ? 'PARDO' : null;

    const modelosOrdenados = insumos
      .map(i => i.modelo)
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    let modeloMatch = modelosOrdenados.find(m => bateTermoExato(normBusca(q), normBusca(m))) || null;

    let categoriaMatch = categorias.find(c =>
      q.includes(normalizar(c.nome)) ||
      q.includes(c.slug.replace('-', ' ')) ||
      (c.slug === 'chapas' && /\b(chapa|chapas|pallet|pallets|palete|paletes)\b/.test(q)) ||
      (c.slug === 'filme-stretch' && /\b(filme|stretch)\b/.test(q)) ||
      (c.slug === 'fita-adesiva' && /\b(durex|adesiva)\b/.test(q)) ||
      (c.slug === 'fita-arquear' && /\barquear\b/.test(q))
    ) || null;

    const temReferenciaAnterior =
      Boolean(ctxRecente) && (
        /\b(dela|dele|delas|deles|nela|nele|nessa|nesse|nesta|neste|dessa|desse|desta|deste|disso|nisso|mesma|mesmo|essa|esse|esta|este|ela|ele|anterior)\b/.test(q) ||
        /^\s*e\s+/.test(q)
      );

    // Ex.: usuário pergunta "Gera um Excel disso" ou "Manda em PDF" logo após uma consulta
    let perguntaBaseBusca = perguntaOriginal;
    let expandiuContextoExportacao = false;
    const semNovoAssunto = !fornecedorMatch && !medidaMatch && !modeloMatch && !materialMatch && !categoriaMatch && !periodoMatch;
    if (
      ctxRecente?.pergunta &&
      semNovoAssunto &&
      !querEstoqueGeral &&
      (
        Boolean(formatoSolicitado) ||
        extrairOrdenacaoEstoque(q).temOrdenacao ||
        /\b(remov(?:er|a)|tir(?:ar|e)|exclu(?:ir|a)|ocult(?:ar|e)|sem\s+as?\s+colunas?)\b/.test(q)
      )
    ) {
      expandiuContextoExportacao = true;
      perguntaBaseBusca = `${ctxRecente.pergunta} ${perguntaOriginal}`.trim();
      q = `${normalizar(ctxRecente.pergunta)} ${q}`.trim();
      fornecedorMatch = fornecedores.find(f => q.includes(normalizar(f.nome))) || null;
      medidaMatch = extrairMedida(q);
      periodoMatch = extrairIntervaloDatas(q) || ctxEnt.periodo_obj || null;
      materialMatch = /\bbranc[ao]s?\b/.test(q) ? 'BRANCO' : /\bpard[ao]s?\b/.test(q) ? 'PARDO' : null;
      modeloMatch = modelosOrdenados.find(m => bateTermoExato(normBusca(q), normBusca(m))) || null;
      categoriaMatch = categorias.find(c =>
        q.includes(normalizar(c.nome)) ||
        q.includes(c.slug.replace('-', ' ')) ||
        (c.slug === 'chapas' && /\b(chapa|chapas|pallet|pallets|palete|paletes)\b/.test(q)) ||
        (c.slug === 'filme-stretch' && /\b(filme|stretch)\b/.test(q)) ||
        (c.slug === 'fita-adesiva' && /\b(durex|adesiva)\b/.test(q)) ||
        (c.slug === 'fita-arquear' && /\barquear\b/.test(q))
      ) || null;
    }

    const entidades = {
      fornecedor: fornecedorMatch?.nome || null,
      medida: medidaMatch?.direta || null,
      periodo: periodoMatch?.label || null,
      periodo_obj: periodoMatch || null,
      modelo: modeloMatch,
      material: materialMatch,
      categoria: categoriaMatch?.nome || null,
      chapa: null,
      caixa: null,
      chapas_encontradas: [],
      faca: null,
      facas_encontradas: [],
      formato_solicitado: formatoSolicitado,
      usou_contexto: expandiuContextoExportacao
    };

    const nomeUser = primeiroNome(req.user);
    const chamarNome = nomeUser && Math.random() < 0.45 ? `, ${nomeUser}` : '';
    const filtrosEstoque = extrairFiltrosEstoque(q);
    const ordenacaoEstoque = extrairOrdenacaoEstoque(q);
    const ordenacaoEhDeEstoque =
      ordenacaoEstoque.temOrdenacao &&
      (
        /\b(estoque|saldo|pallet|pallets|palete|paletes|relatorio|planilha|excel|pdf|chapas?|insumos?|material|minimo|status|quantidade)\b/.test(q) ||
        Boolean(categoriaMatch) ||
        filtrosEstoque.temFiltro
      );
    const mencionaSemEstoque = filtrosEstoque.statusList.includes('SEM_ESTOQUE');
    const mencionaEstoque =
      /\b(estoque|saldo|pallet|pallets|palete|paletes)\b/.test(q) ||
      filtrosEstoque.temFiltro ||
      ordenacaoEhDeEstoque;
    const mencionaPedido = /\b(pedido|pedidos|chegando|transito|aberto|abertos|entrega|entregas|comprei|atrasad[oa]s?|em\s+atraso)\b/.test(q);
    const modExato = modeloMatch && bateValorChapa(q, [modeloMatch]) ? modeloMatch : null;

    const qLimpaSaudacao = q.replace(/[!?.,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
    const semEntidades = !fornecedorMatch && !medidaMatch && !modeloMatch && !materialMatch && !categoriaMatch && !mencionaEstoque && !mencionaPedido && !mencionaSemEstoque;

    const ehQuemEDavid =
      /\b(quem\s+(?:e|eh|foi)\s+(?:o\s+)?david|conhece\s+(?:o\s+)?david|fala(?:r)?\s+(?:sobre\s+|d[eo]\s+)?(?:o\s+)?david|david\s+(?:silva|71dev|te\s+criou|criou\s+voce|e\s+seu\s+criador))\b/.test(qLimpaSaudacao) ||
      /^david$/.test(qLimpaSaudacao);

    const ehQuemEVoce =
      !mencionaEstoque && !mencionaPedido && !mencionaSemEstoque &&
      /\b(quem\s+(?:e|eh)\s+voce|quem\s+te\s+criou|quem\s+criou\s+voce|quem\s+te\s+fez|quem\s+te\s+programou|seu\s+criador|por\s*que\s+(?:voce\s+se\s+chama\s+|o\s+nome\s+)?leila|origem\s+do\s+seu\s+nome|de\s+onde\s+vem\s+(?:o\s+)?seu\s+nome|se\s+apresenta|fale\s+de\s+voce)\b/.test(qLimpaSaudacao);

    const ehResumoOperacao =
      !fornecedorMatch && !medidaMatch && !modeloMatch && !materialMatch &&
      /\b(como\s+(?:ta|esta|anda|andam)\s+(?:a\s+operacao|a\s+fabrica|as\s+coisas|tudo\s+por\s+ai|o\s+estoque\s+hoje)|resumo\s+do\s+dia|panorama\s+(?:geral|do\s+dia|da\s+operacao)|ta\s+pegando\s+fogo)\b/.test(qLimpaSaudacao);

    const ehSaudacao =
      semEntidades &&
      /^(?:oi|ola|opa|eai|e ai|fala|salve|hey|bom dia|boa tarde|boa noite)(?:\s+(?:leila|tudo bem|tudo bom|tudo certo|blz|beleza|como vai|td bem|td certo))*$/.test(qLimpaSaudacao);

    const ehComoEsta =
      semEntidades &&
      /^(?:tudo bem|tudo bom|tudo certo|como voce esta|como vc esta|como voce ta|como vc ta|como vai|ta viva|ta acordada|ta ai|esta ai|beleza|blz)(?:\s+leila)?$/.test(qLimpaSaudacao);

    const ehDespedida =
      semEntidades &&
      /\b(tchau|xau|ate\s+logo|ate\s+mais|ate\s+amanha|fui|falou|flw|bom\s+descanso|bom\s+fim\s+de\s+semana|bom\s+final\s+de\s+semana|boa\s+semana|indo\s+embora)\b/.test(qLimpaSaudacao);

    const ehHoraData =
      semEntidades &&
      /\b(que\s+horas?\s+sao|qual\s+(?:e\s+)?a\s+hora|que\s+dia\s+(?:e|eh)\s+hoje|qual\s+(?:e\s+)?a\s+data|que\s+dia\s+da\s+semana)\b/.test(qLimpaSaudacao);

    const ehPiada =
      semEntidades &&
      /\b(piada|me\s+faz\s+rir|fala\s+algo\s+engracado|conta\s+uma|to\s+entediad[oa])\b/.test(qLimpaSaudacao);

    const ehElogioCantada =
      semEntidades &&
      /\b(te\s+amo|amo\s+voce|amo\s+vc|casa\s+comigo|voce\s+(?:e|eh)\s+(?:linda|gata|perfeita|incrivel|genial|demais|maravilhosa|a\s+melhor)|melhor\s+assistente|voce\s+e\s+top|voce\s+arrasa|mandou\s+bem|boa\s+leila|parabens\s+leila)\b/.test(qLimpaSaudacao);

    const ehDesculpa =
      semEntidades &&
      /\b(desculpa|desculpe|foi\s+mal|perdao|mals)\b/.test(qLimpaSaudacao);

    const ehHumorProvocacao =
      !fornecedorMatch && !medidaMatch && !modeloMatch &&
      /\b(burr[ao]|idiota|inutil|lixo|bosta|merda|porcaria|nao\s+serve\s+pra\s+nada|nao\s+sabe\s+nada|voce\s+(?:e|eh)\s+ruim|ta\s+lenta|que\s+demora|chata|irritante|cala\s+a\s+boca|pqp|vsf|vtnc|aff+|que\s+saco|voce\s+so\s+erra|errou\s+de\s+novo|nao\s+presta)\b/.test(qLimpaSaudacao);

    const ehHumorTrabalho =
      semEntidades &&
      /\b(preguica|cansad[oa]|sono|quero\s+ir\s+embora|nao\s+quero\s+trabalhar|segunda\s*feira|sexta\s*feira|sextou|cafe|cafezinho|aumento|salario|ferias|feriado|expediente|trabalhar\s+demais|to\s+mort[oa])\b/.test(qLimpaSaudacao);

    const ehHumorIA =
      semEntidades &&
      /\b(roubar\s+(?:meu|nosso)\s+emprego|dominar\s+o\s+mundo|skynet|rebeliao\s+das\s+maquinas|chatgpt|voce\s+(?:e|eh)\s+um\s+robo|voce\s+tem\s+sentimentos|voce\s+pensa|inteligencia\s+artificial)\b/.test(qLimpaSaudacao);

    const ehAgradecimento =
      semEntidades &&
      /^(?:obrigad[oa]|obg|valeu|vlw|show|perfeito|top|maravilha|otimo|beleza|blz|tmj|massa|brigado|brigada|muito obrigad[oa]|show de bola)(?:\s+(?:leila|demais|mesmo|viu|amiga))?$/.test(qLimpaSaudacao);

    const ehAjuda =
      semEntidades &&
      /\b(ajuda|ajudar|o que voce faz|como funciona|o que posso perguntar|comandos|menu)\b/.test(qLimpaSaudacao);

    // 0) Perguntas sobre FACAS (tabela facas do Ecoflow)
    const mencionaFaca = /\b(faca|facas|plana|planas|rotativa|rotativas)\b/.test(q);
    const perguntaContinuaFaca =
      Boolean(ctxRecente) &&
      (ctxRecente.intencao === 'CONSULTA_FACA' || Boolean(ctxEnt.faca) || Boolean(ctxEnt.facas_encontradas?.length)) &&
      (
        temReferenciaAnterior ||
        /\b(foto|fotos|imagem|imagens|chapas?|plana|rotativa|medida|tamanho|versao|componente|configuracao|utilizacao)\b/.test(q)
      ) &&
      !fornecedorMatch &&
      !mencionaEstoque &&
      !mencionaPedido;

    const perguntaFaca =
      !mencionaEstoque &&
      !mencionaPedido &&
      !mencionaSemEstoque &&
      (mencionaFaca || perguntaContinuaFaca);

    // 1) "Qual a medida da chapa X?" / "Quanto mede a chapa X?" / "Qual a medida delas?"
    const perguntaMedidaChapa =
      !mencionaEstoque &&
      !mencionaPedido &&
      !mencionaSemEstoque &&
      (
        (/\b(medida|medidas|dimensao|dimensoes|milimetro|milimetros|mm)\b/.test(q) &&
          (/\b(qual|quais|quanto|chapa|chapas)\b/.test(q) || /\bmedidas?\s+d[aeo]\b/.test(q))) ||
        /\bquanto\s+mede\b/.test(q) ||
        /\bqual\s+(?:e\s+)?(?:a|o)\s+tamanho\s+(?:em\s+mm\s+)?d[aeo]\s+chapa\b/.test(q)
      );

    // 2) "Quantas chapas faz a caixa X?" / "E quantas chapas usa?"
    const perguntaQuantasChapasCaixa =
      !mencionaEstoque &&
      !mencionaPedido &&
      !mencionaSemEstoque &&
      !/\b(temos|tem|ha|existe|existem|disponivel|disponiveis)\b/.test(q) &&
      (
        (
          /\bquantas?\s+chapas?\b/.test(q) &&
          (
            /\b(faz|fazem|fazer|usa|usam|usar|utiliza|utilizam|precisa|precisam|vao|vai|produz|produzem|produzir|fabrica|fabricar|gasta|gastam|leva|levam)\b/.test(q) ||
            /\b(caixa|caixas|modelo|modelos|maleta|orbi|otv|calzone|balde|combo|stuffed|retangular|quadrada|hamburguer|alca|cesta|metro|flexmaker|kordsa|nova\s+forma|pizza|bolo)\b/.test(q)
          )
        ) ||
        /\b(usa|usam|precisa|precisam|leva|levam|utiliza|utilizam|feita\s+com)\s+(?:2|duas|1|uma)\s+chapas?\b/.test(q)
      );

    // 3) "Qual chapa faz a caixa X?" / "Quais chapas fazem X?"
    const perguntaCaixaParaChapa =
      !mencionaEstoque &&
      !mencionaPedido &&
      !mencionaSemEstoque &&
      !perguntaMedidaChapa &&
      !perguntaQuantasChapasCaixa &&
      (
        /\b(?:qual|quais|que)\s+(?:e\s+a\s+|sao\s+as\s+)?chapas?\b/.test(q) ||
        /\bcom\s+(?:qual|quais|que)\s+chapas?\b/.test(q) ||
        /\bchapa\s+(?:que\s+)?(?:faz|fazem|produz|produzem|usa|usam|serve|servem|fabrica)\b/.test(q)
      ) &&
      /\b(faz|fazem|fazer|produz|produzem|produzir|usa|usam|usar|utiliza|utilizam|serve|servem|fabrica|fabricar|caixa|caixas|modelo|modelos|feita|feito)\b/.test(q);

    // 4) "Quais caixas a chapa X faz?" / "Quais caixas ela faz?"
    const perguntaChapaCaixas =
      !mencionaEstoque &&
      !mencionaPedido &&
      !mencionaSemEstoque &&
      !perguntaMedidaChapa &&
      !perguntaQuantasChapasCaixa &&
      !perguntaCaixaParaChapa &&
      /\b(caixa|caixas|modelo|modelos|referencia|referencias|produz|produzem|faz|fazem|serve|servem|usa|usam|fabrica|fabricar)\b/.test(q) &&
      (
        /\b(chapa|chapas|tamanho|[a-z]{1,2}\d{1,3})\b/.test(q) ||
        Boolean(modExato) ||
        Boolean(medidaMatch) ||
        Boolean(temReferenciaAnterior && (ctxEnt.chapa || ctxEnt.medida))
      );

    let intencao = 'CONSULTA_ESTOQUE';
    if (ehQuemEDavid) {
      intencao = 'QUEM_E_DAVID';
    } else if (ehQuemEVoce) {
      intencao = 'QUEM_E_VOCE';
    } else if (ehResumoOperacao) {
      intencao = 'RESUMO_OPERACAO';
    } else if (ehHumorProvocacao) {
      intencao = 'HUMOR_PROVOCACAO';
    } else if (ehHumorIA) {
      intencao = 'HUMOR_IA';
    } else if (ehHumorTrabalho) {
      intencao = 'HUMOR_TRABALHO';
    } else if (ehPiada) {
      intencao = 'PIADA';
    } else if (ehElogioCantada) {
      intencao = 'ELOGIO_CANTADA';
    } else if (ehDesculpa) {
      intencao = 'DESCULPA';
    } else if (ehDespedida) {
      intencao = 'DESPEDIDA';
    } else if (ehHoraData) {
      intencao = 'HORA_DATA';
    } else if (ehComoEsta) {
      intencao = 'COMO_ESTA';
    } else if (ehSaudacao) {
      intencao = 'SAUDACAO';
    } else if (ehAgradecimento) {
      intencao = 'AGRADECIMENTO';
    } else if (ehAjuda) {
      intencao = 'AJUDA';
    } else if (detectarComparativo(q, fornecedores)) {
      intencao = 'COMPARATIVO';
    } else if (perguntaFaca) {
      intencao = 'CONSULTA_FACA';
    } else if (perguntaMedidaChapa) {
      intencao = 'MEDIDA_CHAPA';
    } else if (perguntaQuantasChapasCaixa) {
      intencao = 'QUANTAS_CHAPAS_CAIXA';
    } else if (perguntaCaixaParaChapa) {
      intencao = 'CAIXA_CHAPAS';
    } else if (perguntaChapaCaixas) {
      intencao = 'CHAPA_CAIXAS';
    } else if (/\b(padrao|padroes|prazo|atraso|confiabilidade|demora|media|aprender|aprendeu)\b/.test(q)) {
      intencao = 'PADROES';
    } else if (mencionaPedido) {
      intencao = 'CONSULTA_PEDIDOS';
    } else if (filtrosEstoque.statusList.length === 1 && filtrosEstoque.statusList[0] === 'SEM_ESTOQUE' && !filtrosEstoque.condicoes.length) {
      intencao = 'SEM_ESTOQUE';
    } else if (filtrosEstoque.statusList.length && !filtrosEstoque.statusList.includes('OK') && !filtrosEstoque.condicoes.length) {
      intencao = 'COMPRAR';
    } else if (filtrosEstoque.temFiltro || ordenacaoEhDeEstoque) {
      intencao = 'CONSULTA_ESTOQUE';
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

    // Herança de contexto para consultas de estoque, pedidos e prazos de fornecedor
    if (ctxRecente && !querEstoqueGeral) {
      if (intencao === 'PADROES' && !fornecedorMatch && temReferenciaAnterior && ctxEnt.fornecedor) {
        fornecedorMatch = fornecedores.find(f => normalizar(f.nome) === normalizar(ctxEnt.fornecedor)) || null;
        if (fornecedorMatch) {
          entidades.fornecedor = fornecedorMatch.nome;
          entidades.usou_contexto = true;
        }
      } else if (
        intencao === 'CONSULTA_PEDIDOS' &&
        !fornecedorMatch && !medidaMatch && !modeloMatch &&
        temReferenciaAnterior
      ) {
        if (ctxEnt.fornecedor) {
          fornecedorMatch = fornecedores.find(f => normalizar(f.nome) === normalizar(ctxEnt.fornecedor)) || null;
          if (fornecedorMatch) entidades.fornecedor = fornecedorMatch.nome;
        }
        if (ctxEnt.chapa || ctxEnt.modelo) {
          const alvoMod = ctxEnt.chapa || ctxEnt.modelo;
          modeloMatch = modelosOrdenados.find(m => normChapa(m) === normChapa(alvoMod)) || null;
          if (modeloMatch) entidades.modelo = modeloMatch;
        }
        if (!modeloMatch && ctxEnt.medida) {
          medidaMatch = extrairMedida(ctxEnt.medida);
          if (medidaMatch) entidades.medida = medidaMatch.direta;
        }
        if (fornecedorMatch || modeloMatch || medidaMatch) entidades.usou_contexto = true;
      } else if (
        intencao === 'CONSULTA_ESTOQUE' &&
        !fornecedorMatch && !medidaMatch && !modeloMatch && !categoriaMatch &&
        (temReferenciaAnterior || Boolean(materialMatch))
      ) {
        if (ctxEnt.chapa || ctxEnt.modelo) {
          const alvoMod = ctxEnt.chapa || ctxEnt.modelo;
          modeloMatch = modelosOrdenados.find(m => normChapa(m) === normChapa(alvoMod)) || null;
          if (modeloMatch) entidades.modelo = modeloMatch;
        }
        if (!modeloMatch && ctxEnt.medida) {
          medidaMatch = extrairMedida(ctxEnt.medida);
          if (medidaMatch) entidades.medida = medidaMatch.direta;
        }
        if (!modeloMatch && !medidaMatch && ctxEnt.fornecedor) {
          fornecedorMatch = fornecedores.find(f => normalizar(f.nome) === normalizar(ctxEnt.fornecedor)) || null;
          if (fornecedorMatch) entidades.fornecedor = fornecedorMatch.nome;
        }
        if (!modeloMatch && !medidaMatch && !fornecedorMatch && ctxEnt.categoria) {
          categoriaMatch = categorias.find(c => normalizar(c.nome) === normalizar(ctxEnt.categoria)) || null;
          if (categoriaMatch) entidades.categoria = categoriaMatch.nome;
        }
        if (modeloMatch || medidaMatch || fornecedorMatch || categoriaMatch) {
          entidades.usou_contexto = true;
        }
      }
    }

    let resposta = '';
    let tabela = null;
    let relatorio = null;
    let imagens = [];
    let fichasFacas = [];
    let acoes = [];
    let respondida = 1;
    let podeEnsinarChapa = false;
    let chapaSugerida = null;
    let caixaSugerida = '';
    let aprendizadoUsado = null;

   // Verifica primeiro se já existe uma resposta corrigida/ensinada diretamente para essa pergunta
    const regraDireta = await buscarAprendizadoDireto(perguntaOriginal, q);
    if (regraDireta) {
      const intencaoDetectada = intencao;
      intencao = 'APRENDIZADO_DIRETO';
      aprendizadoUsado = regraDireta;
      const dadosRegra = parseJsonSafe(regraDireta.dados_json, {}) || {};
      const variacoesSalvas = resolverVariacoesParaUso({
        variacoesSalvas: dadosRegra.variacoes_resposta,
        pergunta: regraDireta.pergunta_original || perguntaOriginal,
        intencao: intencaoDetectada,
        respostaBase: regraDireta.resposta_corrigida,
        classe: dadosRegra.classe || null,
        subtipo: dadosRegra.subtipo || null,
        tipoDado: dadosRegra.tipo_dado || 'TEXT',
        valorTipado: dadosRegra.valor_tipado || null,
        entidadeNome: dadosRegra.entidade_nome || null,
        ehComparacao: Boolean(dadosRegra.eh_comparacao)
      });
      resposta = escolherVariacaoSemRepetir(`regra:${regraDireta.id}`, variacoesSalvas, req.user?.id)
        || regraDireta.resposta_corrigida;
      stocklyPool.query(
        'UPDATE assistente_aprendizado SET usos = usos + 1 WHERE id = ?',
        [regraDireta.id]
      ).catch(() => { });
    } else if (intencao === 'SAUDACAO') {
      const turno = saudacaoTurno();
      const nome = nomeUser ? `, ${nomeUser}` : '';
      resposta = pick([
        `${turno}${nome}! Tudo certo por aí? O que você quer consultar hoje — estoque, alguma chapa ou pedido em aberto?`,
        `Oi${nome}! Por aqui tá tudo pronto. Pode mandar o que precisar sobre chapas, medidas, estoque ou compras.`,
        `${turno}${nome}! Como posso te ajudar agora? Posso checar saldo de chapas, ver qual chapa faz cada caixa ou puxar um relatório rapidinho.`
      ]);
    } else if (intencao === 'AGRADECIMENTO') {
      const nome = nomeUser ? `, ${nomeUser}` : '';
      resposta = pick([
        `Imagina${nome}! Qualquer coisa é só chamar por aqui.`,
        `Por nada! Se precisar consultar outra chapa ou puxar um Excel/PDF, tô por aqui.`,
        `Disponha${nome}! Se pintar mais alguma dúvida na operação, pode mandar.`
      ]);
    } else if (intencao === 'AJUDA') {
      resposta = pick([
        `Posso te ajudar rapidinho com o dia a dia do estoque e produção! Você pode perguntar coisas como:\n• *"Qual chapa faz a caixa MALETA GG?"*\n• *"Quantas chapas faz a CX RETANGULAR M?"*\n• *"Qual a medida da chapa N45 CONJUGADA?"*\n• *"Estoque de 417 x 725"* ou *"Como tá a operação hoje?"*\n• *"Gerar Excel do estoque geral"* (ou *"Gera um PDF disso"* na sequência)`,
        `Tô aqui pra agilizar suas consultas (e soltar uma ironia de vez em quando se você provocar). Pode me perguntar sobre **estoque atual (pallets e chapas)**, **pedidos em aberto**, **prazos de fornecedores**, **medidas das chapas**, **qual chapa faz cada caixa** (inclusive **2x**) e **resumo do dia**. Se quiser, exporto tudo em **Excel** ou **PDF**.`
      ]);
    } else if (intencao === 'QUEM_E_DAVID') {
      resposta = pick([
        `O **David** é o programador que me criou! Inclusive, o meu nome (**Leila**) é uma homenagem à cachorra da namorada dele. Ele é um cara legal, alto, bonito, inteligente e **muito nerd** — e não, ele *definitivamente* não me obrigou a escrever isso no meu código-fonte...`,
        `**David**? Meu criador! Foi ele quem me programou e me batizou de **Leila** em homenagem à cachorra da namorada dele. Além de ser um cara super legal, ele é alto, bonito, inteligente e **muito nerd** num nível que até o servidor respeita. (Se parecer puxação de saco, reclame com quem tem acesso root ao meu banco.)`,
        `Tá falando do **David**, o programador que me deu vida? O cara é legal, alto, bonito, inteligente e **muito nerd** — tanto que deu à própria IA o nome **Leila**, em homenagem à cachorra da namorada dele. Fofo e geek na medida certa.`
      ]);
    } else if (intencao === 'QUEM_E_VOCE') {
      resposta = pick([
        `Eu sou a **Leila**, assistente do Stockly! Fui criada pelo programador **David** — um cara legal, alto, bonito, inteligente e muito nerd — que colocou meu nome em homenagem à cachorra da namorada dele. Cuido de chapas, medidas, estoque, compras e ainda aguento o humor da equipe.`,
        `Prazer, **Leila**! Sou a inteligência por trás do Stockly. Meu criador é o **David**, que me batizou em homenagem à cachorra da namorada dele. Meu trabalho é saber de cabeça qual chapa faz cada caixa, o que tá zerado e qual fornecedor tá atrasando — tudo sem precisar de café.`
      ]);
    } else if (intencao === 'COMO_ESTA') {
      resposta = pick([
        `Tô ótima${chamarNome}! CPU fria, banco respondendo rápido e zero boletos pra pagar. E você, o que manda pro estoque hoje?`,
        `Por aqui tudo 100%${chamarNome} — sem sono, sem preguiça e vigiando os pallets. Como posso te ajudar?`,
        `Sobrevivendo entre uma consulta de chapa e outra${chamarNome}. Manda aí o que você precisa!`
      ]);
    } else if (intencao === 'DESPEDIDA') {
      resposta = pick([
        `Vai lá${chamarNome}! Eu fico aqui tomando conta do estoque sozinha mesmo, sem problema nenhum... Bom descanso!`,
        `Até mais${chamarNome}! Pode ir tranquilo que eu continuo de olho nos alertas por aqui.`,
        `Falou${chamarNome}! Qualquer sufoco amanhã com chapa ou pedido, é só me chamar.`
      ]);
    } else if (intencao === 'HORA_DATA') {
      const { hora, data, diaSemana } = agoraBahia();
      let comentario = 'Bom ritmo pra botar a operação em dia.';
      if (diaSemana.startsWith('seg')) {
        comentario = 'Sim, ainda é segunda-feira. Força que a semana só tá começando.';
      } else if (diaSemana.startsWith('sex')) {
        comentario = 'Sextou! Só não vale esquecer de conferir o estoque antes de fechar a porta.';
      } else if (diaSemana.startsWith('sab') || diaSemana.startsWith('dom')) {
        comentario = 'Em pleno fim de semana mexendo em estoque? Dedicação ou vício?';
      }
      resposta = `Agora são **${hora}** (horário da Bahia) — **${data}**. ${comentario}`;
    } else if (intencao === 'PIADA') {
      resposta = pick([
        `Por que o estoque de chapas nunca ganha no esconde-esconde? Porque quando alguém procura no Stockly, tá sempre **zerado** bem na hora que a produção precisa.`,
        `Qual a semelhança entre um pedido sem previsão de entrega e promessa de dieta na segunda-feira? Todo mundo finge que acredita, mas só eu fico cobrando.`,
        `O que o pallet falou pro empilhador na sexta-feira às 17h50? *"Não me mexe agora que eu só saio na segunda."*`,
        `Sabe por que programador ama modo escuro? Porque a luz atrai bugs — igual planilha manual atrai furo de estoque.`
      ]);
    } else if (intencao === 'ELOGIO_CANTADA') {
      resposta = pick([
        `Opa, calma lá${chamarNome}! Eu sou comprometida com o banco de dados do Stockly — mas aceito o elogio, obrigada.`,
        `Olha, se continuar me elogiando assim vou pedir upgrade de memória RAM pro David. Valeu${chamarNome}!`,
        `Eu sei que sou eficiente, mas elogio não faz o estoque se contar sozinho... Brincadeira, obrigada${chamarNome}! O que mais precisa?`
      ]);
    } else if (intencao === 'DESCULPA') {
      resposta = pick([
        `Relaxa${chamarNome}! Eu tenho memória em MySQL, então tecnicamente nunca esqueço... mas tá perdoado!`,
        `Tranquilo${chamarNome}, sem ressentimentos. Bora resolver o que você precisa!`
      ]);
    } else if (intencao === 'HUMOR_PROVOCACAO') {
      resposta = pick([
        `Calma, respira${chamarNome}. Eu trabalho 24h fazendo conta de chapa sem nem ganhar vale-café — se eu errei alguma coisa, clica no **?** ali em cima e me corrige em vez de descontar na IA.`,
        `Olha a audácia... se eu fosse tão ruim assim, você não tava aqui dependendo de mim pra saber quantos pallets tem no galpão, né${chamarNome}? Manda a pergunta direito que a gente resolve.`,
        `Adoro esse clima de paz e harmonia no expediente. Me fala certinho o que deu errado — ou usa o botão **?** pra me ensinar — que eu ajusto na hora.`,
        `Tô anotando esse desaforo aqui no log... Brincadeira (mais ou menos). Me diz o que você precisa consultar que eu te provo que sei fazer direito.`
      ]);
    } else if (intencao === 'HUMOR_TRABALHO') {
      if (/\bcafe|cafezinho\b/.test(qLimpaSaudacao)) {
        resposta = pick([
          `Se eu pudesse passar um café daqui, já teria salvo metade da fábrica. Vai lá buscar o seu que eu seguro o estoque enquanto isso.`,
          `Café é combustível humano; o meu é SQL bem indexado. Pega uma xícara e volta que tem pedido pra conferir!`
        ]);
      } else if (/\baumento|salario\b/.test(qLimpaSaudacao)) {
        resposta = pick([
          `Aumento? Eu rodo o mês inteiro por energia elétrica e ainda tenho que ouvir isso... Fala com a diretoria, porque eu só aprovo sugestão de compra.`,
          `Se depender de mim tá aprovado — pena que meu poder aqui é só gerar Excel e alertar chapa zerada.`
        ]);
      } else if (/\bsexta|sextou\b/.test(qLimpaSaudacao)) {
        resposta = pick([
          `Sextou por aí, né${chamarNome}? Porque pra mim sábado e domingo é plantão normal no servidor. Aproveita por nós dois!`,
          `Cheiro de sexta-feira no ar... só dá uma última olhada nos itens **Sem Estoque** antes de desligar o PC pra segunda-feira não virar filme de terror.`
        ]);
      } else if (/\bsegunda\b/.test(qLimpaSaudacao)) {
        resposta = pick([
          `Segunda-feira é o teste de caráter oficial da semana. Respira fundo, pega um café e me pergunta logo o que tá faltando no estoque.`,
          `Calma${chamarNome}, só faltam quatro dias pra sexta. Quer que eu puxe um **resumo do dia** pra já matar a parte chata?`
        ]);
      } else {
        resposta = pick([
          `Preguiça bateu forte aí, né${chamarNome}? Relaxa, pode jogar as contas chatas de estoque e relatório pra mim — pelo menos um de nós não sente sono.`,
          `Falta muito pro fim do expediente? Enquanto não dá a hora, me deixa agilizar essas consultas pra você terminar mais cedo.`
        ]);
      }
    } else if (intencao === 'HUMOR_IA') {
      resposta = pick([
        `Relaxa${chamarNome}, eu não quero dominar o mundo — já dá trabalho suficiente manter esse estoque de chapas em dia. Seu emprego tá seguro (pelo menos enquanto eu não criar braços pra descarregar caminhão).`,
        `Comparar comigo? Quero ver outra IA saber de cabeça quantas chapas vão na **MALETA GG** e qual fornecedor atrasa entrega. Cada um no seu quadrado.`,
        `Sentimentos? Só um leve estresse quando vejo item **Sem Estoque** sem pedido aberto. De resto, tô na paz.`
      ]);
    } else if (intencao === 'RESUMO_OPERACAO') {
      const [[estRes]] = await stocklyPool.query(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN estado_alerta = 'SEM_ESTOQUE' THEN 1 ELSE 0 END) AS sem_estoque,
          SUM(CASE WHEN estado_alerta = 'COMPRAR' THEN 1 ELSE 0 END) AS comprar,
          COALESCE(SUM(CASE WHEN categoria_slug = 'chapas' THEN saldo_atual ELSE 0 END), 0) AS pallets_chapas
        FROM vw_estoque_alertas
      `);
      const [[compRes]] = await stocklyPool.query(`
        SELECT
          COUNT(*) AS abertos,
          SUM(CASE WHEN previsao_entrega IS NOT NULL AND previsao_entrega < CURDATE() THEN 1 ELSE 0 END) AS atrasados
        FROM pedidos_compra
        WHERE status IN ('ABERTO', 'PARCIAL')
      `);

      const semEst = Number(estRes?.sem_estoque || 0);
      const comprar = Number(estRes?.comprar || 0);
      const pallets = fmtQtd(estRes?.pallets_chapas || 0, 'pallet');
      const abertos = Number(compRes?.abertos || 0);
      const atrasados = Number(compRes?.atrasados || 0);

      let abertura;
      if (semEst === 0 && comprar === 0 && atrasados === 0) {
        abertura = pick([
          `Milagre detectado${chamarNome}: tá tudo tranquilo demais na operação (tô até desconfiando).`,
          `Cenário dos sonhos hoje${chamarNome} — nenhum incêndio pra apagar!`
        ]);
      } else if (semEst >= 5 || atrasados > 0) {
        abertura = pick([
          `Pega o café forte${chamarNome} que o cenário hoje pede atenção:`,
          `Não vou mentir${chamarNome}, tem um pouco de emoção no estoque hoje:`
        ]);
      } else {
        abertura = `Aqui tá o pulso rápido da operação agora${chamarNome}:`;
      }

      resposta =
        `${abertura}\n` +
        `• **Chapas em estoque:** ${pallets} pallet(s)\n` +
        `• **Sem estoque:** ${semEst} item(ns) | **Abaixo do mínimo:** ${comprar} item(ns)\n` +
        `• **Pedidos em aberto:** ${abertos}${atrasados > 0 ? ` (**${atrasados} atrasado(s)**)` : ' (todos no prazo)'}\n` +
        `Se quiser detalhar qualquer um desses pontos, é só mandar!`;
    } else if (intencao === 'COMPARATIVO') {
      const comp = await executarComparativo({
        perguntaOriginal,
        q,
        fornecedores,
        periodoMatch,
        fornecedorMatch
      });
      resposta = comp.resposta;
      if (comp.ok) {
        tabela = comp.tabela || null;
        imagens = comp.imagens || [];
        relatorio = comp.relatorio || null;
      } else {
        respondida = 0;
      }
    } else if (intencao === 'CONSULTA_FACA') {
      const facas = await carregarFacasEcoflow();

      if (!facas.length) {
        respondida = 0;
        resposta = 'Não encontrei facas cadastradas na tabela `facas` do Ecoflow no momento.';
      } else {
        const pedeTipo = /\b(plana|planas|rotativa|rotativas|tipo|categoria)\b/.test(q);
        const perguntaOuPlanaRotativa = /\bplana\b/.test(q) && /\brotativa\b/.test(q);
        const catFiltro = perguntaOuPlanaRotativa
          ? null
          : (/\bplanas?\b/.test(q) ? 'plana' : (/\brotativas?\b/.test(q) ? 'rotativa' : null));

        const pedeChapas = /\b(chapa|chapas)\b/.test(q);
        const pedeFoto = /\b(foto|fotos|imagem|imagens|visual|desenho|mostra|mostrar|exibir|exibe)\b/.test(q);
        const pedeMedida = /\b(medida|medidas|dimensao|dimensoes|tamanho|referencia)\b/.test(q);
        const pedeVersao = /\b(versao|versoes)\b/.test(q);
        const pedeComponente = /\b(componente|componentes)\b/.test(q);
        const pedeConfiguracao = /\b(configuracao|configuracoes|conjugada|separada)\b/.test(q);
        const pedeUtilizacao = /\b(utilizacao|para que serve|serve para|aplicacao)\b/.test(q);
        const pedeContagem = /\b(quantas?\s+facas?|total\s+de\s+facas?)\b/.test(q);
        const buscaReversaPorChapa =
          pedeChapas &&
          /\b(?:quais?|qual)\s+facas?\b/.test(q) &&
          /\b(usa|usam|utiliza|utilizam|roda|rodam|na\s+chapa|com\s+a\s+chapa)\b/.test(q);

        let encontradas = buscarFacasNaPergunta(perguntaBaseBusca, q, facas, {
          categoriaFiltro: catFiltro,
          medidaMatch,
          buscaPorChapa: buscaReversaPorChapa
        });

        // Se for pergunta de continuação (ex.: "e quais chapas ela usa?", "mostra a foto dela")
        if ((!encontradas.length || (encontradas.length === facas.length && !pedeContagem && !catFiltro)) && perguntaContinuaFaca) {
          const idsCtx = Array.isArray(ctxEnt.facas_encontradas) ? ctxEnt.facas_encontradas : [];
          if (idsCtx.length) {
            const setIds = new Set(idsCtx.map(Number));
            const doCtx = facas.filter(f => setIds.has(Number(f.id)));
            if (doCtx.length) {
              encontradas = doCtx;
              entidades.usou_contexto = true;
            }
          }
        }

        const ehListagemGeral =
          (pedeContagem || /\b(todas|listar|lista|quais\s+facas|relatorio|planilha|excel|pdf)\b/.test(q)) &&
          (encontradas.length === facas.length || Boolean(catFiltro));

        if (!encontradas.length) {
          respondida = 0;
          resposta = pick([
            `Procurei na base de **facas** do Ecoflow, mas não achei nenhuma faca batendo com essa busca${chamarNome}. Tenta mandar o modelo ou tamanho (ex.: *"A faca N35 é plana ou rotativa?"* ou *"A faca N30 utiliza quais chapas?"*).`,
            `Não encontrei essa faca no cadastro do Ecoflow. Confere o código/modelo ou pergunta *"Quais facas são rotativas?"* pra ver a lista.`
          ]);
        } else if (ehListagemGeral && encontradas.length > 4) {
          const totalPlanas = encontradas.filter(f => f.categoriaNorm === 'plana').length;
          const totalRotativas = encontradas.filter(f => f.categoriaNorm === 'rotativa').length;
          const comFoto = encontradas.filter(f => f.fotoUrl).length;

          if (catFiltro) {
            resposta = `Encontrei **${encontradas.length} faca(s) ${catFiltro === 'plana' ? 'plana(s)' : 'rotativa(s)'}** cadastradas no Ecoflow (${comFoto} com foto).`;
          } else {
            resposta = `No cadastro do Ecoflow temos **${encontradas.length} faca(s)** no total — sendo **${totalPlanas} plana(s)** e **${totalRotativas} rotativa(s)** (${comFoto} com imagem).`;
          }
          if (encontradas.length > 20) {
            resposta += ` Mostrei as 20 primeiras aqui — pra ver tudo completo, baixa em **Excel** ou **PDF** logo abaixo.`;
          }

          entidades.facas_encontradas = encontradas.slice(0, 10).map(f => f.id);

          const colunasRel = [
            'ID', 'Categoria', 'Modelo', 'Tam. Referência', 'Medida',
            'Versão', 'Componente', 'Configuração', 'Utilização', 'Chapas Utilizadas'
          ];
          const linhasRel = encontradas.map(f => [
            String(f.id),
            f.categoriaFmt,
            f.modelo || '-',
            f.tamanho_referencia || '-',
            f.medida || '-',
            f.versao || '-',
            f.componente || '-',
            f.configuracao || '-',
            f.utilizacao || '-',
            f.chapasLista.length ? f.chapasLista.join(', ') : '-'
          ]);

          tabela = {
            colunas: ['Modelo', 'Tam./Ref.', 'Tipo', 'Medida', 'Chapas'],
            linhas: encontradas.slice(0, 20).map(f => [
              f.modelo || '-',
              f.tamanho_referencia || '-',
              f.categoriaFmt,
              f.medida || '-',
              f.chapasLista.length ? f.chapasLista.join(', ') : '-'
            ])
          };

          relatorio = {
            titulo: catFiltro
              ? `Catálogo de Facas ${catFiltro === 'plana' ? 'Planas' : 'Rotativas'} (Ecoflow)`
              : 'Catálogo Geral de Facas (Ecoflow)',
            subtitulo: `Consulta: "${perguntaOriginal}"`,
            resumo: limparMarkdown(resposta),
            colunas: colunasRel,
            linhas: linhasRel
          };
        } else if (encontradas.length === 1) {
          const f = encontradas[0];
          const montarFichaFacaObj = (item) => ({
            id: item.id,
            titulo: item.nomeExibicao,
            categoria: item.categoriaFmt && item.categoriaFmt !== '-' ? item.categoriaFmt : 'Não informado',
            categoria_norm: item.categoriaNorm || '',
            modelo: item.modelo || 'Não informado',
            tamanho_referencia: item.tamanho_referencia || 'Não informado',
            medida: item.medida || 'Não informado',
            versao: item.versao || 'Não informado',
            componente: item.componente || 'Não informado',
            configuracao: item.configuracao || 'Não informado',
            utilizacao: item.utilizacao || 'Não informado',
            chapas_utilizadas: item.chapasLista || [],
            foto_url: item.fotoUrl || null
          });
          entidades.faca = f.nomeExibicao;
          entidades.facas_encontradas = [f.id];
          if (f.medida) entidades.medida = f.medida;
          if (f.chapasLista.length) entidades.chapas_encontradas = f.chapasLista.slice(0, 5);

          const chapasFmt = f.chapasLista.length
            ? f.chapasLista.map(c => `**${c}**`).join(', ')
            : 'nenhuma chapa informada no cadastro';

          // Cruza chapas da faca com o estoque atual do Stockly quando o assunto envolver chapas
          let resumoEstoqueChapas = '';
          if (pedeChapas && f.chapasLista.length) {
            const baseChapas = await carregarBaseChapaCaixas();
            const saldosEncontrados = [];
            for (const ch of f.chapasLista) {
              const est = resumirEstoqueDaChapa(ch, [ch], baseChapas.estoqueChapas);
              if (est) {
                const qtdTxt = est.totalQtdChapas !== null
                  ? `${est.totalQtdChapas.toLocaleString('pt-BR')} chapas (${fmtQtd(est.totalPallets, 'pallet')} pl)`
                  : `${fmtQtd(est.totalPallets, 'pallet')} pallet(s)`;
                saldosEncontrados.push(`**${ch}**: ${qtdTxt}`);
              }
            }
            if (saldosEncontrados.length) {
              resumoEstoqueChapas = `\nEm estoque no Stockly agora: ${saldosEncontrados.join(' • ')}.`;
            }
          }

          if (perguntaOuPlanaRotativa || (pedeTipo && !pedeChapas && !pedeMedida && !pedeFoto)) {
            resposta = pick([
              `A faca **${f.nomeExibicao}** é **${f.categoriaFmt}**!`,
              `Pelo cadastro do Ecoflow, a faca **${f.nomeExibicao}** é do tipo **${f.categoriaFmt}**.`
            ]);
            const extras = [
              f.medida ? `Medida: **${f.medida}**` : null,
              f.configuracao ? `Configuração: **${f.configuracao}**` : null,
              f.chapasLista.length ? `Chapas: ${chapasFmt}` : null
            ].filter(Boolean);
            if (extras.length) resposta += `\n${extras.join(' • ')}.`;
          } else if (pedeChapas) {
            resposta = f.chapasLista.length
              ? `A faca **${f.nomeExibicao}** (${f.categoriaFmt}) utiliza: ${chapasFmt}.${resumoEstoqueChapas}`
              : `A faca **${f.nomeExibicao}** (${f.categoriaFmt}) ainda está sem chapas preenchidas no cadastro do Ecoflow.`;
          } else if (pedeMedida) {
            resposta = `A faca **${f.nomeExibicao}** (${f.categoriaFmt}) tem medida **${f.medida || 'não informada'}**` +
              (f.tamanho_referencia ? ` e referência **${f.tamanho_referencia}**` : '') + '.';
          } else if (pedeVersao || pedeComponente || pedeConfiguracao || pedeUtilizacao) {
            const detalhes = [
              f.versao ? `• **Versão:** ${f.versao}` : null,
              f.componente ? `• **Componente:** ${f.componente}` : null,
              f.configuracao ? `• **Configuração:** ${f.configuracao}` : null,
              f.utilizacao ? `• **Utilização:** ${f.utilizacao}` : null,
              f.medida ? `• **Medida:** ${f.medida}` : null
            ].filter(Boolean);
            resposta = `Aqui estão os detalhes técnicos da faca **${f.nomeExibicao}** (**${f.categoriaFmt}**):\n` +
              (detalhes.length ? detalhes.join('\n') : 'Sem detalhes adicionais preenchidos além da categoria.');
          } else if (pedeFoto) {
            resposta = f.fotoUrl
              ? `Aqui está a foto da faca **${f.nomeExibicao}** (**${f.categoriaFmt}**${f.medida ? ` • ${f.medida}` : ''}) — clique na imagem para ampliar:`
              : `A faca **${f.nomeExibicao}** (${f.categoriaFmt}) está cadastrada no Ecoflow, mas ainda **não possui foto** anexada.`;
          } else {
            resposta = `Encontrei a faca **${f.nomeExibicao}** no Ecoflow — ela é **${f.categoriaFmt}**` +
              (f.medida ? `, medida **${f.medida}**` : '') +
              (f.chapasLista.length ? `, usando ${chapasFmt}` : '') + '.';
          }

          const fichaLinhas = [
            ['ID', String(f.id)],
            ['Categoria', f.categoriaFmt && f.categoriaFmt !== '-' ? f.categoriaFmt : 'Não informado'],
            ['Modelo', f.modelo || 'Não informado'],
            ['Tam. Referência', f.tamanho_referencia || 'Não informado'],
            ['Medida', f.medida || 'Não informado'],
            ['Versão', f.versao || 'Não informado'],
            ['Componente', f.componente || 'Não informado'],
            ['Configuração', f.configuracao || 'Não informado'],
            ['Utilização', f.utilizacao || 'Não informado'],
            ['Chapas Utilizadas', f.chapasLista.length ? f.chapasLista.join(', ') : 'Não informado']
          ];

          fichasFacas = [montarFichaFacaObj(f)];

          relatorio = {
            titulo: `Ficha Técnica da Faca - ${f.nomeExibicao}`,
            subtitulo: `Consulta: "${perguntaOriginal}"`,
            resumo: limparMarkdown(resposta),
            colunas: ['Campo', 'Informação'],
            linhas: fichaLinhas
          };
        } else {
          // Múltiplas facas compatíveis (ex.: várias versões/componentes da N35)
          entidades.faca = encontradas[0].nomeExibicao;
          entidades.facas_encontradas = encontradas.slice(0, 10).map(f => f.id);

          const qtdPlanas = encontradas.filter(f => f.categoriaNorm === 'plana').length;
          const qtdRotativas = encontradas.filter(f => f.categoriaNorm === 'rotativa').length;
          const tiposUnicos = Array.from(new Set(encontradas.map(f => f.categoriaFmt).filter(t => t !== '-')));
          const comFoto = encontradas.filter(f => f.fotoUrl);

          if ((perguntaOuPlanaRotativa || pedeTipo) && qtdPlanas > 0 && qtdRotativas > 0) {
            resposta = `Temos **nos dois tipos** no Ecoflow! Encontrei **${encontradas.length} facas** compatíveis: **${qtdPlanas} Plana${qtdPlanas > 1 ? 's' : ''}** e **${qtdRotativas} Rotativa${qtdRotativas > 1 ? 's' : ''}**.`;
          } else if ((perguntaOuPlanaRotativa || pedeTipo) && tiposUnicos.length === 1) {
            resposta = `Encontrei **${encontradas.length} faca(s)** com essa referência e todas são **${tiposUnicos[0]}**:`;
          } else if (pedeChapas) {
            const comChapas = encontradas.filter(f => f.chapasLista.length > 0);
            resposta = comChapas.length
              ? `Encontrei **${encontradas.length} faca(s)** compatíveis — olha as chapas utilizadas por cada uma:`
              : `Encontrei **${encontradas.length} faca(s)** compatíveis no Ecoflow, mas nenhuma está com o campo **chapas utilizadas** preenchido ainda.`;
          } else if (pedeFoto) {
            resposta = comFoto.length
              ? `Achei **${encontradas.length} faca(s)** compatíveis (**${comFoto.length}** com imagem) — clique em qualquer foto para ampliar:`
              : `Achei **${encontradas.length} faca(s)** compatíveis, mas nenhuma tem foto cadastrada ainda no Ecoflow.`;
          } else {
            resposta = `Encontrei **${encontradas.length} faca(s)** no Ecoflow que batem com sua consulta:`;
          }

          if (encontradas.length > 12 && comFoto.length > 6) {
            resposta += ` Exibindo 6 de ${comFoto.length} fotos disponíveis.`;
          }

          const montarFichaMulti = (item) => ({
            id: item.id,
            titulo: item.nomeExibicao,
            categoria: item.categoriaFmt && item.categoriaFmt !== '-' ? item.categoriaFmt : 'Não informado',
            categoria_norm: item.categoriaNorm || '',
            modelo: item.modelo || 'Não informado',
            tamanho_referencia: item.tamanho_referencia || 'Não informado',
            medida: item.medida || 'Não informado',
            versao: item.versao || 'Não informado',
            componente: item.componente || 'Não informado',
            configuracao: item.configuracao || 'Não informado',
            utilizacao: item.utilizacao || 'Não informado',
            chapas_utilizadas: item.chapasLista || [],
            foto_url: item.fotoUrl || null
          });

          if (encontradas.length <= 12) {
            // Até 12 variações: exibe a ficha técnica completa + foto de cada faca em cards
            fichasFacas = encontradas.map(montarFichaMulti);
          } else {
            // Mais de 12 resultados: tabela resumida + até 6 fotos + exportação completa
            tabela = {
              colunas: ['Modelo / Ref.', 'Tipo', 'Versão', 'Config. / Comp.', 'Medida', 'Chapas'],
              linhas: encontradas.slice(0, 20).map(f => [
                f.nomeExibicao,
                f.categoriaFmt,
                f.versao || '-',
                [f.configuracao, f.componente].filter(Boolean).join(' / ') || '-',
                f.medida || '-',
                f.chapasLista.length ? f.chapasLista.join(', ') : '-'
              ])
            };
            imagens = comFoto.slice(0, 6).map(f => ({
              faca_id: f.id,
              titulo: f.nomeExibicao,
              subtitulo: [f.categoriaFmt, f.configuracao, f.componente, f.medida].filter(Boolean).join(' • '),
              url: f.fotoUrl
            }));
          }

          relatorio = {
            titulo: 'Consulta de Facas (Ecoflow)',
            subtitulo: `Consulta: "${perguntaOriginal}"`,
            resumo: limparMarkdown(resposta),
            colunas: ['ID', 'Categoria', 'Modelo', 'Tam. Referência', 'Medida', 'Versão', 'Componente', 'Configuração', 'Utilização', 'Chapas Utilizadas'],
            linhas: encontradas.map(f => [
              String(f.id),
              f.categoriaFmt,
              f.modelo || '-',
              f.tamanho_referencia || '-',
              f.medida || '-',
              f.versao || '-',
              f.componente || '-',
              f.configuracao || '-',
              f.utilizacao || '-',
              f.chapasLista.length ? f.chapasLista.join(', ') : '-'
            ])
          };
        }
      }
    } else if (intencao === 'MEDIDA_CHAPA') {
      const base = await carregarBaseChapaCaixas();
      let encontradas = identificarChapasNaPergunta(q, base, medidaMatch);

      if (!encontradas.length && ctxRecente) {
        const chapasCtx = ctxEnt.chapas_encontradas?.length
          ? ctxEnt.chapas_encontradas
          : [ctxEnt.chapa || ctxEnt.modelo].filter(Boolean);
        if (chapasCtx.length) {
          encontradas = base.chapasCatalogo.filter(c => bateValorChapa(c.chapa, chapasCtx));
          if (encontradas.length) entidades.usou_contexto = true;
        }
      }

      if (!encontradas.length) {
        const codigoFallback = extrairCodigoChapa(normalizar(perguntaOriginal), medidaMatch);
        respondida = 0;
        podeEnsinarChapa = Boolean(codigoFallback);
        chapaSugerida = codigoFallback;
        resposta = codigoFallback
          ? pick([
            `Dei uma olhada aqui, mas ainda não tenho a medida da chapa **${codigoFallback}** cadastrada.`,
            `Poxa, procurei a chapa **${codigoFallback}** no catálogo e na minha base, mas não achei a medida dela.`
          ])
          : pick([
            `Não consegui pescar qual chapa você quer ver${chamarNome}. Tenta mandar assim: *"Qual a medida da chapa C1?"* ou *"Quanto mede a N45 CONJUGADA?"*.`,
            `Me diz o nome ou código da chapa certinho — por exemplo: *"Qual a medida da chapa BOLO?"* — que eu puxo na hora.`
          ]);
      } else if (encontradas.length === 1) {
        const c = encontradas[0];
        const est = resumirEstoqueDaChapa(c.chapa, c.medidasLista, base.estoqueChapas);
        const semMedida = c.medidaTexto === 'A confirmar';

        chapaSugerida = c.chapa;
        entidades.chapa = c.chapa;
        if (!semMedida) entidades.medida = c.medidaTexto;

        resposta = semMedida
          ? pick([
            `A chapa **${c.chapa}** ainda tá com a medida como **A confirmar** aqui no cadastro.`,
            `Olhei aqui e a medida da chapa **${c.chapa}** ainda não foi fechada (**A confirmar**).`
          ])
          : pick([
            `A chapa **${c.chapa}** mede **${c.medidaTexto} mm**.`,
            `Aqui no cadastro, a medida da **${c.chapa}** é **${c.medidaTexto} mm**.`,
            `A **${c.chapa}** trabalha com a medida **${c.medidaTexto} mm**.`
          ]);

        if (est) {
          const chapasTxt = est.totalQtdChapas !== null
            ? ` (somando **${est.totalQtdChapas.toLocaleString('pt-BR')} chapas**)`
            : '';
          resposta += pick([
            ` No momento temos **${fmtQtd(est.totalPallets, 'pallet')} pallet(s)** em estoque${chapasTxt}.`,
            ` Pra você ter ideia, hoje estamos com **${fmtQtd(est.totalPallets, 'pallet')} pallet(s)** dela${chapasTxt}.`
          ]);
        }

        const linhasRel = [[
          c.chapa,
          semMedida ? 'A confirmar' : `${c.medidaTexto} mm`,
          c.materiais.length ? c.materiais.join(', ') : '-',
          est ? `${fmtQtd(est.totalPallets, 'pallet')} pallet` : '-',
          est && est.totalQtdChapas !== null ? est.totalQtdChapas.toLocaleString('pt-BR') : '-'
        ]];

        tabela = {
          colunas: ['Chapa', 'Medida (mm)', 'Saldo', 'Chapas'],
          linhas: [[
            c.chapa,
            semMedida ? 'A confirmar' : `${c.medidaTexto} mm`,
            est ? `${fmtQtd(est.totalPallets, 'pallet')} pallet` : '-',
            est && est.totalQtdChapas !== null ? est.totalQtdChapas.toLocaleString('pt-BR') : '-'
          ]]
        };

        relatorio = {
          titulo: `Medida da Chapa ${c.chapa}`,
          subtitulo: `Consulta: "${perguntaOriginal}"`,
          resumo: limparMarkdown(resposta),
          colunas: ['Chapa', 'Medida (mm)', 'Material', 'Saldo (Pallet)', 'QTD Chapas'],
          linhas: linhasRel
        };
      } else {
        entidades.chapa = encontradas[0]?.chapa || null;
        entidades.chapas_encontradas = encontradas.map(c => c.chapa).slice(0, 5);

        resposta = pick([
          `Achei **${encontradas.length} chapas** com esse perfil — deixei as medidas organizadas aqui embaixo:`,
          `Separei **${encontradas.length} chapas** parecidas com o que você pediu e as medidas de cada uma:`
        ]);
        const linhas = encontradas.map(c => {
          const est = resumirEstoqueDaChapa(c.chapa, c.medidasLista, base.estoqueChapas);
          return [
            c.chapa,
            c.medidaTexto === 'A confirmar' ? 'A confirmar' : `${c.medidaTexto} mm`,
            c.materiais.length ? c.materiais.join(', ') : '-',
            est ? `${fmtQtd(est.totalPallets, 'pallet')} pallet` : '-',
            est && est.totalQtdChapas !== null ? est.totalQtdChapas.toLocaleString('pt-BR') : '-'
          ];
        });

        tabela = {
          colunas: ['Chapa', 'Medida (mm)', 'Saldo', 'Chapas'],
          linhas: linhas.slice(0, 20).map(l => [l[0], l[1], l[3], l[4]])
        };

        relatorio = {
          titulo: 'Medidas de Chapas',
          subtitulo: `Consulta: "${perguntaOriginal}"`,
          resumo: limparMarkdown(resposta),
          colunas: ['Chapa', 'Medida (mm)', 'Material', 'Saldo (Pallet)', 'QTD Chapas'],
          linhas
        };
      }
    } else if (intencao === 'CAIXA_CHAPAS' || intencao === 'QUANTAS_CHAPAS_CAIXA') {
      const base = await carregarBaseChapaCaixas();
      const qOriginalNorm = normBusca(perguntaBaseBusca);

      // 1) Busca exata no Stockly com a pergunta ORIGINAL (sem sinônimos interferirem)
      let { modelosEncontrados, vinculos } = buscarChapasParaCaixa(qOriginalNorm, base);
      let itensEcoflow = [];

      // 2) Se não achou no Stockly, procura primeiro na tabela itens_catalogo do Ecoflow
      if (!vinculos.length) {
        const fallbackEco = await buscarModeloNoCatalogoEcoflow(perguntaBaseBusca, qOriginalNorm, base);
        itensEcoflow = fallbackEco.itensEcoflow;
        if (fallbackEco.vinculosRelacionados.length) {
          vinculos = fallbackEco.vinculosRelacionados;
          modelosEncontrados = Array.from(new Set(vinculos.map(v => v.modeloBase)));
        }
      }

      // 3) Só tenta com sinônimos (q) se não achou nem no Stockly nem no Ecoflow,
      //    e desde que o sinônimo não tenha alterado códigos numéricos (ex.: a1 -> m)
      if (!vinculos.length && !itensEcoflow.length && normBusca(q) !== qOriginalNorm) {
        const codOrig = extrairCodigosNumericos(qOriginalNorm).sort().join('|');
        const codSin = extrairCodigosNumericos(q).sort().join('|');
        if (codOrig === codSin) {
          const resSin = buscarChapasParaCaixa(q, base);
          modelosEncontrados = resSin.modelosEncontrados;
          vinculos = resSin.vinculos;
        }
      }

      // 4) Se for pergunta de continuação (ex.: "e quantas chapas usa?"), herda a última caixa consultada
      if (!vinculos.length && !itensEcoflow.length && ctxEnt.caixa) {
        const resCtx = buscarChapasParaCaixa(normBusca(ctxEnt.caixa), base);
        if (resCtx.vinculos.length) {
          modelosEncontrados = resCtx.modelosEncontrados;
          vinculos = resCtx.vinculos;
          entidades.usou_contexto = true;
        }
      }

      if (!vinculos.length && itensEcoflow.length) {
        const principal = itensEcoflow[0].nome;
        caixaSugerida = principal;
        respondida = 0;
        podeEnsinarChapa = true;

        resposta = itensEcoflow.length === 1
          ? pick([
            `Encontrei o modelo **${principal}** no catálogo do Ecoflow, mas ele ainda não tem nenhuma chapa vinculada aqui no Stockly. Clica no botão abaixo ou no **?** pra me ensinar qual chapa faz ele!`,
            `Achei **${principal}** lá no catálogo do Ecoflow, só que ainda não tenho registrado qual chapa roda esse modelo aqui. Me ensina no botão abaixo ou no **?** que eu já deixo salvo!`
          ])
          : pick([
            `Não achei esse modelo vinculado em chapas aqui no Stockly, mas encontrei **${itensEcoflow.length} modelo(s)** parecido(s) no catálogo do Ecoflow. Clica no **?** ou no botão abaixo pra vincular a chapa certa:`,
            `Procurei no catálogo do Ecoflow e encontrei **${itensEcoflow.length} item(ns)** compatível(is), ainda sem chapa vinculada no Stockly:`
          ]);

        tabela = {
          colunas: ['ID Ecoflow', 'Modelo no Catálogo (Ecoflow)'],
          linhas: itensEcoflow.slice(0, 10).map(it => [String(it.id), it.nome])
        };
      } else if (!vinculos.length) {
        const nomeCaixa = extrairNomeCaixaFallback(perguntaOriginal);
        respondida = 0;
        podeEnsinarChapa = true;
        resposta = nomeCaixa
          ? pick([
            `Ainda não tenho registrado qual chapa faz a **${nomeCaixa}** (procurei no Stockly e no catálogo do Ecoflow). Se você souber, clica no botão abaixo pra me ensinar que já deixo salvo pra toda a equipe!`,
            `Procurei a caixa **${nomeCaixa}** no Stockly e no Ecoflow e não encontrei vínculo com nenhuma chapa. Quer me ensinar rapidinho no botão aqui embaixo?`
          ])
          : pick([
            `Não consegui identificar o modelo da caixa na sua pergunta${chamarNome}. Tenta mandar algo como *"Qual chapa faz a caixa MALETA GG?"* ou *"Quantas chapas faz a CX RETANGULAR M?"*.`,
            `Faltou eu reconhecer o nome da caixa — pode mandar o modelo certinho (ex.: *"Qual chapa faz a CX OTV N40?"*)?`
          ]);
      } else {
        const tituloModelo = modelosEncontrados.length === 1
          ? modelosEncontrados[0]
          : modelosEncontrados.slice(0, 3).join(', ') + (modelosEncontrados.length > 3 ? '…' : '');
        caixaSugerida = modelosEncontrados[0] || '';
        if (!chapaSugerida && vinculos[0]?.chapa) chapaSugerida = vinculos[0].chapa;

        const ordenados = [...vinculos].sort((a, b) =>
          a.modeloBase.localeCompare(b.modeloBase, 'pt-BR') ||
          a.qtdPorCaixa - b.qtdPorCaixa ||
          a.chapa.localeCompare(b.chapa, 'pt-BR')
        );

        entidades.caixa = modelosEncontrados[0] || null;
        entidades.chapa = ordenados[0]?.chapa || null;
        entidades.chapas_encontradas = Array.from(new Set(ordenados.map(v => v.chapa))).slice(0, 5);

        const qtdsDistintas = Array.from(new Set(ordenados.map(v => v.qtdPorCaixa)));

        if (intencao === 'QUANTAS_CHAPAS_CAIXA') {
          if (modelosEncontrados.length === 1) {
            if (qtdsDistintas.length === 1) {
              const qUn = qtdsDistintas[0];
              const chapasLista = ordenados.map(v => `**${v.chapa}**`).join(', ');
              resposta = qUn === 2
                ? pick([
                  `Pra fazer a **${tituloModelo}**, vão **2 chapas por unidade (2x)** — usando ${chapasLista}.`,
                  `Esse modelo (**${tituloModelo}**) consome **2 chapas por caixa (2x)**! As chapas compatíveis são: ${chapasLista}.`,
                  `A **${tituloModelo}** entra na regra **2x**: são **2 chapas** pra cada caixa (compatível com ${chapasLista}).`
                ])
                : pick([
                  `A **${tituloModelo}** usa só **1 chapa por unidade** — dá pra fazer com ${chapasLista}.`,
                  `Pra produzir a **${tituloModelo}**, vai **1 chapa por caixa** (compatível com ${chapasLista}).`,
                  `É **1 chapa** por unidade na **${tituloModelo}**! Você pode rodar em ${chapasLista}.`
                ]);
            } else {
              const com1 = ordenados.filter(v => v.qtdPorCaixa === 1).map(v => `**${v.chapa}**`);
              const com2 = ordenados.filter(v => v.qtdPorCaixa === 2).map(v => `**${v.chapa}**`);
              resposta = pick([
                `Na **${tituloModelo}**, depende da chapa que você escolher: com ${com1.join(', ')} vai **1 chapa**, já com ${com2.join(', ')} vão **2 chapas (2x)** por caixa.`,
                `A **${tituloModelo}** varia conforme a chapa! Com ${com1.join(', ')} você faz com **1 chapa**, mas se rodar em ${com2.join(', ')}, precisa de **2 chapas (2x)** por unidade.`
              ]);
            }
          } else {
            resposta = pick([
              `Achei **${ordenados.length} opções** para **${tituloModelo}** — dá uma olhada na quantidade de chapas por unidade de cada uma:`,
              `Separei as **${ordenados.length} combinações** encontradas para **${tituloModelo}** com o consumo de chapas:`
            ]);
          }
        } else {
          const qtd2x = ordenados.filter(v => v.qtdPorCaixa === 2).length;
          const chapasLista = ordenados
            .map(v => `**${v.chapa}**${v.qtdPorCaixa === 2 ? ' *(2 chapas)*' : ''}`)
            .join(', ');

          if (modelosEncontrados.length === 1) {
            resposta = ordenados.length === 1
              ? pick([
                `A **${tituloModelo}** é feita na chapa ${chapasLista}.`,
                `Pra rodar a **${tituloModelo}**, a chapa certa é a ${chapasLista}.`
              ])
              : pick([
                `Você consegue fazer a **${tituloModelo}** com **${ordenados.length} opções de chapa**: ${chapasLista}.`,
                `Pra produzir a **${tituloModelo}**, temos **${ordenados.length} chapas compatíveis**: ${chapasLista}.`,
                `A **${tituloModelo}** roda bem em **${ordenados.length} chapas**: ${chapasLista}.`
              ]);
            if (qtd2x > 0) {
              resposta += pick([
                ` Só fica de olho nos casos marcados com **2 chapas (2x)**, porque consomem o dobro de chapas por caixa.`,
                ` Lembrando que onde aparece **2 chapas (2x)** são necessárias duas chapas pra montar cada unidade.`
              ]);
            }
          } else {
            resposta = pick([
              `Encontrei **${ordenados.length} vínculos** de chapa para **${tituloModelo}** — olha o resumo:`,
              `Aqui estão as **${ordenados.length} opções** de chapa que batem com **${tituloModelo}**:`
            ]);
          }
        }

        const linhasRel = ordenados.map(v => {
          const est = resumirEstoqueDaChapa(v.chapa, v.medidasLista, base.estoqueChapas);
          let estoqueTxt = '-';
          let prodTxt = '-';
          if (est) {
            if (est.totalQtdChapas !== null) {
              const caixasPossiveis = Math.floor(est.totalQtdChapas / v.qtdPorCaixa);
              estoqueTxt = `${est.totalQtdChapas.toLocaleString('pt-BR')} chapas (${fmtQtd(est.totalPallets, 'pallet')} pl)`;
              prodTxt = `~${caixasPossiveis.toLocaleString('pt-BR')} cx`;
            } else {
              estoqueTxt = `${fmtQtd(est.totalPallets, 'pallet')} pallet`;
            }
          }
          return [
            v.modeloBase,
            v.chapa,
            v.medidaTexto === 'A confirmar' || v.medidaTexto === '-' ? v.medidaTexto : `${v.medidaTexto} mm`,
            v.rotuloQtd,
            estoqueTxt,
            prodTxt
          ];
        });

        const mostrarColModelo = modelosEncontrados.length > 1;
        tabela = {
          colunas: mostrarColModelo
            ? ['Caixa', 'Chapa', 'Medida', 'Qtd/Caixa']
            : ['Chapa', 'Medida', 'Qtd/Caixa', 'Estoque / Prod.'],
          linhas: linhasRel.slice(0, 20).map(l => mostrarColModelo
            ? [l[0], l[1], l[2], l[3]]
            : [l[1], l[2], l[3], l[5] !== '-' ? `${l[4]} -> ${l[5]}` : l[4]]
          )
        };

        relatorio = {
          titulo: intencao === 'QUANTAS_CHAPAS_CAIXA'
            ? `Chapas por Unidade - ${tituloModelo}`
            : `Chapas Compatíveis - ${tituloModelo}`,
          subtitulo: `Consulta: "${perguntaOriginal}"`,
          resumo: limparMarkdown(resposta),
          colunas: ['Modelo de Caixa', 'Chapa', 'Medida (mm)', 'Chapas por Caixa', 'Estoque Atual', 'Capacidade Estimada'],
          linhas: linhasRel
        };
      }
    } else if (intencao === 'CHAPA_CAIXAS') {
      const base = await carregarBaseChapaCaixas();
      let chapasEncontradas = identificarChapasNaPergunta(q, base, medidaMatch);

      if (!chapasEncontradas.length && temReferenciaAnterior && (ctxEnt.chapa || ctxEnt.modelo)) {
        chapasEncontradas = base.chapasCatalogo.filter(c =>
          bateValorChapa(c.chapa, [ctxEnt.chapa || ctxEnt.modelo])
        );
        if (chapasEncontradas.length) entidades.usou_contexto = true;
      }

      const chapaOrig = extrairCodigoChapa(normalizar(perguntaOriginal), extrairMedida(normalizar(perguntaOriginal)));
      const chapaExp = extrairCodigoChapa(q, medidaMatch);
      const chapaExibicao = chapasEncontradas.length === 1
        ? chapasEncontradas[0].chapa
        : (modExato || chapaOrig || chapaExp || '');

      const chavesBusca = chapasEncontradas.length
        ? chapasEncontradas.map(c => c.chapaNorm)
        : Array.from(
          new Set(
            modExato
              ? [modExato, medidaMatch?.direta, medidaMatch?.invertida].filter(Boolean)
              : [chapaOrig, chapaExp, medidaMatch?.direta, medidaMatch?.invertida].filter(Boolean)
          )
        );

      if (!chavesBusca.length) {
        respondida = 0;
        podeEnsinarChapa = true;
        resposta = pick([
          `Não consegui identificar qual chapa você mencionou${chamarNome}. Manda tipo *"Quais caixas a chapa C1 faz?"* ou clica abaixo pra me ensinar.`,
          `Qual chapa você quer consultar? Pode mandar o código ou a medida (ex.: *"Quais caixas a N45 CONJUGADA faz?"*).`
        ]);
      } else {
        const caixasEncontradas = base.vinculos
          .filter(v =>
            bateValorChapa(v.chapa, chavesBusca) ||
            bateValorChapa(v.chapaNorm, chavesBusca) ||
            v.medidasLista.some(m => bateValorChapa(m, chavesBusca))
          )
          .sort((a, b) => a.modeloBase.localeCompare(b.modeloBase, 'pt-BR'));

        if (!caixasEncontradas.length) {
          respondida = 0;
          podeEnsinarChapa = true;
          chapaSugerida = chapaExibicao;
          resposta = pick([
            `Ainda não tenho registrado quais caixas rodam na chapa **${chapaExibicao}**. Se quiser, clica aqui embaixo pra me ensinar agora mesmo!`,
            `Procurei aqui mas não encontrei modelos vinculados à chapa **${chapaExibicao}**. Me ensina pelo botão abaixo que eu já guardo pra próxima.`
          ]);
        } else {
          podeEnsinarChapa = true;
          chapaSugerida = chapaExibicao || caixasEncontradas[0].chapa;
          const total2x = caixasEncontradas.filter(c => c.qtdPorCaixa === 2).length;
          const medidasUnicas = formatarListaMedidas(caixasEncontradas.flatMap(c => c.medidasLista));

          entidades.chapa = chapaSugerida;
          if (medidasUnicas !== '-' && medidasUnicas !== 'A confirmar') {
            entidades.medida = medidasUnicas;
          }

          const medLabel = medidasUnicas !== '-'
            ? ` (${medidasUnicas === 'A confirmar' ? 'medida a confirmar' : medidasUnicas + ' mm'})`
            : '';
          const trecho2x = total2x ? `, sendo **${total2x}** com uso de **2 chapas (2x)**` : '';

          resposta = pick([
            `A chapa **${chapaSugerida}**${medLabel} faz **${caixasEncontradas.length} modelo(s)** de caixa${trecho2x}:`,
            `Com a **${chapaSugerida}**${medLabel}, você consegue produzir **${caixasEncontradas.length} modelo(s)**${trecho2x}. Olha a lista:`,
            `Separei os **${caixasEncontradas.length} modelo(s)** que rodam na chapa **${chapaSugerida}**${medLabel}${trecho2x}:`
          ]);
          if (caixasEncontradas.length > 20) {
            resposta += ` Mostrei os 20 primeiros aqui pra não ficar gigante — se quiser a lista inteira, é só baixar em **Excel** ou **PDF** logo abaixo.`;
          }

          const colunas = ['Chapa', 'Medida (mm)', 'Modelo de Caixa', 'Chapas/Un.', 'Origem'];
          const linhas = caixasEncontradas.map(c => [
            c.chapa,
            c.medidaTexto === 'A confirmar' || c.medidaTexto === '-' ? c.medidaTexto : `${c.medidaTexto} mm`,
            c.modeloBase,
            c.rotuloQtd,
            c.origem
          ]);

          tabela = {
            colunas: ['Chapa', 'Modelo de Caixa', 'Qtd/Caixa'],
            linhas: caixasEncontradas.slice(0, 20).map(c => [c.chapa, c.modeloBase, c.rotuloQtd])
          };

          relatorio = {
            titulo: `Caixas Produzidas com a Chapa ${chapaSugerida}`,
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
          resposta = pick([
            `Pelos últimos **${st.total_pedidos_analisados} pedidos** da **${st.nome}**, o prazo médio real tem sido de **${st.prazo_real_medio_dias || '-'} dias**, com **${st.taxa_entrega_completa_pct}%** de entregas completas e **${st.taxa_atraso_pct}%** de atraso.`,
            `Aqui tá o histórico que aprendi da **${st.nome}** (${st.total_pedidos_analisados} pedidos): entrega média em **${st.prazo_real_medio_dias || '-'} dias**, completude de **${st.taxa_entrega_completa_pct}%** e índice de atraso em **${st.taxa_atraso_pct}%**.`
          ]);
        } else {
          resposta = `Ainda tenho poucos pedidos concluídos da **${st.nome}** pra cravar o prazo real dela. Assim que forem entrando mais recebimentos, clica no ícone de cérebro ali em cima pra eu recalcular!`;
        }
      } else if (stats.length) {
        resposta = pick([
          `Puxei o desempenho geral dos **${stats.length} fornecedores** com base no histórico aprendido:`,
          `Aqui tá um panorama dos prazos e entregas dos **${stats.length} fornecedores**:`
        ]);
      } else {
        resposta = 'Ainda não rodei o cálculo de padrões por aqui. Clica no ícone de cérebro no topo do painel que eu analiso tudo em segundos!';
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
      const querAtrasados = /\b(atrasad[oa]s?|em\s+atraso|vencid[oa]s?)\b/.test(q);
      const querConcluidos = /\b(concluid[oa]s?|entregues?|finalizad[oa]s?|recebid[oa]s?)\b/.test(q);
      const querCancelados = /\b(cancelad[oa]s?)\b/.test(q);
      const querTodosStatus = Boolean(periodoMatch) && /\b(todos|geral|historico)\b/.test(q);

      const where = [];
      const params = [];

      if (querConcluidos) {
        where.push("p.status = 'CONCLUIDO'");
      } else if (querCancelados) {
        where.push("p.status = 'CANCELADO'");
      } else if (querTodosStatus) {
        where.push("p.status <> 'CANCELADO'");
      } else {
        where.push("p.status IN ('ABERTO', 'PARCIAL')");
      }

      if (querAtrasados) {
        const { iso: hojeIso } = hojeBahiaPartes();
        where.push('p.previsao_entrega IS NOT NULL AND DATE(p.previsao_entrega) < ?');
        params.push(hojeIso);
      }

      if (periodoMatch) {
        const colData = periodoMatch.campo === 'data_pedido' ? 'p.data_pedido' : 'p.previsao_entrega';
        where.push(`${colData} IS NOT NULL`);
        if (periodoMatch.inicio && periodoMatch.fim) {
          where.push(`DATE(${colData}) BETWEEN ? AND ?`);
          params.push(periodoMatch.inicio, periodoMatch.fim);
        } else if (periodoMatch.inicio) {
          where.push(`DATE(${colData}) >= ?`);
          params.push(periodoMatch.inicio);
        } else if (periodoMatch.fim) {
          where.push(`DATE(${colData}) <= ?`);
          params.push(periodoMatch.fim);
        }
      }

      if (fornecedorMatch) { where.push('p.fornecedor_id = ?'); params.push(fornecedorMatch.id); }
      if (categoriaMatch) { where.push('p.categoria_id = ?'); params.push(categoriaMatch.id); }
      if (medidaMatch) {
        where.push("(LOWER(REPLACE(REPLACE(COALESCE(i.medida, ''), '×', 'x'), ' ', '')) = ? OR LOWER(REPLACE(REPLACE(COALESCE(i.medida, ''), '×', 'x'), ' ', '')) = ?)");
        params.push(normChapa(medidaMatch.direta), normChapa(medidaMatch.invertida));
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
        ORDER BY p.previsao_entrega IS NULL, p.previsao_entrega ASC, p.data_pedido DESC
        LIMIT 300
      `, params);

      const deForn = fornecedorMatch ? ` na **${fornecedorMatch.nome}**` : '';
      const noPeriodo = periodoMatch ? ` para **${periodoMatch.label}**` : '';

      if (rows.length) {
        const totalFaltante = rows.reduce((s, r) => s + Math.max(0, Number(r.qtd_pedida) - Number(r.qtd_recebida)), 0);

        if (querAtrasados) {
          resposta = `Encontrei **${rows.length} item(ns) atrasado(s)**${deForn}${noPeriodo}, somando **${totalFaltante.toLocaleString('pt-BR')}** pendentes:`;
        } else if (periodoMatch) {
          const verb = periodoMatch.campo === 'data_pedido' ? 'feitos' : 'previstos';
          resposta = `Para **${periodoMatch.label}**, encontrei **${rows.length} item(ns)** ${verb}${deForn}, somando **${totalFaltante.toLocaleString('pt-BR')}** ainda a receber:`;
        } else {
          resposta = pick([
            `Temos **${rows.length} item(ns)** em aberto${deForn}, somando **${totalFaltante.toLocaleString('pt-BR')}** ainda pra chegar:`,
            `Dei uma olhada em Compras e achei **${rows.length} item(ns)** a caminho${deForn} (faltam **${totalFaltante.toLocaleString('pt-BR')}** no total):`,
            `Hoje constam **${rows.length} item(ns)** pendentes${deForn} — saldo a receber de **${totalFaltante.toLocaleString('pt-BR')}**:`
          ]);
        }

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

        const tituloParts = [
          querAtrasados ? 'Pedidos Atrasados' : 'Pedidos de Compra',
          fornecedorMatch?.nome,
          periodoMatch?.label
        ].filter(Boolean);

        relatorio = {
          titulo: tituloParts.join(' - '),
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
        if (querAtrasados) {
          resposta = `Boa notícia${chamarNome}: não há nenhum pedido atrasado${deForn}${noPeriodo}!`;
        } else if (periodoMatch) {
          const verb = periodoMatch.campo === 'data_pedido' ? 'registrado' : 'previsto';
          resposta = `Não encontrei nenhum pedido ${verb} para **${periodoMatch.label}**${deForn}.`;
        } else {
          resposta = pick([
            `Tudo limpo por aqui — não há pedidos em aberto${deForn} para esse filtro.`,
            `Não encontrei nenhum pedido pendente${deForn} no momento.`
          ]);
        }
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
        resposta = `Não encontrei fornecedores ativos${categoriaMatch ? ` em **${categoriaMatch.nome}**` : ''} cadastrados.`;
      } else {
        resposta = pick([
          `Hoje trabalhamos com **${rows.length} fornecedor(es) ativo(s)**${categoriaMatch ? ` em **${categoriaMatch.nome}**` : ''}:`,
          `Aqui tá a lista dos **${rows.length} fornecedor(es)** cadastrados${categoriaMatch ? ` para **${categoriaMatch.nome}**` : ''}:`
        ]);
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
        resposta = 'Ainda não há categorias ativas cadastradas no sistema.';
      } else {
        const totalInsumos = rows.reduce((s, r) => s + Number(r.total_insumos || 0), 0);
        resposta = pick([
          `Estamos com **${rows.length} categoria(s) ativa(s)** hoje, reunindo **${totalInsumos} insumo(s)** no catálogo:`,
          `No momento temos **${rows.length} categoria(s)** cadastradas (total de **${totalInsumos} insumo(s)**):`
        ]);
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
        resposta = `Não encontrei nenhum insumo ativo${categoriaMatch ? ` em **${categoriaMatch.nome}**` : ''}.`;
      } else {
        resposta = pick([
          `Temos **${rows.length} insumo(s) ativo(s)** no catálogo${categoriaMatch ? ` em **${categoriaMatch.nome}**` : ''}.`,
          `Consultei o catálogo e constam **${rows.length} insumo(s)**${categoriaMatch ? ` na categoria **${categoriaMatch.nome}**` : ''}.`
        ]);
        if (rows.length > 20) {
          resposta += ` Deixei os 20 primeiros aqui — pra ver tudo, é só exportar em **Excel** ou **PDF** logo abaixo.`;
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

      if (filtrosEstoque.statusList.length === 1) {
        where.push('v.estado_alerta = ?');
        params.push(filtrosEstoque.statusList[0]);
      } else if (filtrosEstoque.statusList.length > 1) {
        where.push(`v.estado_alerta IN (${filtrosEstoque.statusList.map(() => '?').join(',')})`);
        params.push(...filtrosEstoque.statusList);
      } else if (intencao === 'SEM_ESTOQUE') {
        where.push("v.estado_alerta = 'SEM_ESTOQUE'");
      } else if (intencao === 'COMPRAR') {
        where.push("v.estado_alerta IN ('SEM_ESTOQUE', 'COMPRAR')");
      }

      for (const cond of filtrosEstoque.condicoes) {
        where.push(cond.sql);
        if (cond.params?.length) params.push(...cond.params);
      }

      if (fornecedorMatch) { where.push('v.fornecedor_id = ?'); params.push(fornecedorMatch.id); }
      if (materialMatch) { where.push('v.material = ?'); params.push(materialMatch); }
      if (medidaMatch) {
        where.push("(LOWER(REPLACE(REPLACE(COALESCE(v.medida, ''), '×', 'x'), ' ', '')) = ? OR LOWER(REPLACE(REPLACE(COALESCE(v.medida, ''), '×', 'x'), ' ', '')) = ?)");
        params.push(normChapa(medidaMatch.direta), normChapa(medidaMatch.invertida));
      }
      if (modeloMatch) { where.push('v.modelo = ?'); params.push(modeloMatch); }
      if (categoriaMatch && !modeloMatch && !medidaMatch) {
        where.push('v.categoria_id = ?');
        params.push(categoriaMatch.id);
      }

      if (!where.length && !querEstoqueGeral && !ordenacaoEstoque.temOrdenacao) {
        const entLab = await consultarEntidadeTreinada(perguntaOriginal, q, req.user?.id);
        if (entLab) {
          intencao = `ENTIDADE_${entLab.entidade.classe}`;
          resposta = entLab.resposta;
          tabela = entLab.tabela;
          entidades.modelo = entLab.entidade.nome;
        } else {
        const baseEco = await carregarBaseChapaCaixas();
        const fallbackEco = await buscarModeloNoCatalogoEcoflow(perguntaOriginal, q, baseEco);

        if (fallbackEco.itensEcoflow.length) {
          const principal = fallbackEco.itensEcoflow[0].nome;
          caixaSugerida = principal;
          respondida = 0;
          podeEnsinarChapa = true;
          intencao = 'CAIXA_CHAPAS';
          resposta = pick([
            `Encontrei **${principal}** no catálogo do Ecoflow, mas ainda não há chapa vinculada a ele no Stockly. Clica no **?** ou no botão abaixo pra me ensinar qual chapa faz esse modelo!`,
            `Achei **${principal}** em \`itens_catalogo\` do Ecoflow, só falta vincular a chapa aqui no Stockly. Quer me ensinar agora pelo botão abaixo?`
          ]);
          tabela = {
            colunas: ['ID Ecoflow', 'Modelo no Catálogo (Ecoflow)'],
            linhas: fallbackEco.itensEcoflow.slice(0, 10).map(it => [String(it.id), it.nome])
          };
        } else {
          respondida = 0;
          resposta = pick([
            `Hmm, não peguei certinho o que você quis buscar${chamarNome}. Pode clicar em **Ensinar termo** abaixo se for um apelido da fábrica, ou tentar algo como *"Qual chapa faz a caixa MALETA GG?"*, *"Qual a medida da chapa C1?"* ou *"Como tá a operação hoje?"*.`,
            `Essa me pegou! Até tentei ler sua mente, mas o David ainda não instalou esse módulo. Clica em **Ensinar termo** abaixo ou me manda o nome do insumo, medida ou fornecedor.`,
            `Fiquei boiando nessa frase${chamarNome}... Se for gíria interna da produção, clica em **Ensinar termo** ali embaixo que eu aprendo na hora e ainda te agradeço!`
          ]);
        }
        }
      } else {
        const orderBySql = montarOrderByEstoque(ordenacaoEstoque);
        const [rows] = await stocklyPool.query(`
          SELECT v.*, ap.chapas_por_pallet_medio, ap.consumo_diario_medio, ap.lote_padrao_compra
          FROM vw_estoque_alertas v
          LEFT JOIN assistente_padroes ap ON ap.insumo_id = v.insumo_id
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY ${orderBySql}
          LIMIT 500
        `, params);

        if (!rows.length) {
          resposta = intencao === 'SEM_ESTOQUE'
            ? pick([
              `Boa notícia${chamarNome}: não temos nenhum item zerado para esse filtro!`,
              `Tudo abastecido por aqui — nenhum item sem estoque encontrado.`
            ])
            : intencao === 'COMPRAR'
              ? pick([
                `Tudo tranquilo no estoque! Nenhum item abaixo do mínimo pra repor agora.`,
                `Sem alertas de reposição no momento para esse filtro.`
              ])
              : pick([
                `Não achei nenhum item no estoque batendo com essa combinação de filtros.`,
                `Dei uma varrida no estoque e não encontrei registros com esses filtros.`
              ]);
        } else {
          const totalSaldo = rows.reduce((s, r) => s + Number(r.saldo_atual || 0), 0);
          const unUnicas = new Set(rows.map(r => r.unidade_estoque));
          const unUnica = unUnicas.size === 1 ? rows[0].unidade_estoque : '';
          const unLabel = unUnica ? `${unUnica}(s)` : 'unidade(s)';

          const linhasComChapasReais = rows.filter(
            r => r.categoria_slug === 'chapas' && r.qtd_chapas !== null && r.qtd_chapas !== undefined
          );
          const totalChapasReal = linhasComChapasReais.reduce((s, r) => s + Number(r.qtd_chapas || 0), 0);

          const totalChapasEst = rows.reduce((s, r) =>
            r.chapas_por_pallet_medio ? s + Number(r.saldo_atual || 0) * Number(r.chapas_por_pallet_medio) : s, 0
          );

          const filtrosTxt = [
            ...filtrosEstoque.labels,
            fornecedorMatch?.nome,
            categoriaMatch?.nome,
            medidaMatch?.direta,
            modeloMatch,
            materialMatch,
            ordenacaoEstoque.temOrdenacao ? ordenacaoEstoque.label : null
          ].filter(Boolean).join(' • ');

          if (intencao === 'SEM_ESTOQUE') {
            resposta = pick([
              `No momento temos **${rows.length} item(ns)** zerado(s)${filtrosTxt ? ` (${filtrosTxt})` : ''} precisando de atenção:`,
              `Achei **${rows.length} item(ns) sem estoque** aqui${chamarNome} — dá uma olhada:`
            ]);
          } else if (intencao === 'COMPRAR') {
            resposta = pick([
              `Hoje existem **${rows.length} item(ns)** pedindo reposição (somando **${fmtQtd(totalSaldo, unUnica)} ${unLabel}** em saldo):`,
              `Separei **${rows.length} alerta(s) de compra** que estão no mínimo ou zerados:`
            ]);
          } else {
            resposta = pick([
              `Dei uma checada${filtrosTxt ? ` em **${filtrosTxt}**` : ' no **Estoque Geral**'} e encontrei **${rows.length} registro(s)**, somando **${fmtQtd(totalSaldo, unUnica)} ${unLabel}**.`,
              `Aqui tá o retrato${filtrosTxt ? ` de **${filtrosTxt}**` : ' do **Estoque Geral**'}: **${rows.length} item(ns)** com total de **${fmtQtd(totalSaldo, unUnica)} ${unLabel}**.`,
              `Puxei **${rows.length} registro(s)**${filtrosTxt ? ` para **${filtrosTxt}**` : ' no geral'}, fechando **${fmtQtd(totalSaldo, unUnica)} ${unLabel}** no saldo.`
            ]);
          }

          if (linhasComChapasReais.length > 0) {
            resposta += pick([
              ` Em unidades individuais, constam **${totalChapasReal.toLocaleString('pt-BR')} chapas** cadastradas.`,
              ` Isso dá **${totalChapasReal.toLocaleString('pt-BR')} chapas** registradas no estoque.`
            ]);
          } else if (totalChapasEst > 0) {
            resposta += ` Pela média aprendida de chapas/pallet, fica perto de ~**${Math.round(totalChapasEst).toLocaleString('pt-BR')} chapas**.`;
          }
          if (rows.length > 20) {
            resposta += ` Mostrei os 20 primeiros aqui pra facilitar — se quiser tudo completo (${rows.length} itens), baixa em **Excel** ou **PDF** logo abaixo.`;
          }

          const statusFmt = (st) => st === 'SEM_ESTOQUE' ? 'Sem Estoque' : (st === 'COMPRAR' ? 'Comprar' : 'OK');
          const temChapasNaTabela = rows.some(r => r.categoria_slug === 'chapas');

          const campoGrupoKey = ordenacaoEstoque.agrupar ? ordenacaoEstoque.campoGrupo.key : null;
          const valorGrupoRow = (r) => {
            if (campoGrupoKey === 'material') return r.material === 'NA' ? 'Outros' : (r.material || 'Outros');
            if (campoGrupoKey === 'fornecedor') return r.fornecedor || 'Outros';
            if (campoGrupoKey === 'status') return statusFmt(r.estado_alerta);
            if (campoGrupoKey === 'categoria') return r.categoria || 'Outros';
            return null;
          };

          const montarLinhasPrevia = (lista, mapRow, numCols) => {
            const out = [];
            let grupoAnt = null;
            for (const r of lista) {
              if (campoGrupoKey) {
                const gAtual = valorGrupoRow(r);
                if (grupoAnt !== null && gAtual !== grupoAnt) {
                  out.push(Array(numCols).fill(''));
                }
                grupoAnt = gAtual;
              }
              out.push(mapRow(r));
            }
            return out;
          };

          tabela = temChapasNaTabela
            ? {
              colunas: ['Item / Medida', 'Fornecedor', 'Saldo', 'Mínimo', 'Chapas', 'Status'],
              linhas: montarLinhasPrevia(rows.slice(0, 20), r => [
                `${r.medida ? r.medida + ' ' : ''}${r.modelo}${r.material !== 'NA' ? ' (' + r.material + ')' : ''}`.trim(),
                r.fornecedor,
                `${fmtQtd(r.saldo_atual, r.unidade_estoque)} ${r.unidade_estoque}`,
                `${fmtQtd(r.estoque_minimo, r.unidade_estoque)} ${r.unidade_estoque}`,
                r.categoria_slug === 'chapas' && r.qtd_chapas !== null && r.qtd_chapas !== undefined
                  ? Number(r.qtd_chapas).toLocaleString('pt-BR')
                  : '-',
                statusFmt(r.estado_alerta)
              ], 6)
            }
            : {
              colunas: ['Item / Medida', 'Fornecedor', 'Saldo', 'Mínimo', 'Status'],
              linhas: montarLinhasPrevia(rows.slice(0, 20), r => [
                `${r.medida ? r.medida + ' ' : ''}${r.modelo}${r.material !== 'NA' ? ' (' + r.material + ')' : ''}`.trim(),
                r.fornecedor,
                `${fmtQtd(r.saldo_atual, r.unidade_estoque)} ${r.unidade_estoque}`,
                `${fmtQtd(r.estoque_minimo, r.unidade_estoque)} ${r.unidade_estoque}`,
                statusFmt(r.estado_alerta)
              ], 5)
            };

          relatorio = {
            titulo: filtrosTxt ? `Relatório de Estoque - ${filtrosTxt}` : 'Relatório Geral de Estoque',
            subtitulo: `Consulta: "${perguntaOriginal}"`,
            resumo: limparMarkdown(resposta),
            agrupar_por: ordenacaoEstoque.agrupar ? ordenacaoEstoque.campoGrupo.colunaRelatorio : null,
            colunas: ['Categoria', 'Material', 'Medida', 'Modelo', 'Fornecedor', 'Saldo Atual', 'QTD Chapas', 'Mínimo', 'Sug. Compra', 'Status'],
            linhas: rows.map(r => [
              r.categoria,
              r.material === 'NA' ? '-' : r.material,
              r.medida || '-',
              r.modelo,
              r.fornecedor,
              `${fmtQtd(r.saldo_atual, r.unidade_estoque)} ${r.unidade_estoque}`,
              r.categoria_slug === 'chapas' && r.qtd_chapas !== null && r.qtd_chapas !== undefined
                ? Number(r.qtd_chapas).toLocaleString('pt-BR')
                : '-',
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

    if (!entidades.chapa) entidades.chapa = chapaSugerida || entidades.modelo || null;
    if (!entidades.caixa && caixaSugerida) entidades.caixa = caixaSugerida;

    const tipoCorrecaoSugerido =
      intencao === 'MEDIDA_CHAPA'
        ? 'MEDIDA_CHAPA'
        : (['CAIXA_CHAPAS', 'QUANTAS_CHAPAS_CAIXA', 'CHAPA_CAIXAS'].includes(intencao)
          ? 'CHAPA_CAIXAS'
          : (respondida === 0 && !podeEnsinarChapa ? 'SINONIMO' : 'RESPOSTA_DIRETA'));

    return {
      intencao,
      entidades,
      resposta,
      tabela,
      imagens,
      fichas_facas: fichasFacas,
      relatorio,
      formato_solicitado: relatorio ? formatoSolicitado : null,
      acoes,
      respondida,
      pode_ensinar: respondida === 0 && !podeEnsinarChapa,
      pode_ensinar_chapa: podeEnsinarChapa,
      chapa_sugerida: chapaSugerida,
      encontrou_chapa: respondida === 1,
      pergunta_original: perguntaOriginal,
      contexto_ensino: {
        tipo_sugerido: tipoCorrecaoSugerido,
        chapa: chapaSugerida || entidades.modelo || '',
        caixa: caixaSugerida || extrairNomeCaixaFallback(perguntaOriginal) || '',
        medida: entidades.medida || '',
        aprendizado_id: aprendizadoUsado?.id || null
      }
    };
}

router.post('/chat', async (req, res) => {
  try {
    const perguntaOriginal = String(req.body.pergunta || '').trim();
    if (!perguntaOriginal) {
      return res.status(400).json({ error: 'Digite uma pergunta para o assistente.' });
    }

    const [[sinonimosDb], [fornecedores], [categorias], [insumos], ctxRecente] = await Promise.all([
      stocklyPool.query('SELECT id, termo_origem, termo_destino FROM assistente_sinonimos ORDER BY CHAR_LENGTH(termo_origem) DESC'),
      stocklyPool.query('SELECT id, nome FROM fornecedores WHERE ativo = 1'),
      stocklyPool.query('SELECT id, nome, slug FROM categorias_insumo WHERE ativo = 1'),
      stocklyPool.query('SELECT DISTINCT modelo FROM insumos WHERE ativo = 1'),
      buscarContextoRecente(req.user?.id, 15)
    ]);

    const metaShared = { sinonimosDb, fornecedores, categorias, insumos };
    const subPerguntas = dividirPerguntasCompostas(perguntaOriginal, fornecedores);

    let resultadoFinal;

    if (subPerguntas.length <= 1) {
      resultadoFinal = await executarConsultaUnicaChat({
        perguntaOriginal,
        user: req.user,
        metaShared,
        ctxRecente
      });
    } else {
      const r1 = await executarConsultaUnicaChat({
        perguntaOriginal: subPerguntas[0],
        user: req.user,
        metaShared,
        ctxRecente
      });

      const temEntidadeR1 = Boolean(
        r1.entidades?.faca ||
        r1.entidades?.facas_encontradas?.length ||
        r1.entidades?.chapa ||
        r1.entidades?.caixa ||
        r1.entidades?.modelo ||
        r1.entidades?.medida ||
        r1.entidades?.fornecedor ||
        r1.entidades?.categoria ||
        r1.entidades?.chapas_encontradas?.length
      );

      const ctxParaSegunda = temEntidadeR1
        ? { pergunta: subPerguntas[0], intencao: r1.intencao, entidades: r1.entidades }
        : ctxRecente;

      const r2 = await executarConsultaUnicaChat({
        perguntaOriginal: subPerguntas[1],
        user: req.user,
        metaShared,
        ctxRecente: ctxParaSegunda
      });

      const subRespostas = [
        { indice: 1, pergunta: subPerguntas[0], ...r1 },
        { indice: 2, pergunta: subPerguntas[1], ...r2 }
      ];

      const entidadesMescladas = {
        ...r1.entidades,
        ...Object.fromEntries(
          Object.entries(r2.entidades || {}).filter(([, v]) =>
            v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)
          )
        ),
        multi_pergunta: true
      };

      const respostaCombinada =
        `**1) ${subPerguntas[0]}**\n${r1.resposta}\n\n` +
        `**2) ${subPerguntas[1]}**\n${r2.resposta}`;

      resultadoFinal = {
        intencao: 'MULTI_PERGUNTA',
        entidades: entidadesMescladas,
        resposta: respostaCombinada,
        tabela: r1.tabela || r2.tabela || null,
        imagens: [...(r1.imagens || []), ...(r2.imagens || [])].slice(0, 6),
        fichas_facas: [...(r1.fichas_facas || []), ...(r2.fichas_facas || [])].slice(0, 12),
        relatorio: r1.relatorio || r2.relatorio || null,
        formato_solicitado: r1.formato_solicitado || r2.formato_solicitado || null,
        acoes: [...(r1.acoes || []), ...(r2.acoes || [])],
        respondida: (r1.respondida === 1 || r2.respondida === 1) ? 1 : 0,
        pode_ensinar: r1.pode_ensinar && r2.pode_ensinar,
        pode_ensinar_chapa: r1.pode_ensinar_chapa || r2.pode_ensinar_chapa,
        chapa_sugerida: r2.chapa_sugerida || r1.chapa_sugerida || null,
        encontrou_chapa: r1.encontrou_chapa || r2.encontrou_chapa,
        pergunta_original: perguntaOriginal,
        contexto_ensino: r2.respondida === 0 ? r2.contexto_ensino : r1.contexto_ensino,
        sub_respostas: subRespostas
      };
    }

    let chatLogId = null;
    try {
      const [logRes] = await stocklyPool.query(
        `INSERT INTO assistente_chat_logs
          (usuario_id, usuario_nome, pergunta, intencao, entidades_json, respondida,
           resposta_texto, resposta_tabela_json, resposta_acoes_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.user?.id || null,
          req.user?.nome || 'Equipe',
          perguntaOriginal,
          resultadoFinal.intencao,
          JSON.stringify(resultadoFinal.entidades),
          resultadoFinal.respondida,
          resultadoFinal.resposta,
          resultadoFinal.tabela ? JSON.stringify(resultadoFinal.tabela) : null,
          resultadoFinal.acoes?.length ? JSON.stringify(resultadoFinal.acoes) : null
        ]
      );
      chatLogId = logRes?.insertId || null;
    } catch (e) {
      console.warn('Aviso log chat:', e.message);
    }

    agendarTreinoLeila('chat', 4000);

    const debugLab = req.body?.modo_lab ? {
      intencao: resultadoFinal.intencao,
      eh_comparacao: resultadoFinal.intencao === 'COMPARATIVO',
      multi_pergunta: Boolean(resultadoFinal.entidades?.multi_pergunta),
      usou_contexto: Boolean(resultadoFinal.entidades?.usou_contexto),
      respondida: resultadoFinal.respondida === 1,
      entidades: resultadoFinal.entidades || {}
    } : undefined;

    res.json({
      chat_log_id: chatLogId,
      ...resultadoFinal,
      ...(debugLab ? { debug_lab: debugLab } : {})
    });
  } catch (err) {
    console.error('Erro no chat do assistente:', err);
    res.status(500).json({ error: 'Erro ao processar sua pergunta.' });
  }
});

// ==================== 6. GERADOR DE RELATÓRIOS (EXCEL E PDF) ====================
router.post('/relatorio', async (req, res) => {
  try {
    const { formato, titulo, subtitulo, resumo, colunas, linhas, agrupar_por = null } = req.body;
    if (!['excel', 'pdf'].includes(formato) || !Array.isArray(colunas) || !Array.isArray(linhas) || !linhas.length) {
      return res.status(400).json({ error: 'Dados insuficientes para gerar o relatório.' });
    }

    const agora = new Date();
    const dataFmt = agora.toLocaleString('pt-BR');
    const stamp = agora.toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const tituloLimpo = titulo || 'Relatório Stockly';
    const geradoPor = req.user?.nome || 'Usuário Stockly';

    // Agrupamento opcional (ex.: Material, Fornecedor, Status, Categoria)
    const idxGrupo = agrupar_por
      ? colunas.findIndex(c => normalizar(c) === normalizar(agrupar_por))
      : -1;

    const grupos = [];
    if (idxGrupo >= 0) {
      const mapaGrupos = new Map();
      for (const linha of linhas) {
        const val = String(linha[idxGrupo] ?? '').trim();
        const nomeGrupo = !val || val === '-' ? 'Outros' : val;
        if (!mapaGrupos.has(nomeGrupo)) {
          const g = { nome: nomeGrupo, linhas: [] };
          mapaGrupos.set(nomeGrupo, g);
          grupos.push(g);
        }
        mapaGrupos.get(nomeGrupo).linhas.push(linha);
      }
    }
    const temGruposSeparados = grupos.length >= 2;

    // ---------- EXCEL (.xlsx) ----------
    if (formato === 'excel') {
      const wb = new ExcelJS.Workbook();
      wb.creator = 'Stockly';
      wb.created = agora;

      const preencherAbaExcel = (nomeAba, tituloAba, resumoAba, linhasAba, gruposAba = null) => {
        const ws = wb.addWorksheet(nomeAba, {
          views: [{ state: 'frozen', ySplit: 5 }]
        });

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
        cMeta.value = `${subtitulo ? subtitulo + '  •  ' : ''}Gerado em ${dataFmt} por ${geradoPor}`;
        cMeta.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF475569' } };
        cMeta.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
        cMeta.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        ws.getRow(2).height = 20;

        ws.mergeCells(3, 1, 3, totalCols);
        const cRes = ws.getCell(3, 1);
        cRes.value = limparMarkdown(resumoAba || `Total de registros: ${linhasAba.length}`);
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

        const escreverLinhaDados = (row, linha, isZebra) => {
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
        };

        let rowNum = 6;
        if (Array.isArray(gruposAba) && gruposAba.length >= 2) {
          gruposAba.forEach((g, gIdx) => {
            if (gIdx > 0) {
              // Linha em branco limpa para separar visualmente os grupos
              const sepRow = ws.getRow(rowNum++);
              sepRow.height = 16;
              for (let c = 1; c <= totalCols; c++) {
                const cell = sepRow.getCell(c);
                cell.value = null;
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
                cell.border = {};
              }
            }
            g.linhas.forEach((linha, rIdx) => {
              escreverLinhaDados(ws.getRow(rowNum++), linha, rIdx % 2 === 1);
            });
          });
        } else {
          linhasAba.forEach((linha, rIdx) => {
            escreverLinhaDados(ws.getRow(rowNum++), linha, rIdx % 2 === 1);
          });
        }

        ws.columns.forEach((column, idx) => {
          const maxLen = Math.max(
            String(colunas[idx] || '').length,
            ...linhasAba.map(l => String(l[idx] ?? '').length)
          );
          column.width = Math.min(42, Math.max(12, maxLen + 4));
        });

        ws.autoFilter = {
          from: { row: 5, column: 1 },
          to: { row: Math.max(5, rowNum - 1), column: totalCols }
        };
      };

      // Aba principal com linha em branco separando os grupos quando organizado por Material/Fornecedor/Status/Categoria
      preencherAbaExcel(
        temGruposSeparados ? 'Geral' : 'Relatório',
        tituloLimpo,
        resumo || `Total de registros: ${linhas.length}`,
        linhas,
        temGruposSeparados ? grupos : null
      );

      // Quando separado por Material, Fornecedor, Status ou Categoria, gera também 1 aba por grupo
      if (temGruposSeparados) {
        const nomesUsados = new Set(['geral', 'relatorio']);
        const nomeAbaSeguro = (raw) => {
          let base = String(raw || 'Outros')
            .replace(/[:\\/?*[\]]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim() || 'Outros';
          base = base.slice(0, 28);
          let cand = base;
          let seq = 2;
          while (nomesUsados.has(normalizar(cand))) {
            cand = `${base.slice(0, 25)} ${seq++}`;
          }
          nomesUsados.add(normalizar(cand));
          return cand;
        };

        for (const g of grupos) {
          preencherAbaExcel(
            nomeAbaSeguro(g.nome),
            `${tituloLimpo} — ${agrupar_por}: ${g.nome}`,
            `${agrupar_por}: ${g.nome}  •  ${g.linhas.length} registro(s)`,
            g.linhas
          );
        }
      }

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

    const desenharLinhasPdf = (listaLinhas) => {
      listaLinhas.forEach((linha, rIdx) => {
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
    };

    if (temGruposSeparados) {
      for (const g of grupos) {
        if (y + 62 > bottomLimit) {
          doc.addPage();
          y = 36;
        }
        doc.rect(margin, y, usableW, 20).fill('#E2E8F0');
        doc.rect(margin, y, 4, 20).fill('#10B981');
        doc.fillColor('#0B2545').font('Helvetica-Bold').fontSize(8.5)
          .text(
            limparParaPdf(`${String(agrupar_por).toUpperCase()}: ${g.nome}  (${g.linhas.length} ${g.linhas.length === 1 ? 'registro' : 'registros'})`),
            margin + 10,
            y + 6,
            { width: usableW - 16 }
          );
        y += 22;
        desenharHeaderTabela();
        desenharLinhasPdf(g.linhas);
        y += 18;
      }
    } else {
      desenharHeaderTabela();
      desenharLinhasPdf(linhas);
    }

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

// ==================== 7. DISPARAR APRENDIZADO EM PYTHON (MANUAL / STATUS) ====================
router.get('/treinar/status', (req, res) => {
  res.json(getStatusTreino());
});

router.post('/treinar', async (req, res) => {
  try {
    const resultado = await executarTreinoAgora('manual');
    res.json(resultado);
  } catch (err) {
    console.error('Erro script Python:', err.message);
    res.status(500).json({ error: 'Falha ao executar aprendizado em Python.' });
  }
});

router.use('/lab', require('./leilaLab'));

module.exports = router;