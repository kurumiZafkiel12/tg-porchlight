'use strict';

/**
 * 站长管理面板：按钮交互层
 *
 *  - 常驻底栏回复键盘：📊 统计 / 📋 封禁 / 🗒️ 屏蔽词 / ⚙️ 设置
 *  - 四个模块均为内联按钮面板：分页浏览、一键解封、按 DB ID 点词条删除、开关切换、验证方式轮换
 *  - 支持防刷屏限流、离开自动回复（Away Mode）、自定义欢迎语、信任白名单
 *  - 旧命令（/stats /ban /addword…）全部保留，按钮与命令互通
 */

const store = require('./db');
const { config } = require('./config');
const { isAdmin, escapeHtml, fmtTs, userLabelHtml } = require('./util');
const { getVerifyMode, VERIFY_MODE_LABELS } = require('./verify');

const NO_HTML = { link_preview_options: { is_disabled: true } };
const inputModes = new Map(); // adminId -> 'bw_add' | 'autoban_rule' | 'away_msg' | 'welcome_msg'

const BANS_PER_PAGE = 10;
const WORDS_PER_PAGE = 24;

/* ---------------- 键盘与通用 ---------------- */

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

function clampPage(page, totalItems, perPage) {
  const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
  const p = Number.isFinite(page) ? Math.max(0, Math.min(page, totalPages - 1)) : 0;
  return { page: p, totalPages };
}

function pagerRow(prefix, page, totalPages) {
  if (totalPages <= 1) return null;
  const row = [];
  if (page > 0) row.push({ text: '⬅️ 上一页', callback_data: `${prefix}:${page - 1}` });
  row.push({ text: `📄 ${page + 1}/${totalPages}`, callback_data: 'noop:page' });
  if (page < totalPages - 1) row.push({ text: '下一页 ➡️', callback_data: `${prefix}:${page + 1}` });
  return row;
}

/** 面板消息「单例」：底栏刷新总是复用最近一条面板消息，避免面板刷屏 */
const panelMsgIds = new Map();

async function editPanel(ctx, text, kb) {
  try {
    await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb, ...NO_HTML });
    const mid = ctx.callbackQuery?.message?.message_id;
    if (mid) panelMsgIds.set(ctx.from.id, mid);
    return true;
  } catch (e) {
    if (String(e.message).includes('message is not modified')) return true;
    return false;
  }
}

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

async function renderPanel(ctx, text, kb) {
  if (ctx.callbackQuery) {
    if (await editPanel(ctx, text, kb)) return;
    await showPanel(ctx, text, kb);
    await ctx.answerCallbackQuery({ text: '已重新打开面板' }).catch(() => {});
    return;
  }
  await showPanel(ctx, text, kb);
}

/** 解析自动封禁规则：「10m 3」「1h 5」→ { minutes, max }（限制合理上下界，防止 0m 0） */
function parseAutobanRule(text) {
  const m = String(text || '').trim().match(/^(\d+)\s*(m|h|分钟|小时)?\s+(\d+)$/i);
  if (!m) return null;
  const minutes = Number(m[1]) * (/h|小时/i.test(m[2] || 'm') ? 60 : 1);
  const max = Number(m[3]);
  if (minutes < 1 || minutes > 10080 || max < 1 || max > 100) return null;
  return { minutes, max };
}

/* ---------------- 消息级按钮（每条转发消息自带） ---------------- */

const senderTag = (user) => {
  const base = user.username
    ? `@${user.username}`
    : (user.first_name || '匿名').trim();
  return base.length > 20 ? `${base.slice(0, 19)}…` : base;
};

const whoButton = (user) => ({
  text: `${user.banned ? '⛔' : user.trusted ? '⭐' : '👤'} ${senderTag(user)}`,
  callback_data: 'bm:who',
});

/** 访客消息下方的操作按钮：[👤 发送者] [⭐ 信任/取消] [🚫 封禁] [🏠 主页] */
const msgActionKb = (user, banned = !!user.banned) => ({
  inline_keyboard: [banned
    ? [
        whoButton({ ...user, banned: 1 }),
        { text: '✅ 已封禁 · 点此解封', callback_data: `bm:unban:${user.id}` },
      ]
    : [
        whoButton({ ...user, banned: 0 }),
        { text: user.trusted ? '⭐ 已信任' : '☆ 信任', callback_data: `bm:trust:${user.id}` },
        { text: '🚫 封禁', callback_data: 'bm:ask' },
        { text: '🏠 主页', url: `tg://user?id=${user.id}` },
      ]],
});

