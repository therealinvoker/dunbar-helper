'use strict';

// Unit tests for WhatsApp inline MEDIA — the path that turns a "[GIF]" / "[Photo]" placeholder into an
// actual picture. No real DB and no disk access: the `db` handle is an in-memory fake and every file
// probe (`existsSync` / `statSync` / `readFileSync`) is injected, so this runs under plain
// `node --test`.
//
// What matters here, and why:
//   * WhatsApp stores every GIF as MP4, so an animated GIF can ONLY be delivered as a looping video.
//   * WhatsApp PRUNES older originals off the Mac and keeps a 48–140px `.thumb`, so the fallback to a
//     low-res still is the common case for anything older than ~90 days — not an edge case.
//   * The bracketed placeholder must survive whenever the picture does NOT render, or a media row
//     collapses to an empty bubble.
//
// Run:  node --test test/whatsappMedia.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  whatsappMediaRef,
  readWhatsAppThread,
  WHATSAPP_INLINE_VIDEO_MAX_BYTES,
} = require('../src/sources/whatsapp');
const { enrichPageAttachments, encodeVideoAttachment } = require('../src/sources/messagesThread');

const ROOT = '/fake/container/Message';

/** A media-ref resolver bound to a fixed set of "files on disk" (and optional sizes). */
function refWith(present, sizes = {}) {
  const set = new Set(present);
  return (row) =>
    whatsappMediaRef(row, {
      mediaRoot: ROOT,
      existsSync: (p) => set.has(p),
      statSync: (p) => ({ size: sizes[p] != null ? sizes[p] : 1024 }),
    });
}

// ── whatsappMediaRef: type-by-type resolution ────────────────────────────────────────────────────

test('whatsappMediaRef ignores rows that carry no renderable media', () => {
  const ref = refWith([`${ROOT}/Media/x.jpg`]);
  // Plain text, voice note, contact card, sticker, unknown — none of these are wired.
  for (const messageType of [0, 3, 4, 5, 8, 15, null, undefined]) {
    assert.equal(ref({ messageType, mediaPath: 'Media/x.jpg' }), null, `type ${messageType}`);
  }
});

test('whatsappMediaRef resolves a photo original, trusting only web-renderable mimes', () => {
  const full = `${ROOT}/Media/a/photo.jpg`;
  const ref = refWith([full]);

  const jpeg = ref({ messageType: 1, mediaPath: 'Media/a/photo.jpg', mediaMime: 'image/jpeg' });
  assert.deepEqual(jpeg, { path: full, mime: 'image/jpeg', aspectRatio: undefined });

  // A HEIC / absent / junk mime is NOT trusted: marked `sniff` so the shared encoder classifies it
  // from magic bytes (and transcodes HEIC) exactly as a chat.db photo does.
  for (const mediaMime of ['image/heic', '', null, 'application/octet-stream']) {
    const out = ref({ messageType: 1, mediaPath: 'Media/a/photo.jpg', mediaMime });
    assert.equal(out.sniff, true, `mime ${mediaMime} should sniff`);
    assert.equal(out.mime, undefined);
  }
});

test('whatsappMediaRef falls back to the low-res thumb when the original was pruned', () => {
  // The DB still records a path for the original — the FILE is what's gone. This is the normal state
  // for anything past ~90 days, so the fallback has to key off presence, not off the recorded path.
  const thumb = `${ROOT}/Media/a/photo.thumb`;
  const ref = refWith([thumb]);
  const out = ref({
    messageType: 1,
    mediaPath: 'Media/a/photo.jpg',
    thumbPath: 'Media/a/photo.thumb',
    mediaMime: 'image/jpeg',
    aspectRatio: 1.5,
  });
  assert.deepEqual(out, { path: thumb, mime: 'image/jpeg', lowRes: true, aspectRatio: 1.5 });
});

test('whatsappMediaRef yields nothing when neither the original nor the thumb is on disk', () => {
  const ref = refWith([]);
  assert.equal(ref({ messageType: 1, mediaPath: 'Media/a/photo.jpg', thumbPath: 'Media/a/photo.thumb' }), null);
});

test('whatsappMediaRef delivers a GIF as a postered video, since WhatsApp stores GIFs as MP4', () => {
  const full = `${ROOT}/Media/a/clip.mp4`;
  const thumb = `${ROOT}/Media/a/clip.thumb`;
  const ref = refWith([full, thumb], { [full]: 120 * 1024 });
  const out = ref({ messageType: 11, mediaPath: 'Media/a/clip.mp4', thumbPath: 'Media/a/clip.thumb' });
  assert.equal(out.kind, 'video');
  assert.equal(out.path, full);
  assert.equal(out.mime, 'video/mp4');
  assert.equal(out.poster, thumb);
  assert.equal(out.maxBytes, WHATSAPP_INLINE_VIDEO_MAX_BYTES);
  assert.equal(out.lowRes, undefined);
});

