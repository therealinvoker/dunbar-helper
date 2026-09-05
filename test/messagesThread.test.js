'use strict';

// Unit tests for the combined Messages + WhatsApp thread reader. No real DB / better-sqlite3: fake
// `db` (chat.db) and `waDb` (WhatsApp) handles are injected, so this runs under plain `node --test`.
// The fakes honor the chat/session IN(...) lists, the recency cursor (`< N`), newest-first order, and
// the LIMIT, so the reader's bounded scan + merge + window + zero-in are exercised end-to-end.
//
// Run:  node --test test/messagesThread.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getCombinedThread,
  mergeThreadItems,
  windowThreadItems,
  resolveMessagesChatIds,
  buildChatMeta,
  buildMessagesSenderIndex,
  imageAttachmentMime,
  sniffImageMime,
  decodeImageSize,
  buildAttachmentQuery,
  readImageAttachmentRefs,
  transcodeHeicToJpeg,
  transcodeHeicToJpegCached,
  transcodeHeicToJpegAsync,
  prewarmHeicTranscodes,
  encodeImageAttachment,
  enrichPageAttachments,
  contactCardAttachment,
  readContactCardRefs,
  stripAttachmentPlaceholders,
  URL_BALLOON_BUNDLE_ID,
} = require('../src/sources/messagesThread');

// --- real-shaped image header fixtures (magic bytes + intrinsic size), built by hand so the sniffer
// and the dimension decoder are exercised against the same byte layouts the real files use. No image
// library, no disk: every fixture is a few dozen bytes.
const u16be = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};

/** 8-byte PNG signature + the IHDR chunk carrying width/height as big-endian u32s. */
function pngFixture(width, height) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); // IHDR payload length
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/** SOI + a JFIF APP0 segment (so the scanner must WALK a segment) + an SOF0 frame header. */
function jpegFixture(width, height) {
  const app0Payload = Buffer.alloc(14);
  app0Payload.write('JFIF\u0000', 0, 'latin1');
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0]), u16be(app0Payload.length + 2), app0Payload]);
  const sofPayload = Buffer.alloc(9);
  sofPayload[0] = 8; // sample precision
  sofPayload.writeUInt16BE(height, 1);
  sofPayload.writeUInt16BE(width, 3);
  sofPayload[5] = 3; // component count
  const sof = Buffer.concat([Buffer.from([0xff, 0xc0]), u16be(sofPayload.length + 2), sofPayload]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(8)]);
}

/** 'GIF89a' + the logical screen descriptor's little-endian u16 width/height. */
function gifFixture(width, height) {
  const b = Buffer.alloc(16);
  b.write('GIF89a', 0, 'latin1');
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}

/** A RIFF/WEBP container with a VP8X chunk (canvas size as 24-bit LE "minus one" values). */
function webpFixture(width, height) {
  const b = Buffer.alloc(32);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(24, 4);
  b.write('WEBP', 8, 'latin1');
  b.write('VP8X', 12, 'latin1');
  b.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  b[24] = w & 0xff;
  b[25] = (w >> 8) & 0xff;
  b[26] = (w >> 16) & 0xff;
  b[27] = h & 0xff;
  b[28] = (h >> 8) & 0xff;
  b[29] = (h >> 16) & 0xff;
  return b;
}

/** An ISO-BMFF 'ftyp' box with the `heic` brand (what an iPhone-shot link image looks like). */
function heicFixture() {
  const b = Buffer.alloc(24);
  b.writeUInt32BE(24, 0);
  b.write('ftypheic', 4, 'latin1');
  return b;
}

/** A Windows ICO header (00 00 01 00) — i.e. a site favicon, which must never become a hero image. */
function icoFixture() {
  const b = Buffer.alloc(22);
  b.writeUInt16LE(0, 0); // reserved
  b.writeUInt16LE(1, 2); // type: icon
  b.writeUInt16LE(1, 4); // one image
  b[6] = 16;
  b[7] = 16;
  return b;
}

/** A rich-link attachment row exactly as chat.db stores it: opaque UTI, NULL mime, payload filename. */
function richLinkRow(over = {}) {
  return {
    message_id: 700,
    filename: '~/Library/Messages/Attachments/ab/12/GUID/preview.pluginPayloadAttachment',
    mime: null,
    uti: 'dyn.age81a5dzq7y066dbtf0g82peqf4hk2pdrb00n5xy',
    transfer_name: 'A1B2C3D4.pluginPayloadAttachment',
    total_bytes: 64_000,
    hide_attachment: 1,
    balloon_bundle_id: URL_BALLOON_BUNDLE_ID,
    ...over,
  };
}

const CONTACT = { personId: 'p-alice', name: 'Alice', values: ['+16045551234'] };
// The full app contact list, so a group message from Bob resolves to his name (not his raw handle).
const CONTACTS = [
  CONTACT,
  { personId: 'p-bob', name: 'Bob', values: ['+16045559999'] },
];

// --- fake chat.db ---
// Alice has a 1:1 chat (100) AND is in a group chat (200, "Weekend Trip") with Bob + a non-contact.
const HANDLE_ROWS = [
  { rowid: 1, handle: '+1 (604) 555-1234' }, // Alice (odd format → matched by last-10)
  { rowid: 2, handle: '+16045559999' }, // Bob
  { rowid: 3, handle: '+15558887777' }, // a non-contact group member
];
const MEMBERSHIP_ROWS = [
  { chat_id: 100, handle_id: 1 }, // 1:1 with Alice
  { chat_id: 200, handle_id: 1 }, // group: Alice
  { chat_id: 200, handle_id: 2 }, // group: Bob
  { chat_id: 200, handle_id: 3 }, // group: non-contact
];
const CHAT_ROWS = [
  { rowid: 100, display_name: null }, // 1:1 chats are unnamed
  { rowid: 200, display_name: 'Weekend Trip' },
];
const MESSAGE_ROWS = [
  { chat_id: 100, rowid: 10, text: 'coffee?', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 1050 },
  { chat_id: 100, rowid: 11, text: 'sure!', attributed_body: null, handle_id: 0, is_from_me: 1, mac_seconds: 1250 },
  { chat_id: 200, rowid: 12, text: 'who is driving?', attributed_body: null, handle_id: 2, is_from_me: 0, mac_seconds: 1350 }, // Bob (contact)
  { chat_id: 200, rowid: 13, text: 'I can drive', attributed_body: null, handle_id: 3, is_from_me: 0, mac_seconds: 1450 }, // non-contact
  { chat_id: 200, rowid: 14, text: 'thanks!', attributed_body: null, handle_id: 0, is_from_me: 1, mac_seconds: 1550 }, // me
];

function makeFakeChatDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            const inList = sql.match(/chat_id IN \(([^)]*)\)/);
            const ids = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = MESSAGE_ROWS.filter((r) => ids.includes(r.chat_id)).map((r) => ({ ...r }));
            if (before) rows = rows.filter((r) => r.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return MEMBERSHIP_ROWS.map((r) => ({ ...r }));
          if (sql.includes('FROM handle')) return HANDLE_ROWS.map((r) => ({ ...r }));
          if (sql.includes('FROM chat')) return CHAT_ROWS.map((r) => ({ ...r }));
          return [];
        },
      };
    },
  };
}

