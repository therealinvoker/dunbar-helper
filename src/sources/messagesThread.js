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
const { execFileSync, execFile: execFileAsync } = require('node:child_process');

const { openReadonly, canRead } = require('../sqlite');
const {
  macAbsoluteToDate,
  dateToMacSeconds,
  isEmail,
  macDateSecondsExpr,
  normalizeEmail,
  phoneMatchKey,
} = require('../utils');
const { decodeAttributedBody } = require('../attributedBody');
const { detectSelfIntroNameFromThread } = require('../selfIntroName');
const { buildContactIndex, resolveHandles, buildScanQuery } = require('./messagesSearch');
const {
  readWhatsAppThread,
  readRecentWhatsAppThreads,
  readRecentWhatsAppGroups,
  WHATSAPP_MEDIA_SUBDIR,
} = require('./whatsapp');
const { ContactResolver } = require('../contacts');
const { HANDLE_EMAIL, HANDLE_PHONE } = require('../models');

// A macOS Contacts (AddressBook) resolver, cached across the frequent (~15s) recent-directions polls
// so we don't re-read the AddressBook DBs every tick. Used to attach a display NAME to an unsaved 1:1
// thread, which tells the app whether the thread may be auto-filed as a contact: a handle macOS
// Contacts can name is a real person worth filing; a handle it can't (toll-free senders, robocalls,
// businesses) is still SURFACED in the inbox, just never filed. See `getRecentDirections`.
let _contactResolver = null;
let _contactResolverAt = 0;
const CONTACT_RESOLVER_TTL_MS = 5 * 60 * 1000;
function getCachedContactResolver() {
  const now = Date.now();
  if (_contactResolver && now - _contactResolverAt < CONTACT_RESOLVER_TTL_MS) return _contactResolver;
  try {
    _contactResolver = new ContactResolver();
  } catch {
    _contactResolver = null;
  }
  _contactResolverAt = now;
  return _contactResolver;
}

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
 * Bounded, in-process memo of {@link transcodeHeicToJpeg} results, keyed by the SOURCE file's
 * identity (path + mtime + size) plus the output knobs that change the bytes.
 *
 * Why this exists: `sips` is a ~356ms SYNCHRONOUS subprocess (measured) and a photo-heavy thread page
 * needs one per HEIC, so opening one real conversation spawned 7 of them back to back — 2479ms of a
 * 2558ms `getThread`, i.e. 97% of it, all of it blocking the DESKTOP MAIN PROCESS. That stalls every
 * other IPC reply on the same event loop (a concurrent `messages-recent-directions` invoke was
 * measured landing 2203ms late even though main served it from cache in 1ms), so the whole app feels
 * frozen while one thread opens. Nothing cached the result, so re-opening the SAME conversation paid
 * the full price again every time — the observed lag when clicking between conversations.
 *
 * Keyed on mtime+size so an edited/replaced file re-transcodes rather than serving stale pixels.
 * Bounded by total BYTES (not entry count) because entries are whole JPEGs; the oldest are evicted
 * first (Map preserves insertion order, and a hit re-inserts to keep the eviction order LRU-ish).
 *
 * Backed by an on-disk tier (see {@link configureAttachmentCache}) so the cost survives a RESTART.
 * In-memory alone only covered re-opens within one session, and a cold boot re-paid the full price:
 * the inbox restores its selected conversation on launch, so a profile of main's startup found
 * 1797ms — 27% of main's whole busy boot — inside these `sips` spawns, which is what left the app
 * view's first `messages-recent-directions` invoke sitting for ~3.6s.
 */
const HEIC_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const heicJpegCache = new Map();
let heicJpegCacheBytes = 0;

/**
 * Where the on-disk transcode tier lives, and its budget. Defaults under the OS temp dir so the
 * helper works unconfigured (CLI, tests); the desktop app points this at its userData directory via
 * {@link configureAttachmentCache} so entries persist across launches instead of being swept.
 */
let attachmentCacheDir = path.join(os.tmpdir(), 'dunbar-attachment-cache');
const ATTACHMENT_CACHE_MAX_BYTES = 512 * 1024 * 1024;
// Prune is O(directory), so amortize it rather than running it on every write.
const ATTACHMENT_CACHE_PRUNE_EVERY = 25;
let attachmentCacheWrites = 0;

/**
 * Point the on-disk transcode cache at `dir` (created lazily on first write). Pass a falsy value to
 * disable the disk tier entirely and keep only the in-memory memo.
 */
function configureAttachmentCache(dir) {
  attachmentCacheDir = dir || null;
}

/** Stable filename for a cache key — the key itself contains a path, so it can't be one. */
function attachmentCacheFile(key) {
  if (!attachmentCacheDir) return null;
  return path.join(attachmentCacheDir, `${crypto.createHash('sha1').update(key).digest('hex')}.jpg`);
}

/**
 * Delete the oldest entries (by mtime) until the cache directory is back under its byte budget.
 * Best-effort: a cache we can't prune is a disk-space concern, never a correctness one.
 */
function pruneAttachmentCache({ readdir = fs.readdirSync, stat = fs.statSync, rm = fs.rmSync } = {}) {
  if (!attachmentCacheDir) return;
  try {
    const entries = [];
    let total = 0;
    for (const name of readdir(attachmentCacheDir)) {
      try {
        const file = path.join(attachmentCacheDir, name);
        const st = stat(file);
        entries.push({ file, size: st.size, mtimeMs: st.mtimeMs || 0 });
        total += st.size;
      } catch {
        /* vanished mid-walk — ignore */
      }
    }
    if (total <= ATTACHMENT_CACHE_MAX_BYTES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of entries) {
      if (total <= ATTACHMENT_CACHE_MAX_BYTES) break;
      try {
        rm(e.file, { force: true });
        total -= e.size;
      } catch {
        /* best-effort */
      }
    }
  } catch {
    /* unreadable cache dir → nothing to prune */
  }
}

/**
 * Cache key for one transcode, or null when the source can't be identified (no stat → never cached,
 * so correctness never depends on the cache being able to see the file).
 */
function heicCacheKey(srcPath, { statSync = fs.statSync, maxBytes, maxEdgePx } = {}) {
  try {
    const st = statSync(srcPath);
    if (!st || !Number.isFinite(st.size)) return null;
    return `${srcPath}\u0000${st.mtimeMs || 0}\u0000${st.size}\u0000${maxEdgePx}\u0000${maxBytes}`;
  } catch {
    return null;
  }
}

/**
 * {@link transcodeHeicToJpeg} with two cache tiers in front of it — the default transcoder for
 * {@link encodeImageAttachment}. Lookup order is memory → disk → `sips`, and a disk hit is promoted
 * back into memory. A miss delegates to the real (injectable, side-effect-free) function so its
 * behaviour and tests stay untouched; only successful non-empty results are stored, so a
 * failed/skipped photo is retried next time rather than being cached as a permanent failure.
 */
