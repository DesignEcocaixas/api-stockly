const express = require('express');
const { stocklyPool, ecoflowPool } = require('../config/db');
const { agendarTreinoLeila } = require('../services/leilaTrainer');
const { gerarVariacoesResposta, gerarVariacoesEntidade } = require('../services/leilaVariacoes');

const router = express.Router();

const CLASSES_VALIDAS = new Set([
  'PESSOA', 'ITEM', 'CHAPA', 'FACA', 'FORNECEDOR', 'CATEGORIA', 'CONCEITO', 'REGRA'
]);

const TIPOS_DADO_VALIDOS = new Set(['TEXT', 'DATE', 'SELECT', 'NUMBER']);

const RELACOES_VALIDAS = new Set([
  'USA', 'PRODUZ', 'PERTENCE_A', 'FORNECE', 'EQUIVALE_A',
  'COMPARAVEL_COM', 'RESPONSAVEL_POR', 'CRIOU', 'RELACIONADO_A'
]);

const normalizar = (txt = '') =>
  String(txt || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

const normKey = (txt = '') =>
  normalizar(txt)
    .replace(/[?!.,;:()[\]{}"'`´~^]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const parseJsonSafe = (val, fallback = null) => {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return fallback; }
};

const splitLista = (str = '') =>
  Array.from(
    new Set(
      String(str || '')
        .split(/[,;\n]+/)
        .map(s => s.trim())
        .filter(Boolean)
    )
  );

const isTipoAdmin = (valor) => {
  const s = normalizar(valor);
  return ['admin', 'administrador', 'superadmin', 'super_admin', 'master', 'root'].includes(s);
};

async function verificarAdminEcoflow(user) {
  if (!user) return { isAdmin: false, tipo_usuario: null };

  // 1. Checa direto no banco do Ecoflow (fonte oficial de verdade)
  try {
    let row = null;
    if (user.id) {
      const [[r]] = await ecoflowPool.query(
        'SELECT id, nome, tipo_usuario FROM usuarios WHERE id = ? LIMIT 1',
        [user.id]
      );
      row = r || null;
    }
    if (!row && user.email) {
      const [[r]] = await ecoflowPool.query(
        'SELECT id, nome, tipo_usuario FROM usuarios WHERE email = ? LIMIT 1',
        [user.email]
      );
      row = r || null;
    }
    if (!row && user.nome) {
      const [[r]] = await ecoflowPool.query(
        'SELECT id, nome, tipo_usuario FROM usuarios WHERE nome = ? LIMIT 1',
        [user.nome]
      );
      row = r || null;
    }

    if (row) {
      return {
        isAdmin: isTipoAdmin(row.tipo_usuario),
        tipo_usuario: row.tipo_usuario || null
      };
    }
  } catch (err) {
    console.warn('LeilaLab: aviso ao verificar tipo_usuario no Ecoflow:', err.message);
  }

  // 2. Fallback para claim já presente no JWT
  const tipoJwt = user.tipo_usuario || user.role || user.tipo || user.perfil || null;
  return { isAdmin: isTipoAdmin(tipoJwt), tipo_usuario: tipoJwt };
}

async function requireAdminEcoflow(req, res, next) {
  const check = await verificarAdminEcoflow(req.user);
  if (!check.isAdmin) {
    return res.status(403).json({
      error: 'Acesso restrito: apenas usuários do tipo admin no Ecoflow podem acessar o Laboratório da Leila.'
    });
  }
  req.ecoflowTipoUsuario = check.tipo_usuario;
  next();
}

// ==================== 1. VERIFICAR ACESSO (LIBERADO PARA AUTH NORMAL) ====================
router.get('/acesso', async (req, res) => {
  try {
    const check = await verificarAdminEcoflow(req.user);
    res.json({
      is_admin: check.isAdmin,
      tipo_usuario: check.tipo_usuario
    });
  } catch (err) {
    console.error('Erro verificar acesso lab:', err);
    res.json({ is_admin: false, tipo_usuario: null });
  }
});

// Daqui para baixo, todas as rotas exigem admin do Ecoflow
router.use(requireAdminEcoflow);

// ==================== 2. RESUMO / KPIs DO LABORATÓRIO ====================
router.get('/resumo', async (req, res) => {
  try {
    const [[[ent]], [[assoc]], [[regras]], [[sin]], [[pend]]] = await Promise.all([
      stocklyPool.query('SELECT COUNT(*) AS total FROM assistente_entidades WHERE ativo = 1'),
      stocklyPool.query('SELECT COUNT(*) AS total FROM assistente_associacoes'),
      stocklyPool.query('SELECT COUNT(*) AS total FROM assistente_aprendizado WHERE ativo = 1'),
      stocklyPool.query('SELECT COUNT(*) AS total FROM assistente_sinonimos'),
      stocklyPool.query('SELECT COUNT(*) AS total FROM assistente_chat_logs WHERE respondida = 0')
    ]);

    res.json({
      entidades: Number(ent?.total || 0),
      associacoes: Number(assoc?.total || 0),
      regras: Number(regras?.total || 0),
      sinonimos: Number(sin?.total || 0),
      pendencias: Number(pend?.total || 0)
    });
  } catch (err) {
    console.error('Erro resumo lab:', err);
    res.status(500).json({ error: 'Erro ao carregar resumo do laboratório.' });
  }
});

// ==================== 3. CRUD DE ENTIDADES & TIPAGEM ====================
router.get('/entidades', async (req, res) => {
  try {
    const classe = req.query.classe ? String(req.query.classe).toUpperCase() : '';
    const tipoDado = req.query.tipo_dado ? String(req.query.tipo_dado).toUpperCase() : '';
    const busca = req.query.busca ? normalizar(req.query.busca) : '';

    const where = ['e.ativo = 1'];
    const params = [];
    if (classe && CLASSES_VALIDAS.has(classe)) {
      where.push('e.classe = ?');
      params.push(classe);
    }
    if (tipoDado && TIPOS_DADO_VALIDOS.has(tipoDado)) {
      where.push('e.tipo_dado = ?');
      params.push(tipoDado);
    }

    const [rows] = await stocklyPool.query(`
      SELECT e.*,
        (SELECT COUNT(*) FROM assistente_associacoes a
         WHERE a.entidade_origem_id = e.id OR a.entidade_destino_id = e.id) AS total_associacoes
      FROM assistente_entidades e
      WHERE ${where.join(' AND ')}
      ORDER BY e.atualizado_em DESC, e.nome ASC
    `, params);

    let lista = rows.map(r => ({
      ...r,
      opcoes_select: parseJsonSafe(r.opcoes_select_json, []),
      atributos: parseJsonSafe(r.atributos_json, {})
    }));

    if (busca) {
      lista = lista.filter(e =>
        normalizar(`${e.nome} ${e.subtipo || ''} ${e.apelidos || ''} ${e.descricao || ''} ${e.valor_padrao || ''}`)
          .includes(busca)
      );
    }

    res.json(lista);
  } catch (err) {
    console.error('Erro listar entidades lab:', err);
    res.status(500).json({ error: 'Erro ao listar entidades.' });
  }
});

async function salvarEntidadeDb(conn, payload, userNome) {
  const id = payload.id ? Number(payload.id) : null;
  const nome = String(payload.nome || '').trim().slice(0, 140);
  const nomeNorm = normKey(nome);
  const classe = CLASSES_VALIDAS.has(String(payload.classe || '').toUpperCase())
    ? String(payload.classe).toUpperCase()
    : 'ITEM';
  const subtipo = String(payload.subtipo || '').trim().slice(0, 80) || null;
  const tipoDado = TIPOS_DADO_VALIDOS.has(String(payload.tipo_dado || '').toUpperCase())
    ? String(payload.tipo_dado).toUpperCase()
    : 'TEXT';

  const opcoesSelect = tipoDado === 'SELECT'
    ? (Array.isArray(payload.opcoes_select) ? payload.opcoes_select : splitLista(payload.opcoes_select))
    : [];
  const valorPadrao = String(payload.valor_padrao ?? '').trim().slice(0, 255) || null;
  const apelidosLista = splitLista(payload.apelidos || '');
  const apelidosStr = apelidosLista.length ? apelidosLista.join(', ').slice(0, 255) : null;
  const descricao = String(payload.descricao || '').trim() || null;
  const ehComparavel = payload.eh_comparavel === false || payload.eh_comparavel === 0 ? 0 : 1;
  const atributosBase = payload.atributos && typeof payload.atributos === 'object' ? { ...payload.atributos } : {};
  if (descricao || valorPadrao) {
    atributosBase.variacoes_resposta = gerarVariacoesEntidade({
      nome,
      classeLbl: classe.charAt(0) + classe.slice(1).toLowerCase(),
      subtipo: subtipo || '',
      tipoDado,
      valorFmt: valorPadrao || '-',
      descricao: descricao || ''
    });
  }
  const atributos = Object.keys(atributosBase).length ? atributosBase : null;

  if (!nome || !nomeNorm) {
    throw new Error('Informe o nome da entidade.');
  }

  let entidadeId = id;

  if (entidadeId) {
    await conn.query(`
      UPDATE assistente_entidades
      SET nome = ?, nome_normalizado = ?, classe = ?, subtipo = ?, tipo_dado = ?,
          opcoes_select_json = ?, valor_padrao = ?, apelidos = ?, descricao = ?,
          eh_comparavel = ?, atributos_json = ?, ativo = 1
      WHERE id = ?
    `, [
      nome, nomeNorm, classe, subtipo, tipoDado,
      opcoesSelect.length ? JSON.stringify(opcoesSelect) : null,
      valorPadrao, apelidosStr, descricao, ehComparavel,
      atributos ? JSON.stringify(atributos) : null,
      entidadeId
    ]);
  } else {
    const [resIns] = await conn.query(`
      INSERT INTO assistente_entidades
        (nome, nome_normalizado, classe, subtipo, tipo_dado, opcoes_select_json,
         valor_padrao, apelidos, descricao, eh_comparavel, atributos_json, criado_por_nome, ativo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON DUPLICATE KEY UPDATE
        id = LAST_INSERT_ID(id),
        nome = VALUES(nome),
        subtipo = COALESCE(VALUES(subtipo), subtipo),
        tipo_dado = VALUES(tipo_dado),
        opcoes_select_json = COALESCE(VALUES(opcoes_select_json), opcoes_select_json),
        valor_padrao = COALESCE(VALUES(valor_padrao), valor_padrao),
        apelidos = COALESCE(VALUES(apelidos), apelidos),
        descricao = COALESCE(VALUES(descricao), descricao),
        eh_comparavel = VALUES(eh_comparavel),
        atributos_json = COALESCE(VALUES(atributos_json), atributos_json),
        ativo = 1
    `, [
      nome, nomeNorm, classe, subtipo, tipoDado,
      opcoesSelect.length ? JSON.stringify(opcoesSelect) : null,
      valorPadrao, apelidosStr, descricao, ehComparavel,
      atributos ? JSON.stringify(atributos) : null,
      userNome
    ]);
    entidadeId = resIns.insertId;
  }

  // Também cadastra apelidos em assistente_sinonimos para a Leila reconhecer variações
  const tipoSin = classe === 'FORNECEDOR' ? 'FORNECEDOR' : (classe === 'CHAPA' ? 'MATERIAL' : 'GERAL');
  for (const ap of apelidosLista) {
    const apNorm = normalizar(ap).slice(0, 100);
    if (!apNorm || apNorm === nomeNorm) continue;
    await conn.query(`
      INSERT INTO assistente_sinonimos (termo_origem, termo_destino, tipo, origem, criado_por_nome)
      VALUES (?, ?, ?, 'MANUAL', ?)
      ON DUPLICATE KEY UPDATE termo_destino = VALUES(termo_destino), origem = 'MANUAL'
    `, [apNorm, nomeNorm, tipoSin, userNome]);
  }

  return { id: entidadeId, nome, nome_normalizado: nomeNorm, classe };
}

router.post('/entidades', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    await conn.beginTransaction();
    const salva = await salvarEntidadeDb(conn, req.body || {}, req.user?.nome || 'Admin');
    await conn.commit();
    agendarTreinoLeila('lab_entidade', 2000);
    res.status(201).json({ ok: true, entidade: salva, message: `Entidade "${salva.nome}" salva no Laboratório!` });
  } catch (err) {
    await conn.rollback();
    res.status(400).json({ error: err.message || 'Erro ao salvar entidade.' });
  } finally {
    conn.release();
  }
});