// --- fake WhatsApp store ---
const WA_SESSIONS = [{ pk: 1, jid: '16045551234@s.whatsapp.net' }];
const WA_MESSAGES = [
  { rowid: 20, session: 1, text: 'wa: running late', message_type: 0, is_from_me: 0, mac_seconds: 1150 },
];

function makeFakeWaDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('FROM ZWACHATSESSION')) return WA_SESSIONS.map((r) => ({ ...r }));
          if (sql.includes('FROM ZWAMESSAGE')) {
            const inList = sql.match(/ZCHATSESSION IN \(([^)]*)\)/);
            const pks = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = WA_MESSAGES.filter((r) => pks.includes(r.session)).map((r) => ({
              rowid: r.rowid,
              text: r.text,
              message_type: r.message_type,
              is_from_me: r.is_from_me,
              mac_seconds: r.mac_seconds,
            }));
            if (before) rows = rows.filter((r) => r.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          return [];
        },
      };
    },
  };
}

test('mergeThreadItems sorts ascending, de-dupes on id, and tie-breaks deterministically', () => {
  const a = [
    { id: 'messages:2', source: 'messages', messageRowId: 2, macSeconds: 200 },
    { id: 'messages:1', source: 'messages', messageRowId: 1, macSeconds: 100 },
  ];
  const b = [
    { id: 'whatsapp:9', source: 'whatsapp', messageRowId: 9, macSeconds: 100 }, // ties with messages:1
    { id: 'messages:1', source: 'messages', messageRowId: 1, macSeconds: 100 }, // duplicate id
  ];

  const merged = mergeThreadItems(a, b);

  // Ascending by time; the 100-second tie orders 'messages' before 'whatsapp'; the dup is dropped.
  assert.deepEqual(merged.map((i) => i.id), ['messages:1', 'whatsapp:9', 'messages:2']);
});

test('windowThreadItems returns the most-recent tail by default', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: `messages:${i}`,
    source: 'messages',
    messageRowId: i,
    macSeconds: i,
  }));

  const { page, focusId, hasOlder } = windowThreadItems(items, { limit: 3 });

  assert.deepEqual(page.map((i) => i.messageRowId), [7, 8, 9]);
  assert.equal(focusId, null);
  assert.equal(hasOlder, true);
});

test('windowThreadItems zeroes in on the focus message with context and reports its id', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: `messages:${i}`,
    source: 'messages',
    messageRowId: i,
    macSeconds: i,
  }));

  const { page, focusId, hasOlder } = windowThreadItems(items, {
    limit: 4,
    aroundMessageRowId: 5,
    aroundSource: 'messages',
  });

  // limit 4, one item (floor(4/4)) of context below the focus (row 5) → window rows [3,4,5,6].
  assert.deepEqual(page.map((i) => i.messageRowId), [3, 4, 5, 6]);
  assert.equal(focusId, 'messages:5');
  assert.equal(hasOlder, true);
});

test('resolveMessagesChatIds returns every chat the person is in (1:1 + group), honoring an explicit chatId', () => {
  const viaHandles = resolveMessagesChatIds(makeFakeChatDb(), CONTACT);
  const explicit = resolveMessagesChatIds(makeFakeChatDb(), CONTACT, 777);

  assert.deepEqual(viaHandles, [100, 200]); // the 1:1 chat AND the group Alice participates in
  assert.deepEqual(explicit, [777]); // the clicked chat wins verbatim
});

test('buildChatMeta flags multi-participant chats as groups (with name) and 1:1 chats as not', () => {
  const meta = buildChatMeta(MEMBERSHIP_ROWS, CHAT_ROWS);

  assert.deepEqual(meta.get(100), { isGroup: false, chatName: null });
  assert.deepEqual(meta.get(200), { isGroup: true, chatName: 'Weekend Trip' });
});

test('buildMessagesSenderIndex names known contacts and falls back to the raw handle otherwise', () => {
  const index = buildMessagesSenderIndex(HANDLE_ROWS, CONTACTS);

  assert.equal(index.get(1), 'Alice');
  assert.equal(index.get(2), 'Bob');
  assert.equal(index.get(3), '+15558887777'); // non-contact → raw handle
});

test('getCombinedThread merges Messages (1:1 + group) + WhatsApp into one ascending timeline', () => {
  const result = getCombinedThread({
    db: makeFakeChatDb(),
    waDb: makeFakeWaDb(),
    whatsappAvailable: true,
    contact: CONTACT,
    contacts: CONTACTS,
  });

  // msg@1050, wa@1150, 1:1 msg@1250, then the group thread @1350/1450/1550 — all by time, newest last.
  assert.deepEqual(result.items.map((i) => i.id), [
    'messages:10',
    'whatsapp:20',
    'messages:11',
    'messages:12',
    'messages:13',
    'messages:14',
  ]);

  const byId = new Map(result.items.map((i) => [i.id, i]));
  // 1:1 rows carry no group metadata.
  assert.equal(byId.get('messages:10').isGroup, false);
  assert.equal(byId.get('messages:10').senderName, null);
  // Group rows carry the group name + attributed sender (contact name, else raw handle).
  assert.equal(byId.get('messages:12').isGroup, true);
  assert.equal(byId.get('messages:12').chatName, 'Weekend Trip');
  assert.equal(byId.get('messages:12').senderName, 'Bob');
  assert.equal(byId.get('messages:13').senderName, '+15558887777'); // non-contact fallback
  assert.equal(byId.get('messages:14').isFromMe, true);
  assert.equal(byId.get('messages:14').senderName, null); // the user's own group message
  assert.equal(result.whatsappAvailable, true);
  assert.equal(result.focusId, null);
});

test('getCombinedThread shows Messages only (never errors) when WhatsApp is unavailable', () => {
  const result = getCombinedThread({
    db: makeFakeChatDb(),
    whatsappAvailable: false, // no WhatsApp handle / store
    contact: CONTACT,
    contacts: CONTACTS,
  });

  assert.deepEqual(result.items.map((i) => i.id), [
    'messages:10',
    'messages:11',
    'messages:12',
    'messages:13',
    'messages:14',
  ]);
  assert.equal(result.whatsappAvailable, false);
});

test('getCombinedThread degrades to Messages only when the WhatsApp read throws', () => {
  const throwingWaDb = {
    prepare() {
      throw new Error('WhatsApp store locked');
    },
  };

  const result = getCombinedThread({
    db: makeFakeChatDb(),
    waDb: throwingWaDb,
    whatsappAvailable: true,
    contact: CONTACT,
    contacts: CONTACTS,
  });

  assert.ok(result.items.every((i) => i.source === 'messages'));
  assert.equal(result.whatsappAvailable, false);
});

test('getCombinedThread zeroes in on a deep-linked 1:1 message and returns its focusId', () => {
  const result = getCombinedThread({
    db: makeFakeChatDb(),
    waDb: makeFakeWaDb(),
    whatsappAvailable: true,
    contact: CONTACT,
    contacts: CONTACTS,
    chatId: 100,
    aroundMessageRowId: 11,
    aroundMacSeconds: 1250,
  });

  assert.equal(result.focusId, 'messages:11');
  // The clicked message is present in the returned window, alongside earlier context.
  const ids = result.items.map((i) => i.id);
  assert.ok(ids.includes('messages:11'), 'focus message included');
  assert.ok(ids.includes('whatsapp:20'), 'older WhatsApp context included');
});

