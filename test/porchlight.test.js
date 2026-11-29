'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// 测试前注入独立内存库与测试配置
process.env.BOT_TOKEN = '123456:TEST_TOKEN_FOR_UNIT_TESTS_ONLY';
process.env.ADMIN_ID = '999999';
process.env.DB_PATH = ':memory:';
process.env.ENABLE_CAS = 'true';
process.env.DEFAULT_WORDS = 'true';
process.env.RATE_LIMIT_WINDOW_SEC = '10';
process.env.RATE_LIMIT_MAX = '3';

const store = require('../src/db');
const util = require('../src/util');
const verify = require('../src/verify');
const panel = require('../src/panel');
const relay = require('../src/relay');
const commands = require('../src/commands');

function mockCtx(overrides = {}) {
  const calls = {
    replies: [],
    edits: [],
    markupEdits: [],
    answers: [],
    sent: [],
    copied: [],
    deleted: [],
  };
  let nextMsgId = 5000;
  const api = {
    sendMessage: async (chatId, text, opts) => {
      const id = nextMsgId++;
      calls.sent.push({ chatId, text, opts, message_id: id });
      return { message_id: id };
    },
    copyMessage: async (chatId, fromChatId, msgId, opts) => {
      const id = nextMsgId++;
      calls.copied.push({ chatId, fromChatId, msgId, opts, message_id: id });
      return { message_id: id };
    },
    editMessageText: async (chatId, msgId, text, opts) => {
      calls.edits.push({ chatId, msgId, text, opts });
    },
    editMessageCaption: async (chatId, msgId, opts) => {
      calls.edits.push({ chatId, msgId, caption: opts?.caption, opts });
    },
    deleteMessage: async (chatId, msgId) => {
      calls.deleted.push({ chatId, msgId });
    },
  };
  const ctx = {
    chat: { id: 999999, type: 'private' },
    from: { id: 999999, first_name: 'Admin', username: 'admin' },
    api,
    reply: async (text, opts) => {
      const id = nextMsgId++;
      calls.replies.push({ text, opts, message_id: id });
      return { message_id: id };
    },
    editMessageText: async (text, opts) => {
      calls.edits.push({ text, opts });
    },
    editMessageReplyMarkup: async (markup) => {
      calls.markupEdits.push(markup);
    },
    answerCallbackQuery: async (arg) => {
      calls.answers.push(arg);
    },
    deleteMessage: async () => {
      calls.deleted.push({ self: true });
    },
    ...overrides,
  };
  return { ctx, calls };
}

test('Bug #2 & #12: wordsKb produces valid 2D inline_keyboard with pagination', () => {
  const kb = panel.wordsKb(0);
  assert.ok(Array.isArray(kb.inline_keyboard));
  assert.ok(kb.inline_keyboard.length > 0);
  for (const row of kb.inline_keyboard) {
    assert.ok(Array.isArray(row), 'each row must be an array');
    for (const btn of row) {
      assert.equal(typeof btn.text, 'string', 'button.text must be string (not nested array)');
      assert.ok(btn.callback_data || btn.url, 'button must have callback_data or url');
    }
  }
  // 88 preset words -> multiple pages, page 0 should have next-page button
  const flatCbs = kb.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(flatCbs.includes('bw:page:1'), 'pagination button bw:page:1 should exist');
});

test('Bug #1 & #15: bw:del:<id>:<page> and bans:unban:<id>:<page> actually work', async () => {
  const beforeCount = store.countWords();
  const firstEntry = store.listWordEntries()[0];
  const { ctx, calls } = mockCtx({
    callbackQuery: { data: `bw:del:${firstEntry.id}:0`, message: { message_id: 100 } },
  });
  await panel.handlePanelCallback(ctx);
  assert.equal(store.countWords(), beforeCount - 1);
  assert.match(calls.answers[0].text, /已删除/);

  // Ban & unban via panel callback
  store.upsertUser({ id: 2001, first_name: 'Spammer', username: 'spam2001' });
  store.banUser(2001, 'test <reason>');
  assert.equal(store.isBanned(2001), true);

  // Bug #3: buildBansText must not throw ReferenceError for userLabelHtml
  const bansHtml = panel.buildBansText(0);
  assert.match(bansHtml, /2001/);
  assert.match(bansHtml, /test &lt;reason&gt;/);

  const unbanMock = mockCtx({
    callbackQuery: { data: 'bans:unban:2001:0', message: { message_id: 101 } },
  });
  await panel.handlePanelCallback(unbanMock.ctx);
  assert.equal(store.isBanned(2001), false);
  assert.match(unbanMock.calls.answers[0].text, /已解封/);
});