router.put('/entidades/:id', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    await conn.beginTransaction();
    const salva = await salvarEntidadeDb(
      conn,
      { ...(req.body || {}), id: Number(req.params.id) },
      req.user?.nome || 'Admin'
    );
    await conn.commit();
    agendarTreinoLeila('lab_entidade_edit', 2000);
    res.json({ ok: true, entidade: salva, message: `Entidade "${salva.nome}" atualizada!` });
  } catch (err) {
    await conn.rollback();
    res.status(400).json({ error: err.message || 'Erro ao atualizar entidade.' });
  } finally {
    conn.release();
  }
});

router.delete('/entidades/:id', async (req, res) => {
  try {
    await stocklyPool.query('UPDATE assistente_entidades SET ativo = 0 WHERE id = ?', [Number(req.params.id)]);
    res.json({ ok: true, message: 'Entidade desativada.' });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao remover entidade.' });
  }
});

// ==================== 4. CRUD DE ASSOCIAÇÕES ====================
router.get('/associacoes', async (req, res) => {
  try {
    const [rows] = await stocklyPool.query(`
      SELECT a.*,
             eo.nome AS origem_nome, eo.classe AS origem_classe, eo.subtipo AS origem_subtipo,
             ed.nome AS destino_nome, ed.classe AS destino_classe, ed.subtipo AS destino_subtipo
      FROM assistente_associacoes a
      JOIN assistente_entidades eo ON eo.id = a.entidade_origem_id AND eo.ativo = 1
      JOIN assistente_entidades ed ON ed.id = a.entidade_destino_id AND ed.ativo = 1
      ORDER BY a.id DESC
      LIMIT 300
    `);
    res.json(rows);
  } catch (err) {
    console.error('Erro listar associações:', err);
    res.status(500).json({ error: 'Erro ao listar associações.' });
  }
});