async function handleMsgActionCallback(ctx) {
  const ack = (t) => ctx.answerCallbackQuery(t ? { text: t } : undefined).catch(() => {});
  if (!isAdmin(ctx)) {
    await ack('仅站长可操作');
    return;
  }
  const parts = ctx.callbackQuery.data.split(':'); // bm:who | bm:ask | bm:yes:<id> | bm:no:<id> | bm:unban:<id> | bm:trust:<id>
  const msgId = ctx.callbackQuery.message?.message_id;
  const row = msgId && store.findByAdminMsgId(msgId);

  if (!row || (row.direction !== 'in' && row.direction !== 'card')) {
    await ack('找不到对应的访客消息（记录可能已过期）');
    return;
  }
  const user = store.getUser(row.user_id);
  if (!user) {
    await ack('用户不存在');
    return;
  }

  // 👤 发送者按钮：弹出完整身份（alert 弹窗为纯文本，不做 HTML 转义）
  if (parts[1] === 'who') {
    const status = user.banned
      ? `⛔ 已封禁（${user.ban_reason || '未注明原因'}）`
      : user.trusted
        ? '⭐ 信任白名单（豁免过滤与限流）'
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
          { text: '⛔ 确认封禁该用户？', callback_data: `bm:yes:${user.id}` },
          { text: '❌ 取消', callback_data: `bm:no:${user.id}` },
        ]],
      });
      await ack();
    } else if (parts[1] === 'yes') {
      store.banUser(Number(parts[2]), '消息按钮封禁');
      const fresh = store.getUser(user.id);
      await ctx.editMessageReplyMarkup(msgActionKb(fresh, true));
      await ack('🚫 已封禁，其后续消息不再转发');
    } else if (parts[1] === 'no') {
      await ctx.editMessageReplyMarkup(msgActionKb(user));
      await ack('已取消');
    } else if (parts[1] === 'unban') {
      store.unbanUser(user.id);
      const fresh = store.getUser(user.id);
      await ctx.editMessageReplyMarkup(msgActionKb(fresh, false));
      await ack('✅ 已解封，消息恢复转发');
    } else if (parts[1] === 'trust') {
      const next = !user.trusted;
      store.setTrusted(user.id, next);
      const fresh = store.getUser(user.id);
      await ctx.editMessageReplyMarkup(msgActionKb(fresh, false));
      await ack(next ? '⭐ 已加入信任白名单（豁免屏蔽词与限流）' : '已取消信任白名单');
    } else {
      await ack();
    }
  } catch (e) {
    if (!String(e.message).includes('message is not modified')) {
      console.error(`[bm] 消息按钮 ${ctx.callbackQuery.data} 处理失败:`, e.message);
      await ack('操作失败，请重试');
    } else {
      await ack();
    }
  }
}

/* ---------------- 📖 帮助面板 ---------------- */

const HELP_TEXT = [
  '🕰️ <b>porchlight · 站长面板</b>',
  '',
  '点下面的按钮操作，几乎不用打命令：',
  '• 底栏四键 = 四大模块（统计 / 封禁 / 屏蔽词 / 设置）',
  '• 每条访客消息下方自带 [👤 署名 / ⭐ 信任 / 🚫 封禁 / 🏠 主页]',
  '• 回复任意访客消息或访客名片 = 给对方回信',
  '• 回复自己发出的回信发 /del = 撤回对方侧消息',
  '• 需要输入时按提示直接发内容，/cancel 退出',
  '',
  '/menu — 重装底栏键盘',
].join('\n');

const FULL_CMDS_TEXT = [
  '<b>📖 完整命令速查（大部分可用按钮替代）</b>',
  '',
  '<b>面板</b>',
  '/menu — 管理面板 · /cancel — 退出输入模式 · /help — 帮助',
  '',
  '<b>会话</b>',
  '/stats — 统计 · /id — 回复查 ID · /r &lt;ID&gt; &lt;内容&gt; — 免引用回信 · /del — 回复自己消息同步撤回',
  '',
  '<b>封禁与信任</b>',
  '/ban [ID|@名] · /unban [ID|@名] · /banned 名单',
  '/trust [ID|@名] · /untrust [ID|@名] · /trusted 信任名单',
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
    `⭐ 信任白名单：${s.trusted}`,
    `⛔ 封禁中：${s.banned}`,
    `⚠️ 触发过蜜罐但未封：${s.strikes}`,
    `🗒️ 屏蔽词：${store.countWords()} 个（过滤：${store.filterOn() ? '开' : '关'}）`,
    `🤖 自动封禁：${store.autobanOn() ? '开' : '关'}（${store.autobanWindowMin()} 分钟 ${store.autobanMax()} 次）`,
    `🚦 防刷屏限流：${store.rateLimitOn() ? `开（${config.RATE_LIMIT_WINDOW_SEC} 秒 ${config.RATE_LIMIT_MAX} 条）` : '关'}`,
    `🌙 离开自动回复：${store.awayOn() ? '开' : '关'}`,
    '',
    `🗄️ 内容留存：${config.MESSAGE_LOG ? (config.RETENTION_DAYS > 0 ? `${config.RETENTION_DAYS} 天` : '永久') : '仅元数据'}`,
  ].join('\n');
}

