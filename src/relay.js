'use strict';

/**
 * 核心转发逻辑：访客 ↔ 站长 私聊直达（nfd 风格）
 *
 *  - 访客消息 → copyMessage 到站长账号（保留原始媒体，不带转发头）
 *  - 站长「回复」任意一条转发的消息或访客名片 → 回传给对应访客
 *  - 双方编辑文字/说明 → 对侧副本同步修改（按 user_id + user_msg_id 精确定位）
 *  - 内置 CAS 持久拦截、防刷屏限流、信任白名单豁免、离开自动回复
 */

const store = require('./db');
const { config } = require('./config');
const { escapeHtml, fmtTs, userLabelHtml, displayName, formatPrefixedCaption } = require('./util');
const { sendChallenge, getPending } = require('./verify');
const panel = require('./panel');

/** 验证期间暂存的消息队列：userId -> { msgs: [], updatedAt: number } */
const pending = new Map();
const PENDING_LIMIT = 10;
const PENDING_TTL_MS = 30 * 60_000;

/** 访客滑动窗口限流记录：userId -> number[] (timestamps) */
const rateBuckets = new Map();
const rateNoticeAt = new Map();

/* ---------------- 工具 ---------------- */

function contentOf(m) {
  if (!m) return { type: 'unknown', text: null, mediaId: null };
  if (m.text) return { type: 'text', text: m.text, mediaId: null };
  if (m.photo) return { type: 'photo', text: m.caption || '[图片]', mediaId: m.photo[m.photo.length - 1].file_id };
  if (m.sticker) return { type: 'sticker', text: `[贴纸 ${m.sticker.emoji || ''}]`.trim(), mediaId: m.sticker.file_id };
  if (m.animation) return { type: 'animation', text: m.caption || '[动图]', mediaId: m.animation.file_id };
  if (m.video) return { type: 'video', text: m.caption || '[视频]', mediaId: m.video.file_id };
  if (m.video_note) return { type: 'video_note', text: '[视频留言]', mediaId: m.video_note.file_id };
  if (m.voice) return { type: 'voice', text: '[语音]', mediaId: m.voice.file_id };
  if (m.audio) return { type: 'audio', text: m.caption || '[音频]', mediaId: m.audio.file_id };
  if (m.document) return { type: 'document', text: m.caption || m.document.file_name || '[文件]', mediaId: m.document.file_id };
  if (m.location) return { type: 'location', text: `[位置 ${m.location.latitude},${m.location.longitude}]`, mediaId: null };
  if (m.contact) return { type: 'contact', text: `[联系人 ${m.contact.phone_number}]`, mediaId: null };
  return { type: 'other', text: '[不支持的消息类型]', mediaId: null };
}

const NO_HTML = { link_preview_options: { is_disabled: true } };

function visitorCard(user, kind) {
  const title = kind === 'new' ? '🆕 新访客来访' : '🔄 访客资料更新';
  const extra = kind === 'new'
    ? `🕒 首次联系：${fmtTs(user.first_seen)}`
    : 'ℹ️ 上方名片信息已过期，以本条为准';
  const buttons = [[
    { text: '🚫 封禁', callback_data: `ban:ask:${user.id}` },
    { text: '👤 用户主页', url: `tg://user?id=${user.id}` },
  ]];
  return {
    text:
      `<b>${title}</b>\n` +
      `👤 ${userLabelHtml(user)}\n` +
      `${extra}\n` +
      (user.banned ? '⛔ 该用户当前处于封禁状态\n' : '') +
      '（消息会紧随本卡片之后到达，回复消息或本卡片均可回信）',
    options: { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons }, ...NO_HTML },
  };
}

/** 清理超时的未验证暂存队列与限流桶 */
function prunePending() {
  const now = Date.now();
  for (const [uid, entry] of pending.entries()) {
    if (now - entry.updatedAt > PENDING_TTL_MS) pending.delete(uid);
  }
  const winMs = Math.max(1, config.RATE_LIMIT_WINDOW_SEC) * 1000;
  for (const [uid, tsList] of rateBuckets.entries()) {
    const fresh = tsList.filter((t) => now - t < winMs);
    if (fresh.length === 0) {
      rateBuckets.delete(uid);
      rateNoticeAt.delete(uid);
    } else {
      rateBuckets.set(uid, fresh);
    }
  }
}

