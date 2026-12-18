const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { ecoflowPool } = require('../config/db');
const { authRequired } = require('../middleware/auth');

const router = express.Router();

const TIPOS_SEM_LOGIN = ['motorista_avulso', 'ajudante', 'diarista'];
const ECOFLOW_PUBLIC_URL = (process.env.ECOFLOW_PUBLIC_URL || 'https://ecoflow.seteumdev.com.br').replace(/\/+$/, '');

function resolverUrlFotoUsuario(foto) {
  const raw = String(foto || '').trim().replace(/\\/g, '/');
  if (!raw) return null;
  if (/^(https?:\/\/|data:image\/)/i.test(raw)) return raw;
  const limpo = raw.replace(/^\/+/, '');
  if (limpo.startsWith('uploads/')) return `${ECOFLOW_PUBLIC_URL}/${limpo}`;
  if (limpo.includes('/')) return `${ECOFLOW_PUBLIC_URL}/uploads/${limpo}`;
  return `${ECOFLOW_PUBLIC_URL}/uploads/usuarios/perfil/${limpo}`;
}

router.post('/login', async (req, res) => {
  try {
    const email = (req.body.email || req.body.login || '').trim();
    const senha = req.body.senha || req.body.password || '';

    if (!email || !senha) {
      return res.status(400).json({ error: 'Informe e-mail e senha.' });
    }

    const [rows] = await ecoflowPool.query(
      `SELECT id, nome, email, senha, tipo_usuario, foto, modulos
       FROM usuarios
       WHERE email = ? AND email IS NOT NULL AND senha IS NOT NULL
       LIMIT 1`,
      [email]
    );

    if (!rows.length) {
      return res.status(401).json({ error: 'E-mail ou senha inválidos.' });
    }

    const user = rows[0];

    if (TIPOS_SEM_LOGIN.includes(user.tipo_usuario)) {
      return res.status(403).json({ error: 'Este perfil não possui acesso ao sistema.' });
    }

    const senhaValida = user.senha.startsWith('$2')
      ? await bcrypt.compare(senha, user.senha)
      : senha === user.senha;

    if (!senhaValida) {
      return res.status(401).json({ error: 'E-mail ou senha inválidos.' });
    }

    const modulosLista = user.modulos
      ? user.modulos.split(',').map(m => m.trim()).filter(Boolean)
      : [];

    const payload = {
      id: user.id,
      nome: user.nome,
      email: user.email,
      tipo_usuario: user.tipo_usuario,
      foto: user.foto || null,
      foto_url: resolverUrlFotoUsuario(user.foto),
      modulos: modulosLista
    };

    const token = jwt.sign(payload, process.env.JWT_SECRET, {
      expiresIn: process.env.JWT_EXPIRES_IN || '12h'
    });

    res.json({ token, user: payload });
  } catch (err) {
    console.error('Erro no login Stockly:', err);
    res.status(500).json({ error: 'Falha ao consultar tabela de usuários do Ecoflow.' });
  }
});

router.get('/me', authRequired, async (req, res) => {
  try {
    const [rows] = await ecoflowPool.query(
      'SELECT id, nome, email, tipo_usuario, foto, modulos FROM usuarios WHERE id = ? LIMIT 1',
      [req.user.id]
    );

    if (!rows.length) {
      return res.json({
        user: {
          ...req.user,
          foto_url: resolverUrlFotoUsuario(req.user?.foto)
        }
      });
    }

    const u = rows[0];
    const modulosLista = u.modulos
      ? u.modulos.split(',').map(m => m.trim()).filter(Boolean)
      : [];

    res.json({
      user: {
        id: u.id,
        nome: u.nome,
        email: u.email,
        tipo_usuario: u.tipo_usuario,
        foto: u.foto || null,
        foto_url: resolverUrlFotoUsuario(u.foto),
        modulos: modulosLista
      }
    });
  } catch (err) {
    console.error('Erro ao buscar perfil /auth/me:', err);
    res.json({
      user: {
        ...req.user,
        foto_url: resolverUrlFotoUsuario(req.user?.foto)
      }
    });
  }
});

module.exports = router;