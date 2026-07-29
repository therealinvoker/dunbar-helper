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
  tokenizeQuery,
  contactNameMatchesTerm,
  detectPersonTerms,
  buildSnippet,
  buildHeadSnippet,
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
  // Each hit now carries the chat.db chat ROWID so the friend card can zero in on the exact thread.
  assert.equal(fromAlice.chatId, 100);

  const groupFromBob = hits.find((r) => r.messageRowId === 12);
  assert.equal(groupFromBob.personId, 'p-bob');
  assert.equal(groupFromBob.isGroup, true);
  assert.equal(groupFromBob.chatName, 'Weekend Trip');
  assert.equal(groupFromBob.chatId, 200);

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

// --- multi-term (AND) + person-aware search --------------------------------------------------------

test('tokenizeQuery splits on whitespace, lowercases, dedupes, and keeps quoted phrases whole', () => {
  assert.deepEqual(tokenizeQuery('  Canada   SURF '), ['canada', 'surf']);
  assert.deepEqual(tokenizeQuery('surf surf canada'), ['surf', 'canada']); // deduped, order kept
  assert.deepEqual(tokenizeQuery('"new york" surf'), ['new york', 'surf']); // quoted phrase = one term
  assert.deepEqual(tokenizeQuery(''), []);
  assert.deepEqual(tokenizeQuery(null), []);
});

test('tokenizeQuery drops punctuation-only tokens so "joel + canada" == "joel canada"', () => {
  // A lone "+" (or any punctuation-only run) the user typed as a separator is NOT a content term.
  assert.deepEqual(tokenizeQuery('joel + canada'), ['joel', 'canada']);
  assert.deepEqual(tokenizeQuery('canada - surf'), ['canada', 'surf']);
  assert.deepEqual(tokenizeQuery('!!! ??? +'), []); // all-punctuation query → no terms
  // Tokens that merely CONTAIN punctuation but carry an alphanumeric are kept verbatim.
  assert.deepEqual(tokenizeQuery('+1 c++'), ['+1', 'c++']);
});

test('contactNameMatchesTerm matches ONLY the first (given-name) token, by equality or prefix', () => {
  assert.equal(contactNameMatchesTerm('Joel Ramirez', 'joel'), true); // first token equals
  assert.equal(contactNameMatchesTerm('Joel Ramirez', 'jo'), true); // prefix of the first token
  // A trailing token is NO LONGER a match — this is what wrongly consumed content words before.
  assert.equal(contactNameMatchesTerm('Joel Ramirez', 'ram'), false); // last-name token, not first
  assert.equal(contactNameMatchesTerm('Joel Ramirez', 'surf'), false);
  // Regression: an org whose TRAILING token is "canada" must NOT be named by the content word.
  assert.equal(contactNameMatchesTerm('LEATT Canada', 'canada'), false);
  assert.equal(contactNameMatchesTerm('Air Canada Bat Phone', 'canada'), false);
  assert.equal(contactNameMatchesTerm('LEATT Canada', 'leatt'), true); // its own first token still matches
});

test('detectPersonTerms partitions person vs content terms and collects the person scope', () => {
  const contacts = [
    { personId: 'p-joel', name: 'Joel Ramirez', values: [] },
    { personId: 'p-kate', name: 'Kate Winters', values: [] },
    // Orgs whose trailing token is "canada" — the exact contacts that used to mis-classify "canada".
    { personId: 'p-leatt', name: 'LEATT Canada', values: [] },
    { personId: 'p-air', name: 'Air Canada Bat Phone', values: [] },
  ];

  const joelSurf = detectPersonTerms(['joel', 'surf'], contacts);
  assert.deepEqual(joelSurf.personTerms, ['joel']);
  assert.deepEqual(joelSurf.contentTerms, ['surf']);
  assert.deepEqual([...joelSurf.personScopeIds], ['p-joel']);

  // "canada" is CONTENT even though "LEATT Canada" / "Air Canada Bat Phone" exist (first token ≠ canada).
  const joelCanada = detectPersonTerms(['joel', 'canada'], contacts);
  assert.deepEqual(joelCanada.personTerms, ['joel']);
  assert.deepEqual(joelCanada.contentTerms, ['canada']);
  assert.deepEqual([...joelCanada.personScopeIds], ['p-joel']);

  const canadaSurf = detectPersonTerms(['canada', 'surf'], contacts);
  assert.deepEqual(canadaSurf.personTerms, []);
  assert.deepEqual(canadaSurf.contentTerms, ['canada', 'surf']);
  assert.equal(canadaSurf.personScopeIds.size, 0);
});

