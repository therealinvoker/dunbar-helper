'use strict';

// End-to-end tests against the synthetic fixture (node:test, no third-party deps).
// Node port of tests/test_pipeline.py.
//
// Run:  node --test test/

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { ContactResolver } = require('../src/contacts');
const { CSV_HEADER, writeCsv } = require('../src/csvWriter');
const { mergeContacts } = require('../src/pipeline');
const { IMessageSource } = require('../src/sources/imessage');
const {
  isoUtc,
  macAbsoluteToDate,
  normalizePhone,
  phoneMatchKey,
} = require('../src/utils');
const makeFixture = require('./makeFixture');

const DAY_MS = 24 * 60 * 60 * 1000;

// Shared fixture for the whole file.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_test_'));
const chatDb = path.join(tmp, 'chat.db');
const abDb = path.join(tmp, 'ab', 'Sources', 'T', 'AddressBook-v22.abcddb');
makeFixture.buildChatDb(chatDb);
makeFixture.buildAddressbook(abDb);
const since = new Date(Date.now() - 5 * 365.25 * DAY_MS);

const fetch = () => new IMessageSource(chatDb).fetchContacts(since);

test('excludes group and out-of-window messages', () => {
  const contacts = fetch();
  const handles = new Set(contacts.map((c) => c.handle));

  assert.ok(!handles.has('+15550000001'), 'Dave (group) excluded');
  assert.ok(!handles.has('+15550000002'), 'Erin (group) excluded');
  assert.ok(!handles.has('+15559998888'), 'Frank (outside lookback) excluded');
  assert.equal(contacts.length, 4); // Alice(phone), Alice(email), Bob, Carol
});

test('handles ns and legacy-second timestamps', () => {
  const byHandle = Object.fromEntries(fetch().map((c) => [c.handle, c]));

  // Alice phone uses ns; Alice email uses legacy seconds. Both convert to sane recent dates.
  const alicePhone = byHandle['+1 (555) 111-2222'];
  const aliceEmail = byHandle['alice@icloud.com'];
  const now = Date.now();
  assert.ok(now - alicePhone.lastContacted.getTime() < 4 * DAY_MS);
  assert.ok(now - aliceEmail.lastContacted.getTime() < 3 * DAY_MS);
});

test('merges handles by contact', () => {
  const resolver = new ContactResolver([abDb]);
  assert.ok(resolver.available);
  const people = mergeContacts(fetch(), resolver);
  const byName = Object.fromEntries(people.map((p) => [p.name, p]));

  // Alice's phone (30) + email (12) merge into one person with both columns filled.
  assert.ok('Alice Anderson' in byName);
  const alice = byName['Alice Anderson'];
  assert.equal(alice.messageCount, 42);
  assert.equal(alice.phone, '+15551112222');
  assert.equal(alice.email, 'alice@icloud.com');
  assert.equal(alice.source, 'imessage');

  // Carol is not in Contacts -> stays as a raw-handle person.
  assert.equal(people.length, 3);
});

test('no contacts does not merge', () => {
  const resolver = new ContactResolver([]); // disabled
  const people = mergeContacts(fetch(), resolver);
  assert.equal(people.length, 4); // Alice's two handles stay separate
});

test('CSV schema and format', () => {
  const resolver = new ContactResolver([abDb]);
  const people = mergeContacts(fetch(), resolver);
  const out = path.join(tmp, 'out.csv');
  const rows = writeCsv(people, out);
  assert.equal(rows, people.length);

  const text = fs.readFileSync(out, 'utf8');
  const lines = text.split('\r\n').filter((l) => l.length > 0);
  assert.equal(lines[0], 'name,phone,email,source,message_count,last_contacted_at,photo');
  assert.deepEqual(CSV_HEADER, lines[0].split(','));
  // CRLF line endings (byte-compatible with Python's csv module).
  assert.ok(text.includes('\r\n'));
  // last_contacted_at is now the SECOND-TO-LAST column (the appended `photo` column follows it), so
  // every data row carries an ISO 8601 UTC timestamp immediately before that trailing photo field.
  assert.match(text, /,\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z,/);
});

test('carries the Contacts thumbnail through to the CSV photo column', () => {
  const resolver = new ContactResolver([abDb]);
  const people = mergeContacts(fetch(), resolver);
  const byName = Object.fromEntries(people.map((p) => [p.name, p]));

  // Alice has an embedded likeness in the fixture AddressBook -> a JPEG data URI.
  assert.match(byName['Alice Anderson'].photo, /^data:image\/jpeg;base64,/);
  // Bob is in Contacts but has no image -> empty. Carol isn't in Contacts -> empty.
  assert.equal(byName['Bob Brown'] ? byName['Bob Brown'].photo : '', '');
});

test('a source-provided fallback photo (e.g. WhatsApp) fills a person with no Contacts likeness', () => {
  // Carol isn't in Contacts and carries a WhatsApp-style fallback avatar on the SourceContact.
  const resolver = new ContactResolver([abDb]);
  const waCarol = {
    handle: '+15553334444',
    handleType: 'phone',
    messageCount: 3,
    lastContacted: new Date(),
    source: 'whatsapp',
    photo: 'data:image/jpeg;base64,WA_CAROL',
  };

  const people = mergeContacts([waCarol], resolver);
  const carol = people.find((p) => p.phone === '+15553334444');

  assert.ok(carol, 'Carol emitted');
  assert.equal(carol.photo, 'data:image/jpeg;base64,WA_CAROL', 'the WhatsApp fallback avatar fills the empty photo');
});

test('a Contacts likeness ALWAYS wins over a source fallback photo (fallback never overwrites)', () => {
  // Alice HAS an embedded AddressBook likeness. A WhatsApp fallback on her SourceContact must not win.
  const resolver = new ContactResolver([abDb]);
  const waAlice = {
    handle: '+15551112222',
    handleType: 'phone',
    messageCount: 2,
    lastContacted: new Date(),
    source: 'whatsapp',
    photo: 'data:image/jpeg;base64,WA_SHOULD_NOT_WIN',
  };

  const people = mergeContacts([waAlice], resolver);
  const alice = people.find((p) => p.name === 'Alice Anderson');

  assert.ok(alice, 'Alice resolved from Contacts');
  assert.match(alice.photo, /^data:image\/jpeg;base64,/);
  assert.notEqual(alice.photo, 'data:image/jpeg;base64,WA_SHOULD_NOT_WIN', 'Contacts likeness kept, fallback ignored');
});

test('normalizePhone', () => {
  assert.equal(normalizePhone('(555) 123-4567'), '5551234567');
  assert.equal(normalizePhone('+1 555 123 4567'), '+15551234567');
});

test('phoneMatchKey is format-insensitive', () => {
  assert.equal(phoneMatchKey('+15551234567'), phoneMatchKey('(555) 123-4567'));
});

test('timestamp conversion ns and seconds', () => {
  const dt = new Date(Date.UTC(2025, 2, 14, 0, 0, 0));
  const macNs = makeFixture.toMacNs(dt); // BigInt
  const macS = makeFixture.toMacSeconds(dt); // Number
  assert.equal(isoUtc(macAbsoluteToDate(Number(macNs))), '2025-03-14T00:00:00Z');
  assert.equal(isoUtc(macAbsoluteToDate(macS)), '2025-03-14T00:00:00Z');
});
