'use strict';

// End-to-end tests for the Calendar source against a synthetic Calendar.sqlitedb fixture whose
// schema mirrors the real macOS CalendarStore (node:test, no third-party deps).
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
const { CalendarSource, MAX_ATTENDEES } = require('../src/sources/calendar');
const { HANDLE_EMAIL } = require('../src/models');
const makeFixture = require('./makeFixture');

const DAY_MS = 24 * 60 * 60 * 1000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_cal_test_'));
const calendarDb = path.join(tmp, 'Calendar.sqlitedb');
const chatDb = path.join(tmp, 'chat.db');
const abDb = path.join(tmp, 'ab', 'Sources', 'T', 'AddressBook-v22.abcddb');
makeFixture.buildCalendarDb(calendarDb);
makeFixture.buildChatDb(chatDb);
makeFixture.buildAddressbook(abDb);
const since = new Date(Date.now() - 5 * 365.25 * DAY_MS);

const fetchCal = () => new CalendarSource(calendarDb).fetchContacts(since);
const fetchIm = () => new IMessageSource(chatDb).fetchContacts(since);

test('MAX_ATTENDEES stays aligned with the mobile small-meeting cap', () => {
  assert.equal(MAX_ATTENDEES, 8);
});

test('isAvailable is true for a readable Calendar store and false when missing', () => {
  assert.equal(new CalendarSource(calendarDb).isAvailable(), true);
  assert.equal(new CalendarSource(path.join(tmp, 'nope.sqlitedb')).isAvailable(), false);
});

test('excludes huge invites, solo events, and out-of-window meetings', () => {
  const handles = new Set(fetchCal().map((c) => c.handle));

  // The 10-attendee all-hands is over the cap → none of its attendees appear.
  assert.ok(!handles.has('bigboss@corp.com'), 'huge invite excluded');
  assert.ok(![...handles].some((h) => /^person\d+@corp\.com$/.test(h)), 'all-hands attendees excluded');
  // The 7-year-old 1:1 is outside the 5y lookback.
  assert.ok(!handles.has('oldfriend@example.com'), 'out-of-window meeting excluded');
  // Only Alice, Dana and Erin remain.
  assert.equal(handles.size, 3);
});

test('aggregates co-attendance count and MAX(date) per attendee email', () => {
  const byHandle = Object.fromEntries(fetchCal().map((c) => [c.handle, c]));
  const now = Date.now();

  // Alice attended three 1:1s; most recent ~2 days ago.
  const alice = byHandle['alice@icloud.com'];
  assert.ok(alice, 'Alice present');
  assert.equal(alice.messageCount, 3);
  assert.equal(alice.handleType, HANDLE_EMAIL);
  assert.equal(alice.source, 'calendar');
  assert.ok(now - alice.lastContacted.getTime() < 3 * DAY_MS);

  // Dana attended one small sync.
  assert.equal(byHandle['dana@example.com'].messageCount, 1);
});

test('resolves a blank Participant.email from Identity.address (fallback join)', () => {
  const byHandle = Object.fromEntries(fetchCal().map((c) => [c.handle, c]));

  // Erin's Participant row has an empty email; her address comes from the Identity table.
  const erin = byHandle['erin@example.com'];
  assert.ok(erin, 'Erin resolved via Identity.address');
  assert.equal(erin.messageCount, 1);
});

test('a Calendar row merges with an iMessage/Contacts person by email into one person', () => {
  const resolver = new ContactResolver([abDb]);
  assert.ok(resolver.available);

  // iMessage first, then Calendar → Alice's email ties them to one person, sources "imessage,calendar".
  const people = mergeContacts([...fetchIm(), ...fetchCal()], resolver);
  const byName = Object.fromEntries(people.map((p) => [p.name, p]));

  const alice = byName['Alice Anderson'];
  assert.ok(alice, 'Alice resolved from Contacts');
  assert.ok(alice.source.split(',').includes('calendar'), 'calendar folded into Alice');
  assert.ok(alice.source.split(',').includes('imessage'), 'imessage folded into Alice');
  assert.equal(alice.email, 'alice@icloud.com');
});

test('fetchContacts returns [] (never throws) against a non-Calendar SQLite schema', () => {
  // A valid SQLite DB with the wrong schema stands in for an unexpected macOS build.
  const bogus = path.join(tmp, 'bogus.sqlitedb');
  makeFixture.buildAddressbook(bogus); // real DB, but no CalendarItem/Participant tables
  const src = new CalendarSource(bogus);

  assert.equal(src.isAvailable(), false); // schema feature-detect fails → unavailable
  assert.deepEqual(src.fetchContacts(since), []); // defensive: no throw, no rows
});
