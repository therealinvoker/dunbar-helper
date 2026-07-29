'use strict';

// Unit tests for the `attributedBody` typedstream decoder. Pure — no DB, no I/O.
// Fixtures are built to mirror the real macOS `chat.db` `attributedBody` byte layout: the
// `streamtyped` magic, length-prefixed class names (NSAttributedString → NSObject), then the
// backing NSString value introduced by the `+` (0x2B) marker and a variable-length prefix.
//
// Run:  node --test test/

const test = require('node:test');
const assert = require('node:assert/strict');

const { decodeAttributedBody, decodeStreamtypedText } = require('../src/attributedBody');

/** Length-prefix a class name the way typedstream does: <len byte><ascii name>. */
function className(name) {
  const b = Buffer.from(name, 'latin1');
  return Buffer.concat([Buffer.from([b.length]), b]);
}

/** Encode a typedstream variable length: 1 byte for <128, else 0x81 + uint16 LE. */
function lengthPrefix(n) {
  if (n < 128) return Buffer.from([n]);
  const buf = Buffer.alloc(3);
  buf[0] = 0x81;
  buf.writeUInt16LE(n, 1);
  return buf;
}

/**
 * Build a real-shaped `attributedBody` blob whose backing NSString is `text`. Mirrors the byte
 * sequence macOS emits for a plain (attribute-free) message body.
 */
function buildBlob(text) {
  const body = Buffer.from(text, 'utf8');
  const header = Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from('streamtyped', 'latin1'),
    Buffer.from([0x81, 0xe8, 0x03]), // typedstream version
    Buffer.from([0x84, 0x01, 0x40, 0x84, 0x84, 0x84]),
  ]);
  const classChain = Buffer.concat([
    className('NSAttributedString'),
    Buffer.from([0x00, 0x84, 0x84]),
    className('NSObject'),
    Buffer.from([0x00, 0x85, 0x84, 0x01]),
  ]);
  const value = Buffer.concat([Buffer.from([0x2b]), lengthPrefix(body.length), body]);
  const trailer = Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01]); // attribute-run bytes
  return Buffer.concat([header, classChain, value, trailer]);
}

test('decodes a short (1-byte length) message body', () => {
  const blob = buildBlob('Hello, world!');

  const text = decodeStreamtypedText(blob);

  assert.equal(text, 'Hello, world!');
});

test('decodes a long (0x81 2-byte length) message body', () => {
  const long = 'x'.repeat(300);
  const blob = buildBlob(long);

  const text = decodeStreamtypedText(blob);

  assert.equal(text, long);
});

test('decodes multi-byte UTF-8 (emoji + accents) using byte length', () => {
  const msg = 'Café ☕️ déjà vu 🎉';
  const blob = buildBlob(msg);

  const text = decodeStreamtypedText(blob);

  assert.equal(text, msg);
});

test('strips a trailing NUL some encoders append', () => {
  const blob = buildBlob('Hi\u0000');

  const text = decodeStreamtypedText(blob);

  assert.equal(text, 'Hi');
});

test('accepts a Uint8Array as well as a Buffer', () => {
  const blob = new Uint8Array(buildBlob('from a typed array'));

  const text = decodeAttributedBody(blob);

  assert.equal(text, 'from a typed array');
});

test('returns null for a blob with no string-value marker', () => {
  const noMarker = Buffer.from('04 0b streamtyped no plus here'.replace(/ /g, ''), 'latin1');

  const text = decodeStreamtypedText(noMarker);

  assert.equal(text, null);
});

test('returns null for a truncated value (length runs past the buffer)', () => {
  const truncated = Buffer.concat([
    Buffer.from('streamtyped', 'latin1'),
    Buffer.from([0x2b, 0x40]), // marker + claims 64 bytes, but none follow
  ]);

  const text = decodeStreamtypedText(truncated);

  assert.equal(text, null);
});

test('returns null on empty / nullish input', () => {
  assert.equal(decodeStreamtypedText(Buffer.alloc(0)), null);
  assert.equal(decodeAttributedBody(null), null);
  assert.equal(decodeAttributedBody(undefined), null);
});

test('falls back to message.text when the blob is undecodable', () => {
  const undecodable = Buffer.from('no marker at all', 'latin1');

  const text = decodeAttributedBody(undecodable, 'legacy text column');

  assert.equal(text, 'legacy text column');
});

test('prefers the decoded body over the fallback when both exist', () => {
  const blob = buildBlob('rich body wins');

  const text = decodeAttributedBody(blob, 'stale legacy text');

  assert.equal(text, 'rich body wins');
});

test('falls back when the blob decodes to an empty string', () => {
  const blob = buildBlob('');

  const text = decodeAttributedBody(blob, 'fallback for empty');

  assert.equal(text, 'fallback for empty');
});