router.post('/associacoes', async (req, res) => {
  try {
    const origemId = Number(req.body.entidade_origem_id);
    const destinoId = Number(req.body.entidade_destino_id);
    const tipoRel = RELACOES_VALIDAS.has(String(req.body.tipo_relacao || '').toUpperCase())
      ? String(req.body.tipo_relacao).toUpperCase()
      : 'RELACIONADO_A';
    const tipoDado = TIPOS_DADO_VALIDOS.has(String(req.body.tipo_dado_relacao || '').toUpperCase())
      ? String(req.body.tipo_dado_relacao).toUpperCase()
      : 'TEXT';
    const valorRel = String(req.body.valor_relacao ?? '').trim().slice(0, 255) || null;
    const obs = String(req.body.observacao || '').trim().slice(0, 255) || null;

    if (!origemId || !destinoId) {
      return res.status(400).json({ error: 'Selecione a entidade de origem e a entidade de destino.' });
    }
    if (origemId === destinoId) {
      return res.status(400).json({ error: 'A origem e o destino precisam ser entidades diferentes.' });
    }

    await stocklyPool.query(`
      INSERT INTO assistente_associacoes
        (entidade_origem_id, tipo_relacao, entidade_destino_id, tipo_dado_relacao, valor_relacao, observacao, criado_por_nome)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        tipo_dado_relacao = VALUES(tipo_dado_relacao),
        valor_relacao = VALUES(valor_relacao),
        observacao = VALUES(observacao)
    `, [origemId, tipoRel, destinoId, tipoDado, valorRel, obs, req.user?.nome || 'Admin']);

    res.status(201).json({ ok: true, message: 'Associação salva com sucesso!' });
  } catch (err) {
    console.error('Erro salvar associação:', err);
    res.status(500).json({ error: 'Não foi possível salvar a associação.' });
  }
});

