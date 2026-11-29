'use strict';

/**
 * 命令层：管理端命令（仅站长可用）+ 访客侧 /start /help + 名片/观察期/广播回调
 */

const crypto = require('node:crypto');
const store = require('./db');
const { config } = require('./config');
const { isAdmin, escapeHtml, fmtTs, userLabelHtml } = require('./util');
const { sendChallenge } = require('./verify');
const relay = require('./relay');
const panel = require('./panel');

const NO_HTML = { link_preview_options: { is_disabled: true } };

/** 待确认广播队列：token -> { text, createdAt } */
const pendingBroadcasts = new Map();

/** /ban /unban /trust /note /history /r 等命令的目标解析：回复引用 > 数字 ID > @用户名 */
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
      ? `⭐ 已将 ${userLabelHtml(user)} 加入信任白名单（豁免屏蔽词、限流与观察期）。`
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

/** 用户内部备注：回复消息发 /note <备注> 或 /note <ID> <备注>；备注为 - 清空 */
async function cmdNote(ctx) {
  const arg = (ctx.match || '').trim();
  let target = null;
  let noteText = arg;
  const replyTo = ctx.msg?.reply_to_message;
  if (replyTo) {
    const row = store.findByAdminMsgId(replyTo.message_id);
    if (row) target = store.getUser(row.user_id);
  }
  if (!target) {
    const m = arg.match(/^(-?\d+|@\S+)\s+([\s\S]+)$/);
    if (m) {
      target = m[1].startsWith('@') ? store.findUserByUsername(m[1]) : store.getUser(Number(m[1]));
      noteText = m[2].trim();
    }
  }
  if (!target || !noteText) {
    ctx.reply('用法：回复用户消息后发 /note <备注>；或 /note <ID|@用户名> <备注>（备注发 - 清空）。', NO_HTML);
    return;
  }
  const cleared = noteText === '-' || noteText === '清除';
  store.setUserNote(target.id, cleared ? '' : noteText);
  const fresh = store.getUser(target.id);
  ctx.reply(
    cleared
      ? `✅ 已清空 ${userLabelHtml(fresh)} 的备注。`
      : `📝 已保存备注：${userLabelHtml(fresh)}`,
    { parse_mode: 'HTML', ...NO_HTML }
  );
}

/** 搜索访客：按 ID / @用户名 / 昵称 / 备注检索 */
function cmdFind(ctx) {
  const q = (ctx.match || '').trim();
  if (!q) {
    ctx.reply('用法：/find <ID | 用户名 | 昵称 | 备注关键词>', NO_HTML);
    return;
  }
  const list = store.searchUsers(q, 20);
  if (list.length === 0) {
    ctx.reply(`未找到匹配「${q}」的访客。`, NO_HTML);
    return;
  }
  const lines = list.map((u) => {
    const badge = u.banned ? '⛔' : u.trusted ? '⭐' : u.verified ? '✅' : '⏳';
    return `${badge} ${userLabelHtml(u)}（最近 ${fmtTs(u.last_seen)}）`;
  });
  ctx.reply(`<b>🔎 搜索结果（${list.length}）</b>\n\n${lines.join('\n')}`, { parse_mode: 'HTML', ...NO_HTML });
}

/** 查询与某位访客最近的 10 条历史记录 */
async function cmdHistory(ctx) {
  const user = await resolveTarget(ctx, ctx.match);
  if (!user) {
    ctx.reply('用法：回复用户消息后发 /history；或 /history <用户ID|@用户名>。', NO_HTML);
    return;
  }
  const rows = store.getUserHistory(user.id, 10);
  if (rows.length === 0) {
    ctx.reply(`暂无与 ${userLabelHtml(user)} 的消息记录。`, { parse_mode: 'HTML', ...NO_HTML });
    return;
  }
  const lines = rows.map((r) => {
    const arrow = r.direction === 'in' ? '⬅️ 访客' : '➡️ 站长';
    const body = r.text ? escapeHtml(r.text.slice(0, 120)) : `[${escapeHtml(r.type)}]`;
    return `${arrow}（${fmtTs(r.created_at)}）：${body}`;
  });
  ctx.reply(
    `<b>🕘 最近记录 · ${userLabelHtml(user)}</b>\n\n${lines.join('\n')}`,
    { parse_mode: 'HTML', ...NO_HTML }
  );
}

/** 关键词自动回复命令：/ar list | /ar add <词> | <回复> | /ar del <ID> */
function cmdAutoReply(ctx) {
  const arg = (ctx.match || '').trim();
  if (!arg || arg === 'list') {
    panel.sendAutoReplies(ctx, 0).catch((e) => console.error('[cmdAutoReply]', e.message));
    return;
  }
  if (arg.startsWith('add ')) {
    const rest = arg.slice(4);
    const sep = rest.indexOf('|');
    if (sep <= 0 || sep === rest.length - 1) {
      ctx.reply('用法：/ar add 关键词 | 自动回复内容', NO_HTML);
      return;
    }
    const saved = store.addAutoReply(rest.slice(0, sep), rest.slice(sep + 1));
    if (!saved) {
      ctx.reply('关键词或回复内容不能为空。', NO_HTML);
      return;
    }
    ctx.reply(`✅ 已保存自动回复 #${saved.id}：「${saved.keyword}」`, NO_HTML);
    return;
  }
  if (arg.startsWith('del ')) {
    const id = Number(arg.slice(4).trim());
    const deleted = store.delAutoReplyById(id);
    ctx.reply(deleted ? `🗑️ 已删除自动回复 #${id}（「${deleted.keyword}」）` : `未找到编号 #${id} 的规则。`, NO_HTML);
    return;
  }
  ctx.reply('用法：/ar list · /ar add 关键词 | 回复内容 · /ar del <编号>', NO_HTML);
}

