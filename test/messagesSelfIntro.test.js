'use strict';

// Unit tests for the SELF-INTRODUCED-NAME producer on the iMessage (chat.db) side of the Today inbox:
// the inbound-text scan (`recentInboundTextsByChat`) and its use inside `readRecentThreads` to attach a
// `suggestedName` to an UNSAVED handle macOS Contacts couldn't name. This mirrors the WhatsApp producer
// (`whatsappSelfIntro.test.js`) so both channels surface a self-introduced name identically.
//
// No real chat.db: a fake `db` that answers the SQL shapes `readRecentThreads` issues — the handle /
// chat_handle_join / chat lookups, the bounded message scan (`buildScanQuery`, used for BOTH the
// latest-per-chat pass and the inbound-text scan), and the earliest-per-chat aggregate.
//
// Run:  node --test test/messagesSelfIntro.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  readRecentThreads,
  recentInboundTextsByChat,
} = require('../src/sources/messagesThread');

// One unsaved 1:1 chat per handle. `messages` are newest-first (as buildScanQuery returns them); each
// carries the columns the scan selects. attributed_body null → the decoder falls back to `text`.
function makeDb({ handles, memberships, messages, chats }) {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('FROM handle')) return handles;
          if (sql.includes('chat_handle_join')) return memberships;
          // earliest-per-chat aggregate (has GROUP BY + first_mac_seconds)
          if (sql.includes('first_mac_seconds')) {
            const seen = new Map();
            for (const m of messages) {
              const cid = m.chat_id;
              if (!seen.has(cid) || m.mac_seconds < seen.get(cid)) seen.set(cid, m.mac_seconds);
            }
            return [...seen].map(([chat_id, first_mac_seconds]) => ({ chat_id, first_mac_seconds }));
          }
          // the read-watermark read: `SELECT ROWID AS rowid, … AS last_read_seconds FROM chat`
          if (sql.includes('last_read_seconds')) return chats || [];
          // the bounded message scan (buildScanQuery) — serves latest-per-chat AND the inbound scan
          if (sql.includes('chat_message_join')) return messages.map((m) => ({ ...m }));
          return [];
        },
      };
    },
  };
}

const CONTACTS = []; // no saved contacts → every 1:1 chat is unmatched

test('readRecentThreads attaches a self-introduced name to an unsaved iMessage handle', () => {
  const db = makeDb({
    handles: [{ rowid: 9, handle: '+8613800138000' }],
    memberships: [{ chat_id: 900, handle_id: 9 }],
    chats: [{ rowid: 900, last_read_seconds: 0 }],
    messages: [
      {
        chat_id: 900,
        rowid: 5001,
        text: "Hey, it's Dan Levitan",
        attributed_body: null,
        handle_id: 9,
        is_from_me: 0,
        is_read: 1,
        item_type: 0,
        mac_seconds: 2000,
      },
    ],
  });

  const { unmatched } = readRecentThreads({
    db,
    contacts: CONTACTS,
    cutoffMacSeconds: 0,
    resolveName: () => null, // macOS Contacts can't name this number
    ownerName: 'Ryan Holmes',
  });

  const entry = unmatched.get('+8613800138000');
  assert.ok(entry, 'the unknown number surfaces as an unmatched thread');
  assert.equal(entry.suggestedName, 'Dan Levitan', 'the self-introduced name is attached as a suggestion');
});

test('a nameable handle is skipped — its real name wins, no suggestion is scanned', () => {
  const db = makeDb({
    handles: [{ rowid: 3, handle: '+16045551234' }],
    memberships: [{ chat_id: 903, handle_id: 3 }],
    chats: [{ rowid: 903, last_read_seconds: 0 }],
    messages: [
      {
        chat_id: 903,
        rowid: 5003,
        text: "it's Jordan Lee",
        attributed_body: null,
        handle_id: 3,
        is_from_me: 0,
        is_read: 1,
        item_type: 0,
        mac_seconds: 2100,
      },
    ],
  });

  const { unmatched } = readRecentThreads({
    db,
    contacts: CONTACTS,
    cutoffMacSeconds: 0,
    resolveName: () => 'Jordan (from Contacts)', // Contacts CAN name it
    ownerName: 'Ryan Holmes',
  });

  const entry = unmatched.get('+16045551234');
  assert.ok(entry, 'the thread still surfaces');
  assert.equal(entry.suggestedName, undefined, 'no suggestion is attached when Contacts already names the handle');
});

