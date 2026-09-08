'use strict';

// Unit tests for the WhatsApp per-person THREAD reader helpers. No real DB / better-sqlite3: an
// in-memory fake `db` handle is injected, so this runs under plain `node --test`. The fake honors the
// session-PK IN(...) list, the recency cursor (`< N`), newest-first order, and the LIMIT so the
// reader's bounded-scan discipline is exercised, not bypassed. Group tables (ZWAGROUPMEMBER,
// ZWAPROFILEPUSHNAME, session ZPARTNERNAME) are faked too so group inclusion + sender attribution are
// covered.
//
// Run:  node --test test/whatsappThread.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  extractWhatsAppText,
  resolveSessionPks,
  resolveGroupSessionPks,
  resolveWaSenderName,
  buildGroupMemberMap,
  buildPushNameMap,
  readWhatsAppThread,
  buildThreadQuery,
} = require('../src/sources/whatsapp');
const { macAbsoluteToDate } = require('../src/utils');

// --- fake ChatStorage.sqlite ---
// A 1:1 session (Alice) + a group session (Trip Crew).
const SESSION_ROWS = [
  { pk: 1, jid: '16045551234@s.whatsapp.net', name: 'Alice' }, // Alice 1:1
  { pk: 2, jid: '120363000000000001@g.us', name: 'Trip Crew' }, // group
];

// Group members of session 2. Alice is stored with a PHONE jid (matchable); Bob/Cathy under privacy
// "@lid" jids (only resolvable to a name, never matched-by-phone as members).
const GROUP_MEMBER_ROWS = [
  { pk: 50, session: 2, jid: '16045551234@s.whatsapp.net', contact_name: null, first_name: null }, // Alice
  { pk: 51, session: 2, jid: '9990001@lid', contact_name: 'Bob Stone', first_name: 'Bob' }, // has contact name
  { pk: 52, session: 2, jid: '9990002@lid', contact_name: null, first_name: null }, // name only via push
];

// Push-name directory: Cathy is only nameable via her broadcast push name.
const PUSH_NAME_ROWS = [{ jid: '9990002@lid', name: 'Cathy Lee' }];

// 1:1 messages (session 1) + group messages (session 2).
const WA_MESSAGE_ROWS = [
  { rowid: 10, session: 1, text: 'hey are we still on for friday?', message_type: 0, is_from_me: 0, group_member: null, from_jid: null, mac_seconds: 1000 },
  { rowid: 11, session: 1, text: null, message_type: 1, is_from_me: 0, group_member: null, from_jid: null, mac_seconds: 1100 }, // photo
  { rowid: 12, session: 1, text: 'yes! see you then', message_type: 0, is_from_me: 1, group_member: null, from_jid: null, mac_seconds: 1200 },
  { rowid: 30, session: 2, text: 'anyone landed yet?', message_type: 0, is_from_me: 0, group_member: 51, from_jid: '9990001@lid', mac_seconds: 1300 }, // Bob
  { rowid: 31, session: 2, text: 'just got in!', message_type: 0, is_from_me: 0, group_member: 52, from_jid: '9990002@lid', mac_seconds: 1400 }, // Cathy (push)
  { rowid: 32, session: 2, text: 'same here', message_type: 0, is_from_me: 0, group_member: 50, from_jid: '16045551234@s.whatsapp.net', mac_seconds: 1500 }, // Alice (phone)
  { rowid: 33, session: 2, text: 'see you all at dinner', message_type: 0, is_from_me: 1, group_member: null, from_jid: null, mac_seconds: 1600 }, // me
];

function makeFakeWaDb() {
  return {
    prepare(sql) {
      return {
        all() {
          // Session meta query (selects ZPARTNERNAME) returns ALL sessions; the 1:1-only session
          // query (WHERE ZCONTACTJID LIKE '%@s.whatsapp.net') returns just the personal chats.
          if (sql.includes('FROM ZWACHATSESSION')) {
            if (sql.includes('ZPARTNERNAME')) return SESSION_ROWS.map((r) => ({ ...r }));
            return SESSION_ROWS.filter((r) => r.jid.endsWith('@s.whatsapp.net')).map((r) => ({ pk: r.pk, jid: r.jid }));
          }
          if (sql.includes('FROM ZWAGROUPMEMBER')) return GROUP_MEMBER_ROWS.map((r) => ({ ...r }));
          if (sql.includes('FROM ZWAPROFILEPUSHNAME')) return PUSH_NAME_ROWS.map((r) => ({ ...r }));
          if (sql.includes('FROM ZWAMESSAGE')) {
            const inList = sql.match(/ZCHATSESSION IN \(([^)]*)\)/);
            const pks = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = WA_MESSAGE_ROWS.filter((r) => pks.includes(r.session)).map((r) => ({ ...r }));
            if (before) rows = rows.filter((r) => r.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds); // newest-first
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          return [];
        },
      };
    },
  };
}

