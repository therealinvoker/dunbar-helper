'use strict';

// Unit tests for the bulk recent-directions reader that powers the Today unified inbox's live
// recency ordering. No real DB / better-sqlite3: a fake chat.db handle is injected, honoring the
// chat_id IN(...) list, newest-first order and the LIMIT that `buildScanQuery` emits.
//
// Run:  node --test test/messagesRecentDirections.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getRecentDirections,
  readRecentMessageDirections,
} = require('../src/sources/messagesThread');
const { macAbsoluteToDate } = require('../src/utils');

const CONTACTS = [
  { personId: 'p-alice', name: 'Alice', values: ['+16045551234'] },
  { personId: 'p-bob', name: 'Bob', values: ['+16045559999'] },
  { personId: 'p-karri', name: 'Karri', values: ['+16047715022'] },
];

// Alice: a 1:1 iMessage chat (100) AND a 1:1 SMS chat (101) — the later of the two must win. Bob is
// ONLY in a group chat (200), so he must NOT be surfaced (group activity isn't 1:1 recency).
const HANDLE_ROWS = [
  { rowid: 1, handle: '+1 (604) 555-1234' }, // Alice (odd format → matched by last-10)
  { rowid: 2, handle: '+16045559999' }, // Bob
  { rowid: 3, handle: '+15558887777' }, // a non-contact group member
  { rowid: 4, handle: '+15551112222' }, // Paul — a 1:1 thread with NO saved contact (unmatched)
  { rowid: 5, handle: '+16047715022' }, // Karri — a read thread carrying a Find My service event
];
const MEMBERSHIP_ROWS = [
  { chat_id: 100, handle_id: 1 }, // Alice 1:1 (iMessage)
  { chat_id: 101, handle_id: 1 }, // Alice 1:1 (SMS)
  { chat_id: 102, handle_id: 4 }, // Paul 1:1 — unsaved number
  { chat_id: 103, handle_id: 5 }, // Karri 1:1
  { chat_id: 200, handle_id: 1 }, // group: Alice
  { chat_id: 200, handle_id: 2 }, // group: Bob
  { chat_id: 200, handle_id: 3 }, // group: non-contact
];
const MESSAGE_ROWS = [
  { chat_id: 100, rowid: 10, handle_id: 1, is_from_me: 0, is_read: 1, mac_seconds: 1050 }, // Alice → me (iMessage)
  { chat_id: 100, rowid: 11, handle_id: 0, is_from_me: 1, is_read: 1, mac_seconds: 1250 }, // me → Alice (iMessage) NEWEST in 100
  { chat_id: 101, rowid: 12, handle_id: 1, is_from_me: 0, is_read: 0, mac_seconds: 1400 }, // Alice → me (SMS) — LATEST overall, UNREAD
  { chat_id: 102, rowid: 14, handle_id: 0, is_from_me: 1, is_read: 1, mac_seconds: 1600 }, // me → Paul (unsaved 1:1)
  { chat_id: 200, rowid: 13, handle_id: 2, is_from_me: 0, is_read: 0, mac_seconds: 1900 }, // Bob in a GROUP (must be ignored)
  // Karri: her last REAL message is inbound and already read, but a NEWER Find My / location-share
  // SERVICE row (item_type 4, handle_id 0, is_read 0 forever) sits on top of the thread.
  { chat_id: 103, rowid: 22, handle_id: 5, is_from_me: 0, is_read: 1, item_type: 0, mac_seconds: 1200 },
  { chat_id: 103, rowid: 23, handle_id: 0, is_from_me: 0, is_read: 0, item_type: 4, mac_seconds: 1800 },
];

// A fake macOS Contacts resolver: names ONLY the handles we map here, so a thread can be exercised
// both named (auto-fileable) and un-nameable (surfaced but never filed) — without touching the real
// AddressBook. Injected via `contactResolver` so these tests stay hermetic.
function makeFakeResolver(byHandle = {}) {
  return {
    resolve(handle) {
      const displayName = byHandle[handle];
      return displayName ? { displayName, contactKey: handle } : null;
    },
  };
}
const PAUL_RESOLVER = makeFakeResolver({ '+15551112222': 'Paul Smith' });

// `lastReadRows` seeds `chat.last_read_message_timestamp` (Mac-absolute seconds after the reader's
// normalization) per chat ROWID — the READ WATERMARK Messages advances when you open a thread on ANY
// device. Defaults to none, so every pre-existing test keeps its `is_read`-only behavior.
function makeFakeChatDb(lastReadRows = []) {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('last_read_message_timestamp')) {
            return lastReadRows.map((r) => ({ rowid: r.rowid, last_read_seconds: r.lastReadSeconds }));
          }
          if (sql.includes('chat_message_join')) {
            const inList = sql.match(/chat_id IN \(([^)]*)\)/);
            const ids = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = MESSAGE_ROWS.filter((r) => ids.includes(r.chat_id)).map((r) => ({ ...r }));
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

test('surfaces each contact by their latest 1:1 message, direction included', () => {
  const { available, directions } = getRecentDirections({
    db: makeFakeChatDb(),
    contacts: CONTACTS,
    contactResolver: PAUL_RESOLVER,
  });
  assert.equal(available, true);

  const alice = directions.find((d) => d.personId === 'p-alice');
  assert.ok(alice, 'Alice has 1:1 activity and must be present');
  // Chat 101 (SMS) carries her latest message (mac 1400), inbound → isFromMe false.
  assert.equal(alice.lastMessageAt, macAbsoluteToDate(1400).getTime());
  assert.equal(alice.isFromMe, false);
  // That latest inbound message is is_read = 0 ⇒ genuinely unread (drives the blue dot / count).
  assert.equal(alice.unread, true);
});

