const path = require('path');
const { spawn } = require('child_process');

const SCRIPT_PATH = path.resolve(__dirname, '../../ml/aprender_padroes.py');
const TIMEOUT_MS = 90_000;

let rodando = false;
let pendente = false;
let timerDebounce = null;
let promessaAtual = null;
let ultimoMotivo = null;
let ultimoTreinoEm = null;
let ultimoResultado = null;
let ultimoErro = null;

function executarProcessoPython(motivo) {
  return new Promise((resolve, reject) => {
    const pythonBin = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
    const proc = spawn(pythonBin, [SCRIPT_PATH], { windowsHide: true });

    let stdout = '';
    let stderr = '';
    let finalizado = false;

    const killTimer = setTimeout(() => {
      if (!finalizado) {
        finalizado = true;
        try { proc.kill('SIGTERM'); } catch {}
        reject(new Error(`Timeout ao executar aprender_padroes.py (${motivo}).`));
      }
    }, TIMEOUT_MS);

    proc.stdout.on('data', chunk => { stdout += chunk.toString(); });
    proc.stderr.on('data', chunk => { stderr += chunk.toString(); });

    proc.on('error', err => {
      if (finalizado) return;
      finalizado = true;
      clearTimeout(killTimer);
      reject(new Error(`Python não encontrado (${pythonBin}): ${err.message}`));
    });

    proc.on('close', code => {
      if (finalizado) return;
      finalizado = true;
      clearTimeout(killTimer);

      if (code !== 0) {
        return reject(new Error(stderr.trim() || `aprender_padroes.py encerrou com código ${code}.`));
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch {
        resolve({ ok: true, raw: stdout.trim() });
      }
    });
  });
}

async function dispararCiclo(motivo = 'auto') {
  if (rodando && promessaAtual) {
    pendente = true;
    ultimoMotivo = motivo;
    return promessaAtual;
  }

  rodando = true;
  pendente = false;
  ultimoMotivo = motivo;

  promessaAtual = (async () => {
    try {
      const resultado = await executarProcessoPython(motivo);
      ultimoTreinoEm = new Date().toISOString();
      ultimoResultado = resultado;
      ultimoErro = null;
      console.log(`[Leila Trainer] Padrões atualizados (${motivo}).`);
      return resultado;
    } catch (err) {
      ultimoErro = err.message;
      console.warn(`[Leila Trainer] Falha no treino (${motivo}):`, err.message);
      throw err;
    } finally {
      rodando = false;
      promessaAtual = null;

      if (pendente) {
        const proxMotivo = ultimoMotivo || 'fila';
        pendente = false;
        agendarTreinoLeila(proxMotivo, 1500);
      }
    }
  })();

  return promessaAtual;
}

/**
 * Agenda o treino em segundo plano (não bloqueia a requisição HTTP).
 */
function agendarTreinoLeila(motivo = 'interacao', delayMs = 3000) {
  if (rodando) {
    pendente = true;
    ultimoMotivo = motivo;
    return;
  }

  if (timerDebounce) clearTimeout(timerDebounce);
  timerDebounce = setTimeout(() => {
    timerDebounce = null;
    dispararCiclo(motivo).catch(() => {});
  }, delayMs);
}

/**
 * Executa imediatamente e retorna o resultado (usado no botão manual /treinar).
 */
async function executarTreinoAgora(motivo = 'manual') {
  if (timerDebounce) {
    clearTimeout(timerDebounce);
    timerDebounce = null;
  }
  return dispararCiclo(motivo);
}

/**
 * Mantém a Leila sincronizada também com novas movimentações do Ecoflow.
 */
function iniciarAgendamentoPeriodico(intervaloMinutos = 60) {
  const ms = Math.max(5, Number(intervaloMinutos || 60)) * 60 * 1000;
  // Primeira sincronização leve após subir a API
  agendarTreinoLeila('startup', 10_000);

  const handle = setInterval(() => {
    agendarTreinoLeila('periodico', 500);
  }, ms);

  if (typeof handle.unref === 'function') handle.unref();
}

function getStatusTreino() {
  return {
    rodando,
    pendente,
    ultimo_motivo: ultimoMotivo,
    ultimo_treino_em: ultimoTreinoEm,
    ultimo_resultado: ultimoResultado,
    ultimo_erro: ultimoErro
  };
}

module.exports = {
  agendarTreinoLeila,
  executarTreinoAgora,
  iniciarAgendamentoPeriodico,
  getStatusTreino
};