router.delete('/associacoes/:id', async (req, res) => {
  try {
    await stocklyPool.query('DELETE FROM assistente_associacoes WHERE id = ?', [Number(req.params.id)]);
    res.json({ ok: true, message: 'Associação removida.' });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao remover associação.' });
  }
});

// ==================== 5. AUDITORIA: PENDÊNCIAS E REGRAS ATIVAS ====================
router.get('/pendencias', async (req, res) => {
  try {
    const [rows] = await stocklyPool.query(`
      SELECT id, usuario_nome, pergunta, intencao, resposta_texto, criado_em
      FROM assistente_chat_logs
      WHERE respondida = 0
      ORDER BY id DESC
      LIMIT 80
    `);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Erro ao carregar perguntas pendentes.' });
  }
});

router.get('/regras', async (req, res) => {
  try {
    const [rows] = await stocklyPool.query(`
      SELECT id, status, tipo_correcao, pergunta_original, palavras_chave,
             resposta_corrigida, dados_json, aprovacoes, usos, criado_por_nome, atualizado_em
      FROM assistente_aprendizado
      WHERE ativo = 1
      ORDER BY atualizado_em DESC
      LIMIT 120
    `);
    res.json(rows.map(r => ({ ...r, dados: parseJsonSafe(r.dados_json, null) })));
  } catch (err) {
    res.status(500).json({ error: 'Erro ao carregar regras aprendidas.' });
  }
});

