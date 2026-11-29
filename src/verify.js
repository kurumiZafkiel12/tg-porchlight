'use strict';

/**
 * 陌生人验证：三种题型 + 蜜罐陷阱
 *
 *  - buttons 按钮陷阱：点「我是真人」放行；陷阱按钮抓脚本
 *  - math    算术题：四选一，答错自动换题
 *  - emoji   表情找图：从 6 个表情里点出指定的那个（视觉型）
 *  - mix     混合：每题随机三选一（默认）
 *
 * 验证方式可在 ⚙️ 设置面板一键切换；VERIFY_MODE 环境变量指定初始值。
 * 蜜罐按钮在每种题型里都存在：点击累计 2 次自动拉黑（真人手滑 1 次仅警告）。
 * 答错/超时自动换题，不扣分。
 */

const store = require('./db');
const { config } = require('./config');
const { userLabelHtml } = require('./util');

const TRAP_TEXTS = ['⚡ 免验证直接进入', '🎁 点击领取通道', '🔓 一键跳过验证'];
const VERIFY_MODE_LABELS = { buttons: '按钮陷阱', math: '算术题', emoji: '表情找图', mix: '混合随机' };

const CHALLENGE_TTL = 5 * 60_000;
const states = new Map(); // userId -> { kind, answer, expiresAt }

