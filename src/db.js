'use strict';

/**
 * 存储层：SQLite（better-sqlite3）
 *
 * 两层设计：
 *  - 功能层（必存）：用户/封禁/屏蔽词/设置/命中记录 —— 重启不丢，任何模式都需要
 *  - 内容层（可开关）：每条消息的方向/类型/文本/文件ID —— 供 /stats 统计、
 *    编辑同步的消息映射，以及未来的 Web 面板/搜索。受 MESSAGE_LOG 与
 *    RETENTION_DAYS 控制，超期自动清理。
 */

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { config } = require('./config');
const { DEFAULT_BLOCKWORDS } = require('./default-words');

fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });

const db = new Database(config.DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY,
  username        TEXT    NOT NULL DEFAULT '',
  first_name      TEXT    NOT NULL DEFAULT '',
  verified        INTEGER NOT NULL DEFAULT 0,
  verified_at     INTEGER,
  banned          INTEGER NOT NULL DEFAULT 0,
  ban_reason      TEXT    NOT NULL DEFAULT '',
  banned_at       INTEGER,
  strikes         INTEGER NOT NULL DEFAULT 0,
  announced       INTEGER NOT NULL DEFAULT 0,  -- 是否已在管理端发过访客名片
  cas_checked     INTEGER NOT NULL DEFAULT 0,  -- 是否查过 CAS 黑名单
  cas_bad         INTEGER NOT NULL DEFAULT 0,  -- CAS 命中标记
  first_seen      INTEGER NOT NULL,
  last_seen       INTEGER NOT NULL,
  last_cas_notice INTEGER NOT NULL DEFAULT 0   -- 上次给站长发 CAS 提醒的时间（限频）
);

CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  direction    TEXT    NOT NULL,              -- 'in' 访客→站长 / 'out' 站长→访客
  type         TEXT    NOT NULL,
  text         TEXT,                          -- MESSAGE_LOG=false 时为 NULL
  media_id     TEXT,                          -- 同上
  user_msg_id  INTEGER,                       -- 访客侧消息 ID（编辑同步用）
  admin_msg_id INTEGER,                       -- 管理端消息 ID（回复路由/编辑同步用）
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_admin ON messages(admin_msg_id);
CREATE INDEX IF NOT EXISTS idx_messages_user  ON messages(user_msg_id);
CREATE INDEX IF NOT EXISTS idx_messages_time  ON messages(created_at);