test('getCombinedThread zeroes in on a deep-linked GROUP message (clicked search hit)', () => {
  const result = getCombinedThread({
    db: makeFakeChatDb(),
    waDb: makeFakeWaDb(),
    whatsappAvailable: true,
    contact: CONTACT,
    contacts: CONTACTS,
    chatId: 200, // the exact clicked group chat
    aroundMessageRowId: 13,
    aroundMacSeconds: 1450,
  });

  assert.equal(result.focusId, 'messages:13');
  const focus = result.items.find((i) => i.id === 'messages:13');
  assert.ok(focus, 'focus message included');
  assert.equal(focus.isGroup, true);
  assert.equal(focus.chatName, 'Weekend Trip');
  assert.equal(focus.senderName, '+15558887777');
});

// ── inline image attachments ──────────────────────────────────────────────────────────────────

test('imageAttachmentMime resolves web-renderable images (mime / uti / extension) directly', () => {
  assert.deepEqual(imageAttachmentMime({ mime: 'image/jpeg' }), { mime: 'image/jpeg' });
  assert.deepEqual(imageAttachmentMime({ mime: 'image/jpg' }), { mime: 'image/jpeg' }); // normalized
  assert.deepEqual(imageAttachmentMime({ mime: 'image/png' }), { mime: 'image/png' });
  assert.deepEqual(imageAttachmentMime({ uti: 'public.png' }), { mime: 'image/png' });
  assert.deepEqual(imageAttachmentMime({ uti: 'com.compuserve.gif' }), { mime: 'image/gif' });
  assert.deepEqual(imageAttachmentMime({ filename: '~/x/IMG_1.WEBP' }), { mime: 'image/webp' });
  assert.deepEqual(imageAttachmentMime({ transfer_name: 'sunset.JPG' }), { mime: 'image/jpeg' });
  // Non-images are ignored.
  assert.equal(imageAttachmentMime({ mime: 'video/mp4' }), null);
  assert.equal(imageAttachmentMime({}), null);
});

test('imageAttachmentMime flags HEIC/HEIF (iPhone default) for JPEG transcoding, by mime / uti / name', () => {
  // The renderer can't display HEIC, so it's reported as post-transcode image/jpeg with transcode:true.
  assert.deepEqual(imageAttachmentMime({ mime: 'image/heic', uti: 'public.heic' }), {
    mime: 'image/jpeg',
    transcode: true,
  });
  assert.deepEqual(imageAttachmentMime({ uti: 'public.heif' }), { mime: 'image/jpeg', transcode: true });
  assert.deepEqual(imageAttachmentMime({ uti: 'public.heics' }), { mime: 'image/jpeg', transcode: true });
  assert.deepEqual(imageAttachmentMime({ transfer_name: 'IMG_2043.HEIC' }), {
    mime: 'image/jpeg',
    transcode: true,
  });
  assert.deepEqual(imageAttachmentMime({ filename: '~/x/photo.heif' }), {
    mime: 'image/jpeg',
    transcode: true,
  });
});

test('transcodeHeicToJpeg runs sips → JPEG bytes, size-caps, cleans up, and fails soft', () => {
  const calls = [];
  const removed = [];
  const jpeg = Buffer.from('JPEGBYTES');

  const buf = transcodeHeicToJpeg('/x/IMG.HEIC', {
    execFile: (bin, args) => calls.push({ bin, args }),
    statSync: () => ({ size: jpeg.length }),
    readFile: () => jpeg,
    rm: (p) => removed.push(p),
  });

  assert.deepEqual(buf, jpeg);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'sips');
  assert.ok(calls[0].args.includes('jpeg'), 'requests a jpeg re-encode');
  assert.ok(calls[0].args.includes('-Z'), 'downscales the longest edge');
  assert.equal(removed.length, 1, 'the temp file is always cleaned up');

  // Oversized JPEG output → skipped (null), but the temp file is still cleaned up.
  const removed2 = [];
  const big = transcodeHeicToJpeg('/x/IMG.HEIC', {
    execFile: () => {},
    statSync: () => ({ size: 10 * 1024 * 1024 }),
    readFile: () => Buffer.from('X'),
    rm: (p) => removed2.push(p),
    maxBytes: 3 * 1024 * 1024,
  });
  assert.equal(big, null);
  assert.equal(removed2.length, 1);

  // sips unavailable / conversion throws → null, never throws.
  const failed = transcodeHeicToJpeg('/x/IMG.HEIC', {
    execFile: () => {
      throw new Error('sips: command not found');
    },
    statSync: () => ({ size: 1 }),
    readFile: () => Buffer.from('X'),
    rm: () => {},
  });
  assert.equal(failed, null);
});