test('buildSnippet windows around the earliest matched term from a term list', () => {
  const text = `${'x'.repeat(60)} surf then canada`;

  const snippet = buildSnippet(text, ['canada', 'surf'], 10);

  assert.ok(snippet.startsWith('…')); // truncated on the left (match is deep in the text)
  assert.ok(snippet.toLowerCase().includes('surf')); // anchored on the earliest term (surf < canada)
});

test('buildHeadSnippet returns the leading window for person-only (no content term) hits', () => {
  const snippet = buildHeadSnippet(`${'a'.repeat(200)}`, 20);

  assert.ok(!snippet.startsWith('…')); // starts at the head
  assert.ok(snippet.endsWith('…')); // truncated tail
  assert.equal(snippet.length, 41); // 2*radius chars + the ellipsis
});

// A second fake chat.db for the person-scoping / AND scenarios. Joel and Kate each have a 1:1 chat.
// Joel's chat carries BOTH "canada" and "surf" (across messages); Kate's carries ONLY "surf" — so an
// AND query for "canada surf" must qualify Joel and drop Kate, and a "joel surf" person query must
// scope to Joel and never scan Kate's chat at all.
const P_CONTACTS = [
  { personId: 'p-joel', name: 'Joel Ramirez', values: ['+16045551000'] },
  { personId: 'p-kate', name: 'Kate Winters', values: ['+16045552000'] },
];

const P_HANDLE_ROWS = [
  { rowid: 1, handle: '+16045551000' }, // Joel
  { rowid: 2, handle: '+16045552000' }, // Kate
];

const P_MEMBERSHIP_ROWS = [
  { chat_id: 100, handle_id: 1 }, // 1:1 with Joel
  { chat_id: 200, handle_id: 2 }, // 1:1 with Kate
];

const P_CHAT_ROWS = [
  { rowid: 100, display_name: null },
  { rowid: 200, display_name: null },
];

const P_MESSAGE_ROWS = [
  // Joel
  { chat_id: 100, rowid: 10, text: 'Canada is beautiful this time of year', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 900 },
  { chat_id: 100, rowid: 11, text: 'went surfing yesterday with friends', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 800 },
  { chat_id: 100, rowid: 12, text: 'surf trip to Canada next week, so much surf', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 700 },
  { chat_id: 100, rowid: 13, text: 'let us grab coffee', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 600 },
  // Kate — surf but never canada
  { chat_id: 200, rowid: 20, text: 'surfing every weekend', attributed_body: null, handle_id: 2, is_from_me: 0, mac_seconds: 850 },
  { chat_id: 200, rowid: 21, text: 'beach day', attributed_body: null, handle_id: 2, is_from_me: 0, mac_seconds: 650 },
];

function makePersonDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            const m = sql.match(/IN \(([^)]+)\)/);
            const allowed = new Set((m ? m[1].split(',') : []).map((s) => Number(s.trim())));
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = P_MESSAGE_ROWS.filter((row) => allowed.has(row.chat_id));
            if (before) rows = rows.filter((row) => row.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return P_MEMBERSHIP_ROWS;
          if (sql.includes('FROM handle')) return P_HANDLE_ROWS;
          if (sql.includes('FROM chat')) return P_CHAT_ROWS;
          return [];
        },
      };
    },
  };
}

test('searchMessages ANDs content terms at the CONVERSATION level (both present qualifies, one does not)', () => {
  // "canada surf": no term names a contact → both are content terms, scan spans all contacts. Joel's
  // chat has BOTH terms (across messages) → qualifies; Kate's has ONLY surf → dropped entirely.
  const { hits } = searchMessages({ db: makePersonDb(), query: 'canada surf', contacts: P_CONTACTS });

  const ids = hits.map((h) => h.messageRowId);
  // Only Joel's term-bearing messages surface (10=canada, 11=surf, 12=both); 13 (no term) is omitted.
  assert.deepEqual(ids, [10, 11, 12]);
  assert.ok(hits.every((h) => h.personId === 'p-joel'));
  // Kate never appears — her conversation is missing "canada".
  assert.ok(!hits.some((h) => h.personId === 'p-kate'));
});

test('searchMessages scopes to a person named by a term and ANDs only the remaining content terms', () => {
  // "joel surf": "joel" names contact Joel → scope to Joel's chat; "surf" is the lone content term.
  const { hits } = searchMessages({ db: makePersonDb(), query: 'joel surf', contacts: P_CONTACTS });

  const ids = hits.map((h) => h.messageRowId);
  // Joel's surf-bearing messages only (11, 12). Kate has surf too but is OUTSIDE the person scope.
  assert.deepEqual(ids, [11, 12]);
  assert.ok(hits.every((h) => h.personId === 'p-joel'));
  assert.ok(!ids.includes(20)); // Kate's surf message is never scanned
});