const ri = (n) => Math.floor(Math.random() * n);
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = ri(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const NO_HTML = { link_preview_options: { is_disabled: true } };

function getVerifyMode() {
  return store.getSetting('verify_mode', config.VERIFY_MODE);
}

function trapButton() {
  return { text: TRAP_TEXTS[ri(TRAP_TEXTS.length)], callback_data: 'vf:trap' };
}

/* ---------------- 三种题型 ---------------- */

function buttonsChallenge() {
  const ok = { text: '✅ 我是真人，进入对话', callback_data: 'vf:ok' };
  const row = Math.random() < 0.5 ? [ok, trapButton()] : [trapButton(), ok];
  return {
    text: '👋 你好，这里是站长的私人信箱。\n\n为过滤广告机器人，请点击下面的按钮完成验证（小心陷阱按钮）。',
    kb: [row],
    state: { kind: 'buttons', answer: 'ok' },
  };
}

function mathChallenge() {
  const gen = [
    () => { const a = 1 + ri(19), b = 1 + ri(19); return { q: `${a} + ${b}`, ans: a + b }; },
    () => { const a = 5 + ri(15), b = 1 + ri(a - 1); return { q: `${a} − ${b}`, ans: a - b }; },
    () => { const a = 2 + ri(8), b = 2 + ri(8); return { q: `${a} × ${b}`, ans: a * b }; },
  ][ri(3)]();
  const opts = new Set([gen.ans]);
  for (let t = 0; opts.size < 4 && t < 50; t++) {
    const delta = ri(11) - 5; // -5..5
    const cand = delta === 0 ? gen.ans + 1 + ri(5) : gen.ans + delta;
    if (cand > 0) opts.add(cand);
  }
  const arr = shuffle([...opts]);
  const kb = [
    arr.slice(0, 2).map((v) => ({ text: String(v), callback_data: `vf:m:${v}` })),
    arr.slice(2, 4).map((v) => ({ text: String(v), callback_data: `vf:m:${v}` })),
  ];
  return {
    text: `🧮 <b>算术验证</b>\n\n请计算并点击正确结果：\n<b>${gen.q} = ?</b>`,
    kb,
    state: { kind: 'math', answer: String(gen.ans) },
  };
}

const EMOJI_POOL = ['🐶', '🐱', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🐰', '🐺', '🦝', '🐴', '🐔', '🐧'];
function emojiChallenge() {
  const chosen = shuffle([...EMOJI_POOL]).slice(0, 6);
  const ti = ri(6);
  const kb = [
    chosen.slice(0, 3).map((e, i) => ({ text: e, callback_data: `vf:e:${i}` })),
    chosen.slice(3, 6).map((e, i) => ({ text: e, callback_data: `vf:e:${i + 3}` })),
  ];
  return {
    text: `👀 <b>看图找一找</b>\n\n下面有 6 个表情，点击其中的 <b>${chosen[ti]}</b>：`,
    kb,
    state: { kind: 'emoji', answer: ti },
  };
}

/* ---------------- 出题 / 换题 ---------------- */

function buildChallenge() {
  const mode = getVerifyMode();
  const kinds = ['buttons', 'math', 'emoji'];
  const kind = mode === 'mix' ? kinds[ri(kinds.length)] : (kinds.includes(mode) ? mode : 'buttons');
  const c = kind === 'math' ? mathChallenge() : kind === 'emoji' ? emojiChallenge() : buttonsChallenge();
  // buttons 题型第一行已含陷阱按钮，底部只放换题按钮避免出现两个陷阱按钮
  if (kind === 'buttons') {
    c.kb.push([{ text: '🔄 换一题', callback_data: 'vf:skip' }]);
  } else {
    c.kb.push([{ text: '🔄 换一题', callback_data: 'vf:skip' }, trapButton()]);
  }
  return {
    text: c.text,
    reply_markup: { inline_keyboard: c.kb },
    state: { kind: c.state.kind, answer: c.state.answer, expiresAt: Date.now() + CHALLENGE_TTL },
  };
}

function getPending(userId) {
  const st = states.get(userId);
  if (!st) return null;
  if (Date.now() > st.expiresAt) {
    states.delete(userId);
    return null;
  }
  return st;
}

/** 定期清理过期的验证状态，防止内存累积 */
function pruneStates() {
  const now = Date.now();
  for (const [uid, st] of states.entries()) {
    if (now > st.expiresAt) states.delete(uid);
  }
}

/** 给未验证的访客出一道新题 */
async function sendChallenge(ctx, userId) {
  const c = buildChallenge();
  states.set(userId, c.state);
  await ctx.reply(c.text, { parse_mode: 'HTML', reply_markup: c.reply_markup, ...NO_HTML });
}

/** 在原消息上换一道新题（不刷屏） */
async function rechallenge(ctx, userId) {
  const c = buildChallenge();
  states.set(userId, c.state);
  try {
    await ctx.editMessageText(c.text, { parse_mode: 'HTML', reply_markup: c.reply_markup });
  } catch { /* 消息可能无法编辑，忽略 */ }
}

/* ---------------- 回调处理 ---------------- */

async function doPass(ctx, deps, userId) {
  store.setVerified(userId);
  states.delete(userId);
  const customWelcome = store.welcomeMessage().trim();
  const passText = customWelcome
    ? `✅ 验证通过！\n\n${customWelcome}`
    : '✅ 验证通过，现在可以直接发消息了。';
  try { await ctx.editMessageText(passText); } catch { /* 忽略 */ }
  await ctx.answerCallbackQuery({ text: '验证通过' }).catch(() => {});
  if (deps?.flushPending) await deps.flushPending(ctx.api, userId);
}

async function handleVerifyCallback(ctx, deps) {
  const from = ctx.from;
  if (!from) return;
  store.upsertUser(from);
  const user = store.getUser(from.id);
  const answer = (t) => ctx.answerCallbackQuery(t ? { text: t } : undefined).catch(() => {});

  if (user.banned) {
    await answer('你已被拉黑');
    return;
  }

  if (user.verified) {
    await answer('你已通过验证');
    return;
  }

  const data = ctx.callbackQuery.data;

  // 蜜罐陷阱：所有题型通用
  if (data === 'vf:trap') {
    const strikes = store.addStrike(from.id);
    if (strikes >= 2) {
      store.banUser(from.id, '验证蜜罐陷阱');
      states.delete(from.id);
      if (deps?.clearPending) deps.clearPending(from.id);
      try { await ctx.editMessageText('⛔ 验证失败：你被判定为机器人，已拉黑。'); } catch { /* 忽略 */ }
      await answer('已拉黑');
      await ctx.api.sendMessage(
        config.ADMIN_ID,
        `🚫 ${userLabelHtml(user)} 触发蜜罐陷阱 ${strikes} 次，已自动拉黑。\n解封：/unban <code>${from.id}</code>`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
    } else {
      await answer('⚠️ 这是陷阱按钮！再点一次就会被拉黑');
    }
    return;
  }

  if (data === 'vf:skip') {
    await answer('已换一题');
    await rechallenge(ctx, from.id);
    return;
  }

  const st = getPending(from.id);
  if (!st) {
    await answer('题目已过期，已换新题');
    await rechallenge(ctx, from.id);
    return;
  }

  // 严格校验当前题型，防止脚本伪造 vf:ok 绕过 math / emoji 验证
  if (data === 'vf:ok') {
    if (st.kind === 'buttons') {
      await doPass(ctx, deps, from.id);
    } else {
      await answer('❌ 验证方式不匹配，已换新题');
      await rechallenge(ctx, from.id);
    }
    return;
  }

  if (data.startsWith('vf:m:') && st.kind === 'math') {
    const input = data.slice(5);
    if (input === st.answer) {
      await doPass(ctx, deps, from.id);
    } else {
      await answer('❌ 答错了，自动换一题');
      await rechallenge(ctx, from.id);
    }
    return;
  }

  if (data.startsWith('vf:e:') && st.kind === 'emoji') {
    const input = data.slice(5);
    if (Number(input) === st.answer) {
      await doPass(ctx, deps, from.id);
    } else {
      await answer('❌ 答错了，自动换一题');
      await rechallenge(ctx, from.id);
    }
    return;
  }

  await answer('题目已更新，请重新作答');
  await rechallenge(ctx, from.id);
}

module.exports = {
  states,
  buildChallenge,
  sendChallenge,
  handleVerifyCallback,
  getPending,
  pruneStates,
  getVerifyMode,
  VERIFY_MODE_LABELS,
};