test('transcodeHeicToJpegCached spawns sips once per source, re-transcodes when the file changes', () => {
  const jpeg = Buffer.from('JPEGBYTES');
  let spawns = 0;
  const cache = new Map();
  // Fake the DISK tier so the test never touches a real cache directory — with the real one a
  // leftover file from a previous run would serve the first call and make `spawns` 0 here.
  const disk = new Map();
  // `sips` is a ~356ms subprocess and a photo thread needs one per HEIC, so these tiers are what keep
  // re-opening a conversation off the main process. Source identity is (mtime, size).
  const opts = (mtimeMs, size, store = disk) => ({
    cache,
    execFile: () => {
      spawns += 1;
    },
    statSync: (p) => (p === '/x/IMG.HEIC' ? { mtimeMs, size } : { size: jpeg.length }),
    readFile: () => jpeg,
    rm: () => {},
    readCacheFile: (f) => {
      if (!store.has(f)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return store.get(f);
    },
    writeCacheFile: (f, buf) => store.set(f, buf),
    rename: (from, to) => {
      store.set(to, store.get(from));
      store.delete(from);
    },
    mkdir: () => {},
  });

  assert.deepEqual(transcodeHeicToJpegCached('/x/IMG.HEIC', opts(100, 9)), jpeg);
  assert.equal(spawns, 1);

  // Same file identity → served from the memo, NO second subprocess.
  assert.deepEqual(transcodeHeicToJpegCached('/x/IMG.HEIC', opts(100, 9)), jpeg);
  assert.equal(spawns, 1, 're-opening the same photo must not respawn sips');

  // RESTART: memory tier is gone but the disk tier is warm, so a cold boot re-opening the same
  // conversation still doesn't spawn sips. This is the case that cost 1797ms of main's boot.
  cache.clear();
  assert.deepEqual(transcodeHeicToJpegCached('/x/IMG.HEIC', opts(100, 9)), jpeg);
  assert.equal(spawns, 1, 'a warm disk cache must survive losing the in-memory tier');

  // Edited/replaced file (new mtime) → re-transcoded rather than serving stale pixels.
  assert.deepEqual(transcodeHeicToJpegCached('/x/IMG.HEIC', opts(200, 9)), jpeg);
  assert.equal(spawns, 2);

  // A truncated/empty cache file (crash mid-write) is ignored rather than served as a valid photo.
  cache.clear();
  const corrupt = new Map();
  for (const [k] of disk) corrupt.set(k, Buffer.alloc(0));
  assert.deepEqual(transcodeHeicToJpegCached('/x/IMG.HEIC', opts(100, 9, corrupt)), jpeg);
  assert.equal(spawns, 3, 'an empty cache entry must fall through to a real transcode');

  // A failed transcode is NOT cached, so the next open retries it.
  let failedSpawns = 0;
  const failing = {
    cache,
    execFile: () => {
      failedSpawns += 1;
      throw new Error('sips: command not found');
    },
    statSync: () => ({ mtimeMs: 300, size: 9 }),
    readFile: () => jpeg,
    rm: () => {},
    readCacheFile: () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    writeCacheFile: () => {},
    rename: () => {},
    mkdir: () => {},
  };
  assert.equal(transcodeHeicToJpegCached('/y/OTHER.HEIC', failing), null);
  assert.equal(transcodeHeicToJpegCached('/y/OTHER.HEIC', failing), null);
  assert.equal(failedSpawns, 2, 'a failure is retried, never cached');
});

test('transcodeHeicToJpegAsync returns the JPEG bytes, and null when sips fails', async () => {
  const jpeg = Buffer.from('ASYNCJPEG');
  const seams = {
    statSync: () => ({ size: jpeg.length }),
    readFile: () => jpeg,
    rm: () => {},
  };

  const ok = await transcodeHeicToJpegAsync('/x/IMG.HEIC', {
    ...seams,
    execFile: (_bin, _args, _o, done) => done(null),
  });
  assert.deepEqual(ok, jpeg);

  // A failing subprocess drops the photo rather than rejecting — the row still renders its text.
  const failed = await transcodeHeicToJpegAsync('/x/IMG.HEIC', {
    ...seams,
    execFile: (_bin, _args, _o, done) => done(new Error('sips: command not found')),
  });
  assert.equal(failed, null);
});

test('prewarmHeicTranscodes converts a page of HEICs CONCURRENTLY and leaves the sync path cache hits', async () => {
  const jpeg = Buffer.from('PREWARMED');
  const cache = new Map();
  const disk = new Map();
  let inFlight = 0;
  let peakInFlight = 0;
  let spawns = 0;

  // The whole point of the prewarm is overlapping the `sips` subprocesses, so hold each one open
  // until the next tick and record how many ran at once.
  const seams = {
    cache,
    execFile: (_bin, _args, _o, done) => {
      spawns += 1;
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      setImmediate(() => {
        inFlight -= 1;
        done(null);
      });
    },
    statSync: (p) => (p.endsWith('.HEIC') ? { mtimeMs: 100, size: 9 } : { size: jpeg.length }),
    readFile: () => jpeg,
    rm: () => {},
    existsSync: (f) => disk.has(f),
    readCacheFile: (f) => {
      if (!disk.has(f)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return disk.get(f);
    },
    writeCacheFile: (f, buf) => disk.set(f, buf),
    rename: (from, to) => {
      disk.set(to, disk.get(from));
      disk.delete(from);
    },
    mkdir: () => {},
  };

  const page = [
    { id: 'a', _imageRefs: [{ path: '/x/1.HEIC', mime: 'image/jpeg', transcode: true }] },
    { id: 'b', _imageRefs: [{ path: '/x/2.HEIC', mime: 'image/jpeg', transcode: true }] },
    { id: 'c', _imageRefs: [{ path: '/x/3.HEIC', mime: 'image/jpeg', transcode: true }] },
    // Already-renderable JPEG needs no transcode, and the same photo twice is ONE conversion.
    { id: 'd', _imageRefs: [{ path: '/x/plain.jpg', mime: 'image/jpeg' }] },
    { id: 'e', _imageRefs: [{ path: '/x/1.HEIC', mime: 'image/jpeg', transcode: true }] },
    { id: 'f', text: 'no attachments' },
  ];

  assert.equal(await prewarmHeicTranscodes(page, seams), 3);
  assert.equal(spawns, 3, 'one spawn per DISTINCT HEIC, and never for an already-renderable image');
  assert.ok(peakInFlight > 1, `expected overlapping sips runs, saw peak ${peakInFlight}`);

  // The payoff: enrichment now finds every photo in cache and spawns nothing.
  let syncSpawns = 0;
  const encoded = encodeImageAttachment(
    { path: '/x/1.HEIC', mime: 'image/jpeg', transcode: true },
    {
      readFile: () => jpeg,
      statSync: seams.statSync,
      transcodeToJpeg: (p, o) =>
        transcodeHeicToJpegCached(p, {
          ...seams,
          ...o,
          execFile: () => {
            syncSpawns += 1;
          },
        }),
    },
  );
  assert.equal(encoded.url, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
  assert.equal(syncSpawns, 0, 'a prewarmed photo must not respawn sips during enrichment');

  // A second prewarm of the same page is free — everything is already cached.
  assert.equal(await prewarmHeicTranscodes(page, seams), 0);
  assert.equal(spawns, 3);

  // RESTART: memory tier gone, disk tier warm → still nothing to do.
  cache.clear();
  assert.equal(await prewarmHeicTranscodes(page, seams), 0);
  assert.equal(spawns, 3, 'a warm disk cache must survive losing the in-memory tier');
});

test('prewarmHeicTranscodes caps concurrency and never throws on a bad photo', async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  const page = Array.from({ length: 12 }, (_, i) => ({
    id: `m${i}`,
    _imageRefs: [{ path: `/x/${i}.HEIC`, mime: 'image/jpeg', transcode: true }],
  }));

  const stored = await prewarmHeicTranscodes(page, {
    cache: new Map(),
    concurrency: 3,
    existsSync: () => false,
    statSync: () => ({ mtimeMs: 1, size: 9 }),
    // Every conversion fails: the page must still resolve, with nothing cached.
    transcode: () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      return new Promise((resolve) =>
        setImmediate(() => {
          inFlight -= 1;
          resolve(null);
        }),
      );
    },
  });

  assert.equal(stored, 0, 'a failed transcode is never cached, so the sync path retries it');
  assert.ok(peakInFlight <= 3, `concurrency cap breached: peak ${peakInFlight}`);
});

test('encodeImageAttachment transcodes a HEIC ref to a data:image/jpeg URI, and falls back to null', () => {
  const jpeg = Buffer.from('TRANSCODED');
  const transcodeToJpeg = () => jpeg;

  const ok = encodeImageAttachment(
    { path: '/x/IMG.HEIC', mime: 'image/jpeg', transcode: true },
    { transcodeToJpeg },
  );
  assert.equal(ok.url, `data:image/jpeg;base64,${jpeg.toString('base64')}`);

  // Transcode failure (sips unavailable / bad photo) → the image is dropped, never throws.
  const dropped = encodeImageAttachment(
    { path: '/x/IMG.HEIC', mime: 'image/jpeg', transcode: true },
    { transcodeToJpeg: () => null },
  );
  assert.equal(dropped, null);
});

test('enrichPageAttachments transcodes a HEIC ref on the paged window via the injected seam', () => {
  const jpeg = Buffer.from('HEICJPEG');
  const page = [
    { id: 'messages:1', text: '', _imageRefs: [{ path: '/x/IMG.HEIC', mime: 'image/jpeg', transcode: true }] },
  ];

  enrichPageAttachments(page, { transcodeToJpeg: () => jpeg });

  assert.equal(page[0].attachments.length, 1);
  assert.equal(page[0].attachments[0].url, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
  assert.equal(page[0]._imageRefs, undefined);
});

test('readImageAttachmentRefs keeps only renderable images and never throws on a DB without the tables', () => {
  const db = {
    prepare(sql) {
      assert.ok(sql.includes('message_attachment_join'), 'queries the attachment join');
      return {
        all: () => [
          { message_id: 91, filename: '~/Library/Messages/Attachments/a/pic.png', mime: 'image/png', uti: null, transfer_name: 'pic.png' },
          { message_id: 91, filename: '/tmp/clip.mov', mime: 'video/quicktime', uti: 'com.apple.quicktime-movie', transfer_name: 'clip.mov' }, // not an image
          { message_id: 92, filename: '/tmp/photo.jpg', mime: 'image/jpeg', uti: null, transfer_name: 'photo.jpg' },
        ],
      };
    },
  };

  const refs = readImageAttachmentRefs(db, [91, 92, 91]); // duplicate id is de-duped

  assert.equal(refs.get(91).length, 1); // the .mov is dropped
  assert.equal(refs.get(91)[0].mime, 'image/png');
  assert.ok(refs.get(91)[0].path.endsWith('/pic.png'));
  assert.equal(refs.get(92)[0].mime, 'image/jpeg');

  // A handle whose attachment tables are missing degrades to an empty map (never throws).
  const throwingDb = { prepare() { throw new Error('no such table: attachment'); } };
  assert.equal(readImageAttachmentRefs(throwingDb, [1]).size, 0);
  assert.equal(readImageAttachmentRefs(db, []).size, 0); // no ids → no query
});

test('encodeImageAttachment builds a data: URI, skips oversized files, and swallows read errors', () => {
  const readFile = () => Buffer.from('PNGDATA');
  const statSync = () => ({ size: 7 });

  const ok = encodeImageAttachment({ path: '/x/pic.png', mime: 'image/png' }, { readFile, statSync });
  assert.equal(ok.url, `data:image/png;base64,${Buffer.from('PNGDATA').toString('base64')}`);

  // Oversized → skipped (null), leaving the row to render as text only.
  const big = encodeImageAttachment(
    { path: '/x/huge.jpg', mime: 'image/jpeg' },
    { readFile, statSync: () => ({ size: 10 * 1024 * 1024 }), maxBytes: 3 * 1024 * 1024 },
  );
  assert.equal(big, null);

  // A missing/purged file → null, never throws.
  const missing = encodeImageAttachment(
    { path: '/x/gone.png', mime: 'image/png' },
    { readFile: () => { throw new Error('ENOENT'); }, statSync: () => ({ size: 5 }) },
  );
  assert.equal(missing, null);
});

test('enrichPageAttachments encodes paged items in place and strips the internal refs', () => {
  const page = [
    { id: 'messages:1', text: 'hi' }, // no images
    { id: 'messages:2', text: '', _imageRefs: [{ path: '/x/pic.png', mime: 'image/png' }] },
  ];

  enrichPageAttachments(page, { readFile: () => Buffer.from('IMG'), statSync: () => ({ size: 3 }) });

  assert.equal(page[0].attachments, undefined);
  assert.equal(page[0]._imageRefs, undefined);
  assert.equal(page[1].attachments.length, 1);
  assert.equal(page[1].attachments[0].url, `data:image/png;base64,${Buffer.from('IMG').toString('base64')}`);
  assert.equal(page[1]._imageRefs, undefined, 'internal refs never leak to the UI');
});

test('getCombinedThread surfaces a media-only photo message with an inline data: URI (end to end)', () => {
  // A 1:1 chat (300) whose ONLY message (rowid 30) is a photo with NO text — previously skipped.
  const MSG = { chat_id: 300, rowid: 30, text: '', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 1600 };
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) return [{ ...MSG }];
          if (sql.includes('chat_handle_join')) return [{ chat_id: 300, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          if (sql.includes('FROM chat')) return [{ rowid: 300, display_name: null }];
          if (sql.includes('message_attachment_join')) {
            return [{ message_id: 30, filename: '~/Attachments/sky.png', mime: 'image/png', uti: null, transfer_name: 'sky.png' }];
          }
          return [];
        },
      };
    },
  };

  const result = getCombinedThread({
    db,
    whatsappAvailable: false,
    contact: CONTACT,
    contacts: CONTACTS,
    readAttachmentFile: () => Buffer.from('SKYPIXELS'),
    statAttachmentFile: () => ({ size: 9 }),
  });

  assert.equal(result.items.length, 1, 'the photo-only message is kept, not skipped');
  const photo = result.items[0];
  assert.equal(photo.id, 'messages:30');
  assert.equal(photo.text, ''); // media-only → empty text preserved
  assert.equal(photo.attachments.length, 1);
  assert.equal(photo.attachments[0].url, `data:image/png;base64,${Buffer.from('SKYPIXELS').toString('base64')}`);
  assert.equal(photo._imageRefs, undefined);
});

