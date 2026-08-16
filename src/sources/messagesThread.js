'use strict';

// Combined per-person CONVERSATION reader: merges a friend's 1:1 macOS Messages (chat.db) thread and
// their 1:1 WhatsApp thread into ONE chronological (ascending) timeline for the desktop friend card's
// "Conversation" section. Companion to messagesSearch.js (which finds hits); this fetches the actual
// thread around a person / a clicked message.
//
// Design mirrors messagesSearch.js:
//   * Reads go through the shared read-only path and are BOUNDED (lookback floor + per-page scan
//     LIMIT + a recency cursor for older-page paging). Never loads unbounded history.
//   * The DB-touching orchestrator accepts injectable read handles (`db` for chat.db, `waDb` for the
//     WhatsApp store) so it is unit-testable without the Electron-ABI better-sqlite3 binary.
//   * All merge / sort / window logic is factored into PURE exported helpers.
//
// WhatsApp is best-effort: if its store is unavailable (no handle / a read throws) the section
// gracefully degrades to Messages-only and never errors.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { openReadonly } = require('../sqlite');
const {
  macAbsoluteToDate,
  dateToMacSeconds,
  isEmail,
  normalizeEmail,
  phoneMatchKey,
} = require('../utils');
const { decodeAttributedBody } = require('../attributedBody');
const { buildContactIndex, resolveHandles, buildScanQuery } = require('./messagesSearch');
const { readWhatsAppThread } = require('./whatsapp');

const DEFAULT_THREAD_LOOKBACK_DAYS = 1825; // ~5 years, matching the search reader
const DEFAULT_THREAD_SCAN_LIMIT = 4000; // max rows examined PER SOURCE per page
const DEFAULT_THREAD_LIMIT = 80; // timeline items returned per page (window size)
// Per-image byte ceiling for the inline attachment thumbnails. Each image is read off disk and
// base64-encoded into a CSP-safe `data:` URI (the same transport the desktop uses for contact-photo
// avatars, since the renderer's `img-src 'self' data:` blocks `file://`). A ceiling keeps a single
// large photo from bloating the IPC payload / renderer memory; oversized files are skipped (the row
// still shows its text). 3 MB comfortably covers a shared JPEG/PNG while bounding the worst case.
const DEFAULT_MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
// Longest edge (px) we downscale a transcoded HEIC/HEIF photo to. iPhone HEIC originals are large
// (12MP+), and a full-res JPEG would blow past DEFAULT_MAX_ATTACHMENT_BYTES and get skipped — so we
// bound the dimensions while re-encoding. 2000px is plenty for a conversation image and keeps the
// resulting JPEG comfortably inside the byte ceiling.
const HEIC_TRANSCODE_MAX_EDGE_PX = 2000;
// The Messages balloon plugin that renders a RICH LINK (URL) preview card. Messages ALREADY caches
// the link's preview image on this Mac (no network needed to show it), but files it as an opaque
// payload: a `*.pluginPayloadAttachment` filename, a NULL `mime_type` and a per-machine dynamic UTI
// (`dyn.a…`). No metadata branch can identify it, so such rows are marked "sniff" and classified from
// their MAGIC BYTES when the paged window is read — see {@link sniffImageMime}.
const URL_BALLOON_BUNDLE_ID = 'com.apple.messages.URLBalloonProvider';
// A rich-link payload smaller than this is never the hero preview image (it's a favicon or a 1x1
// tracking pixel). Applied to the CHEAP `attachment.total_bytes` metadata so tiny payloads are ranked
// out before any file is opened.
const RICH_LINK_MIN_BYTES = 1024;
// ...and a hero image is never this small on its longest edge: a 16/32/48px square is the site's
// favicon, not its article image. Checked against the DECODED intrinsic size (see
// {@link decodeImageSize}), which catches an icon whose file is too big for the byte floor to reject.
const RICH_LINK_MIN_HERO_EDGE_PX = 64;

/**
 * PURE: merge any number of per-source item lists into ONE list sorted ASCENDING by time (oldest
 * first, so the newest sits at the bottom like a chat). Deterministic tie-break for items sharing the
 * exact same mac-second: by `source` name, then numeric `messageRowId`. De-dupes on the stable `id`
 * (`"<source>:<rowid>"`), so a re-fetch overlap can never double-list a message. Does not mutate
 * inputs.
 *
 * @param {...object[]} lists  each `{ id, source, messageRowId, macSeconds, ... }[]`
 * @returns {object[]}
 */
function mergeThreadItems(...lists) {
  const seen = new Set();
  const merged = [];
  for (const list of lists) {
    for (const it of list || []) {
      if (!it || seen.has(it.id)) continue;
      seen.add(it.id);
      merged.push(it);
    }
  }
  merged.sort((a, b) => {
    if (a.macSeconds !== b.macSeconds) return a.macSeconds - b.macSeconds;
    if (a.source !== b.source) return a.source < b.source ? -1 : 1;
    return (a.messageRowId || 0) - (b.messageRowId || 0);
  });
  return merged;
}

/**
 * PURE: pick the page WINDOW out of an ascending, merged timeline.
 *
 * Two modes:
 *   1. "Zero in" (deep-link): when `aroundMessageRowId` (+ optional `aroundSource`, default
 *      'messages') matches an item, return a window of up to `limit` items that INCLUDES the focus,
 *      with a little context BELOW it and the remainder ABOVE (older). The focus's `id` is returned
 *      as `focusId` so the UI can highlight + scroll to it. If the focus isn't present, falls back to
 *      the tail window.
 *   2. Default: the most-recent `limit` items (the tail), so a normally-opened card shows recent
 *      conversation with the newest at the bottom.
 *
 * `hasOlder` is true when the window's first item is not the list's first item (older items exist
 * before the window and can be paged in on scroll-up).
 *
 * @param {object[]} items  ascending merged timeline
 * @param {object}   [opts]
 * @param {number}   [opts.limit]
 * @param {number}   [opts.aroundMessageRowId]
 * @param {string}   [opts.aroundSource]
 * @returns {{ page: object[], focusId: string|null, hasOlder: boolean }}
 */