router.delete('/regras/:id', async (req, res) => {
  try {
    await stocklyPool.query('UPDATE assistente_aprendizado SET ativo = 0 WHERE id = ?', [Number(req.params.id)]);
    res.json({ ok: true, message: 'Regra desativada.' });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao desativar regra.' });
  }
});

// ==================== 5B. PRÉ-VISUALIZAR VARIAÇÕES AUTOMÁTICAS ====================
router.post('/gerar-variacoes', (req, res) => {
  const {
    resposta_corrigida = '',
    classe = 'ITEM',
    subtipo = '',
    tipo_dado = 'TEXT',
    valor_tipado = '',
    entidade_nome = '',
    eh_comparacao = false,
    variacoes_manuais = []
  } = req.body || {};

  if (!String(resposta_corrigida || '').trim()) {
    return res.status(400).json({ error: 'Escreva primeiro a resposta base para gerar variações.' });
  }

  const variacoes = gerarVariacoesResposta({
    respostaBase: resposta_corrigida,
    classe,
    subtipo,
    tipoDado: tipo_dado,
    valorTipado: valor_tipado,
    entidadeNome: entidade_nome,
    ehComparacao: Boolean(eh_comparacao),
    variacoesManuais: variacoes_manuais
  });

  res.json({ ok: true, variacoes, total: variacoes.length });
});