async function sendStats(ctx) {
  await showPanel(ctx, buildStatsText(), { inline_keyboard: [footerKb('stats:refresh')] });
}

/* ---------------- 📋 封禁面板（支持分页） ---------------- */

function buildBansText(page = 0) {
  const list = store.listBanned();
  if (list.length === 0) {
    return '📋 <b>封禁管理</b>\n\n封禁名单是空的。\n\n<b>封禁方式</b>：点访客消息或名片上的「🚫 封禁」按钮、回复用户消息发 <code>/ban</code>、或发送 <code>/ban &lt;ID|@用户名&gt;</code>';
  }
  const { page: p, totalPages } = clampPage(page, list.length, BANS_PER_PAGE);
  const slice = list.slice(p * BANS_PER_PAGE, (p + 1) * BANS_PER_PAGE);
  const lines = slice.map(
    (u) => `🚫 ${userLabelHtml(u)} — ${escapeHtml(u.ban_reason || '未注明')}，${fmtTs(u.banned_at)}`
  );
  const pageInfo = totalPages > 1 ? `（第 ${p + 1}/${totalPages} 页，共 ${list.length} 人）` : `（${list.length}）`;
  return `<b>📋 封禁管理${pageInfo}</b>\n\n${lines.join('\n')}\n\n点击下面的按钮即可解封；也可用 /unban 命令。`;
}

function bansKb(page = 0) {
  const list = store.listBanned();
  const { page: p, totalPages } = clampPage(page, list.length, BANS_PER_PAGE);
  const slice = list.slice(p * BANS_PER_PAGE, (p + 1) * BANS_PER_PAGE);
  const rows = chunk(
    slice.map((u) => ({ text: `✅ 解封 ${senderTag(u)}`, callback_data: `bans:unban:${u.id}:${p}` })),
    2
  );
  const pager = pagerRow('bans:page', p, totalPages);
  if (pager) rows.push(pager);
  rows.push(footerKb(`bans:page:${p}`));
  return { inline_keyboard: rows };
}

async function sendBans(ctx, page = 0) {
  await showPanel(ctx, buildBansText(page), bansKb(page));
}

/* ---------------- 🗒️ 屏蔽词面板（支持分页 + 按 DB ID 精确删除） ---------------- */

function buildWordsText(page = 0) {
  const entries = store.listWordEntries();
  if (entries.length === 0) {
    return '🗒️ <b>屏蔽词</b>\n\n还没有屏蔽词。点「➕ 添加屏蔽词」自己加，或点「📥 补全预设词」灌入内置的 TG 常见广告词表（币圈/博彩/刷单/引流/色情/英文等 80+ 词，每个词可单独点删）。\n命中屏蔽词的消息会被拦截，N 分钟内命中 M 次可自动封禁。';
  }
  const { page: p, totalPages } = clampPage(page, entries.length, WORDS_PER_PAGE);
  const slice = entries.slice(p * WORDS_PER_PAGE, (p + 1) * WORDS_PER_PAGE);
  const pageInfo = totalPages > 1 ? `（第 ${p + 1}/${totalPages} 页，共 ${entries.length} 个）` : `（${entries.length}）`;
  return `<b>🗒️ 屏蔽词${pageInfo}</b>\n\n${escapeHtml(slice.map((e) => e.word).join('、'))}\n\n点击词条按钮即可删除；「📥 补全预设词」可恢复缺失的内置词。`;
}