test('getCombinedThread renders a HEIC photo message by transcoding it to JPEG (end to end)', () => {
  // A 1:1 chat (400) whose only message (rowid 40) is a HEIC photo — previously a blank bubble.
  const MSG = { chat_id: 400, rowid: 40, text: '', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 1700 };
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) return [{ ...MSG }];
          if (sql.includes('chat_handle_join')) return [{ chat_id: 400, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          if (sql.includes('FROM chat')) return [{ rowid: 400, display_name: null }];
          if (sql.includes('message_attachment_join')) {
            return [{ message_id: 40, filename: '~/Attachments/IMG_9.HEIC', mime: 'image/heic', uti: 'public.heic', transfer_name: 'IMG_9.HEIC' }];
          }
          return [];
        },
      };
    },
  };

  const jpeg = Buffer.from('HEICtoJPEG');
  const result = getCombinedThread({
    db,
    whatsappAvailable: false,
    contact: CONTACT,
    contacts: CONTACTS,
    // Inject the transcoder so no real `sips` runs; the direct-read seams are unused for a HEIC ref.
    transcodeAttachment: () => jpeg,
  });

  assert.equal(result.items.length, 1, 'the HEIC photo message is kept, not skipped');
  const photo = result.items[0];
  assert.equal(photo.id, 'messages:40');
  assert.equal(photo.attachments.length, 1);
  assert.equal(photo.attachments[0].url, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
});

// --- rich-link (URL balloon) preview images: magic-byte sniffing + hero selection ---
// Messages caches a link's preview image on THIS Mac but files it as an opaque payload (NULL mime,
// per-machine dynamic UTI, `.pluginPayloadAttachment` name), so it can only be identified by its bytes.
// Nothing here touches the network — that is the whole point of sourcing the image locally.

test('sniffImageMime identifies each renderable format from its magic bytes', () => {
  assert.deepEqual(sniffImageMime(pngFixture(1200, 630)), { mime: 'image/png' });
  assert.deepEqual(sniffImageMime(jpegFixture(1200, 630)), { mime: 'image/jpeg' });
  assert.deepEqual(sniffImageMime(gifFixture(48, 48)), { mime: 'image/gif' });
  assert.deepEqual(sniffImageMime(webpFixture(800, 400)), { mime: 'image/webp' });
  // HEIC can't render in Chromium → routed to the SAME sips transcode a HEIC photo uses.
  assert.deepEqual(sniffImageMime(heicFixture()), { mime: 'image/jpeg', transcode: true });
});

