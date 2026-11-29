'use strict';

/**
 * 站长管理面板：按钮交互层
 *
 *  - 常驻底栏回复键盘：📊 统计 / 📋 封禁 / 🗒️ 屏蔽词 / ⚙️ 设置
 *  - 四个模块均为内联按钮面板：刷新、一键解封、点词条删除、开关切换、验证方式轮换
 *  - 需要文字输入的操作（加屏蔽词、改自动封禁规则）进入「输入模式」：
 *    站长的下一条文本被捕获为输入，/cancel 或 [取消] 按钮退出
 *
 * 旧命令（/stats /ban /addword…）全部保留，按钮与命令互通。
 */

const store = require('./db');
const { config } = require('./config');
const { isAdmin, escapeHtml, fmtTs } = require('./util');
const { getVerifyMode, VERIFY_MODE_LABELS } = require('./verify');

const NO_HTML = { link_preview_options: { is_disabled: true } };
const inputModes = new Map(); // adminId -> 'bw_add' | 'autoban_rule'

/* ---------------- 键盘与通用 ---------------- */

/** 站长私聊的常驻底栏键盘 */
const adminReplyKeyboard = () => ({
  keyboard: [
    [{ text: '📊 统计' }, { text: '📋 封禁' }],
    [{ text: '🗒️ 屏蔽词' }, { text: '⚙️ 设置' }],
  ],
  resize_keyboard: true,
});

const mainPanelKb = () => ({
  inline_keyboard: [
    [{ text: '📊 统计', callback_data: 'stats:show' }, { text: '📋 封禁', callback_data: 'bans:show' }],
    [{ text: '🗒️ 屏蔽词', callback_data: 'bw:show' }, { text: '⚙️ 设置', callback_data: 'set:show' }],
  ],
});

const footerKb = (refreshCb) => [
  { text: '🔄 刷新', callback_data: refreshCb },
  { text: '🏠 主面板', callback_data: 'menu:main' },
];

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/** 面板消息「单例」：底栏刷新总是复用最近一条面板消息，避免面板刷屏 */
const panelMsgIds = new Map(); // adminId -> 最近一条面板消息的 message_id

/** 在回调所在的消息上原地渲染；返回 false 表示消息不可编辑（太旧/被删） */
async function editPanel(ctx, text, kb) {
  try {
    await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb, ...NO_HTML });
    const mid = ctx.callbackQuery?.message?.message_id;
    if (mid) panelMsgIds.set(ctx.from.id, mid);
    return true;
  } catch (e) {
    if (String(e.message).includes('message is not modified')) return true; // 内容没变，视为成功
    return false;
  }
}

/** 复用最近一条面板消息渲染；不可用时新发一条并接管它 */
async function showPanel(ctx, text, kb) {
  const adminId = ctx.from.id;
  const old = panelMsgIds.get(adminId);
  if (old) {
    try {
      await ctx.api.editMessageText(ctx.chat.id, old, text, { parse_mode: 'HTML', reply_markup: kb, ...NO_HTML });
      return;
    } catch { /* 旧面板消息不可编辑，改为新发 */ }
  }
  const sent = await ctx.reply(text, { parse_mode: 'HTML', reply_markup: kb, ...NO_HTML });
  panelMsgIds.set(adminId, sent.message_id);
}

/** 面板渲染统一入口：回调优先原地编辑，底栏复用最近面板 */
async function renderPanel(ctx, text, kb) {
  if (ctx.callbackQuery) {
    if (await editPanel(ctx, text, kb)) return;
    await showPanel(ctx, text, kb);
    await ctx.answerCallbackQuery({ text: '已重新打开面板' }).catch(() => {});
    return;
  }
  await showPanel(ctx, text, kb);
}

/** 解析自动封禁规则：「10m 3」「1h 5」→ { minutes, max } */
function parseAutobanRule(text) {
  const m = String(text || '').trim().match(/^(\d+)\s*(m|h|分钟|小时)?\s+(\d+)$/i);
  if (!m) return null;
  const minutes = Number(m[1]) * (/h|小时/i.test(m[2] || 'm') ? 60 : 1);
  return { minutes, max: Number(m[3]) };
}

