'use strict';

// Unit tests for the contact-scoped message CONTENT search reader. No real DB / better-sqlite3:
// an in-memory fake `db` handle is injected, so this runs under plain `node --test`. The fake honors
// the chat-id IN(...) list in the scan SQL so we can prove non-contact chats are never scanned.
//
// Run:  node --test test/

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  searchMessages,
  buildContactIndex,
  resolveHandles,
  countOccurrences,
  buildSnippet,
  rankHits,
  buildScanQuery,
} = require('../src/sources/messagesSearch');

// --- real-shaped attributedBody blob builder (mirrors the decoder's fixtures) ---
function classNameBytes(name) {
  const b = Buffer.from(name, 'latin1');
  return Buffer.concat([Buffer.from([b.length]), b]);
}
function buildBlob(text) {
  const body = Buffer.from(text, 'utf8');
  const lenPrefix =
    body.length < 128
      ? Buffer.from([body.length])
      : Buffer.concat([Buffer.from([0x81]), (() => { const b = Buffer.alloc(2); b.writeUInt16LE(body.length); return b; })()]);
  return Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from('streamtyped', 'latin1'),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84]),
    classNameBytes('NSAttributedString'),
    Buffer.from([0x00, 0x84, 0x84]),
    classNameBytes('NSObject'),
    Buffer.from([0x00, 0x85, 0x84, 0x01, 0x2b]),
    lenPrefix,
    body,
    Buffer.from([0x86]),
  ]);
}

// --- fake chat.db ---
const CONTACTS = [
  { personId: 'p-alice', name: 'Alice', values: ['+16045551234'] },
  { personId: 'p-bob', name: 'Bob', values: ['bob@example.com'] },
];

const HANDLE_ROWS = [
  { rowid: 1, handle: '+1 (604) 555-1234' }, // Alice, oddly formatted → matched in JS by last-10
  { rowid: 2, handle: 'bob@example.com' }, // Bob
  { rowid: 3, handle: '+15559999999' }, // non-contact
  { rowid: 4, handle: '+16045550000' }, // non-contact
];

const MEMBERSHIP_ROWS = [
  { chat_id: 100, handle_id: 1 }, // 1:1 with Alice
  { chat_id: 200, handle_id: 2 }, // group: Bob + two non-contacts
  { chat_id: 200, handle_id: 3 },
  { chat_id: 200, handle_id: 4 },
  { chat_id: 300, handle_id: 3 }, // all-non-contact chat — must never be scanned
];

const CHAT_ROWS = [
  { rowid: 100, display_name: null },
  { rowid: 200, display_name: 'Weekend Trip' },
  { rowid: 300, display_name: 'Randos' },
];

const MESSAGE_ROWS = [
  { chat_id: 100, rowid: 10, text: 'Let us grab coffee tomorrow', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 700 },
  { chat_id: 100, rowid: 11, text: null, attributed_body: buildBlob('Coffee sounds great'), handle_id: 0, is_from_me: 1, mac_seconds: 710 },
  { chat_id: 200, rowid: 12, text: 'coffee at the summit?', attributed_body: null, handle_id: 2, is_from_me: 0, mac_seconds: 500 },
  { chat_id: 200, rowid: 13, text: 'no coffee for me', attributed_body: null, handle_id: 3, is_from_me: 0, mac_seconds: 400 },
  { chat_id: 300, rowid: 14, text: 'secret coffee plans', attributed_body: null, handle_id: 3, is_from_me: 0, mac_seconds: 690 },
];

function makeFakeDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            const m = sql.match(/IN \(([^)]+)\)/);
            const allowed = new Set((m ? m[1].split(',') : []).map((s) => Number(s.trim())));
            // Honor the SQL the reader actually builds so paging is exercised end to end: the exclusive
            // recency cursor (`... < N` — the only `<` in the query), newest-first ordering, and the
            // per-page `LIMIT`. The `< N` cursor sits on the mac-seconds CASE expr (which itself only
            // uses `>`), so matching `< (digits)` targets the cursor bound unambiguously.
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = MESSAGE_ROWS.filter((row) => allowed.has(row.chat_id));
            if (before) rows = rows.filter((row) => row.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return MEMBERSHIP_ROWS;
          if (sql.includes('FROM handle')) return HANDLE_ROWS;
          if (sql.includes('FROM chat')) return CHAT_ROWS;
          return [];
        },
      };
    },
  };
}