function clearPending(userId) {
  pending.delete(userId);
}

/** 滑动窗口防刷屏检查：超限返回 true */
function isRateLimited(userId) {
  if (!store.rateLimitOn() || config.RATE_LIMIT_MAX <= 0 || config.RATE_LIMIT_WINDOW_SEC <= 0) {
    return false;
  }
  const now = Date.now();
  const winMs = config.RATE_LIMIT_WINDOW_SEC * 1000;
  const arr = (rateBuckets.get(userId) || []).filter((t) => now - t < winMs);
  if (arr.length >= config.RATE_LIMIT_MAX) {
    rateBuckets.set(userId, arr);
    return true;
  }
  arr.push(now);
  rateBuckets.set(userId, arr);
  return false;
}

/* ---------------- 访客侧 ---------------- */

/** 查 CAS 全球广告号黑名单；网络异常时放行（fail-open） */
async function casCheck(userId) {
  try {
    const res = await fetch(`https://api.cas.chat/check?user_id=${userId}`, { signal: AbortSignal.timeout(8000) });
    const data = await res.json();
    return !!(data && data.ok && (data.results?.length > 0 || data.result?.reasons?.length > 0));
  } catch {
    return false;
  }
}

/**
 * 统一 CAS 检查（首次联网查询，后续持久化命中持续拦截，不再漏放第二条消息）。
 * 被拦截返回 false，允许继续返回 true。
 */
