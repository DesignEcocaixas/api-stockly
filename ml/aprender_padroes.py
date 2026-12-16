import difflib
import json
import math
import os
import re
import statistics
import sys
import unicodedata
from pathlib import Path
from dotenv import load_dotenv
import pymysql

# Carrega o mesmo .env da API Node.js
ROOT_DIR = Path(__file__).resolve().parent.parent
load_dotenv(ROOT_DIR / ".env")

VALORES_VAZIOS_FACA = {
    "", "-", "--", "n/a", "na", "null", "none", "nenhum", "nenhuma",
    "nao informado", "nao informada", "sem informacao", "a definir", "indefinido",
}

INTENCOES_CONVERSACIONAIS = (
    "SAUDACAO",
    "AGRADECIMENTO",
    "AJUDA",
    "QUEM_E_DAVID",
    "QUEM_E_VOCE",
    "COMO_ESTA",
    "DESPEDIDA",
    "HORA_DATA",
    "PIADA",
    "ELOGIO_CANTADA",
    "DESCULPA",
    "HUMOR_PROVOCACAO",
    "HUMOR_TRABALHO",
    "HUMOR_IA",
)


def norm_txt(s):
    s = unicodedata.normalize("NFD", str(s or ""))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return s.lower().strip()


def norm_busca(s):
    s = norm_txt(s).replace("×", "x")
    s = re.sub(r"(\d),(\d)", r"\1.\2", s)
    return re.sub(r"\s+", " ", s).strip()


def norm_chapa(s):
    return re.sub(r"\s+", " ", re.sub(r"\s*x\s*", "x", norm_busca(s))).strip()


