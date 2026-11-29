'use strict';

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

module.exports = { escapeHtml, fmtTs, displayName, userLabelHtml };