async function ensureCasClear(api, user) {
  if (!config.ENABLE_CAS || user.trusted) return true;
  let bad = !!user.cas_bad;
  if (!user.cas_checked) {
    bad = await casCheck(user.id);
    store.setCasChecked(user.id, bad);
  }
  if (!bad) return true;
  if (Date.now() - (user.last_cas_notice || 0) > 86_400_000) {
    store.markCasNotice(user.id);
    await api.sendMessage(
      config.ADMIN_ID,
      `🛡️ CAS 黑名单用户 ${userLabelHtml(store.getUser(user.id))} 尝试私聊，已静默拦截。`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  }
  return false;
}

/** 验证通过后，把暂存的消息按原顺序补发给站长（补发同样过屏蔽词检查） */
async function flushPending(api, userId) {
  const entry = pending.get(userId);
  pending.delete(userId);
  if (!entry || !entry.msgs.length) return;
  for (const msg of entry.msgs) {
    try {
      const user = store.getUser(userId);
      if (!user || user.banned) break;
      await relayMessage(api, msg, false);
    } catch (e) {
      console.error('[flushPending] 补发失败:', e.message);
    }
  }
}

/** 把一条访客消息转发给站长（含名片、屏蔽词检查、离开回复、落库）；被拦截返回 false */
async function relayMessage(api, msg, profileChanged) {
  const from = msg.from;
  const user = store.getUser(from.id);

  // 名片：首次来访发新访客卡片，之后资料有变化才发更新卡片；记录 admin_msg_id 支持回复名片直达
  if (!user.announced) {
    const card = visitorCard(user, 'new');
    const cardSent = await api.sendMessage(config.ADMIN_ID, card.text, card.options);
    store.setAnnounced(from.id);
    store.logMessage({
      userId: from.id, direction: 'card', type: 'card', text: null, mediaId: null,
      userMsgId: null, adminMsgId: cardSent.message_id,
    });
  } else if (profileChanged) {
    const card = visitorCard(user, 'update');
    const cardSent = await api.sendMessage(config.ADMIN_ID, card.text, card.options);
    store.logMessage({
      userId: from.id, direction: 'card', type: 'card', text: null, mediaId: null,
      userMsgId: null, adminMsgId: cardSent.message_id,
    });
  }

  // 屏蔽词检查放在转发前的唯一入口（信任白名单豁免）
  if (store.filterOn() && !user.trusted) {
    const hit = store.matchBlockword(msg.text || msg.caption || '');
    if (hit) {
      await handleBlockHit(api, user, hit);
      return false;
    }
  }

  // 每条转发的消息自带署名 + 操作按钮；媒体说明安全截断至 1024 字符
  const tag = panel.senderTag(user);
  const copyOpts = { reply_markup: panel.msgActionKb(user) };
  if (msg.caption) copyOpts.caption = formatPrefixedCaption(tag, msg.caption);
  const sent = await api.copyMessage(config.ADMIN_ID, msg.chat.id, msg.message_id, copyOpts);
  const c = contentOf(msg);
  store.logMessage({
    userId: from.id,
    direction: 'in',
    type: c.type,
    text: c.text,
    mediaId: c.mediaId,
    userMsgId: msg.message_id,
    adminMsgId: sent.message_id,
  });

  // 离开自动回复：每访客每小时最多触发一次，不影响消息正常送达站长
  if (store.awayOn() && Date.now() - (user.last_away_notice || 0) > 3600_000) {
    store.markAwayNotice(from.id);
    await api.sendMessage(from.id, store.awayMessage(), NO_HTML).catch(() => {});
  }

  return true;
}

/** 命中屏蔽词：拦截 + 通知站长 + 触发自动封禁判定 */
async function handleBlockHit(api, user, word) {
  store.addHit(user.id, word);
  const win = store.autobanWindowMin();
  const max = store.autobanMax();
  const count = store.countHits(user.id, win);
  await api.sendMessage(
    config.ADMIN_ID,
    `⛔ 已拦截 ${userLabelHtml(user)} 的消息，命中屏蔽词「${escapeHtml(word)}」` +
      `（${win} 分钟内第 ${count} 次）`,
    { parse_mode: 'HTML', ...NO_HTML }
  ).catch(() => {});
  if (store.autobanOn() && count >= max) {
    store.banUser(user.id, `自动封禁：${win} 分钟内命中屏蔽词 ${count} 次`);
    store.resetHits(user.id);
    clearPending(user.id);
    await api.sendMessage(
      config.ADMIN_ID,
      `🤖 已自动封禁 ${userLabelHtml(user)}。\n解封：/unban <code>${user.id}</code>`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  }
}

/** 入口：处理非管理端私聊里的消息 */
async function handleUserMessage(ctx) {
  if (ctx.chat?.type !== 'private') return;
  const msg = ctx.msg;
  const from = ctx.from;
  if (!msg || !from || from.is_bot) return;

  // 访客侧未知命令不转发、不回复（/start /help 已在命令层处理）
  if (msg.text?.startsWith('/')) return;

  const { changed } = store.upsertUser(from);
  const user = store.getUser(from.id);

  // 已封禁：静默丢弃
  if (user.banned) return;

  // CAS 黑名单持久拦截
  if (!(await ensureCasClear(ctx.api, user))) return;

  // 未验证：暂存 + 出验证题
  if (!user.verified) {
    const entry = pending.get(from.id) || { msgs: [], updatedAt: Date.now() };
    if (entry.msgs.length === 0 || !getPending(from.id)) {
      await sendChallenge(ctx, from.id);
    } else if (entry.msgs.length < PENDING_LIMIT) {
      await ctx.reply('请先完成上方的验证题目，通过后你的消息会送达。', NO_HTML);
    }
    if (entry.msgs.length < PENDING_LIMIT) entry.msgs.push(msg);
    entry.updatedAt = Date.now();
    pending.set(from.id, entry);
    return;
  }

  // 防刷屏限流（信任白名单豁免）
  if (!user.trusted && isRateLimited(from.id)) {
    const now = Date.now();
    if (now - (rateNoticeAt.get(from.id) || 0) > config.RATE_LIMIT_WINDOW_SEC * 1000) {
      rateNoticeAt.set(from.id, now);
      await ctx.reply('⏳ 发送太快啦，请稍等几秒再发。', NO_HTML).catch(() => {});
    }
    return;
  }

  await relayMessage(ctx.api, msg, changed);
}

/** 访客编辑了已转发的消息 → 按 user_id + user_msg_id 精确定位并同步修改站长侧副本 */
async function handleUserEdit(ctx) {
  if (ctx.chat?.type !== 'private') return;
  const em = ctx.msg;
  const from = ctx.from;
  if (!em || !from || em.text?.startsWith('/')) return;
  const row = store.findByUserMsgId(from.id, em.message_id);
  if (!row || row.direction !== 'in') return;

  const user = store.getUser(row.user_id);
  if (!user || user.banned) return;

  // 防编辑偷改（信任白名单豁免）
  if (store.filterOn() && !user.trusted) {
    const hit = store.matchBlockword(em.text || em.caption || '');
    if (hit) {
      await handleBlockHit(ctx.api, user, hit);
      return;
    }
  }

  try {
    const markup = panel.msgActionKb(user);
    if (em.text != null) {
      await ctx.api.editMessageText(config.ADMIN_ID, row.admin_msg_id, em.text, { reply_markup: markup });
    } else if (em.caption != null) {
      const tag = panel.senderTag(user);
      await ctx.api.editMessageCaption(config.ADMIN_ID, row.admin_msg_id, {
        caption: formatPrefixedCaption(tag, em.caption),
        reply_markup: markup,
      });
    }
  } catch (e) {
    if (!String(e.message).includes('message is not modified')) {
      console.error('[handleUserEdit] 同步编辑失败:', e.message);
    }
  }
}

/* ---------------- 管理端侧 ---------------- */

async function handleAdminMessage(ctx) {
  if (ctx.chat?.type !== 'private') return;
  const msg = ctx.msg;
  if (!msg) return;

  // 按钮层：底栏面板文本 + 输入模式捕获
  if (panel.handleAdminText(ctx)) return;
  if (msg.text?.startsWith('/')) return;

  const replyTo = msg.reply_to_message;
  if (!replyTo) {
    await ctx.reply(
      '回复任意一条用户消息或访客名片即可回信给对方；\n也可用底栏 [📊 统计 / 📋 封禁 / 🗒️ 屏蔽词 / ⚙️ 设置] 打开面板，或 /help 查看全部命令。',
      NO_HTML
    );
    return;
  }

  const row = store.findByAdminMsgId(replyTo.message_id);
  if (!row) {
    await ctx.reply('找不到这条消息对应的用户（可能记录已过期），请回复较新的用户消息。', NO_HTML);
    return;
  }

  try {
    const sent = await ctx.api.copyMessage(row.user_id, config.ADMIN_ID, msg.message_id);
    const c = contentOf(msg);
    store.logMessage({
      userId: row.user_id,
      direction: 'out',
      type: c.type,
      text: c.text,
      mediaId: c.mediaId,
      userMsgId: sent.message_id,
      adminMsgId: msg.message_id,
    });
    const user = store.getUser(row.user_id);
    if (user?.banned) {
      await ctx.reply(
        `ℹ️ 消息已送达 ${displayName(user)}，但该用户目前仍处于封禁状态（其回复不会被转发）。`,
        { parse_mode: 'HTML', ...NO_HTML }
      ).catch(() => {});
    }
  } catch (e) {
    const user = store.getUser(row.user_id);
    await ctx.reply(
      `⚠️ 发送给 ${user ? displayName(user) : row.user_id} 失败：${escapeHtml(e.message || '未知错误')}` +
        '\n（对方可能已拉黑本 Bot 或注销了账号）',
      { parse_mode: 'HTML', ...NO_HTML }
    );
  }
}

async function handleAdminEdit(ctx) {
  if (ctx.chat?.type !== 'private') return;
  const em = ctx.msg;
  if (!em || em.text?.startsWith('/')) return;
  const row = store.findByAdminMsgId(em.message_id);
  if (!row || row.direction !== 'out') return;
  try {
    if (em.text != null) {
      await ctx.api.editMessageText(row.user_id, row.user_msg_id, em.text);
    } else if (em.caption != null) {
      await ctx.api.editMessageCaption(row.user_id, row.user_msg_id, { caption: em.caption });
    }
  } catch (e) {
    if (!String(e.message).includes('message is not modified')) {
      console.error('[handleAdminEdit] 同步编辑失败:', e.message);
    }
  }
}

module.exports = {
  pending,
  rateBuckets,
  prunePending,
  clearPending,
  isRateLimited,
  ensureCasClear,
  flushPending,
  relayMessage,
  handleUserMessage,
  handleUserEdit,
  handleAdminMessage,
  handleAdminEdit,
  contentOf,
};