function windowThreadItems(items, { limit = DEFAULT_THREAD_LIMIT, aroundMessageRowId, aroundSource = 'messages' } = {}) {
  const list = Array.isArray(items) ? items : [];
  const n = list.length;
  if (n === 0) return { page: [], focusId: null, hasOlder: false };

  let focusIdx = -1;
  if (Number.isFinite(aroundMessageRowId)) {
    focusIdx = list.findIndex(
      (it) => it.source === aroundSource && Number(it.messageRowId) === Number(aroundMessageRowId),
    );
  }

  let start;
  let focusId = null;
  if (focusIdx !== -1) {
    focusId = list[focusIdx].id;
    // Keep a quarter of the window BELOW the focus (newer context), the rest ABOVE (older history).
    const below = Math.floor(limit / 4);
    const end = Math.min(n, focusIdx + below + 1);
    start = Math.max(0, end - limit);
    return { page: list.slice(start, end), focusId, hasOlder: start > 0 };
  }

  start = Math.max(0, n - limit);
  return { page: list.slice(start), focusId, hasOlder: start > 0 };
}

/**
 * Resolve the chat.db chat ROWID(s) for a person's Messages thread. When a `chatId` is supplied (the
 * exact chat the user clicked in search), it wins verbatim — that IS the thread to zero in on. Else
 * resolve the person's handles → EVERY chat they participate in, BOTH their 1:1 thread AND the group
 * chats they're a member of, so the conversation section shows all of it merged. Never scans chats
 * the person isn't in.
 *
 * @param {object} db        injected read handle (`prepare(sql).all()`)
 * @param {object|null} contact  `{ personId, name, values: string[] }`
 * @param {number} [chatId]
 * @returns {number[]}
 */
function resolveMessagesChatIds(db, contact, chatId) {
  if (Number.isFinite(chatId)) return [Number(chatId)];
  if (!contact) return [];
  const index = buildContactIndex([contact]);
  if (index.phone.size === 0 && index.email.size === 0) return [];
  const rows = (sql) => db.prepare(sql).all();
  const handleToPerson = resolveHandles(rows('SELECT ROWID AS rowid, id AS handle FROM handle'), index);
  if (handleToPerson.size === 0) return [];

  const memberships = rows('SELECT chat_id AS chat_id, handle_id AS handle_id FROM chat_handle_join');
  const matched = new Set();
  for (const m of memberships) {
    if (handleToPerson.has(Number(m.handle_id))) matched.add(Number(m.chat_id));
  }
  return [...matched];
}

/**
 * PURE: build per-chat metadata for the scanned chats. A chat with more than one participant is a
 * GROUP; groups carry their `chat.display_name` (may be null for an unnamed group). 1:1 chats are not
 * groups and carry no name. `membershipRows` is `chat_handle_join` (participant rows); `chatRows` is
 * `[{ rowid, display_name }]` from `chat`.
 *
 * @returns {Map<number, { isGroup: boolean, chatName: string|null }>}
 */
function buildChatMeta(membershipRows, chatRows) {
  const participantCount = new Map();
  for (const m of membershipRows || []) {
    const cid = Number(m.chat_id);
    participantCount.set(cid, (participantCount.get(cid) || 0) + 1);
  }
  const nameByChat = new Map();
  for (const c of chatRows || []) nameByChat.set(Number(c.rowid), c.display_name || null);
  const meta = new Map();
  for (const [cid, count] of participantCount) {
    const isGroup = count > 1;
    meta.set(cid, { isGroup, chatName: isGroup ? nameByChat.get(cid) || null : null });
  }
  return meta;
}

/**
 * PURE: map each `handle` ROWID to a human sender NAME for group attribution: the owning contact's
 * name when the handle belongs to a known contact, else the raw handle (phone/email) as a fallback.
 * `handleRows` is `[{ rowid, handle }]`; `contacts` is the full app contact list (for name lookup).
 *
 * @returns {Map<number, string>}
 */
function buildMessagesSenderIndex(handleRows, contacts) {
  const index = buildContactIndex(Array.isArray(contacts) ? contacts : []);
  const byHandleId = new Map();
  for (const row of handleRows || []) {
    const handle = row.handle;
    if (!handle) continue;
    const owner = isEmail(handle)
      ? index.email.get(normalizeEmail(handle))
      : index.phone.get(phoneMatchKey(handle));
    byHandleId.set(Number(row.rowid), owner && owner.name ? owner.name : handle);
  }
  return byHandleId;
}

/** Apple-attachment path → absolute path, expanding a leading `~` to the home directory. */
function resolveAttachmentPath(filename) {
  const f = String(filename == null ? '' : filename).trim();
  if (!f) return '';
  if (f === '~') return os.homedir();
  if (f.startsWith('~/')) return path.join(os.homedir(), f.slice(2));
  return f;
}

/**
 * PURE: classify a chat.db attachment row as a renderable image, or null when it isn't one.
 *
 * Three kinds of hit:
 *   * a DIRECT web-renderable image (jpeg / png / gif / webp) → `{ mime }` (the Chromium renderer
 *     displays these inline as-is);
 *   * a HEIC/HEIF/HEICS image (the iPhone default) → `{ mime: 'image/jpeg', transcode: true }`. HEIC
 *     does NOT render in Chromium, so the encoder transcodes it to JPEG via `sips` before building
 *     the `data:` URI (see {@link transcodeHeicToJpeg}); the reported mime is the POST-transcode
 *     JPEG so the app renders `data:image/jpeg`.
 *   * a RICH LINK (URL balloon) payload → `{ sniff: true }`: the type is UNKNOWABLE from metadata, so
 *     the decision is deferred to read time, where {@link sniffImageMime} classifies the magic bytes.
 *
 * The type is resolved from `mime_type`, then the Apple `uti`, then the filename extension (first hit
 * wins), and only THEN — for a rich-link row alone — deferred to byte sniffing, so a payload that does
 * declare a usable type keeps the cheap metadata path. Never throws on odd input.
 */
