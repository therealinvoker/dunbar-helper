'use strict';

// Tests for the WhatsApp PROFILE-PHOTO reader (src/sources/whatsapp.js).
//
// Two layers, mirroring the repo's split:
//   * PURE unit tests — fake `db` handles (prepare(sql).all()) + a fake `existsSync`/`readFileSync`,
//     so the join logic, JID filtering, `.thumb`-first file resolution, and data-URI emission run under
//     plain `node --test` with NO native driver (like test/whatsappThread.test.js).
//   * A fixture-backed END-TO-END test — a real ChatStorage.sqlite + LID.sqlite + on-disk thumbnails in
//     a temp container, driving buildWhatsAppPhotoIndex + WhatsAppSource.fetchContacts (like
//     test/whatsapp.test.js). It needs better-sqlite3, so it SELF-SKIPS on an ABI mismatch rather than
//     adding a spurious failure.
//
// Run:  node --test test/whatsappPhoto.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const {
  isPersonPhotoJid,
  buildLidByPhoneKey,
  buildPhotoPathByJid,
  resolveWhatsAppPhotoFile,
  buildWhatsAppPhotoPathIndexFromRows,
  buildWhatsAppPhotoPathIndex,
  whatsAppPhotoFileToDataUri,
  buildWhatsAppPhotoIndex,
} = require('../src/sources/whatsapp');
const { phoneMatchKey } = require('../src/utils');

// A tiny valid JPEG (starts with the FF D8 FF magic) so the raw-JPEG data-URI path is exercised.
const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAACKADAAQAAAABAAAACAAAAAD/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAwMEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD5Dooor8LP9WD/2Q==';

// ── isPersonPhotoJid ─────────────────────────────────────────────────────────────────────────────

test('isPersonPhotoJid: person lid/phone JIDs pass; a_-blob, group, newsletter, empty are rejected', () => {
  assert.equal(isPersonPhotoJid('111222@lid'), true);
  assert.equal(isPersonPhotoJid('15551112222@s.whatsapp.net'), true);
  assert.equal(isPersonPhotoJid('a_blobrow@lid'), false, 'a_-prefixed avatar/blob row is not a file');
  assert.equal(isPersonPhotoJid('120363000000000001@g.us'), false, 'group excluded');
  assert.equal(isPersonPhotoJid('12345@newsletter'), false, 'newsletter excluded');
  assert.equal(isPersonPhotoJid(''), false);
  assert.equal(isPersonPhotoJid(null), false);
});

// ── buildLidByPhoneKey (phone → lid via ZWAZACCOUNT) ───────────────────────────────────────────────

test('buildLidByPhoneKey: maps phoneMatchKey → { lid jid, digits }, scoped to wantedKeys', () => {
  const rows = [
    { phone: '15551112222', jid: '111222@lid' },
    { phone: '15550009999', jid: '999000@lid' },
    { phone: '15553334444', jid: '333444@lid' }, // not wanted → excluded
  ];
  const wanted = new Set([phoneMatchKey('15551112222'), phoneMatchKey('15550009999')]);

  const map = buildLidByPhoneKey(rows, wanted);

  assert.equal(map.size, 2);
  assert.deepEqual(map.get(phoneMatchKey('+1 (555) 111-2222')), { jid: '111222@lid', phone: '15551112222' });
  assert.equal(map.has(phoneMatchKey('15553334444')), false, 'a phone outside wantedKeys is dropped');
});

test('buildLidByPhoneKey: first writer wins; blank phone/jid rows are skipped', () => {
  const rows = [
    { phone: '15551112222', jid: 'first@lid' },
    { phone: '15551112222', jid: 'second@lid' }, // duplicate key → ignored
    { phone: '', jid: 'x@lid' },
    { phone: '15550009999', jid: '' },
  ];

  const map = buildLidByPhoneKey(rows, null); // null → no scoping (keep all)

  assert.equal(map.get(phoneMatchKey('15551112222')).jid, 'first@lid');
  assert.equal(map.size, 1, 'blank phone/jid rows contribute nothing');
});

// ── buildPhotoPathByJid (lid → ZPATH via ZWAPROFILEPICTUREITEM) ────────────────────────────────────