test('searchMessages returns a person\'s most-recent messages when the query is only a person', () => {
  // "joel": person term with ZERO content terms → surface Joel's recent messages, no content filter.
  const { hits } = searchMessages({ db: makePersonDb(), query: 'joel', contacts: P_CONTACTS });

  assert.deepEqual(hits.map((h) => h.messageRowId), [10, 11, 12, 13]); // all of Joel's, recency order
  assert.ok(hits.every((h) => h.personId === 'p-joel'));
  assert.equal(hits[0].matchCount, 0); // no content term → zero occurrences
  assert.ok(hits[0].snippet && hits[0].snippet.length > 0); // still carries a lead snippet
});

test('searchMessages reports multi-term matchCount and a term-anchored snippet', () => {
  const { hits } = searchMessages({ db: makePersonDb(), query: 'canada surf', contacts: P_CONTACTS });

  const both = hits.find((h) => h.messageRowId === 12); // "surf trip to Canada next week, so much surf"
  assert.equal(both.matchCount, 3); // canada×1 + surf×2
  assert.equal(both.distinctTermCount, 2);
  assert.ok(both.snippet.toLowerCase().includes('surf'));
  assert.ok(both.snippet.toLowerCase().includes('canada'));
});

test('searchMessages pages the AND-gated results by recency, preserving the cursor', () => {
  const page1 = searchMessages({ db: makePersonDb(), query: 'canada surf', contacts: P_CONTACTS, limit: 2 });

  assert.deepEqual(page1.hits.map((h) => h.messageRowId), [10, 11]); // two newest qualifying hits
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextCursor, 800); // oldest returned

  const page2 = searchMessages({
    db: makePersonDb(),
    query: 'canada surf',
    contacts: P_CONTACTS,
    limit: 2,
    beforeMacSeconds: 800,
  });

  // Joel's chat still qualifies within the older window (msg12 carries both terms); only its
  // term-bearing message surfaces, and there is nothing older after it.
  assert.deepEqual(page2.hits.map((h) => h.messageRowId), [12]);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);
});

// --- person scope + content AND across MULTIPLE person chats (the "joel canada" bug) --------------
// Joel participates in TWO chats: 100 mentions "canada", 101 never does. A "joel canada" query must
// scope to Joel AND still require the content term per conversation — surfacing ONLY chat 100, NOT
// every conversation Joel is in. This is the exact case the single-chat person fixtures above cannot
// exercise. "joel + canada" (a literal "+" typed between terms) must behave identically.
const MC_CONTACTS = [{ personId: 'p-joel', name: 'Joel Ramirez', values: ['+16045551000'] }];

const MC_HANDLE_ROWS = [{ rowid: 1, handle: '+16045551000' }];

const MC_MEMBERSHIP_ROWS = [
  { chat_id: 100, handle_id: 1 }, // Joel chat A — mentions canada
  { chat_id: 101, handle_id: 1 }, // Joel chat B — no canada
];

const MC_CHAT_ROWS = [
  { rowid: 100, display_name: null },
  { rowid: 101, display_name: null },
];

const MC_MESSAGE_ROWS = [
  { chat_id: 100, rowid: 10, text: 'our trip to Canada was unreal', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 900 },
  { chat_id: 100, rowid: 11, text: 'lets grab coffee soon', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 890 },
  { chat_id: 101, rowid: 20, text: 'happy birthday!', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 800 },
  { chat_id: 101, rowid: 21, text: 'see you at the game', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 790 },
];

function makeMultiChatJoelDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            const m = sql.match(/IN \(([^)]+)\)/);
            const allowed = new Set((m ? m[1].split(',') : []).map((s) => Number(s.trim())));
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = MC_MESSAGE_ROWS.filter((row) => allowed.has(row.chat_id));
            if (before) rows = rows.filter((row) => row.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return MC_MEMBERSHIP_ROWS;
          if (sql.includes('FROM handle')) return MC_HANDLE_ROWS;
          if (sql.includes('FROM chat')) return MC_CHAT_ROWS;
          return [];
        },
      };
    },
  };
}

test('searchMessages composes person scope + content AND: only the person chats containing the content term surface', () => {
  // "joel canada": scope to Joel (person term) AND require "canada" per conversation. Chat 100 has it,
  // chat 101 does not → ONLY chat 100's canada message surfaces. It must NOT return every Joel thread.
  const { hits } = searchMessages({ db: makeMultiChatJoelDb(), query: 'joel canada', contacts: MC_CONTACTS });

  assert.deepEqual(hits.map((h) => h.messageRowId), [10]);
  assert.ok(hits.every((h) => h.personId === 'p-joel'));
  // Chat 101 (birthday/game — no "canada") is dropped even though Joel is in it.
  assert.ok(!hits.some((h) => h.messageRowId === 20 || h.messageRowId === 21));
});