def norm_pergunta_key(s):
    s = norm_busca(s)
    s = re.sub(r"[?!.,;:()\[\]{}\"'`´~^]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def limpar_campo_faca(val):
    s = str(val if val is not None else "").strip()
    if not s:
        return ""
    return "" if norm_txt(s) in VALORES_VAZIOS_FACA else s


def split_modelos(s):
    """Divide modelos separados por vírgula/ponto-e-vírgula/quebra sem quebrar decimais (ex.: 1,5L)."""
    return [
        m.strip()
        for m in re.split(r",\s+(?=\S)|,(?!\d)|[;\n]+", str(s or ""))
        if m.strip()
    ]


def parse_info_modelo(modelo_raw, observacao=""):
    raw = str(modelo_raw or "").strip()
    obs = str(observacao or "").strip()
    eh_2x = bool(
        re.match(r"^2x\s+", raw, re.I)
        or re.search(r"\(\s*2\s*chapas?\s*\)", raw, re.I)
        or re.search(r"\b2\s*chapas?\b|\(\s*2x\s*\)", obs, re.I)
    )
    base = re.sub(r"^2x\s+", "", raw, flags=re.I)
    base = re.sub(r"\s*\(\s*2\s*chapas?\s*\)\s*", " ", base, flags=re.I).strip()
    return base, (2 if eh_2x else 1)


def parse_json_safe(val, fallback=None):
    if val is None:
        return fallback
    if isinstance(val, (dict, list)):
        return val
    try:
        return json.loads(val)
    except Exception:
        return fallback


def parse_chapas_faca(raw):
    if raw is None:
        return []
    val = raw
    if isinstance(raw, str):
        s = limpar_campo_faca(raw)
        if not s:
            return []
        if s.startswith("[") or s.startswith("{"):
            val = parse_json_safe(s, split_modelos(s))
        else:
            val = split_modelos(s)
    if isinstance(val, dict):
        val = [val]
    if not isinstance(val, list):
        txt = limpar_campo_faca(val)
        return [txt] if txt else []

    out = []
    for item in val:
        if isinstance(item, str):
            limpo = limpar_campo_faca(item)
            if limpo:
                out.append(limpo)
        elif isinstance(item, dict):
            for k in ("chapa", "nome", "modelo", "tamanho", "codigo", "medida"):
                v = limpar_campo_faca(item.get(k))
                if v:
                    out.append(v)
    return list(dict.fromkeys(out))


def extrair_codigos_alfa(s):
    return sorted(set(re.findall(r"[a-z]*\d+[a-z]*", norm_txt(s))))


def connect_db(prefix=""):
    return pymysql.connect(
        host=os.getenv(f"{prefix}DB_HOST", os.getenv("DB_HOST", "127.0.0.1")),
        port=int(os.getenv(f"{prefix}DB_PORT", os.getenv("DB_PORT", "3306"))),
        user=os.getenv(f"{prefix}DB_USER", os.getenv("DB_USER", "root")),
        password=os.getenv(f"{prefix}DB_PASS", os.getenv("DB_PASS", "")),
        database=os.getenv(f"{prefix}DB_NAME"),
        charset="utf8mb4",
        cursorclass=pymysql.cursors.DictCursor,
        autocommit=False,
    )


def obter_dados_ecoflow():
    """Busca fator de demanda (caderno_entregas), itens_catalogo e facas no Ecoflow."""
    fator_demanda = 1.0
    itens_catalogo = []
    facas_ecoflow = []

    try:
        eco = connect_db("ECOFLOW_")
        with eco.cursor() as cur:
            try:
                cur.execute("""
                    SELECT
                      COALESCE(SUM(CASE WHEN ce.data_criacao >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
                                        THEN cei.quantidade ELSE 0 END), 0) AS vol_30d,
                      COALESCE(SUM(CASE WHEN ce.data_criacao >= DATE_SUB(CURDATE(), INTERVAL 60 DAY)
                                         AND ce.data_criacao < DATE_SUB(CURDATE(), INTERVAL 30 DAY)
                                        THEN cei.quantidade ELSE 0 END), 0) AS vol_ant
                    FROM caderno_entregas ce
                    JOIN caderno_entregas_itens cei ON ce.id = cei.caderno_id
                    WHERE ce.data_criacao >= DATE_SUB(CURDATE(), INTERVAL 60 DAY)
                """)
                row = cur.fetchone() or {}
                vol_30d = float(row.get("vol_30d") or 0)
                vol_ant = float(row.get("vol_ant") or 0)
                if vol_ant > 0:
                    fator_demanda = max(0.85, min(1.40, vol_30d / vol_ant))
            except Exception:
                pass

            try:
                cur.execute("""
                    SELECT nome
                    FROM itens_catalogo
                    WHERE nome IS NOT NULL AND TRIM(nome) <> ''
                """)
                itens_catalogo = [str(r["nome"]).strip() for r in cur.fetchall() if r.get("nome")]
            except Exception:
                pass

            try:
                cur.execute("""
                    SELECT categoria, modelo, tamanho_referencia, medida,
                           versao, componente, configuracao, utilizacao, chapas_utilizadas
                    FROM facas
                """)
                for r in cur.fetchall():
                    facas_ecoflow.append({
                        "categoria": limpar_campo_faca(r.get("categoria")),
                        "modelo": limpar_campo_faca(r.get("modelo")),
                        "tamanho_referencia": limpar_campo_faca(r.get("tamanho_referencia")),
                        "medida": limpar_campo_faca(r.get("medida")),
                        "versao": limpar_campo_faca(r.get("versao")),
                        "componente": limpar_campo_faca(r.get("componente")),
                        "configuracao": limpar_campo_faca(r.get("configuracao")),
                        "utilizacao": limpar_campo_faca(r.get("utilizacao")),
                        "chapas": parse_chapas_faca(r.get("chapas_utilizadas")),
                    })
            except Exception:
                pass
        eco.close()
    except Exception:
        pass

    return fator_demanda, itens_catalogo, facas_ecoflow


def consolidar_aprendizado_modal(cur):
    """
    Lê aprovações e correções feitas pelo modal '?' da Leila:
    - Marca logs antigos equivalentes como respondidos (evita reprocessamento como erro);
    - Retorna vínculos removidos manualmente para não serem reinseridos na sincronização;
    - Retorna medidas corrigidas (MEDIDA_CHAPA) para manter prioridade sobre o catálogo;
    - Contabiliza aprovações e correções ativas.
    """
    removidos_manual = set()
    medidas_corrigidas = {}
    resumo = {"aprovacoes_total": 0, "correcoes_ativas": 0, "logs_sincronizados": 0}

    try:
        cur.execute("""
            SELECT id, pergunta_normalizada, status, tipo_correcao, dados_json, aprovacoes
            FROM assistente_aprendizado
            WHERE ativo = 1
            ORDER BY atualizado_em ASC
        """)
        regras = cur.fetchall()
    except Exception:
        return removidos_manual, medidas_corrigidas, resumo

    perguntas_resolvidas = set()

    for r in regras:
        st = r.get("status")
        if st == "APROVADA":
            resumo["aprovacoes_total"] += int(r.get("aprovacoes") or 1)
        elif st == "CORRIGIDA":
            resumo["correcoes_ativas"] += 1

        p_norm = str(r.get("pergunta_normalizada") or "").strip()
        if p_norm and not p_norm.startswith("medida:"):
            perguntas_resolvidas.add(p_norm)

        if st == "CORRIGIDA" and r.get("tipo_correcao") == "CHAPA_CAIXAS":
            dados = parse_json_safe(r.get("dados_json"), {}) or {}
            if dados.get("acao") == "REMOVER" and dados.get("chapa"):
                cn = norm_chapa(dados["chapa"])
                for mod in dados.get("modelos") or []:
                    base_mod, _ = parse_info_modelo(mod)
                    if base_mod:
                        removidos_manual.add((cn, norm_busca(base_mod)))

        if st == "CORRIGIDA" and r.get("tipo_correcao") == "MEDIDA_CHAPA":
            dados = parse_json_safe(r.get("dados_json"), {}) or {}
            if dados.get("chapa") and dados.get("medida"):
                medidas_corrigidas[norm_chapa(dados["chapa"])] = str(dados["medida"]).strip()

    # Atualiza assistente_chat_logs antigos que já foram corrigidos/aprovados
    if perguntas_resolvidas:
        try:
            cur.execute("""
                SELECT id, pergunta
                FROM assistente_chat_logs
                WHERE respondida = 0
                ORDER BY id DESC
                LIMIT 300
            """)
            ids_resolver = [
                row["id"]
                for row in cur.fetchall()
                if norm_pergunta_key(row.get("pergunta") or "") in perguntas_resolvidas
            ]
            if ids_resolver:
                placeholders = ",".join(["%s"] * len(ids_resolver))
                cur.execute(
                    f"UPDATE assistente_chat_logs SET respondida = 1 WHERE id IN ({placeholders})",
                    ids_resolver,
                )
                resumo["logs_sincronizados"] = len(ids_resolver)
        except Exception:
            pass

    return removidos_manual, medidas_corrigidas, resumo


def sincronizar_chapa_caixas(cur, removidos_manual=None, medidas_corrigidas=None):
    removidos_manual = removidos_manual or set()
    medidas_corrigidas = medidas_corrigidas or {}
    sincronizados = 0

    try:
        # Carrega vínculos já existentes para não duplicar variantes 1x/2x
        cur.execute("""
            SELECT chapa_normalizada, modelo_caixa
            FROM assistente_chapa_caixas
        """)
        existentes = set()
        for r in cur.fetchall():
            base_ex, _ = parse_info_modelo(r["modelo_caixa"])
            if base_ex:
                existentes.add((norm_chapa(r["chapa_normalizada"]), norm_busca(base_ex)))

        cur.execute("""
            SELECT i.modelo, i.medida, i.material, i.chapa_modelos
            FROM insumos i
            JOIN categorias_insumo c ON c.id = i.categoria_id
            WHERE i.ativo = 1
              AND c.slug = 'chapas'
              AND i.chapa_modelos IS NOT NULL
              AND TRIM(i.chapa_modelos) <> ''
        """)
        for r in cur.fetchall():
            chapa_cod = str(r["modelo"] or "").strip().upper()[:80]
            chapa_norm = norm_chapa(chapa_cod)
            if not chapa_norm:
                continue

            medida_limpa = medidas_corrigidas.get(chapa_norm) or str(r.get("medida") or "").strip()

            for mod_raw in split_modelos(r["chapa_modelos"]):
                base_mod, qtd_por_caixa = parse_info_modelo(mod_raw)
                if not base_mod:
                    continue

                chave_base = (chapa_norm, norm_busca(base_mod))
                if chave_base in removidos_manual or chave_base in existentes:
                    continue

                modelo_final = (
                    f"{base_mod} (2 chapas)" if qtd_por_caixa == 2 else base_mod
                )[:160]

                obs_partes = [
                    "Utiliza 2 chapas por unidade (2x)"
                    if qtd_por_caixa == 2
                    else "Utiliza 1 chapa por unidade",
                    f"Medida: {medida_limpa} mm" if medida_limpa else None,
                ]
                observacao = " | ".join(p for p in obs_partes if p)[:255]

                cur.execute("""
                    INSERT IGNORE INTO assistente_chapa_caixas
                      (chapa_codigo, chapa_normalizada, modelo_caixa, observacao, criado_por_nome)
                    VALUES (%s, %s, %s, %s, 'Python ML')
                """, (chapa_cod, chapa_norm, modelo_final, observacao))
                if cur.rowcount > 0:
                    sincronizados += 1
                    existentes.add(chave_base)
    except Exception:
        pass

    return sincronizados


def eh_sinonimo_auto_valido(origem, destino, palavras_genericas):
    o = norm_txt(origem)
    d = norm_txt(destino)
    if not o or not d or o == d:
        return False
    if len(o) < 5 or len(d) < 4:
        return False
    if o in palavras_genericas:
        return False
    # PYTHON_AUTO só corrige erros de digitação de palavra única (ex.: klaibin -> klabin, sapelva -> sapelba)
    if " " in o or " " in d:
        return False
    # Nunca trocar termos com códigos alfanuméricos diferentes (ex.: a1 != c1, n40 != n45)
    if extrair_codigos_alfa(o) != extrair_codigos_alfa(d):
        return False
    return True


def aprender_sinonimos_de_logs(cur, itens_ecoflow=None, facas_ecoflow=None):
    itens_ecoflow = itens_ecoflow or []
    facas_ecoflow = facas_ecoflow or []

    cur.execute("SELECT nome FROM fornecedores WHERE ativo = 1")
    fornecedores = {
        norm_txt(r["nome"]): "FORNECEDOR"
        for r in cur.fetchall()
        if r.get("nome")
    }

    cur.execute("SELECT nome, slug FROM categorias_insumo WHERE ativo = 1")
    categorias_norm = set()
    for r in cur.fetchall():
        if r.get("nome"):
            categorias_norm.add(norm_txt(r["nome"]))
        if r.get("slug"):
            categorias_norm.add(norm_txt(r["slug"]).replace("-", " "))

    cur.execute("SELECT DISTINCT modelo, chapa_modelos FROM insumos WHERE ativo = 1")
    termos_conhecidos = set(fornecedores.keys()) | categorias_norm
    contagem_palavras_compostas = {}
    modelos_palavra_unica = {}

    def registrar_termo_conhecido(texto, permitir_auto=True):
        t_norm = norm_busca(texto)
        if not t_norm:
            return
        termos_conhecidos.add(t_norm)
        palavras = re.findall(r"[a-z0-9]+", t_norm)
        if len(palavras) > 1:
            for p in set(palavras):
                contagem_palavras_compostas[p] = contagem_palavras_compostas.get(p, 0) + 1
        elif permitir_auto and len(t_norm) >= 5 and not extrair_codigos_alfa(t_norm):
            modelos_palavra_unica[t_norm] = "MATERIAL"

    for r in cur.fetchall():
        if r.get("modelo"):
            registrar_termo_conhecido(r["modelo"])
        if r.get("chapa_modelos"):
            for mod in split_modelos(r["chapa_modelos"]):
                base_mod, _ = parse_info_modelo(mod)
                registrar_termo_conhecido(base_mod)

    # Inclui modelos aprendidos em assistente_chapa_caixas
    try:
        cur.execute("SELECT DISTINCT chapa_codigo, modelo_caixa FROM assistente_chapa_caixas")
        for r in cur.fetchall():
            if r.get("chapa_codigo"):
                registrar_termo_conhecido(r["chapa_codigo"])
            if r.get("modelo_caixa"):
                base_mod, _ = parse_info_modelo(r["modelo_caixa"])
                registrar_termo_conhecido(base_mod)
    except Exception:
        pass

    # Inclui itens_catalogo do Ecoflow para nunca "corrigir" nomes válidos do catálogo
    for nome_eco in itens_ecoflow:
        registrar_termo_conhecido(nome_eco)

    # Inclui vocabulário da tabela facas do Ecoflow (modelos, referências, componentes, chapas)
    for faca in facas_ecoflow:
        for campo in ("categoria", "modelo", "tamanho_referencia", "versao", "componente", "configuracao", "utilizacao"):
            if faca.get(campo):
                registrar_termo_conhecido(faca[campo], permitir_auto=False)
        for ch in faca.get("chapas") or []:
            registrar_termo_conhecido(ch, permitir_auto=False)

    # Qualquer palavra que apareça como prefixo/parte de 2+ modelos compostos é genérica
    palavras_genericas = {
        p for p, cnt in contagem_palavras_compostas.items() if cnt >= 2
    }
    stopwords = {
        "qual", "quais", "quanto", "quantos", "quanta", "quantas",
        "tenho", "temos", "estoque", "chapa", "chapas", "pallet", "pallets",
        "palete", "paletes", "para", "como", "esta", "estao", "aberto",
        "abertos", "pedido", "pedidos", "material", "medida", "medidas",
        "fornecedor", "fornecedores", "categoria", "categorias", "insumo",
        "insumos", "caixa", "caixas", "modelo", "modelos", "referencia",
        "relatorio", "planilha", "excel", "pdf", "geral", "hoje", "leila",
        "maleta", "conjugada", "separada", "retangular", "quadrada", "oitavada",
        "calzone", "balde", "combo", "stuffed", "alca", "cesta", "basica",
        "bolo", "pizza", "orbi", "nova", "forma", "farma", "pardo", "branco",
        "parda", "branca", "fazem", "fazer", "produz", "produzir", "fabrica",
        "fabricar", "unidade",
        # Vocabulário de facas
        "faca", "facas", "plana", "planas", "rotativa", "rotativas",
        "versao", "versoes", "componente", "componentes", "configuracao",
        "utilizacao", "utiliza", "utilizam", "tampa", "fundo", "foto",
        "fotos", "imagem", "imagens", "antigo", "antiga", "novo",
        # Vocabulário de intervalos de data e comparativos
        "semana", "semanas", "amanha", "ontem", "proximo", "proxima",
        "proximos", "proximas", "ultimo", "ultima", "ultimos", "ultimas",
        "passada", "passado", "atrasado", "atrasados", "atraso", "prazo",
        "concluido", "concluidos", "cancelado", "cancelados", "entregue",
        "entregues", "janeiro", "fevereiro", "marco", "abril", "junho",
        "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
        "compara", "comparar", "compare", "comparativo", "comparacao",
        "diferenca", "versus", "melhor", "pior", "entre", "contra",
        # Conversacional / personalidade e categorias no singular
        "david", "namorada", "cachorra", "piada", "preguica", "sextou",
        "segunda", "sexta", "aumento", "salario", "ferias", "tinta", "tintas",
        "fita", "fitas", "filme", "stretch",
    }
    palavras_bloqueadas = stopwords | palavras_genericas | categorias_norm

    # Remove sinônimos PYTHON_AUTO antigos que violem as regras atuais
    limpos = 0
    try:
        cur.execute("""
            SELECT id, termo_origem, termo_destino
            FROM assistente_sinonimos
            WHERE origem = 'PYTHON_AUTO'
        """)
        ids_remover = [
            r["id"]
            for r in cur.fetchall()
            if not eh_sinonimo_auto_valido(r["termo_origem"], r["termo_destino"], palavras_bloqueadas)
        ]
        if ids_remover:
            placeholders = ",".join(["%s"] * len(ids_remover))
            cur.execute(f"DELETE FROM assistente_sinonimos WHERE id IN ({placeholders})", ids_remover)
            limpos = len(ids_remover)
    except Exception:
        pass

    # Vocabulário elegível para correção automática de digitação (apenas palavras únicas seguras)
    vocabulario_auto = {}
    for forn_norm, tipo in fornecedores.items():
        if " " not in forn_norm and len(forn_norm) >= 5:
            vocabulario_auto[forn_norm] = tipo
    for mod_norm, tipo in modelos_palavra_unica.items():
        if mod_norm not in palavras_bloqueadas:
            vocabulario_auto[mod_norm] = tipo

    chaves = list(vocabulario_auto.keys())
    if not chaves:
        return 0, limpos

    ph_conv = ",".join(["%s"] * len(INTENCOES_CONVERSACIONAIS))
    cur.execute(f"""
        SELECT pergunta FROM assistente_chat_logs
        WHERE respondida = 0
          AND (intencao IS NULL OR intencao NOT IN ({ph_conv}))
        ORDER BY id DESC LIMIT 200
    """, INTENCOES_CONVERSACIONAIS)

    aprendidos = 0
    for row in cur.fetchall():
        tokens = re.findall(r"[a-z0-9]{5,}", norm_txt(row["pergunta"]))
        for tok in tokens:
            if tok in palavras_bloqueadas or tok in termos_conhecidos:
                continue
            if extrair_codigos_alfa(tok):
                continue
            match = difflib.get_close_matches(tok, chaves, n=1, cutoff=0.86)
            if match:
                destino = match[0]
                if not eh_sinonimo_auto_valido(tok, destino, palavras_bloqueadas):
                    continue
                cur.execute("""
                    INSERT IGNORE INTO assistente_sinonimos
                      (termo_origem, termo_destino, tipo, origem, criado_por_nome)
                    VALUES (%s, %s, %s, 'PYTHON_AUTO', 'Python ML')
                """, (tok, destino, vocabulario_auto[destino]))
                if cur.rowcount > 0:
                    aprendidos += 1

    return aprendidos, limpos


def treinar():
    fator_demanda, itens_ecoflow, facas_ecoflow = obter_dados_ecoflow()
    conn = connect_db("")
    insumos_atualizados = 0
    fornecedores_atualizados = 0
    sinonimos_aprendidos = 0
    sinonimos_limpos = 0
    chapa_caixas_sinc = 0
    resumo_modal = {"aprovacoes_total": 0, "correcoes_ativas": 0, "logs_sincronizados": 0}

    try:
        with conn.cursor() as cur:
            # 0. Consolida aprovações/correções do modal '?' da Leila
            removidos_manual, medidas_corrigidas, resumo_modal = consolidar_aprendizado_modal(cur)

            # 1. Lista todos os insumos ativos com a unidade de estoque da categoria
            cur.execute("""
                SELECT i.id, i.categoria_id, c.slug AS categoria_slug, c.unidade_estoque
                FROM insumos i
                JOIN categorias_insumo c ON c.id = i.categoria_id
                WHERE i.ativo = 1
            """)
            insumos = cur.fetchall()

            # 2. Relação real unidade_compra / unidade_estoque (ex.: chapas por pallet)
            # 2A) Histórico de recebimentos
            cur.execute("""
                SELECT pi.insumo_id, r.qtd_entregue, r.qtd_entrada_estoque
                FROM recebimentos r
                JOIN pedido_itens pi ON pi.id = r.pedido_item_id
                WHERE r.qtd_entregue > 0 AND r.qtd_entrada_estoque > 0
            """)
            ratios = {}
            for r in cur.fetchall():
                iid = r["insumo_id"]
                ratios.setdefault(iid, []).append(
                    float(r["qtd_entregue"]) / float(r["qtd_entrada_estoque"])
                )

            # 2B) Saldo atual com qtd_chapas cadastrado em estoque_saldos (categoria chapas)
            try:
                cur.execute("""
                    SELECT es.insumo_id, es.saldo_atual, es.qtd_chapas
                    FROM estoque_saldos es
                    JOIN insumos i ON i.id = es.insumo_id
                    JOIN categorias_insumo c ON c.id = i.categoria_id
                    WHERE c.slug = 'chapas'
                      AND es.saldo_atual > 0
                      AND es.qtd_chapas IS NOT NULL
                      AND es.qtd_chapas > 0
                """)
                for r in cur.fetchall():
                    iid = r["insumo_id"]
                    ratios.setdefault(iid, []).append(
                        float(r["qtd_chapas"]) / float(r["saldo_atual"])
                    )
            except Exception:
                pass

            # 3. Lote histórico de compra por insumo (ignora pedidos cancelados)
            cur.execute("""
                SELECT pi.insumo_id, pi.qtd_pedida
                FROM pedido_itens pi
                JOIN pedidos_compra p ON p.id = pi.pedido_id
                WHERE pi.qtd_pedida > 0
                  AND pi.status_item <> 'CANCELADO'
                  AND p.status <> 'CANCELADO'
            """)
            lotes = {}
            for r in cur.fetchall():
                lotes.setdefault(r["insumo_id"], []).append(float(r["qtd_pedida"]))

            # 4. Consumo real (últimos 60 dias): prioriza SAIDA_PRODUCAO e usa AJUSTE_MANUAL negativo como fallback
            cur.execute("""
                SELECT es.insumo_id,
                       SUM(ABS(m.quantidade_delta)) AS total_saida,
                       COUNT(*) AS amostras,
                       GREATEST(DATEDIFF(MAX(m.criado_em), MIN(m.criado_em)), 1) AS janela_dias
                FROM movimentacoes_estoque m
                JOIN estoque_saldos es ON es.id = m.estoque_saldo_id
                WHERE m.tipo = 'SAIDA_PRODUCAO'
                  AND m.criado_em >= DATE_SUB(NOW(), INTERVAL 60 DAY)
                GROUP BY es.insumo_id
            """)
            consumos = {r["insumo_id"]: r for r in cur.fetchall()}

            cur.execute("""
                SELECT es.insumo_id,
                       SUM(ABS(m.quantidade_delta)) AS total_saida,
                       COUNT(*) AS amostras,
                       GREATEST(DATEDIFF(MAX(m.criado_em), MIN(m.criado_em)), 1) AS janela_dias
                FROM movimentacoes_estoque m
                JOIN estoque_saldos es ON es.id = m.estoque_saldo_id
                WHERE m.tipo = 'AJUSTE_MANUAL'
                  AND m.quantidade_delta < 0
                  AND m.criado_em >= DATE_SUB(NOW(), INTERVAL 60 DAY)
                GROUP BY es.insumo_id
            """)
            for r in cur.fetchall():
                if r["insumo_id"] not in consumos:
                    consumos[r["insumo_id"]] = r

            # 5. Prazo real e atrasos por fornecedor (inclui entregas atrasadas E abertos já vencidos)
            cur.execute("""
                SELECT f.id,
                       COALESCE(AVG(DATEDIFF(rec.primeira_entrega, p.data_pedido)), f.prazo_medio_dias, 10) AS prazo_real,
                       COUNT(p.id) AS total_pedidos,
                       SUM(CASE
                             WHEN p.previsao_entrega IS NOT NULL AND (
                               (rec.ultima_entrega IS NOT NULL AND DATE(rec.ultima_entrega) > DATE(p.previsao_entrega))
                               OR (p.status IN ('ABERTO', 'PARCIAL') AND DATE(p.previsao_entrega) < CURDATE())
                             ) THEN 1
                             ELSE 0
                           END) AS atrasados
                FROM fornecedores f
                LEFT JOIN pedidos_compra p ON p.fornecedor_id = f.id AND p.status <> 'CANCELADO'
                LEFT JOIN (
                    SELECT pi.pedido_id,
                           MIN(r.data_recebimento) AS primeira_entrega,
                           MAX(r.data_recebimento) AS ultima_entrega
                    FROM recebimentos r
                    JOIN pedido_itens pi ON pi.id = r.pedido_item_id
                    GROUP BY pi.pedido_id
                ) rec ON rec.pedido_id = p.id
                WHERE f.ativo = 1
                GROUP BY f.id
            """)
            forn_rows = cur.fetchall()

            # Confiabilidade de entrega completa por fornecedor
            cur.execute("""
                SELECT p.fornecedor_id,
                       COUNT(pi.id) AS total_itens,
                       SUM(CASE WHEN pi.status_item = 'ENTREGUE' THEN 1 ELSE 0 END) AS completos
                FROM pedido_itens pi
                JOIN pedidos_compra p ON p.id = pi.pedido_id
                WHERE p.status <> 'CANCELADO'
                  AND pi.status_item IN ('ENTREGUE', 'SEM_SALDO')
                GROUP BY p.fornecedor_id
            """)
            conf_map = {r["fornecedor_id"]: r for r in cur.fetchall()}

            for f in forn_rows:
                fid = f["id"]
                total_p = int(f["total_pedidos"] or 0)
                atrasados = int(f["atrasados"] or 0)
                taxa_atraso = round((atrasados / total_p) * 100, 2) if total_p > 0 else 0.0

                conf = conf_map.get(fid)
                if conf and conf["total_itens"] > 0:
                    taxa_completa = round((conf["completos"] / conf["total_itens"]) * 100, 2)
                else:
                    taxa_completa = 100.0

                prazo_real = round(float(f["prazo_real"]), 2) if f["prazo_real"] is not None else None

                cur.execute("""
                    INSERT INTO assistente_fornecedor_stats
                      (fornecedor_id, prazo_real_medio_dias, taxa_atraso_pct, taxa_entrega_completa_pct, total_pedidos_analisados)
                    VALUES (%s, %s, %s, %s, %s)
                    ON DUPLICATE KEY UPDATE
                      prazo_real_medio_dias = VALUES(prazo_real_medio_dias),
                      taxa_atraso_pct = VALUES(taxa_atraso_pct),
                      taxa_entrega_completa_pct = VALUES(taxa_entrega_completa_pct),
                      total_pedidos_analisados = VALUES(total_pedidos_analisados)
                """, (fid, prazo_real, taxa_atraso, taxa_completa, total_p))
                fornecedores_atualizados += 1

            # 6. Grava padrões por insumo
            for ins in insumos:
                iid = ins["id"]
                r_list = ratios.get(iid, [])
                chapas_pallet = round(statistics.median(r_list), 2) if r_list else None

                l_list = lotes.get(iid, [])
                lote_padrao = round(statistics.median(l_list), 2) if l_list else None

                c_row = consumos.get(iid)
                if c_row:
                    dias_base = max(14, int(c_row["janela_dias"] or 30))
                    consumo_diario = round((float(c_row["total_saida"]) / dias_base) * fator_demanda, 4)
                    amostras_cons = int(c_row["amostras"])
                    bruto_min = consumo_diario * 10 * 1.25
                    if ins.get("unidade_estoque") == "pallet":
                        minimo_sug = max(0.5, math.ceil(bruto_min * 2) / 2)
                    else:
                        minimo_sug = round(max(1.0, bruto_min), 2)
                else:
                    consumo_diario = 0.0
                    amostras_cons = 0
                    minimo_sug = None

                cur.execute("""
                    INSERT INTO assistente_padroes
                      (insumo_id, chapas_por_pallet_medio, consumo_diario_medio, lote_padrao_compra,
                       minimo_sugerido, amostras_recebimento, amostras_consumo)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)
                    ON DUPLICATE KEY UPDATE
                      chapas_por_pallet_medio = VALUES(chapas_por_pallet_medio),
                      consumo_diario_medio = VALUES(consumo_diario_medio),
                      lote_padrao_compra = VALUES(lote_padrao_compra),
                      minimo_sugerido = VALUES(minimo_sugerido),
                      amostras_recebimento = VALUES(amostras_recebimento),
                      amostras_consumo = VALUES(amostras_consumo)
                """, (iid, chapas_pallet, consumo_diario, lote_padrao, minimo_sug, len(r_list), amostras_cons))
                insumos_atualizados += 1

            # 7. Sincroniza Chapa -> Caixas (respeitando 2x, remoções e medidas corrigidas) e aprende sinônimos seguros
            chapa_caixas_sinc = sincronizar_chapa_caixas(cur, removidos_manual, medidas_corrigidas)
            sinonimos_aprendidos, sinonimos_limpos = aprender_sinonimos_de_logs(
                cur, itens_ecoflow, facas_ecoflow
            )

        conn.commit()
        print(json.dumps({
            "ok": True,
            "insumos_analisados": insumos_atualizados,
            "fornecedores_analisados": fornecedores_atualizados,
            "sinonimos_aprendidos": sinonimos_aprendidos,
            "sinonimos_auto_limpos": sinonimos_limpos,
            "chapa_caixas_sincronizadas": chapa_caixas_sinc,
            "itens_catalogo_ecoflow": len(itens_ecoflow),
            "facas_ecoflow": len(facas_ecoflow),
            "aprovacoes_total": resumo_modal["aprovacoes_total"],
            "correcoes_ativas": resumo_modal["correcoes_ativas"],
            "logs_resolvidos": resumo_modal["logs_sincronizados"],
            "fator_demanda_ecoflow": round(fator_demanda, 2)
        }))
    except Exception as exc:
        conn.rollback()
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        sys.exit(1)
    finally:
        conn.close()


if __name__ == "__main__":
    treinar()