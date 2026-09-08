'use strict';

// End-to-end tests for the WhatsApp source against a synthetic ChatStorage.sqlite fixture
// (node:test, no third-party deps). Mirrors test/pipeline.test.js.
//
// Run:  node --test test/

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { ContactResolver } = require('../src/contacts');
const { mergeContacts } = require('../src/pipeline');
const { IMessageSource } = require('../src/sources/imessage');
const {
  WhatsAppSource,
  jidToPhone,
  personalPhoneFromSession,
  resetWhatsAppAvailabilityCache,
} = require('../src/sources/whatsapp');
const { HANDLE_PHONE } = require('../src/models');
const makeFixture = require('./makeFixture');

const DAY_MS = 24 * 60 * 60 * 1000;

// Shared fixture for the whole file: a WhatsApp DB, a matching iMessage DB, and an AddressBook.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_wa_test_'));
const whatsappDb = path.join(tmp, 'ChatStorage.sqlite');
const chatDb = path.join(tmp, 'chat.db');
const abDb = path.join(tmp, 'ab', 'Sources', 'T', 'AddressBook-v22.abcddb');
makeFixture.buildWhatsAppDb(whatsappDb);
makeFixture.buildChatDb(chatDb);
makeFixture.buildAddressbook(abDb);
const since = new Date(Date.now() - 5 * 365.25 * DAY_MS);

const fetchWa = () => new WhatsAppSource(whatsappDb).fetchContacts(since);
const fetchIm = () => new IMessageSource(chatDb).fetchContacts(since);

test('isAvailable is true for a readable ChatStorage.sqlite and false when missing', () => {
  assert.equal(new WhatsAppSource(whatsappDb).isAvailable(), true);
  assert.equal(new WhatsAppSource(path.join(tmp, 'nope.sqlite')).isAvailable(), false);
});

test('isAvailable memoizes the read probe but keeps the existence check live', () => {
  resetWhatsAppAvailabilityCache();
  const probe = path.join(tmp, 'probe-ChatStorage.sqlite');
  fs.copyFileSync(whatsappDb, probe);

  // The probe OPENS the store and prepares a statement (387ms on a real 30MB store), and it runs on
  // every thread open — so the second call must not touch the DB at all.
  let opens = 0;
  const realOpen = fs.openSync;
  fs.openSync = (...args) => {
    if (String(args[0]).includes('probe-ChatStorage')) opens += 1;
    return realOpen.apply(fs, args);
  };
  try {
    assert.equal(new WhatsAppSource(probe).isAvailable(), true);
    const afterFirst = opens;
    assert.equal(new WhatsAppSource(probe).isAvailable(), true);
    assert.equal(opens, afterFirst, 'a repeat availability probe must not reopen the store');
  } finally {
    fs.openSync = realOpen;
  }

  // Existence is still checked live, so deleting the store is reported at once despite the warm memo.
  fs.rmSync(probe, { force: true });
  assert.equal(new WhatsAppSource(probe).isAvailable(), false);
  resetWhatsAppAvailabilityCache();
});

test('excludes group chats and out-of-window sessions', () => {
  const contacts = fetchWa();
  const handles = new Set(contacts.map((c) => c.handle));

  // Group chat (@g.us) is excluded entirely.
  assert.ok(![...handles].some((h) => h.includes('120363')), 'group chat excluded');
  // Old Pal (7 years ago) is outside the 5y lookback.
  assert.ok(!handles.has('15551110000'), 'out-of-window session excluded');
  // Only Alice + Dana remain.
  assert.equal(contacts.length, 2);
});

test('extracts E.164 phone digits from the JID and emits a phone handle', () => {
  const byHandle = Object.fromEntries(fetchWa().map((c) => [c.handle, c]));

  assert.ok('15551112222' in byHandle, 'Alice JID -> bare E.164 digits (no @suffix, no +)');
  assert.ok('15550009999' in byHandle, 'Dana JID -> bare E.164 digits');
  for (const c of fetchWa()) {
    assert.equal(c.handleType, HANDLE_PHONE);
    assert.equal(c.source, 'whatsapp');
  }
});