test('sniffImageMime rejects favicons, non-images and unusable buffers', () => {
  assert.equal(sniffImageMime(icoFixture()), null, 'an ICO is a favicon, never a preview image');
  assert.equal(sniffImageMime(Buffer.from('<html><head><title>x</title></head>')), null);
  // An ISO-BMFF box that is NOT a HEIF brand (e.g. a video preview) is not an image.
  const mp4 = Buffer.alloc(24);
  mp4.writeUInt32BE(24, 0);
  mp4.write('ftypisom', 4, 'latin1');
  assert.equal(sniffImageMime(mp4), null);
  assert.equal(sniffImageMime(Buffer.alloc(4)), null, 'too short to classify');
  assert.equal(sniffImageMime(null), null);
  assert.equal(sniffImageMime(undefined), null);
});

test('decodeImageSize reads intrinsic pixel dimensions from PNG / JPEG / GIF / WebP headers', () => {
  assert.deepEqual(decodeImageSize(pngFixture(1200, 630), 'image/png'), { width: 1200, height: 630 });
  assert.deepEqual(decodeImageSize(jpegFixture(1024, 512), 'image/jpeg'), { width: 1024, height: 512 });
  assert.deepEqual(decodeImageSize(gifFixture(320, 240), 'image/gif'), { width: 320, height: 240 });
  assert.deepEqual(decodeImageSize(webpFixture(800, 400), 'image/webp'), { width: 800, height: 400 });
});