/* ---------------- 消息级按钮（每条转发消息自带） ---------------- */

/** 发送者署名：优先 @用户名，其次昵称（截断） */
const senderTag = (user) => {
  const base = user.username
    ? `@${user.username}`
    : (user.first_name || '匿名').trim();
  return base.length > 20 ? `${base.slice(0, 19)}…` : base;
};

const whoButton = (user) => ({
  text: `${user.banned ? '⛔' : '👤'} ${senderTag(user)}`,
  callback_data: 'bm:who',
});

/** 访客消息下方的操作按钮：[👤 发送者] [🚫 封禁] [🏠 主页]，封禁 ⇄ 解封 可来回切换 */
const msgActionKb = (user, banned = !!user.banned) => ({
  inline_keyboard: [banned
    ? [
        whoButton(user),
        { text: '✅ 已封禁 · 点此解封', callback_data: `bm:unban:${user.id}` },
      ]
    : [
        whoButton(user),
        { text: '🚫 封禁', callback_data: 'bm:ask' },
        { text: '🏠 主页', url: `tg://user?id=${user.id}` },
      ]],
});

async function handleMsgActionCallback(ctx) {
  const ack = (t) => ctx.answerCallbackQuery(t ? { text: t } : undefined).catch(() => {});
  if (!isAdmin(ctx)) {
    await ack('仅站长可操作'); // 必须应答，否则客户端会等超时并露出原始 callback_data
    return;
  }
  const parts = ctx.callbackQuery.data.split(':'); // bm:ask | bm:yes:<id> | bm:no:<id> | bm:unban:<id>
  const msgId = ctx.callbackQuery.message?.message_id;
  const row = msgId && store.findByAdminMsgId(msgId);

  if (!row || row.direction !== 'in') {
    await ack('找不到对应的访客消息（记录可能已过期）');
    return;
  }
  const user = store.getUser(row.user_id);
  if (!user) {
    await ack('用户不存在');
    return;
  }

  // 👤 发送者按钮：弹出完整身份
  if (parts[1] === 'who') {
    const status = user.banned
      ? '⛔ 已封禁（' + escapeHtml(user.ban_reason || '未注明原因') + '）'
      : user.verified ? '✅ 已验证' : '⏳ 未验证';
    await ctx.answerCallbackQuery({
      text: `👤 ${user.first_name || '匿名'}${user.username ? ` (@${user.username})` : ''}\n` +
            `🆔 ${user.id}\n${status}\n🗓️ 首次联系：${fmtTs(user.first_seen)}`,
      show_alert: true,
    }).catch(() => {});
    return;
  }

  try {
    if (parts[1] === 'ask') {
      if (user.banned) {
        await ctx.editMessageReplyMarkup(msgActionKb(user, true));
        await ack('该用户已在封禁名单里');
        return;
      }
      await ctx.editMessageReplyMarkup({
        inline_keyboard: [[
          { text: `⛔ 确认封禁该用户？`, callback_data: `bm:yes:${user.id}` },
          { text: '❌ 取消', callback_data: `bm:no:${user.id}` },
        ]],
      });
      await ack();
    } else if (parts[1] === 'yes') {
      store.banUser(Number(parts[2]), '消息按钮封禁');
      await ctx.editMessageReplyMarkup(msgActionKb(user, true));
      await ack('🚫 已封禁，其后续消息不再转发');
    } else if (parts[1] === 'no') {
      await ctx.editMessageReplyMarkup(msgActionKb(user));
      await ack('已取消');
    } else if (parts[1] === 'unban') {
      store.unbanUser(user.id);
      await ctx.editMessageReplyMarkup(msgActionKb(user, false));
      await ack('✅ 已解封，消息恢复转发');
    }
  } catch (e) {
    console.error(`[bm] 消息按钮 ${ctx.callbackQuery.data} 处理失败:`, e.message);
    await ack('操作失败，请重试');
  }
}