// ==================== 6. STUDIO DE CORREÇÃO AVANÇADA (TRANSAÇÃO COMPLETA) ====================
router.post('/treinar-correcao', async (req, res) => {
  const conn = await stocklyPool.getConnection();
  try {
    const {
      chat_log_id = null,
      pergunta_original = '',
      resposta_anterior = '',
      eh_comparacao = false,
      comparacao_entidade_b_id = null,
      comparacao_entidade_b_nova = '',
      classe = 'ITEM',
      subtipo = '',
      tipo_dado = 'TEXT',
      opcoes_select = '',
      valor_tipado = '',
      entidade_id = null,
      criar_nova_entidade = false,
      entidade_nome = '',
      entidade_apelidos = '',
      entidade_descricao = '',
      associacoes = [],
      salvar_qa_direto = true,
      resposta_corrigida = '',
      variacoes_resposta = '',
      palavras_chave = ''
    } = req.body || {};

    const userNome = req.user?.nome || 'Admin';
    const userId = req.user?.id || null;
    const perguntaLimpa = String(pergunta_original || '').trim().slice(0, 500);
    const perguntaNorm = normKey(perguntaLimpa);

    await conn.beginTransaction();

    let entidadePrincipalId = entidade_id ? Number(entidade_id) : null;
    let entidadePrincipalNome = String(entidade_nome || '').trim();

    // 1. Cria ou atualiza a entidade principal (se informada)
    if (criar_nova_entidade && entidadePrincipalNome) {
      const salva = await salvarEntidadeDb(conn, {
        nome: entidadePrincipalNome,
        classe,
        subtipo,
        tipo_dado,
        opcoes_select,
        valor_padrao: valor_tipado,
        apelidos: entidade_apelidos,
        descricao: entidade_descricao || resposta_corrigida,
        eh_comparavel: true
      }, userNome);
      entidadePrincipalId = salva.id;
      entidadePrincipalNome = salva.nome;
    } else if (entidadePrincipalId) {
      const [[existente]] = await conn.query(
        'SELECT * FROM assistente_entidades WHERE id = ? LIMIT 1',
        [entidadePrincipalId]
      );
      if (existente) {
        entidadePrincipalNome = existente.nome;
        const opcoesAtuais = parseJsonSafe(existente.opcoes_select_json, []);
        const opcoesNovas = tipo_dado === 'SELECT'
          ? Array.from(new Set([...opcoesAtuais, ...splitLista(opcoes_select)]))
          : opcoesAtuais;
        const apelidosUnidos = Array.from(
          new Set([...splitLista(existente.apelidos || ''), ...splitLista(entidade_apelidos || '')])
        ).join(', ');

        await salvarEntidadeDb(conn, {
          id: entidadePrincipalId,
          nome: existente.nome,
          classe: classe || existente.classe,
          subtipo: subtipo || existente.subtipo,
          tipo_dado: tipo_dado || existente.tipo_dado,
          opcoes_select: opcoesNovas,
          valor_padrao: valor_tipado || existente.valor_padrao,
          apelidos: apelidosUnidos,
          descricao: entidade_descricao || existente.descricao,
          eh_comparavel: existente.eh_comparavel
        }, userNome);
      }
    }

    // 2. Se for comparação marcada, cria vínculo COMPARAVEL_COM com a Entidade B (existente ou nova)
    let entidadeBId = comparacao_entidade_b_id ? Number(comparacao_entidade_b_id) : null;
    if (eh_comparacao && !entidadeBId && String(comparacao_entidade_b_nova || '').trim()) {
      const salvaB = await salvarEntidadeDb(conn, {
        nome: String(comparacao_entidade_b_nova).trim(),
        classe,
        subtipo,
        tipo_dado,
        eh_comparavel: true
      }, userNome);
      entidadeBId = salvaB.id;
    }

    if (eh_comparacao && entidadePrincipalId && entidadeBId && entidadePrincipalId !== entidadeBId) {
      await conn.query(`
        INSERT INTO assistente_associacoes
          (entidade_origem_id, tipo_relacao, entidade_destino_id, tipo_dado_relacao, valor_relacao, observacao, criado_por_nome)
        VALUES (?, 'COMPARAVEL_COM', ?, ?, ?, 'Comparativo treinado no Laboratório', ?)
        ON DUPLICATE KEY UPDATE
          valor_relacao = COALESCE(VALUES(valor_relacao), valor_relacao)
      `, [entidadePrincipalId, entidadeBId, tipo_dado, valor_tipado || null, userNome]);
    }

    // 3. Salva associações extras enviadas pelo Studio
    let totalAssocSalvas = 0;
    if (entidadePrincipalId && Array.isArray(associacoes)) {
      for (const a of associacoes) {
        const destId = Number(a.entidade_destino_id);
        const rel = RELACOES_VALIDAS.has(String(a.tipo_relacao || '').toUpperCase())
          ? String(a.tipo_relacao).toUpperCase()
          : 'RELACIONADO_A';
        const tdRel = TIPOS_DADO_VALIDOS.has(String(a.tipo_dado_relacao || '').toUpperCase())
          ? String(a.tipo_dado_relacao).toUpperCase()
          : 'TEXT';
        const valRel = String(a.valor_relacao ?? '').trim().slice(0, 255) || null;

        if (!destId || destId === entidadePrincipalId) continue;
        await conn.query(`
          INSERT INTO assistente_associacoes
            (entidade_origem_id, tipo_relacao, entidade_destino_id, tipo_dado_relacao, valor_relacao, criado_por_nome)
          VALUES (?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            tipo_dado_relacao = VALUES(tipo_dado_relacao),
            valor_relacao = VALUES(valor_relacao)
        `, [entidadePrincipalId, rel, destId, tdRel, valRel, userNome]);
        totalAssocSalvas++;
      }
    }

    // 4. Salva regra direta (Q&A / Comparação / Tipagem) com múltiplas variações orgânicas
    const respFinal = String(resposta_corrigida || '').trim();
    let variacoesGeradas = [];
    if (salvar_qa_direto && perguntaNorm && respFinal) {
      variacoesGeradas = gerarVariacoesResposta({
        respostaBase: respFinal,
        classe,
        subtipo,
        tipoDado: tipo_dado,
        valorTipado: valor_tipado,
        entidadeNome: entidadePrincipalNome,
        ehComparacao: Boolean(eh_comparacao),
        variacoesManuais: variacoes_resposta
      });

      const metadados = {
        origem: 'LABORATORIO',
        eh_comparacao: Boolean(eh_comparacao),
        classe,
        subtipo: subtipo || null,
        tipo_dado,
        valor_tipado: valor_tipado || null,
        entidade_id: entidadePrincipalId,
        entidade_nome: entidadePrincipalNome || null,
        entidade_b_id: entidadeBId,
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
        chat_log_id || null,
        perguntaLimpa,
        perguntaNorm,
        String(palavras_chave || '').trim() || null,
        eh_comparacao ? 'COMPARATIVO' : `ENTIDADE_${classe}`,
        resposta_anterior || null,
        respFinal,
        JSON.stringify(metadados),
        userId,
        userNome
      ]);
    }

    if (chat_log_id) {
      await conn.query('UPDATE assistente_chat_logs SET respondida = 1 WHERE id = ?', [Number(chat_log_id)]);
    }

    await conn.commit();
    agendarTreinoLeila('lab_treino_correcao', 1500);

    const nomeAdm = String(userNome).split(/\s+/)[0];
    const resumoItens = [
      entidadePrincipalNome ? `entidade **${entidadePrincipalNome}** (${classe}/${tipo_dado})` : null,
      eh_comparacao ? 'regra de **comparação**' : null,
      totalAssocSalvas ? `**${totalAssocSalvas}** associação(ões)` : null,
      (salvar_qa_direto && respFinal) ? `**${variacoesGeradas.length} variações orgânicas** de resposta` : null
    ].filter(Boolean).join(', ');

    const agradecimento = `Obrigada pelo treinamento, ${nomeAdm}! Já absorvi ${resumoItens || 'o ajuste'} na minha memória — testa a pergunta duas vezes no chat ao lado pra ver as variações.`;

    res.status(201).json({
      ok: true,
      entidade_id: entidadePrincipalId,
      total_variacoes: variacoesGeradas.length,
      variacoes_resposta: variacoesGeradas,
      message: variacoesGeradas.length
        ? `Treinamento salvo com ${variacoesGeradas.length} variações automáticas!`
        : 'Treinamento salvo com sucesso no Laboratório!',
      agradecimento_chat: agradecimento
    });
  } catch (err) {
    await conn.rollback();
    console.error('Erro treinar-correcao lab:', err);
    res.status(500).json({ error: err.message || 'Erro ao salvar treinamento.' });
  } finally {
    conn.release();
  }
});

module.exports = router;