function imageAttachmentMime(row) {
  const mime = String((row && row.mime) || '').toLowerCase().trim();
  const uti = String((row && row.uti) || '').toLowerCase().trim();
  const name = String((row && (row.transfer_name || row.filename)) || '').toLowerCase();

  const normMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
  if (normMime === 'image/jpeg' || normMime === 'image/png' || normMime === 'image/gif' || normMime === 'image/webp') {
    return { mime: normMime };
  }
  const utiMap = {
    'public.jpeg': 'image/jpeg',
    'public.jpg': 'image/jpeg',
    'public.png': 'image/png',
    'com.compuserve.gif': 'image/gif',
    'public.webp': 'image/webp',
    'org.webmproject.webp': 'image/webp',
  };
  if (utiMap[uti]) return { mime: utiMap[uti] };
  if (/\.jpe?g$/.test(name)) return { mime: 'image/jpeg' };
  if (/\.png$/.test(name)) return { mime: 'image/png' };
  if (/\.gif$/.test(name)) return { mime: 'image/gif' };
  if (/\.webp$/.test(name)) return { mime: 'image/webp' };

  // HEIC/HEIF/HEICS (iPhone's default photo format, the bulk of shared photos) can't render in the
  // renderer — flag it for `sips` JPEG transcoding so the bubble shows a picture instead of a blank.
  const heicMime =
    normMime === 'image/heic' ||
    normMime === 'image/heif' ||
    normMime === 'image/heic-sequence' ||
    normMime === 'image/heif-sequence';
  const heicUti =
    uti === 'public.heic' || uti === 'public.heif' || uti === 'public.heics' || uti === 'public.heifs';
  const heicName = /\.hei[cf]s?$/.test(name);
  if (heicMime || heicUti || heicName) return { mime: 'image/jpeg', transcode: true };

  // LAST resort, and ONLY for a rich-link payload: its type genuinely isn't in the metadata, so defer
  // to magic-byte sniffing at read time. Scoped to the URL balloon on purpose — every other balloon
  // plugin (FindMy location snapshots, the Photos/poll extensions, business chat) also writes
  // `.pluginPayloadAttachment` files, and we do NOT want their internals surfacing as chat images.
  if (String((row && row.balloon_bundle_id) || '') === URL_BALLOON_BUNDLE_ID) return { sniff: true };

  return null;
}

/**
 * PURE: identify an image from its MAGIC BYTES, for attachment rows whose metadata can't be trusted
 * (rich-link payloads carry a NULL mime_type and an opaque dynamic UTI — see
 * {@link URL_BALLOON_BUNDLE_ID}). Mirrors {@link imageAttachmentMime}'s return shape so both feed the
 * same encoder: `{ mime }` for a directly-renderable image, `{ mime: 'image/jpeg', transcode: true }`
 * for HEIC/HEIF (handed to the same `sips` path as a HEIC photo).
 *
 * ICO is deliberately REJECTED rather than reported: an `.ico` in a rich-link payload is the site's
 * FAVICON, and blowing a 16px icon up to the bubble's image width looks broken. Anything unrecognized
 * (a `.mov` preview, an HTML scrap, an encrypted/undownloaded stub) also returns null so it's dropped.
 *
 * @param {Buffer|Uint8Array|null|undefined} buf  the file's leading bytes (>= 32 recommended)
 * @returns {{ mime: string, transcode?: boolean }|null}
 */
function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const ascii = (start, end) => b.subarray(start, end).toString('latin1');

  // PNG: 89 'PNG' CR LF 1A LF
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return { mime: 'image/png' };
  }
  // JPEG: SOI (FF D8) followed by any marker segment (FF xx).
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg' };
  // GIF87a / GIF89a
  if (ascii(0, 3) === 'GIF') return { mime: 'image/gif' };
  // WebP: a RIFF container whose form type is 'WEBP'.
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp' };
  // HEIC/HEIF: an ISO-BMFF box whose type is 'ftyp' and whose brand is a HEIF flavour. Chromium can't
  // render these, so route them through the SAME `sips` → JPEG transcode a HEIC photo already uses.
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    const HEIF_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'heif', 'mif1', 'msf1'];
    if (HEIF_BRANDS.includes(brand)) return { mime: 'image/jpeg', transcode: true };
    return null; // some other ISO-BMFF payload (e.g. an mp4/mov link preview) — not an image
  }
  // ICO (00 00 01 00) — a favicon. Recognized ONLY so it can be explicitly rejected.
  if (b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return null;
  return null;
}

/**
 * PURE: decode an image's INTRINSIC pixel size from its header bytes, so the UI can size the bubble
 * thumbnail to the real aspect ratio instead of falling back to a fixed height. Without this a wide
 * ~1200x630 link-preview image renders in a square-ish box and is visibly cropped.
 *
 * Supports the formats the renderer actually displays: PNG (IHDR), JPEG (the first SOF frame header),
 * GIF (logical screen descriptor) and WebP (VP8 / VP8L / VP8X). HEIC needs no case of its own — it is
 * transcoded to JPEG BEFORE this runs, so its size is read off the resulting JPEG. Returns null for
 * anything it can't parse confidently; the caller then simply omits the hints and the existing
 * fixed-height fallback applies. Never throws (a truncated/corrupt header just yields null).
 *
 * @param {Buffer|Uint8Array|null|undefined} buf
 * @param {string} mime  the (post-transcode) mime from the classifier/sniffer
 * @returns {{ width: number, height: number }|null}
 */