/* ---------------- 📖 帮助面板（按钮化，不再是命令墙） ---------------- */

const HELP_TEXT = [
  '🕰️ <b>porchlight · 站长面板</b>',
  '',
  '点下面的按钮操作，几乎不用打命令：',
  '• 底栏四键 = 四大模块（统计/封禁/屏蔽词/设置）',
  '• 每条访客消息下方自带 [🚫 封禁] 按钮',
  '• 回复任意访客消息 = 给对方回信',
  '• 需要输入时按提示直接发内容，/cancel 退出',
  '',
  '/menu — 重装底栏键盘',
].join('\n');

const FULL_CMDS_TEXT = [
  '<b>📖 完整命令速查（都可以用按钮替代）</b>',
  '',
  '<b>面板</b>',
  '/menu — 管理面板 · /cancel — 退出输入模式 · /help — 帮助',
  '',
  '<b>会话</b>',
  '/stats — 统计 · /id — 回复用户消息查看 ID · /r &lt;ID&gt; &lt;内容&gt; — 免引用回信',
  '',
  '<b>封禁</b>',
  '/ban [ID|@名] · /unban [ID|@名] · /banned 名单',
  '',
  '<b>屏蔽词</b>',
  '/addword &lt;词&gt; · /delword &lt;词&gt; · /words · /filter_on /filter_off',
  '',
  '<b>自动封禁</b>',
  '/autoban · /autoban_set 10m 3 · /autoban_on /autoban_off · /autoban_reset &lt;ID&gt;',
].join('\n');

const buildHelpKb = () => ({
  inline_keyboard: [
    [{ text: '📊 统计', callback_data: 'stats:show' }, { text: '📋 封禁', callback_data: 'bans:show' }],
    [{ text: '🗒️ 屏蔽词', callback_data: 'bw:show' }, { text: '⚙️ 设置', callback_data: 'set:show' }],
    [{ text: '📖 完整命令速查', callback_data: 'help:cmds' }],
  ],
});

/* ---------------- 📊 统计 ---------------- */

function buildStatsText() {
  const todayStart = new Date().setHours(0, 0, 0, 0);
  const s = store.stats(todayStart);
  return [
    '📊 <b>统计面板</b>',
    '',
    `👥 用户总数：<b>${s.totalUsers}</b>（今日新增 ${s.newToday}）`,
    `💬 今日消息：收 ${s.inToday} / 发 ${s.outToday}`,
    `🔥 今日活跃用户：${s.activeToday}`,
    '',
    `⛔ 封禁中：${s.banned}`,
    `⚠️ 触发过蜜罐但未封：${s.strikes}`,
    `🗒️ 屏蔽词：${store.countWords()} 个（过滤：${store.filterOn() ? '开' : '关'}）`,
    `🤖 自动封禁：${store.autobanOn() ? '开' : '关'}（${store.autobanWindowMin()} 分钟 ${store.autobanMax()} 次）`,
    '',
    `🗄️ 内容留存：${config.MESSAGE_LOG ? (config.RETENTION_DAYS > 0 ? `${config.RETENTION_DAYS} 天` : '永久') : '仅元数据'}`,
  ].join('\n');
}

async function sendStats(ctx) {
  await showPanel(ctx, buildStatsText(), { inline_keyboard: [footerKb('stats:refresh')] });
}

/* ---------------- 📋 封禁面板 ---------------- */

function buildBansText() {
  const list = store.listBanned();
  if (list.length === 0) {
    return '📋 <b>封禁管理</b>\n\n封禁名单是空的。\n\n<b>封禁方式</b>：点访客名片上的「🚫 封禁」按钮、回复用户消息发 <code>/ban</code>、或发送 <code>/ban &lt;ID|@用户名&gt;</code>';
  }
  const lines = list
    .slice(0, 20)
    .map((u) => `🚫 ${userLabelHtml(u)} — ${escapeHtml(u.ban_reason || '未注明')}，${fmtTs(u.banned_at)}`);
  const more = list.length > 20 ? `\n…（仅显示最近 20 条，共 ${list.length} 条）` : '';
  return `<b>📋 封禁管理（${list.length}）</b>\n\n${lines.join('\n')}${more}\n\n点击下面的按钮即可解封；也可用 /unban 命令。`;
}

