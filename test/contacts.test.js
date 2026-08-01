'use strict';

// Unit tests for the duplicate-card photo-preference fix in the Contacts resolver.
// These are DB-free (they exercise the pure `indexContactByKey` helper plus the real
// `contactPhotoDataUri` sips path), so they run under plain `node --test` without the
// native better-sqlite3 driver the DB-backed pipeline tests need.
//
// Run:  node --test test/contacts.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  indexContactByKey,
  contactPhotoDataUri,
  externalImageUuid,
  externalImagePath,
  readPhotoBytes,
  normalizeSourceId,
} = require('../src/contacts');

// A tiny valid 8×8 JPEG (matches the pipeline fixture's likeness) so the sips path can turn a
// contact's raw blob into a real data URI end-to-end. AddressBook prefixes an embedded blob with a
// 0x01 tag byte; the resolver strips it, so `photoBlob` here is the raw JPEG (tag already removed).
const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAACKADAAQAAAABAAAACAAAAAD/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAwMEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD5Dooor8LP9WD/2Q==';

const makeContact = (contactKey, displayName, withPhoto) => ({
  contactKey,
  displayName,
  photoBlob: withPhoto ? Buffer.from(TINY_JPEG_BASE64, 'base64') : null,
});

test('indexes an absent key and returns the stored contact', () => {
  const map = new Map();
  const bob = makeContact('db#1', 'Bob Brown', false);

  const stored = indexContactByKey(map, '5551234567', bob);

  assert.equal(stored, bob);
  assert.equal(map.get('5551234567'), bob);
});

test('a photoless duplicate loaded first does not shadow a later card with a photo', () => {
  const map = new Map();
  // First (photoless) card wins the key — the classic first-writer-wins.
  const photoless = makeContact('db#1', 'Jay', false);
  indexContactByKey(map, '5551112222', photoless);
  // A duplicate card sharing the same number DOES have a likeness.
  const photod = makeContact('db#2', 'Jay Holtslander', true);

  const stored = indexContactByKey(map, '5551112222', photod);

  // Identity stays the FIRST card (stable name / contactKey), but its missing photo is filled in.
  assert.equal(stored, photoless);
  assert.equal(stored.contactKey, 'db#1');
  assert.equal(stored.displayName, 'Jay');
  assert.ok(Buffer.isBuffer(stored.photoBlob), 'photoless card adopted the duplicate photo');
});

test('never downgrades: a photoless duplicate loaded second keeps the first photo', () => {
  const map = new Map();
  const original = makeContact('db#1', 'Dario Meli', true);
  const originalBlob = original.photoBlob;
  indexContactByKey(map, 'dario@example.com', original);
  const photoless = makeContact('db#2', 'Dario Meli', false);

  const stored = indexContactByKey(map, 'dario@example.com', photoless);

  assert.equal(stored, original);
  assert.equal(stored.photoBlob, originalBlob, 'kept the original likeness, not the empty one');
});

test('ignores an empty key without mutating the map', () => {
  const map = new Map();

  const stored = indexContactByKey(map, '', makeContact('db#1', 'No Name', true));

  assert.equal(stored, null);
  assert.equal(map.size, 0);
});

test('a recovered (upgraded) contact produces a real photo data URI', () => {
  const map = new Map();
  indexContactByKey(map, '5559990000', makeContact('db#1', 'Chris Gora', false));
  indexContactByKey(map, '5559990000', makeContact('db#2', 'Chris Gora', true));

  const dataUri = contactPhotoDataUri(map.get('5559990000'));

  assert.match(dataUri, /^data:image\/jpeg;base64,/);
});

// --- 0x02 external-reference likeness (Daniel Silverstein case) --------------------------------
// AddressBook stores some likenesses (iCloud/CardDAV, full-res) NOT inline but as a `0x02` blob that
// references a file under the Source's .AddressBook-v22_SUPPORT/_EXTERNAL_DATA dir. The helper used
// to drop these (only 0x01 inline was read), so the photo showed in Messages but not on desktop.

// Real AddressBook UUID shape; the blob is 0x02 + ASCII UUID + NUL terminator (matches on-disk).
const EXT_UUID = 'B1636650-CB59-4E19-B04F-AF279CA8AEF6';
const externalBlob = (uuid) =>
  Buffer.concat([Buffer.from([0x02]), Buffer.from(uuid, 'ascii'), Buffer.from([0x00])]);

