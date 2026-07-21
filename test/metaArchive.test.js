'use strict';

// Tests for the Meta DYI archive source (node:test, no third-party test deps). Ports the phone's
// dunbar-app/src/lib/meta-import.test.ts pure-helper tests and adds end-to-end fixture-archive
// parsing (zip + unzipped folder) plus a cross-source name merge through pipeline.mergeContacts.
//
// Run:  node --test test/

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const {
  fixMojibake,
  detectSelf,
  parseInbox,
  parseFacebookFriends,
  combineAndDedupe,
  parseMetaArchive,
} = require('../src/sources/metaArchive');
const { ContactResolver } = require('../src/contacts');
const { mergeContacts } = require('../src/pipeline');
const { IMessageSource } = require('../src/sources/imessage');
const { HANDLE_NAME } = require('../src/models');
const makeFixture = require('./makeFixture');

const DAY_MS = 24 * 60 * 60 * 1000;
const { mojibake } = makeFixture;

// ── Ported pure-helper tests (mirror meta-import.test.ts) ────────────────────

test('fixMojibake decodes double-encoded UTF-8 and leaves clean text alone', () => {
  assert.equal(fixMojibake(mojibake('José Muñoz')), 'José Muñoz');
  assert.equal(fixMojibake('John Appleseed'), 'John Appleseed');
  assert.equal(fixMojibake('田中さん'), '田中さん'); // already real Unicode -> untouched
  assert.equal(fixMojibake(''), '');
});

test('detectSelf picks the participant in every thread, else the most frequent', () => {
  assert.equal(
    detectSelf([
      { participants: ['Me', 'John'] },
      { participants: ['Me', 'Jane'] },
      { participants: ['Me', 'John', 'Jane'] },
    ]),
    'Me',
  );
  assert.equal(
    detectSelf([
      { participants: ['Me', 'John'] },
      { participants: ['Me', 'Jane'] },
      { participants: ['Jane', 'Kate'] },
    ]),
    'Me',
  );
  assert.equal(detectSelf([]), undefined);
});

test('parseInbox merges multi-batch threads, sums counts, takes newest timestamp', () => {
  const files = [
    {
      path: 'messages/inbox/john_1/message_1.json',
      thread: { participants: [{ name: 'Me' }, { name: 'John' }], messages: [{ timestamp_ms: 100 }, { timestamp_ms: 200 }] },
    },
    {
      path: 'messages/inbox/john_1/message_2.json',
      thread: { participants: [{ name: 'Me' }, { name: 'John' }], messages: [{ timestamp_ms: 300 }] },
    },
    {
      path: 'messages/inbox/jane_2/message_1.json',
      thread: { participants: [{ name: 'Me' }, { name: 'Jane' }], messages: [{ timestamp_ms: 50 }] },
    },
  ];

  const john = parseInbox(files, 'instagram').find((p) => p.name === 'John');

  assert.deepEqual(john, { name: 'John', messageCount: 3, lastContactAt: 300, source: 'instagram' });
});

test('parseInbox excludes group chats and subtracts self', () => {
  const files = [
    { path: 'messages/inbox/a/message_1.json', thread: { participants: [{ name: 'Me' }, { name: 'John' }], messages: [{ timestamp_ms: 1 }] } },
    { path: 'messages/inbox/b/message_1.json', thread: { participants: [{ name: 'Me' }, { name: 'Jane' }], messages: [{ timestamp_ms: 2 }] } },
    { path: 'messages/inbox/g/message_1.json', thread: { participants: [{ name: 'Me' }, { name: 'John' }, { name: 'Jane' }], messages: [{ timestamp_ms: 3 }] } },
  ];

  const names = parseInbox(files, 'messenger').map((p) => p.name).sort();

  assert.deepEqual(names, ['Jane', 'John']); // group excluded, "Me" subtracted
});

test('parseInbox repairs mojibake in participant names', () => {
  const files = [
    { path: 'messages/inbox/a/message_1.json', thread: { participants: [{ name: 'Me' }, { name: mojibake('José') }], messages: [{ timestamp_ms: 1 }] } },
    { path: 'messages/inbox/b/message_1.json', thread: { participants: [{ name: 'Me' }, { name: 'Jane' }], messages: [{ timestamp_ms: 2 }] } },
  ];

  const names = parseInbox(files, 'instagram').map((p) => p.name).sort();

  assert.deepEqual(names, ['Jane', 'José']);
});

test('parseFacebookFriends reads name-only rows (mojibake repaired), tolerates shapes', () => {
  assert.deepEqual(parseFacebookFriends({ friends: [{ name: mojibake('Renée') }, { name: 'Sam Carter' }] }), [
    { name: 'Renée', messageCount: 0, source: 'facebook' },
    { name: 'Sam Carter', messageCount: 0, source: 'facebook' },
  ]);
  assert.deepEqual(parseFacebookFriends([{ name: 'Ann' }]), [{ name: 'Ann', messageCount: 0, source: 'facebook' }]);
  assert.deepEqual(parseFacebookFriends({ nope: true }), []);
});

