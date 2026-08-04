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
  readImageAttachmentRefs,
  transcodeHeicToJpeg,
  encodeImageAttachment,
  enrichPageAttachments,
} = require('../src/sources/messagesThread');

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
