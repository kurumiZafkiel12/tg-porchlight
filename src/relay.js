'use strict';

/**
 * 核心转发逻辑：访客 ↔ 站长 私聊直达（nfd 风格）
 *
 *  - 访客消息 → copyMessage 到站长账号（保留原始媒体，不带转发头）
 *  - 站长「回复」任意一条转发的消息 → 回传给对应访客
 *  - 双方编辑文字/说明 → 对侧副本同步修改（映射存 SQLite，重启不丢）
 *  - 首次联系发送访客名片；资料变更发送更新卡片
 */

const store = require('./db');
const { config } = require('./config');
const { escapeHtml, fmtTs, userLabelHtml, displayName } = require('./util');
const { sendChallenge, getPending } = require('./verify');
const panel = require('./panel');

/** 验证期间暂存的消息队列：userId -> [msg, ...] */
const pending = new Map();
const PENDING_LIMIT = 10;

/* ---------------- 工具 ---------------- */

/** 从 Telegram 消息里提取入库用的类型/文本/文件ID */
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
      `（消息会紧随本卡片之后到达，回复消息即可回信）`,
    options: { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons }, ...NO_HTML },
  };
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

/** 验证通过后，把暂存的消息按原顺序补发给站长（补发同样过屏蔽词检查） */
async function flushPending(api, userId) {
  const queue = pending.get(userId) || [];
  pending.delete(userId);
  for (const msg of queue) {
    try {
      await relayMessage(api, msg, false);
    } catch (e) {
      console.error('[flushPending] 补发失败:', e.message);
    }
  }
}

/** 把一条访客消息转发给站长（含名片、屏蔽词检查、落库）；被拦截返回 false */
async function relayMessage(api, msg, profileChanged) {
  const from = msg.from;
  const user = store.getUser(from.id);

  // 名片：首次来访发新访客卡片，之后资料有变化才发更新卡片
  if (!user.announced) {
    const card = visitorCard(user, 'new');
    await api.sendMessage(config.ADMIN_ID, card.text, card.options);
    store.setAnnounced(from.id);
  } else if (profileChanged) {
    const card = visitorCard(user, 'update');
    await api.sendMessage(config.ADMIN_ID, card.text, card.options);
  }

  // 屏蔽词检查放在转发前的唯一入口（正常消息与验证后补发的暂存消息都走这里）
  if (store.filterOn()) {
    const hit = store.matchBlockword(msg.text || msg.caption || '');
    if (hit) {
      await handleBlockHit(api, user, hit);
      return false;
    }
  }

  // 每条转发的消息都自带署名 + 操作按钮，实现全按钮交互
  // 媒体消息的说明文字前加「👤 署名：」前缀，一眼区分谁发的
  const tag = panel.senderTag(user);
  const copyOpts = { reply_markup: panel.msgActionKb(user) };
  if (msg.caption) copyOpts.caption = `👤 ${tag}：${msg.caption}`;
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
  );
  if (store.autobanOn() && count >= max) {
    store.banUser(user.id, `自动封禁：${win} 分钟内命中屏蔽词 ${count} 次`);
    store.resetHits(user.id);
    await api.sendMessage(
      config.ADMIN_ID,
      `🤖 已自动封禁 ${userLabelHtml(user)}。\n解封：/unban <code>${user.id}</code>`,
      { parse_mode: 'HTML' }
    );
  }
}