function decodeImageSize(buf, mime) {
  if (!buf || buf.length < 16) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const ok = (w, h) => (Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 ? { width: w, height: h } : null);
  try {
    if (mime === 'image/png') {
      // 8-byte signature, then the IHDR chunk: [len:4]['IHDR'][width:4 BE][height:4 BE].
      if (b.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
      return ok(b.readUInt32BE(16), b.readUInt32BE(20));
    }
    if (mime === 'image/gif') {
      return ok(b.readUInt16LE(6), b.readUInt16LE(8));
    }
    if (mime === 'image/webp') {
      const fourcc = b.subarray(12, 16).toString('latin1');
      if (fourcc === 'VP8 ') {
        // Lossy: a 3-byte start code (9D 01 2A) at 23, then 14-bit width/height (LE) at 26/28.
        return ok(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
      }
      if (fourcc === 'VP8L') {
        // Lossless: 14 bits width-1 then 14 bits height-1, bit-packed into a LE u32 at 21.
        const bits = b.readUInt32LE(21);
        return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
      }
      if (fourcc === 'VP8X') {
        // Extended: canvas width-1 / height-1 as 24-bit LE values at 24 and 27.
        const w = b[24] | (b[25] << 8) | (b[26] << 16);
        const h = b[27] | (b[28] << 8) | (b[29] << 16);
        return ok(w + 1, h + 1);
      }
      return null;
    }
    if (mime === 'image/jpeg') {
      // Walk the marker segments to the first Start-Of-Frame, whose payload is
      // [len:2][precision:1][height:2][width:2][components:1].
      let o = 2;
      while (o + 9 < b.length) {
        if (b[o] !== 0xff) {
          o += 1; // resync past fill/entropy bytes
          continue;
        }
        const marker = b[o + 1];
        // Standalone markers carry no length payload: SOI, EOI, TEM and the RSTn run.
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          o += 2;
          continue;
        }
        if (marker === 0xff) {
          o += 1; // marker padding
          continue;
        }
        // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC), which are not frame headers.
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) return ok(b.readUInt16BE(o + 7), b.readUInt16BE(o + 5));
        const len = b.readUInt16BE(o + 2);
        if (len < 2) return null; // malformed segment length → give up rather than loop
        o += 2 + len;
      }
      return null;
    }
  } catch {
    return null; // truncated or corrupt header — fall back to the fixed-height frame
  }
  return null;
}

/**
 * PURE: the SQL that joins a set of message ROWIDs to their attachment rows (filename + type columns).
 * No file I/O — just the metadata needed to identify renderable images and resolve their on-disk path.
 * `messageRowIds` are numeric, caller-controlled ids (never user text), so a plain IN(...) list is safe.
 *
 * Also joins `message` for `balloon_bundle_id`, which is what SCOPES magic-byte sniffing to rich-link
 * (URL balloon) payloads only, and selects `total_bytes` (the cheap size used to rank a link's hero
 * image ahead of its favicon without opening any file) plus `hide_attachment` (Messages' own "this is
 * balloon payload, not a user attachment" marker, carried for classification/diagnostics).
 */
function buildAttachmentQuery(messageRowIds) {
  const idList = messageRowIds.join(',');
  return `
SELECT maj.message_id      AS message_id,
       a.filename          AS filename,
       a.mime_type         AS mime,
       a.uti               AS uti,
       a.transfer_name     AS transfer_name,
       a.total_bytes       AS total_bytes,
       a.hide_attachment   AS hide_attachment,
       m.balloon_bundle_id AS balloon_bundle_id
FROM message_attachment_join maj
JOIN attachment a ON a.ROWID = maj.attachment_id
JOIN message m ON m.ROWID = maj.message_id
WHERE maj.message_id IN (${idList})
`;
}

/**
 * The OBJECT REPLACEMENT CHARACTER Messages writes into a message's body to mark where an attachment
 * sits. It is a POSITION MARKER, never content: a message that is nothing but a shared photo or contact
 * card decodes to exactly this one character.
 *
 * It caused the "empty bubble" bug. Being non-empty it satisfied the has-text check, so an
 * attachment-only row survived as an item whose entire text was one invisible glyph — the UI dutifully
 * drew a bubble containing nothing but a timestamp. Stripping it means "has text" once again means "has
 * something to read", and a caption sent alongside an attachment keeps only its real words.
 */
const ATTACHMENT_PLACEHOLDER = /\uFFFC/g;

/** PURE: a message body with the attachment position markers removed. See {@link ATTACHMENT_PLACEHOLDER}. */
function stripAttachmentPlaceholders(text) {
  if (text == null) return text;
  return String(text).replace(ATTACHMENT_PLACEHOLDER, '').trim();
}

/**
 * PURE: classify a chat.db attachment row as a shared CONTACT CARD (a `.vcf` / `public.vcard`), or null
 * when it isn't one. Mirrors the desktop sweep's `isVcardAttachment` detection (UTI, then mime, then
 * filename) so the bubble shows a card exactly when the Assistant would treat one as shared.
 *
 * The name comes from `transfer_name` — Messages names the transferred file after the card's display
 * name ("Ethan Reid.vcf"), so the shared person can be named WITHOUT reading or parsing the file, which
 * keeps the bounded scan free of filesystem work. A card whose filename carries no usable name (an
 * anonymized "contact.vcf") still renders, just unnamed; the UI supplies the generic label.
 *
 * @returns {{ name: string }|null}
 */
function contactCardAttachment(row) {
  const uti = String((row && row.uti) || '').toLowerCase().trim();
  const mime = String((row && row.mime) || '').toLowerCase().trim();
  const transferName = String((row && (row.transfer_name || row.filename)) || '').trim();
  const isCard =
    uti === 'public.vcard' ||
    mime === 'text/vcard' ||
    mime === 'text/x-vcard' ||
    /\.vcf$/i.test(transferName);
  if (!isCard) return null;
  // Filename → display name: drop any directory part and the extension. `basename` is deliberate —
  // `filename` is a full path when `transfer_name` is absent.
  const base = transferName.split('/').pop() || '';
  const name = base.replace(/\.vcf$/i, '').replace(/\s+/g, ' ').trim();
  return { name: name === 'contact' ? '' : name };
}

/**
 * Read the shared-CONTACT-CARD refs for a set of message ROWIDs — a `Map<rowid, [{ name }]>`. Shares
 * {@link buildAttachmentQuery} with the image path (the row already carries uti/mime/transfer_name) and
 * is likewise best-effort: any query failure yields an empty map so the thread still renders text.
 * Touches no files — the name comes from the attachment metadata alone.
 */
