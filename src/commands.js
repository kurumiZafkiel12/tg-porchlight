'use strict';

/**
 * 命令层：管理端命令（仅站长可用）+ 访客侧 /start /help + 名片上的封禁按钮
 */

const store = require('./db');
const { config } = require('./config');
const { isAdmin, escapeHtml, fmtTs, userLabelHtml } = require('./util');
const { sendChallenge } = require('./verify');
const relay = require('./relay');
const panel = require('./panel');

const NO_HTML = { link_preview_options: { is_disabled: true } };

/** /ban /unban /trust /r 等命令的目标解析：回复引用 > 数字 ID > @用户名 */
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
  ctx.reply(panel.HELP_TEXT, {
    parse_mode: 'HTML',
    reply_markup: panel.buildHelpKb(),
    ...NO_HTML,
  });
}

function cmdStats(ctx) {
  panel.sendStats(ctx).catch((e) => console.error('[cmdStats]', e.message));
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
  relay.clearPending(user.id);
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
  panel.sendBans(ctx, 0).catch((e) => console.error('[cmdBanned]', e.message));
}

async function cmdTrust(ctx, trusted) {
  const user = await resolveTarget(ctx, ctx.match);
  if (!user) {
    ctx.reply(`用法：回复用户消息后发 ${trusted ? '/trust' : '/untrust'}；或 ${trusted ? '/trust' : '/untrust'} <用户ID|@用户名>。`, NO_HTML);
    return;
  }
  if (user.banned && trusted) {
    ctx.reply('该用户处于封禁状态，请先 /unban 解封后再加入信任白名单。', NO_HTML);
    return;
  }
  store.setTrusted(user.id, trusted);
  ctx.reply(
    trusted
      ? `⭐ 已将 ${userLabelHtml(user)} 加入信任白名单（豁免屏蔽词过滤与防刷屏限流）。`
      : `已将 ${userLabelHtml(user)} 移出信任白名单。`,
    { parse_mode: 'HTML', ...NO_HTML }
  );
}

function cmdTrusted(ctx) {
  const list = store.listTrusted();
  if (list.length === 0) {
    ctx.reply('信任白名单是空的。回复用户消息发 /trust 或点消息下方的 [☆ 信任] 按钮即可添加。', NO_HTML);
    return;
  }
  const lines = list.slice(0, 50).map((u) => `⭐ ${userLabelHtml(u)}（最近活跃 ${fmtTs(u.last_seen)}）`);
  ctx.reply(`<b>⭐ 信任白名单（${list.length}）</b>\n\n${lines.join('\n')}`, { parse_mode: 'HTML', ...NO_HTML });
}

function cmdId(ctx) {
  const replyTo = ctx.msg?.reply_to_message;
  const row = replyTo && store.findByAdminMsgId(replyTo.message_id);
  if (row) {
    const user = store.getUser(row.user_id);
    ctx.reply(`🆔 <code>${row.user_id}</code>${user ? ' — ' + userLabelHtml(user) : ''}`, { parse_mode: 'HTML' });
  } else {
    ctx.reply('回复某条用户消息或访客名片后再发 /id。', NO_HTML);
  }
}

async function cmdReplyDirect(ctx) {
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
    ctx.reply(`⚠️ 发送失败：${escapeHtml(e.message || '')}`, { parse_mode: 'HTML', ...NO_HTML });
  }
}

/** 双向撤回同步：站长回复自己发出的回信发 /del，撤回访客侧对应消息 */
async function cmdDeleteSynced(ctx) {
  const replyTo = ctx.msg?.reply_to_message;
  if (!replyTo) {
    ctx.reply('用法：回复你之前发给访客的那条消息，发送 /del 即可同步撤回对方侧的消息。', NO_HTML);
    return;
  }
  const row = store.findByAdminMsgId(replyTo.message_id);
  if (!row || row.direction !== 'out' || !row.user_msg_id) {
    ctx.reply('未找到对应的已发出消息映射（只能撤回你通过 Bot 发给访客的消息）。', NO_HTML);
    return;
  }
  try {
    await ctx.api.deleteMessage(row.user_id, row.user_msg_id);
    ctx.reply('🗑️ 已同步撤回访客侧的该条消息。', NO_HTML);
  } catch (e) {
    ctx.reply(`⚠️ 撤回失败：${escapeHtml(e.message || '消息可能超过 48 小时或已被删除')}`, { parse_mode: 'HTML', ...NO_HTML });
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
  panel.sendWords(ctx, 0).catch((e) => console.error('[cmdWords]', e.message));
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
      '/autoban_on /autoban_off /autoban_reset &lt;ID&gt;',
    ].join('\n'),
    { parse_mode: 'HTML', ...NO_HTML }
  );
}

