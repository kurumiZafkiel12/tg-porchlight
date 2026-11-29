'use strict';

/**
 * 存储层：SQLite（better-sqlite3）
 *
 * 两层设计：
 *  - 功能层（必存）：用户/封禁/信任白名单/屏蔽词/设置/命中记录 —— 重启不丢
 *  - 内容层（可开关）：每条消息的方向/类型/文本/文件ID —— 供 /stats 统计、
 *    回复路由、编辑同步与撤回同步。受 MESSAGE_LOG 与 RETENTION_DAYS 控制。
 */

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { config } = require('./config');
const { DEFAULT_BLOCKWORDS } = require('./default-words');

if (config.DB_PATH !== ':memory:') {
  fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });
}

const db = new Database(config.DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id               INTEGER PRIMARY KEY,
  username         TEXT    NOT NULL DEFAULT '',
  first_name       TEXT    NOT NULL DEFAULT '',
  verified         INTEGER NOT NULL DEFAULT 0,
  verified_at      INTEGER,
  trusted          INTEGER NOT NULL DEFAULT 0,
  banned           INTEGER NOT NULL DEFAULT 0,
  ban_reason       TEXT    NOT NULL DEFAULT '',
  banned_at        INTEGER,
  strikes          INTEGER NOT NULL DEFAULT 0,
  announced        INTEGER NOT NULL DEFAULT 0,
  cas_checked      INTEGER NOT NULL DEFAULT 0,
  cas_bad          INTEGER NOT NULL DEFAULT 0,
  first_seen       INTEGER NOT NULL,
  last_seen        INTEGER NOT NULL,
  last_cas_notice  INTEGER NOT NULL DEFAULT 0,
  last_away_notice INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  direction    TEXT    NOT NULL,              -- 'in' 访客→站长 / 'out' 站长→访客 / 'card' 访客名片
  type         TEXT    NOT NULL,
  text         TEXT,                          -- MESSAGE_LOG=false 时为 NULL
  media_id     TEXT,                          -- 同上
  user_msg_id  INTEGER,                       -- 访客侧消息 ID（编辑/撤回同步用）
  admin_msg_id INTEGER,                       -- 管理端消息 ID（回复路由/编辑/撤回同步用）
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_admin    ON messages(admin_msg_id);
CREATE INDEX IF NOT EXISTS idx_messages_user     ON messages(user_msg_id);
CREATE INDEX IF NOT EXISTS idx_messages_user_msg ON messages(user_id, user_msg_id);
CREATE INDEX IF NOT EXISTS idx_messages_time     ON messages(created_at);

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

// 平滑迁移旧版数据库（v1.3.x → v1.4.0）
const userCols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
if (!userCols.has('trusted')) {
  db.exec('ALTER TABLE users ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0');
}
if (!userCols.has('last_away_notice')) {
  db.exec('ALTER TABLE users ADD COLUMN last_away_notice INTEGER NOT NULL DEFAULT 0');
}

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
const markAwayNotice = (id) =>
  db.prepare('UPDATE users SET last_away_notice = ? WHERE id = ?').run(Date.now(), id);
const setTrusted = (id, trusted) => {
  if (trusted) {
    db.prepare('UPDATE users SET trusted = 1, verified = 1, verified_at = COALESCE(verified_at, ?) WHERE id = ?')
      .run(Date.now(), id);
  } else {
    db.prepare('UPDATE users SET trusted = 0 WHERE id = ?').run(id);
  }
};
const addStrike = (id) => {
  db.prepare('UPDATE users SET strikes = strikes + 1 WHERE id = ?').run(id);
  return qUser.get(id).strikes;
};
const banUser = (id, reason) =>
  db.prepare('UPDATE users SET banned = 1, trusted = 0, ban_reason = ?, banned_at = ? WHERE id = ?')
    .run(reason || '', Date.now(), id);
const unbanUser = (id) =>
  db.prepare("UPDATE users SET banned = 0, ban_reason = '', strikes = 0 WHERE id = ?").run(id);
const isBanned = (id) => !!qUser.get(id)?.banned;
const listBanned = () =>
  db.prepare('SELECT * FROM users WHERE banned = 1 ORDER BY banned_at DESC').all();
const listTrusted = () =>
  db.prepare('SELECT * FROM users WHERE trusted = 1 AND banned = 0 ORDER BY last_seen DESC').all();
const findUserByUsername = (name) =>
  db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) ORDER BY last_seen DESC')
    .get(String(name).replace(/^@/, ''));

/* ---------------- 屏蔽词（内存缓存，写库时刷新；含去混淆归一化） ---------------- */

let wordsCache = null; // Map<word, id>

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
  if (!wordsCache) {
    wordsCache = new Map();
    for (const r of db.prepare('SELECT id, word FROM blockwords ORDER BY id ASC').all()) {
      wordsCache.set(normalizeText(r.word), r.id);
    }
  }
}

/** 在文本里找命中的屏蔽词（两侧都先做去混淆），返回该词或 null */
function matchBlockword(text) {
  if (!text) return null;
  ensureWords();
  const normalized = normalizeText(text);
  for (const w of wordsCache.keys()) {
    if (w && normalized.includes(w)) return w;
  }
  return null;
}