/** SQLite 在线热备份 */
async function cmdBackup(ctx) {
  try {
    await panel.sendDatabaseBackup(ctx);
  } catch (e) {
    ctx.reply(`⚠️ 备份失败：${escapeHtml(e.message || '未知错误')}`, { parse_mode: 'HTML', ...NO_HTML });
  }
}

/** 安全广播：先展示目标人数并二次确认，发送时限速防 429 */
async function cmdBroadcast(ctx) {
  const text = (ctx.match || '').trim();
  if (!text) {
    ctx.reply('用法：/broadcast <要群发的公告内容>（发送前会弹窗确认目标人数）。', NO_HTML);
    return;
  }
  const targets = store.listBroadcastTargets();
  if (targets.length === 0) {
    ctx.reply('当前没有可群发的已验证非封禁访客。', NO_HTML);
    return;
  }
  const token = crypto.randomBytes(6).toString('hex');
  pendingBroadcasts.set(token, { text, createdAt: Date.now() });
  await ctx.reply(
    `📢 <b>确认群发广播？</b>\n\n` +
      `目标人数：<b>${targets.length}</b> 位已验证且未封禁的访客\n` +
      `内容预览：\n<blockquote>${escapeHtml(text.slice(0, 500))}</blockquote>`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[
          { text: `✅ 确认发给 ${targets.length} 人`, callback_data: `bc:go:${token}` },
          { text: '❌ 取消', callback_data: `bc:no:${token}` },
        ]],
      },
      ...NO_HTML,
    }
  );
}

async function handleBroadcastCallback(ctx) {
  const ack = (t) => ctx.answerCallbackQuery(t ? { text: t } : undefined).catch(() => {});
  if (!isAdmin(ctx)) {
    await ack('仅站长可操作');
    return;
  }
  const [, action, token] = ctx.callbackQuery.data.split(':');
  const item = pendingBroadcasts.get(token);
  if (!item) {
    await ack('广播请求已过期或已处理');
    return;
  }
  pendingBroadcasts.delete(token);

  if (action === 'no') {
    await ack('已取消广播');
    await ctx.editMessageText('❌ 已取消群发广播。').catch(() => {});
    return;
  }

  const targets = store.listBroadcastTargets();
  await ack('开始安全限速群发…');
  await ctx.editMessageText(`📢 正在向 ${targets.length} 位访客发送广播，请稍候…`).catch(() => {});

  let ok = 0;
  let fail = 0;
  for (const t of targets) {
    try {
      await ctx.api.sendMessage(t.id, item.text, NO_HTML);
      ok++;
    } catch {
      fail++;
    }
    // 50ms 间隔 ≈ 20 msg/s，安全低于 Telegram 30 msg/s 全局上限
    await new Promise((r) => setTimeout(r, 50));
  }
  await ctx.editMessageText(`📢 广播完成：成功 <b>${ok}</b> 人，失败 <b>${fail}</b> 人（可能已拉黑 Bot）。`, { parse_mode: 'HTML' }).catch(() => {});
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
  const parts = ctx.callbackQuery.data.split(':');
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
      '🕰️ <b>管理面板</b>\n\n点底栏按钮进入各模块，各模块里还有分页与二级按钮：\n📊 统计 · 📋 封禁 · 🗒️ 屏蔽词 · ⚙️ 设置\n\n需要输入的操作会提示你直接发送内容，/cancel 可退出。',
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
  bot.command('note', (ctx) => { if (isAdmin(ctx)) cmdNote(ctx); });
  bot.command('find', (ctx) => { if (isAdmin(ctx)) cmdFind(ctx); });
  bot.command('history', (ctx) => { if (isAdmin(ctx)) cmdHistory(ctx); });
  bot.command('ar', (ctx) => { if (isAdmin(ctx)) cmdAutoReply(ctx); });
  bot.command('backup', (ctx) => { if (isAdmin(ctx)) cmdBackup(ctx); });
  bot.command('broadcast', (ctx) => { if (isAdmin(ctx)) cmdBroadcast(ctx); });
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

  // ---- 回调查询 ----
  bot.callbackQuery(/^ban:(ask|yes|no)/, handleBanCallback);
  bot.callbackQuery(/^prb:(allow|trust|ban):/, relay.handleProbationCallback);
  bot.callbackQuery(/^bc:(go|no):/, handleBroadcastCallback);
}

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
        { command: 'help', description: '站长帮助与命令速查' },
        { command: 'stats', description: '统计与数据库备份' },
        { command: 'find', description: '搜索访客（ID/名/备注）' },
        { command: 'banned', description: '封禁名单' },
        { command: 'trusted', description: '信任白名单' },
        { command: 'words', description: '屏蔽词列表' },
        { command: 'ar', description: '关键词自动回复' },
        { command: 'backup', description: '立即热备份 SQLite' },
      ],
      { scope: { type: 'chat', chat_id: config.ADMIN_ID } }
    );
  } catch (e) {
    console.error('[菜单注册失败]', e.message);
  }
}

module.exports = {
  registerCommands,
  setupCommandMenus,
  isAdmin,
  handleBanCallback,
  handleBroadcastCallback,
  cmdDeleteSynced,
  cmdNote,
  cmdFind,
  cmdHistory,
  cmdAutoReply,
  cmdBroadcast,
  pendingBroadcasts,
};
