'use strict';

/**
 * 陌生人验证：按钮二选一 + 蜜罐陷阱
 *
 * 正确按钮「我是真人」放行；蜜罐按钮长得像"捷径"，群控脚本乱点会中招。
 * 真人手滑点一次只是警告，累计 2 次自动拉黑（可 /unban 解封）。
 */

const store = require('./db');
const { config } = require('./config');
const { userLabelHtml } = require('./util');

// 蜜罐按钮的文案：刻意做成"省事入口"的样子，引诱脚本去点
const TRAP_TEXTS = [
  '⚡ 免验证直接进入',
  '🎁 点击领取通道',
  '🔓 一键跳过验证',
];

function buildVerifyKeyboard() {
  const ok = { text: '✅ 我是真人，进入对话', callback_data: 'vf:ok' };
  const trap = { text: TRAP_TEXTS[Math.floor(Math.random() * TRAP_TEXTS.length)], callback_data: 'vf:trap' };
  const row = Math.random() < 0.5 ? [ok, trap] : [trap, ok];
  return { inline_keyboard: [row] };
}

const VERIFY_PROMPT =
  '👋 你好，这里是站长的私人信箱。\n\n' +
  '为了过滤广告机器人，请先点击下方按钮完成验证，' +
  '通过后即可直接发送消息。';

/**
 * 处理 vf:ok / vf:trap 回调。
 * deps.flushPending(api, userId)：验证通过后补发验证期间暂存的消息。
 */
async function handleVerifyCallback(ctx, deps) {
  const from = ctx.from;
  if (!from) return;
  store.upsertUser(from);
  const user = store.getUser(from.id);
  if (user.banned) {
    await ctx.answerCallbackQuery({ text: '你已被拉黑' });
    return;
  }

  if (ctx.callbackQuery.data === 'vf:ok') {
    if (!user.verified) {
      store.setVerified(from.id);
      try {
        await ctx.editMessageText('✅ 验证通过，现在可以直接发消息了。');
      } catch { /* 消息可能已被编辑过，忽略 */ }
      await ctx.answerCallbackQuery({ text: '验证通过' });
      await deps.flushPending(ctx.api, from.id);
    } else {
      await ctx.answerCallbackQuery({ text: '你已通过验证' });
    }
    return;
  }

  // ---- 蜜罐陷阱 ----
  const strikes = store.addStrike(from.id);
  if (strikes >= 2) {
    store.banUser(from.id, '验证蜜罐陷阱');
    try { await ctx.editMessageText('⛔ 验证失败：你被判定为机器人，已拉黑。'); } catch { /* 忽略 */ }
    await ctx.answerCallbackQuery({ text: '已拉黑' });
    await ctx.api.sendMessage(
      config.ADMIN_ID,
      `🚫 ${userLabelHtml(user)} 触发蜜罐陷阱 ${strikes} 次，已自动拉黑。\n解封：/unban <code>${from.id}</code>`,
      { parse_mode: 'HTML' }
    );
  } else {
    await ctx.answerCallbackQuery({
      text: '⚠️ 这是陷阱按钮！再点一次就会被拉黑',
      show_alert: true,
    });
  }
}

module.exports = { buildVerifyKeyboard, VERIFY_PROMPT, handleVerifyCallback };
