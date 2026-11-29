'use strict';

const { config } = require('./config');

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fmtTs(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

/** 用户昵称（转义后的纯文本） */
function displayName(u) {
  return escapeHtml(u.first_name || u.username || String(u.id));
}

/** 用户在 HTML 消息里的标准标注：昵称 (@用户名) + ID + 可选备注 */
function userLabelHtml(u) {
  const name = escapeHtml(u.first_name || '');
  const uname = u.username ? ` (@${escapeHtml(u.username)})` : '';
  const note = u.note ? ` [${escapeHtml(u.note)}]` : '';
  return `${name || '匿名'}${uname} <code>${u.id}</code>${note}`;
}

/** 管理端判定：消息来自站长本人与 Bot 的私聊（供各模块共用） */
function isAdmin(ctx) {
  return ctx.chat?.type === 'private' && ctx.chat?.id === config.ADMIN_ID && ctx.from?.id === config.ADMIN_ID;
}

/** 截断媒体说明文字到 Telegram 1024 字符上限，避免 MEDIA_CAPTION_TOO_LONG */
function formatPrefixedCaption(tag, caption, maxLen = 1024) {
  const prefix = `👤 ${tag}：`;
  const full = `${prefix}${caption}`;
  if (full.length <= maxLen) return full;
  return `${full.slice(0, maxLen - 1)}…`;
}

/**
 * 观察期高风险特征检测（参考 rose-panel-bot）：
 * 检测外链（http/https/t.me/常见域名）、@用户名提及、手机号。
 * 返回命中的风险类型数组，空数组表示无风险。
 */
function detectProbationRisks(text) {
  if (!text) return [];
  const s = String(text).normalize('NFKC');
  const reasons = [];
  if (/(?:https?:\/\/|t\.me\/|telegram\.me\/|\b[a-z0-9-]+\.(?:com|net|org|cn|cc|xyz|top|vip|bet|app|io|me)\b)/i.test(s)) {
    reasons.push('含外链/域名');
  }
  if (/(?:^|[\s，。,.!！?？(（])@[a-zA-Z][a-zA-Z0-9_]{3,}/.test(s)) {
    reasons.push('含 @提及');
  }
  if (/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/.test(s)) {
    reasons.push('含手机号');
  }
  return reasons;
}

module.exports = {
  escapeHtml,
  fmtTs,
  displayName,
  userLabelHtml,
  isAdmin,
  formatPrefixedCaption,
  detectProbationRisks,
};