test('a self-intro that merely echoes the account owner is rejected', () => {
  const db = makeDb({
    handles: [{ rowid: 7, handle: '+15145559999' }],
    memberships: [{ chat_id: 907, handle_id: 7 }],
    chats: [{ rowid: 907, last_read_seconds: 0 }],
    messages: [
      {
        chat_id: 907,
        rowid: 5007,
        text: "hey it's Ryan Holmes",
        attributed_body: null,
        handle_id: 7,
        is_from_me: 0,
        is_read: 1,
        item_type: 0,
        mac_seconds: 2200,
      },
    ],
  });

  const { unmatched } = readRecentThreads({
    db,
    contacts: CONTACTS,
    cutoffMacSeconds: 0,
    resolveName: () => null,
    ownerName: 'Ryan Holmes',
  });

  const entry = unmatched.get('+15145559999');
  assert.ok(entry, 'the thread still surfaces as a plain unknown number');
  assert.equal(entry.suggestedName, undefined, 'an unknown number cannot be suggested under the user’s own name');
});

test('no resolveName provided → scan is skipped entirely (uniform null-shaped output)', () => {
  const db = makeDb({
    handles: [{ rowid: 1, handle: '+15145550000' }],
    memberships: [{ chat_id: 910, handle_id: 1 }],
    chats: [{ rowid: 910, last_read_seconds: 0 }],
    messages: [
      {
        chat_id: 910,
        rowid: 5010,
        text: "it's Dana",
        attributed_body: null,
        handle_id: 1,
        is_from_me: 0,
        is_read: 1,
        item_type: 0,
        mac_seconds: 2300,
      },
    ],
  });

  const { unmatched } = readRecentThreads({ db, contacts: CONTACTS, cutoffMacSeconds: 0 });
  assert.equal(unmatched.get('+15145550000').suggestedName, undefined, 'without a resolver gate the producer never runs');
});

test('recentInboundTextsByChat keeps only inbound real messages, newest-first, capped per chat', () => {
  const messages = [
    { chat_id: 1, rowid: 1, text: 'newest inbound', attributed_body: null, is_from_me: 0, item_type: 0, mac_seconds: 30 },
    { chat_id: 1, rowid: 2, text: 'my reply', attributed_body: null, is_from_me: 1, item_type: 0, mac_seconds: 29 },
    { chat_id: 1, rowid: 3, text: 'service event', attributed_body: null, is_from_me: 0, item_type: 4, mac_seconds: 28 },
    { chat_id: 1, rowid: 4, text: 'older inbound', attributed_body: null, is_from_me: 0, item_type: 0, mac_seconds: 27 },
  ];
  const db = {
    prepare() {
      return { all: () => messages.map((m) => ({ ...m })) };
    },
  };
  const out = recentInboundTextsByChat(db, [1], 0);
  assert.deepEqual(out.get(1), ['newest inbound', 'older inbound'], 'outbound and service rows are dropped, order preserved');

  const capped = recentInboundTextsByChat(db, [1], 0, 1);
  assert.deepEqual(capped.get(1), ['newest inbound'], 'per-chat cap keeps only the newest');
});

test('recentInboundTextsByChat degrades to an empty map when the scan throws', () => {
  const db = { prepare() { throw new Error('no such table: message'); } };
  assert.equal(recentInboundTextsByChat(db, [1], 0).size, 0, 'best-effort: no suggestion rather than a thrown read');
});