test('counts messages and takes MAX(date) per session (ns and legacy seconds)', () => {
  const byHandle = Object.fromEntries(fetchWa().map((c) => [c.handle, c]));
  const now = Date.now();

  // Alice: 6 msgs stored in ns form, most recent ~1 day ago.
  const alice = byHandle['15551112222'];
  assert.equal(alice.messageCount, 6);
  assert.ok(now - alice.lastContacted.getTime() < 2 * DAY_MS);

  // Dana: 4 msgs stored in LEGACY seconds form, most recent ~5 days ago (proves normalization).
  const dana = byHandle['15550009999'];
  assert.equal(dana.messageCount, 4);
  assert.ok(now - dana.lastContacted.getTime() < 6 * DAY_MS);
  assert.ok(now - dana.lastContacted.getTime() > 4 * DAY_MS);
});

test('a WhatsApp row merges with an iMessage row for the same phone into one person', () => {
  const resolver = new ContactResolver([abDb]);
  assert.ok(resolver.available);

  // iMessage first, then WhatsApp -> the merged source column reads "imessage,whatsapp".
  const people = mergeContacts([...fetchIm(), ...fetchWa()], resolver);
  const byName = Object.fromEntries(people.map((p) => [p.name, p]));

  const alice = byName['Alice Anderson'];
  assert.ok(alice, 'Alice resolved from Contacts');
  assert.equal(alice.source, 'imessage,whatsapp');
  // iMessage phone(30) + email(12) + WhatsApp(6) all fold into one person.
  assert.equal(alice.messageCount, 48);
  assert.equal(alice.phone, '+15551112222');
  assert.equal(alice.email, 'alice@icloud.com');
});

test('jidToPhone strips the @s.whatsapp.net suffix to bare digits', () => {
  assert.equal(jidToPhone('15551234567@s.whatsapp.net'), '15551234567');
  assert.equal(jidToPhone('120363000000000001@g.us'), '120363000000000001');
  assert.equal(jidToPhone(''), '');
  assert.equal(jidToPhone(null), '');
});

test('personalPhoneFromSession reads the number from a phone JID directly', () => {
  assert.equal(personalPhoneFromSession('15551234567@s.whatsapp.net', null), '15551234567');
  // The identifier (a LID here) is ignored when the JID is already a phone JID.
  assert.equal(
    personalPhoneFromSession('15551234567@s.whatsapp.net', '99887766@lid'),
    '15551234567',
  );
});

test('personalPhoneFromSession recovers the number for a LID session from ZCONTACTIDENTIFIER', () => {
  // The bug: a "@lid" JID's local part is an opaque id, not a phone. The paired phone JID lives in
  // ZCONTACTIDENTIFIER, so the real +86 number is read from there rather than from the LID digits.
  assert.equal(
    personalPhoneFromSession('33840819110048@lid', '8613556460407@s.whatsapp.net'),
    '8613556460407',
  );
  assert.notEqual(personalPhoneFromSession('33840819110048@lid', '8613556460407@s.whatsapp.net'), '33840819110048');
});

test('personalPhoneFromSession returns "" for a LID with no paired phone identifier, and for non-1:1 JIDs', () => {
  assert.equal(personalPhoneFromSession('33840819110048@lid', null), '');
  assert.equal(personalPhoneFromSession('33840819110048@lid', ''), '');
  // A LID whose identifier is itself another LID (no phone) cannot resolve.
  assert.equal(personalPhoneFromSession('33840819110048@lid', '55667788@lid'), '');
  // Group and status JIDs are not personal 1:1 sessions.
  assert.equal(personalPhoneFromSession('120363000000000001@g.us', null), '');
  assert.equal(personalPhoneFromSession('123@lid.status', '8613556460407@s.whatsapp.net'), '');
  assert.equal(personalPhoneFromSession('', null), '');
  assert.equal(personalPhoneFromSession(null, null), '');
});