test('buildPhotoPathByJid: keeps person JIDs; skips a_-blob and group/newsletter rows', () => {
  const rows = [
    { jid: '111222@lid', path: 'Media/Profile/111222-1' },
    { jid: '15557778888@s.whatsapp.net', path: 'Media/Profile/777888-3' },
    { jid: 'a_blobrow@lid', path: 'Media/Profile/blob' },
    { jid: '120363000000000001@g.us', path: 'Media/Profile/group' },
    { jid: '999@newsletter', path: 'Media/Profile/news' },
    { jid: 'dup@lid', path: 'first' },
    { jid: 'dup@lid', path: 'second' }, // first writer wins
  ];

  const map = buildPhotoPathByJid(rows);

  assert.equal(map.get('111222@lid'), 'Media/Profile/111222-1');
  assert.equal(map.get('15557778888@s.whatsapp.net'), 'Media/Profile/777888-3');
  assert.equal(map.has('a_blobrow@lid'), false);
  assert.equal(map.has('120363000000000001@g.us'), false);
  assert.equal(map.has('999@newsletter'), false);
  assert.equal(map.get('dup@lid'), 'first');
});

// ── resolveWhatsAppPhotoFile (.thumb-first file resolution + traversal guard) ───────────────────────

test('resolveWhatsAppPhotoFile: prefers the .thumb sibling over a missing full-res', () => {
  const container = '/wa';
  const present = new Set(['/wa/Media/Profile/x.thumb']); // only the thumb exists
  const existsSync = (p) => present.has(p);

  const file = resolveWhatsAppPhotoFile('Media/Profile/x', container, { existsSync });

  assert.equal(file, '/wa/Media/Profile/x.thumb');
});

test('resolveWhatsAppPhotoFile: falls back to full-res when the thumb is absent; null when neither exists', () => {
  const container = '/wa';
  const onlyFull = new Set(['/wa/Media/Profile/y']);
  const fullOnly = resolveWhatsAppPhotoFile('Media/Profile/y', container, { existsSync: (p) => onlyFull.has(p) });
  const none = resolveWhatsAppPhotoFile('Media/Profile/z', container, { existsSync: () => false });

  assert.equal(fullOnly, '/wa/Media/Profile/y');
  assert.equal(none, null);
});

test('resolveWhatsAppPhotoFile: rejects an absolute path or a container-escaping traversal', () => {
  const container = '/wa';
  const existsSync = () => true; // even if "present", an escaping path must be refused

  assert.equal(resolveWhatsAppPhotoFile('/etc/passwd', container, { existsSync }), null);
  assert.equal(resolveWhatsAppPhotoFile('../../etc/passwd', container, { existsSync }), null);
  assert.equal(resolveWhatsAppPhotoFile('', container, { existsSync }), null);
});

// ── buildWhatsAppPhotoPathIndexFromRows (the full join, pure) ──────────────────────────────────────

const ACCOUNT_ROWS = [
  { phone: '15551112222', jid: '111222@lid' }, // Alice: lid primary
  { phone: '15550009999', jid: '999000@lid' }, // Dana: DB path but no file on disk
  { phone: '15557778888', jid: '777888@lid' }, // Eve: no lid profile row → phone-JID secondary
];
const PROFILE_ROWS = [
  { jid: '111222@lid', path: 'Media/Profile/111222-1' },
  { jid: '999000@lid', path: 'Media/Profile/999000-2' }, // file NOT present below
  { jid: '15557778888@s.whatsapp.net', path: 'Media/Profile/777888-3' }, // secondary
  { jid: 'a_blob@lid', path: 'Media/Profile/blob' },
];
const PRESENT_FILES = new Set([
  '/wa/Media/Profile/111222-1.thumb', // Alice thumb
  '/wa/Media/Profile/777888-3.thumb', // Eve thumb
  // 999000-2 intentionally absent → Dana resolves to nothing
]);

test('buildWhatsAppPhotoPathIndexFromRows: lid PRIMARY join + phone-JID SECONDARY, thumb-on-disk only', () => {
  const wanted = new Set([
    phoneMatchKey('15551112222'),
    phoneMatchKey('15550009999'),
    phoneMatchKey('15557778888'),
  ]);

  const index = buildWhatsAppPhotoPathIndexFromRows({
    accountRows: ACCOUNT_ROWS,
    profileRows: PROFILE_ROWS,
    wantedKeys: wanted,
    containerDir: '/wa',
    existsSync: (p) => PRESENT_FILES.has(p),
  });

  // Alice resolves via the lid join; Eve via the phone-JID secondary; Dana has a DB path but no file.
  assert.equal(index.get(phoneMatchKey('15551112222')), '/wa/Media/Profile/111222-1.thumb');
  assert.equal(index.get(phoneMatchKey('15557778888')), '/wa/Media/Profile/777888-3.thumb');
  assert.equal(index.has(phoneMatchKey('15550009999')), false, 'no file on disk → not indexed');
  assert.equal(index.size, 2);
});