test('externalImageUuid parses the NUL-terminated UUID from a 0x02 blob', () => {
  const uuid = externalImageUuid(externalBlob(EXT_UUID));

  assert.equal(uuid, EXT_UUID);
});

test('externalImageUuid returns null for inline (0x01), empty, or non-external blobs', () => {
  assert.equal(externalImageUuid(Buffer.from([0x01, 0xff, 0xd8, 0xff])), null);
  assert.equal(externalImageUuid(Buffer.from([0x02])), null); // tag only, no uuid
  assert.equal(externalImageUuid(null), null);
});

test('externalImageUuid rejects a malformed ref that could inject path traversal', () => {
  const evil = Buffer.concat([Buffer.from([0x02]), Buffer.from('../../etc/passwd', 'ascii')]);

  assert.equal(externalImageUuid(evil), null);
});

test('externalImagePath resolves a 0x02 blob to the on-disk _EXTERNAL_DATA file, else null', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-ab-ext-'));
  try {
    const dbPath = path.join(root, 'AddressBook-v22.abcddb'); // need not exist; only its dir is used
    const extDir = path.join(root, '.AddressBook-v22_SUPPORT', '_EXTERNAL_DATA');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, EXT_UUID), Buffer.from(TINY_JPEG_BASE64, 'base64'));

    const resolved = externalImagePath(externalBlob(EXT_UUID), dbPath);
    const missing = externalImagePath(externalBlob('00000000-0000-0000-0000-000000000000'), dbPath);

    assert.equal(resolved, path.join(extDir, EXT_UUID));
    assert.equal(missing, null); // referenced file absent → null (loader falls through)
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readPhotoBytes returns inline Buffers as-is and reads external file paths', () => {
  const inline = Buffer.from(TINY_JPEG_BASE64, 'base64');
  assert.equal(readPhotoBytes(inline), inline);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-ab-read-'));
  try {
    const file = path.join(root, crypto.randomBytes(6).toString('hex') + '.img');
    fs.writeFileSync(file, inline);

    const fromPath = readPhotoBytes(file);

    assert.ok(Buffer.isBuffer(fromPath) && fromPath.equals(inline));
    assert.equal(readPhotoBytes(path.join(root, 'does-not-exist')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- stable source identity (ZUNIQUEID → contactId) -------------------------------------------
// The Contacts-framework stable record id (ZABCDRECORD.ZUNIQUEID) is what makes a re-import
// idempotent after the user edits a phone/email inside Dunbar. `normalizeSourceId` guards the
// value the resolver emits as each record's `sourceId` (surfaced downstream as `contactId`): a
// present, trimmed id passes through; anything empty/absent collapses to null so a card WITHOUT a
// stable id (older AddressBook schema / fixture) cleanly falls back to phone/email matching.

test('normalizeSourceId keeps a real trimmed identifier', () => {
  assert.equal(normalizeSourceId('ABC-123:ABPerson'), 'ABC-123:ABPerson');
  assert.equal(normalizeSourceId('  ABC-123  '), 'ABC-123');
  assert.equal(normalizeSourceId(42), '42');
});

test('normalizeSourceId collapses empty / whitespace / null to null (→ phone/email fallback)', () => {
  assert.equal(normalizeSourceId(''), null);
  assert.equal(normalizeSourceId('   '), null);
  assert.equal(normalizeSourceId(null), null);
  assert.equal(normalizeSourceId(undefined), null);
});

test('a contact with a 0x02 external-reference likeness produces a real photo data URI end-to-end', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-ab-e2e-'));
  try {
    const dbPath = path.join(root, 'AddressBook-v22.abcddb');
    const extDir = path.join(root, '.AddressBook-v22_SUPPORT', '_EXTERNAL_DATA');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, EXT_UUID), Buffer.from(TINY_JPEG_BASE64, 'base64'));

    // Mirrors the loader: inline absent → external path becomes the contact's photoBlob.
    const photoBlob = externalImagePath(externalBlob(EXT_UUID), dbPath);
    const dataUri = contactPhotoDataUri({ contactKey: 'db#7134', displayName: 'Daniel Silverstein', photoBlob });

    assert.match(dataUri, /^data:image\/jpeg;base64,/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
