'use strict';

// Decode the message body text out of a Messages `chat.db` `attributedBody` BLOB.
//
// On modern macOS the human-readable text of an iMessage/SMS row usually lives in
// `message.attributedBody` (a serialized `NSAttributedString`) rather than the legacy
// `message.text` column, which is frequently NULL. `attributedBody` is a classic `NSArchiver`
// "typedstream" blob: it begins with the `streamtyped` magic, then a chain of length-prefixed class
// names (`NSMutableAttributedString` → `NSAttributedString` → `NSObject`, then the backing
// `NSString`), and the actual text is the FIRST serialized string value.
//
// That string value is introduced by the typedstream type marker `+` (0x2B), immediately followed by
// a length and the UTF-8 bytes. The length uses NXWriteType's variable encoding:
//   * a single byte for 0..127,
//   * `0x81` + a little-endian uint16 for 128..65535,
//   * `0x82` + a little-endian uint32 for larger (rare, but handled).
// The backing string is the FIRST ivar of the attributed string, so the FIRST `+` in the blob is the
// message text — class names are length-prefixed and contain no `+`, and the header/version bytes
// contain none either, which makes the first-`+` anchor reliable across macOS versions.
//
// This is a PURE function (no DB, no I/O) so it is unit-testable in isolation with real-shaped
// fixtures, exactly like the other pure helpers in this package. It NEVER throws: an undecodable or
// truncated blob returns the caller's `fallbackText` (typically `message.text`) when present, else
// null, so a search scan can simply skip a row it can't read.

const STRING_VALUE_MARKER = 0x2b; // '+' — typedstream marker introducing an NSString value
const LEN16_MARKER = 0x81; // next 2 bytes are a little-endian uint16 length
const LEN32_MARKER = 0x82; // next 4 bytes are a little-endian uint32 length

/** Coerce a Buffer / Uint8Array / array-like of bytes into a Buffer, or null when not byte-like. */
function toBuffer(blob) {
  if (blob == null) return null;
  if (Buffer.isBuffer(blob)) return blob;
  if (blob instanceof Uint8Array) return Buffer.from(blob);
  if (Array.isArray(blob)) return Buffer.from(blob);
  return null;
}

/**
 * Read a typedstream variable-length integer at offset `p`.
 * @returns {{ len: number, next: number } | null} the value + the offset just past it, or null when
 *   the marker's trailing bytes run past the end of the buffer.
 */
function readVarLength(buf, p) {
  if (p >= buf.length) return null;
  const b = buf[p];
  if (b === LEN16_MARKER) {
    if (p + 3 > buf.length) return null;
    return { len: buf.readUInt16LE(p + 1), next: p + 3 };
  }
  if (b === LEN32_MARKER) {
    if (p + 5 > buf.length) return null;
    return { len: buf.readUInt32LE(p + 1), next: p + 5 };
  }
  // 0x80 is not a valid single-byte length (it collides with the marker space); treat as undecodable.
  if (b === 0x80) return null;
  return { len: b, next: p + 1 };
}

/**
 * Extract the first NSString value's UTF-8 text from a typedstream `attributedBody` blob.
 * Returns the decoded string (may be empty) or null when the blob has no decodable string value.
 */
function decodeStreamtypedText(buf) {
  if (!buf || buf.length === 0) return null;
  // Anchor scanning after the `NSString` / `NSMutableString` class name when present, so a stray `+`
  // in earlier bytes can't be mistaken for the value; otherwise scan from the start.
  let anchor = buf.indexOf('NSString', 0, 'latin1');
  if (anchor === -1) anchor = buf.indexOf('NSMutableString', 0, 'latin1');
  const from = anchor === -1 ? 0 : anchor;

  const marker = buf.indexOf(STRING_VALUE_MARKER, from);
  if (marker === -1) return null;

  const lenAt = readVarLength(buf, marker + 1);
  if (!lenAt) return null;
  const { len, next } = lenAt;
  if (len <= 0 || next + len > buf.length) return null;

  const text = buf.toString('utf8', next, next + len);
  // Strip a trailing NUL some encoders append; keep interior content intact.
  return text.replace(/\u0000+$/, '');
}

/**
 * Decode the readable text for a message from its `attributedBody` blob, falling back to the legacy
 * `message.text` when the blob is absent/undecodable. Returns null when neither yields text.
 *
 * @param {Buffer|Uint8Array|number[]|null|undefined} blob  raw `message.attributedBody`
 * @param {string|null|undefined} [fallbackText]            raw `message.text`
 * @returns {string|null}
 */
function decodeAttributedBody(blob, fallbackText) {
  const buf = toBuffer(blob);
  const decoded = buf ? decodeStreamtypedText(buf) : null;
  if (decoded != null && decoded.length > 0) return decoded;
  if (typeof fallbackText === 'string' && fallbackText.length > 0) return fallbackText;
  // An empty-but-present decode (e.g. a genuinely empty string) still beats null.
  if (decoded != null) return decoded;
  return null;
}

module.exports = { decodeAttributedBody, decodeStreamtypedText };