function readContactCardRefs(db, messageRowIds) {
  const ids = Array.from(new Set((messageRowIds || []).map(Number).filter(Number.isFinite)));
  const byMessage = new Map();
  if (ids.length === 0) return byMessage;
  let rows = [];
  try {
    rows = db.prepare(buildAttachmentQuery(ids)).all();
  } catch {
    return byMessage; // no attachment tables / read error → text-only, never fatal
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    const card = contactCardAttachment(row);
    if (!card) continue;
    const mid = Number(row.message_id);
    if (!byMessage.has(mid)) byMessage.set(mid, []);
    byMessage.get(mid).push(card);
  }
  return byMessage;
}

/**
 * Read the RENDERABLE-image attachment REFS for a set of message ROWIDs — a `Map<rowid, [{ path, mime
 * }]>`. Best-effort and NON-fatal: any query failure (e.g. an injected/legacy DB without the
 * attachment tables) yields an empty map so the thread still renders text. Does NOT touch the
 * filesystem — the actual file read + base64 encode happens later, only for the paged items (see
 * {@link enrichPageAttachments}), so a large bounded scan never reads thousands of files.
 *
 * Rich-link (URL balloon) refs get two extra pieces of metadata-only handling, so a link's HERO image
 * can be chosen without opening anything: payloads under {@link RICH_LINK_MIN_BYTES} are dropped
 * (favicons / tracking pixels), and the survivors are ordered LARGEST FIRST. The encoder then walks
 * that order and keeps the first ref that really is an image, which is why a link costs ~1 file read
 * rather than one per payload.
 *
 * @returns {Map<number, Array<{ path: string, mime?: string, transcode?: boolean, sniff?: boolean,
 *                              richLink?: boolean, bytes?: number }>>}
 */
function readImageAttachmentRefs(db, messageRowIds) {
  const ids = Array.from(new Set((messageRowIds || []).map(Number).filter(Number.isFinite)));
  const byMessage = new Map();
  if (ids.length === 0) return byMessage;
  let rows = [];
  try {
    rows = db.prepare(buildAttachmentQuery(ids)).all();
  } catch {
    return byMessage; // no attachment tables / read error → text-only, never fatal
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    const info = imageAttachmentMime(row);
    if (!info) continue;
    const filePath = resolveAttachmentPath(row.filename);
    if (!filePath) continue;
    const bytes = Number(row.total_bytes);
    const sizeKnown = Number.isFinite(bytes) && bytes > 0;
    // A rich-link payload this small is an icon, never the hero image — rank it out for free, before
    // any file is touched. A row whose size the DB doesn't report is kept and judged at read time.
    if (info.sniff && sizeKnown && bytes < RICH_LINK_MIN_BYTES) continue;
    const mid = Number(row.message_id);
    if (!byMessage.has(mid)) byMessage.set(mid, []);
    // Carry the `transcode` flag so the (bounded, paged) encoder knows to run `sips` for a HEIC/HEIF
    // source before base64-encoding; direct-renderable images leave it falsy and read straight through.
    // `sniff`/`richLink` mark a payload whose real type is only knowable from its bytes.
    byMessage.get(mid).push({
      path: filePath,
      mime: info.mime,
      transcode: !!info.transcode,
      sniff: !!info.sniff,
      richLink: !!info.sniff,
      bytes: sizeKnown ? bytes : undefined,
    });
  }
  // Largest payload first, so the first ref the encoder accepts IS the hero (a link's article image is
  // reliably bigger than its favicon). Only reorders rich-link refs; a message's real photos keep the
  // order Messages gave them, which is the order they were sent in.
  for (const refs of byMessage.values()) {
    if (refs.some((r) => r.richLink)) refs.sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
  }
  return byMessage;
}

/**
 * Transcode a HEIC/HEIF/HEICS source file to JPEG bytes with macOS `sips` (always present on darwin,
 * the only platform this helper runs on), downscaling to `maxEdgePx` so a 12MP iPhone original doesn't
 * exceed the byte ceiling. Writes the JPEG to a temp file, reads it back, and ALWAYS cleans the temp
 * file up. Best-effort: returns the JPEG Buffer, or null when `sips` is unavailable/fails, the source
 * can't be read, or the result is empty/oversized — so a bad photo just drops rather than crashing.
 * The `sips` / fs seams are injected (default the real ones) so this unit-tests without spawning sips.
 *
 * @returns {Buffer|null}
 */
function transcodeHeicToJpeg(
  srcPath,
  {
    execFile = execFileSync,
    readFile = fs.readFileSync,
    statSync = fs.statSync,
    rm = fs.rmSync,
    maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
    maxEdgePx = HEIC_TRANSCODE_MAX_EDGE_PX,
  } = {},
) {
  if (!srcPath) return null;
  const id = crypto.randomBytes(8).toString('hex');
  const outPath = path.join(os.tmpdir(), `dunbar-thread-heic-${id}.jpg`);
  try {
    execFile('sips', ['-s', 'format', 'jpeg', '-Z', String(maxEdgePx), srcPath, '--out', outPath], {
      stdio: 'ignore',
    });
    const stat = statSync(outPath);
    if (stat && Number.isFinite(stat.size) && stat.size > maxBytes) return null;
    const buf = readFile(outPath);
    const out = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
    return out.length ? out : null;
  } catch {
    return null; // sips missing / conversion failed / unreadable source → skip this image, never throw
  } finally {
    try {
      rm(outPath, { force: true });
    } catch {
      /* best-effort temp cleanup */
    }
  }
}