function cmdAutobanSet(ctx) {
  const rule = panel.parseAutobanRule(ctx.match);
  if (!rule) {
    ctx.reply('用法：/autoban_set 10m 3（时间窗 1~10080 分钟，次数 1~100 次）。', NO_HTML);
    return;
  }
  store.setSetting('autoban_window_min', rule.minutes);
  store.setSetting('autoban_max', rule.max);
  ctx.reply(`✅ 自动封禁规则已更新：${rule.minutes} 分钟内命中 ${rule.max} 次。`, NO_HTML);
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
  if (ctx.chat?.type !== 'private') return;
  const from = ctx.from;
  if (!from || from.is_bot) return;
  store.upsertUser(from);
  const user = store.getUser(from.id);
  if (user.banned) return;
  if (!(await relay.ensureCasClear(ctx.api, user))) return;
  if (!user.verified) {
    await sendChallenge(ctx, from.id);
    return;
  }
  const customWelcome = store.welcomeMessage().trim();
  ctx.reply(
    customWelcome || '👋 你好，欢迎回来！直接发送消息即可联系站长，文字、图片、文件都可以。',
    NO_HTML
  );
}

function cmdUserHelp(ctx) {
  if (ctx.chat?.type !== 'private') return;
  const user = ctx.from && store.getUser(ctx.from.id);
  if (user?.banned) return;
  ctx.reply('直接发送消息即可联系站长；/start 重新开始。', NO_HTML);
}

/* ---------------- 名片上的封禁按钮 ---------------- */

async function handleBanCallback(ctx) {
  const ack = (t) => ctx.answerCallbackQuery(t ? { text: t } : undefined).catch(() => {});
  if (!isAdmin(ctx)) {
    await ack('仅站长可操作');
    return;
  }
  const parts = ctx.callbackQuery.data.split(':'); // ban:ask:<id> | ban:yes:<id> | ban:no
  try {
    if (parts[1] === 'ask') {
      const user = store.getUser(Number(parts[2]));
      if (!user) {
        await ack('用户不存在');
        return;
      }
      if (user.banned) {
        await ack('该用户已在封禁名单里');
        return;
      }
      await ack();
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
        relay.clearPending(user.id);
        await ack('已封禁');
        await ctx.editMessageText(
          `🚫 已封禁 ${userLabelHtml(user)}\n解封：/unban <code>${user.id}</code>`,
          { parse_mode: 'HTML' }
        ).catch(() => {});
      } else {
        await ack('用户不存在');
      }
    } else if (parts[1] === 'no') {
      await ack('已取消');
      await ctx.deleteMessage().catch(() => {});
    } else {
      await ack();
    }
  } catch (e) {
    console.error('[ban callback]', e.message);
    await ack('操作失败，请重试');
  }
}

/* ---------------- 注册 ---------------- */

function registerCommands(bot) {
  bot.command('help', (ctx) => {
    if (ctx.chat?.type !== 'private') return;
    if (isAdmin(ctx)) { cmdHelp(ctx); return; }
    if (ctx.chat.id !== config.ADMIN_ID) cmdUserHelp(ctx);
  });

  // ---- 管理端（站长私聊） ----
  bot.command('menu', (ctx) => {
    if (!isAdmin(ctx)) return;
    ctx.reply(
      '🕰️ <b>管理面板</b>\n\n点底栏按钮进入各模块，各模块里还有分页与二级按钮（解封、删词、开关切换等）：\n📊 统计 · 📋 封禁 · 🗒️ 屏蔽词 · ⚙️ 设置\n\n需要输入的操作会提示你直接发送内容，/cancel 可退出。',
      { parse_mode: 'HTML', reply_markup: panel.adminReplyKeyboard(), ...NO_HTML }
    );
  });
  bot.command('cancel', (ctx) => { if (isAdmin(ctx)) panel.clearInputMode(ctx); });
  bot.command('stats', (ctx) => { if (isAdmin(ctx)) cmdStats(ctx); });
  bot.command('ban', (ctx) => { if (isAdmin(ctx)) cmdBan(ctx); });
  bot.command('unban', (ctx) => { if (isAdmin(ctx)) cmdUnban(ctx); });
  bot.command('banned', (ctx) => { if (isAdmin(ctx)) cmdBanned(ctx); });
  bot.command('trust', (ctx) => { if (isAdmin(ctx)) cmdTrust(ctx, true); });
  bot.command('untrust', (ctx) => { if (isAdmin(ctx)) cmdTrust(ctx, false); });
  bot.command('trusted', (ctx) => { if (isAdmin(ctx)) cmdTrusted(ctx); });
  bot.command('id', (ctx) => { if (isAdmin(ctx)) cmdId(ctx); });
  bot.command('r', (ctx) => { if (isAdmin(ctx)) cmdReplyDirect(ctx); });
  bot.command('del', (ctx) => { if (isAdmin(ctx)) cmdDeleteSynced(ctx); });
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
    if (ctx.chat?.type !== 'private') return;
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
      { scope: { type: 'all_private_chats' } }
    );
    await api.setMyCommands(
      [
        { command: 'menu', description: '管理面板（按钮操作）' },
        { command: 'help', description: '站长命令列表' },
        { command: 'stats', description: '统计面板' },
        { command: 'banned', description: '封禁名单' },
        { command: 'trusted', description: '信任白名单' },
        { command: 'words', description: '屏蔽词列表' },
        { command: 'autoban', description: '自动封禁设置' },
      ],
      { scope: { type: 'chat', chat_id: config.ADMIN_ID } }
    );
  } catch (e) {
    console.error('[菜单注册失败]', e.message);
  }
}

module.exports = { registerCommands, setupCommandMenus, isAdmin, handleBanCallback, cmdDeleteSynced };