test('combineAndDedupe folds by normalized name, prefers a message source over a friend', () => {
  assert.deepEqual(
    combineAndDedupe([
      [
        { name: 'John Smith', messageCount: 5, lastContactAt: 100, source: 'messenger' },
        { name: 'john smith', messageCount: 3, lastContactAt: 400, source: 'messenger' },
      ],
    ]),
    [{ name: 'John Smith', messageCount: 8, lastContactAt: 400, source: 'messenger' }],
  );

  assert.deepEqual(
    combineAndDedupe([
      [{ name: 'Jane Doe', messageCount: 0, source: 'facebook' }],
      [{ name: 'Jane Doe', messageCount: 4, lastContactAt: 200, source: 'messenger' }],
    ]),
    [{ name: 'Jane Doe', messageCount: 4, lastContactAt: 200, source: 'messenger' }],
  );

  assert.deepEqual(combineAndDedupe([[{ name: 'Solo Friend', messageCount: 0, source: 'facebook' }]]), [
    { name: 'Solo Friend', messageCount: undefined, lastContactAt: undefined, source: 'facebook' },
  ]);
});

// ── End-to-end archive parsing (zip + folder) ────────────────────────────────

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_meta_test_'));
const igZip = makeFixture.writeArchiveZip(path.join(tmp, 'instagram.zip'), makeFixture.buildInstagramArchiveFiles());
const fbDir = makeFixture.writeArchiveDir(path.join(tmp, 'facebook_dir'), makeFixture.buildFacebookArchiveFiles());

test('parseMetaArchive reads a .zip, tags source=instagram, merges batches, excludes groups', async () => {
  const contacts = await parseMetaArchive(igZip, 'instagram');
  const byName = Object.fromEntries(contacts.map((c) => [c.handle, c]));

  // Group thread (Pat/Sam) excluded; "Me" never emitted.
  assert.ok(!('Pat' in byName) && !('Sam' in byName) && !('Me' in byName), 'group + self excluded');

  // Alice: message_1 (100,200) + message_2 (300) merged -> 3 msgs, newest ts 300.
  const alice = byName['Alice Anderson'];
  assert.ok(alice, 'Alice parsed');
  assert.equal(alice.handleType, HANDLE_NAME);
  assert.equal(alice.source, 'instagram');
  assert.equal(alice.messageCount, 3);
  assert.equal(alice.lastContacted.getTime(), 300);

  // Mojibake name repaired end-to-end (through the zip round-trip).
  assert.ok('José Muñoz' in byName, 'mojibake repaired from archive bytes');
});

test('parseMetaArchive reads an unzipped folder, tags source=facebook, parses friends', async () => {
  const contacts = await parseMetaArchive(fbDir, 'facebook');
  const byName = Object.fromEntries(contacts.map((c) => [c.handle, c]));

  // Dana has a DM (2 msgs) AND is a friend -> folded into one message-bearing row.
  const dana = byName['Dana Doe'];
  assert.ok(dana, 'Dana parsed');
  assert.equal(dana.source, 'facebook');
  assert.equal(dana.messageCount, 2);
  assert.equal(dana.lastContacted.getTime(), 950);

  // Solo friend (no DM) surfaces name-only: 0 messages, epoch-0 date.
  const renee = byName['Renée Léon'];
  assert.ok(renee, 'solo friend parsed (mojibake repaired)');
  assert.equal(renee.messageCount, 0);
  assert.equal(renee.lastContacted.getTime(), 0);
});

test('parseMetaArchive returns [] for a folder with no message/friends JSON', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_meta_empty_'));
  fs.writeFileSync(path.join(empty, 'readme.txt'), 'nothing here');

  assert.deepEqual(await parseMetaArchive(empty, 'instagram'), []);
});

// ── Cross-source merge through the SAME pipeline ─────────────────────────────

test('a name-only Instagram row fuses with an iMessage person via the Contacts resolver', async () => {
  const chatDb = path.join(tmp, 'chat.db');
  const abDb = path.join(tmp, 'ab', 'Sources', 'T', 'AddressBook-v22.abcddb');
  makeFixture.buildChatDb(chatDb);
  makeFixture.buildAddressbook(abDb); // has "Alice Anderson" with phone + email
  const since = new Date(Date.now() - 5 * 365.25 * DAY_MS);

  const resolver = new ContactResolver([abDb]);
  const iMessage = new IMessageSource(chatDb).fetchContacts(since);
  const instagram = await parseMetaArchive(igZip, 'instagram');

  const people = mergeContacts([...iMessage, ...instagram], resolver);
  const byName = Object.fromEntries(people.map((p) => [p.name, p]));

  // Alice's iMessage phone+email (42) + Instagram name row (3) all fold into ONE person because the
  // resolver ties the name "Alice Anderson" to the same Contacts record as her phone/email.
  const alice = byName['Alice Anderson'];
  assert.ok(alice, 'Alice merged across iMessage + Instagram');
  assert.equal(alice.source, 'imessage,instagram');
  assert.equal(alice.messageCount, 42 + 3);
  assert.equal(alice.phone, '+15551112222');

  // "José Muñoz" isn't in Contacts -> stands alone as a name-only Instagram row.
  const jose = byName['José Muñoz'];
  assert.ok(jose, 'unmatched Meta name stands alone');
  assert.equal(jose.source, 'instagram');
  assert.equal(jose.phone, '');
  assert.equal(jose.email, '');
});