test('buildContactIndex keys phones by last-10 and emails lowercased', () => {
  const index = buildContactIndex(CONTACTS);

  assert.ok(index.phone.has('6045551234'));
  assert.ok(index.email.has('bob@example.com'));
  assert.equal(index.phone.get('6045551234').personId, 'p-alice');
});

test('resolveHandles matches oddly-formatted handles to their contact', () => {
  const map = resolveHandles(HANDLE_ROWS, buildContactIndex(CONTACTS));

  assert.equal(map.get(1).personId, 'p-alice');
  assert.equal(map.get(2).personId, 'p-bob');
  assert.equal(map.has(3), false); // non-contact
});

test('countOccurrences is case-insensitive and non-overlapping', () => {
  const n = countOccurrences('Coffee coffee COFFEE', 'coffee');

  assert.equal(n, 3);
});

test('buildSnippet windows around the first match with ellipses', () => {
  const long = `${'a'.repeat(100)} needle ${'b'.repeat(100)}`;

  const snippet = buildSnippet(long, 'needle', 10);

  assert.ok(snippet.startsWith('…'));
  assert.ok(snippet.endsWith('…'));
  assert.ok(snippet.toLowerCase().includes('needle'));
});

test('rankHits orders by recency then hit count without mutating input', () => {
  const input = [
    { macSeconds: 100, matchCount: 5 },
    { macSeconds: 200, matchCount: 1 },
    { macSeconds: 200, matchCount: 3 },
  ];

  const ranked = rankHits(input);

  assert.deepEqual(ranked.map((h) => [h.macSeconds, h.matchCount]), [[200, 3], [200, 1], [100, 5]]);
  assert.equal(input[0].macSeconds, 100); // original untouched
});

test('buildScanQuery inlines the chat id list and the lookback cutoff', () => {
  const sql = buildScanQuery([100, 200], 12345, 500);

  assert.ok(sql.includes('IN (100,200)'));
  assert.ok(sql.includes('>= 12345'));
  assert.ok(sql.includes('LIMIT 500'));
  // No cursor passed → no exclusive upper bound clause.
  assert.ok(!sql.includes('<'));
});

test('buildScanQuery adds an exclusive older-than upper bound when a cursor is passed', () => {
  const sql = buildScanQuery([100], 12345, 500, 700);

  // The recency cursor becomes an exclusive `< 700` bound on the same date expression as the floor.
  assert.ok(sql.includes('< 700'));
  // A non-finite cursor is ignored (first-page semantics preserved).
  assert.ok(!buildScanQuery([100], 12345, 500, undefined).includes('<'));
  assert.ok(!buildScanQuery([100], 12345, 500, NaN).includes('<'));
});

test('searchMessages returns ranked, attributed, contact-scoped hits (incl. group + decoded body)', () => {
  const { hits } = searchMessages({ db: makeFakeDb(), query: 'coffee', contacts: CONTACTS });

  // Ordered by recency: msg11 (710, decoded body) → msg10 (700) → msg12 (500) → msg13 (400).
  assert.deepEqual(hits.map((r) => r.messageRowId), [11, 10, 12, 13]);

  const sentByMe = hits.find((r) => r.messageRowId === 11);
  assert.equal(sentByMe.personId, 'p-alice'); // attributed to the 1:1 partner
  assert.equal(sentByMe.isGroup, false);
  assert.ok(sentByMe.snippet.toLowerCase().includes('coffee')); // proves attributedBody decode path

  const fromAlice = hits.find((r) => r.messageRowId === 10);
  assert.equal(fromAlice.personName, 'Alice');
  assert.equal(fromAlice.chatName, null);

  const groupFromBob = hits.find((r) => r.messageRowId === 12);
  assert.equal(groupFromBob.personId, 'p-bob');
  assert.equal(groupFromBob.isGroup, true);
  assert.equal(groupFromBob.chatName, 'Weekend Trip');

  const groupFromStranger = hits.find((r) => r.messageRowId === 13);
  assert.equal(groupFromStranger.personId, 'p-bob'); // non-contact sender → first matched participant

  // Chat 300 (all non-contacts) is never scanned even though it contains the term.
  assert.ok(!hits.some((r) => r.messageRowId === 14));
});