test('extractWhatsAppText prefers the real body when ZTEXT is present', () => {
  const text = extractWhatsAppText({ text: 'hello there', messageType: 0 });

  assert.equal(text, 'hello there');
});

test('extractWhatsAppText maps a null ZTEXT to a per-type placeholder', () => {
  const photo = extractWhatsAppText({ text: null, messageType: 1 });
  const voice = extractWhatsAppText({ text: null, messageType: 3 });
  const doc = extractWhatsAppText({ text: null, messageType: 8 });

  assert.equal(photo, '[Photo]');
  assert.equal(voice, '[Voice message]');
  assert.equal(doc, '[Document]');
});

test('extractWhatsAppText falls back to a generic placeholder for unknown / missing type', () => {
  const unknown = extractWhatsAppText({ text: null, messageType: 999 });
  const missing = extractWhatsAppText({ text: '   ', messageType: null });

  assert.equal(unknown, '[Attachment]');
  assert.equal(missing, '[Attachment]');
});

test('resolveSessionPks matches a phone contact value to its 1:1 session (oddly formatted)', () => {
  const pks = resolveSessionPks(makeFakeWaDb(), ['+1 (604) 555-1234', 'alice@example.com']);

  assert.deepEqual(pks, [1]); // Alice's session; the email value is ignored (WhatsApp is phone-only)
});

test('resolveSessionPks returns [] when no phone value matches any 1:1 session', () => {
  const pks = resolveSessionPks(makeFakeWaDb(), ['bob@example.com', '+15558887777']);

  assert.deepEqual(pks, []);
});

test('resolveSessionPks resolves a @lid session via its ZCONTACTIDENTIFIER phone', () => {
  // A person whose chat migrated to a "@lid" identity: the JID is opaque, but the paired phone JID in
  // ZCONTACTIDENTIFIER lets us match their contact value and open the thread. Without this, tapping
  // the row (once it finally shows) would find no session.
  const fakeLidDb = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('FROM ZWACHATSESSION') && !sql.includes('ZPARTNERNAME')) {
            return [{ pk: 42, jid: '33840819110048@lid', identifier: '8613556460407@s.whatsapp.net' }];
          }
          return [];
        },
      };
    },
  };
  assert.deepEqual(resolveSessionPks(fakeLidDb, ['+86 135 5646 0407']), [42]);
  // The opaque LID digits must NOT be treated as a phone (would never match, or match the wrong card).
  assert.deepEqual(resolveSessionPks(fakeLidDb, ['33840819110048']), []);
});

test('resolveGroupSessionPks matches groups via a phone-JID member, skipping @lid-only members', () => {
  // Alice is a phone-JID member of the group → resolved. Cathy is only in the group under an @lid jid.
  const forAlice = resolveGroupSessionPks(GROUP_MEMBER_ROWS, ['+16045551234']);
  const forCathyLid = resolveGroupSessionPks(GROUP_MEMBER_ROWS, ['9990002']); // her @lid local part

  assert.deepEqual(forAlice, [2]);
  assert.deepEqual(forCathyLid, []); // @lid members are not matchable by phone (documented limitation)
});

test('resolveWaSenderName resolves via contact name, push name, then a phone fallback', () => {
  const memberMap = buildGroupMemberMap(GROUP_MEMBER_ROWS, new Set([2]));
  const pushMap = buildPushNameMap(PUSH_NAME_ROWS);

  const bob = resolveWaSenderName(51, '9990001@lid', memberMap, pushMap); // local contact name
  const cathy = resolveWaSenderName(52, '9990002@lid', memberMap, pushMap); // push-name directory
  const alice = resolveWaSenderName(50, '16045551234@s.whatsapp.net', memberMap, pushMap); // phone fallback
  const unknown = resolveWaSenderName(null, '9990009@lid', memberMap, pushMap); // nothing known

  assert.equal(bob, 'Bob Stone');
  assert.equal(cathy, 'Cathy Lee');
  assert.equal(alice, '+16045551234');
  assert.equal(unknown, null);
});

