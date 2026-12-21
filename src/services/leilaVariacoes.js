const PALAVRAS_MINUSCULAS_INICIO = new Set([
  'a', 'as', 'o', 'os', 'um', 'uma', 'uns', 'umas',
  'esse', 'essa', 'esses', 'essas', 'este', 'esta', 'estes', 'estas',
  'isso', 'isto', 'ele', 'ela', 'eles', 'elas',
  'sim', 'nao', 'não', 'hoje', 'atualmente', 'normalmente', 'geralmente',
  'sempre', 'nunca', 'aqui', 'para', 'pra', 'com', 'sem', 'no', 'na', 'nos', 'nas',
  'em', 'por', 'pelo', 'pela', 'de', 'do', 'da', 'dos', 'das',
  'sao', 'são', 'eh', 'é', 'tem', 'temos', 'existe', 'existem', 'fica', 'ficam',
  'usa', 'usam', 'utiliza', 'utilizam', 'faz', 'fazem', 'mede', 'medem',
  'custa', 'custam', 'leva', 'levam', 'precisa', 'precisam', 'serve', 'servem',
  'funciona', 'funcionam', 'trabalha', 'trabalham', 'depende', 'vai', 'vao', 'vão',
  'pode', 'podem', 'deve', 'devem', 'quando', 'caso', 'se', 'toda', 'todo', 'todos', 'todas'
]);

const INTENCOES_CONVERSACIONAIS = new Set([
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
]);

const RX_PREFIXO_CONSULTA = /^(?:Pelo que aprendi(?: com a equipe| por aqui)?|Anotado (?:aqui no meu cadastro|na minha mem[oó]ria|no meu radar de compras|na minha base de regras|na agenda do Stockly)|Conferi (?:aqui e [eé] o seguinte|na minha base e [eé] o seguinte|a data registrada)|Sobre (?:isso|esse fornecedor|essa data|\*\*)|Pelo que t[aá] (?:registrado|salvo)|De acordo com|Na opera[cç][aã]o,|Pelo nosso padr[aã]o|Falando nisso|Aqui no time funciona assim|Pela regra que aprendi|No padr[aã]o da opera[cç][aã]o|Seguindo o combinado|[EÉ] assim que a gente trabalha|Pelo cronograma salvo|Pelo que tenho (?:marcado|registrado)|Pelo hist[oó]rico que tenho salvo|Fazendo esse comparativo|Colocando lado a lado|Comparando os dois pontos|Na pr[aá]tica)[:\s—-]+/i;

const ultimoIndiceUsado = new Map();

