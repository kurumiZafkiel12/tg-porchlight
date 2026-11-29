'use strict';

/**
 * tg-porchlight 入口
 *
 * 门口为你留一盏灯 —— VPS 上的 Telegram 双向私聊机器人
 * 长轮询模式：无需域名、无需 HTTPS 证书、无需反向代理
 */

const { config, validate } = require('./config');
validate(); // 缺少 BOT_TOKEN / ADMIN_ID 时在此退出并给出提示

const { Bot } = require('grammy');
const store = require('./db');
const relay = require('./relay');
const verify = require('./verify');
const panel = require('./panel');
const { registerCommands, setupCommandMenus, isAdmin } = require('./commands');

const bot = new Bot(config.BOT_TOKEN);

/* ---------------- 回调查询（验证按钮 / 名片封禁按钮 / 管理面板） ---------------- */

bot.callbackQuery(/^vf:/, (ctx) => verify.handleVerifyCallback(ctx, { flushPending: relay.flushPending }));
panel.register(bot);                       // 管理面板回调（menu/stats/bans/bw/set/cancel）
registerCommands(bot);                     // 含 ban: 回调注册

/* ---------------- 编辑消息（编辑同步） ---------------- */

bot.on('edited_message', (ctx) => {
  if (ctx.chat.id === config.ADMIN_ID) {
    if (isAdmin(ctx)) relay.handleAdminEdit(ctx);
  } else {
    relay.handleUserEdit(ctx);
  }
});

/* ---------------- 普通消息（命令已在上面被 command 层拦截） ---------------- */

bot.on('message', (ctx) => {
  // 调试日志：只记 ID 元数据，不记消息内容
  console.log(`[msg] chat=${ctx.chat.id} from=${ctx.from?.id ?? '?'} ${ctx.chat.id === config.ADMIN_ID ? '[站长]' : '[访客]'}`);
  if (ctx.chat.id === config.ADMIN_ID) {
    if (isAdmin(ctx)) relay.handleAdminMessage(ctx);
  } else {
    relay.handleUserMessage(ctx);
  }
});

/* ---------------- 错误兜底 ---------------- */

bot.catch((err) => {
  console.error('[bot] 处理更新时出错:', err.error?.message || err.message || err);
});

/* ---------------- 启动 ---------------- */

// 内容自动清理：启动时 + 每 6 小时一次
store.cleanup();
setInterval(() => {
  try { store.cleanup(); } catch (e) { console.error('[cleanup]', e.message); }
}, 6 * 3600_000);

bot.init()
  .then(() => setupCommandMenus(bot.api))
  .then(() => bot.start({
    onStart: (me) => {
      console.log(`✅ porchlight 已点亮：@${me.username}`);
      console.log(`   管理端：私聊 Bot（ADMIN_ID=${config.ADMIN_ID}），回复用户消息即可回信`);
      console.log(`   存储：${config.DB_PATH}（内容留存 ${config.MESSAGE_LOG ? (config.RETENTION_DAYS > 0 ? config.RETENTION_DAYS + ' 天' : '永久') : '仅元数据'}）`);
    },
  }))
  .catch((e) => {
    console.error('[启动失败]', e.message);
    process.exit(1);
  });

/* ---------------- 优雅退出 ---------------- */

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`\n收到 ${signal}，正在熄灯……`);
  try { await bot.stop(); } catch { /* 忽略 */ }
  try { store.close(); } catch { /* 忽略 */ }
  process.exit(0);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
