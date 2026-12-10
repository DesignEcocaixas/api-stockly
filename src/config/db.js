
const mysql = require('mysql2/promise');

// Configuração de autenticação MySQL
const allowPublicKeyRetrieval =
  process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true';

// Conexão com o banco de dados Stockly
const stocklyPool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME,
  charset: 'UTF8MB4_UNICODE_CI',
  waitForConnections: true,
  connectionLimit: 10,
  decimalNumbers: true,
  timezone: '-03:00',
  allowPublicKeyRetrieval: allowPublicKeyRetrieval
});

// Conexão com o banco de dados Ecoflow
const ecoflowPool = mysql.createPool({
  host: process.env.ECOFLOW_DB_HOST || process.env.DB_HOST,
  port: Number(process.env.ECOFLOW_DB_PORT || process.env.DB_PORT || 3306),
  user: process.env.ECOFLOW_DB_USER || process.env.DB_USER,
  password: process.env.ECOFLOW_DB_PASS || process.env.DB_PASS,
  database: process.env.ECOFLOW_DB_NAME,
  waitForConnections: true,
  connectionLimit: 5,
  allowPublicKeyRetrieval: allowPublicKeyRetrieval
});

// Exportação das conexões
module.exports = { stocklyPool, ecoflowPool };
