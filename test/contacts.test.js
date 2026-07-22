'use strict';

// Unit tests for the duplicate-card photo-preference fix in the Contacts resolver.
// These are DB-free (they exercise the pure `indexContactByKey` helper plus the real
// `contactPhotoDataUri` sips path), so they run under plain `node --test` without the
// native better-sqlite3 driver the DB-backed pipeline tests need.
//
// Run:  node --test test/contacts.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { indexContactByKey, contactPhotoDataUri } = require('../src/contacts');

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