/**
 * Read + base64-encode ONE image attachment ref into a CSP-safe `data:` URI, or null when it can't be
 * loaded (missing/purged file, or larger than `maxBytes`). Also returns the image's INTRINSIC pixel
 * size when it can be decoded from the header, so the UI can honour the real aspect ratio instead of
 * falling back to a fixed-height frame.
 *
 * Three ref shapes, all ending in the same `data:` URI:
 *   * a direct-renderable image → read straight off disk;
 *   * a HEIC/HEIF ref (`ref.transcode`) → converted to JPEG via `sips` first (see
 *     {@link transcodeHeicToJpeg}), with the size then read off the resulting JPEG;
 *   * a rich-link payload (`ref.sniff`) → read, then classified from its MAGIC BYTES via
 *     {@link sniffImageMime}; anything that isn't really an image is dropped, and a HEIC payload is
 *     handed to the very same transcode path. A rich-link image whose longest edge is under
 *     {@link RICH_LINK_MIN_HERO_EDGE_PX} is also dropped — that's a favicon, not a preview.
 *
 * Best-effort per file: any failure just drops that image (the row still renders its text). Everything
 * is LOCAL — bytes Messages already cached on this Mac; nothing is ever fetched over the network.
 * `readFile` / `statSync` / `transcodeToJpeg` are injected (default the real fs / sips) so this
 * unit-tests without touching disk.
 *
 * @returns {{ url: string, width?: number, height?: number }|null}
 */
function encodeImageAttachment(
  ref,
  { readFile = fs.readFileSync, statSync = fs.statSync, maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES, transcodeToJpeg = transcodeHeicToJpeg } = {},
) {
  if (!ref || !ref.path) return null;
  if (!ref.mime && !ref.sniff) return null;
  try {
    let buf;
    let mime = ref.mime;
    if (ref.sniff) {
      // Type unknown from metadata (a rich-link payload): size-gate, read, then classify the bytes.
      const stat = statSync(ref.path);
      if (stat && Number.isFinite(stat.size) && stat.size > maxBytes) return null;
      buf = readFile(ref.path);
      const sniffed = sniffImageMime(buf);
      if (!sniffed) return null; // not an image (favicon, video preview, HTML scrap) → drop
      mime = sniffed.mime;
      if (sniffed.transcode) {
        // A HEIC payload: re-encode from the PATH via the shared `sips` transcoder, exactly as a HEIC
        // photo does, and keep its post-transcode JPEG mime.
        buf = transcodeToJpeg(ref.path, { maxBytes });
        if (!buf) return null;
      }
    } else if (ref.transcode) {
      // HEIC/HEIF → JPEG (bounded + size-capped inside the transcoder). `ref.mime` is already the
      // post-transcode 'image/jpeg', so the emitted `data:` URI is renderable.
      buf = transcodeToJpeg(ref.path, { maxBytes });
      if (!buf) return null;
    } else {
      const stat = statSync(ref.path);
      if (stat && Number.isFinite(stat.size) && stat.size > maxBytes) return null;
      buf = readFile(ref.path);
    }
    const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
    const size = decodeImageSize(bytes, mime);
    // A tiny rich-link image is the site's favicon; showing it at thumbnail width looks broken, so drop
    // it and let the next-largest payload (or the plain link text) stand instead.
    if (ref.richLink && size && Math.max(size.width, size.height) < RICH_LINK_MIN_HERO_EDGE_PX) return null;
    const base64 = bytes.toString('base64');
    if (!base64) return null;
    if (Buffer.byteLength(base64, 'utf8') > maxBytes * 2) return null; // guard when statSync under-reports
    return size
      ? { url: `data:${mime};base64,${base64}`, width: size.width, height: size.height }
      : { url: `data:${mime};base64,${base64}` };
  } catch {
    return null;
  }
}

/**
 * Turn each paged item's lightweight `_imageRefs` (attached by {@link readMessagesThread}) into the
 * public `attachments: [{ url, width?, height? }]` the UI renders, then strip the internal field. Only
 * the WINDOWED page is passed here, so the number of files read is bounded by the page size — never the
 * full scan. Mutates the page items in place (they are the returned objects) and is fully best-effort:
 * any image that can't be read is simply omitted, and a row left with no readable images carries no
 * `attachments`.
 *
 * A RICH LINK gets at most ONE image — its hero. The refs arrive largest-first (see
 * {@link readImageAttachmentRefs}), so the first one that survives sniffing IS the hero, and the walk
 * stops there: the link's remaining payloads (typically the site favicon) are never read, let alone
 * rendered beside it.
 */
function enrichPageAttachments(page, opts = {}) {
  for (const item of Array.isArray(page) ? page : []) {
    if (!item || !Array.isArray(item._imageRefs) || item._imageRefs.length === 0) {
      if (item) delete item._imageRefs;
      continue;
    }
    const attachments = [];
    for (const ref of item._imageRefs) {
      const encoded = encodeImageAttachment(ref, opts);
      if (!encoded) continue;
      attachments.push(encoded);
      // One hero per link. Only ever true for a rich-link payload, so a message carrying several real
      // photos still renders every one of them.
      if (ref.richLink) break;
    }
    delete item._imageRefs;
    if (attachments.length > 0) item.attachments = attachments;
  }
  return page;
}

/**
 * Read ONE bounded page of a person's Messages (chat.db) thread as normalized timeline items — their
 * 1:1 thread AND any group chats they're in. Reuses messagesSearch.buildScanQuery (same bounded
 * newest-first scan + `< beforeMacSeconds` cursor) and the shared attributedBody decoder. A row with
 * nothing to show — no decodable text, no renderable image, no shared contact card (a tapback with no
 * body, a HEIC-only photo) — is skipped; an attachment-only message that DOES carry something
 * renderable is kept (text '') so its photo or card still shows. Renderable image attachments are
 * attached as lightweight `_imageRefs` (path + mime, no file read here) for the caller to encode on the
 * paged window (see {@link enrichPageAttachments}); shared contact cards need no file read and are
 * attached directly as `contactCards` (see {@link readContactCardRefs}).
 *
 * Message bodies have their attachment position markers stripped first — see
 * {@link ATTACHMENT_PLACEHOLDER}, whose absence made attachment-only rows render as empty bubbles.
 *
 * For group rows, `isGroup`/`chatName` come from `chatMeta` and `senderName` attributes an inbound
 * message to its sender via `senderIndex` (null for the user's own messages and for 1:1 rows).
 *
 * @returns {{ items: object[], scanCapped: boolean }}
 */
