'use strict';

// Unit tests for the SELF-INTRODUCED-NAME producer on the WhatsApp side of the Today inbox: the
// inbound-text scan (`recentInboundTextsByJid`) and its use inside `readRecentWhatsAppThreads` to
// attach a `suggestedName` to an UNSAVED thread WhatsApp couldn't otherwise name — plus the merge that
// carries `suggestedName` up into the directions envelope (`mergeWhatsAppDirections`).
//
// No real DB: a fake `db` that answers BOTH SQL shapes the reader issues — the last-message-per-session
// query (JOIN on ZLASTMESSAGE) and the inbound-text scan (JOIN on ZCHATSESSION, `ZISFROMME = 0`).
//
// Run:  node --test test/whatsappSelfIntro.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  recentInboundTextsByJid,
  readRecentWhatsAppThreads,
} = require('../src/sources/whatsapp');
const { mergeWhatsAppDirections } = require('../src/sources/messagesThread');

// A tiny store: sessions (one 1:1 chat each) + their messages. The fake DB below serves both queries
// from these, honoring `ZISFROMME = 0`, the `IN (...)` jid set, the cutoff, and newest-first ordering.
const SESSIONS = [
  { pk: 1, jid: '15145550001@s.whatsapp.net', identifier: null, partner_name: '\u202a+1 514 555 0001\u202c' },
  { pk: 2, jid: '15145550002@s.whatsapp.net', identifier: null, partner_name: '\u202a+1 514 555 0002\u202c' },
  { pk: 3, jid: '15145550003@s.whatsapp.net', identifier: null, partner_name: 'Nadia Khan' }, // WhatsApp CAN name
  { pk: 4, jid: '99990000@lid', identifier: '15145550004@s.whatsapp.net', partner_name: '\u202a+1 514 555 0004\u202c' },
];

// message rows: { session, text, is_from_me, mac_seconds }
const MESSAGES = [
  // pk1 — a signed inbound message ⇒ should suggest "Dan Levitan"
  { session: 1, text: 'hey, are we still on for monday?', is_from_me: 0, mac_seconds: 900 },
  { session: 1, text: 'let me know\n\n-Dan Levitan', is_from_me: 0, mac_seconds: 1000 },
  { session: 1, text: 'thanks!', is_from_me: 1, mac_seconds: 1100 }, // mine ⇒ never a suggestion source
  // pk2 — only chit-chat, no self-intro ⇒ no suggestion
  { session: 2, text: 'ok sounds good', is_from_me: 0, mac_seconds: 800 },
  { session: 2, text: 'see you there', is_from_me: 0, mac_seconds: 850 },
  // pk3 — inbound intro, but WhatsApp already names the thread ⇒ producer must not even scan it
  { session: 3, text: "hi it's Nadia", is_from_me: 0, mac_seconds: 700 },
  // pk4 — @lid thread, inbound intro ⇒ suggestion keyed by the real E.164 (ZCONTACTIDENTIFIER)
  { session: 4, text: 'my name is Priya Anand', is_from_me: 0, mac_seconds: 600 },
];

function makeFakeDb({ sessions = SESSIONS, messages = MESSAGES } = {}) {
  const jidByPk = new Map(sessions.map((s) => [s.pk, s.jid]));
  return {
    prepare(sql) {
      const inList = () => {
        const m = sql.match(/IN \(([^)]*)\)/);
        if (!m) return null;
        return new Set(m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')));
      };
      const cutoffMatch = sql.match(/>=\s*(-?\d+)/);
      const cutoff = cutoffMatch ? Number(cutoffMatch[1]) : -Infinity;

      // ── inbound-text scan (recentInboundTextsByJid) ──
      if (sql.includes('m.ZISFROMME = 0')) {
        const want = inList();
        const rows = messages
          .filter((r) => r.is_from_me === 0 && r.text != null)
          .filter((r) => r.mac_seconds >= cutoff)
          .filter((r) => !want || want.has(jidByPk.get(r.session)))
          .sort((a, b) => b.mac_seconds - a.mac_seconds)
          .map((r) => ({ jid: jidByPk.get(r.session), text: r.text }));
        return { all: () => rows };
      }

      // ── last-message-per-session (buildRecentSessionsQuery) ──
      if (sql.includes('FROM ZWACHATSESSION')) {
        const limit = sql.match(/LIMIT\s+(\d+)/);
        let out = sessions.map((s) => {
          const msgs = messages
            .filter((r) => r.session === s.pk)
            .sort((a, b) => b.mac_seconds - a.mac_seconds);
          const last = msgs[0];
          return {
            jid: s.jid,
            identifier: s.identifier,
            partner_name: s.partner_name,
            unread_count: 0,
            text: last ? last.text : null,
            message_type: 0,
            is_from_me: last ? last.is_from_me : 0,
            mac_seconds: last ? last.mac_seconds : 0,
          };
        });
        out = out.filter((r) => r.mac_seconds >= cutoff).sort((a, b) => b.mac_seconds - a.mac_seconds);
        if (limit) out = out.slice(0, Number(limit[1]));
        return { all: () => out };
      }
      return { all: () => [] };
    },
  };
}