test('whatsappMediaRef refuses to inline an oversized "GIF" and shows its still instead', () => {
  // Guards against a mislabeled real video riding the GIF path into a huge `data:` URI.
  const full = `${ROOT}/Media/a/clip.mp4`;
  const thumb = `${ROOT}/Media/a/clip.thumb`;
  const ref = refWith([full, thumb], { [full]: WHATSAPP_INLINE_VIDEO_MAX_BYTES + 1 });
  const out = ref({ messageType: 11, mediaPath: 'Media/a/clip.mp4', thumbPath: 'Media/a/clip.thumb' });
  assert.deepEqual(out, { path: thumb, mime: 'image/jpeg', lowRes: true, aspectRatio: undefined });
});

test('whatsappMediaRef renders a real video as a poster frame only, never an inline file', () => {
  // Genuine videos run to 84MB in the live store; inlining one as a data: URI is never acceptable.
  const full = `${ROOT}/Media/a/movie.mp4`;
  const thumb = `${ROOT}/Media/a/movie.thumb`;
  const ref = refWith([full, thumb], { [full]: 40 * 1024 * 1024 });
  const out = ref({ messageType: 2, mediaPath: 'Media/a/movie.mp4', thumbPath: 'Media/a/movie.thumb' });
  assert.deepEqual(out, { path: thumb, mime: 'image/jpeg', lowRes: true, aspectRatio: undefined });
});

test('whatsappMediaRef leaves an absolute stored path alone instead of re-rooting it', () => {
  const abs = '/somewhere/else/photo.jpg';
  const ref = refWith([abs]);
  const out = ref({ messageType: 1, mediaPath: abs, mediaMime: 'image/png' });
  assert.equal(out.path, abs);
});

// ── encodeVideoAttachment ────────────────────────────────────────────────────────────────────────

test('encodeVideoAttachment inlines the clip and its poster, and emits NO dimensions', () => {
  // Dimensions are deliberately absent: WhatsApp square-crops the poster (a 192x160 GIF ships a
  // 100x100 thumb), so adopting its ratio would squash the clip. The browser reads the real size.
  const files = { '/v/clip.mp4': Buffer.from('mp4-bytes'), '/v/clip.thumb': Buffer.from('jpeg-bytes') };
  const out = encodeVideoAttachment(
    { kind: 'video', path: '/v/clip.mp4', mime: 'video/mp4', poster: '/v/clip.thumb', maxBytes: 1024 },
    { readFile: (p) => files[p], statSync: (p) => ({ size: files[p].length }) },
  );
  assert.match(out.url, /^data:video\/mp4;base64,/);
  assert.equal(out.kind, 'video');
  assert.match(out.poster, /^data:image\/jpeg;base64,/);
  assert.equal(out.width, undefined);
  assert.equal(out.height, undefined);
});

test('encodeVideoAttachment honors the ref ceiling and survives an unreadable poster', () => {
  const big = { '/v/clip.mp4': Buffer.alloc(4096) };
  assert.equal(
    encodeVideoAttachment(
      { path: '/v/clip.mp4', maxBytes: 1024 },
      { readFile: (p) => big[p], statSync: (p) => ({ size: big[p].length }) },
    ),
    null,
  );

  // A missing poster must not lose the clip itself.
  const out = encodeVideoAttachment(
    { path: '/v/clip.mp4', poster: '/v/gone.thumb', maxBytes: 1024 * 1024 },
    {
      readFile: (p) => {
        if (p === '/v/clip.mp4') return Buffer.from('ok');
        throw new Error('ENOENT');
      },
      statSync: () => ({ size: 2 }),
    },
  );
  assert.match(out.url, /^data:video\/mp4;base64,/);
  assert.equal(out.poster, undefined);
});

// ── placeholder suppression, end to end through the page pass ────────────────────────────────────

const SESSION_ROWS = [{ pk: 1, jid: '16045551234@s.whatsapp.net', name: 'Alice' }];

/** Minimal fake store: one 1:1 session, caller-supplied message rows, no groups. */
function makeFakeWaDb(messageRows) {
  return {
    prepare(sql) {
      return {
        all() {
          if (/ZWAGROUPMEMBER/.test(sql)) throw new Error('no group schema'); // degrade to 1:1
          if (/ZWAPROFILEPUSHNAME/.test(sql)) return [];
          if (/FROM ZWACHATSESSION/.test(sql)) return SESSION_ROWS;
          if (/FROM ZWAMESSAGE/.test(sql)) return messageRows;
          return [];
        },
      };
    },
  };
}

