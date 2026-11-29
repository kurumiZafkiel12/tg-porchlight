'use strict';

/**
 * 对话式配置向导：node src/setup.js（或 npm run setup）
 *
 * 1. 粘贴 BOT_TOKEN → 自动调 getMe 验证有效性，显示机器人用户名
 * 2. 引导你给 Bot 发一条消息 → 自动从 getUpdates 读出你的数字 ID（不用找 @userinfobot）
 * 3. 写入 .env
 *
 * 零依赖：只用 Node 内置的 readline 和 fetch，npm install 之前也能跑。
 */

const readline = require('node:readline/promises');
const fs = require('node:fs');
const path = require('node:path');

const API = (token, method) => `https://api.telegram.org/bot${token}/${method}`;

async function tgCall(token, method, params = {}, timeoutMs = 15000) {
  const res = await fetch(API(token, method), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.json(); // { ok, result, description? }
}

function maskToken(t) {
  return `${t.slice(0, 6)}…${t.slice(-4)}`;
}

/* ---------------- 第 1 问：BOT_TOKEN ---------------- */

async function askToken(rl) {
  for (;;) {
    const raw = (await rl.question(
      '请粘贴 BOT_TOKEN（BotFather 给的那串，格式 123456:ABC-DEF…）\n> '
    )).trim();
    if (!raw) continue;
    if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(raw)) {
      console.log('  ❌ 格式不像 token（应为「数字:字母数字串」）。BotFather 发 /mybots → 选 Bot → API Token 可重新查看。请重试。\n');
      continue;
    }
    process.stdout.write('  正在向 Telegram 验证…');
    try {
      const r = await tgCall(raw, 'getMe');
      if (r.ok) {
        console.log(` ✅ 有效：机器人 @${r.result.username}（Bot ID ${r.result.id}）\n`);
        return { token: raw, bot: r.result };
      }
      console.log(` ❌ Telegram 拒绝：${r.description || '未知原因'}。请检查是否复制完整。\n`);
    } catch (e) {
      console.log(` ❌ 网络错误：${e.message}。请确认 VPS 能访问 api.telegram.org 后重试。\n`);
    }
  }
}

/* ---------------- 第 2 问：ADMIN_ID（自动识别） ---------------- */

async function askAdminId(rl, token, botUsername) {
  console.log(`\n接下来：用你自己的 Telegram 账号给 @${botUsername} 发一条消息（任意内容，比如 /start）。`);
  console.log('我会自动从消息里读出你的数字 ID，最长等 3 分钟。\n');

  // 若以前设置过 webhook，getUpdates 会与之冲突，先清掉（无害）
  try { await tgCall(token, 'deleteWebhook', {}); } catch { /* 忽略 */ }

  const deadline = Date.now() + 180_000;
  let offset = 0;
  const seen = new Map(); // 发送者 ID -> 消息条数
  process.stdout.write('  等待中');
  while (Date.now() < deadline && seen.size === 0) {
    try {
      const r = await tgCall(token, 'getUpdates', { offset, timeout: 3, allowed_updates: ['message'] }, 20000);
      if (r.ok && Array.isArray(r.result)) {
        for (const u of r.result) {
          offset = Math.max(offset, u.update_id + 1);
          const m = u.message;
          if (m && m.chat?.type === 'private' && m.from) {
            seen.set(m.from.id, (seen.get(m.from.id) || 0) + 1);
          }
        }
        process.stdout.write('.');
      }
    } catch {
      process.stdout.write('x');
    }
    if (seen.size === 0) await new Promise((res) => setTimeout(res, 1500));
  }
  console.log('');

  if (seen.size === 0) {
    const manual = (await rl.question(
      '  超时没等到消息。请确认已给 Bot 发过消息；也可手动输入数字 ID（回车退出重跑向导）\n> '
    )).trim();
    if (/^-?\d+$/.test(manual)) return Number(manual);
    process.exit(1);
  }

  const ids = [...seen.keys()];
  if (ids.length === 1) {
    const id = ids[0];
    const ok = (await rl.question(
      `  ✅ 识别到你的 ID：${id}\n  回车确认；或粘贴其它数字 ID 替换\n> `
    )).trim();
    return /^-?\d+$/.test(ok) ? Number(ok) : id;
  }

  console.log('  检测到多个用户发过消息：');
  ids.forEach((id, i) => console.log(`    ${i + 1}. ${id}`));
  for (;;) {
    const pick = (await rl.question('  哪个是你本人？（输入序号，或直接粘贴数字 ID）\n> ')).trim();
    if (/^\d+$/.test(pick) && Number(pick) >= 1 && Number(pick) <= ids.length) return ids[Number(pick) - 1];
    if (/^-?\d+$/.test(pick)) return Number(pick);
  }
}

/* ---------------- 写入 .env ---------------- */

function buildEnvContent(token, adminId) {
  return `# 由 node src/setup.js 自动生成，可随时手动编辑
# ============ 必填 ============

BOT_TOKEN=${token}

ADMIN_ID=${adminId}

# ============ 可选（不填走默认值） ============

# SQLite 数据库文件路径（默认 data/bot.db）
# DB_PATH=data/bot.db

# 是否把聊天内容（文本/文件ID）也落库；false 则只存元数据（统计不受影响）
# MESSAGE_LOG=true

# 聊天内容保留天数，超期自动清理（只清内容层，元数据保留）。0 = 永久保留
# RETENTION_DAYS=90

# 首次联系时查询 CAS 全球广告号黑名单（api.cas.chat），命中直接拦截
# ENABLE_CAS=true
`;
}

async function main() {
  console.log('\n🕰️  porchlight 对话式配置\n========================\n');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  const envPath = path.join(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    const overwrite = (await rl.question('检测到已有 .env，覆盖它？(y/N)：')).trim().toLowerCase();
    if (overwrite !== 'y') {
      console.log('已取消，未做任何改动。');
      rl.close();
      return;
    }
  }

  const { token, bot } = await askToken(rl);
  const adminId = await askAdminId(rl, token, bot.username);

  fs.writeFileSync(envPath, buildEnvContent(token, adminId));
  rl.close();
  console.log(`\n✅ 配置已写入 ${envPath}`);
  console.log(`   BOT_TOKEN=${maskToken(token)}（机器人 @${bot.username}）`);
  console.log(`   ADMIN_ID=${adminId}`);
  console.log('\n下一步：node src/index.js   （看到「porchlight 已点亮」即成功）\n');
}

main().catch((e) => {
  console.error('\n[setup 退出]', e.message);
  process.exit(1);
});