test('an inbound message already covered by the chat READ WATERMARK is NOT unread', () => {
  // Alice's latest inbound (chat 101, mac 1400) still has is_read = 0 — the flag the Mac never
  // flipped — but the chat's read watermark is NEWER (1500), which is what happens when the thread was
  // read on another device (iPhone). She must NOT count as unread. This is the Karri over-count fix.
  const { directions } = getRecentDirections({
    db: makeFakeChatDb([{ rowid: 101, lastReadSeconds: 1500 }]),
    contacts: CONTACTS,
    contactResolver: PAUL_RESOLVER,
  });
  const alice = directions.find((d) => d.personId === 'p-alice');
  assert.ok(alice, 'Alice still appears in the inbox (recency is unaffected)');
  assert.equal(alice.lastMessageAt, macAbsoluteToDate(1400).getTime());
  assert.equal(alice.unread, false);
});

test('an inbound message NEWER than the chat read watermark is still unread', () => {
  // Watermark is OLDER than her latest inbound (1300 < 1400) ⇒ genuinely unread, badge counts it.
  const { directions } = getRecentDirections({
    db: makeFakeChatDb([{ rowid: 101, lastReadSeconds: 1300 }]),
    contacts: CONTACTS,
    contactResolver: PAUL_RESOLVER,
  });
  assert.equal(directions.find((d) => d.personId === 'p-alice').unread, true);
});

test('a Find My / location-share SERVICE row is not a message: it neither marks a read thread unread nor bumps it', () => {
  // Karri's thread: last real message inbound + already read (1200), with a newer item_type = 4
  // service event (1800) on top. Treating that event as her "latest message" is what flagged a
  // fully-read thread as unread and pushed the badge one too high.
  const { directions } = getRecentDirections({
    db: makeFakeChatDb(),
    contacts: CONTACTS,
    contactResolver: PAUL_RESOLVER,
  });
  const karri = directions.find((d) => d.personId === 'p-karri');
  assert.ok(karri, 'Karri still appears — her real message anchors the thread');
  assert.equal(karri.lastMessageAt, macAbsoluteToDate(1200).getTime());
  assert.equal(karri.isFromMe, false);
  assert.equal(karri.unread, false);
});

test('ignores group-only contacts (Bob is only in a group chat)', () => {
  const { directions } = getRecentDirections({
    db: makeFakeChatDb(),
    contacts: CONTACTS,
    contactResolver: PAUL_RESOLVER,
  });
  assert.equal(directions.find((d) => d.personId === 'p-bob'), undefined);
});

test('surfaces a NAMED 1:1 thread with no saved contact as UNMATCHED (carrying the resolved name)', () => {
  const { directions, unmatched } = getRecentDirections({
    db: makeFakeChatDb(),
    contacts: CONTACTS,
    contactResolver: PAUL_RESOLVER,
  });
  // Paul's unsaved 1:1 (chat 102) is NOT in directions (no personId to key it on)...
  assert.equal(directions.find((d) => d.personId?.includes('paul')), undefined);
  // ...it comes back as an unmatched thread keyed by the raw handle, carrying the Contacts name.
  const paul = unmatched.find((u) => u.handle === '+15551112222');
  assert.ok(paul, 'the unsaved 1:1 handle must surface as unmatched');
  assert.equal(paul.name, 'Paul Smith');
  assert.equal(paul.lastMessageAt, macAbsoluteToDate(1600).getTime());
  assert.equal(paul.isFromMe, true); // I texted Paul this morning
  assert.equal(paul.unread, false); // latest is my outbound message ⇒ not unread
  // A group-only non-contact (handle 3) must NOT leak in as an unmatched 1:1.
  assert.equal(unmatched.find((u) => u.handle === '+15558887777'), undefined);
});

test('SURFACES an unmatched 1:1 thread macOS Contacts cannot name, with a null name (never dropped)', () => {
  // No resolver names the handle ⇒ an unknown number. It must still reach the inbox (Messages shows
  // it, so Today must too) — `name: null` is the app's signal to display it WITHOUT auto-filing it as
  // a New Friend. Dropping it here is what previously made unknown numbers invisible to Dunbar.
  const { unmatched } = getRecentDirections({
    db: makeFakeChatDb(),
    contacts: CONTACTS,
    contactResolver: makeFakeResolver({}),
  });
  const unknown = unmatched.find((u) => u.handle === '+15551112222');
  assert.ok(unknown, 'an un-nameable unsaved 1:1 must still surface');
  assert.equal(unknown.name, null);
  assert.equal(unknown.lastMessageAt, macAbsoluteToDate(1600).getTime());
  // Still scoped to 1:1: a group-only non-contact never leaks in, named or not.
  assert.equal(unmatched.find((u) => u.handle === '+15558887777'), undefined);
});

test('the later of a contact\'s two 1:1 chats wins', () => {
  const byPerson = readRecentMessageDirections({
    db: makeFakeChatDb(),
    contacts: CONTACTS,
    cutoffMacSeconds: 0,
  });
  // 101 (mac 1400) beats 100 (mac 1250), so the SMS thread is the recency anchor.
  assert.equal(byPerson.get('p-alice').macSeconds, 1400);
  assert.equal(byPerson.get('p-alice').isFromMe, false);
});

test('empty / no-contacts input resolves to an available, empty result', () => {
  assert.deepEqual(getRecentDirections({ db: makeFakeChatDb(), contacts: [] }), {
    available: true,
    directions: [],
    unmatched: [],
  });
});

test('no chat.db handle (and no path) is a non-fatal unavailable result', () => {
  assert.deepEqual(getRecentDirections({ contacts: CONTACTS }), {
    available: false,
    directions: [],
    unmatched: [],
  });
});
