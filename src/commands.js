'use strict';

/**
 * 命令层：管理端命令（仅站长可用）+ 访客侧 /start /help + 名片上的封禁按钮
 */

const store = require('./db');
const { config } = require('./config');
const { escapeHtml, fmtTs, userLabelHtml, displayName } = require('./util');
const { buildVerifyKeyboard, VERIFY_PROMPT } = require('./verify');

const NO_HTML = { link_preview_options: { is_disabled: true } };

/** 管理端判定：消息来自站长本人与 Bot 的私聊 */
function isAdmin(ctx) {
  return ctx.chat?.id === config.ADMIN_ID && ctx.from?.id === config.ADMIN_ID;
}

/** /ban /unban /r 等命令的目标解析：回复引用 > 数字 ID > @用户名 */
async function resolveTarget(ctx, arg) {
  const replyTo = ctx.msg?.reply_to_message;
  if (replyTo) {
    const row = store.findByAdminMsgId(replyTo.message_id);
    if (row) return store.getUser(row.user_id) || null;
  }
  arg = (arg || '').trim();
  if (!arg) return null;
  if (/^-?\d+$/.test(arg)) return store.getUser(Number(arg)) || null;
  if (arg.startsWith('@')) return store.findUserByUsername(arg) || null;
  return null;
}

/* ---------------- 管理端命令 ---------------- */

function cmdHelp(ctx) {
  ctx.reply(
    [
      '<b>🕰️ porchlight · 站长命令</b>',
      '',
      '<b>会话</b>',
      '/help — 本帮助',
      '/stats — 统计面板',
      '/id — 回复某条用户消息查看其 ID',
      '/r &lt;用户ID&gt; &lt;内容&gt; — 不引用消息直接回信（纯文本）',
      '',
      '<b>封禁</b>',
      '/ban — 回复用户消息封禁对方；或 /ban &lt;ID|@用户名&gt;',
      '/unban — 同上用法，解除封禁',
      '/banned — 封禁名单',
      '',
      '<b>屏蔽词</b>',
      '/addword &lt;词&gt; — 添加屏蔽词',
      '/delword &lt;词&gt; — 删除屏蔽词',
      '/words — 查看屏蔽词',
      '/filter_on /filter_off — 开关屏蔽词过滤',
      '',
      '<b>自动封禁</b>',
      '/autoban — 查看当前设置',
      '/autoban_set &lt;时间窗&gt; &lt;次数&gt; — 如 /autoban_set 10m 3 = 10 分钟内命中 3 次自动封',
      '/autoban_on /autoban_off — 开关自动封禁',
      '/autoban_reset &lt;ID&gt; — 清空某用户的命中记录',
      '',
      '<b>提示</b>：回复任意一条转发的用户消息即可回信；编辑已发出的消息会同步给对方。',
    ].join('\n'),
    { parse_mode: 'HTML', ...NO_HTML }
  );
}

function cmdStats(ctx) {
  const todayStart = new Date().setHours(0, 0, 0, 0);
  const s = store.stats(todayStart);
  const filter = store.filterOn() ? '开' : '关';
  const autoban = store.autobanOn()
    ? `开（${store.autobanWindowMin()} 分钟 ${store.autobanMax()} 次）`
    : '关';
  ctx.reply(
    [
      '📊 <b>统计面板</b>',
      '',
      `👥 用户总数：<b>${s.totalUsers}</b>（今日新增 ${s.newToday}）`,
      `💬 今日消息：收 ${s.inToday} / 发 ${s.outToday}`,
      `🔥 今日活跃用户：${s.activeToday}`,
      '',
      `⛔ 封禁中：${s.banned}`,
      `⚠️ 触发过蜜罐但未封：${s.strikes}`,
      `🗒️ 屏蔽词：${store.countWords()} 个（过滤：${filter}）`,
      `🤖 自动封禁：${autoban}`,
      '',
      `🗄️ 内容留存：${config.MESSAGE_LOG ? (config.RETENTION_DAYS > 0 ? `${config.RETENTION_DAYS} 天` : '永久') : '关闭（仅元数据）'}`,
    ].join('\n'),
    { parse_mode: 'HTML', ...NO_HTML }
  );
}