function readMessagesThread({
  db,
  chatIds,
  chatMeta,
  senderIndex,
  cutoffMacSeconds,
  scanLimit = DEFAULT_THREAD_SCAN_LIMIT,
  beforeMacSeconds,
}) {
  if (!Array.isArray(chatIds) || chatIds.length === 0) return { items: [], scanCapped: false };
  const rows = db.prepare(buildScanQuery(chatIds, cutoffMacSeconds, scanLimit, beforeMacSeconds)).all();
  // Renderable-image refs for the scanned rows (metadata only — no file I/O here). Keyed by message
  // ROWID so a media-only photo message can be surfaced instead of skipped for having no text.
  const refsByMessage = readImageAttachmentRefs(db, rows.map((r) => Number(r.rowid)));
  const cardsByMessage = readContactCardRefs(db, rows.map((r) => Number(r.rowid)));
  const items = [];
  for (const r of rows) {
    // Strip the attachment position markers BEFORE asking whether there is text: an attachment-only
    // message decodes to just those markers, and treating them as text is what produced empty bubbles.
    const text = stripAttachmentPlaceholders(decodeAttributedBody(r.attributed_body, r.text));
    const imageRefs = refsByMessage.get(Number(r.rowid)) || [];
    const contactCards = cardsByMessage.get(Number(r.rowid)) || [];
    const hasText = text != null && text.length > 0;
    // Skip only when the row has NOTHING to show: no readable text, no renderable image and no shared
    // contact card (a tapback, a HEIC-only photo, an attachment kind we don't render).
    if (!hasText && imageRefs.length === 0 && contactCards.length === 0) continue;
    const chatId = Number(r.chat_id);
    const meta = (chatMeta && chatMeta.get(chatId)) || { isGroup: false, chatName: null };
    const isFromMe = !!r.is_from_me;
    const item = {
      source: 'messages',
      id: `messages:${Number(r.rowid)}`,
      messageRowId: Number(r.rowid),
      text: hasText ? text : '',
      isFromMe,
      macSeconds: r.mac_seconds,
      date: macAbsoluteToDate(r.mac_seconds).toISOString(),
      isGroup: meta.isGroup,
      chatId,
      chatName: meta.isGroup ? meta.chatName : null,
      senderName:
        meta.isGroup && !isFromMe ? (senderIndex && senderIndex.get(Number(r.handle_id))) || null : null,
    };
    // Attach the lightweight refs (path + mime); the caller encodes them to `data:` URIs on the paged
    // window only, so the bounded scan never reads thousands of image files.
    if (imageRefs.length > 0) item._imageRefs = imageRefs;
    // Contact cards need no paged enrichment (name only, already read) so they go straight on the item.
    if (contactCards.length > 0) item.contactCards = contactCards;
    items.push(item);
  }
  return { items, scanCapped: rows.length >= scanLimit };
}

/** The empty envelope, returned by early exits (no contact/chat, nothing to read). */
function emptyThread(whatsappAvailable = false) {
  return {
    items: [],
    nextCursor: null,
    hasMore: false,
    whatsappAvailable,
    whatsappGroupsAvailable: false,
    focusId: null,
  };
}

/**
 * Fetch ONE bounded, merged page of a person's combined Messages + WhatsApp conversation.
 *
 * Paging + zero-in model:
 *   * Normal open: no cursor → scan the newest bounded window of EACH source, merge ascending, return
 *     the most-recent `limit` items (newest at the bottom).
 *   * Deep-link ("zero in"): pass `aroundMessageRowId` + `aroundMacSeconds` (from the clicked search
 *     hit). The scan is seeded just after that moment so the clicked message and its older context are
 *     fetched; the returned window is centered to INCLUDE the clicked message, whose `id` comes back
 *     as `focusId` for highlight + scroll.
 *   * Older paging (scroll-up): pass the previous page's `nextCursor` back as `beforeMacSeconds` to
 *     fetch strictly-older items.
 *
 * WhatsApp is best-effort: absent handle or a read error → Messages-only, `whatsappAvailable:false`,
 * never throws.
 *
 * @param {object}   opts
 * @param {string}   [opts.dbPath]            chat.db path (opened read-only when no `db` injected)
 * @param {object}   [opts.db]                injected chat.db read handle (tests / reuse)
 * @param {string}   [opts.whatsappDbPath]    WhatsApp store path (opened read-only when no `waDb`)
 * @param {object}   [opts.waDb]              injected WhatsApp read handle (tests / reuse)
 * @param {boolean}  [opts.whatsappAvailable] gate WhatsApp reads (desktop passes its FDA/existence probe)
 * @param {object}   opts.contact             `{ personId, name, values: string[] }`
 * @param {Array}    [opts.contacts]          full app contact list, for GROUP sender-name attribution
 * @param {number}   [opts.chatId]            exact clicked chat ROWID (wins over handle resolution)
 * @param {number}   [opts.aroundMessageRowId] clicked message ROWID to zero in on
 * @param {number}   [opts.aroundMacSeconds]  clicked message time — seeds the scan for deep-link
 * @param {number}   [opts.beforeMacSeconds]  recency cursor for older-page paging
 * @param {number}   [opts.limit]             timeline items per page
 * @param {number}   [opts.lookbackDays]      lookback floor override
 * @param {number}   [opts.scanLimit]         per-source scan cap override
 * @param {Date}     [opts.now]               clock injection for the lookback cutoff
 * @returns {{ items: object[], nextCursor: number|null, hasMore: boolean,
 *            whatsappAvailable: boolean, whatsappGroupsAvailable: boolean, focusId: string|null }}
 */
