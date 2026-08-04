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
  contactPhotoContentKey,
  externalImageUuid,
  externalImagePath,
  readPhotoBytes,
  normalizeSourceId,
  formatPostalAddress,
  listAddressBookPeople,
  readAddressBookCardById,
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

test('contactPhotoContentKey detects photo changes cheaply (inline bytes, external file, none)', () => {
  // No likeness → empty key.
  assert.equal(contactPhotoContentKey(null), '');
  assert.equal(contactPhotoContentKey(Buffer.alloc(0)), '');

  // Inline bytes → a stable `b:` key; a DIFFERENT image → a different key; the SAME bytes → the same.
  const a = contactPhotoContentKey(Buffer.from('IMAGE-A'));
  const aAgain = contactPhotoContentKey(Buffer.from('IMAGE-A'));
  const b = contactPhotoContentKey(Buffer.from('IMAGE-B'));
  assert.match(a, /^b:[0-9a-f]{40}$/);
  assert.equal(a, aAgain, 'unchanged inline bytes yield the same key (no spurious change)');
  assert.notEqual(a, b, 'different inline bytes yield a different key (change detected)');

  // External file reference → keyed off path:size:mtime via a single stat (no full read). A replaced
  // file (same path, new size/mtime) yields a different key → a poster swap is detected.
  const statV1 = () => ({ size: 1000, mtimeMs: 111 });
  const statV2 = () => ({ size: 2048, mtimeMs: 222 });
  const f1 = contactPhotoContentKey('/ext/AB.jpg', { statSync: statV1 });
  const f1Again = contactPhotoContentKey('/ext/AB.jpg', { statSync: statV1 });
  const f2 = contactPhotoContentKey('/ext/AB.jpg', { statSync: statV2 });
  assert.match(f1, /^f:[0-9a-f]{40}$/);
  assert.equal(f1, f1Again);
  assert.notEqual(f1, f2, 'a replaced external poster (new size/mtime) is detected as a change');

  // An unreadable external file falls back to a path-only key (still stable, never throws).
  const missing = contactPhotoContentKey('/ext/gone.jpg', {
    statSync: () => {
      throw new Error('ENOENT');
    },
  });
  assert.match(missing, /^f:[0-9a-f]{40}$/);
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

// --- postal-address compose (ZABCDPOSTALADDRESS → mailingAddress) ------------------------------
// Desktop used to import NO postal address, so desktop-imported friends had no geocodable home. The
// helper now composes each card's structured street/city/state/zip/country into one mailingAddress
// line, byte-identical to the phone importer's `formatDeviceAddress`, so a desktop-imported friend
// can appear in the Where "Friends here" roster. `formatPostalAddress` is the small pure formatter.

test('formatPostalAddress composes a full address (street, city, region+postal, country)', () => {
  const line = formatPostalAddress({
    street: '100 Main St',
    city: 'Vancouver',
    region: 'BC',
    postalCode: 'V6B 1A1',
    country: 'Canada',
  });

  assert.equal(line, '100 Main St, Vancouver, BC V6B 1A1, Canada');
});

test('formatPostalAddress joins region and postal code with a single space', () => {
  const line = formatPostalAddress({ region: 'BC', postalCode: 'V6B 1A1' });

  assert.equal(line, 'BC V6B 1A1');
});

test('formatPostalAddress skips empty parts — city-only yields just the city', () => {
  const cityOnly = formatPostalAddress({ city: 'Whistler' });
  const streetOnly = formatPostalAddress({ street: '8999B Trudys Landing' });

  assert.equal(cityOnly, 'Whistler');
  assert.equal(streetOnly, '8999B Trudys Landing');
});

test('formatPostalAddress collapses internal whitespace/newlines and trims', () => {
  const line = formatPostalAddress({ street: '  100   Main\nSt ', city: ' Vancouver ' });

  assert.equal(line, '100 Main St, Vancouver');
});

test('formatPostalAddress returns "" for null / all-empty / non-string components', () => {
  assert.equal(formatPostalAddress(null), '');
  assert.equal(formatPostalAddress(undefined), '');
  assert.equal(formatPostalAddress({}), '');
  assert.equal(formatPostalAddress({ street: '   ', city: '' }), '');
  assert.equal(formatPostalAddress({ street: 42, city: null }), '');
});

// --- DB-backed end-to-end: listAddressBookPeople surfaces mailingAddress -----------------------
// These build a tiny REAL AddressBook DB and drive it through listAddressBookPeople. They need the
// native better-sqlite3 driver; in an environment whose prebuilt binary doesn't match the running
// Node ABI they fail with ERR_DLOPEN_FAILED — the SAME pre-existing failure the fixture-backed
// pipeline/desktop suites hit, expected and not a regression from this change. better-sqlite3 is
// required LAZILY inside the builder so every pure test above always runs regardless.

/**
 * Build a throwaway AddressBook DB. `records` is a list of
 * { pk, first, last, postal? } and `postalTable` controls whether ZABCDPOSTALADDRESS exists at all
 * (false exercises the missing-table graceful degradation). Returns the db path (in a temp dir the
 * caller removes).
 */
function buildAddressDb({ postalTable = true, records = [] } = {}) {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-ab-postal-'));
  const dbPath = path.join(dir, 'AddressBook-v22.abcddb');
  const db = new Database(dbPath);
  try {
    db.exec(
      'CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZUNIQUEID TEXT, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT, ZNICKNAME TEXT, ZTHUMBNAILIMAGEDATA BLOB, ZIMAGEDATA BLOB);' +
        'CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);' +
        'CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT);' +
        (postalTable
          ? 'CREATE TABLE ZABCDPOSTALADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZSTREET TEXT, ZCITY TEXT, ZSTATE TEXT, ZZIPCODE TEXT, ZCOUNTRYNAME TEXT);'
          : ''),
    );
    const insRec = db.prepare(
      'INSERT INTO ZABCDRECORD (Z_PK, ZUNIQUEID, ZFIRSTNAME, ZLASTNAME) VALUES (?, ?, ?, ?)',
    );
    const insAddr = postalTable
      ? db.prepare(
          'INSERT INTO ZABCDPOSTALADDRESS (ZOWNER, ZSTREET, ZCITY, ZSTATE, ZZIPCODE, ZCOUNTRYNAME) VALUES (?, ?, ?, ?, ?, ?)',
        )
      : null;
    for (const r of records) {
      insRec.run(r.pk, r.uniqueId ?? null, r.first ?? null, r.last ?? null);
      if (insAddr && r.postal) {
        const a = r.postal;
        insAddr.run(r.pk, a.street ?? null, a.city ?? null, a.state ?? null, a.zip ?? null, a.country ?? null);
      }
    }
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

test('listAddressBookPeople composes a card FULL postal address into mailingAddress', () => {
  const { dir, dbPath } = buildAddressDb({
    records: [
      {
        pk: 1,
        first: 'Alice',
        last: 'Anderson',
        postal: { street: '100 Main St', city: 'Vancouver', state: 'BC', zip: 'V6B 1A1', country: 'Canada' },
      },
    ],
  });
  try {
    const people = listAddressBookPeople([dbPath]);

    assert.equal(people.length, 1);
    assert.equal(people[0].name, 'Alice Anderson');
    assert.equal(people[0].mailingAddress, '100 Main St, Vancouver, BC V6B 1A1, Canada');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listAddressBookPeople composes a PARTIAL (city-only) postal address', () => {
  const { dir, dbPath } = buildAddressDb({
    records: [{ pk: 1, first: 'Cara', last: 'City', postal: { city: 'Whistler' } }],
  });
  try {
    const people = listAddressBookPeople([dbPath]);

    assert.equal(people[0].mailingAddress, 'Whistler');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listAddressBookPeople emits an empty mailingAddress for a card with no postal row', () => {
  const { dir, dbPath } = buildAddressDb({
    records: [{ pk: 1, first: 'Bob', last: 'Brown' }],
  });
  try {
    const people = listAddressBookPeople([dbPath]);

    assert.equal(people.length, 1);
    assert.equal(people[0].mailingAddress, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listAddressBookPeople degrades gracefully (empty mailingAddress, person still emitted) when ZABCDPOSTALADDRESS is ABSENT', () => {
  const { dir, dbPath } = buildAddressDb({
    postalTable: false,
    records: [{ pk: 1, first: 'Dana', last: 'Doe' }],
  });
  try {
    const people = listAddressBookPeople([dbPath]);

    // The missing table must NOT drop the whole address book: Dana is still emitted, just addressless.
    assert.equal(people.length, 1);
    assert.equal(people[0].name, 'Dana Doe');
    assert.equal(people[0].mailingAddress, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Photo-free / single-card fast reader (Contacts write-back hot path) ------------------------
// These prove the two changes that keep write-back OFF the main event loop: `withPhotos:false`
// suppresses the per-card `sips` thumbnail spawn, and readAddressBookCardById does a scoped,
// photo-free point lookup by ZUNIQUEID. Same better-sqlite3 ABI caveat as the postal tests above.

/**
 * Build a throwaway AddressBook DB with full contact detail (phone/email/postal + an embedded
 * likeness) for a single card so the fast reader and the photo-skip option can be exercised.
 */
function buildRichAddressDb({ uniqueId = 'CARD-UUID-1:ABPerson', withPhoto = true } = {}) {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-ab-rich-'));
  const dbPath = path.join(dir, 'AddressBook-v22.abcddb');
  const db = new Database(dbPath);
  try {
    db.exec(
      'CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZUNIQUEID TEXT, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT, ZNICKNAME TEXT, ZTHUMBNAILIMAGEDATA BLOB, ZIMAGEDATA BLOB);' +
        'CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);' +
        'CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT);' +
        'CREATE TABLE ZABCDPOSTALADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZSTREET TEXT, ZCITY TEXT, ZSTATE TEXT, ZZIPCODE TEXT, ZCOUNTRYNAME TEXT);',
    );
    db.prepare(
      'INSERT INTO ZABCDRECORD (Z_PK, ZUNIQUEID, ZFIRSTNAME, ZLASTNAME) VALUES (1, ?, ?, ?)',
    ).run(uniqueId, 'Fiona', 'Fast');
    db.prepare('INSERT INTO ZABCDPHONENUMBER (Z_PK, ZOWNER, ZFULLNUMBER) VALUES (1, 1, ?)').run(
      '(555) 777-8888',
    );
    db.prepare('INSERT INTO ZABCDEMAILADDRESS (Z_PK, ZOWNER, ZADDRESS) VALUES (1, 1, ?)').run(
      'Fiona@Example.com',
    );
    db.prepare(
      'INSERT INTO ZABCDPOSTALADDRESS (Z_PK, ZOWNER, ZSTREET, ZCITY, ZSTATE, ZZIPCODE, ZCOUNTRYNAME) VALUES (1, 1, ?, ?, ?, ?, ?)',
    ).run('200 Oak Ave', 'Victoria', 'BC', 'V8W 1A1', 'Canada');
    if (withPhoto) {
      const jpeg = Buffer.from(TINY_JPEG_BASE64, 'base64');
      const blob = Buffer.concat([Buffer.from([0x01]), jpeg]); // 0x01 = embedded-inline tag
      db.prepare('UPDATE ZABCDRECORD SET ZTHUMBNAILIMAGEDATA = ? WHERE Z_PK = 1').run(blob);
    }
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

test('listAddressBookPeople({ withPhotos:false }) suppresses the sips photo (no thumbnail spawn)', () => {
  const { dir, dbPath } = buildRichAddressDb({ withPhoto: true });
  try {
    const people = listAddressBookPeople([dbPath], { withPhotos: false });

    assert.equal(people.length, 1);
    assert.equal(people[0].name, 'Fiona Fast');
    assert.equal(people[0].photo, '', 'withPhotos:false must skip the sips downscale entirely');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readAddressBookCardById returns the scoped card by ZUNIQUEID (photo-free)', () => {
  const { dir, dbPath } = buildRichAddressDb({ uniqueId: 'CARD-UUID-1:ABPerson', withPhoto: true });
  try {
    const card = readAddressBookCardById('CARD-UUID-1:ABPerson', [dbPath]);

    assert.ok(card, 'the card should be found by its stable id');
    assert.equal(card.name, 'Fiona Fast');
    assert.equal(card.email, 'fiona@example.com'); // normalized (lowercased)
    assert.equal(card.mailingAddress, '200 Oak Ave, Victoria, BC V8W 1A1, Canada');
    assert.equal(card.contactId, 'CARD-UUID-1:ABPerson');
    assert.ok(card.phone.includes('5557778888') || card.phone.includes('555'), 'phone surfaced');
    assert.strictEqual('photo' in card, false, 'the fast reader never carries a photo field');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readAddressBookCardById returns null for an unknown id', () => {
  const { dir, dbPath } = buildRichAddressDb({ uniqueId: 'CARD-UUID-1:ABPerson' });
  try {
    const card = readAddressBookCardById('NOPE-UUID:ABPerson', [dbPath]);

    assert.strictEqual(card, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readAddressBookCardById returns null for an empty/missing id (no scan)', () => {
  const cardEmpty = readAddressBookCardById('', ['/nonexistent/AddressBook-v22.abcddb']);
  const cardNull = readAddressBookCardById(null, ['/nonexistent/AddressBook-v22.abcddb']);

  assert.strictEqual(cardEmpty, null);
  assert.strictEqual(cardNull, null);
});