const GIF_ROW = {
  rowid: 77,
  session: 1,
  text: null,
  message_type: 11,
  is_from_me: 0,
  group_member: null,
  from_jid: null,
  mac_seconds: 2000,
  media_path: 'Media/a/clip.mp4',
  thumb_path: 'Media/a/clip.thumb',
  media_mime: 'video/mp4',
  aspect_ratio: 0,
};

function readOne(rows, present, files = {}) {
  const set = new Set(present);
  const { items } = readWhatsAppThread({
    db: makeFakeWaDb(rows),
    contactValues: ['+16045551234'],
    cutoffMacSeconds: 0,
    mediaRoot: ROOT,
    existsSync: (p) => set.has(p),
    statSync: (p) => ({ size: files[p] ? files[p].length : 64 }),
  });
  return items;
}

test('a GIF row drops its "[GIF]" placeholder once the clip actually renders', () => {
  const clip = `${ROOT}/Media/a/clip.mp4`;
  const files = { [clip]: Buffer.from('mp4') };
  const items = readOne([GIF_ROW], [clip], files);
  assert.equal(items.length, 1);
  // The reader still carries the placeholder — suppression is the page pass's call, once it knows the
  // encode succeeded.
  assert.equal(items[0].text, '[GIF]');

  enrichPageAttachments(items, { readFile: (p) => files[p], statSync: (p) => ({ size: files[p].length }) });
  assert.equal(items[0].text, '', 'placeholder should be gone beside the rendered clip');
  assert.equal(items[0].attachments.length, 1);
  assert.equal(items[0].attachments[0].kind, 'video');
  assert.equal(items[0]._imageRefs, undefined, 'internal ref must not leak to the app');
  assert.equal(items[0]._placeholderOnly, undefined);
});

test('a media row KEEPS its placeholder when the file turns out to be unreadable', () => {
  // The regression this guards: suppressing the text at read time produced a bubble with neither an
  // image nor a label — exactly the blank the placeholder exists to prevent.
  const clip = `${ROOT}/Media/a/clip.mp4`;
  const items = readOne([GIF_ROW], [clip], { [clip]: Buffer.from('mp4') });
  enrichPageAttachments(items, {
    readFile: () => {
      throw new Error('EACCES');
    },
    statSync: () => ({ size: 64 }),
  });
  assert.equal(items[0].text, '[GIF]');
  assert.equal(items[0].attachments, undefined);
  assert.equal(items[0]._placeholderOnly, undefined, 'internal flag must be cleaned up either way');
});

test('a real caption is never removed, even when the photo renders beside it', () => {
  const photo = `${ROOT}/Media/a/photo.jpg`;
  const files = { [photo]: Buffer.from('jpeg') };
  const items = readOne(
    [{ ...GIF_ROW, message_type: 1, text: 'look at this', media_path: 'Media/a/photo.jpg', media_mime: 'image/jpeg' }],
    [photo],
    files,
  );
  enrichPageAttachments(items, { readFile: (p) => files[p], statSync: (p) => ({ size: files[p].length }) });
  assert.equal(items[0].text, 'look at this');
  assert.equal(items[0].attachments.length, 1);
});

test('a real video keeps its "[Video]" label alongside the poster it renders', () => {
  // A still frame cannot say "this plays", so the label stays even though media rendered.
  const thumb = `${ROOT}/Media/a/movie.thumb`;
  const files = { [thumb]: Buffer.from('jpeg') };
  const items = readOne(
    [{ ...GIF_ROW, message_type: 2, media_path: 'Media/a/movie.mp4', thumb_path: 'Media/a/movie.thumb' }],
    [thumb],
    files,
  );
  enrichPageAttachments(items, { readFile: (p) => files[p], statSync: (p) => ({ size: files[p].length }) });
  assert.equal(items[0].text, '[Video]');
  assert.equal(items[0].attachments[0].lowRes, true);
});

test('a text-only row is untouched by the media path', () => {
  const items = readOne(
    [{ ...GIF_ROW, message_type: 0, text: 'just talking', media_path: null, thumb_path: null }],
    [],
  );
  assert.equal(items[0].text, 'just talking');
  assert.equal(items[0]._imageRefs, undefined);
  enrichPageAttachments(items, {});
  assert.equal(items[0].attachments, undefined);
});