async function cmdBan(ctx) {
  const user = await resolveTarget(ctx, ctx.match);
  if (!user) {
    ctx.reply('用法：回复用户消息后发 /ban；或 /ban <用户ID|@用户名>。', NO_HTML);
    return;
  }
  if (user.banned) {
    ctx.reply('该用户已在封禁名单里。', NO_HTML);
    return;
  }
  store.banUser(user.id, '手动封禁');
  ctx.reply(`🚫 已封禁 ${userLabelHtml(user)}\n解封：/unban <code>${user.id}</code>`, { parse_mode: 'HTML' });
}

async function cmdUnban(ctx) {
  const user = await resolveTarget(ctx, ctx.match);
  if (!user) {
    ctx.reply('用法：/unban <用户ID|@用户名>。', NO_HTML);
    return;
  }
  if (!user.banned) {
    ctx.reply('该用户不在封禁名单里。', NO_HTML);
    return;
  }
  store.unbanUser(user.id);
  ctx.reply(`✅ 已解封 ${userLabelHtml(user)}，其消息将恢复转发。`, { parse_mode: 'HTML' });
}

function cmdBanned(ctx) {
  const list = store.listBanned();
  if (list.length === 0) {
    ctx.reply('封禁名单是空的。', NO_HTML);
    return;
  }
  const lines = list.map(
    (u) => `🚫 ${userLabelHtml(u)} — ${escapeHtml(u.ban_reason || '未注明')}，${fmtTs(u.banned_at)}`
  );
  ctx.reply(`<b>封禁名单（${list.length}）</b>\n\n${lines.join('\n')}`, { parse_mode: 'HTML' });
}

function cmdId(ctx) {
  const replyTo = ctx.msg?.reply_to_message;
  const row = replyTo && store.findByAdminMsgId(replyTo.message_id);
  if (row) {
    const user = store.getUser(row.user_id);
    ctx.reply(`🆔 <code>${row.user_id}</code>${user ? ' — ' + userLabelHtml(user) : ''}`, { parse_mode: 'HTML' });
  } else {
    ctx.reply('回复某条用户消息后再发 /id。', NO_HTML);
  }
}

async function cmdReplyDirect(ctx) {
  // /r <ID> <内容> 或 回复用户消息后 /r <内容>
  const arg = (ctx.match || '').trim();
  if (!arg) {
    ctx.reply('用法：/r <用户ID> <内容>，或回复用户消息后发 /r <内容>（纯文本）。', NO_HTML);
    return;
  }
  let target = null;
  let text = arg;
  const m = arg.match(/^(\d+)\s+([\s\S]+)$/);
  if (m) {
    target = store.getUser(Number(m[1]));
    text = m[2];
  } else {
    const row = ctx.msg.reply_to_message && store.findByAdminMsgId(ctx.msg.reply_to_message.message_id);
    target = row && store.getUser(row.user_id);
  }
  if (!target) {
    ctx.reply('找不到目标用户，请检查 ID 或改为回复用户消息。', NO_HTML);
    return;
  }
  try {
    const sent = await ctx.api.sendMessage(target.id, text);
    store.logMessage({
      userId: target.id, direction: 'out', type: 'text', text,
      userMsgId: sent.message_id, adminMsgId: ctx.msg.message_id,
    });
  } catch (e) {
    ctx.reply(`⚠️ 发送失败：${escapeHtml(e.message || '')}`, NO_HTML);
  }
}

/* ---- 屏蔽词 ---- */

function cmdAddWord(ctx) {
  const word = (ctx.match || '').trim();
  if (!word) {
    ctx.reply('用法：/addword <词>（可一次加多个，用空格分隔）。', NO_HTML);
    return;
  }
  const added = word.split(/\s+/).filter((w) => store.addWord(w)).length;
  ctx.reply(`✅ 已添加 ${added} 个屏蔽词，当前共 ${store.countWords()} 个。`, NO_HTML);
}

function cmdDelWord(ctx) {
  const word = (ctx.match || '').trim();
  if (!word) {
    ctx.reply('用法：/delword <词>。', NO_HTML);
    return;
  }
  const removed = word.split(/\s+/).filter((w) => store.delWord(w)).length;
  ctx.reply(`🗑️ 已删除 ${removed} 个屏蔽词，当前共 ${store.countWords()} 个。`, NO_HTML);
}