// ── buildWhatsAppPhotoPathIndex (opens injected DBs; guards) ───────────────────────────────────────

/** A fake read-only db handle that serves ZWAZACCOUNT or ZWAPROFILEPICTUREITEM rows by SQL sniffing. */
function makeFakeDb(kind) {
  return {
    prepare(sql) {
      return {
        all() {
          if (kind === 'lid' && sql.includes('ZWAZACCOUNT')) return ACCOUNT_ROWS.map((r) => ({ ...r }));
          if (kind === 'chat' && sql.includes('ZWAPROFILEPICTUREITEM')) return PROFILE_ROWS.map((r) => ({ ...r }));
          return [];
        },
      };
    },
    close() {},
  };
}

test('buildWhatsAppPhotoPathIndex: opens LID + ChatStorage (injected), resolves wanted phones', () => {
  const index = buildWhatsAppPhotoPathIndex(['+1 (555) 111-2222', '15557778888', 'nope@example.com'], {
    chatDbPath: '/wa/ChatStorage.sqlite',
    lidDbPath: '/wa/LID.sqlite',
    containerDir: '/wa',
    existsSync: (p) => PRESENT_FILES.has(p) || p === '/wa/LID.sqlite' || p === '/wa/ChatStorage.sqlite',
    openDb: (p) => makeFakeDb(p.endsWith('LID.sqlite') ? 'lid' : 'chat'),
  });

  assert.equal(index.get(phoneMatchKey('15551112222')), '/wa/Media/Profile/111222-1.thumb');
  assert.equal(index.get(phoneMatchKey('15557778888')), '/wa/Media/Profile/777888-3.thumb');
  assert.equal(index.size, 2, 'the email value is ignored (WhatsApp is phone-only)');
});

test('buildWhatsAppPhotoPathIndex: a missing LID.sqlite (or ChatStorage) degrades to an empty map', () => {
  const index = buildWhatsAppPhotoPathIndex(['15551112222'], {
    chatDbPath: '/wa/ChatStorage.sqlite',
    lidDbPath: '/wa/LID.sqlite',
    containerDir: '/wa',
    existsSync: (p) => p === '/wa/ChatStorage.sqlite', // LID.sqlite absent
    openDb: () => makeFakeDb('lid'),
  });

  assert.equal(index.size, 0);
});

test('buildWhatsAppPhotoPathIndex: no phone values → empty map (no DB open attempted)', () => {
  let opened = false;
  const index = buildWhatsAppPhotoPathIndex([], {
    existsSync: () => true,
    openDb: () => {
      opened = true;
      return makeFakeDb('lid');
    },
  });

  assert.equal(index.size, 0);
  assert.equal(opened, false);
});

test('buildWhatsAppPhotoPathIndex: an open/read failure degrades to an empty map (never throws)', () => {
  const index = buildWhatsAppPhotoPathIndex(['15551112222'], {
    chatDbPath: '/wa/ChatStorage.sqlite',
    lidDbPath: '/wa/LID.sqlite',
    containerDir: '/wa',
    existsSync: () => true,
    openDb: () => {
      throw new Error('EPERM: no Full Disk Access');
    },
  });

  assert.equal(index.size, 0);
});

// ── whatsAppPhotoFileToDataUri (.thumb raw, else sips downscale) ───────────────────────────────────

test('whatsAppPhotoFileToDataUri: a .thumb JPEG is base64d RAW into a data:image/jpeg URI', () => {
  const bytes = Buffer.from(TINY_JPEG_BASE64, 'base64');
  const uri = whatsAppPhotoFileToDataUri('/wa/Media/Profile/x.thumb', { readFileSync: () => bytes });

  assert.equal(uri, `data:image/jpeg;base64,${bytes.toString('base64')}`, 'raw base64, no re-encode');
});

test('whatsAppPhotoFileToDataUri: an unreadable / empty file yields null (never throws)', () => {
  const missing = whatsAppPhotoFileToDataUri('/wa/gone.thumb', {
    readFileSync: () => {
      throw new Error('ENOENT');
    },
  });
  const empty = whatsAppPhotoFileToDataUri('/wa/empty.thumb', { readFileSync: () => Buffer.alloc(0) });

  assert.equal(missing, null);
  assert.equal(empty, null);
});