function normalizarTxt(txt = '') {
  return String(txt || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function capitalizarPrimeira(txt = '') {
  const s = String(txt || '').trim();
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function ajustarPontoFinal(txt = '') {
  const s = String(txt || '').trim();
  if (!s) return '';
  return /[.!?…]$/.test(s) ? s : `${s}.`;
}

function prepararAposVirgula(txt = '') {
  const s = ajustarPontoFinal(txt);
  if (!s) return '';
  const m = s.match(/^(\*\*|\*)?([A-Za-zÀ-ÿ]+)([\s\S]*)$/);
  if (m) {
    const prefix = m[1] || '';
    const word = m[2];
    const rest = m[3];
    const ehSigla = word.length > 1 && word === word.toUpperCase();
    if (PALAVRAS_MINUSCULAS_INICIO.has(word.toLowerCase()) && !ehSigla) {
      return `${prefix}${word.toLowerCase()}${rest}`;
    }
  }
  return s;
}

function deduplicarVariacoes(lista = [], limite = 8) {
  const vistas = new Set();
  const out = [];
  for (const item of lista) {
    const limpo = String(item || '').trim();
    if (!limpo) continue;
    const chave = limpo.toLowerCase().replace(/\s+/g, ' ');
    if (vistas.has(chave)) continue;
    vistas.add(chave);
    out.push(limpo);
    if (out.length >= limite) break;
  }
  return out;
}

function ehTextoConversacional({ pergunta = '', respostaBase = '', intencao = null, classe = null } = {}) {
  const classeUp = String(classe || '').toUpperCase();
  const intUp = String(intencao || '').toUpperCase();
  if (['CONVERSA', 'SAUDACAO', 'SOCIAL'].includes(classeUp)) return true;
  if (INTENCOES_CONVERSACIONAIS.has(intUp)) return true;

  const rNorm = normalizarTxt(respostaBase);
  const pNorm = normalizarTxt(pergunta).replace(/[!?.,;:]+/g, ' ').replace(/\s+/g, ' ').trim();

  // Resposta começa com cumprimento, despedida, agradecimento ou fala casual
  if (/^(ola|oi|opa|e\s*ai|eai|fala|salve|hey|bom\s+dia|boa\s+tarde|boa\s+noite|tudo\s+(?:bem|bom|certo)|prazer|por\s+nada|imagina|disponha|tchau|xau|ate\s+(?:logo|mais|amanha)|relaxa|tranquilo|desculp[ae]|obrigad[oa]|valeu)\b/.test(rNorm)) {
    return true;
  }

  // Pergunta puramente conversacional (sem termos de estoque/produtos)
  if (
    pNorm &&
    !/\b(estoque|chapa|faca|caixa|pedido|fornecedor|pallet|relatorio|medida|saldo|minimo|insumo)\b/.test(pNorm) &&
    /^(?:oi|ola|opa|e\s*ai|eai|fala|salve|hey|bom\s+dia|boa\s+tarde|boa\s+noite|tudo\s+bem|tudo\s+bom|tudo\s+certo|como\s+vai|como\s+(?:voce|vc)\s+(?:esta|ta)|obrigad[oa]|obg|valeu|vlw|tchau|xau|ate\s+(?:logo|mais|amanha)|desculp[ae]|foi\s+mal|blz|beleza)(?:\s+(?:leila|amiga|tudo\s+bem|tudo\s+bom|tudo\s+certo|como\s+vai|demais|mesmo))?$/.test(pNorm)
  ) {
    return true;
  }

  return false;
}

function gerarVariacoesConversacionais(respostaBase = '', manuais = []) {
  const base = String(respostaBase || '').trim();
  const candidatas = [];
  if (base) candidatas.push(base);
  manuais.forEach(m => candidatas.push(String(m || '').trim()));

  if (!base) return deduplicarVariacoes(candidatas, 8);

  // 1. Variações naturais de abertura (saudação)
  const aberturas = [base];
  const mOlaTurno = base.match(/^Ol[aá],?\s+(bom\s+dia|boa\s+tarde|boa\s+noite)([\s\S]*)$/i);
  const mOiTurno = base.match(/^Oi,?\s+(bom\s+dia|boa\s+tarde|boa\s+noite)([\s\S]*)$/i);
  const mTurnoSolo = base.match(/^(bom\s+dia|boa\s+tarde|boa\s+noite)([\s\S]*)$/i);

  if (mOlaTurno) {
    const turno = mOlaTurno[1].toLowerCase();
    const resto = mOlaTurno[2];
    aberturas.push(`${capitalizarPrimeira(turno)}${resto}`);
    aberturas.push(`Oi, ${turno}${resto}`);
  } else if (mOiTurno) {
    const turno = mOiTurno[1].toLowerCase();
    const resto = mOiTurno[2];
    aberturas.push(`${capitalizarPrimeira(turno)}${resto}`);
    aberturas.push(`Olá, ${turno}${resto}`);
  } else if (mTurnoSolo) {
    const turno = mTurnoSolo[1].toLowerCase();
    const resto = mTurnoSolo[2];
    aberturas.push(`Olá, ${turno}${resto}`);
    aberturas.push(`Oi, ${turno}${resto}`);
  } else if (/^Ol[aá]\b/i.test(base)) {
    aberturas.push(base.replace(/^Ol[aá]\b/i, 'Oi'));
  } else if (/^Oi\b/i.test(base)) {
    aberturas.push(base.replace(/^Oi\b/i, 'Olá'));
  } else if (/^Por nada\b/i.test(base)) {
    aberturas.push(base.replace(/^Por nada\b/i, 'Imagina'));
    aberturas.push(base.replace(/^Por nada\b/i, 'Disponha'));
  } else if (/^Imagina\b/i.test(base)) {
    aberturas.push(base.replace(/^Imagina\b/i, 'Por nada'));
    aberturas.push(base.replace(/^Imagina\b/i, 'Disponha'));
  }

  // 2. Variações naturais de "Tudo bem?" e "Como posso te ajudar?"
  for (const txt of aberturas) {
    candidatas.push(txt);

    if (/\bTudo bem\?/i.test(txt)) {
      candidatas.push(txt.replace(/\bTudo bem\?/i, 'Tudo certo?'));
      candidatas.push(txt.replace(/\bTudo bem\?/i, 'Tudo certo por aí?'));
    }

    if (/\bComo posso te ajudar\?/i.test(txt)) {
      candidatas.push(txt.replace(/\bComo posso te ajudar\?/i, 'Em que posso te ajudar?'));
      candidatas.push(txt.replace(/\bComo posso te ajudar\?/i, 'No que posso te ajudar hoje?'));
    } else if (/\bEm que posso te ajudar\?/i.test(txt)) {
      candidatas.push(txt.replace(/\bEm que posso te ajudar\?/i, 'Como posso te ajudar?'));
      candidatas.push(txt.replace(/\bEm que posso te ajudar\?/i, 'No que posso te ajudar hoje?'));
    }
  }

  return deduplicarVariacoes(candidatas, 6);
}

function gerarVariacoesResposta({
  pergunta = '',
  intencao = null,
  respostaBase = '',
  classe = null,
  subtipo = null,
  tipoDado = 'TEXT',
  valorTipado = null,
  entidadeNome = null,
  ehComparacao = false,
  variacoesManuais = []
} = {}) {
  const manuais = Array.isArray(variacoesManuais)
    ? variacoesManuais.map(v => String(v || '').trim()).filter(Boolean)
    : String(variacoesManuais || '')
        .split(/\n+/)
        .map(v => v.trim())
        .filter(Boolean);

  // Interações sociais/conversacionais: nunca aplicar prefixos de consulta de dados
  if (!ehComparacao && ehTextoConversacional({ pergunta, respostaBase, intencao, classe })) {
    return gerarVariacoesConversacionais(respostaBase, manuais);
  }

  const base = ajustarPontoFinal(respostaBase);
  if (!base && !manuais.length) return [];

  const candidatas = [];
  if (base) candidatas.push(base);
  manuais.forEach(m => candidatas.push(ajustarPontoFinal(m)));

  if (base) {
    const temQuebra = base.includes('\n');
    const sep = temQuebra ? '\n' : ' ';
    const aposVirg = temQuebra ? base : prepararAposVirgula(base);
    const classeUp = String(classe || '').toUpperCase();
    const tipoUp = String(tipoDado || 'TEXT').toUpperCase();

    if (ehComparacao) {
      candidatas.push(
        `Fazendo esse comparativo:${sep}${base}`,
        `Colocando lado a lado, funciona assim:${sep}${base}`,
        `Pelo que tenho registrado pra essa comparação:${sep}${base}`,
        `Comparando os dois pontos:${sep}${base}`,
        temQuebra ? `Na prática:\n${base}` : `Na prática, ${aposVirg}`
      );
    } else if (classeUp === 'PESSOA') {
      candidatas.push(
        `Pelo que aprendi com a equipe:${sep}${base}`,
        `Anotado aqui no meu cadastro:${sep}${base}`,
        temQuebra ? `Falando nisso:\n${base}` : `Falando nisso — ${aposVirg}`,
        `Aqui no time funciona assim:${sep}${base}`,
        `${base} Se precisar de mais algum detalhe, é só chamar.`
      );
    } else if (['CHAPA', 'FACA', 'ITEM'].includes(classeUp)) {
      candidatas.push(
        `Pelo que tá registrado aqui:${sep}${base}`,
        `Conferi na minha base e é o seguinte:${sep}${base}`,
        `De acordo com o que aprendi:${sep}${base}`,
        temQuebra ? `Na operação:\n${base}` : `Na operação, ${aposVirg}`,
        `Pelo nosso padrão atual:${sep}${base}`
      );
    } else if (classeUp === 'FORNECEDOR') {
      candidatas.push(
        `Sobre esse fornecedor:${sep}${base}`,
        `Pelo histórico que tenho salvo aqui:${sep}${base}`,
        `Anotado no meu radar de compras:${sep}${base}`,
        `De acordo com as referências daqui:${sep}${base}`,
        `${base} Qualquer mudança nisso, pode me avisar.`
      );
    } else if (classeUp === 'REGRA') {
      candidatas.push(
        `Pela regra que aprendi aqui:${sep}${base}`,
        `No padrão da operação funciona assim:${sep}${base}`,
        `Anotado na minha base de regras:${sep}${base}`,
        `Seguindo o combinado por aqui:${sep}${base}`,
        `É assim que a gente trabalha:${sep}${base}`
      );
    } else if (tipoUp === 'DATE') {
      candidatas.push(
        `Pelo cronograma salvo aqui:${sep}${base}`,
        `Conferi a data registrada:${sep}${base}`,
        `Anotado na agenda do Stockly:${sep}${base}`,
        `Sobre essa data:${sep}${base}`,
        `Pelo que tenho marcado aqui:${sep}${base}`
      );
    } else {
      candidatas.push(
        `Pelo que aprendi por aqui:${sep}${base}`,
        `Anotado na minha memória:${sep}${base}`,
        `Conferi aqui e é o seguinte:${sep}${base}`,
        temQuebra ? `Sobre isso:\n${base}` : `Sobre isso — ${aposVirg}`,
        `Pelo que tá salvo na minha base:${sep}${base}`
      );
    }

    if (entidadeNome && subtipo && !base.toLowerCase().includes(String(subtipo).toLowerCase())) {
      candidatas.push(`Sobre **${entidadeNome}** (${subtipo}):${sep}${base}`);
    }
    if (valorTipado && tipoUp === 'DATE' && !base.includes(String(valorTipado))) {
      candidatas.push(`Pelo registro salvo (${valorTipado}):${sep}${base}`);
    }
  }

  return deduplicarVariacoes(candidatas, 8);
}

// Limpa variações antigas com prefixos de consulta em regras conversacionais já salvas no banco
function resolverVariacoesParaUso({
  variacoesSalvas = [],
  pergunta = '',
  intencao = null,
  respostaBase = '',
  classe = null,
  subtipo = null,
  tipoDado = 'TEXT',
  valorTipado = null,
  entidadeNome = null,
  ehComparacao = false
} = {}) {
  const salvas = Array.isArray(variacoesSalvas)
    ? variacoesSalvas.map(v => String(v || '').trim()).filter(Boolean)
    : [];

  const conversacional = !ehComparacao && ehTextoConversacional({ pergunta, respostaBase, intencao, classe });

  if (salvas.length) {
    if (!conversacional) return salvas;

    const limpas = salvas.filter(v => !RX_PREFIXO_CONSULTA.test(v));
    // Se alguma variação antiga tinha prefixo artificial, regenera no formato conversacional limpo
    if (limpas.length === salvas.length) return limpas;
    return gerarVariacoesConversacionais(respostaBase, limpas);
  }

  return gerarVariacoesResposta({
    pergunta,
    intencao,
    respostaBase,
    classe,
    subtipo,
    tipoDado,
    valorTipado,
    entidadeNome,
    ehComparacao
  });
}

function gerarVariacoesEntidade({
  nome = '',
  classeLbl = 'Item',
  subtipo = '',
  tipoDado = 'TEXT',
  valorFmt = '-',
  descricao = '',
  resumoAssocs = []
} = {}) {
  const subLbl = subtipo ? ` (${subtipo})` : '';
  const descLimpa = ajustarPontoFinal(descricao);
  const temValor = valorFmt && valorFmt !== '-';
  const blocoAssocs = resumoAssocs.length ? `\n• **Associações:** ${resumoAssocs.join(' | ')}` : '';

  const incluirValorExtra = (txt) => {
    if (!temValor) return '';
    if (txt.toLowerCase().includes(String(valorFmt).toLowerCase())) return '';
    return `\n• **Referência (${tipoDado}):** ${valorFmt}`;
  };

  let opcoes = [];

  if (descLimpa) {
    const extraVal = incluirValorExtra(descLimpa);
    opcoes = [
      `**${nome}** *(${classeLbl}${subLbl})*: ${descLimpa}${extraVal}${blocoAssocs}`,
      `Sobre **${nome}** (${classeLbl}${subLbl}) — pelo que aprendi aqui: ${descLimpa}${extraVal}${blocoAssocs}`,
      `Conferi aqui no meu cadastro de **${classeLbl}**: **${nome}** — ${descLimpa}${extraVal}${blocoAssocs}`,
      `Pelo que tá salvo sobre **${nome}**${subLbl}: ${descLimpa}${extraVal}${blocoAssocs}`,
      `Aqui tá o que tenho registrado de **${nome}**: ${descLimpa}${extraVal}${blocoAssocs}`
    ];
  } else {
    opcoes = [
      `**${nome}** está cadastrada como **${classeLbl}${subLbl}**${temValor ? ` — valor: **${valorFmt}**` : ''}.${blocoAssocs}`,
      `No meu cadastro, **${nome}** entra como **${classeLbl}${subLbl}**${temValor ? ` (${valorFmt})` : ''}.${blocoAssocs}`,
      `Conferi aqui: **${nome}** é do tipo **${classeLbl}${subLbl}**${temValor ? `, com referência **${valorFmt}**` : ''}.${blocoAssocs}`,
      `Tenho **${nome}** registrada como **${classeLbl}${subLbl}**${temValor ? ` — **${valorFmt}**` : ''}.${blocoAssocs}`
    ];
  }

  return deduplicarVariacoes(opcoes, 6);
}

function escolherVariacaoSemRepetir(chave, variacoes = [], userId = 'global') {
  const lista = Array.isArray(variacoes) ? variacoes.filter(Boolean) : [];
  if (!lista.length) return '';
  if (lista.length === 1) return lista[0];

  const keyMap = `${userId || 'global'}:${chave}`;
  const ultimo = ultimoIndiceUsado.get(keyMap);

  let idx = Math.floor(Math.random() * lista.length);
  if (ultimo !== undefined && idx === ultimo) {
    idx = (idx + 1 + Math.floor(Math.random() * (lista.length - 1))) % lista.length;
  }

  if (ultimoIndiceUsado.size > 1500) {
    ultimoIndiceUsado.clear();
  }
  ultimoIndiceUsado.set(keyMap, idx);

  return lista[idx];
}

module.exports = {
  ehTextoConversacional,
  gerarVariacoesResposta,
  resolverVariacoesParaUso,
  gerarVariacoesEntidade,
  escolherVariacaoSemRepetir
};