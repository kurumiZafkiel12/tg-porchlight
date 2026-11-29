'use strict';

require('dotenv').config();

function num(v, def) {
  if (v == null || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function bool(v, def) {
  if (v == null || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

const config = {
  BOT_TOKEN: process.env.BOT_TOKEN || '',
  ADMIN_ID: num(process.env.ADMIN_ID, 0),
  DB_PATH: process.env.DB_PATH || 'data/bot.db',
  MESSAGE_LOG: bool(process.env.MESSAGE_LOG, true),
  RETENTION_DAYS: num(process.env.RETENTION_DAYS, 90),
  ENABLE_CAS: bool(process.env.ENABLE_CAS, true),
  DEFAULT_WORDS: bool(process.env.DEFAULT_WORDS, true),
  VERIFY_MODE: ((v) => (['buttons', 'math', 'emoji', 'mix'].includes(v) ? v : 'mix'))(
    String(process.env.VERIFY_MODE || 'mix').trim().toLowerCase()
  ),
  RATE_LIMIT_WINDOW_SEC: Math.max(0, num(process.env.RATE_LIMIT_WINDOW_SEC, 10)),
  RATE_LIMIT_MAX: Math.max(0, num(process.env.RATE_LIMIT_MAX, 8)),
  PROBATION_COUNT: Math.max(0, num(process.env.PROBATION_COUNT, 3)),
};

function validate() {
  const missing = [];
  if (!config.BOT_TOKEN) missing.push('BOT_TOKEN');
  if (!config.ADMIN_ID) missing.push('ADMIN_ID（你的数字用户 ID）');
  if (missing.length) {
    console.error('[启动失败] 缺少环境变量：' + missing.join('、'));
    console.error('请复制 .env.example 为 .env，填写后重试。');
    process.exit(1);
  }
}

module.exports = { config, validate };