function bansKb() {
  const list = store.listBanned().slice(0, 20);
  const rows = list.map((u) => [{ text: `✅ 解封 ${u.id}`, callback_data: `bans:unban:${u.id}` }]);
  rows.push(footerKb('bans:refresh'));
  return { inline_keyboard: rows };
}

async function sendBans(ctx) {
  await showPanel(ctx, buildBansText(), bansKb());
}

/* ---------------- 🗒️ 屏蔽词面板 ---------------- */

function buildWordsText() {
  const words = store.listWords();
  if (words.length === 0) {
    return '🗒️ <b>屏蔽词</b>\n\n还没有屏蔽词。点「➕ 添加屏蔽词」自己加，或点「📥 补全预设词」灌入内置的 TG 常见广告词表（币圈/博彩/刷单/引流/色情/英文等 80+ 词，每个词可单独点删）。\n命中屏蔽词的消息会被拦截，N 分钟内命中 M 次可自动封禁。';
  }
  const shown = words.slice(0, 30);
  const more = words.length > 30 ? `\n…（仅显示前 30 个，共 ${words.length} 个）` : '';
  return `<b>🗒️ 屏蔽词（${words.length}）</b>\n\n${escapeHtml(shown.join('、'))}${more}\n\n点击词条按钮即可删除；「📥 补全预设词」可恢复缺失的内置词。`;
}

function wordsKb() {
  const words = store.listWords().slice(0, 30);
  const rows = chunk(words.map((w, i) => [{ text: `❌ ${w}`, callback_data: `bw:del:${i}` }]), 3);
  rows.push([
    { text: '➕ 添加屏蔽词', callback_data: 'bw:addmode' },
    { text: '📥 补全预设词', callback_data: 'bw:seed' },
  ]);
  rows.push(footerKb('bw:refresh'));
  return { inline_keyboard: rows };
}

async function sendWords(ctx) {
  await showPanel(ctx, buildWordsText(), wordsKb());
}

/* ---------------- ⚙️ 设置面板 ---------------- */

function buildSettingsText() {
  const mode = getVerifyMode();
  return [
    '⚙️ <b>设置</b>',
    '',
    `🧩 陌生人验证：${VERIFY_MODE_LABELS[mode] || mode}`,
    `🚧 屏蔽词过滤：${store.filterOn() ? '开' : '关'}（共 ${store.countWords()} 词）`,
    `🤖 自动封禁：${store.autobanOn() ? '开' : '关'}（${store.autobanWindowMin()} 分钟 ${store.autobanMax()} 次）`,
    '',
    `🗄️ 内容留存：${config.MESSAGE_LOG ? (config.RETENTION_DAYS > 0 ? `${config.RETENTION_DAYS} 天` : '永久') : '仅元数据'}（环境变量控制）`,
    `🛡️ CAS 黑名单：${config.ENABLE_CAS ? '开' : '关'}（环境变量控制）`,
  ].join('\n');
}

function settingsKb() {
  return {
    inline_keyboard: [
      [{ text: `🧩 验证方式：${VERIFY_MODE_LABELS[getVerifyMode()] || getVerifyMode()}`, callback_data: 'set:verify' }],
      [{ text: `🚧 屏蔽词过滤：${store.filterOn() ? '开' : '关'}`, callback_data: 'set:filter' }],
      [{ text: `🤖 自动封禁：${store.autobanOn() ? '开' : '关'}`, callback_data: 'set:autoban' }],
      [{ text: `⏱️ 规则：${store.autobanWindowMin()} 分钟 ${store.autobanMax()} 次`, callback_data: 'set:rule' }],
      footerKb('set:refresh'),
    ],
  };
}