function wordsKb(page = 0) {
  const entries = store.listWordEntries();
  const { page: p, totalPages } = clampPage(page, entries.length, WORDS_PER_PAGE);
  const slice = entries.slice(p * WORDS_PER_PAGE, (p + 1) * WORDS_PER_PAGE);
  const rows = chunk(
    slice.map((e) => ({ text: `❌ ${e.word}`, callback_data: `bw:del:${e.id}:${p}` })),
    3
  );
  const pager = pagerRow('bw:page', p, totalPages);
  if (pager) rows.push(pager);
  rows.push([
    { text: '➕ 添加屏蔽词', callback_data: 'bw:addmode' },
    { text: '📥 补全预设词', callback_data: 'bw:seed' },
  ]);
  rows.push(footerKb(`bw:page:${p}`));
  return { inline_keyboard: rows };
}

async function sendWords(ctx, page = 0) {
  await showPanel(ctx, buildWordsText(page), wordsKb(page));
}

/* ---------------- ⚙️ 设置面板 ---------------- */

function buildSettingsText() {
  const mode = getVerifyMode();
  const customWelcome = store.welcomeMessage().trim();
  return [
    '⚙️ <b>设置</b>',
    '',
    `🧩 陌生人验证：${VERIFY_MODE_LABELS[mode] || mode}`,
    `🚧 屏蔽词过滤：${store.filterOn() ? '开' : '关'}（共 ${store.countWords()} 词）`,
    `🤖 自动封禁：${store.autobanOn() ? '开' : '关'}（${store.autobanWindowMin()} 分钟 ${store.autobanMax()} 次）`,
    `🚦 防刷屏限流：${store.rateLimitOn() ? `开（${config.RATE_LIMIT_WINDOW_SEC} 秒 ${config.RATE_LIMIT_MAX} 条，信任豁免）` : '关'}`,
    `🌙 离开自动回复：${store.awayOn() ? '开' : '关'}`,
    `　文案：${escapeHtml(store.awayMessage())}`,
    `👋 自定义欢迎语：${customWelcome ? escapeHtml(customWelcome) : '（默认）'}`,
    '',
    `🗄️ 内容留存：${config.MESSAGE_LOG ? (config.RETENTION_DAYS > 0 ? `${config.RETENTION_DAYS} 天` : '永久') : '仅元数据'}（环境变量控制）`,
    `🛡️ CAS 黑名单：${config.ENABLE_CAS ? '开' : '关'}（环境变量控制）`,
  ].join('\n');
}