// ── recentInboundTextsByJid ─────────────────────────────────────────────────────────────────────

test('recentInboundTextsByJid returns inbound texts newest-first, excludes my own + empty', () => {
  const out = recentInboundTextsByJid(makeFakeDb(), ['15145550001@s.whatsapp.net'], 0);
  assert.deepEqual(out.get('15145550001@s.whatsapp.net'), [
    'let me know\n\n-Dan Levitan', // newest inbound first
    'hey, are we still on for monday?',
  ]);
});

test('recentInboundTextsByJid honors the per-thread cap', () => {
  const out = recentInboundTextsByJid(makeFakeDb(), ['15145550001@s.whatsapp.net'], 0, 1);
  assert.equal(out.get('15145550001@s.whatsapp.net').length, 1);
  assert.equal(out.get('15145550001@s.whatsapp.net')[0], 'let me know\n\n-Dan Levitan');
});

test('recentInboundTextsByJid is empty for no jids', () => {
  assert.equal(recentInboundTextsByJid(makeFakeDb(), [], 0).size, 0);
});

// ── readRecentWhatsAppThreads: attach suggestedName ─────────────────────────────────────────────

const read = (over = {}) =>
  readRecentWhatsAppThreads({
    db: makeFakeDb(over.store),
    contacts: over.contacts ?? [],
    cutoffMacSeconds: over.cutoffMacSeconds ?? 0,
    ownerName: over.ownerName,
  });

test('suggests a self-introduced name for an unsaved, WhatsApp-unnamed thread', () => {
  const { unmatched } = read();
  const dan = unmatched.get('15145550001');
  assert.ok(dan, 'the unsaved thread is surfaced');
  assert.equal(dan.name, null, 'WhatsApp had no name for it');
  assert.equal(dan.suggestedName, 'Dan Levitan', 'the signed inbound message is picked up');
});

test('no suggestion when the thread has no self-introduction', () => {
  const { unmatched } = read();
  assert.equal(unmatched.get('15145550002').suggestedName, undefined);
});

test('never scans / suggests when WhatsApp already names the thread', () => {
  const { unmatched } = read();
  // Nadia is WhatsApp-named ⇒ she is a normal named unsaved row, not a suggestion.
  assert.equal(unmatched.get('15145550003').name, 'Nadia Khan');
  assert.equal(unmatched.get('15145550003').suggestedName, undefined);
});

test('resolves a suggestion on a @lid thread by its real E.164 key', () => {
  const { unmatched } = read();
  const priya = unmatched.get('15145550004');
  assert.ok(priya, 'the @lid thread is keyed by its paired phone number');
  assert.equal(priya.suggestedName, 'Priya Anand');
});

test('rejects a self-intro that merely echoes the account owner\u2019s own name', () => {
  const store = {
    messages: [{ session: 1, text: "it's Dan Levitan", is_from_me: 0, mac_seconds: 1000 }],
  };
  const { unmatched } = read({ store, ownerName: 'Dan Levitan' });
  assert.equal(unmatched.get('15145550001').suggestedName, undefined, 'owner name is not suggested');
});

// ── mergeWhatsAppDirections: carry suggestedName into the envelope ───────────────────────────────

test('mergeWhatsAppDirections surfaces suggestedName on a WhatsApp-only unsaved row', () => {
  const out = mergeWhatsAppDirections({
    messages: { available: true, directions: [], unmatched: [] },
    waDb: makeFakeDb(),
    contacts: [],
    cutoffMacSeconds: 0,
  });
  const dan = out.unmatched.find((u) => u.handle === '+15145550001');
  assert.ok(dan);
  assert.equal(dan.name, null);
  assert.equal(dan.suggestedName, 'Dan Levitan');
  // A thread with no intro carries an explicit null (uniform shape for the app).
  const plain = out.unmatched.find((u) => u.handle === '+15145550002');
  assert.equal(plain.suggestedName, null);
});

test('mergeWhatsAppDirections: an authoritative iMessage name wins over a WhatsApp suggestion', () => {
  const out = mergeWhatsAppDirections({
    messages: {
      available: true,
      directions: [],
      unmatched: [
        {
          handle: '+15145550001',
          name: 'Daniel L (Contacts)',
          suggestedName: null,
          inContacts: true,
          lastMessageAt: 999_999_999_999,
          isFromMe: false,
          unread: false,
          channel: 'messages',
        },
      ],
    },
    waDb: makeFakeDb(),
    contacts: [],
    cutoffMacSeconds: 0,
  });
  const row = out.unmatched.find((u) => u.handle === '+15145550001');
  assert.equal(row.name, 'Daniel L (Contacts)', 'the real name is kept');
  // suggestedName is still carried, but the app only reads it when `name` is null.
  assert.equal(row.suggestedName, 'Dan Levitan');
});