test('searchMessages treats "joel + canada" (literal +) exactly like "joel canada"', () => {
  const withPlus = searchMessages({ db: makeMultiChatJoelDb(), query: 'joel + canada', contacts: MC_CONTACTS });
  const withoutPlus = searchMessages({ db: makeMultiChatJoelDb(), query: 'joel canada', contacts: MC_CONTACTS });

  assert.deepEqual(withPlus.hits.map((h) => h.messageRowId), [10]);
  assert.deepEqual(
    withPlus.hits.map((h) => h.messageRowId),
    withoutPlus.hits.map((h) => h.messageRowId),
  );
});

// --- REGRESSION: "joel canada" with a contact literally named "…Canada" present -------------------
// The reported bug: the user has orgs named "LEATT Canada" / "Air Canada Bat Phone", so the old
// substring/any-token classifier consumed "canada" as a PERSON term, emptied contentTerms, and took
// the person-only HEAD-snippet path — dumping ALL of Joel's recent lines (canada or not). With the
// first-token rule, "canada" stays CONTENT, so ONLY message lines that actually contain "canada"
// surface. Joel has canada + non-canada lines; the canada org has its OWN chat that must stay out of
// scope (query scopes to the person "joel", not the org).
const RG_CONTACTS = [
  { personId: 'p-joel', name: 'Joel Ramirez', values: ['+16045551000'] },
  { personId: 'p-leatt', name: 'LEATT Canada', values: ['+16045559999'] },
];

const RG_HANDLE_ROWS = [
  { rowid: 1, handle: '+16045551000' }, // Joel
  { rowid: 2, handle: '+16045559999' }, // LEATT Canada org
];

const RG_MEMBERSHIP_ROWS = [
  { chat_id: 100, handle_id: 1 }, // Joel 1:1
  { chat_id: 300, handle_id: 2 }, // LEATT Canada 1:1
];

const RG_CHAT_ROWS = [
  { rowid: 100, display_name: null },
  { rowid: 300, display_name: null },
];

const RG_MESSAGE_ROWS = [
  // Joel: one canada line, several non-canada lines that the buggy head-snippet path would leak.
  { chat_id: 100, rowid: 10, text: 'our trip to Canada was unreal', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 900 },
  { chat_id: 100, rowid: 11, text: 'lets grab coffee soon', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 890 },
  { chat_id: 100, rowid: 12, text: 'happy birthday!', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 880 },
  // LEATT Canada org chat — mentions canada, but is OUT of the "joel" person scope entirely.
  { chat_id: 300, rowid: 30, text: 'Your LEATT Canada order shipped', attributed_body: null, handle_id: 2, is_from_me: 0, mac_seconds: 870 },
];

function makeCanadaOrgDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            const m = sql.match(/IN \(([^)]+)\)/);
            const allowed = new Set((m ? m[1].split(',') : []).map((s) => Number(s.trim())));
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = RG_MESSAGE_ROWS.filter((row) => allowed.has(row.chat_id));
            if (before) rows = rows.filter((row) => row.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return RG_MEMBERSHIP_ROWS;
          if (sql.includes('FROM handle')) return RG_HANDLE_ROWS;
          if (sql.includes('FROM chat')) return RG_CHAT_ROWS;
          return [];
        },
      };
    },
  };
}

test('searchMessages "joel canada" returns ONLY canada lines even when a "…Canada" contact exists (the reported bug)', () => {
  const { hits } = searchMessages({ db: makeCanadaOrgDb(), query: 'joel canada', contacts: RG_CONTACTS });

  // ONLY Joel's canada-bearing line surfaces — NOT the buggy head-snippet dump of every Joel line.
  assert.deepEqual(hits.map((h) => h.messageRowId), [10]);
  assert.ok(hits.every((h) => h.personId === 'p-joel'));
  // Every returned hit's text actually contains "canada" (content filter was applied, not skipped).
  assert.ok(hits.every((h) => h.snippet && h.snippet.toLowerCase().includes('canada')));
  // Joel's non-canada lines (coffee, birthday) are dropped — proves the head-snippet path is NOT taken.
  assert.ok(!hits.some((h) => h.messageRowId === 11 || h.messageRowId === 12));
  // The LEATT Canada ORG chat is out of the "joel" person scope, so it never appears.
  assert.ok(!hits.some((h) => h.messageRowId === 30));
  // matchCount reflects a real content hit (not the zero of a person-only head snippet).
  assert.equal(hits[0].matchCount, 1);
});