function settingsKb() {
  return {
    inline_keyboard: [
      [{ text: `🧩 验证方式：${VERIFY_MODE_LABELS[getVerifyMode()] || getVerifyMode()}`, callback_data: 'set:verify' }],
      [
        { text: `🚧 屏蔽词：${store.filterOn() ? '开' : '关'}`, callback_data: 'set:filter' },
        { text: `🤖 自动封禁：${store.autobanOn() ? '开' : '关'}`, callback_data: 'set:autoban' },
      ],
      [
        { text: `🚦 防刷屏：${store.rateLimitOn() ? '开' : '关'}`, callback_data: 'set:ratelimit' },
        { text: `🌙 离开回复：${store.awayOn() ? '开' : '关'}`, callback_data: 'set:away' },
      ],
      [
        { text: `⏱️ 封禁规则 (${store.autobanWindowMin()}m/${store.autobanMax()}次)`, callback_data: 'set:rule' },
      ],
      [
        { text: '✏️ 改离开文案', callback_data: 'set:awaymsg' },
        { text: '👋 改欢迎语', callback_data: 'set:welcome' },
      ],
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

function handleAdminText(ctx) {
  const text = ctx.msg?.text;
  if (text && MENU_TEXTS[text]) {
    inputModes.delete(ctx.from.id);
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
      ctx.reply('格式或范围不对。示例：10m 3（时间窗 1~10080 分钟，次数 1~100 次，支持 m/h）。请重新发送，或点 [取消]。', NO_HTML)
        .catch(() => {});
      return true;
    }
    store.setSetting('autoban_window_min', rule.minutes);
    store.setSetting('autoban_max', rule.max);
    inputModes.delete(ctx.from.id);
    ctx.reply(`✅ 自动封禁规则已更新：${rule.minutes} 分钟内命中 ${rule.max} 次。`, NO_HTML).catch(() => {});
    sendSettings(ctx).catch(() => {});
    return true;
  }

  if (mode === 'away_msg') {
    const cleaned = text.trim().slice(0, 500);
    store.setSetting('away_message', cleaned);
    inputModes.delete(ctx.from.id);
    ctx.reply('✅ 离开自动回复文案已更新。', NO_HTML).catch(() => {});
    sendSettings(ctx).catch(() => {});
    return true;
  }

  if (mode === 'welcome_msg') {
    const trimmed = text.trim();
    const val = trimmed === '默认' || trimmed === 'reset' ? '' : trimmed.slice(0, 500);
    store.setSetting('welcome_message', val);
    inputModes.delete(ctx.from.id);
    ctx.reply(val ? '✅ 自定义欢迎语已更新。' : '✅ 已恢复默认欢迎语。', NO_HTML).catch(() => {});
    sendSettings(ctx).catch(() => {});
    return true;
  }

  return false;
}

function startInputMode(ctx, mode, prompt) {
  inputModes.set(ctx.from.id, mode);
  return ctx.reply(prompt, {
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
    await ack('仅站长可操作');
    return;
  }
  const data = ctx.callbackQuery.data;
  const parts = data.split(':');
  const action = `${parts[0]}:${parts[1] || ''}`;

  try {
    switch (action) {
      case 'noop:page':
        await ack();
        break;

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
      case 'bans:page': {
        const page = Number(parts[2] || 0);
        await renderPanel(ctx, buildBansText(page), bansKb(page));
        await ack();
        break;
      }

      case 'bans:unban': {
        const id = Number(parts[2]);
        const page = Number(parts[3] || 0);
        const u = store.getUser(id);
        if (u && u.banned) {
          store.unbanUser(id);
          await ack(`✅ 已解封 ${id}`);
        } else {
          await ack('该用户不在封禁名单里');
        }
        await renderPanel(ctx, buildBansText(page), bansKb(page));
        break;
      }

      case 'bw:show':
      case 'bw:refresh':
      case 'bw:page': {
        const page = Number(parts[2] || 0);
        await renderPanel(ctx, buildWordsText(page), wordsKb(page));
        await ack();
        break;
      }

      case 'bw:del': {
        const wordId = Number(parts[2]);
        const page = Number(parts[3] || 0);
        const deleted = store.delWordById(wordId);
        if (deleted) {
          await ack(`🗑️ 已删除「${deleted}」`);
        } else {
          await ack('该词条已不存在');
        }
        await renderPanel(ctx, buildWordsText(page), wordsKb(page));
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
        await renderPanel(ctx, buildWordsText(0), wordsKb(0));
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

      case 'set:ratelimit': {
        const on = !store.rateLimitOn();
        store.setSetting('rate_limit_on', on ? '1' : '0');
        await ack(on ? '🚦 防刷屏限流已开启' : '🚦 防刷屏限流已关闭');
        await renderPanel(ctx, buildSettingsText(), settingsKb());
        break;
      }

      case 'set:away': {
        const on = !store.awayOn();
        store.setSetting('away_on', on ? '1' : '0');
        await ack(on ? '🌙 离开自动回复已开启' : '🌙 离开自动回复已关闭');
        await renderPanel(ctx, buildSettingsText(), settingsKb());
        break;
      }

      case 'set:rule':
        await ack();
        await startInputMode(ctx, 'autoban_rule',
          '⏱️ 请发送新的自动封禁规则，格式：10m 3 = 10 分钟内命中 3 次自动封禁（支持 m/h，范围 1~10080 分钟、1~100 次）。');
        break;

      case 'set:awaymsg':
        await ack();
        await startInputMode(ctx, 'away_msg',
          `✏️ 请发送新的离开自动回复文案（当前：${store.awayMessage()}）。\n发送后自动生效；点 [取消] 或发 /cancel 退出。`);
        break;

      case 'set:welcome':
        await ack();
        await startInputMode(ctx, 'welcome_msg',
          '👋 请发送自定义欢迎语（访客通过验证或 /start 时展示）；发送「默认」恢复内置文案。');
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
  bot.callbackQuery(/^(menu|stats|bans|bw|set|cancel|help|noop):/, handlePanelCallback);
  bot.callbackQuery(/^bm:/, handleMsgActionCallback);
}

module.exports = {
  adminReplyKeyboard,
  mainPanelKb,
  buildStatsText,
  buildBansText,
  bansKb,
  buildWordsText,
  wordsKb,
  buildSettingsText,
  settingsKb,
  sendStats,
  sendBans,
  sendWords,
  sendSettings,
  parseAutobanRule,
  handleAdminText,
  handlePanelCallback,
  handleMsgActionCallback,
  clearInputMode,
  senderTag,
  msgActionKb,
  HELP_TEXT,
  buildHelpKb,
  inputModes,
  register,
};