test('buildWhatsAppPhotoIndex: maps phoneMatchKey → data URI for resolvable handles', () => {
  const bytes = Buffer.from(TINY_JPEG_BASE64, 'base64');
  const index = buildWhatsAppPhotoIndex(['15551112222', '15557778888'], {
    chatDbPath: '/wa/ChatStorage.sqlite',
    lidDbPath: '/wa/LID.sqlite',
    containerDir: '/wa',
    existsSync: (p) => PRESENT_FILES.has(p) || p === '/wa/LID.sqlite' || p === '/wa/ChatStorage.sqlite',
    openDb: (p) => makeFakeDb(p.endsWith('LID.sqlite') ? 'lid' : 'chat'),
    readFileSync: () => bytes,
  });

  const expected = `data:image/jpeg;base64,${bytes.toString('base64')}`;
  assert.equal(index.get(phoneMatchKey('15551112222')), expected);
  assert.equal(index.get(phoneMatchKey('15557778888')), expected);
});

// ── Fixture-backed END-TO-END (needs better-sqlite3; self-skips on ABI mismatch) ───────────────────

/**
 * True when better-sqlite3 actually OPENS for the running Node ABI (else the DB-backed test self-skips).
 * `require('better-sqlite3')` succeeds even on an ABI mismatch — the native addon only `dlopen`s when a
 * Database is constructed — so we probe an in-memory DB, which is what surfaces `ERR_DLOPEN_FAILED`.
 */
function nativeSqliteAvailable() {
  try {
    const Database = require('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}
const nativeSkip = nativeSqliteAvailable() ? false : 'better-sqlite3 ABI mismatch (run via npm run test:native)';

test('END-TO-END: buildWhatsAppPhotoIndex resolves real DBs + on-disk thumbnails', { skip: nativeSkip }, () => {
  const makeFixture = require('./makeFixture');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_wa_photo_'));
  try {
    const { chatDb } = makeFixture.buildWhatsAppPhotoContainer(dir);
    const index = buildWhatsAppPhotoIndex(['15551112222', '15550009999', '15557778888'], { chatDbPath: chatDb });

    // Alice (lid primary) + Eve (phone-JID secondary) resolve to a JPEG data URI; Dana's file is absent.
    assert.match(index.get(phoneMatchKey('15551112222')) || '', /^data:image\/jpeg;base64,/);
    assert.match(index.get(phoneMatchKey('15557778888')) || '', /^data:image\/jpeg;base64,/);
    assert.equal(index.has(phoneMatchKey('15550009999')), false, 'a DB path with no file on disk → no photo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('END-TO-END: WhatsAppSource.fetchContacts attaches the WhatsApp photo as a data URI', { skip: nativeSkip }, () => {
  const makeFixture = require('./makeFixture');
  const { WhatsAppSource } = require('../src/sources/whatsapp');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_wa_photo_'));
  try {
    const { chatDb } = makeFixture.buildWhatsAppPhotoContainer(dir);
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const byHandle = Object.fromEntries(new WhatsAppSource(chatDb).fetchContacts(since).map((c) => [c.handle, c]));

    assert.match(byHandle['15551112222'].photo, /^data:image\/jpeg;base64,/, 'Alice gets her WhatsApp face');
    assert.match(byHandle['15557778888'].photo, /^data:image\/jpeg;base64,/, 'Eve resolves via the secondary join');
    assert.equal(byHandle['15550009999'].photo, '', 'Dana has a photo row but no file on disk → no photo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('END-TO-END: fetchContacts degrades to no photos when LID.sqlite is absent', { skip: nativeSkip }, () => {
  const makeFixture = require('./makeFixture');
  const { WhatsAppSource } = require('../src/sources/whatsapp');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_wa_nolid_'));
  try {
    const { chatDb, lidDb } = makeFixture.buildWhatsAppPhotoContainer(dir);
    fs.rmSync(lidDb, { force: true }); // remove the phone→lid store
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const contacts = new WhatsAppSource(chatDb).fetchContacts(since);

    assert.ok(contacts.length >= 1, 'contacts are still returned');
    assert.ok(contacts.every((c) => c.photo === ''), 'no LID.sqlite → every photo degrades to empty (no throw)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