test('Bug #4 & #14: panel exports sendStats and parseAutobanRule rejects 0m 0', () => {
  assert.equal(typeof panel.sendStats, 'function');
  assert.equal(panel.parseAutobanRule('0m 0'), null);
  assert.equal(panel.parseAutobanRule('0m 3'), null);
  assert.equal(panel.parseAutobanRule('10m 0'), null);
  assert.deepEqual(panel.parseAutobanRule('10m 3'), { minutes: 10, max: 3 });
  assert.deepEqual(panel.parseAutobanRule('2h 5'), { minutes: 120, max: 5 });
});

test('Bug #5 & #6 & #17: verify rejects vf:ok bypass on math mode, single trap on buttons, clears pending on ban', async () => {
  // Buttons mode should have exactly 1 trap button
  store.setSetting('verify_mode', 'buttons');
  const bc = verify.buildChallenge();
  const traps = bc.reply_markup.inline_keyboard.flat().filter((b) => b.callback_data === 'vf:trap');
  assert.equal(traps.length, 1);

  // Math mode: raw vf:ok must NOT pass verification
  store.setSetting('verify_mode', 'math');
  const visitor = { id: 3001, first_name: 'BotAttempt', username: 'bot3001' };
  const challengeMock = mockCtx({ chat: { id: 3001, type: 'private' }, from: visitor });
  await verify.sendChallenge(challengeMock.ctx, 3001);
  assert.equal(verify.getPending(3001).kind, 'math');

  const bypassMock = mockCtx({
    chat: { id: 3001, type: 'private' },
    from: visitor,
    callbackQuery: { data: 'vf:ok' },
  });
  await verify.handleVerifyCallback(bypassMock.ctx, { flushPending: async () => {} });
  assert.equal(store.getUser(3001).verified, 0, 'vf:ok must not bypass math challenge');

  // Clicking trap twice bans user and clears pending
  let clearedId = null;
  const trapMock1 = mockCtx({ chat: { id: 3001, type: 'private' }, from: visitor, callbackQuery: { data: 'vf:trap' } });
  await verify.handleVerifyCallback(trapMock1.ctx, { clearPending: (id) => { clearedId = id; } });
  assert.equal(store.isBanned(3001), false);

  const trapMock2 = mockCtx({ chat: { id: 3001, type: 'private' }, from: visitor, callbackQuery: { data: 'vf:trap' } });
  await verify.handleVerifyCallback(trapMock2.ctx, { clearPending: (id) => { clearedId = id; } });
  assert.equal(store.isBanned(3001), true);
  assert.equal(clearedId, 3001);
  assert.equal(verify.getPending(3001), null);
});

test('Bug #7: CAS-flagged user remains blocked on subsequent messages', async () => {
  store.upsertUser({ id: 4001, first_name: 'CasBad', username: 'cas4001' });
  store.setCasChecked(4001, true);
  const { ctx } = mockCtx({
    chat: { id: 4001, type: 'private' },
    from: { id: 4001, first_name: 'CasBad', username: 'cas4001' },
    msg: { message_id: 10, chat: { id: 4001, type: 'private' }, from: { id: 4001 }, text: 'second try' },
  });
  const ok = await relay.ensureCasClear(ctx.api, store.getUser(4001));
  assert.equal(ok, false, 'cas_bad user must remain blocked after cas_checked=1');
});

test('Bug #8: formatPrefixedCaption safely truncates over 1024 chars', () => {
  const longCaption = 'A'.repeat(1100);
  const formatted = util.formatPrefixedCaption('@user', longCaption);
  assert.equal(formatted.length, 1024);
  assert.ok(formatted.startsWith('👤 @user：'));
  assert.ok(formatted.endsWith('…'));
});