const addWord = (w) => {
  w = normalizeText(w).trim();
  if (!w) return false;
  ensureWords();
  if (wordsCache.has(w)) return false;
  const info = db.prepare('INSERT OR IGNORE INTO blockwords (word) VALUES (?)').run(w);
  if (info.changes === 0) return false;
  wordsCache.set(w, Number(info.lastInsertRowid));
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

const delWordById = (id) => {
  const row = db.prepare('SELECT id, word FROM blockwords WHERE id = ?').get(Number(id));
  if (!row) return null;
  db.prepare('DELETE FROM blockwords WHERE id = ?').run(row.id);
  wordsCache = null;
  return row.word;
};

const listWords = () => {
  ensureWords();
  return [...wordsCache.keys()];
};

const listWordEntries = () =>
  db.prepare('SELECT id, word FROM blockwords ORDER BY id ASC').all();

const countWords = () => {
  ensureWords();
  return wordsCache.size;
};

/* ---------------- 设置（filter_on / autoban_* / rate_limit / away / welcome） ---------------- */

const getSetting = (key, def) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? def;
const setSetting = (key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));

const filterOn = () => getSetting('filter_on', '1') === '1';
const autobanOn = () => getSetting('autoban_on', '1') === '1';
const autobanWindowMin = () => Number(getSetting('autoban_window_min', '10'));
const autobanMax = () => Number(getSetting('autoban_max', '3'));
const rateLimitOn = () => getSetting('rate_limit_on', config.RATE_LIMIT_MAX > 0 ? '1' : '0') === '1';
const awayOn = () => getSetting('away_on', '0') === '1';
const awayMessage = () =>
  getSetting('away_message', '🌙 站长当前暂时离线，你的留言已收到，上线后会第一时间回复。');
const welcomeMessage = () =>
  getSetting('welcome_message', '');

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

/* ---------------- 消息（内容层 + 编辑/撤回同步映射） ---------------- */

function logMessage({ userId, direction, type, text, mediaId, userMsgId, adminMsgId }) {
  const keep = config.MESSAGE_LOG;
  db.prepare(`INSERT INTO messages (user_id, direction, type, text, media_id, user_msg_id, admin_msg_id, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(userId, direction, type, keep ? text : null, keep ? mediaId : null,
      userMsgId ?? null, adminMsgId ?? null, Date.now());
}

const findByAdminMsgId = (id) =>
  db.prepare('SELECT * FROM messages WHERE admin_msg_id = ? ORDER BY id DESC').get(id);

/** 按 user_id + user_msg_id 精确定位（Telegram 的 message_id 仅在单聊内唯一） */
const findByUserMsgId = (userId, userMsgId) => {
  if (userMsgId === undefined) {
    // 兼容旧单参调用
    return db.prepare('SELECT * FROM messages WHERE user_msg_id = ? ORDER BY id DESC').get(userId);
  }
  return db.prepare('SELECT * FROM messages WHERE user_id = ? AND user_msg_id = ? ORDER BY id DESC')
    .get(userId, userMsgId);
};

/* ---------------- 统计 ---------------- */

function stats(todayStart) {
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  return {
    totalUsers: one('SELECT COUNT(*) AS c FROM users').c,
    newToday: one('SELECT COUNT(*) AS c FROM users WHERE first_seen >= ?', todayStart).c,
    inToday: one("SELECT COUNT(*) AS c FROM messages WHERE direction = 'in' AND created_at >= ?", todayStart).c,
    outToday: one("SELECT COUNT(*) AS c FROM messages WHERE direction = 'out' AND created_at >= ?", todayStart).c,
    activeToday: one("SELECT COUNT(DISTINCT user_id) AS c FROM messages WHERE direction IN ('in', 'out') AND created_at >= ?", todayStart).c,
    banned: one('SELECT COUNT(*) AS c FROM users WHERE banned = 1').c,
    trusted: one('SELECT COUNT(*) AS c FROM users WHERE trusted = 1 AND banned = 0').c,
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

function seedDefaultWords(force = false) {
  const wordCount = () => db.prepare('SELECT COUNT(*) AS c FROM blockwords').get().c;
  if (!force) {
    if (!config.DEFAULT_WORDS) return 0;
    if (getSetting('words_seeded', '0') === '1') return 0;
    if (wordCount() > 0) {
      setSetting('words_seeded', '1');
      return 0;
    }
  }
  const before = wordCount();
  const ins = db.prepare('INSERT OR IGNORE INTO blockwords (word) VALUES (?)');
  db.transaction((words) => { for (const w of words) ins.run(normalizeText(w)); })(DEFAULT_BLOCKWORDS);
  const added = wordCount() - before;
  setSetting('words_seeded', '1');
  wordsCache = null;
  return added;
}

seedDefaultWords();

function close() {
  db.close();
}

module.exports = {
  db,
  normalizeText,
  // 用户
  upsertUser, getUser, setVerified, setAnnounced, setCasChecked, markCasNotice, markAwayNotice,
  setTrusted, addStrike, banUser, unbanUser, isBanned, listBanned, listTrusted, findUserByUsername,
  // 屏蔽词
  matchBlockword, addWord, delWord, delWordById, listWords, listWordEntries, countWords, seedDefaultWords,
  // 设置
  filterOn, autobanOn, autobanWindowMin, autobanMax, rateLimitOn, awayOn, awayMessage, welcomeMessage,
  getSetting, setSetting,
  // 命中
  addHit, countHits, resetHits,
  // 消息
  logMessage, findByAdminMsgId, findByUserMsgId,
  // 统计与维护
  stats, cleanup, close,
};
