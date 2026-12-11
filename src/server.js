require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { authRequired } = require('./middleware/auth');

const { iniciarAgendamentoPeriodico } = require('./services/leilaTrainer');

const app = express();
const allowedOrigins = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

app.use(helmet());
app.use(cors({
  origin: (origin, cb) => {
    if (process.env.NODE_ENV !== 'production') return cb(null, true);
    if (!origin || !allowedOrigins.length || allowedOrigins.includes(origin)) {
      return cb(null, true);
    }
    return cb(new Error('Origem não permitida pelo CORS'));
  }
}));
app.use(express.json({ limit: '15mb' }));

app.get('/api/health', (_, res) => res.json({ status: 'ok', service: 'stockly-api' }));
app.use('/api/auth', require('./routes/auth'));

// Rotas protegidas
app.use('/api/dashboard', authRequired, require('./routes/dashboard'));
app.use('/api/estoque', authRequired, require('./routes/estoque'));
app.use('/api/compras', authRequired, require('./routes/compras'));
app.use('/api/cadastros', authRequired, require('./routes/cadastros'));
app.use('/api/assistente', authRequired, require('./routes/assistente'));

const { stocklyPool, ecoflowPool } = require('./config/db');

const PORT = process.env.PORT || 3065;
app.listen(PORT, async () => {
  console.log(`Stockly API rodando em http://localhost:${PORT}`);
  let stocklyOk = false;

  try {
    const [[stk]] = await stocklyPool.query('SELECT COUNT(*) AS total FROM vw_estoque_alertas');
    console.log(`[OK] stockly_db conectado (${stk.total} itens no estoque)`);
    stocklyOk = true;
  } catch (err) {
    console.error('[ERRO] stockly_db:', err.message);
  }

  try {
    const [[eco]] = await ecoflowPool.query('SELECT COUNT(*) AS total FROM usuarios WHERE email IS NOT NULL');
    console.log(`[OK] sistema_gestao conectado (${eco.total} usuários com login)`);
  } catch (err) {
    console.error('[ERRO] sistema_gestao:', err.message);
  }

  if (stocklyOk) {
    iniciarAgendamentoPeriodico(60);
    console.log('[OK] Treino automático da Leila ativo (interações + ciclo de 60 min)');
  }
});