test('decodeImageSize degrades to null (never throws) when the header is unreadable', () => {
  assert.equal(decodeImageSize(pngFixture(10, 10).subarray(0, 14), 'image/png'), null, 'truncated');
  assert.equal(decodeImageSize(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'), null, 'no frame header');
  assert.equal(decodeImageSize(pngFixture(10, 10), 'image/heic'), null, 'unsupported mime');
  assert.equal(decodeImageSize(null, 'image/png'), null);
  // A PNG whose IHDR marker is corrupt must not be trusted into bogus dimensions.
  const badPng = pngFixture(5, 5);
  badPng.write('XXXX', 12, 'latin1');
  assert.equal(decodeImageSize(badPng, 'image/png'), null);
});

test('imageAttachmentMime defers ONLY rich-link payloads to byte sniffing', () => {
  // A URL-balloon payload: no metadata can classify it → sniff at read time.
  assert.deepEqual(imageAttachmentMime(richLinkRow()), { sniff: true });

  // Every OTHER balloon plugin writes `.pluginPayloadAttachment` files too. Their internals must NOT
  // start surfacing as chat images, so they stay unclassified.
  const findMy =
    'com.apple.messages.MSMessageExtensionBalloonPlugin:0000000000:com.apple.findmy.FindMyMessagesApp';
  assert.equal(imageAttachmentMime(richLinkRow({ balloon_bundle_id: findMy })), null);
  assert.equal(imageAttachmentMime(richLinkRow({ balloon_bundle_id: null })), null, 'a plain message');
  assert.equal(imageAttachmentMime(richLinkRow({ balloon_bundle_id: '' })), null);

  // A rich-link row that DOES declare a usable type keeps the cheap metadata path (no sniff needed).
  assert.deepEqual(imageAttachmentMime(richLinkRow({ mime: 'image/png' })), { mime: 'image/png' });
  assert.deepEqual(imageAttachmentMime(richLinkRow({ uti: 'public.heic' })), {
    mime: 'image/jpeg',
    transcode: true,
  });
});

test('buildAttachmentQuery joins message for the balloon id and selects the size/hidden columns', () => {
  const sql = buildAttachmentQuery([1, 2]);
  assert.ok(sql.includes('JOIN message m ON m.ROWID = maj.message_id'), 'joins message');
  assert.ok(sql.includes('balloon_bundle_id'), 'carries the balloon id that scopes sniffing');
  assert.ok(sql.includes('total_bytes'), 'carries the cheap size used to rank the hero image');
  assert.ok(sql.includes('hide_attachment'));
  assert.ok(sql.includes('IN (1,2)'));
});

test('readImageAttachmentRefs ranks a link payload largest-first and drops icon-sized ones', () => {
  const db = {
    prepare: () => ({
      all: () => [
        // The favicon (small) arrives FIRST, as it often does in row order.
        richLinkRow({ filename: '~/A/favicon.pluginPayloadAttachment', total_bytes: 40_000 }),
        richLinkRow({ filename: '~/A/hero.pluginPayloadAttachment', total_bytes: 180_000 }),
        // Below the byte floor → never even considered (no file is opened for it).
        richLinkRow({ filename: '~/A/pixel.pluginPayloadAttachment', total_bytes: 120 }),
      ],
    }),
  };

  const refs = readImageAttachmentRefs(db, [700]);

  const paths = refs.get(700).map((r) => r.path);
  assert.equal(paths.length, 2, 'the sub-1KB payload is dropped on metadata alone');
  assert.ok(paths[0].endsWith('/hero.pluginPayloadAttachment'), 'largest payload is tried first');
  assert.ok(paths[1].endsWith('/favicon.pluginPayloadAttachment'));
  assert.ok(refs.get(700)[0].sniff && refs.get(700)[0].richLink);
  assert.equal(refs.get(700)[0].mime, undefined, 'the type is unknown until the bytes are read');
});

test('readImageAttachmentRefs leaves real photo order alone (only link payloads are re-ranked)', () => {
  const db = {
    prepare: () => ({
      all: () => [
        { message_id: 800, filename: '~/A/first.jpg', mime: 'image/jpeg', uti: null, transfer_name: 'first.jpg', total_bytes: 90 },
        { message_id: 800, filename: '~/A/second.jpg', mime: 'image/jpeg', uti: null, transfer_name: 'second.jpg', total_bytes: 900_000 },
      ],
    }),
  };

  const refs = readImageAttachmentRefs(db, [800]);

  assert.ok(refs.get(800)[0].path.endsWith('/first.jpg'), 'photos keep the order they were sent in');
  assert.equal(refs.get(800).length, 2, 'and a small photo is never size-filtered');
});

test('encodeImageAttachment sniffs a rich-link payload into a data: URI with intrinsic dimensions', () => {
  const png = pngFixture(1200, 630);

  const ok = encodeImageAttachment(
    { path: '/x/preview.pluginPayloadAttachment', sniff: true, richLink: true },
    { readFile: () => png, statSync: () => ({ size: png.length }) },
  );

  assert.equal(ok.url, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal(ok.width, 1200, 'the wide OG aspect ratio is reported to the UI');
  assert.equal(ok.height, 630);
});

test('encodeImageAttachment drops a rich-link payload that is a favicon, an icon-sized image or not an image', () => {
  const enc = (buf) =>
    encodeImageAttachment(
      { path: '/x/p.pluginPayloadAttachment', sniff: true, richLink: true },
      { readFile: () => buf, statSync: () => ({ size: buf.length }) },
    );

  assert.equal(enc(icoFixture()), null, 'an ICO favicon');
  assert.equal(enc(Buffer.from('<!doctype html><html><head></head>')), null, 'an HTML scrap');
  // A real PNG, but only 32x32 — the site's icon rendered as a PNG rather than an ICO.
  assert.equal(enc(pngFixture(32, 32)), null, 'sub-64px longest edge → an icon, not a preview');
  // The same 32x32 PNG as an ordinary PHOTO attachment is still shown: the floor is link-only.
  const photo = encodeImageAttachment(
    { path: '/x/tiny.png', mime: 'image/png' },
    { readFile: () => pngFixture(32, 32), statSync: () => ({ size: 33 }) },
  );
  assert.ok(photo && photo.width === 32, 'a genuinely tiny photo is never dropped');
});

test('encodeImageAttachment routes a HEIC rich-link payload through the shared sips transcode', () => {
  const jpeg = jpegFixture(900, 600);
  const calls = [];

  const ok = encodeImageAttachment(
    { path: '/x/preview.pluginPayloadAttachment', sniff: true, richLink: true },
    {
      readFile: () => heicFixture(),
      statSync: () => ({ size: 24 }),
      transcodeToJpeg: (p) => {
        calls.push(p);
        return jpeg;
      },
    },
  );

  assert.deepEqual(calls, ['/x/preview.pluginPayloadAttachment'], 'transcoded from the path');
  assert.equal(ok.url, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
  assert.deepEqual([ok.width, ok.height], [900, 600], 'dimensions come off the resulting JPEG');
});

test('encodeImageAttachment reports intrinsic dimensions for ordinary photos too', () => {
  // Regression: dimensions were never returned, so EVERY image fell back to the fixed-height frame.
  const jpeg = jpegFixture(3024, 4032);
  const ok = encodeImageAttachment(
    { path: '/x/IMG.JPG', mime: 'image/jpeg' },
    { readFile: () => jpeg, statSync: () => ({ size: jpeg.length }) },
  );
  assert.deepEqual([ok.width, ok.height], [3024, 4032]);

  // An image whose header can't be parsed still renders — just without the size hints.
  const opaque = encodeImageAttachment(
    { path: '/x/odd.png', mime: 'image/png' },
    { readFile: () => Buffer.from('NOTAREALPNGHEADER'), statSync: () => ({ size: 17 }) },
  );
  assert.ok(opaque && opaque.url.startsWith('data:image/png;base64,'));
  assert.equal(opaque.width, undefined);
  assert.equal(opaque.height, undefined);
});

test('enrichPageAttachments keeps ONE hero per link and never opens the remaining payloads', () => {
  const hero = pngFixture(1200, 630);
  const read = [];
  const page = [
    {
      id: 'messages:700',
      text: 'https://example.com/article',
      _imageRefs: [
        { path: '/x/hero.pluginPayloadAttachment', sniff: true, richLink: true },
        { path: '/x/favicon.pluginPayloadAttachment', sniff: true, richLink: true },
      ],
    },
  ];

  enrichPageAttachments(page, {
    readFile: (p) => {
      read.push(p);
      return hero;
    },
    statSync: () => ({ size: hero.length }),
  });

  assert.equal(page[0].attachments.length, 1, 'the favicon never renders beside the hero');
  assert.deepEqual([page[0].attachments[0].width, page[0].attachments[0].height], [1200, 630]);
  assert.deepEqual(read, ['/x/hero.pluginPayloadAttachment'], 'and its file is never even read');
  assert.equal(page[0]._imageRefs, undefined);
});

test('enrichPageAttachments falls through to the next payload when the largest is not an image', () => {
  const hero = jpegFixture(600, 400);
  const page = [
    {
      id: 'messages:701',
      text: 'https://example.com',
      _imageRefs: [
        { path: '/x/meta.pluginPayloadAttachment', sniff: true, richLink: true },
        { path: '/x/hero.pluginPayloadAttachment', sniff: true, richLink: true },
      ],
    },
  ];

  enrichPageAttachments(page, {
    readFile: (p) => (p.includes('meta') ? Buffer.from('<html><head></head></html>') : hero),
    statSync: () => ({ size: 64 }),
  });

  assert.equal(page[0].attachments.length, 1);
  assert.equal(page[0].attachments[0].url, `data:image/jpeg;base64,${hero.toString('base64')}`);
});

test('enrichPageAttachments still renders EVERY image of a multi-photo message', () => {
  const png = pngFixture(100, 100);
  const page = [
    {
      id: 'messages:702',
      text: '',
      _imageRefs: [
        { path: '/x/a.png', mime: 'image/png' },
        { path: '/x/b.png', mime: 'image/png' },
        { path: '/x/c.png', mime: 'image/png' },
      ],
    },
  ];

  enrichPageAttachments(page, { readFile: () => png, statSync: () => ({ size: png.length }) });

  assert.equal(page[0].attachments.length, 3, 'the one-hero rule is scoped to link payloads');
});

test('getCombinedThread renders a rich-link message with its locally-cached preview (end to end)', () => {
  // A 1:1 chat (500) whose only message (rowid 50) is a shared link: its body is the URL, and Messages
  // has cached the preview image + a favicon as opaque `.pluginPayloadAttachment` payloads.
  const MSG = { chat_id: 500, rowid: 50, text: 'https://example.com/piece', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 1800 };
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) return [{ ...MSG }];
          if (sql.includes('chat_handle_join')) return [{ chat_id: 500, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          if (sql.includes('FROM chat')) return [{ rowid: 500, display_name: null }];
          if (sql.includes('message_attachment_join')) {
            return [
              richLinkRow({ message_id: 50, filename: '~/A/icon.pluginPayloadAttachment', total_bytes: 3_000 }),
              richLinkRow({ message_id: 50, filename: '~/A/hero.pluginPayloadAttachment', total_bytes: 150_000 }),
            ];
          }
          return [];
        },
      };
    },
  };

  const hero = jpegFixture(1200, 630);
  const result = getCombinedThread({
    db,
    whatsappAvailable: false,
    contact: CONTACT,
    contacts: CONTACTS,
    readAttachmentFile: () => hero,
    statAttachmentFile: () => ({ size: hero.length }),
  });

  assert.equal(result.items.length, 1);
  const link = result.items[0];
  assert.equal(link.text, 'https://example.com/piece', 'the URL is still the message body');
  assert.equal(link.attachments.length, 1, 'exactly one hero image');
  assert.equal(link.attachments[0].url, `data:image/jpeg;base64,${hero.toString('base64')}`);
  assert.deepEqual([link.attachments[0].width, link.attachments[0].height], [1200, 630]);
});

test('getCombinedThread leaves a rich-link message text-only when its payloads are purged', () => {
  // iCloud offloads attachment files; the DB rows remain. The bubble must still render its URL.
  const MSG = { chat_id: 600, rowid: 60, text: 'https://example.com/gone', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 1900 };
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) return [{ ...MSG }];
          if (sql.includes('chat_handle_join')) return [{ chat_id: 600, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          if (sql.includes('FROM chat')) return [{ rowid: 600, display_name: null }];
          if (sql.includes('message_attachment_join')) return [richLinkRow({ message_id: 60 })];
          return [];
        },
      };
    },
  };

  const result = getCombinedThread({
    db,
    whatsappAvailable: false,
    contact: CONTACT,
    contacts: CONTACTS,
    statAttachmentFile: () => {
      throw new Error('ENOENT');
    },
  });

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].text, 'https://example.com/gone');
  assert.equal(result.items[0].attachments, undefined, 'no image, but never an error');
});