function transcodeHeicToJpegCached(srcPath, opts = {}) {
  const {
    maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
    maxEdgePx = HEIC_TRANSCODE_MAX_EDGE_PX,
    statSync = fs.statSync,
    cache = heicJpegCache,
    // Disk seams, injected so the tier is testable without touching a real directory.
    readCacheFile = fs.readFileSync,
    writeCacheFile = fs.writeFileSync,
    rename = fs.renameSync,
    mkdir = fs.mkdirSync,
  } = opts;
  const key = cache ? heicCacheKey(srcPath, { statSync, maxBytes, maxEdgePx }) : null;
  if (key) {
    const hit = cache.get(key);
    if (hit) {
      // Re-insert so the hottest photos are the last to be evicted.
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
  }

  // Disk tier: survives a restart, which is the whole point — a cold boot re-opens the same
  // conversation and would otherwise re-spawn `sips` for every photo in it.
  const cacheFile = key ? attachmentCacheFile(key) : null;
  if (cacheFile) {
    try {
      const cached = readCacheFile(cacheFile);
      const buf = Buffer.isBuffer(cached) ? cached : Buffer.from(cached || '');
      if (buf.length && buf.length <= maxBytes) {
        rememberHeicJpeg(cache, key, buf);
        return buf;
      }
    } catch {
      /* not cached yet (ENOENT) or unreadable → fall through to the transcode */
    }
  }

  const out = transcodeHeicToJpeg(srcPath, opts);
  if (key && out && out.length) storeHeicJpeg(key, out, { cache, writeCacheFile, rename, mkdir });
  return out;
}

/**
 * Put one finished transcode into BOTH tiers (memory, then disk). Shared by the synchronous
 * {@link transcodeHeicToJpegCached} and the parallel {@link prewarmHeicTranscodes} so the two can
 * never disagree about how an entry is keyed or written.
 */
function storeHeicJpeg(
  key,
  buf,
  { cache = heicJpegCache, writeCacheFile = fs.writeFileSync, rename = fs.renameSync, mkdir = fs.mkdirSync } = {},
) {
  if (!key || !buf || !buf.length) return;
  if (cache) rememberHeicJpeg(cache, key, buf);
  const cacheFile = attachmentCacheFile(key);
  if (!cacheFile) return;
  try {
    mkdir(attachmentCacheDir, { recursive: true });
    // Write to a unique temp name and rename, so a crash mid-write can't leave a TRUNCATED JPEG
    // behind for the next boot to serve as a valid cache hit.
    const tmpFile = `${cacheFile}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    writeCacheFile(tmpFile, buf);
    rename(tmpFile, cacheFile);
    attachmentCacheWrites += 1;
    if (attachmentCacheWrites % ATTACHMENT_CACHE_PRUNE_EVERY === 0) pruneAttachmentCache();
  } catch {
    /* read-only disk / no space → the memory tier still works */
  }
}

/** Store a transcode in the in-memory tier, evicting oldest-first to stay under budget. */
function rememberHeicJpeg(cache, key, buf) {
  cache.set(key, buf);
  if (cache !== heicJpegCache) return;
  heicJpegCacheBytes += buf.length;
  // `keys()` yields insertion order, so the front of the Map is the coldest entry.
  while (heicJpegCacheBytes > HEIC_CACHE_MAX_BYTES && cache.size > 1) {
    const oldest = cache.keys().next().value;
    const evicted = cache.get(oldest);
    cache.delete(oldest);
    heicJpegCacheBytes -= evicted ? evicted.length : 0;
  }
}

/**
 * {@link transcodeHeicToJpeg} with the `sips` spawn made ASYNCHRONOUS, so several can run at once.
 * Only the subprocess is off-thread; the post-conversion stat/read/cleanup stay synchronous because
 * they cost microseconds against the ~281ms conversion and sharing the sync seams keeps the two
 * transcoders' behaviour identical. Same best-effort contract: resolves to the JPEG Buffer, or null.
 *
 * @returns {Promise<Buffer|null>}
 */
function transcodeHeicToJpegAsync(srcPath, opts = {}) {
  const {
    execFile = execFileAsync,
    readFile = fs.readFileSync,
    statSync = fs.statSync,
    rm = fs.rmSync,
    maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
    maxEdgePx = HEIC_TRANSCODE_MAX_EDGE_PX,
  } = opts;
  if (!srcPath) return Promise.resolve(null);
  const id = crypto.randomBytes(8).toString('hex');
  const outPath = path.join(os.tmpdir(), `dunbar-thread-heic-${id}.jpg`);
  return new Promise((resolve) => {
    const args = ['-s', 'format', 'jpeg', '-Z', String(maxEdgePx), srcPath, '--out', outPath];
    execFile('sips', args, { stdio: 'ignore' }, (err) => {
      let out = null;
      try {
        const stat = err ? null : statSync(outPath);
        if (stat && Number.isFinite(stat.size) && stat.size <= maxBytes) {
          const buf = readFile(outPath);
          const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
          out = bytes.length ? bytes : null;
        }
      } catch {
        out = null; // unreadable output → drop this image, never throw
      }
      try {
        rm(outPath, { force: true });
      } catch {
        /* best-effort temp cleanup */
      }
      resolve(out);
    });
  });
}

/**
 * How many `sips` conversions to run at once. Conversion is CPU-bound and this machine class has 6
 * performance cores; measured on 8 real iPhone HEICs, going wide took the page from 2252ms serial to
 * 534ms (4.2x). Capped rather than using the full logical-core count so a photo-heavy page can't
 * saturate the machine while the user is doing something else.
 */
const HEIC_PREWARM_CONCURRENCY = 6;

/**
 * Fill the transcode caches for a page's HEIC refs IN PARALLEL, before the synchronous
 * {@link enrichPageAttachments} pass runs over them.
 *
 * The serial path is correct but pays ~281ms per photo one at a time, so a first-ever photo thread
 * cost ~2.2s of wall time with the desktop main process blocked for all of it (see
 * {@link heicJpegCache} for how that stalls unrelated IPC). Running the conversions concurrently and
 * awaiting them costs the same CPU but ~4x less wall time, AND leaves main's event loop free to
 * answer other invokes while `sips` works. Enrichment afterwards is then pure cache hits.
 *
 * Skips anything already in memory or on disk, so a warm thread does no work and resolves
 * immediately. Keys are computed exactly as the synchronous path computes them — `maxBytes` must
 * match what {@link enrichPageAttachments} will pass, or the prewarmed entries would simply be
 * missed. Best-effort throughout: a failure here just means the sync path transcodes it as before.
 *
 * @returns {Promise<number>} how many transcodes were newly cached.
 */
async function prewarmHeicTranscodes(page, opts = {}) {
  const {
    maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
    maxEdgePx = HEIC_TRANSCODE_MAX_EDGE_PX,
    statSync = fs.statSync,
    existsSync = fs.existsSync,
    cache = heicJpegCache,
    concurrency = HEIC_PREWARM_CONCURRENCY,
    transcode = transcodeHeicToJpegAsync,
  } = opts;

  // Dedupe by cache key: the same photo can appear in several rows, and it's one conversion.
  const pending = new Map();
  for (const item of Array.isArray(page) ? page : []) {
    const refs = item && Array.isArray(item._imageRefs) ? item._imageRefs : [];
    for (const ref of refs) {
      if (!ref || !ref.transcode || !ref.path || ref.kind === 'video') continue;
      const key = heicCacheKey(ref.path, { statSync, maxBytes, maxEdgePx });
      if (!key || pending.has(key)) continue;
      if (cache && cache.has(key)) continue;
      const cacheFile = attachmentCacheFile(key);
      try {
        if (cacheFile && existsSync(cacheFile)) continue;
      } catch {
        /* unreadable cache dir → treat as a miss and convert */
      }
      pending.set(key, ref.path);
    }
  }
  if (pending.size === 0) return 0;

  const jobs = [...pending];
  let next = 0;
  let stored = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const [key, srcPath] = jobs[next++];
      try {
        const buf = await transcode(srcPath, opts);
        if (buf && buf.length) {
          storeHeicJpeg(key, buf, opts);
          stored += 1;
        }
      } catch {
        /* one bad photo never fails the page — the sync pass will retry it */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  return stored;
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
  { readFile = fs.readFileSync, statSync = fs.statSync, maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES, transcodeToJpeg = transcodeHeicToJpegCached } = {},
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
    const out = { url: `data:${mime};base64,${base64}` };
    if (size) {
      out.width = size.width;
      out.height = size.height;
    }
    // A 48–140px WhatsApp thumb standing in for a pruned original: flagged so the UI renders it
    // compactly rather than upscaling a postage stamp to full bubble width.
    if (ref.lowRes) out.lowRes = true;
    return out;
  } catch {
    return null;
  }
}

/**
 * Encode a VIDEO ref (today: only a WhatsApp GIF, which WhatsApp stores as MP4) to an inline
 * `data:video/mp4` attachment plus an optional poster frame. Separate from
 * {@link encodeImageAttachment} because none of that function's image machinery applies — there are no
 * magic bytes to sniff, no HEIC transcode, and no intrinsic size to decode from the container.
 *
 * The ref carries its OWN `maxBytes` (a GIF-sized ceiling, far below the image one) so that a
 * mislabeled real video can never be inlined. Dimensions come from the poster thumb, which shares the
 * video's aspect ratio — cheaper and more reliable than parsing an MP4 header.
 *
 * @returns {{ url: string, kind: 'video', poster?: string, width?: number, height?: number }|null}
 */
function encodeVideoAttachment(
  ref,
  { readFile = fs.readFileSync, statSync = fs.statSync, maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES } = {},
) {
  if (!ref || !ref.path) return null;
  const ceiling = Number.isFinite(ref.maxBytes) ? Math.min(ref.maxBytes, maxBytes) : maxBytes;
  try {
    const stat = statSync(ref.path);
    if (stat && Number.isFinite(stat.size) && stat.size > ceiling) return null;
    const buf = readFile(ref.path);
    const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
    if (bytes.length === 0 || bytes.length > ceiling) return null;
    const base64 = bytes.toString('base64');
    if (!base64) return null;
    const out = { url: `data:${ref.mime || 'video/mp4'};base64,${base64}`, kind: 'video' };
    if (ref.poster) {
      const poster = encodeImageAttachment({ path: ref.poster, mime: 'image/jpeg' }, { readFile, statSync, maxBytes });
      // Poster pixels only — deliberately NOT its width/height. WhatsApp square-crops these thumbs
      // (a measured 192x160 GIF ships a 100x100 poster), so adopting the poster's ratio would squash
      // the video by 20%. No dimensions are emitted at all: the renderer gets the true intrinsic size
      // from the MP4 header for free, which no metadata here can improve on.
      if (poster) out.poster = poster.url;
    }
    return out;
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
      if (item) {
        delete item._imageRefs;
        delete item._placeholderOnly;
      }
      continue;
    }
    const attachments = [];
    for (const ref of item._imageRefs) {
      const encoded = ref && ref.kind === 'video' ? encodeVideoAttachment(ref, opts) : encodeImageAttachment(ref, opts);
      if (!encoded) continue;
      attachments.push(encoded);
      // One hero per link. Only ever true for a rich-link payload, so a message carrying several real
      // photos still renders every one of them.
      if (ref.richLink) break;
    }
    delete item._imageRefs;
    if (attachments.length > 0) {
      item.attachments = attachments;
      // Media rendered, so a text that was ONLY a synthesized "[Photo]"/"[GIF]" placeholder is now
      // redundant beside it. Dropped here rather than at read time so a failed encode keeps its label.
      if (item._placeholderOnly) item.text = '';
    }
    delete item._placeholderOnly;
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

// Max messages examined for the bulk recent-directions scan. Larger than a single thread page's cap
// because this scans EVERY 1:1 chat at once (newest-first) to find each chat's latest message; the
// newest N messages comfortably cover recent inbox activity while staying bounded.
const DEFAULT_DIRECTIONS_SCAN_LIMIT = 8000;

/**
 * PURE-ish (DB read only, no file I/O): find each contact's MOST-RECENT 1:1 Messages activity — the
 * latest message's time and whether the user sent it — for the Today unified inbox's recency ordering
 * and "they messaged last" (unread) hint.
 *
 * Scoped to 1:1 chats on purpose: a person's conversation recency should reflect their DIRECT thread,
 * not noise from group chats they happen to share. Resolves handles → people, keeps only chats with a
 * single participant handle that maps to a known contact, then does ONE bounded newest-first scan over
 * all those chats and takes the first (newest) row seen per chat. A person on both iMessage and SMS has
 * two 1:1 chats; the later of the two wins.
 *
 * @param {object} db                 injected read handle (`prepare(sql).all()`)
 * @param {Array}  contacts           `[{ personId, name, values: string[] }]` from appdb
 * @param {number} cutoffMacSeconds   lookback floor (older messages ignored)
 * @param {number} [scanLimit]        max messages examined across all 1:1 chats
 * @returns {Map<string, { macSeconds: number, isFromMe: boolean }>} keyed by personId
 */
function readRecentMessageDirections(args) {
  return readRecentThreads(args).matched;
}

/**
 * PURE-ish (DB read only): the MOST-RECENT 1:1 Messages activity for EVERY direct thread — both the
 * ones that map to a known contact (`matched`, keyed by personId) AND the ones whose participant handle
 * isn't saved as a contact yet (`unmatched`, keyed by the raw handle string). This is the "mirror the
 * Messages inbox" reader: the unmatched threads are what let the app surface (and auto-file) a person
 * you just texted from a number that isn't on any card.
 *
 * Same scoping as {@link readRecentMessageDirections}: 1:1 chats only (a single participant handle), one
 * bounded newest-first scan, latest row per chat wins, and the later of a number's iMessage/SMS chats
 * wins. Group chats are ignored. `contacts` is only used to decide matched-vs-unmatched — an empty
 * contact list simply routes everything to `unmatched`.
 *
 * @returns {{ matched: Map<string, {macSeconds:number,isFromMe:boolean}>,
 *             unmatched: Map<string, {macSeconds:number,isFromMe:boolean}> }}
 */
function readRecentThreads({
  db,
  contacts,
  cutoffMacSeconds,
  scanLimit = DEFAULT_DIRECTIONS_SCAN_LIMIT,
  resolveName,
  ownerName,
}) {
  const matched = new Map();
  const unmatched = new Map();
  const groups = new Map();
  const rows = (sql) => db.prepare(sql).all();

  // handle ROWID → its raw address (phone/email), so an UNMATCHED 1:1 chat can still be identified by
  // the number/email we'd file it under.
  const handleString = new Map();
  for (const h of rows('SELECT ROWID AS rowid, id AS handle FROM handle')) {
    if (h && h.handle) handleString.set(Number(h.rowid), String(h.handle));
  }
  if (handleString.size === 0) return { matched, unmatched };

  const index = buildContactIndex(Array.isArray(contacts) ? contacts : []);
  const handleToPerson = resolveHandles(
    [...handleString].map(([rowid, handle]) => ({ rowid, handle })),
    index,
  );

  // Group chat_handle_join by chat so 1:1 chats (exactly one participant handle) can be told from
  // groups, and map each 1:1 chat to the person (matched) or raw handle (unmatched) it belongs to.
  const participants = new Map();
  for (const m of rows('SELECT chat_id AS chat_id, handle_id AS handle_id FROM chat_handle_join')) {
    const cid = Number(m.chat_id);
    if (!participants.has(cid)) participants.set(cid, []);
    participants.get(cid).push(Number(m.handle_id));
  }
  const chatToPerson = new Map();
  const chatToHandle = new Map();
  // GROUP chats (more than one participant handle). Kept as their own bucket because a group has no
  // single person behind it: it can't fold into `matched` (which is keyed by personId) or `unmatched`
  // (keyed by one handle), so the inbox renders it from the chat itself. Participant names travel with
  // it so an UNNAMED group — most iMessage groups have no `display_name` — can still be titled from
  // who's in it rather than showing as blank.
  const chatToGroupParticipants = new Map();
  // handle → [chatId]: the unsaved 1:1 chats behind each unmatched handle, so the first-message
  // aggregate below can be attributed back to the handle even when one number spans two chats.
  const handleToChatIds = new Map();
  const chatIds = [];
  for (const [cid, handleIds] of participants) {
    if (handleIds.length > 1) {
      chatToGroupParticipants.set(cid, handleIds);
      chatIds.push(cid);
      continue;
    }
    const handleId = handleIds[0];
    const person = handleToPerson.get(handleId);
    if (person) {
      chatToPerson.set(cid, person.personId);
      chatIds.push(cid);
    } else {
      const addr = handleString.get(handleId);
      if (!addr) continue;
      chatToHandle.set(cid, addr);
      chatIds.push(cid);
    }
  }
  if (chatIds.length === 0) return { matched, unmatched, groups };

  // Each chat's READ WATERMARK (`chat.last_read_message_timestamp`, normalized to Mac-absolute
  // SECONDS like every other date here). Secondary guard only: unlike the per-message `is_read` flag
  // it can reflect a read that happened on ANOTHER device, but in practice the Mac's watermark often
  // lags the newest inbound row even on a read thread, so it rarely rules anything out on its own.
  const lastReadByChat = new Map();
  try {
    const expr = macDateSecondsExpr('last_read_message_timestamp');
    for (const c of rows(`SELECT ROWID AS rowid, ${expr} AS last_read_seconds FROM chat`)) {
      const secs = Number(c && c.last_read_seconds);
      if (Number.isFinite(secs) && secs > 0) lastReadByChat.set(Number(c.rowid), secs);
    }
  } catch {
    // Older/newer schema without the column — degrade to the `is_read` flag alone rather than throw.
  }

  // Group identity: `guid` is the ADDRESS a reply must be sent to (AppleScript `send … to chat id
  // "iMessage;+;chat123…"`, since a group has no participant handle to target), and `display_name` is
  // the group's name when the user set one. Read only when there IS a group, and in its own try so a
  // schema surprise costs groups rather than the whole 1:1 read.
  const chatMeta = new Map();
  if (chatToGroupParticipants.size > 0) {
    try {
      for (const c of rows('SELECT ROWID AS rowid, guid AS guid, display_name AS display_name FROM chat')) {
        chatMeta.set(Number(c.rowid), { guid: c.guid || null, displayName: c.display_name || null });
      }
    } catch {
      // No guid/display_name available — groups simply can't be addressed or titled, so drop them.
      chatToGroupParticipants.clear();
    }
  }

  // One bounded, newest-first scan; the FIRST row seen per chat is that chat's latest message.
  // `unread` mirrors the Messages blue dot: the latest message is INBOUND, still flagged unread
  // (`is_read = 0`), AND newer than that chat's read watermark. A thread whose latest message is
  // outbound — or an inbound one you've already read (here or on another device) — is NOT unread, so a
  // "not-yet-replied-to but already-seen" thread doesn't show as unread.
  //
  // Only real messages count. `item_type != 0` rows are SERVICE events, not things anyone said —
  // location shares / Find My (4), group renames and participant changes (1-3) — and they arrive with
  // `is_read = 0` and `handle_id = 0` forever, because there is nothing to read. Letting one be a
  // chat's "latest message" both flags a fully-read thread as unread and jumps it up the inbox on a
  // day the person never wrote. Absent column (injected test DBs) is treated as a normal message.
  const latestByChat = new Map();
  for (const r of db.prepare(buildScanQuery(chatIds, cutoffMacSeconds, scanLimit)).all()) {
    const cid = Number(r.chat_id);
    if (latestByChat.has(cid)) continue;
    const itemType = Number(r.item_type ?? 0);
    if (Number.isFinite(itemType) && itemType !== 0) continue;
    const isFromMe = !!r.is_from_me;
    const lastRead = lastReadByChat.get(cid);
    const afterWatermark = !Number.isFinite(lastRead) || Number(r.mac_seconds) > lastRead;
    latestByChat.set(cid, {
      macSeconds: r.mac_seconds,
      isFromMe,
      unread: !isFromMe && !r.is_read && afterWatermark,
    });
  }
  for (const [cid, latest] of latestByChat) {
    const personId = chatToPerson.get(cid);
    if (personId) {
      const prev = matched.get(personId);
      if (!prev || latest.macSeconds > prev.macSeconds) matched.set(personId, latest);
      continue;
    }
    const groupHandleIds = chatToGroupParticipants.get(cid);
    if (groupHandleIds) {
      const meta = chatMeta.get(cid);
      // Unaddressable without a guid — a row the user could tap but never reply in is worse than no
      // row, so skip it rather than surface a dead end.
      if (!meta || !meta.guid) continue;
      groups.set(cid, {
        ...latest,
        chatId: cid,
        chatGuid: meta.guid,
        name: meta.displayName,
        // Saved contacts resolve to their card name; everyone else travels as their raw handle, and
        // naming those is the caller's job (it owns the macOS Contacts resolver).
        participants: groupHandleIds.map((hid) => {
          const person = handleToPerson.get(hid);
          return {
            personId: person ? person.personId : null,
            name: person ? person.name : null,
            handle: handleString.get(hid) || null,
          };
        }),
      });
      continue;
    }
    const handle = chatToHandle.get(cid);
    if (!handle) continue;
    if (!handleToChatIds.has(handle)) handleToChatIds.set(handle, []);
    handleToChatIds.get(handle).push(cid);
    const prev = unmatched.get(handle);
    if (!prev || latest.macSeconds > prev.macSeconds) unmatched.set(handle, latest);
  }

  // The TRUE first-message date per unsaved handle, unbounded by the recency cutoff, so the app can
  // tell a genuinely NEW conversation from a long relationship that merely resurfaced. A brand-new
  // contact must only be auto-filed into the "New" circle when it is actually new; a handle whose first
  // message predates the New window is an established relationship (see `ensureMessagesContact`). Only
  // the handles we're about to hand over are queried, so this stays a single bounded aggregate.
  const earliestByChat = earliestSecondsByChat(db, [...chatToHandle.keys()]);
  for (const [handle, cids] of handleToChatIds) {
    const entry = unmatched.get(handle);
    if (!entry) continue;
    let firstSeen = null;
    for (const cid of cids) {
      const secs = earliestByChat.get(cid);
      if (Number.isFinite(secs) && (firstSeen === null || secs < firstSeen)) firstSeen = secs;
    }
    if (firstSeen !== null) entry.firstSeenMacSeconds = firstSeen;
  }

  // Self-introduced names (iMessage): the chat.db counterpart of the WhatsApp producer. For unsaved
  // handles macOS Contacts can't name, scan the counterpart's recent INBOUND messages for a
  // self-introduction ("it's Dan", a "- Dan Levitan" sign-off) and attach an advisory `suggestedName`.
  // Suggestion only — never auto-filed. Gated on `resolveName` so a nameable handle is skipped (its
  // real name wins anyway, and the app ignores `suggestedName` when a name is present), which also
  // bounds the extra scan to genuinely unknown numbers. A self-intro that merely echoes the account
  // owner's own name is rejected so an unknown number can't be suggested under the user's identity.
  if (typeof resolveName === 'function' && handleToChatIds.size > 0) {
    const targets = [];
    for (const [handle, cids] of handleToChatIds) {
      const entry = unmatched.get(handle);
      if (entry && !entry.suggestedName && !resolveName(handle)) targets.push([handle, cids]);
    }
    if (targets.length > 0) {
      const textsByChat = recentInboundTextsByChat(
        db,
        targets.flatMap(([, cids]) => cids),
        cutoffMacSeconds,
      );
      const ownerLc = typeof ownerName === 'string' ? ownerName.trim().toLowerCase() : '';
      const reject = ownerLc ? (name) => String(name).trim().toLowerCase() === ownerLc : undefined;
      for (const [handle, cids] of targets) {
        const texts = [];
        for (const cid of cids) {
          const t = textsByChat.get(cid);
          if (t) texts.push(...t);
        }
        if (texts.length === 0) continue;
        const hit = detectSelfIntroNameFromThread(
          texts.map((text) => ({ text, isFromMe: false })),
          { reject },
        );
        const entry = unmatched.get(handle);
        if (hit && hit.name && entry) entry.suggestedName = hit.name;
      }
    }
  }
  return { matched, unmatched, groups };
}

/**
 * PURE-ish read: the earliest real-message mac-second per chat id, GROUP BY chat, with NO recency
 * cutoff — the relationship's true first-contact date. Service rows (`item_type != 0`: Find My,
 * renames) are excluded so a location-share can't masquerade as the first message. Returns an empty
 * map on any error or empty input; a missing `firstSeen` simply means "treat as possibly new".
 * @returns {Map<number, number>} chatId → earliest mac_seconds
 */
function earliestSecondsByChat(db, chatIds) {
  const out = new Map();
  if (!Array.isArray(chatIds) || chatIds.length === 0) return out;
  const idList = chatIds.map((c) => Number(c)).filter(Number.isFinite).join(',');
  if (!idList) return out;
  const dateSecs = macDateSecondsExpr('m.date');
  // `item_type` is absent on injected test DBs; `COALESCE(...,0)=0` keeps those rows (they're normal
  // messages) while excluding real service events on a live store.
  const sql = `
SELECT cmj.chat_id AS chat_id, MIN(${dateSecs}) AS first_mac_seconds
FROM chat_message_join cmj
JOIN message m ON m.ROWID = cmj.message_id
WHERE cmj.chat_id IN (${idList})
  AND COALESCE(m.item_type, 0) = 0
GROUP BY cmj.chat_id`;
  try {
    for (const r of db.prepare(sql).all()) {
      const cid = Number(r.chat_id);
      const secs = Number(r.first_mac_seconds);
      if (Number.isFinite(cid) && Number.isFinite(secs)) out.set(cid, secs);
    }
  } catch {
    // Older/newer schema (missing item_type on a live store, or a join surprise) — degrade to no
    // first-seen data rather than throwing; callers treat absence as "possibly new".
  }
  return out;
}

/** How many recent INBOUND messages per unsaved chat we scan for a self-introduction (mirror of the
 * WhatsApp scan). Bounded so a long thread can't turn the inbox refresh into a full scan. */
const SELF_INTRO_SCAN_PER_CHAT = 25;

/**
 * Recent INBOUND, decoded message texts per unsaved chat id, newest-first, capped per chat — the
 * chat.db counterpart of the WhatsApp inbound-text scan. Reuses the shared bounded scan query, then
 * keeps only inbound (`is_from_me = 0`) real messages (`item_type = 0`) with decodable text (attachment
 * placeholders stripped, exactly as the thread reader does). Empty map on any error/empty input
 * (degrade to "no suggestion", never throw). Used ONLY to suggest a self-introduced name for a thread
 * macOS Contacts couldn't name.
 * @returns {Map<number, string[]>} chatId → inbound texts, newest first
 */
function recentInboundTextsByChat(db, chatIds, cutoffMacSeconds, perChat = SELF_INTRO_SCAN_PER_CHAT) {
  const out = new Map();
  if (!Array.isArray(chatIds) || chatIds.length === 0) return out;
  const ids = chatIds.map((c) => Number(c)).filter(Number.isFinite);
  if (ids.length === 0) return out;
  const cap = Math.max(1, Math.min(200, Number(perChat) || SELF_INTRO_SCAN_PER_CHAT));
  // Bound the overall scan by (target chats × per-chat cap), with a ceiling; the exact per-chat cap is
  // then applied in JS so one busy thread can't crowd the others out of the newest-first window.
  const scanLimit = Math.min(ids.length * cap, DEFAULT_DIRECTIONS_SCAN_LIMIT);
  try {
    for (const r of db.prepare(buildScanQuery(ids, cutoffMacSeconds, scanLimit)).all()) {
      if (r.is_from_me) continue;
      const itemType = Number(r.item_type ?? 0);
      if (Number.isFinite(itemType) && itemType !== 0) continue;
      const text = stripAttachmentPlaceholders(decodeAttributedBody(r.attributed_body, r.text));
      if (!text) continue;
      const cid = Number(r.chat_id);
      const list = out.get(cid);
      if (list) {
        if (list.length < cap) list.push(text);
      } else {
        out.set(cid, [text]);
      }
    }
  } catch {
    // Schema drift / locked read — degrade to no self-intro data rather than throwing.
  }
  return out;
}

/**
 * Fetch the latest-message DIRECTION for the user's contacts from macOS Messages (chat.db), so the
 * Today unified inbox can order conversations by REAL recency (not the phone-imported `lastContactAt`,
 * which on desktop is only as fresh as the last sync) and flag "they messaged last".
 *
 * Bounded + read-only; opens chat.db read-only when no `db` is injected and always closes what it
 * opened. Best-effort: any read error yields an empty, `available:false` envelope so the caller simply
 * falls back to its existing recency anchor.
 *
 * WhatsApp is merged in when a store is reachable (see {@link mergeWhatsAppDirections}), so the stream
 * is a genuinely unified inbox and a WhatsApp-only conversation is surfaced rather than dropped. Each
 * returned row carries the `channel` its newest message arrived on, letting a reply default to the
 * medium actually last used instead of assuming SMS.
 *
 * @param {object}  opts
 * @param {string}  [opts.dbPath]           chat.db path (opened read-only when no `db` injected)
 * @param {object}  [opts.db]               injected chat.db read handle (tests / reuse)
 * @param {string}  [opts.whatsappDbPath]   WhatsApp store path (opened read-only when no `waDb`)
 * @param {object}  [opts.waDb]             injected WhatsApp read handle (tests / reuse)
 * @param {boolean} [opts.whatsappAvailable] pass false to skip WhatsApp entirely (desktop's FDA probe)
 * @param {Array}   opts.contacts           `[{ personId, name, values: string[] }]` from appdb
 * @param {number}  [opts.lookbackDays]     lookback floor override
 * @param {number}  [opts.scanLimit]        scan cap override
 * @param {Date}    [opts.now]              clock injection for the lookback cutoff
 * @param {object}  [opts.contactResolver]  injected `{ resolve(handle, type) }` (tests); defaults to
 *                                          the cached macOS Contacts resolver
 * @returns {{ available: boolean,
 *            directions: Array<{ personId: string, lastMessageAt: number, isFromMe: boolean,
 *                                unread: boolean, channel: 'messages'|'whatsapp' }>,
 *            unmatched: Array<{ handle: string, name: string|null, lastMessageAt: number,
 *                               isFromMe: boolean, unread: boolean, channel: 'messages'|'whatsapp' }> }}
 */
function getRecentDirections(opts) {
  const {
    dbPath,
    db: injectedDb,
    whatsappDbPath,
    waDb,
    whatsappAvailable,
    contacts,
    lookbackDays = DEFAULT_THREAD_LOOKBACK_DAYS,
    scanLimit = DEFAULT_DIRECTIONS_SCAN_LIMIT,
    now = new Date(),
    contactResolver,
    ownerName,
  } = opts || {};

  if (!Array.isArray(contacts) || contacts.length === 0) {
    return { available: true, directions: [], unmatched: [] };
  }

  const db = injectedDb || (dbPath ? openReadonly(dbPath) : null);
  if (!db) return { available: false, directions: [], unmatched: [] };
  const ownsDb = !injectedDb && db;
  try {
    const cutoff = dateToMacSeconds(new Date(now.getTime() - lookbackDays * 86_400_000));
    // macOS Contacts resolver, hoisted so it can also GATE the iMessage self-intro scan below: a handle
    // Contacts can name is skipped (its real name wins), so only genuinely unknown numbers are scanned.
    const resolver = contactResolver || getCachedContactResolver();
    const resolveName = resolver
      ? (handle) => {
          const r = resolver.resolve(handle, isEmail(handle) ? HANDLE_EMAIL : HANDLE_PHONE);
          return r && r.displayName ? r.displayName : null;
        }
      : undefined;
    const { matched, unmatched, groups } = readRecentThreads({
      db,
      contacts,
      cutoffMacSeconds: cutoff,
      scanLimit,
      resolveName,
      ownerName,
    });
    const directions = [];
    for (const [personId, latest] of matched) {
      directions.push({
        personId,
        lastMessageAt: macAbsoluteToDate(latest.macSeconds).getTime(),
        isFromMe: latest.isFromMe,
        unread: !!latest.unread,
        channel: CHANNEL_MESSAGES,
      });
    }
    // EVERY recent 1:1 thread whose number/email isn't on any card yet — including the ones macOS
    // Contacts can't name. This reader mirrors the Messages inbox, so an unknown number the user can
    // see in Messages must be visible (and countable) in Today too; withholding it here is what made
    // those threads invisible to Dunbar entirely.
    //
    // `name` is therefore ADVISORY, not a filter: it's the signal the app uses to decide whether a
    // thread may be AUTO-FILED as a contact (a Contacts-named handle is a real person whose card was
    // deleted or never synced; a nameless one is usually a business / toll-free / robocall sender that
    // must not land in the "New" circle). Null simply means "show it, don't file it".
    const unmatchedThreads = [];
    for (const [handle, latest] of unmatched) {
      const name = resolveName ? resolveName(handle) : null;
      unmatchedThreads.push({
        handle,
        name,
        // Advisory self-introduced name for an unknown number that introduced itself in a message
        // (attached by `readRecentThreads` for handles Contacts couldn't name; null otherwise). The app
        // only uses it when `name` is null, so a real Contacts name always wins.
        suggestedName: latest.suggestedName ?? null,
        // `inContacts` means macOS Contacts (an existing SOURCE) can name this handle — a real person
        // whose card was deleted or never synced into Dunbar. It is deliberately the resolver's verdict
        // ALONE: a WhatsApp profile name (merged in below) must NOT set it, since being nameable on
        // WhatsApp does not mean the number is in your address book.
        inContacts: name != null,
        lastMessageAt: macAbsoluteToDate(latest.macSeconds).getTime(),
        firstMessageAt: Number.isFinite(latest.firstSeenMacSeconds)
          ? macAbsoluteToDate(latest.firstSeenMacSeconds).getTime()
          : undefined,
        isFromMe: latest.isFromMe,
        unread: !!latest.unread,
        channel: CHANNEL_MESSAGES,
      });
    }
    return mergeWhatsAppDirections({
      messages: { available: true, directions, unmatched: unmatchedThreads },
      imessageGroups: groups,
      resolveName,
      whatsappDbPath,
      waDb,
      whatsappAvailable,
      contacts,
      cutoffMacSeconds: cutoff,
      ownerName,
    });
  } finally {
    if (ownsDb && typeof db.close === 'function') db.close();
  }
}

/** Channel tags on a direction, so the app can route a reply to the medium last actually used. */
const CHANNEL_MESSAGES = 'messages';
const CHANNEL_WHATSAPP = 'whatsapp';

/** How many participant names to name explicitly before falling back to "& N others". */
const GROUP_TITLE_NAMES = 2;

/**
 * Title an UNNAMED group from who's in it — "Alice, Bob & 3 others" — the way Messages does. Most
 * iMessage groups have no `display_name` (39 of 44 in the live store), so without this they'd render
 * blank. Prefers the names of saved contacts and macOS Contacts matches, and falls back to the raw
 * handle for anyone still unnamed so the row is never empty. PURE.
 *
 * @param {Array<{name: string|null, handle: string|null}>} participants
 * @param {(handle: string) => string|null} [resolveName] optional macOS Contacts lookup
 */
function groupTitleFromParticipants(participants, resolveName) {
  const names = [];
  for (const p of participants || []) {
    const name = p.name || (resolveName && p.handle ? resolveName(p.handle) : null) || p.handle;
    if (name) names.push(String(name));
  }
  if (names.length === 0) return 'Group message';
  // Shortest-first would read oddly; keep chat.db's own participant order for stability across polls.
  const shown = names.slice(0, GROUP_TITLE_NAMES);
  const rest = names.length - shown.length;
  if (rest <= 0) return shown.join(names.length === 2 ? ' & ' : ', ');
  return `${shown.join(', ')} & ${rest} other${rest === 1 ? '' : 's'}`;
}

/**
 * Fold Messages + WhatsApp GROUP threads into one list for the Today inbox's group tier — ALL recent
 * groups, read and unread, each carrying its true `unread` flag.
 *
 * We used to keep only unread groups (to avoid burying the inbox under the ~85 recent groups both apps
 * hold), but that hid every group you'd already read — so a group conversation vanished from the inbox
 * the moment you opened it. Now recent groups behave like 1:1 rows: they're recency-ordered and window-
 * trimmed by the caller (TodayStream's CONVERSATION_WINDOW_MS), the inbox's "Unread" filter tab gives
 * the clean unread-only view, and each group carries its own `unread` flag so it dots only when it
 * genuinely has something unread.
 *
 * Read state never inflates a badge: the desktop Dock/nav badge (lib/inboxUnread.js) counts the 1:1
 * `directions` + `unmatched` tiers only, and the app's inbox count filters on the per-row `unread`
 * flag — so a read group contributes a row but not a count.
 *
 * @param {Map} imessageGroups  from `readRecentThreads` (keyed by chat ROWID)
 * @param {Map} whatsappGroups  from `readRecentWhatsAppGroups` (keyed by group JID)
 * @param {(handle: string) => string|null} [resolveName] macOS Contacts lookup for untitled groups
 */
function mergeGroupThreads(imessageGroups, whatsappGroups, resolveName) {
  const out = [];
  for (const g of (imessageGroups || new Map()).values()) {
    out.push({
      // `chatGuid` is both the identity and the reply ADDRESS (AppleScript `send … to chat id`).
      id: g.chatGuid,
      // chat.db ROWID — the in-app reader loads the group thread by this (guid isn't a reader key).
      chatId: g.chatId,
      channel: CHANNEL_MESSAGES,
      name: g.name || groupTitleFromParticipants(g.participants, resolveName),
      // True when the user named the group; a derived title is not a real name and callers may want
      // to render it differently (and must never write it anywhere as the group's name).
      named: !!g.name,
      participantCount: Array.isArray(g.participants) ? g.participants.length : 0,
      lastMessageAt: macAbsoluteToDate(g.macSeconds).getTime(),
      isFromMe: g.isFromMe,
      unread: !!g.unread,
      snippet: g.snippet || '',
    });
  }
  for (const g of (whatsappGroups || new Map()).values()) {
    out.push({
      // The JID identifies the group, but WhatsApp offers no way to ADDRESS a send by it — a reply has
      // to be routed by the group's name, which is why an unnamed WhatsApp group can't be replied to.
      id: g.jid,
      channel: CHANNEL_WHATSAPP,
      name: g.name || 'Group message',
      named: !!g.name,
      participantCount: 0, // not read: WhatsApp group membership needs a separate join, unused here
      lastMessageAt: macAbsoluteToDate(g.macSeconds).getTime(),
      isFromMe: g.isFromMe,
      unread: !!g.unread,
      snippet: g.snippet || '',
    });
  }
  return out.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

/** PURE: the smaller of two possibly-undefined numbers; undefined only when BOTH are. */
function minDefined(a, b) {
  const av = Number.isFinite(a) ? a : undefined;
  const bv = Number.isFinite(b) ? b : undefined;
  if (av === undefined) return bv;
  if (bv === undefined) return av;
  return Math.min(av, bv);
}

/**
 * Fold WhatsApp's recent per-thread state into an iMessage directions envelope, producing ONE unified
 * inbox — which is what the Today stream presents ("Unified inbox for Messages and WhatsApp"). Without
 * this, a WhatsApp-only conversation never appears in the stream at all, and a person you last spoke
 * to on WhatsApp sorts by their stale imported anchor.
 *
 * Merge rules, per person / per handle:
 *   * `lastMessageAt` + `isFromMe` + `channel` come from whichever channel's latest message is NEWER —
 *     the row shows, and sorts by, the genuinely most recent thing that happened.
 *   * `unread` is the OR of both channels. An unread WhatsApp message still deserves the dot even when
 *     a more recent iMessage in the same card has been read, exactly as both apps' own badges behave.
 *
 * Unsaved handles are deduped by phone match key before merging, because the two sources spell the same
 * number differently — chat.db yields the raw handle ("+16176530757") while a WhatsApp JID yields bare
 * digits ("16176530757"). Keyed naively, one stranger would render as TWO unsaved rows and be counted
 * twice in the badge. The chat.db spelling wins as the display/filing handle when both are present
 * (it's already E.164), and a WhatsApp-only handle is promoted to "+digits".
 *
 * Best-effort by design: WhatsApp gated off, missing, or unreadable returns the Messages envelope
 * untouched rather than failing the whole read. Always closes any handle it opened.
 */
function mergeWhatsAppDirections({
  messages,
  imessageGroups,
  resolveName,
  whatsappDbPath,
  waDb,
  whatsappAvailable,
  contacts,
  cutoffMacSeconds,
  ownerName,
}) {
  // Groups from chat.db stand on their own even when WhatsApp is unavailable, so build that tier first
  // and attach it to every return path below.
  const withGroups = (envelope, whatsappGroups) => ({
    ...envelope,
    groups: mergeGroupThreads(imessageGroups, whatsappGroups, resolveName),
  });
  if (whatsappAvailable === false) return withGroups(messages, null);
  let db = waDb || null;
  let ownsDb = false;
  try {
    if (!db) {
      // `canRead` needs a probe query — it prepares whatever it's given, so omitting one always
      // reports false. Probing the session table also rules out schema drift before we scan.
      if (!whatsappDbPath || !canRead(whatsappDbPath, 'SELECT 1 FROM ZWACHATSESSION LIMIT 1')) {
        return withGroups(messages, null);
      }
      db = openReadonly(whatsappDbPath);
      ownsDb = true;
    }
    const { matched, unmatched } = readRecentWhatsAppThreads({
      db,
      contacts,
      cutoffMacSeconds,
      ownerName,
    });
    const whatsappGroups = readRecentWhatsAppGroups({ db, cutoffMacSeconds });
    if (matched.size === 0 && unmatched.size === 0) return withGroups(messages, whatsappGroups);

    // ── Known contacts ──
    const byPerson = new Map(messages.directions.map((d) => [d.personId, d]));
    for (const [personId, wa] of matched) {
      const waAt = macAbsoluteToDate(wa.macSeconds).getTime();
      const prev = byPerson.get(personId);
      if (!prev) {
        byPerson.set(personId, {
          personId,
          lastMessageAt: waAt,
          isFromMe: wa.isFromMe,
          unread: !!wa.unread,
          channel: CHANNEL_WHATSAPP,
        });
        continue;
      }
      const waIsNewer = waAt > prev.lastMessageAt;
      byPerson.set(personId, {
        personId,
        lastMessageAt: waIsNewer ? waAt : prev.lastMessageAt,
        isFromMe: waIsNewer ? wa.isFromMe : prev.isFromMe,
        unread: prev.unread || !!wa.unread,
        channel: waIsNewer ? CHANNEL_WHATSAPP : prev.channel,
      });
    }

    // ── Unsaved handles, deduped across the two spellings of the same number ──
    const byKey = new Map();
    const keyFor = (handle) => (isEmail(handle) ? `e:${handle.toLowerCase()}` : `p:${phoneMatchKey(handle)}`);
    for (const t of messages.unmatched) byKey.set(keyFor(t.handle), t);
    for (const [phone, wa] of unmatched) {
      const key = keyFor(phone);
      const waAt = macAbsoluteToDate(wa.macSeconds).getTime();
      const waFirstAt = Number.isFinite(wa.firstSeenMacSeconds)
        ? macAbsoluteToDate(wa.firstSeenMacSeconds).getTime()
        : undefined;
      // Address-book membership is the Contacts resolver's verdict on the NUMBER, never the WhatsApp
      // profile name — so a WhatsApp-only acquaintance is not treated as an existing saved contact.
      const waInContacts = typeof resolveName === 'function' && resolveName(`+${phone}`) != null;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, {
          handle: `+${phone}`,
          name: wa.name,
          // A self-introduced name from the thread (see `readRecentWhatsAppThreads`). Advisory ONLY —
          // the app SUGGESTS it and never auto-files, so it is kept distinct from `name`.
          suggestedName: wa.suggestedName || null,
          inContacts: waInContacts,
          lastMessageAt: waAt,
          firstMessageAt: waFirstAt,
          isFromMe: wa.isFromMe,
          unread: !!wa.unread,
          channel: CHANNEL_WHATSAPP,
        });
        continue;
      }
      const waIsNewer = waAt > prev.lastMessageAt;
      byKey.set(key, {
        handle: prev.handle, // chat.db spelling already E.164; keep it stable as the filing handle
        name: prev.name || wa.name, // either source naming them is enough to allow auto-filing
        // Either channel's self-intro is enough to suggest; an authoritative `name` on either side
        // makes the suggestion moot (the app only reads `suggestedName` when `name` is null).
        suggestedName: prev.suggestedName || wa.suggestedName || null,
        inContacts: !!prev.inContacts || waInContacts,
        lastMessageAt: waIsNewer ? waAt : prev.lastMessageAt,
        // Earliest across BOTH channels — the relationship is as old as its oldest message anywhere.
        firstMessageAt: minDefined(prev.firstMessageAt, waFirstAt),
        isFromMe: waIsNewer ? wa.isFromMe : prev.isFromMe,
        unread: prev.unread || !!wa.unread,
        channel: waIsNewer ? CHANNEL_WHATSAPP : prev.channel,
      });
    }

    return withGroups(
      {
        available: true,
        directions: [...byPerson.values()],
        unmatched: [...byKey.values()],
      },
      whatsappGroups,
    );
  } catch {
    // A missing/renamed WhatsApp store, a schema drift, or a locked read must not cost the user their
    // Messages inbox — degrade to iMessage-only (chat.db groups included, they're already read).
    return withGroups(messages, null);
  } finally {
    if (ownsDb && db && typeof db.close === 'function') db.close();
  }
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
    // Opening a KNOWN WhatsApp GROUP directly (from the Today inbox) — read that group's whole thread
    // by its session JID instead of by a contact's membership. Mutually exclusive with `chatId`
    // (which is the iMessage-group / 1:1 reader key); when set there is no iMessage side.
    whatsappGroupJid,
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
    // Return the page with its `_imageRefs` still un-encoded, plus a non-enumerable
    // `runAttachmentEnrichment()` to encode them later. Only {@link getThreadAsync} sets this, so it
    // can transcode the page's HEICs in parallel first; every other caller gets the encoded page.
    deferAttachmentEnrichment = false,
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
    if (whatsappAvailable && (contact || whatsappGroupJid)) {
      try {
        if (!waDb && whatsappDbPath) {
          waDb = openReadonly(whatsappDbPath);
          ownsWaDb = true;
        }
        if (waDb) {
          const wa = readWhatsAppThread({
            db: waDb,
            contactValues: contact ? contact.values : [],
            groupJids: whatsappGroupJid ? [whatsappGroupJid] : undefined,
            cutoffMacSeconds: cutoff,
            scanLimit,
            beforeMacSeconds: cursor,
            // WhatsApp media paths are relative to the store's container, so derive the root from the
            // DB path the caller gave us rather than assuming the default install location.
            ...(whatsappDbPath
              ? { mediaRoot: path.join(path.dirname(whatsappDbPath), WHATSAPP_MEDIA_SUBDIR) }
              : {}),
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
    const enrichOpts = {
      readFile: readAttachmentFile,
      statSync: statAttachmentFile,
      maxBytes: maxAttachmentBytes,
      transcodeToJpeg: transcodeAttachment,
    };
    if (!deferAttachmentEnrichment) enrichPageAttachments(page, enrichOpts);

    const hasMore = hasOlder || messagesCapped || whatsappCapped;
    const nextCursor = hasMore && page.length > 0 ? page[0].macSeconds : null;

    const result = {
      items: page,
      nextCursor,
      hasMore,
      whatsappAvailable: waOk,
      whatsappGroupsAvailable: waOk && waGroupsOk,
      focusId,
    };
    // Hand the un-run enrichment back so `getThreadAsync` can prewarm before running it. Defined
    // non-enumerably: it holds functions, and this result gets structured-cloned across IPC.
    if (deferAttachmentEnrichment) {
      Object.defineProperty(result, 'runAttachmentEnrichment', {
        value: () => enrichPageAttachments(page, enrichOpts),
        enumerable: false,
      });
    }
    return result;
  } finally {
    if (ownsDb && typeof db.close === 'function') db.close();
    if (ownsWaDb && waDb && typeof waDb.close === 'function') waDb.close();
  }
}

/**
 * {@link getCombinedThread} with the page's HEIC photos transcoded IN PARALLEL rather than one at a
 * time. Same arguments, same result.
 *
 * On a warm cache this does the same work as the synchronous reader. The win is a thread whose
 * photos haven't been converted yet: serially that's ~281ms per photo with the caller's event loop
 * blocked throughout (2252ms for a real 8-photo page), versus 534ms here — and because only the
 * `sips` subprocesses are awaited, the desktop main process stays free to answer other IPC while
 * they run. The DB scan and the encoding itself stay synchronous, so the reader's logic is unchanged.
 *
 * Prefer this anywhere that can await (the desktop's `messages-thread` handler already can);
 * `getCombinedThread` remains the synchronous entry point.
 */
async function getCombinedThreadAsync(opts = {}) {
  const result = getCombinedThread({ ...opts, deferAttachmentEnrichment: true });
  const enrich = result.runAttachmentEnrichment;
  if (typeof enrich !== 'function') return result;
  // A caller that injected its own transcoder (the unit tests) must not be prewarmed — that would
  // spawn the real `sips` behind its back.
  if (!opts.transcodeAttachment) {
    try {
      // `maxBytes` has to match what the deferred enrichment will pass, or its lookups miss.
      await prewarmHeicTranscodes(result.items, {
        maxBytes: opts.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
      });
    } catch {
      /* prewarm is an optimization — the enrichment below still transcodes anything it missed */
    }
  }
  enrich();
  return result;
}

module.exports = {
  getCombinedThread,
  getCombinedThreadAsync,
  getRecentDirections,
  mergeWhatsAppDirections,
  mergeGroupThreads,
  groupTitleFromParticipants,
  CHANNEL_MESSAGES,
  CHANNEL_WHATSAPP,
  readRecentMessageDirections,
  readRecentThreads,
  recentInboundTextsByChat,
  DEFAULT_DIRECTIONS_SCAN_LIMIT,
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
  transcodeHeicToJpegCached,
  transcodeHeicToJpegAsync,
  prewarmHeicTranscodes,
  configureAttachmentCache,
  pruneAttachmentCache,
  encodeImageAttachment,
  encodeVideoAttachment,
  enrichPageAttachments,
  DEFAULT_THREAD_LOOKBACK_DAYS,
  DEFAULT_THREAD_SCAN_LIMIT,
  DEFAULT_THREAD_LIMIT,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  URL_BALLOON_BUNDLE_ID,
  RICH_LINK_MIN_BYTES,
  RICH_LINK_MIN_HERO_EDGE_PX,
};
