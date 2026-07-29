'use strict';

// Unit tests for the WhatsApp per-person THREAD reader helpers. No real DB / better-sqlite3: an
// in-memory fake `db` handle is injected, so this runs under plain `node --test`. The fake honors the
// session-PK IN(...) list, the recency cursor (`< N`), newest-first order, and the LIMIT so the
// reader's bounded-scan discipline is exercised, not bypassed.
//
// Run:  node --test test/whatsappThread.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  extractWhatsAppText,
  resolveSessionPks,
  readWhatsAppThread,
  buildThreadQuery,
} = require('../src/sources/whatsapp');
const { macAbsoluteToDate } = require('../src/utils');

// --- fake ChatStorage.sqlite ---
// Two 1:1 sessions (Alice, Dana) + a group session that must never match a phone.
const SESSION_ROWS = [
  { pk: 1, jid: '16045551234@s.whatsapp.net' }, // Alice
  { pk: 2, jid: '15550009999@s.whatsapp.net' }, // Dana (non-contact here)
];

// Messages for session 1 (Alice). Mixed: a text, an inbound photo (null ZTEXT), a from-me text.
const WA_MESSAGE_ROWS = [
  { rowid: 10, session: 1, text: 'hey are we still on for friday?', message_type: 0, is_from_me: 0, mac_seconds: 1000 },
  { rowid: 11, session: 1, text: null, message_type: 1, is_from_me: 0, mac_seconds: 1100 }, // photo
  { rowid: 12, session: 1, text: 'yes! see you then', message_type: 0, is_from_me: 1, mac_seconds: 1200 },
];

function makeFakeWaDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('FROM ZWACHATSESSION')) return SESSION_ROWS.map((r) => ({ ...r }));
          if (sql.includes('FROM ZWAMESSAGE')) {
            // Parse the session IN(...) list, optional cursor, and LIMIT the reader built.
            const inList = sql.match(/ZCHATSESSION IN \(([^)]*)\)/);
            const pks = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = WA_MESSAGE_ROWS.filter((r) => pks.includes(r.session)).map((r) => ({
              rowid: r.rowid,
              text: r.text,
              message_type: r.message_type,
              is_from_me: r.is_from_me,
              mac_seconds: r.mac_seconds,
            }));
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

test('readWhatsAppThread returns normalized items with direction, date, and media placeholder', () => {
  const { items, scanCapped } = readWhatsAppThread({
    db: makeFakeWaDb(),
    contactValues: ['+16045551234'],
    cutoffMacSeconds: 0,
  });

  // Newest-first raw scan order (the combined orchestrator re-sorts ascending later).
  assert.deepEqual(items.map((i) => i.messageRowId), [12, 11, 10]);
  const [fromMe, photo, inbound] = items;

  assert.equal(fromMe.source, 'whatsapp');
  assert.equal(fromMe.id, 'whatsapp:12');
  assert.equal(fromMe.isFromMe, true);
  assert.equal(fromMe.text, 'yes! see you then');
  assert.equal(photo.text, '[Photo]'); // null ZTEXT + type 1
  assert.equal(inbound.isFromMe, false);
  assert.equal(inbound.date, macAbsoluteToDate(1000).toISOString());
  assert.equal(scanCapped, false);
});

test('readWhatsAppThread honors the recency cursor for older-page paging', () => {
  const { items } = readWhatsAppThread({
    db: makeFakeWaDb(),
    contactValues: ['+16045551234'],
    cutoffMacSeconds: 0,
    beforeMacSeconds: 1100, // strictly older than the photo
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