function cmdWords(ctx) {
  const words = store.listWords();
  ctx.reply(
    words.length
      ? `<b>屏蔽词（${words.length}）</b>\n${escapeHtml(words.join('、'))}`
      : '还没有屏蔽词，用 /addword <词> 添加。',
    { parse_mode: 'HTML', ...NO_HTML }
  );
}

function cmdFilter(ctx, on) {
  store.setSetting('filter_on', on ? '1' : '0');
  ctx.reply(`屏蔽词过滤已${on ? '开启' : '关闭'}。`, NO_HTML);
}

/* ---- 自动封禁 ---- */

function cmdAutoban(ctx) {
  ctx.reply(
    [
      '<b>🤖 自动封禁</b>',
      `状态：${store.autobanOn() ? '开' : '关'}`,
      `规则：${store.autobanWindowMin()} 分钟内命中屏蔽词 ${store.autobanMax()} 次 → 自动封禁`,
      '',
      '/autoban_set 10m 3 — 修改规则（时间窗支持 m/h）',
      '/autoban_on /autoban_off /autoban_reset <ID>',
    ].join('\n'),
    { parse_mode: 'HTML', ...NO_HTML }
  );
}

function cmdAutobanSet(ctx) {
  const m = (ctx.match || '').trim().match(/^(\d+)\s*(m|h|分钟|小时)?\s+(\d+)$/i);
  if (!m) {
    ctx.reply('用法：/autoban_set 10m 3（10 分钟内命中 3 次自动封禁）。', NO_HTML);
    return;
  }
  const minutes = Number(m[1]) * (/h|小时/i.test(m[2] || 'm') ? 60 : 1);
  const max = Number(m[3]);
  store.setSetting('autoban_window_min', minutes);
  store.setSetting('autoban_max', max);
  ctx.reply(`✅ 自动封禁规则已更新：${minutes} 分钟内命中 ${max} 次。`, NO_HTML);
}

function cmdAutobanToggle(ctx, on) {
  store.setSetting('autoban_on', on ? '1' : '0');
  ctx.reply(`自动封禁已${on ? '开启' : '关闭'}。`, NO_HTML);
}

async function cmdAutobanReset(ctx) {
  const user = await resolveTarget(ctx, ctx.match);
  if (!user) {
    ctx.reply('用法：/autoban_reset <用户ID|@用户名>。', NO_HTML);
    return;
  }
  store.resetHits(user.id);
  ctx.reply(`✅ 已清空 ${userLabelHtml(user)} 的屏蔽词命中记录。`, { parse_mode: 'HTML' });
}

/* ---------------- 访客侧命令 ---------------- */

async function cmdUserStart(ctx) {
  const from = ctx.from;
  store.upsertUser(from);
  const user = store.getUser(from.id);
  if (user.banned) return; // 封禁用户静默
  if (!user.verified) {
    await ctx.reply(VERIFY_PROMPT, { reply_markup: buildVerifyKeyboard(), ...NO_HTML });
    return;
  }
  ctx.reply(
    '👋 你好，欢迎回来！直接发送消息即可联系站长，文字、图片、文件都可以。',
    NO_HTML
  );
}

function cmdUserHelp(ctx) {
  const user = ctx.from && store.getUser(ctx.from.id);
  if (user?.banned) return;
  ctx.reply('直接发送消息即可联系站长；/start 重新开始。', NO_HTML);
}

/* ---------------- 名片上的封禁按钮 ---------------- */

async function handleBanCallback(ctx) {
  if (!isAdmin(ctx)) return;
  const parts = ctx.callbackQuery.data.split(':'); // ban:ask:<id> | ban:yes:<id> | ban:no
  if (parts[1] === 'ask') {
    const user = store.getUser(Number(parts[2]));
    if (!user) {
      await ctx.answerCallbackQuery({ text: '用户不存在' });
      return;
    }
    if (user.banned) {
      await ctx.answerCallbackQuery({ text: '该用户已在封禁名单里' });
      return;
    }
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `确认封禁 ${userLabelHtml(user)} ？`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ 确认封禁', callback_data: `ban:yes:${user.id}` },
            { text: '❌ 取消', callback_data: 'ban:no' },
          ]],
        },
      }
    );
  } else if (parts[1] === 'yes') {
    const user = store.getUser(Number(parts[2]));
    if (user) {
      store.banUser(user.id, '名片按钮封禁');
      await ctx.answerCallbackQuery({ text: '已封禁' });
      await ctx.editMessageText(
        `🚫 已封禁 ${userLabelHtml(user)}\n解封：/unban <code>${user.id}</code>`,
        { parse_mode: 'HTML' }
      );
    } else {
      await ctx.answerCallbackQuery({ text: '用户不存在' });
    }
  } else if (parts[1] === 'no') {
    await ctx.answerCallbackQuery({ text: '已取消' });
    try { await ctx.deleteMessage(); } catch { /* 忽略 */ }
  }
}