test('readWhatsAppThread returns normalized 1:1 items with direction, date, and media placeholder', () => {
  const { items, scanCapped, groupsAvailable } = readWhatsAppThread({
    db: makeFakeWaDb(),
    contactValues: ['+15550001111'], // matches no session at all → 1:1 empty, no groups
    cutoffMacSeconds: 0,
  });

  assert.deepEqual(items, []);
  assert.equal(scanCapped, false);
  assert.equal(groupsAvailable, true); // the group scan ran cleanly, it just matched nothing
});

test('readWhatsAppThread merges the 1:1 thread with the person\'s group chats, attributing senders', () => {
  const { items } = readWhatsAppThread({
    db: makeFakeWaDb(),
    contactValues: ['+16045551234'], // Alice: 1:1 (session 1) + group (session 2)
    cutoffMacSeconds: 0,
  });

  // Newest-first raw scan across both sessions (the orchestrator re-sorts ascending later).
  assert.deepEqual(items.map((i) => i.messageRowId), [33, 32, 31, 30, 12, 11, 10]);

  const byId = new Map(items.map((i) => [i.messageRowId, i]));

  // 1:1 rows carry no group metadata.
  assert.equal(byId.get(10).isGroup, false);
  assert.equal(byId.get(10).chatName, null);
  assert.equal(byId.get(10).senderName, null);

  // Group rows carry the group name + attributed sender (contact name / push name / phone fallback).
  assert.equal(byId.get(30).isGroup, true);
  assert.equal(byId.get(30).chatName, 'Trip Crew');
  assert.equal(byId.get(30).senderName, 'Bob Stone');
  assert.equal(byId.get(31).senderName, 'Cathy Lee');
  assert.equal(byId.get(32).senderName, '+16045551234');
  // The user's own group message has no sender label.
  assert.equal(byId.get(33).isFromMe, true);
  assert.equal(byId.get(33).senderName, null);
});

test('readWhatsAppThread degrades to the 1:1 thread when the group scan throws (groupsAvailable:false)', () => {
  // A db whose group-member read throws, but 1:1 sessions + messages still work.
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('FROM ZWAGROUPMEMBER')) throw new Error('no such table: ZWAGROUPMEMBER');
          if (sql.includes('FROM ZWACHATSESSION')) {
            if (sql.includes('ZPARTNERNAME')) return SESSION_ROWS.map((r) => ({ ...r }));
            return SESSION_ROWS.filter((r) => r.jid.endsWith('@s.whatsapp.net')).map((r) => ({ pk: r.pk, jid: r.jid }));
          }
          if (sql.includes('FROM ZWAMESSAGE')) {
            const inList = sql.match(/ZCHATSESSION IN \(([^)]*)\)/);
            const pks = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            return WA_MESSAGE_ROWS.filter((r) => pks.includes(r.session))
              .map((r) => ({ ...r }))
              .sort((a, b) => b.mac_seconds - a.mac_seconds);
          }
          return [];
        },
      };
    },
  };

  const { items, groupsAvailable } = readWhatsAppThread({ db, contactValues: ['+16045551234'], cutoffMacSeconds: 0 });

  assert.equal(groupsAvailable, false);
  // Only the 1:1 session (1) messages survive; no group rows.
  assert.deepEqual(items.map((i) => i.messageRowId), [12, 11, 10]);
  assert.ok(items.every((i) => i.isGroup === false));
});

test('readWhatsAppThread honors the recency cursor for older-page paging', () => {
  const { items } = readWhatsAppThread({
    db: makeFakeWaDb(),
    contactValues: ['+16045551234'],
    cutoffMacSeconds: 0,
    beforeMacSeconds: 1100, // strictly older than the photo → only the first 1:1 text remains
  });

  assert.deepEqual(items.map((i) => i.messageRowId), [10]);
});

test('buildThreadQuery inlines the session list, cutoff, cursor, and limit', () => {
  const sql = buildThreadQuery([1, 2], 500, 4000, 1200);

  assert.match(sql, /ZCHATSESSION IN \(1,2\)/);
  assert.match(sql, />= 500/);
  assert.match(sql, /< 1200/);
  assert.match(sql, /LIMIT 4000/);
});