function getCombinedThread(opts) {
  const {
    dbPath,
    db: injectedDb,
    whatsappDbPath,
    waDb: injectedWaDb,
    whatsappAvailable = injectedWaDb != null || whatsappDbPath != null,
    contact,
    contacts,
    chatId,
    aroundMessageRowId,
    aroundMacSeconds,
    beforeMacSeconds,
    limit = DEFAULT_THREAD_LIMIT,
    lookbackDays = DEFAULT_THREAD_LOOKBACK_DAYS,
    scanLimit = DEFAULT_THREAD_SCAN_LIMIT,
    now = new Date(),
    // Injected fs seams for encoding inline image attachments (default the real fs) — kept injectable
    // so the reader unit-tests the whole photo path with an in-memory fake and no disk access.
    readAttachmentFile,
    statAttachmentFile,
    maxAttachmentBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
    // Injected HEIC/HEIF → JPEG transcoder (default the real `sips`-backed one). Kept injectable so
    // the whole HEIC photo path unit-tests with a fake and no `sips` spawn / disk access.
    transcodeAttachment,
  } = opts || {};

  const cutoff = dateToMacSeconds(new Date(now.getTime() - lookbackDays * 86_400_000));

  // The scan cursor: an explicit older-page cursor wins; otherwise a deep-link seeds the scan just
  // AFTER the clicked message (exclusive `< aroundMacSeconds + 1`) so that message + its history load.
  const cursor = Number.isFinite(beforeMacSeconds)
    ? beforeMacSeconds
    : Number.isFinite(aroundMacSeconds) && !Number.isFinite(beforeMacSeconds)
      ? aroundMacSeconds + 1
      : undefined;

  const db = injectedDb || (dbPath ? openReadonly(dbPath) : null);
  if (!db) return emptyThread(whatsappAvailable);
  const ownsDb = !injectedDb && db;

  let waDb = injectedWaDb || null;
  let ownsWaDb = false;
  try {
    const chatIds = resolveMessagesChatIds(db, contact, chatId);

    // Per-chat metadata (group flag + name) and a handle→sender-name index, so GROUP rows can be
    // labeled with who sent them and which group they belong to. Only read when there are chats.
    let chatMeta = new Map();
    let senderIndex = new Map();
    if (chatIds.length > 0) {
      const rows = (sql) => db.prepare(sql).all();
      const membershipRows = rows('SELECT chat_id AS chat_id, handle_id AS handle_id FROM chat_handle_join');
      const chatRows = rows('SELECT ROWID AS rowid, display_name AS display_name FROM chat');
      chatMeta = buildChatMeta(membershipRows, chatRows);
      const handleRows = rows('SELECT ROWID AS rowid, id AS handle FROM handle');
      const nameContacts = Array.isArray(contacts) && contacts.length > 0 ? contacts : [contact].filter(Boolean);
      senderIndex = buildMessagesSenderIndex(handleRows, nameContacts);
    }

    const { items: messagesItems, scanCapped: messagesCapped } = readMessagesThread({
      db,
      chatIds,
      chatMeta,
      senderIndex,
      cutoffMacSeconds: cutoff,
      scanLimit,
      beforeMacSeconds: cursor,
    });

    // WhatsApp (best-effort). Open the store read-only only when gated available and no handle was
    // injected; any failure degrades to Messages-only.
    let whatsappItems = [];
    let whatsappCapped = false;
    let waOk = false;
    let waGroupsOk = false;
    if (whatsappAvailable && contact) {
      try {
        if (!waDb && whatsappDbPath) {
          waDb = openReadonly(whatsappDbPath);
          ownsWaDb = true;
        }
        if (waDb) {
          const wa = readWhatsAppThread({
            db: waDb,
            contactValues: contact.values,
            cutoffMacSeconds: cutoff,
            scanLimit,
            beforeMacSeconds: cursor,
          });
          whatsappItems = wa.items;
          whatsappCapped = wa.scanCapped;
          waGroupsOk = wa.groupsAvailable !== false;
          waOk = true;
        }
      } catch {
        // Swallow: the section shows Messages only when WhatsApp can't be read.
        whatsappItems = [];
        whatsappCapped = false;
        waOk = false;
        waGroupsOk = false;
      }
    }

    const merged = mergeThreadItems(messagesItems, whatsappItems);
    // Only treat the FIRST deep-link load (no older-page cursor) as a zero-in; subsequent scroll-up
    // pages are plain tail windows of the older slice.
    const around = !Number.isFinite(beforeMacSeconds) ? aroundMessageRowId : undefined;
    const { page, focusId, hasOlder } = windowThreadItems(merged, {
      limit,
      aroundMessageRowId: around,
      aroundSource: 'messages',
    });

    // Encode inline image attachments to CSP-safe `data:` URIs for the PAGED items only (bounded by
    // `limit`), so a large scan never reads thousands of files. Best-effort per image.
    enrichPageAttachments(page, {
      readFile: readAttachmentFile,
      statSync: statAttachmentFile,
      maxBytes: maxAttachmentBytes,
      transcodeToJpeg: transcodeAttachment,
    });

    const hasMore = hasOlder || messagesCapped || whatsappCapped;
    const nextCursor = hasMore && page.length > 0 ? page[0].macSeconds : null;

    return {
      items: page,
      nextCursor,
      hasMore,
      whatsappAvailable: waOk,
      whatsappGroupsAvailable: waOk && waGroupsOk,
      focusId,
    };
  } finally {
    if (ownsDb && typeof db.close === 'function') db.close();
    if (ownsWaDb && waDb && typeof waDb.close === 'function') waDb.close();
  }
}

module.exports = {
  getCombinedThread,
  mergeThreadItems,
  windowThreadItems,
  resolveMessagesChatIds,
  buildChatMeta,
  buildMessagesSenderIndex,
  readMessagesThread,
  resolveAttachmentPath,
  imageAttachmentMime,
  sniffImageMime,
  decodeImageSize,
  buildAttachmentQuery,
  readImageAttachmentRefs,
  contactCardAttachment,
  readContactCardRefs,
  stripAttachmentPlaceholders,
  transcodeHeicToJpeg,
  encodeImageAttachment,
  enrichPageAttachments,
  DEFAULT_THREAD_LOOKBACK_DAYS,
  DEFAULT_THREAD_SCAN_LIMIT,
  DEFAULT_THREAD_LIMIT,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  URL_BALLOON_BUNDLE_ID,
  RICH_LINK_MIN_BYTES,
  RICH_LINK_MIN_HERO_EDGE_PX,
};