async function sendSettings(ctx) {
  await showPanel(ctx, buildSettingsText(), settingsKb());
}

/* ---------------- 底栏文本分发 + 输入模式 ---------------- */

const MENU_TEXTS = {
  '📊 统计': sendStats,
  '📋 封禁': sendBans,
  '🗒️ 屏蔽词': sendWords,
  '⚙️ 设置': sendSettings,
};

/**
 * 站长文本的按钮层拦截：底栏按钮文本 → 打开对应面板；
 * 输入模式中 → 捕获为输入。处理了返回 true（消息到此为止）。
 */
function handleAdminText(ctx) {
  const text = ctx.msg?.text;
  if (text && MENU_TEXTS[text]) {
    inputModes.delete(ctx.from.id); // 点底栏 = 顺便退出输入模式
    MENU_TEXTS[text](ctx).catch((e) => console.error('[panel]', e.message));
    return true;
  }
  const mode = inputModes.get(ctx.from.id);
  if (!mode || !text || text.startsWith('/')) return false;

  if (mode === 'bw_add') {
    const words = text.split(/\s+/).filter(Boolean);
    const added = words.filter((w) => store.addWord(w)).length;
    inputModes.delete(ctx.from.id);
    ctx.reply(`✅ 已添加 ${added} 个屏蔽词（忽略重复 ${words.length - added} 个），当前共 ${store.countWords()} 个。`, NO_HTML)
      .catch(() => {});
    sendWords(ctx).catch(() => {});
    return true;
  }

  if (mode === 'autoban_rule') {
    const rule = parseAutobanRule(text);
    if (!rule) {
      ctx.reply('格式不对。示例：10m 3 = 10 分钟内命中 3 次自动封禁（时间窗支持 m/h）。请重新发送，或点 [取消]。', NO_HTML)
        .catch(() => {});
      return true; // 保持输入模式，等正确输入或取消
    }
    store.setSetting('autoban_window_min', rule.minutes);
    store.setSetting('autoban_max', rule.max);
    inputModes.delete(ctx.from.id);
    ctx.reply(`✅ 自动封禁规则已更新：${rule.minutes} 分钟内命中 ${rule.max} 次。`, NO_HTML).catch(() => {});
    sendSettings(ctx).catch(() => {});
    return true;
  }
  return false;
}

function startInputMode(ctx, mode, prompt) {
  inputModes.set(ctx.from.id, mode);
  ctx.reply(prompt, {
    reply_markup: { inline_keyboard: [[{ text: '❌ 取消', callback_data: 'cancel:input' }]] },
    ...NO_HTML,
  }).catch(() => {});
}

function clearInputMode(ctx) {
  inputModes.delete(ctx.from.id);
  ctx.reply('已退出输入模式。', NO_HTML).catch(() => {});
}

/* ---------------- 内联回调路由 ---------------- */