CREATE TABLE IF NOT EXISTS blockwords (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  word TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS hits (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  word       TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hits_user ON hits(user_id, created_at);
`);

/* ---------------- 用户 ---------------- */

const qUser = db.prepare('SELECT * FROM users WHERE id = ?');

/** 新建或更新用户资料；返回资料（昵称/@用户名）是否发生变化 */
function upsertUser(from) {
  const now = Date.now();
  const existing = qUser.get(from.id);
  if (!existing) {
    db.prepare(`INSERT INTO users (id, username, first_name, first_seen, last_seen)
                VALUES (?, ?, ?, ?, ?)`)
      .run(from.id, from.username || '', from.first_name || '', now, now);
    return { changed: false, isNew: true };
  }
  const uname = from.username || '';
  const fname = from.first_name || '';
  const changed = existing.username !== uname || existing.first_name !== fname;
  db.prepare('UPDATE users SET username = ?, first_name = ?, last_seen = ? WHERE id = ?')
    .run(uname, fname, now, from.id);
  return { changed, isNew: false };
}

const getUser = (id) => qUser.get(id);
const setVerified = (id) =>
  db.prepare('UPDATE users SET verified = 1, verified_at = ? WHERE id = ?').run(Date.now(), id);
const setAnnounced = (id) =>
  db.prepare('UPDATE users SET announced = 1 WHERE id = ?').run(id);
const setCasChecked = (id, bad) =>
  db.prepare('UPDATE users SET cas_checked = ?, cas_bad = ? WHERE id = ?').run(1, bad ? 1 : 0, id);
const markCasNotice = (id) =>
  db.prepare('UPDATE users SET last_cas_notice = ? WHERE id = ?').run(Date.now(), id);
const addStrike = (id) => {
  db.prepare('UPDATE users SET strikes = strikes + 1 WHERE id = ?').run(id);
  return qUser.get(id).strikes;
};
const banUser = (id, reason) =>
  db.prepare('UPDATE users SET banned = 1, ban_reason = ?, banned_at = ? WHERE id = ?')
    .run(reason || '', Date.now(), id);
const unbanUser = (id) =>
  db.prepare("UPDATE users SET banned = 0, ban_reason = '' WHERE id = ?").run(id);
const isBanned = (id) => !!qUser.get(id)?.banned;
const listBanned = () =>
  db.prepare('SELECT * FROM users WHERE banned = 1 ORDER BY banned_at DESC LIMIT 100').all();
const findUserByUsername = (name) =>
  db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) ORDER BY last_seen DESC')
    .get(String(name).replace(/^@/, ''));

/* ---------------- 屏蔽词（内存缓存，写库时刷新；含去混淆归一化） ---------------- */

let wordsCache = null;

/**
 * 去混淆归一化：
 *  - NFKC 把全角「ＵＳＤＴ」、上标、兼容字符折成普通形态
 *  - 剔除零宽字符（U+200B~200D、U+2060、U+FEFF）等常见隐形插入
 */
function normalizeText(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
}

function ensureWords() {
  if (!wordsCache) wordsCache = new Set(
    db.prepare('SELECT word FROM blockwords').all().map((r) => normalizeText(r.word))
  );
}

/** 在文本里找命中的屏蔽词（两侧都先做去混淆），返回该词或 null */
function matchBlockword(text) {
  if (!text) return null;
  ensureWords();
  const normalized = normalizeText(text);
  for (const w of wordsCache) {
    if (normalized.includes(w)) return w;
  }
  return null;
}

const addWord = (w) => {
  w = normalizeText(w).trim();
  if (!w) return false;
  ensureWords();
  if (wordsCache.has(w)) return false;
  db.prepare('INSERT OR IGNORE INTO blockwords (word) VALUES (?)').run(w);
  wordsCache.add(w);
  return true;
};
const delWord = (w) => {
  w = normalizeText(w).trim();
  if (!w) return false;
  ensureWords();
  if (!wordsCache.has(w)) return false;
  db.prepare('DELETE FROM blockwords WHERE word = ?').run(w);
  wordsCache.delete(w);
  return true;
};
const listWords = () => {
  ensureWords();
  return [...wordsCache];
};
const countWords = () => {
  ensureWords();
  return wordsCache.size;
};

/* ---------------- 设置（filter_on / autoban_* 等） ---------------- */

const getSetting = (key, def) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? def;
const setSetting = (key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));

const filterOn = () => getSetting('filter_on', '1') === '1';
const autobanOn = () => getSetting('autoban_on', '1') === '1';
const autobanWindowMin = () => Number(getSetting('autoban_window_min', '10'));
const autobanMax = () => Number(getSetting('autoban_max', '3'));

/* ---------------- 命中记录（自动封禁依据） ---------------- */

const addHit = (userId, word) =>
  db.prepare('INSERT INTO hits (user_id, word, created_at) VALUES (?, ?, ?)').run(userId, word, Date.now());

/** windowMin 时间窗内的命中次数 */
function countHits(userId, windowMin) {
  const cutoff = Date.now() - windowMin * 60_000;
  return db.prepare('SELECT COUNT(*) AS c FROM hits WHERE user_id = ? AND created_at >= ?')
    .get(userId, cutoff).c;
}

const resetHits = (userId) => db.prepare('DELETE FROM hits WHERE user_id = ?').run(userId);

/* ---------------- 消息（内容层 + 编辑同步映射） ---------------- */

function logMessage({ userId, direction, type, text, mediaId, userMsgId, adminMsgId }) {
  const keep = config.MESSAGE_LOG;
  db.prepare(`INSERT INTO messages (user_id, direction, type, text, media_id, user_msg_id, admin_msg_id, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(userId, direction, type, keep ? text : null, keep ? mediaId : null,
         userMsgId ?? null, adminMsgId ?? null, Date.now());
}

const findByAdminMsgId = (id) =>
  db.prepare('SELECT * FROM messages WHERE admin_msg_id = ? ORDER BY id DESC').get(id);
const findByUserMsgId = (id) =>
  db.prepare('SELECT * FROM messages WHERE user_msg_id = ? ORDER BY id DESC').get(id);

/* ---------------- 统计 ---------------- */

function stats(todayStart) {
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  return {
    totalUsers: one('SELECT COUNT(*) AS c FROM users').c,
    newToday: one('SELECT COUNT(*) AS c FROM users WHERE first_seen >= ?', todayStart).c,
    inToday: one("SELECT COUNT(*) AS c FROM messages WHERE direction = 'in' AND created_at >= ?", todayStart).c,
    outToday: one("SELECT COUNT(*) AS c FROM messages WHERE direction = 'out' AND created_at >= ?", todayStart).c,
    activeToday: one('SELECT COUNT(DISTINCT user_id) AS c FROM messages WHERE created_at >= ?', todayStart).c,
    banned: one('SELECT COUNT(*) AS c FROM users WHERE banned = 1').c,
    strikes: one('SELECT COUNT(*) AS c FROM users WHERE strikes > 0 AND banned = 0').c,
  };
}

/* ---------------- 自动清理 ---------------- */

/** 清理过期聊天内容（保留元数据行以维持统计）与 7 天前的命中记录 */
function cleanup() {
  if (config.RETENTION_DAYS > 0) {
    const cutoff = Date.now() - config.RETENTION_DAYS * 86_400_000;
    db.prepare('UPDATE messages SET text = NULL, media_id = NULL WHERE created_at < ? AND (text IS NOT NULL OR media_id IS NOT NULL)')
      .run(cutoff);
  }
  db.prepare('DELETE FROM hits WHERE created_at < ?').run(Date.now() - 7 * 86_400_000);
}

/* ---------------- 内置预设屏蔽词 ---------------- */

/**
 * 首次启动预置一套适用于 TG 的常见广告屏蔽词（见 src/default-words.js）。
 *  - 仅在词表为空且从未播种过时执行（settings.words_seeded 标记）；管理员
 *    已有自己的词表时只打标记，不灌词
 *  - 管理员删掉的词不会被再次塞回来；要恢复用 🗒️ 面板的「补全预设词」
 *    按钮（force=true），或环境变量 DEFAULT_WORDS=false 整体关闭预置
 */
function seedDefaultWords(force = false) {
  const wordCount = () => db.prepare('SELECT COUNT(*) AS c FROM blockwords').get().c;
  if (!force) {
    if (!config.DEFAULT_WORDS) return 0;
    if (getSetting('words_seeded', '0') === '1') return 0;
    if (wordCount() > 0) {
      // 已有自己的词表：只标记已初始化，不灌入
      setSetting('words_seeded', '1');
      return 0;
    }
  }
  const before = wordCount();
  const ins = db.prepare('INSERT OR IGNORE INTO blockwords (word) VALUES (?)');
  db.transaction((words) => { for (const w of words) ins.run(normalizeText(w)); })(DEFAULT_BLOCKWORDS);
  const added = wordCount() - before;
  setSetting('words_seeded', '1');
  wordsCache = null; // 刷新内存缓存
  return added;
}

seedDefaultWords(); // 启动即执行一次

function close() {
  db.close();
}

module.exports = {
  // 用户
  upsertUser, getUser, setVerified, setAnnounced, setCasChecked, markCasNotice,
  addStrike, banUser, unbanUser, isBanned, listBanned, findUserByUsername,
  // 屏蔽词
  matchBlockword, addWord, delWord, listWords, countWords, seedDefaultWords,
  // 设置
  filterOn, autobanOn, autobanWindowMin, autobanMax, getSetting, setSetting,
  // 命中
  addHit, countHits, resetHits,
  // 消息
  logMessage, findByAdminMsgId, findByUserMsgId,
  // 统计与维护
  stats, cleanup, close,
};