test('Bug #9: group messages are ignored by handleUserMessage', async () => {
  const { ctx, calls } = mockCtx({
    chat: { id: -100123456, type: 'supergroup' },
    from: { id: 5001, first_name: 'GroupUser' },
    msg: { message_id: 1, chat: { id: -100123456, type: 'supergroup' }, from: { id: 5001 }, text: 'hello group' },
  });
  await relay.handleUserMessage(ctx);
  assert.equal(calls.replies.length, 0);
  assert.equal(calls.copied.length, 0);
  assert.equal(store.getUser(5001), undefined);
});

test('Bug #10: findByUserMsgId isolates edits across different users with same message_id', async () => {
  store.upsertUser({ id: 6001, first_name: 'Alice' });
  store.setVerified(6001);
  store.setAnnounced(6001);
  store.upsertUser({ id: 6002, first_name: 'Bob' });
  store.setVerified(6002);
  store.setAnnounced(6002);

  store.logMessage({ userId: 6001, direction: 'in', type: 'text', text: 'alice msg', userMsgId: 5, adminMsgId: 7001 });
  store.logMessage({ userId: 6002, direction: 'in', type: 'text', text: 'bob msg', userMsgId: 5, adminMsgId: 7002 });

  const rowA = store.findByUserMsgId(6001, 5);
  const rowB = store.findByUserMsgId(6002, 5);
  assert.equal(rowA.admin_msg_id, 7001);
  assert.equal(rowB.admin_msg_id, 7002);
});

test('Bug #11 & #13: non-admin ban callback is answered and bm:who alert is plain text', async () => {
  const nonAdmin = mockCtx({
    chat: { id: 7777, type: 'private' },
    from: { id: 7777, first_name: 'Other' },
    callbackQuery: { data: 'ban:ask:2001' },
  });
  await commands.handleBanCallback(nonAdmin.ctx);
  assert.equal(nonAdmin.calls.answers[0].text, '仅站长可操作');

  store.upsertUser({ id: 6003, first_name: 'A&B', username: 'ab' });
  store.banUser(6003, 'reason <x> & y');
  store.logMessage({ userId: 6003, direction: 'in', type: 'text', text: 'hi', userMsgId: 9, adminMsgId: 8001 });

  const whoMock = mockCtx({
    callbackQuery: { data: 'bm:who', message: { message_id: 8001 } },
  });
  await panel.handleMsgActionCallback(whoMock.ctx);
  assert.equal(whoMock.calls.answers[0].show_alert, true);
  assert.ok(whoMock.calls.answers[0].text.includes('reason <x> & y'));
  assert.ok(!whoMock.calls.answers[0].text.includes('&lt;'));
});

test('Features: rate limit, trusted exemption, away mode, card reply routing, and /del sync', async () => {
  const visitor = { id: 7001, first_name: 'Visitor7001', username: 'v7001' };
  store.upsertUser(visitor);
  store.setVerified(7001);
  store.setCasChecked(7001, false);
  store.setSetting('away_on', '1');
  store.setSetting('rate_limit_on', '1');

  // 1st message: relays, sends visitor card + away notice
  const m1 = mockCtx({
    chat: { id: 7001, type: 'private' },
    from: visitor,
    msg: { message_id: 1, chat: { id: 7001, type: 'private' }, from: visitor, text: 'hello 1' },
  });
  await relay.handleUserMessage(m1.ctx);
  assert.equal(m1.calls.copied.length, 1);
  // 1 visitor card to admin + 1 away auto-reply to visitor
  assert.equal(m1.calls.sent.length, 2);
  const cardMsgId = m1.calls.sent[0].message_id;
  assert.equal(store.findByAdminMsgId(cardMsgId).direction, 'card');

  // 2nd & 3rd messages pass; 4th triggers rate limit (RATE_LIMIT_MAX=3)
  for (let i = 2; i <= 4; i++) {
    const mi = mockCtx({
      chat: { id: 7001, type: 'private' },
      from: visitor,
      msg: { message_id: i, chat: { id: 7001, type: 'private' }, from: visitor, text: `hello ${i}` },
    });
    await relay.handleUserMessage(mi.ctx);
    if (i <= 3) assert.equal(mi.calls.copied.length, 1);
    else assert.equal(mi.calls.copied.length, 0, '4th message in 10s must be rate-limited');
  }

  // Trusting user exempts them from rate limit and blockwords
  store.setTrusted(7001, true);
  const m5 = mockCtx({
    chat: { id: 7001, type: 'private' },
    from: visitor,
    msg: { message_id: 5, chat: { id: 7001, type: 'private' }, from: visitor, text: 'usdt trusted test' },
  });
  await relay.handleUserMessage(m5.ctx);
  assert.equal(m5.calls.copied.length, 1, 'trusted user bypasses rate limit & blockwords');

  // Admin replies directly to visitor card -> routes to 7001
  const adminReply = mockCtx({
    msg: {
      message_id: 9001,
      chat: { id: 999999, type: 'private' },
      from: { id: 999999 },
      text: 'hi visitor!',
      reply_to_message: { message_id: cardMsgId },
    },
  });
  await relay.handleAdminMessage(adminReply.ctx);
  assert.equal(adminReply.calls.copied.length, 1);
  assert.equal(adminReply.calls.copied[0].chatId, 7001);
  const visitorCopyId = adminReply.calls.copied[0].message_id;

  // Admin /del on their reply deletes the visitor copy
  const delMock = mockCtx({
    msg: {
      message_id: 9002,
      chat: { id: 999999, type: 'private' },
      from: { id: 999999 },
      reply_to_message: { message_id: 9001 },
    },
  });
  await commands.cmdDeleteSynced(delMock.ctx);
  assert.equal(delMock.calls.deleted.length, 1);
  assert.deepEqual(delMock.calls.deleted[0], { chatId: 7001, msgId: visitorCopyId });
});