// --- shared CONTACT CARDS (.vcf) ------------------------------------------------------------------
// A friend sharing someone's contact card used to render as an EMPTY bubble: Messages stores such a
// message with no text of its own, only the U+FFFC position marker where the attachment sits, and that
// one invisible character was enough to look like text and draw a bubble around nothing.

test('the attachment placeholder is not text — an attachment-only body reads as empty', () => {
  assert.equal(stripAttachmentPlaceholders('\uFFFC'), '', 'a card-only message has nothing to say');
  assert.equal(stripAttachmentPlaceholders('\uFFFC\uFFFC'), '', 'two attachments, still no words');
  assert.equal(
    stripAttachmentPlaceholders('\uFFFCHere he is'),
    'Here he is',
    'a caption sent with an attachment keeps its words and loses the marker',
  );
  assert.equal(stripAttachmentPlaceholders('Just in a meeting'), 'Just in a meeting', 'plain text is untouched');
  assert.equal(stripAttachmentPlaceholders(null), null, 'a null body stays null for the caller to skip');
});

test('a contact card is recognized by UTI, mime or filename, and named from the transfer name', () => {
  assert.deepEqual(
    contactCardAttachment({ uti: 'public.vcard', mime: 'text/vcard', transfer_name: 'Ethan Reid.vcf' }),
    { name: 'Ethan Reid' },
    'the shared person is named without reading the file',
  );
  assert.deepEqual(
    contactCardAttachment({ uti: null, mime: 'text/x-vcard', transfer_name: 'Tarun Nayar.vcf' }),
    { name: 'Tarun Nayar' },
    'the older x-vcard mime counts too',
  );
  assert.deepEqual(
    contactCardAttachment({ uti: null, mime: null, transfer_name: 'Marc Benioff.VCF' }),
    { name: 'Marc Benioff' },
    'filename alone is enough, case-insensitively',
  );
  assert.deepEqual(
    contactCardAttachment({ uti: null, mime: null, filename: '~/Attachments/ab/Andrew Dawson.vcf' }),
    { name: 'Andrew Dawson' },
    'a full path falls back to its basename',
  );
  assert.deepEqual(
    contactCardAttachment({ uti: null, mime: null, transfer_name: 'contact.vcf' }),
    { name: '' },
    'an anonymized card still renders — the UI supplies the generic label',
  );
  assert.equal(
    contactCardAttachment({ uti: 'public.png', mime: 'image/png', transfer_name: 'sky.png' }),
    null,
    'a photo is not a contact card',
  );
});

test('readContactCardRefs keys cards by message and ignores everything else', () => {
  const db = {
    prepare: () => ({
      all: () => [
        { message_id: 7, uti: 'public.vcard', mime: 'text/vcard', transfer_name: 'Ethan Reid.vcf' },
        { message_id: 7, uti: 'public.png', mime: 'image/png', transfer_name: 'sky.png' },
        { message_id: 8, uti: null, mime: null, transfer_name: 'notes.pdf' },
      ],
    }),
  };
  const refs = readContactCardRefs(db, [7, 8]);
  assert.deepEqual(refs.get(7), [{ name: 'Ethan Reid' }], 'the card rides alongside the photo on the same message');
  assert.equal(refs.get(8), undefined, 'a PDF is not a contact card');
});

test('readContactCardRefs survives a DB without attachment tables', () => {
  const throwingDb = { prepare() { throw new Error('no such table: attachment'); } };
  assert.equal(readContactCardRefs(throwingDb, [1]).size, 0, 'best-effort: the thread still renders text');
});

test('getCombinedThread renders a shared contact card instead of an empty bubble (end to end)', () => {
  // The reported bug, to the byte: Ryan shares his brother Ethan's card. chat.db stores the message
  // with NULL text and a body that decodes to the lone U+FFFC placeholder.
  const MSG = {
    chat_id: 500,
    rowid: 50,
    text: '\uFFFC',
    attributed_body: null,
    handle_id: 1,
    is_from_me: 0,
    mac_seconds: 1800,
  };
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) return [{ ...MSG }];
          if (sql.includes('chat_handle_join')) return [{ chat_id: 500, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          if (sql.includes('FROM chat')) return [{ rowid: 500, display_name: null }];
          if (sql.includes('message_attachment_join')) {
            return [{
              message_id: 50,
              filename: '~/Attachments/Ethan Reid.vcf',
              mime: 'text/vcard',
              uti: 'public.vcard',
              transfer_name: 'Ethan Reid.vcf',
            }];
          }
          return [];
        },
      };
    },
  };

  const result = getCombinedThread({ db, whatsappAvailable: false, contact: CONTACT, contacts: CONTACTS });

  assert.equal(result.items.length, 1, 'the card message is kept, not skipped');
  const card = result.items[0];
  assert.equal(card.id, 'messages:50');
  assert.equal(card.text, '', 'the invisible placeholder never reaches the bubble as text');
  assert.deepEqual(card.contactCards, [{ name: 'Ethan Reid' }], 'the shared person is named for the chip');
});

test('a caption sent WITH a contact card keeps its words', () => {
  const MSG = {
    chat_id: 501,
    rowid: 51,
    text: "\uFFFCHere's his number",
    attributed_body: null,
    handle_id: 1,
    is_from_me: 0,
    mac_seconds: 1810,
  };
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) return [{ ...MSG }];
          if (sql.includes('chat_handle_join')) return [{ chat_id: 501, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          if (sql.includes('FROM chat')) return [{ rowid: 501, display_name: null }];
          if (sql.includes('message_attachment_join')) {
            return [{ message_id: 51, filename: '~/a/Ethan Reid.vcf', mime: 'text/vcard', uti: 'public.vcard', transfer_name: 'Ethan Reid.vcf' }];
          }
          return [];
        },
      };
    },
  };

  const [item] = getCombinedThread({ db, whatsappAvailable: false, contact: CONTACT, contacts: CONTACTS }).items;
  assert.equal(item.text, "Here's his number", 'the caption survives, the marker does not');
  assert.deepEqual(item.contactCards, [{ name: 'Ethan Reid' }]);
});

test('an unrenderable attachment (a PDF) is skipped rather than drawn as an empty bubble', () => {
  const MSG = { chat_id: 502, rowid: 52, text: '\uFFFC', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 1820 };
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) return [{ ...MSG }];
          if (sql.includes('chat_handle_join')) return [{ chat_id: 502, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          if (sql.includes('FROM chat')) return [{ rowid: 502, display_name: null }];
          if (sql.includes('message_attachment_join')) {
            return [{ message_id: 52, filename: '~/a/lease.pdf', mime: 'application/pdf', uti: 'com.adobe.pdf', transfer_name: 'lease.pdf' }];
          }
          return [];
        },
      };
    },
  };

  const result = getCombinedThread({ db, whatsappAvailable: false, contact: CONTACT, contacts: CONTACTS });
  assert.equal(result.items.length, 0, 'nothing renderable and nothing to read → no bubble at all');
});