/** 入口：处理非管理端私聊里的消息 */
async function handleUserMessage(ctx) {
  const msg = ctx.msg;
  const from = ctx.from;
  if (!msg || !from || from.is_bot) return;

  // 访客侧未知命令不转发、不回复（/start /help 已在命令层处理）
  if (msg.text?.startsWith('/')) return;

  const { changed } = store.upsertUser(from);
  const user = store.getUser(from.id);

  // 已封禁：静默丢弃
  if (user.banned) return;

  // CAS 黑名单：首次联系查一次，命中则静默拦截（每天最多提醒站长一次）
  if (config.ENABLE_CAS && !user.cas_checked) {
    const bad = await casCheck(from.id);
    store.setCasChecked(from.id, bad);
    if (bad) {
      if (Date.now() - (user.last_cas_notice || 0) > 86_400_000) {
        store.markCasNotice(from.id);
        await ctx.api.sendMessage(
          config.ADMIN_ID,
          `🛡️ CAS 黑名单用户 ${userLabelHtml(store.getUser(from.id))} 尝试私聊，已静默拦截。`,
          { parse_mode: 'HTML' }
        );
      }
      return;
    }
  }

  // 未验证：暂存 + 出验证题（三种题型见 verify.js；补发时统一走 relayMessage 的屏蔽词检查）
  if (!user.verified) {
    const queue = pending.get(from.id) || [];
    if (queue.length === 0 || !getPending(from.id)) {
      await sendChallenge(ctx, from.id);
    } else if (queue.length < PENDING_LIMIT) {
      await ctx.reply('请先完成上方的验证题目，通过后你的消息会送达。', NO_HTML);
    }
    if (queue.length < PENDING_LIMIT) queue.push(msg);
    pending.set(from.id, queue);
    return;
  }

  await relayMessage(ctx.api, msg, changed);
}

/** 访客编辑了已转发的消息 → 同步修改站长侧副本；编辑后内容命中屏蔽词则拦截并计入自动封禁 */
async function handleUserEdit(ctx) {
  const em = ctx.msg;
  if (!em || em.text?.startsWith('/')) return;
  const row = store.findByUserMsgId(em.message_id);
  if (!row || row.direction !== 'in') return;

  // 防编辑偷改：先发正常话过验证/过审，再编辑成广告词是常见绕过手法
  if (store.filterOn()) {
    const hit = store.matchBlockword(em.text || em.caption || '');
    if (hit) {
      const user = store.getUser(row.user_id);
      if (user && !user.banned) await handleBlockHit(ctx.api, user, hit);
      return; // 不同步这次编辑
    }
  }

  try {
    const user = store.getUser(row.user_id);
    const markup = user ? panel.msgActionKb(user) : undefined;
    if (em.text != null) {
      await ctx.api.editMessageText(config.ADMIN_ID, row.admin_msg_id, em.text, { reply_markup: markup });
    } else if (em.caption != null) {
      const tag = user ? panel.senderTag(user) : '';
      await ctx.api.editMessageCaption(config.ADMIN_ID, row.admin_msg_id, {
        caption: `👤 ${tag}：${em.caption}`,
        reply_markup: markup,
      });
    }
  } catch (e) {
    console.error('[handleUserEdit] 同步编辑失败:', e.message);
  }
}

/* ---------------- 管理端侧 ---------------- */

/** 入口：处理站长私聊里的普通消息（命令已在命令层处理） */
async function handleAdminMessage(ctx) {
  const msg = ctx.msg;
  if (!msg) return;

  // 按钮层：底栏面板文本 + 输入模式捕获（命中则消息到此为止）
  if (panel.handleAdminText(ctx)) return;
  if (msg.text?.startsWith('/')) return; // 未知命令不转发、不提示

  const replyTo = msg.reply_to_message;
  if (!replyTo) {
    await ctx.reply(
      '回复任意一条用户消息即可回信给对方；\n也可用底栏 [📊 统计 / 📋 封禁 / 🗒️ 屏蔽词 / ⚙️ 设置] 打开面板，或 /help 查看全部命令。',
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
  } catch (e) {
    const user = store.getUser(row.user_id);
    await ctx.reply(
      `⚠️ 发送给 ${user ? displayName(user) : row.user_id} 失败：${escapeHtml(e.message || '未知错误')}` +
        '\n（对方可能已拉黑本 Bot 或注销了账号）',
      NO_HTML
    );
  }
}

/** 站长编辑了已发出的消息 → 同步修改访客侧副本 */
async function handleAdminEdit(ctx) {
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
    console.error('[handleAdminEdit] 同步编辑失败:', e.message);
  }
}

module.exports = {
  pending,
  flushPending,
  handleUserMessage,
  handleUserEdit,
  handleAdminMessage,
  handleAdminEdit,
  contentOf,
};
