'use strict';

// Unit tests for the combined Messages + WhatsApp thread reader. No real DB / better-sqlite3: fake
// `db` (chat.db) and `waDb` (WhatsApp) handles are injected, so this runs under plain `node --test`.
// The fakes honor the chat/session IN(...) lists, the recency cursor (`< N`), newest-first order, and
// the LIMIT, so the reader's bounded scan + merge + window + zero-in are exercised end-to-end.
//
// Run:  node --test test/messagesThread.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getCombinedThread,
  mergeThreadItems,
  windowThreadItems,
  resolveMessagesChatIds,
} = require('../src/sources/messagesThread');

const CONTACT = { personId: 'p-alice', name: 'Alice', values: ['+16045551234'] };

// --- fake chat.db ---
const HANDLE_ROWS = [{ rowid: 1, handle: '+1 (604) 555-1234' }]; // Alice (odd format → matched by last-10)
const MEMBERSHIP_ROWS = [{ chat_id: 100, handle_id: 1 }]; // 1:1 with Alice
const MESSAGE_ROWS = [
  { chat_id: 100, rowid: 10, text: 'coffee?', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 1050 },
  { chat_id: 100, rowid: 11, text: 'sure!', attributed_body: null, handle_id: 0, is_from_me: 1, mac_seconds: 1250 },
];

function makeFakeChatDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            const inList = sql.match(/chat_id IN \(([^)]*)\)/);
            const ids = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = MESSAGE_ROWS.filter((r) => ids.includes(r.chat_id)).map((r) => ({ ...r }));
            if (before) rows = rows.filter((r) => r.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return MEMBERSHIP_ROWS.map((r) => ({ ...r }));
          if (sql.includes('FROM handle')) return HANDLE_ROWS.map((r) => ({ ...r }));
          return [];
        },
      };
    },
  };
}

// --- fake WhatsApp store ---
const WA_SESSIONS = [{ pk: 1, jid: '16045551234@s.whatsapp.net' }];
const WA_MESSAGES = [
  { rowid: 20, session: 1, text: 'wa: running late', message_type: 0, is_from_me: 0, mac_seconds: 1150 },
];

function makeFakeWaDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('FROM ZWACHATSESSION')) return WA_SESSIONS.map((r) => ({ ...r }));
          if (sql.includes('FROM ZWAMESSAGE')) {
            const inList = sql.match(/ZCHATSESSION IN \(([^)]*)\)/);
            const pks = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = WA_MESSAGES.filter((r) => pks.includes(r.session)).map((r) => ({
              rowid: r.rowid,
              text: r.text,
              message_type: r.message_type,
              is_from_me: r.is_from_me,
              mac_seconds: r.mac_seconds,
            }));
            if (before) rows = rows.filter((r) => r.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          return [];
        },
      };
    },
  };
}

test('mergeThreadItems sorts ascending, de-dupes on id, and tie-breaks deterministically', () => {
  const a = [
    { id: 'messages:2', source: 'messages', messageRowId: 2, macSeconds: 200 },
    { id: 'messages:1', source: 'messages', messageRowId: 1, macSeconds: 100 },
  ];
  const b = [
    { id: 'whatsapp:9', source: 'whatsapp', messageRowId: 9, macSeconds: 100 }, // ties with messages:1
    { id: 'messages:1', source: 'messages', messageRowId: 1, macSeconds: 100 }, // duplicate id
  ];

  const merged = mergeThreadItems(a, b);

  // Ascending by time; the 100-second tie orders 'messages' before 'whatsapp'; the dup is dropped.
  assert.deepEqual(merged.map((i) => i.id), ['messages:1', 'whatsapp:9', 'messages:2']);
});

test('windowThreadItems returns the most-recent tail by default', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: `messages:${i}`,
    source: 'messages',
    messageRowId: i,
    macSeconds: i,
  }));

  const { page, focusId, hasOlder } = windowThreadItems(items, { limit: 3 });

  assert.deepEqual(page.map((i) => i.messageRowId), [7, 8, 9]);
  assert.equal(focusId, null);
  assert.equal(hasOlder, true);
});

test('windowThreadItems zeroes in on the focus message with context and reports its id', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: `messages:${i}`,
    source: 'messages',
    messageRowId: i,
    macSeconds: i,
  }));

  const { page, focusId, hasOlder } = windowThreadItems(items, {
    limit: 4,
    aroundMessageRowId: 5,
    aroundSource: 'messages',
  });

  // limit 4, one item (floor(4/4)) of context below the focus (row 5) → window rows [3,4,5,6].
  assert.deepEqual(page.map((i) => i.messageRowId), [3, 4, 5, 6]);
  assert.equal(focusId, 'messages:5');
  assert.equal(hasOlder, true);
});

test('resolveMessagesChatIds prefers the 1:1 chat via handle resolution, and honors an explicit chatId', () => {
  const viaHandles = resolveMessagesChatIds(makeFakeChatDb(), CONTACT);
  const explicit = resolveMessagesChatIds(makeFakeChatDb(), CONTACT, 777);

  assert.deepEqual(viaHandles, [100]);
  assert.deepEqual(explicit, [777]); // the clicked chat wins verbatim
});

test('getCombinedThread merges Messages + WhatsApp into one ascending timeline', () => {
  const result = getCombinedThread({
    db: makeFakeChatDb(),
    waDb: makeFakeWaDb(),
    whatsappAvailable: true,
    contact: CONTACT,
  });

  // msg@1050, wa@1150, msg@1250 → interleaved by time, newest last.
  assert.deepEqual(result.items.map((i) => i.id), ['messages:10', 'whatsapp:20', 'messages:11']);
  assert.equal(result.items[0].text, 'coffee?');
  assert.equal(result.items[1].source, 'whatsapp');
  assert.equal(result.whatsappAvailable, true);
  assert.equal(result.focusId, null);
});

test('getCombinedThread shows Messages only (never errors) when WhatsApp is unavailable', () => {
  const result = getCombinedThread({
    db: makeFakeChatDb(),
    whatsappAvailable: false, // no WhatsApp handle / store
    contact: CONTACT,
  });

  assert.deepEqual(result.items.map((i) => i.id), ['messages:10', 'messages:11']);
  assert.equal(result.whatsappAvailable, false);
});

test('getCombinedThread degrades to Messages only when the WhatsApp read throws', () => {
  const throwingWaDb = {
    prepare() {
      throw new Error('WhatsApp store locked');
    },
  };

  const result = getCombinedThread({
    db: makeFakeChatDb(),
    waDb: throwingWaDb,
    whatsappAvailable: true,
    contact: CONTACT,
  });

  assert.deepEqual(result.items.map((i) => i.source), ['messages', 'messages']);
  assert.equal(result.whatsappAvailable, false);
});

test('getCombinedThread zeroes in on a deep-linked message and returns its focusId', () => {
  const result = getCombinedThread({
    db: makeFakeChatDb(),
    waDb: makeFakeWaDb(),
    whatsappAvailable: true,
    contact: CONTACT,
    chatId: 100,
    aroundMessageRowId: 11,
    aroundMacSeconds: 1250,
  });

  assert.equal(result.focusId, 'messages:11');
  // The clicked message is present in the returned window, alongside earlier context.
  const ids = result.items.map((i) => i.id);
  assert.ok(ids.includes('messages:11'), 'focus message included');
  assert.ok(ids.includes('whatsapp:20'), 'older WhatsApp context included');
});