test('v1.5.0: probation review holds risky messages and supports allow/trust/ban', async () => {
  const visitor = { id: 8001, first_name: 'Newbie', username: 'new8001' };
  store.upsertUser(visitor);
  store.setVerified(8001);
  store.setCasChecked(8001, false);
  store.setSetting('probation_on', '1');

  assert.deepEqual(util.detectProbationRisks('hello normal message'), []);
  assert.ok(util.detectProbationRisks('check https://example.com').includes('含外链/域名'));
  assert.ok(util.detectProbationRisks('contact @someone123').includes('含 @提及'));
  assert.ok(util.detectProbationRisks('call 13812345678').includes('含手机号'));

  // Risky message from new verified visitor -> held for probation
  const m1 = mockCtx({
    chat: { id: 8001, type: 'private' },
    from: visitor,
    msg: { message_id: 1, chat: { id: 8001, type: 'private' }, from: visitor, text: '看下 https://example.com' },
  });
  await relay.handleUserMessage(m1.ctx);
  assert.equal(m1.calls.copied.length, 0, 'risky message must be held during probation');
  assert.equal(relay.probationHeld.size, 1);

  const [token] = relay.probationHeld.keys();
  const approveMock = mockCtx({
    callbackQuery: { data: `prb:trust:${token}` },
  });
  await relay.handleProbationCallback(approveMock.ctx);
  assert.equal(approveMock.calls.copied.length, 1, 'approved message must be relayed');
  assert.equal(store.getUser(8001).trusted, 1, 'prb:trust must mark user trusted');
  assert.equal(relay.probationHeld.size, 0);
});

