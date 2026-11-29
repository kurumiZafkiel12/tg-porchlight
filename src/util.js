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

/** 用户在 HTML 消息里的标准标注：昵称 (@用户名) + ID */
function userLabelHtml(u) {
  const name = escapeHtml(u.first_name || '');
  const uname = u.username ? ` (@${escapeHtml(u.username)})` : '';
  return `${name || '匿名'}${uname} <code>${u.id}</code>`;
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

module.exports = { escapeHtml, fmtTs, displayName, userLabelHtml, isAdmin, formatPrefixedCaption };