/* ---------------- 注册 ---------------- */

function registerCommands(bot) {
  // ---- /help：管理端和访客侧共用一个注册（避免中间件链拦截） ----
  bot.command('help', (ctx) => {
    if (isAdmin(ctx)) { cmdHelp(ctx); return; }
    if (ctx.chat.id !== config.ADMIN_ID) cmdUserHelp(ctx);
  });

  // ---- 管理端（站长私聊） ----
  bot.command('stats', (ctx) => { if (isAdmin(ctx)) cmdStats(ctx); });
  bot.command('ban', (ctx) => { if (isAdmin(ctx)) cmdBan(ctx); });
  bot.command('unban', (ctx) => { if (isAdmin(ctx)) cmdUnban(ctx); });
  bot.command('banned', (ctx) => { if (isAdmin(ctx)) cmdBanned(ctx); });
  bot.command('id', (ctx) => { if (isAdmin(ctx)) cmdId(ctx); });
  bot.command('r', (ctx) => { if (isAdmin(ctx)) cmdReplyDirect(ctx); });
  bot.command('addword', (ctx) => { if (isAdmin(ctx)) cmdAddWord(ctx); });
  bot.command('delword', (ctx) => { if (isAdmin(ctx)) cmdDelWord(ctx); });
  bot.command('words', (ctx) => { if (isAdmin(ctx)) cmdWords(ctx); });
  bot.command('filter_on', (ctx) => { if (isAdmin(ctx)) cmdFilter(ctx, true); });
  bot.command('filter_off', (ctx) => { if (isAdmin(ctx)) cmdFilter(ctx, false); });
  bot.command('autoban', (ctx) => { if (isAdmin(ctx)) cmdAutoban(ctx); });
  bot.command('autoban_set', (ctx) => { if (isAdmin(ctx)) cmdAutobanSet(ctx); });
  bot.command('autoban_on', (ctx) => { if (isAdmin(ctx)) cmdAutobanToggle(ctx, true); });
  bot.command('autoban_off', (ctx) => { if (isAdmin(ctx)) cmdAutobanToggle(ctx, false); });
  bot.command('autoban_reset', (ctx) => { if (isAdmin(ctx)) cmdAutobanReset(ctx); });

  // ---- 访客侧 ----
  bot.command('start', (ctx) => {
    if (ctx.chat.id === config.ADMIN_ID) { cmdHelp(ctx); return; }
    cmdUserStart(ctx);
  });

  // ---- 名片封禁按钮（回调查询） ----
  bot.callbackQuery(/^ban:(ask|yes|no)/, handleBanCallback);
}

/** 给 Telegram 注册命令菜单：站长看全量，普通用户只看 start/help */
async function setupCommandMenus(api) {
  try {
    await api.setMyCommands(
      [
        { command: 'start', description: '开始使用' },
        { command: 'help', description: '使用说明' },
      ],
      { scope: { type: 'bot_command_scope_all_private_chats' } }
    );
    await api.setMyCommands(
      [
        { command: 'help', description: '站长命令列表' },
        { command: 'stats', description: '统计面板' },
        { command: 'banned', description: '封禁名单' },
        { command: 'words', description: '屏蔽词列表' },
        { command: 'autoban', description: '自动封禁设置' },
      ],
      { scope: { type: 'bot_command_scope_chat', chat_id: config.ADMIN_ID } }
    );
  } catch (e) {
    console.error('[菜单注册失败]', e.message);
  }
}

module.exports = { registerCommands, setupCommandMenus, isAdmin };