test('v1.5.0: obfuscated blockword matching, keyword auto-reply, user notes, search, history, broadcast, backup', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  // Obfuscated alnum blockword detection (u.s.d.t / u s d t)
  store.addWord('usdt');
  assert.equal(store.matchBlockword('出 u.s.d.t 私聊'), 'usdt');
  assert.equal(store.matchBlockword('买 u s d t 找我'), 'usdt');

  // Keyword auto-reply
  const ar = store.addAutoReply('价格', '请留言说明需求，我会尽快报价。');
  assert.ok(ar.id > 0);
  assert.equal(store.matchAutoReply('请问价格是多少')?.reply, '请留言说明需求，我会尽快报价。');

  // User note + search + history
  store.upsertUser({ id: 8002, first_name: 'ClientA', username: 'clienta' });
  store.setVerified(8002);
  store.setCasChecked(8002, false);
  const noteMock = mockCtx({ match: '8002 VIP老客户' });
  await commands.cmdNote(noteMock.ctx);
  assert.equal(store.getUser(8002).note, 'VIP老客户');

  const found = store.searchUsers('VIP老客户');
  assert.equal(found.length, 1);
  assert.equal(found[0].id, 8002);

  // Auto-reply triggers on relay without blocking admin copy
  const mAr = mockCtx({
    chat: { id: 8002, type: 'private' },
    from: { id: 8002, first_name: 'ClientA', username: 'clienta' },
    msg: { message_id: 21, chat: { id: 8002, type: 'private' }, from: { id: 8002, first_name: 'ClientA', username: 'clienta' }, text: '请问价格？' },
  });
  await relay.handleUserMessage(mAr.ctx);
  assert.equal(mAr.calls.copied.length, 1);
  assert.ok(mAr.calls.sent.some((s) => s.chatId === 8002 && s.text.includes('尽快报价')));

  const hist = store.getUserHistory(8002, 10);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].text, '请问价格？');

  // Broadcast flow (confirm -> send)
  const bcAsk = mockCtx({ match: '系统维护公告' });
  await commands.cmdBroadcast(bcAsk.ctx);
  assert.equal(commands.pendingBroadcasts.size, 1);
  const [bcToken] = commands.pendingBroadcasts.keys();
  const bcGo = mockCtx({ callbackQuery: { data: `bc:go:${bcToken}` } });
  await commands.handleBroadcastCallback(bcGo.ctx);
  assert.ok(bcGo.calls.sent.length >= 1, 'broadcast should send to verified non-banned users');

  // SQLite online hot backup
  const tmpBackup = path.join(os.tmpdir(), `porchlight-test-backup-${Date.now()}.db`);
  try {
    await store.backupTo(tmpBackup);
    assert.ok(fs.existsSync(tmpBackup));
    assert.ok(fs.statSync(tmpBackup).size > 0);
  } finally {
    try { fs.unlinkSync(tmpBackup); } catch { /* ignore */ }
  }
});

test('v1.5.1: expanded preset blockwords (>=250) and bottom-resend panel deletes trigger + old panel without touching visitor messages', async () => {
  const { DEFAULT_BLOCKWORDS } = require('../src/default-words');
  assert.ok(DEFAULT_BLOCKWORDS.length >= 250, `expected >= 250 preset words, got ${DEFAULT_BLOCKWORDS.length}`);

  // 1st bottom button tap: 📊 统计 -> deletes trigger msg 7701, replies new panel
  const tap1 = mockCtx({
    msg: { message_id: 7701, chat: { id: 999999, type: 'private' }, from: { id: 999999 }, text: '📊 统计' },
  });
  await panel.sendStats(tap1.ctx);
  assert.ok(tap1.calls.deleted.some((d) => d.chatId === 999999 && d.msgId === 7701), 'trigger msg must be deleted');
  assert.equal(tap1.calls.replies.length, 1);
  const firstPanelId = tap1.calls.replies[0].message_id;

  // 2nd bottom button tap: 📋 封禁 -> deletes trigger msg 7702 AND deletes old panel firstPanelId, replies fresh panel at bottom
  const tap2 = mockCtx({
    msg: { message_id: 7702, chat: { id: 999999, type: 'private' }, from: { id: 999999 }, text: '📋 封禁' },
  });
  await panel.sendBans(tap2.ctx);
  assert.ok(tap2.calls.deleted.some((d) => d.chatId === 999999 && d.msgId === 7702), '2nd trigger msg must be deleted');
  assert.ok(tap2.calls.deleted.some((d) => d.chatId === 999999 && d.msgId === firstPanelId), 'old panel msg must be deleted');
  assert.equal(tap2.calls.replies.length, 1, 'new panel must be sent fresh at bottom');
  assert.equal(tap2.calls.edits.length, 0, 'must not silently edit old panel up above');

  // Visitor message must NEVER be auto-deleted
  const visitor = { id: 8002, first_name: 'ClientA', username: 'clienta' };
  const visMsg = mockCtx({
    chat: { id: 8002, type: 'private' },
    from: visitor,
    msg: { message_id: 888, chat: { id: 8002, type: 'private' }, from: visitor, text: '正常访客消息' },
  });
  await relay.handleUserMessage(visMsg.ctx);
  assert.equal(visMsg.calls.deleted.length, 0, 'visitor messages must never be auto-deleted');
});
