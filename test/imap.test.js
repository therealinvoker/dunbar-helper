'use strict';

// Unit tests for the Email (IMAP) source. These NEVER hit a real server — the pure aggregation is
// tested directly, and the fetch orchestration is driven by an injected mock imapflow-like client.
//
// Run:  node --test test/

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  IMAPSource,
  aggregateEnvelopes,
  looksLikeEmail,
  PROVIDER_PRESETS,
} = require('../src/sources/imap');
const { HANDLE_EMAIL } = require('../src/models');

const D = (s) => new Date(s);

test('looksLikeEmail accepts real addresses and rejects junk', () => {
  assert.equal(looksLikeEmail('alice@example.com'), true);
  assert.equal(looksLikeEmail('bob.smith@mail.co.uk'), true);
  assert.equal(looksLikeEmail('not-an-email'), false);
  assert.equal(looksLikeEmail('missing@domain'), false);
  assert.equal(looksLikeEmail(''), false);
});

test('provider presets are IMAP-over-TLS on 993 (app-password, no OAuth)', () => {
  for (const key of ['gmail', 'icloud', 'outlook']) {
    const p = PROVIDER_PRESETS[key];
    assert.equal(p.port, 993);
    assert.equal(p.secure, true);
    assert.ok(p.host.length > 0);
  }
});

test('aggregateEnvelopes folds From/To/Cc across messages, dropping self', () => {
  const messages = [
    // Received: Alice → me (+cc Bob)
    {
      date: D('2024-01-01T10:00:00Z'),
      from: [{ address: 'Alice@Example.com' }],
      to: [{ address: 'me@example.com' }],
      cc: [{ address: 'bob@example.com' }],
    },
    // Sent: me → Alice
    {
      date: D('2024-03-01T10:00:00Z'),
      from: [{ address: 'me@example.com' }],
      to: [{ address: 'alice@example.com' }],
      cc: [],
    },
    // Received: Alice → me again (newer)
    {
      date: D('2024-06-15T10:00:00Z'),
      from: [{ address: 'alice@example.com' }],
      to: [{ address: 'me@example.com' }],
      cc: [],
    },
  ];

  const byHandle = Object.fromEntries(
    aggregateEnvelopes(messages, { selfAddress: 'me@example.com' }).map((c) => [c.handle, c]),
  );

  // Alice appears in all 3 messages; case-normalized; self never counted.
  const alice = byHandle['alice@example.com'];
  assert.equal(alice.messageCount, 3);
  assert.equal(alice.handleType, HANDLE_EMAIL);
  assert.equal(alice.source, 'email');
  assert.equal(alice.lastContacted.toISOString(), '2024-06-15T10:00:00.000Z'); // MAX(date)

  // Bob only on the first message.
  assert.equal(byHandle['bob@example.com'].messageCount, 1);
  // Self is never emitted as a correspondent.
  assert.ok(!('me@example.com' in byHandle));
});

test('aggregateEnvelopes skips junk/self-only and unparseable-date-only correspondents', () => {
  const messages = [
    {
      date: 'not-a-date',
      from: [{ address: 'ghost@example.com' }],
      to: [{ address: 'me@example.com' }],
      cc: [],
    },
    {
      date: D('2024-02-02T00:00:00Z'),
      from: [{ address: 'me@example.com' }],
      to: [{ address: 'junk-address' }, { address: 'real@example.com' }],
      cc: [],
    },
  ];

  const contacts = aggregateEnvelopes(messages, { selfAddress: 'me@example.com' });
  const handles = new Set(contacts.map((c) => c.handle));

  assert.ok(handles.has('real@example.com'));
  assert.ok(!handles.has('junk-address'), 'malformed address dropped');
  // ghost only ever had an unparseable date → no usable lastContacted → skipped.
  assert.ok(!handles.has('ghost@example.com'));
});

// A mock imapflow-like client: yields canned envelopes from INBOX + a detected Sent mailbox, and
// records that we NEVER requested the body (headers/envelope only).
function makeMockClient(envelopesByMailbox) {
  const fetchOptionsSeen = [];
  const mailboxesOpened = [];
  return {
    fetchOptionsSeen,
    mailboxesOpened,
    async connect() {},
    async logout() {},
    async list() {
      return [
        { path: 'INBOX' },
        { path: 'Sent Mail', specialUse: '\\Sent' },
      ];
    },
    async getMailboxLock(mailbox) {
      mailboxesOpened.push(mailbox);
      this._current = mailbox;
      return { release() {} };
    },
    async *fetch(range, options) {
      fetchOptionsSeen.push(options);
      const list = envelopesByMailbox[this._current] || [];
      for (const env of list) {
        yield { envelope: env, internalDate: env.date };
      }
    },
  };
}

test('IMAPSource.fetchContacts scans INBOX + Sent via the injected client (headers only)', async () => {
  const inbox = [
    { date: D('2024-01-01T00:00:00Z'), from: [{ address: 'alice@example.com' }], to: [{ address: 'me@example.com' }], cc: [] },
  ];
  const sent = [
    { date: D('2024-05-01T00:00:00Z'), from: [{ address: 'me@example.com' }], to: [{ address: 'alice@example.com' }], cc: [{ address: 'carol@example.com' }] },
  ];
  const mock = makeMockClient({ INBOX: inbox, 'Sent Mail': sent });

  const source = new IMAPSource({
    host: 'imap.example.com',
    user: 'me@example.com',
    password: 'app-specific-secret',
    clientFactory: () => mock,
  });

  assert.equal(source.isAvailable(), true);
  const contacts = await source.fetchContacts(new Date('2020-01-01T00:00:00Z'));
  const byHandle = Object.fromEntries(contacts.map((c) => [c.handle, c]));

  // Alice appears in both mailboxes → counted twice; Carol once (cc on the sent message).
  assert.equal(byHandle['alice@example.com'].messageCount, 2);
  assert.equal(byHandle['alice@example.com'].lastContacted.toISOString(), '2024-05-01T00:00:00.000Z');
  assert.equal(byHandle['carol@example.com'].messageCount, 1);

  // Both mailboxes were opened, and NO fetch ever requested the body (envelope-only).
  assert.deepEqual(mock.mailboxesOpened, ['INBOX', 'Sent Mail']);
  for (const opts of mock.fetchOptionsSeen) {
    assert.equal(opts.envelope, true);
    assert.ok(!('bodyParts' in opts) && !('source' in opts), 'never fetches the message body');
  }
});

test('isAvailable is false without full credentials', () => {
  assert.equal(new IMAPSource({ host: 'h', user: 'u' }).isAvailable(), false);
  assert.equal(new IMAPSource({ host: 'h', password: 'p' }).isAvailable(), false);
  assert.equal(new IMAPSource({}).isAvailable(), false);
});
