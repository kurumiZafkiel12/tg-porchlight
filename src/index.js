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

bot.callbackQuery(/^vf:/, (ctx) =>
  verify.handleVerifyCallback(ctx, {
    flushPending: relay.flushPending,
    clearPending: relay.clearPending,
  })
);
panel.register(bot);
registerCommands(bot);

/* ---------------- 编辑消息（仅处理私聊） ---------------- */

bot.on('edited_message', (ctx) => {
  if (ctx.chat?.type !== 'private') return;
  if (ctx.chat.id === config.ADMIN_ID) {
    if (isAdmin(ctx)) relay.handleAdminEdit(ctx);
  } else {
    relay.handleUserEdit(ctx);
  }
});

/* ---------------- 普通消息（仅处理私聊） ---------------- */

bot.on('message', (ctx) => {
  if (ctx.chat?.type !== 'private') return;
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

// 定时清理：过期聊天内容、命中记录、内存暂存队列与过期验证态
function runMaintenance() {
  try { store.cleanup(); } catch (e) { console.error('[cleanup]', e.message); }
  try { relay.prunePending(); } catch (e) { console.error('[prunePending]', e.message); }
  try { verify.pruneStates(); } catch (e) { console.error('[pruneStates]', e.message); }
}

runMaintenance();
const cleanupTimer = setInterval(runMaintenance, 6 * 3600_000);
cleanupTimer.unref();

bot.init()
  .then(() => setupCommandMenus(bot.api))
  .then(() => bot.start({
    onStart: (me) => {
      console.log(`✅ porchlight 已点亮：@${me.username}`);
      console.log(`   管理端：私聊 Bot（ADMIN_ID=${config.ADMIN_ID}），回复用户消息或访客名片即可回信`);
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
  clearInterval(cleanupTimer);
  console.log(`\n收到 ${signal}，正在熄灯……`);
  try { await bot.stop(); } catch { /* 忽略 */ }
  try { store.close(); } catch { /* 忽略 */ }
  process.exit(0);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
