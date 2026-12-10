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


def norm_txt(s):
    s = unicodedata.normalize("NFD", str(s or ""))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return s.lower().strip()


def norm_chapa(s):
    return re.sub(r"\s+", " ", re.sub(r"\s*x\s*", "x", norm_txt(s))).strip()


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


def obter_fator_demanda_ecoflow():
    try:
        eco = connect_db("ECOFLOW_")
        with eco.cursor() as cur:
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
        eco.close()
        vol_30d = float(row.get("vol_30d") or 0)
        vol_ant = float(row.get("vol_ant") or 0)
        if vol_ant > 0:
            return max(0.85, min(1.40, vol_30d / vol_ant))
    except Exception:
        pass
    return 1.0


def sincronizar_chapa_caixas(cur):
    sincronizados = 0
    try:
        cur.execute("""
            SELECT modelo, medida, material, chapa_modelos
            FROM insumos
            WHERE ativo = 1
              AND chapa_modelos IS NOT NULL
              AND TRIM(chapa_modelos) <> ''
        """)
        for r in cur.fetchall():
            chapa_cod = str(r["modelo"] or "").strip().upper()[:80]
            chapa_norm = norm_chapa(chapa_cod)
            if not chapa_norm:
                continue

            detalhe = " • ".join(
                p for p in [r["medida"], r["material"] if r["material"] != "NA" else None] if p
            ) or None

            modelos = [
                m.strip()[:160]
                for m in re.split(r"[,;\n]+", str(r["chapa_modelos"]))
                if m.strip()
            ]
            for mod in modelos:
                cur.execute("""
                    INSERT IGNORE INTO assistente_chapa_caixas
                      (chapa_codigo, chapa_normalizada, modelo_caixa, observacao, criado_por_nome)
                    VALUES (%s, %s, %s, %s, 'Python ML')
                """, (chapa_cod, chapa_norm, mod, detalhe))
                if cur.rowcount > 0:
                    sincronizados += 1
    except Exception:
        pass
    return sincronizados


def aprender_sinonimos_de_logs(cur):
    cur.execute("SELECT nome FROM fornecedores WHERE ativo = 1")
    fornecedores = {norm_txt(r["nome"]): "FORNECEDOR" for r in cur.fetchall() if r["nome"]}

    cur.execute("SELECT DISTINCT modelo, chapa_modelos FROM insumos WHERE ativo = 1")
    modelos_vocab = {}
    for r in cur.fetchall():
        if r["modelo"]:
            modelos_vocab[norm_txt(r["modelo"])] = "MATERIAL"
        if r["chapa_modelos"]:
            for mod in re.split(r"[,;\n]+", str(r["chapa_modelos"])):
                m_norm = norm_txt(mod)
                if len(m_norm) >= 4:
                    modelos_vocab[m_norm] = "MATERIAL"

    vocabulario = {**fornecedores, **modelos_vocab}
    chaves = list(vocabulario.keys())
    if not chaves:
        return 0

    cur.execute("""
        SELECT pergunta FROM assistente_chat_logs
        WHERE respondida = 0
        ORDER BY id DESC LIMIT 200
    """)
    stopwords = {
        "qual", "quais", "quanto", "quantos", "quanta", "quantas",
        "tenho", "temos", "estoque", "chapa", "chapas", "pallet", "pallets",
        "palete", "paletes", "para", "como", "esta", "estao", "aberto",
        "abertos", "pedido", "pedidos", "material", "medida", "fornecedor",
        "fornecedores", "categoria", "categorias", "insumo", "insumos",
        "caixa", "caixas", "modelo", "modelos", "referencia", "relatorio",
        "planilha", "excel", "pdf", "geral", "hoje", "leila"
    }
    aprendidos = 0

    for row in cur.fetchall():
        tokens = re.findall(r"[a-z0-9]{4,}", norm_txt(row["pergunta"]))
        for tok in tokens:
            if tok in stopwords or tok in vocabulario:
                continue
            match = difflib.get_close_matches(tok, chaves, n=1, cutoff=0.82)
            if match:
                destino = match[0]
                cur.execute("""
                    INSERT IGNORE INTO assistente_sinonimos
                      (termo_origem, termo_destino, tipo, origem, criado_por_nome)
                    VALUES (%s, %s, %s, 'PYTHON_AUTO', 'Python ML')
                """, (tok, destino, vocabulario[destino]))
                if cur.rowcount > 0:
                    aprendidos += 1
    return aprendidos


def treinar():
    fator_demanda = obter_fator_demanda_ecoflow()
    conn = connect_db("")
    insumos_atualizados = 0
    fornecedores_atualizados = 0
    sinonimos_aprendidos = 0
    chapa_caixas_sinc = 0

    try:
        with conn.cursor() as cur:
            # 1. Lista todos os insumos ativos com a unidade de estoque da categoria
            cur.execute("""
                SELECT i.id, i.categoria_id, c.unidade_estoque
                FROM insumos i
                JOIN categorias_insumo c ON c.id = i.categoria_id
                WHERE i.ativo = 1
            """)
            insumos = cur.fetchall()

            # 2. Relação real unidade_compra / unidade_estoque (ex.: chapas por pallet)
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

            # 3. Lote histórico de compra por insumo (mediana para evitar distorções)
            cur.execute("""
                SELECT insumo_id, qtd_pedida
                FROM pedido_itens
                WHERE qtd_pedida > 0 AND status_item <> 'CANCELADO'
            """)
            lotes = {}
            for r in cur.fetchall():
                lotes.setdefault(r["insumo_id"], []).append(float(r["qtd_pedida"]))

            # 4. Consumo real (últimos 60 dias) por insumo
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

            # 5. Prazo real e atrasos por fornecedor
            cur.execute("""
                SELECT f.id,
                       COALESCE(AVG(DATEDIFF(rec.primeira_entrega, p.data_pedido)), f.prazo_medio_dias, 10) AS prazo_real,
                       COUNT(p.id) AS total_pedidos,
                       SUM(CASE WHEN p.previsao_entrega IS NOT NULL
                                 AND rec.ultima_entrega > p.previsao_entrega THEN 1 ELSE 0 END) AS atrasados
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
                WHERE pi.status_item IN ('ENTREGUE', 'SEM_SALDO')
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
                chapas_pallet = round(statistics.mean(r_list), 2) if r_list else None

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

            # 7. Aprende sinônimos de erros de digitação e sincroniza Chapa -> Caixas
            sinonimos_aprendidos = aprender_sinonimos_de_logs(cur)
            chapa_caixas_sinc = sincronizar_chapa_caixas(cur)

        conn.commit()
        print(json.dumps({
            "ok": True,
            "insumos_analisados": insumos_atualizados,
            "fornecedores_analisados": fornecedores_atualizados,
            "sinonimos_aprendidos": sinonimos_aprendidos,
            "chapa_caixas_sincronizadas": chapa_caixas_sinc,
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