test('searchMessages returns an empty page for an empty query or no contacts', () => {
  assert.deepEqual(searchMessages({ db: makeFakeDb(), query: '   ', contacts: CONTACTS }), {
    hits: [],
    nextCursor: null,
    hasMore: false,
  });
  assert.deepEqual(searchMessages({ db: makeFakeDb(), query: 'coffee', contacts: [] }), {
    hits: [],
    nextCursor: null,
    hasMore: false,
  });
});

test('searchMessages returns an empty page when no handle resolves to a known contact', () => {
  const strangers = [{ personId: 'p-x', name: 'X', values: ['+14168889999'] }];

  const result = searchMessages({ db: makeFakeDb(), query: 'coffee', contacts: strangers });

  assert.deepEqual(result, { hits: [], nextCursor: null, hasMore: false });
});

// --- cursor paging ---------------------------------------------------------------------------------

test('searchMessages reports no more pages when the scan is not capped and all matches fit', () => {
  // The fake db returns 4 matching messages; with a generous scanLimit the whole window is scanned and
  // every match fits in one page → exhausted (hasMore:false, nextCursor:null).
  const { hits, nextCursor, hasMore } = searchMessages({
    db: makeFakeDb(),
    query: 'coffee',
    contacts: CONTACTS,
  });

  assert.equal(hits.length, 4);
  assert.equal(hasMore, false);
  assert.equal(nextCursor, null);
});

test('searchMessages pages by result limit, exposing the oldest-hit cursor and hasMore', () => {
  // limit:2 forces a first page of the two newest hits (msg11@710, msg10@700). Two more matches remain
  // in the scanned window (msg12@500, msg13@400) → hasMore:true, cursor at the oldest returned (700).
  const page1 = searchMessages({ db: makeFakeDb(), query: 'coffee', contacts: CONTACTS, limit: 2 });

  assert.deepEqual(page1.hits.map((h) => h.messageRowId), [11, 10]);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextCursor, 700);
});

test('searchMessages fetches the OLDER page via beforeMacSeconds (strictly older than the cursor)', () => {
  // Feeding the previous page's cursor back as beforeMacSeconds returns only strictly-older matches
  // (msg12@500, msg13@400). No more remain after them → hasMore:false.
  const page2 = searchMessages({
    db: makeFakeDb(),
    query: 'coffee',
    contacts: CONTACTS,
    limit: 2,
    beforeMacSeconds: 700,
  });

  assert.deepEqual(page2.hits.map((h) => h.messageRowId), [12, 13]);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);
  // The cursor is exclusive: the boundary message (msg10@700) is never re-returned.
  assert.ok(!page2.hits.some((h) => h.messageRowId === 10));
});

test('searchMessages flags hasMore when the bounded scan fills its scanLimit', () => {
  // scanLimit:1 caps the scan at a single candidate (the newest, msg11@710) — older candidates remain
  // unexamined → hasMore:true even though the one match fit, with the cursor at that hit to page on.
  const { hits, nextCursor, hasMore } = searchMessages({
    db: makeFakeDb(),
    query: 'coffee',
    contacts: CONTACTS,
    scanLimit: 1,
  });

  assert.deepEqual(hits.map((h) => h.messageRowId), [11]);
  assert.equal(hasMore, true);
  assert.equal(nextCursor, 710);
});