async function handlePanelCallback(ctx) {
  const ack = (t) => ctx.answerCallbackQuery(t ? { text: t } : undefined).catch(() => {});
  if (!isAdmin(ctx)) {
    await ack('仅站长可操作'); // 必须应答，否则客户端会等超时并露出原始 callback_data
    return;
  }
  const data = ctx.callbackQuery.data;

  try {
    switch (data) {
      case 'menu:main':
        await renderPanel(ctx, '🕰️ <b>管理面板</b>\n选择一个模块（也可以用底栏快捷键）：', mainPanelKb());
        await ack();
        break;

      case 'stats:show':
      case 'stats:refresh':
        await renderPanel(ctx, buildStatsText(), { inline_keyboard: [footerKb('stats:refresh')] });
        await ack();
        break;

      case 'bans:show':
      case 'bans:refresh':
        await renderPanel(ctx, buildBansText(), bansKb());
        await ack();
        break;

      case 'bans:unban': {
        const id = Number(data.split(':')[2]);
        const u = store.getUser(id);
        if (u && u.banned) {
          store.unbanUser(id);
          await ack(`✅ 已解封 ${id}`);
        } else {
          await ack('该用户不在封禁名单里');
        }
        await renderPanel(ctx, buildBansText(), bansKb());
        break;
      }

      case 'bw:show':
      case 'bw:refresh':
        await renderPanel(ctx, buildWordsText(), wordsKb());
        await ack();
        break;

      case 'bw:del': {
        const idx = Number(data.split(':')[2]);
        const word = store.listWords()[idx];
        if (word && store.delWord(word)) {
          await ack(`🗑️ 已删除「${word}」`);
        } else {
          await ack('删除失败（列表可能已变化）');
        }
        await renderPanel(ctx, buildWordsText(), wordsKb());
        break;
      }

      case 'bw:addmode':
        await ack();
        await startInputMode(ctx, 'bw_add',
          '➕ 请直接发送要添加的屏蔽词，可一次多个（空格分隔）。\n发送后自动退出；点 [取消] 或发 /cancel 也可退出。');
        break;

      case 'bw:seed': {
        const added = store.seedDefaultWords(true);
        await ack(added > 0 ? `📥 已补全 ${added} 个内置预设词` : '预设词已齐全，没有需要补的');
        await renderPanel(ctx, buildWordsText(), wordsKb());
        break;
      }

      case 'set:show':
      case 'set:refresh':
        await renderPanel(ctx, buildSettingsText(), settingsKb());
        await ack();
        break;

      case 'set:verify': {
        const order = ['buttons', 'math', 'emoji', 'mix'];
        const next = order[(order.indexOf(getVerifyMode()) + 1) % order.length];
        store.setSetting('verify_mode', next);
        await ack(`🧩 验证方式：${VERIFY_MODE_LABELS[next]}`);
        await renderPanel(ctx, buildSettingsText(), settingsKb());
        break;
      }

      case 'set:filter': {
        const on = !store.filterOn();
        store.setSetting('filter_on', on ? '1' : '0');
        await ack(on ? '🚧 屏蔽词过滤已开启' : '🚧 屏蔽词过滤已关闭');
        await renderPanel(ctx, buildSettingsText(), settingsKb());
        break;
      }

      case 'set:autoban': {
        const on = !store.autobanOn();
        store.setSetting('autoban_on', on ? '1' : '0');
        await ack(on ? '🤖 自动封禁已开启' : '🤖 自动封禁已关闭');
        await renderPanel(ctx, buildSettingsText(), settingsKb());
        break;
      }

      case 'set:rule':
        await ack();
        await startInputMode(ctx, 'autoban_rule',
          '⏱️ 请发送新的自动封禁规则，格式：10m 3 = 10 分钟内命中 3 次自动封禁（时间窗支持 m/h）。');
        break;

      case 'cancel:input':
        clearInputMode(ctx);
        await ack('已取消');
        break;

      case 'help:cmds':
        await renderPanel(ctx, FULL_CMDS_TEXT, {
          inline_keyboard: [[{ text: '◀️ 返回', callback_data: 'help:back' }]],
        });
        await ack();
        break;

      case 'help:back':
        await renderPanel(ctx, HELP_TEXT, buildHelpKb());
        await ack();
        break;

      default:
        await ack();
    }
  } catch (e) {
    console.error(`[panel] 回调 ${data} 处理失败:`, e.message);
    await ack('操作失败，请重试');
  }
}

function register(bot) {
  bot.callbackQuery(/^(menu|stats|bans|bw|set|cancel|help):/, handlePanelCallback);
  bot.callbackQuery(/^bm:/, handleMsgActionCallback);
}

module.exports = {
  adminReplyKeyboard,
  mainPanelKb,
  buildStatsText,
  parseAutobanRule,
  handleAdminText,
  handlePanelCallback,
  clearInputMode,
  senderTag,
  msgActionKb,
  HELP_TEXT,
  buildHelpKb,
  inputModes,
  register,
};
