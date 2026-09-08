'use strict';

// WhatsApp source: reads the native macOS WhatsApp app's Core Data SQLite database read-only.
// Mirrors src/sources/imessage.js. Ported from dunbar_helper/sources/whatsapp.py plan.
//
// The native macOS WhatsApp app stores a Core Data SQLite database at:
//
//     ~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite
//
// Relevant Core Data tables (Z-prefixed):
//   * ZWACHATSESSION - one row per chat.
//         Z_PK             primary key (FK target for ZWAMESSAGE.ZCHATSESSION)
//         ZCONTACTJID      e.g. "15551234567@s.whatsapp.net" (1:1) vs "...@g.us" (group)
//         ZSESSIONTYPE     distinguishes 1:1 vs group
//   * ZWAMESSAGE - one row per message.
//         Z_PK             primary key
//         ZCHATSESSION     -> ZWACHATSESSION.Z_PK
//         ZMESSAGEDATE     Core Data timestamp (seconds since 2001-01-01)
//
// Handles merge with Contacts / iMessage by PHONE: the JID's local part is the E.164 number
// without the leading "+", so we emit it as a phone handle and the existing pipeline / contact
// resolver / CSV writer need no changes (rows carry source="whatsapp" and merge by person).

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { HANDLE_PHONE } = require('../models');
const { queryDb, canRead, openReadonly } = require('../sqlite');
const {
  dateToMacSeconds,
  macAbsoluteToDate,
  macDateSecondsExpr,
  isEmail,
  phoneMatchKey,
} = require('../utils');
const { MessageSource } = require('./base');
// Shared phone/email → contact index, so a WhatsApp thread folds onto the same card as that person's
// SMS thread through the identical last-10-digit match key the Messages readers use.
const { buildContactIndex } = require('./messagesSearch');
const { detectSelfIntroNameFromThread } = require('../selfIntroName');

// The WhatsApp shared Group Container: ChatStorage.sqlite, LID.sqlite, and the on-disk Media/Profile
// picture files all live here (siblings). Deriving everything from ONE container path keeps the photo
// reader in lock-step with the message reader and lets tests point at a temp container.
const DEFAULT_WHATSAPP_CONTAINER = path.join(
  os.homedir(),
  'Library',
  'Group Containers',
  'group.net.whatsapp.WhatsApp.shared',
);

const DEFAULT_WHATSAPP_DB = path.join(DEFAULT_WHATSAPP_CONTAINER, 'ChatStorage.sqlite');

// Root that `ZWAMEDIAITEM` paths are relative to. The stored values look like
// "Media/<jid>/a/b/<uuid>.jpg" and resolve under the container's `Message` directory — NOT the
// container itself. Getting this wrong makes every media file look absent (the paths are all still in
// the DB), so it is a named constant rather than an inline join.
const WHATSAPP_MEDIA_SUBDIR = 'Message';

// WhatsApp does NOT keep full media forever: the desktop app prunes older originals and keeps only the
// tiny `.thumb` sibling, while the real file stays on the phone. Measured against the live store, full
// originals survive for RECENT messages and vanish beyond ~90 days:
//     window     photo   video   gif
//     last 30d     22%     44%   10/10
//     beyond 1y     0%      0%     0/15
// GIFs are the happy case — they are small enough (median ~112KB) that every one inside the 90-day
// window still has its original, which is exactly the window the Today inbox shows.
//
// Consequence for this reader: ALWAYS fall back to the thumbnail, and never assume the original is
// there just because the DB recorded a path for it.

// Per-file ceiling for inlining a WhatsApp GIF's MP4 as a `data:` URI. WhatsApp transcodes every sent
// GIF to MP4 (`ZMESSAGETYPE` 11 always reports `video/mp4`), so an animated GIF can only be delivered
// as a looping video. Those files are tiny — 112KB median, 200KB max in the live store — so 2MB is a
// generous bound that still refuses a mislabeled real video. Genuine videos (type 2, 3.4MB median and
// up to 84MB) are NEVER inlined; they render as their poster frame instead.
const WHATSAPP_INLINE_VIDEO_MAX_BYTES = 2 * 1024 * 1024;

// WhatsApp's Core Data media type codes, confirmed against the live store by their recorded mime:
// 1 → image/jpeg (3127 rows), 2 → video/mp4 (692), 11 → video/mp4 but semantically a GIF (35).
const WA_TYPE_PHOTO = 1;
const WA_TYPE_VIDEO = 2;
const WA_TYPE_GIF = 11;

// Phone → lid mapping lives in a SEPARATE store (not ChatStorage). `ZWAZACCOUNT.ZPHONENUMBER` (digits,
// no leading '+') → `ZWAZACCOUNT.ZIDENTIFIER` ("<lid>@lid"). NOTE: the dedicated `ZWAPHONENUMBERLIDPAIR`
// table is EMPTY in the live store — `ZWAZACCOUNT` is the source of truth for the join.
const DEFAULT_WHATSAPP_LID_DB = path.join(DEFAULT_WHATSAPP_CONTAINER, 'LID.sqlite');

// The JID suffix that marks a 1:1 (person) chat. Group chats end in "@g.us".
const PERSONAL_JID_SUFFIX = '@s.whatsapp.net';
// The JID suffix that marks a GROUP chat session (e.g. "12036...@g.us").
const GROUP_JID_SUFFIX = '@g.us';
// A privacy "@lid" JID (WhatsApp's linked-device identifier); `ZWAZACCOUNT.ZIDENTIFIER` uses this form.
const LID_JID_SUFFIX = '@lid';
// A newsletter/channel JID; never a person, so it's excluded from person-photo resolution.
const NEWSLETTER_JID_SUFFIX = '@newsletter';

/** True when `jid` names a WhatsApp GROUP chat (ends "@g.us"). PURE. */
function isGroupJid(jid) {
  return typeof jid === 'string' && jid.endsWith(GROUP_JID_SUFFIX);
}

// Aggregate per 1:1 chat session, matching the iMessage output shape.
//
// A "1:1 chat" is a ZWACHATSESSION whose ZCONTACTJID ends in "@s.whatsapp.net"; group chats end in
// "@g.us" and are excluded by the LIKE filter. We count every message in the session (both
// directions) and take the most recent date.
//
// `ZMESSAGEDATE` is Core Data / Mac absolute time (seconds since 2001-01-01); the date expression
// normalizes ns vs seconds in SQL so the lookback filter is correct regardless of format. The same
// normalized value is returned as `last_mac_seconds` and converted to a real UTC Date in JS.
//
// The cutoff (a number we compute) is inlined into the SQL because the system sqlite3 CLI does not
// take bound parameters; there is no untrusted input here.
function buildAggQuery(cutoffMacSeconds) {
  const dateSecs = macDateSecondsExpr('m.ZMESSAGEDATE');
  return `
SELECT
    s.ZCONTACTJID                          AS jid,
    COUNT(m.Z_PK)                          AS message_count,
    MAX(${dateSecs})                       AS last_mac_seconds
FROM ZWACHATSESSION s
JOIN ZWAMESSAGE m         ON m.ZCHATSESSION = s.Z_PK
WHERE s.ZCONTACTJID LIKE '%${PERSONAL_JID_SUFFIX}'
  AND ${dateSecs} >= ${cutoffMacSeconds}
GROUP BY s.Z_PK
HAVING message_count > 0
ORDER BY message_count DESC
`;
}

/**
 * Extract the E.164 phone digits (no leading "+") from a WhatsApp 1:1 JID.
 * "15551234567@s.whatsapp.net" -> "15551234567". Returns '' when there's nothing usable.
 * Defensive: takes the local part before "@" and keeps only digits.
 */
function jidToPhone(jid) {
  if (!jid) return '';
  const local = String(jid).split('@')[0];
  return local.replace(/\D/g, '');
}

/**
 * Recover the E.164 phone digits for a 1:1 session across BOTH identity forms WhatsApp uses:
 *   • phone JID   ("<e164>@s.whatsapp.net") → the number IS the JID's local part.
 *   • privacy LID ("<lid>@lid")            → the JID's local part is an OPAQUE identifier, NOT a
 *     number, so `jidToPhone` on it yields garbage. The paired phone JID lives in the session's
 *     `ZCONTACTIDENTIFIER` ("<e164>@s.whatsapp.net"), so the real number is read from there.
 *
 * WhatsApp migrates conversations to LID identities for phone-number privacy, so a growing share of
 * 1:1 chats (incl. named contacts) carry a "@lid" JID; without this they never matched a contact and
 * never surfaced in the unified inbox. Returns '' when neither yields a phone (a LID with no paired
 * phone identifier, a group, or a status JID). PURE.
 */
function personalPhoneFromSession(jid, identifier) {
  const j = jid ? String(jid) : '';
  if (j.endsWith(PERSONAL_JID_SUFFIX)) return jidToPhone(j);
  if (j.endsWith(LID_JID_SUFFIX)) {
    const id = identifier ? String(identifier) : '';
    if (id.endsWith(PERSONAL_JID_SUFFIX)) return jidToPhone(id);
  }
  return '';
}

// Bounded-scan defaults for the per-person THREAD reader (distinct from the aggregate above); all
// overridable by the caller and mirroring messagesSearch.js's bounded-scan discipline.
const DEFAULT_THREAD_SCAN_LIMIT = 4000; // max ZWAMESSAGE rows examined per page

// Best-effort placeholder text for a WhatsApp message whose ZTEXT is null (media / system rows),
// keyed by ZMESSAGETYPE. WhatsApp's Core Data type codes are not officially documented and drift
// across app versions, so this is a pragmatic mapping: any type we don't recognize falls back to a
// generic "[Attachment]" so a media row is never rendered as blank. (Text messages carry ZTEXT and
// never reach this table.)
const WA_MESSAGE_TYPE_PLACEHOLDERS = {
  1: 'Photo',
  2: 'Video',
  3: 'Voice message',
  4: 'Contact card',
  5: 'Location',
  8: 'Document',
  11: 'GIF',
  14: 'Deleted message',
  15: 'Sticker',
};

/**
 * PURE: resolve the display text for one WhatsApp message row. Prefers the real body (`text`, from
 * `ZTEXT`); when that is null/empty (media, voice notes, system rows) falls back to a human
 * placeholder chosen from `messageType` (`ZMESSAGETYPE`), or a generic "[Attachment]" when the type
 * is unknown. Never returns null — a row always renders as SOMETHING in the conversation timeline.
 *
 * @param {{ text?: string|null, messageType?: number|null }} row
 * @returns {string}
 */
function extractWhatsAppText(row) {
  const text = row && typeof row.text === 'string' ? row.text : null;
  if (text && text.trim().length > 0) return text;
  const type = row && row.messageType != null ? Number(row.messageType) : null;
  if (type != null && WA_MESSAGE_TYPE_PLACEHOLDERS[type]) {
    return `[${WA_MESSAGE_TYPE_PLACEHOLDERS[type]}]`;
  }
  return '[Attachment]';
}

/**
 * PURE (modulo the injected existence/size probes): resolve ONE WhatsApp media row to a renderable
 * attachment ref, in the same internal shape `messagesThread.enrichPageAttachments` already encodes
 * for chat.db — so WhatsApp media rides the existing `data:` URI pipeline (CSP-safe transport, byte
 * ceiling, aspect-ratio decode) instead of growing a second one.
 *
 * Resolution per type, always preferring the full original and always willing to fall back to the
 * `.thumb` sibling (see WHATSAPP_INLINE_VIDEO_MAX_BYTES's note on pruning):
 *   * GIF (11)   → the original MP4 as a VIDEO ref (WhatsApp transcodes every GIF to MP4, so this is
 *                  the only way to animate it), postered by the thumb. Falls back to a still thumb.
 *   * Photo (1)  → the original image. `mediaMime` is trusted only when it is a web-renderable type;
 *                  anything else (HEIC, absent, mislabeled) is marked `sniff` so the shared encoder
 *                  classifies it from its magic bytes and transcodes HEIC exactly as chat.db does.
 *   * Video (2)  → the thumb ONLY, as a poster frame. Real videos run to 84MB in the live store and
 *                  must never be inlined as a `data:` URI.
 *
 * `lowRes` marks a 48–140px thumb standing in for an absent original, so the UI can render it at a
 * compact size instead of upscaling a postage stamp to bubble width.
 *
 * @param {{ messageType?: number|null, mediaPath?: string|null, thumbPath?: string|null,
 *           mediaMime?: string|null, aspectRatio?: number|null }} row
 * @param {{ mediaRoot?: string, existsSync?: Function, statSync?: Function }} [opts]
 * @returns {{ path: string, mime?: string, sniff?: boolean, kind?: string, poster?: string,
 *             lowRes?: boolean, maxBytes?: number, aspectRatio?: number }|null}
 */
function whatsappMediaRef(row, opts = {}) {
  const {
    mediaRoot = path.join(DEFAULT_WHATSAPP_CONTAINER, WHATSAPP_MEDIA_SUBDIR),
    existsSync = fs.existsSync,
    statSync = fs.statSync,
  } = opts;
  const type = row && row.messageType != null ? Number(row.messageType) : null;
  if (type !== WA_TYPE_PHOTO && type !== WA_TYPE_VIDEO && type !== WA_TYPE_GIF) return null;

  const resolve = (rel) => {
    const r = typeof rel === 'string' ? rel.trim() : '';
    if (!r) return null;
    // Absolute paths are stored occasionally; join only genuinely relative ones.
    const abs = path.isAbsolute(r) ? r : path.join(mediaRoot, r);
    try {
      return existsSync(abs) ? abs : null;
    } catch {
      return null;
    }
  };

  const full = resolve(row.mediaPath);
  const thumb = resolve(row.thumbPath);
  const ratio = Number.isFinite(Number(row.aspectRatio)) && Number(row.aspectRatio) > 0
    ? Number(row.aspectRatio)
    : undefined;
  const stillThumb = () => (thumb ? { path: thumb, mime: 'image/jpeg', lowRes: true, aspectRatio: ratio } : null);

  if (type === WA_TYPE_GIF) {
    if (full) {
      let bytes = null;
      try {
        const st = statSync(full);
        bytes = st && Number.isFinite(st.size) ? st.size : null;
      } catch {
        bytes = null;
      }
      if (bytes == null || bytes <= WHATSAPP_INLINE_VIDEO_MAX_BYTES) {
        return {
          kind: 'video',
          path: full,
          mime: 'video/mp4',
          poster: thumb || undefined,
          maxBytes: WHATSAPP_INLINE_VIDEO_MAX_BYTES,
          aspectRatio: ratio,
        };
      }
    }
    return stillThumb();
  }

  if (type === WA_TYPE_PHOTO) {
    if (full) {
      const mime = typeof row.mediaMime === 'string' ? row.mediaMime.trim().toLowerCase() : '';
      const webRenderable =
        mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/gif' || mime === 'image/webp';
      return webRenderable
        ? { path: full, mime, aspectRatio: ratio }
        : { path: full, sniff: true, aspectRatio: ratio };
    }
    return stillThumb();
  }

  // WA_TYPE_VIDEO: poster frame only.
  return stillThumb();
}

/**
 * Build the SQL that lists every 1:1 (person) chat session's PK, JID and paired identifier, so we can
 * match in JS. Includes both phone-JID ("@s.whatsapp.net") and privacy-LID ("@lid") sessions; for a
 * LID session the phone lives in `ZCONTACTIDENTIFIER` (see {@link personalPhoneFromSession}). Group
 * ("@g.us") and status ("@lid.status") JIDs are excluded by the suffix match.
 */
function buildSessionQuery() {
  return `
SELECT
    Z_PK                 AS pk,
    ZCONTACTJID          AS jid,
    ZCONTACTIDENTIFIER   AS identifier
FROM ZWACHATSESSION
WHERE ZCONTACTJID LIKE '%${PERSONAL_JID_SUFFIX}' OR ZCONTACTJID LIKE '%${LID_JID_SUFFIX}'
`;
}

/**
 * Build the SQL that lists EVERY chat session's PK, JID and subject/partner name (1:1 AND group), so
 * group threads can carry their display name. `ZPARTNERNAME` holds the group subject for a group
 * session (and the contact name for a 1:1).
 */
function buildSessionMetaQuery() {
  return `
SELECT
    Z_PK          AS pk,
    ZCONTACTJID   AS jid,
    ZPARTNERNAME  AS name
FROM ZWACHATSESSION
`;
}

/**
 * Build the SQL that lists every GROUP member: the member row PK (FK target of
 * `ZWAMESSAGE.ZGROUPMEMBER`), the owning group session, the member's JID, and any locally-stored
 * name. Used both to (a) find groups a contact is in — by matching phone-based member JIDs — and (b)
 * attribute each group message to its sender. NOTE: modern WhatsApp identifies most group members by
 * a privacy "@lid" JID rather than their phone number, so phone matching only resolves the subset of
 * members stored with an "@s.whatsapp.net" JID.
 */
function buildGroupMemberQuery() {
  return `
SELECT
    Z_PK          AS pk,
    ZCHATSESSION  AS session,
    ZMEMBERJID    AS jid,
    ZCONTACTNAME  AS contact_name,
    ZFIRSTNAME    AS first_name
FROM ZWAGROUPMEMBER
`;
}

/**
 * Build the SQL for WhatsApp's per-JID "push name" directory (the display name a user broadcasts).
 * Keyed by JID (phone OR "@lid"), it is the best available human name for a group sender when the
 * local group-member row has no contact/first name.
 */
function buildPushNameQuery() {
  return `
SELECT
    ZJID       AS jid,
    ZPUSHNAME  AS name
FROM ZWAPROFILEPUSHNAME
`;
}

/**
 * Build the bounded, newest-first message-scan SQL for a set of chat-session PKs (numeric,
 * caller-controlled). Mirrors messagesSearch.buildScanQuery: bounded by a lookback floor
 * (`>= cutoffMacSeconds`), capped at `scanLimit`, and — when a finite `beforeMacSeconds` recency
 * cursor is supplied — further restricted to messages STRICTLY OLDER than the cursor for
 * duplicate-free older-page paging. `ZMESSAGEDATE` is Core Data time (ns or s since 2001), so it is
 * normalized to seconds in SQL by `macDateSecondsExpr` exactly like the aggregate query above.
 */
function buildThreadQuery(sessionPks, cutoffMacSeconds, scanLimit, beforeMacSeconds) {
  const dateSecs = macDateSecondsExpr('m.ZMESSAGEDATE');
  const idList = sessionPks.join(',');
  const cursorClause =
    Number.isFinite(beforeMacSeconds) ? `\n  AND ${dateSecs} < ${beforeMacSeconds}` : '';
  return `
SELECT
    m.Z_PK          AS rowid,
    m.ZCHATSESSION  AS session,
    m.ZTEXT         AS text,
    m.ZMESSAGETYPE  AS message_type,
    m.ZISFROMME     AS is_from_me,
    m.ZGROUPMEMBER  AS group_member,
    m.ZFROMJID      AS from_jid,
    ${dateSecs}     AS mac_seconds,
    mi.ZMEDIALOCALPATH AS media_path,
    mi.ZXMPPTHUMBPATH  AS thumb_path,
    mi.ZVCARDSTRING    AS media_mime,
    mi.ZASPECTRATIO    AS aspect_ratio
FROM ZWAMESSAGE m
LEFT JOIN ZWAMEDIAITEM mi ON mi.ZMESSAGE = m.Z_PK
WHERE m.ZCHATSESSION IN (${idList})
  AND ${dateSecs} >= ${cutoffMacSeconds}${cursorClause}
ORDER BY mac_seconds DESC
LIMIT ${scanLimit}
`;
}

// ── Recent per-thread state, for the Today unified inbox ──
//
// The WhatsApp analogue of messagesThread.js's `readRecentThreads`: one bounded read that yields each
// recent 1:1 thread's latest message (recency + direction + unread + snippet). WhatsApp makes this far
// cheaper than chat.db does, because `ZWACHATSESSION` already denormalizes the pointer to its own
// newest message (`ZLASTMESSAGE`) — so this is a single join over ~one row per chat instead of a scan
// over the message table.
//
// TWO session columns look tempting here and are BOTH unusable; read the message row instead:
//   * `ZLASTMESSAGEDATE` — observed corrupt in the live store (one session held 221707330725, a year
//     ~9026, where its real newest message was 808666725; same fractional part, wrong scale). It is
//     not an ns-vs-seconds mismatch `macDateSecondsExpr` would fix, and a bogus future date would pin
//     that row to the top of the inbox permanently. `ZWAMESSAGE.ZMESSAGEDATE` is correct.
//   * `ZLASTMESSAGETEXT` — NOT text. It holds a protobuf/base64 blob ("GAAqBAgAGABAn/z/…"), so it
//     would render as garbage. `ZWAMESSAGE.ZTEXT` is the real body.
//
// Sessions whose `ZLASTMESSAGE` is null (11 of 525 in the live store — emptied or never-used threads)
// drop out via the inner join, which is what we want: no last message, nothing to show.
const WHATSAPP_UNREAD_SESSION_LIMIT = 2000; // sanity cap on sessions examined

/**
 * Build the SQL for every recent 1:1 session's latest message. Bounded by the same lookback floor as
 * the rest of this module and capped for safety. Group chats are excluded by the JID suffix filter.
 * Archived chats are NOT excluded — an archived thread with a recent message is still a real
 * conversation (and `ZHIDDEN` is 0 for every 1:1 session in practice).
 */
function buildRecentSessionsQuery(
  cutoffMacSeconds,
  sessionLimit = WHATSAPP_UNREAD_SESSION_LIMIT,
  jidSuffixes = PERSONAL_JID_SUFFIX,
) {
  const dateSecs = macDateSecondsExpr('m.ZMESSAGEDATE');
  // Accept one suffix (groups) or several (1:1 chats span "@s.whatsapp.net" AND "@lid"). Each is an
  // exact-suffix match, so "@lid" never captures a "@lid.status" broadcast row.
  const suffixes = Array.isArray(jidSuffixes) ? jidSuffixes : [jidSuffixes];
  const suffixClause = suffixes.map((s) => `s.ZCONTACTJID LIKE '%${s}'`).join(' OR ');
  return `
SELECT
    s.ZCONTACTJID        AS jid,
    s.ZCONTACTIDENTIFIER AS identifier,
    s.ZPARTNERNAME       AS partner_name,
    s.ZUNREADCOUNT       AS unread_count,
    m.ZTEXT              AS text,
    m.ZMESSAGETYPE       AS message_type,
    m.ZISFROMME          AS is_from_me,
    ${dateSecs}          AS mac_seconds
FROM ZWACHATSESSION s
JOIN ZWAMESSAGE m ON m.Z_PK = s.ZLASTMESSAGE
WHERE (${suffixClause})
  AND ${dateSecs} >= ${cutoffMacSeconds}
ORDER BY mac_seconds DESC
LIMIT ${sessionLimit}
`;
}

/**
 * Read recent WhatsApp GROUP threads (`@g.us`), for the Today inbox's group tier. Same shape as the
 * 1:1 reader, minus contact matching — a group has no single person behind it, so it is identified by
 * its JID and titled from `ZPARTNERNAME` (WhatsApp names 1:1 fallbacks with the phone number, but a
 * group's partner name IS its real group name).
 *
 * `unread` uses the SAME rule as everywhere else in the inbox — the session carries unread messages AND
 * its latest message is inbound — so "unread" means one thing across 1:1, unsaved, and group rows. Note
 * that the session's `ZUNREADCOUNT` is deliberately NOT surfaced as a number: one busy group (120 unread
 * in the live store) would otherwise dominate the Dock badge, so a group counts once.
 *
 * @returns {Map<string, {jid:string,name:string|null,macSeconds:number,isFromMe:boolean,unread:boolean,snippet:string}>}
 *          keyed by group JID
 */
function readRecentWhatsAppGroups({ db, cutoffMacSeconds, sessionLimit }) {
  const out = new Map();
  const sql = buildRecentSessionsQuery(cutoffMacSeconds, sessionLimit, GROUP_JID_SUFFIX);
  for (const row of db.prepare(sql).all()) {
    const jid = row && row.jid ? String(row.jid) : '';
    if (!jid) continue;
    const macSeconds = Number(row.mac_seconds);
    if (!Number.isFinite(macSeconds)) continue;
    const isFromMe = !!row.is_from_me;
    const name = typeof row.partner_name === 'string' && row.partner_name.trim()
      ? row.partner_name.trim()
      : null;
    out.set(jid, {
      jid,
      name,
      macSeconds,
      isFromMe,
      unread: !isFromMe && Number(row.unread_count) > 0,
      snippet: extractWhatsAppText({ text: row.text, messageType: row.message_type }),
    });
  }
  return out;
}

/**
 * True when `ZPARTNERNAME` is a real human name rather than WhatsApp's fallback rendering of the
 * number itself. For a contact WhatsApp can't name, `ZPARTNERNAME` is the formatted phone wrapped in
 * bidi control marks (e.g. "\u202a+44 7876 137368\u202c"), which must NOT be treated as a name: the
 * app uses the name purely as the AUTO-FILE gate, so passing a phone-shaped string through would file
 * a stranger as a contact. PURE.
 */
function isHumanPartnerName(raw) {
  if (typeof raw !== 'string') return false;
  // Strip the bidi/formatting controls WhatsApp wraps phone renderings in, then require a letter:
  // "+44 7876 137368" has none, "Paola Velasquez Holmes" does. Unicode-aware, so non-Latin names pass.
  return /\p{L}/u.test(raw.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ''));
}

/**
 * Read each recent 1:1 WhatsApp thread's latest message, split into threads that belong to a known
 * contact (`matched`, keyed by personId) and threads that don't (`unmatched`, keyed by the E.164
 * phone). Mirrors the shape `readRecentThreads` returns for chat.db so the two can be merged.
 *
 * WhatsApp is phone-keyed throughout (a 1:1 JID's local part IS the E.164 number without the "+"), so
 * matching folds through the same `phoneMatchKey` last-10-digit index the iMessage reader uses and a
 * person's WhatsApp thread lands on the same card as their SMS thread.
 *
 * `unread` mirrors WhatsApp's own badge the way the iMessage reader mirrors the Messages blue dot: the
 * session carries a positive `ZUNREADCOUNT` AND its latest message is inbound. Requiring inbound too
 * keeps a thread you've already replied to from counting (in the live store no session ever has
 * unread > 0 with an outbound latest message, so this only ever guards against drift).
 *
 * @param {object}   o
 * @param {object}   o.db                 an open ChatStorage.sqlite read handle
 * @param {Array}    o.contacts           `[{ personId, name, values: string[] }]` from appdb
 * @param {number}   o.cutoffMacSeconds   lookback floor, Mac-absolute seconds
 * @param {number}   [o.sessionLimit]     cap on sessions examined
 * @returns {{ matched: Map<string, {macSeconds:number,isFromMe:boolean,unread:boolean,snippet:string}>,
 *             unmatched: Map<string, {macSeconds:number,isFromMe:boolean,unread:boolean,snippet:string,name:string|null}> }}
 */
function readRecentWhatsAppThreads({ db, contacts, cutoffMacSeconds, sessionLimit, ownerName }) {
  const matched = new Map();
  const unmatched = new Map();
  const unmatchedJids = new Map(); // phone → jid, for the first-message aggregate below
  const index = buildContactIndex(Array.isArray(contacts) ? contacts : []);

  const query = buildRecentSessionsQuery(cutoffMacSeconds, sessionLimit, [
    PERSONAL_JID_SUFFIX,
    LID_JID_SUFFIX,
  ]);
  for (const row of db.prepare(query).all()) {
    const jid = row && row.jid ? String(row.jid) : '';
    const phone = personalPhoneFromSession(row && row.jid, row && row.identifier);
    if (!phone) continue;
    const macSeconds = Number(row.mac_seconds);
    if (!Number.isFinite(macSeconds)) continue;
    const isFromMe = !!row.is_from_me;
    const latest = {
      macSeconds,
      isFromMe,
      unread: !isFromMe && Number(row.unread_count) > 0,
      snippet: extractWhatsAppText({ text: row.text, messageType: row.message_type }),
    };

    const owner = index.phone.get(phoneMatchKey(phone));
    if (owner) {
      // Same number can appear under more than one JID form (phone vs migrated); newest wins.
      const prev = matched.get(owner.personId);
      if (!prev || latest.macSeconds > prev.macSeconds) matched.set(owner.personId, latest);
      continue;
    }
    const name = isHumanPartnerName(row.partner_name) ? String(row.partner_name).trim() : null;
    const prev = unmatched.get(phone);
    if (!prev || latest.macSeconds > prev.macSeconds) unmatched.set(phone, { ...latest, name });
    if (jid) unmatchedJids.set(phone, jid);
  }

  // The TRUE first-message date per unsaved WhatsApp thread, unbounded by the recency cutoff, so a
  // long-standing WhatsApp relationship that merely resurfaced is not mistaken for a brand-new contact
  // and auto-filed into the "New" circle (see `ensureMessagesContact`). Best-effort: absence just means
  // "treat as possibly new".
  const earliestByJid = earliestSecondsByJid(db, [...unmatchedJids.values()]);
  for (const [phone, jid] of unmatchedJids) {
    const entry = unmatched.get(phone);
    const secs = earliestByJid.get(jid);
    if (entry && Number.isFinite(secs)) entry.firstSeenMacSeconds = secs;
  }

  // Self-introduced names: for unsaved threads WhatsApp couldn't name, look for a self-introduction in
  // the counterpart's recent inbound messages (a "-Dan Levitan" sign-off, "it's Dan", "my name is …")
  // so the inbox can SUGGEST adding them under that name. Suggestion ONLY — never auto-filed; the app
  // confirms (see `suggestedName` handling in the Today stream). Scoped to the no-name unsaved threads
  // to bound the scan, and the account owner's own name is rejected so "it's <me>" from an unknown
  // number can't file a stranger under the user's own identity.
  const needIntro = [];
  for (const [phone, jid] of unmatchedJids) {
    const entry = unmatched.get(phone);
    if (entry && !entry.name) needIntro.push([phone, jid]);
  }
  if (needIntro.length > 0) {
    const textsByJid = recentInboundTextsByJid(
      db,
      needIntro.map(([, jid]) => jid),
      cutoffMacSeconds,
    );
    const ownerLc = typeof ownerName === 'string' ? ownerName.trim().toLowerCase() : '';
    const reject = ownerLc ? (name) => name.toLowerCase() === ownerLc : undefined;
    for (const [phone, jid] of needIntro) {
      const texts = textsByJid.get(jid);
      if (!texts || texts.length === 0) continue;
      // Query is inbound-only + newest-first, so every row is the counterpart's and the newest
      // high-confidence hit wins (see `detectSelfIntroNameFromThread`).
      const hit = detectSelfIntroNameFromThread(
        texts.map((text) => ({ text, isFromMe: false })),
        { reject },
      );
      const entry = unmatched.get(phone);
      if (hit && entry) entry.suggestedName = hit.name;
    }
  }
  return { matched, unmatched };
}

/**
 * The earliest message mac-second per WhatsApp session JID, GROUP BY session, with NO recency cutoff —
 * the relationship's true first-contact date. Empty map on any error or empty input.
 * @returns {Map<string, number>} jid → earliest mac_seconds
 */
function earliestSecondsByJid(db, jids) {
  const out = new Map();
  if (!Array.isArray(jids) || jids.length === 0) return out;
  const escaped = jids
    .filter((j) => typeof j === 'string' && j.length > 0)
    .map((j) => `'${j.replace(/'/g, "''")}'`);
  if (escaped.length === 0) return out;
  const dateSecs = macDateSecondsExpr('m.ZMESSAGEDATE');
  const sql = `
SELECT s.ZCONTACTJID AS jid, MIN(${dateSecs}) AS first_mac_seconds
FROM ZWACHATSESSION s
JOIN ZWAMESSAGE m ON m.ZCHATSESSION = s.Z_PK
WHERE s.ZCONTACTJID IN (${escaped.join(',')})
GROUP BY s.Z_PK`;
  try {
    for (const r of db.prepare(sql).all()) {
      const jid = r && r.jid ? String(r.jid) : '';
      const secs = Number(r.first_mac_seconds);
      if (jid && Number.isFinite(secs)) out.set(jid, secs);
    }
  } catch {
    // Schema drift / locked read — degrade to no first-seen data rather than throwing.
  }
  return out;
}

/** How many recent INBOUND messages per unsaved thread we scan for a self-introduction. Bounded so a
 * long thread can't turn the inbox refresh into a full-table read; a self-intro is a greeting-era
 * message, so the newest handful is where it lives. */
const SELF_INTRO_SCAN_PER_THREAD = 25;

/**
 * The recent INBOUND message texts per unsaved WhatsApp session JID, newest first, capped per thread.
 * Used ONLY to detect a self-introduced name (see {@link detectSelfIntroNameFromThread}) for threads
 * WhatsApp couldn't name — so it is inbound-only (`ZISFROMME = 0`) and text-only (`ZTEXT NOT NULL`),
 * which also keeps media/system rows out. Empty map on any error or empty input (degrade to "no
 * suggestion", never throw). PURE read.
 * @returns {Map<string, string[]>} jid → inbound texts, newest first
 */
function recentInboundTextsByJid(db, jids, cutoffMacSeconds, perThread = SELF_INTRO_SCAN_PER_THREAD) {
  const out = new Map();
  if (!Array.isArray(jids) || jids.length === 0) return out;
  const escaped = jids
    .filter((j) => typeof j === 'string' && j.length > 0)
    .map((j) => `'${j.replace(/'/g, "''")}'`);
  if (escaped.length === 0) return out;
  const dateSecs = macDateSecondsExpr('m.ZMESSAGEDATE');
  const cap = Math.max(1, Math.min(200, Number(perThread) || SELF_INTRO_SCAN_PER_THREAD));
  // One flat, cutoff-bounded scan of inbound text rows for the target sessions, newest first; the
  // per-thread cap is applied in JS so a single busy thread can't crowd out the others.
  const sql = `
SELECT s.ZCONTACTJID AS jid, m.ZTEXT AS text
FROM ZWACHATSESSION s
JOIN ZWAMESSAGE m ON m.ZCHATSESSION = s.Z_PK
WHERE s.ZCONTACTJID IN (${escaped.join(',')})
  AND m.ZISFROMME = 0
  AND m.ZTEXT IS NOT NULL
  AND ${dateSecs} >= ${cutoffMacSeconds}
ORDER BY ${dateSecs} DESC`;
  try {
    for (const r of db.prepare(sql).all()) {
      const jid = r && r.jid ? String(r.jid) : '';
      const text = typeof r.text === 'string' ? r.text : '';
      if (!jid || !text) continue;
      const list = out.get(jid);
      if (list) {
        if (list.length < cap) list.push(text);
      } else {
        out.set(jid, [text]);
      }
    }
  } catch {
    // Schema drift / locked read — degrade to no self-intro data rather than throwing.
  }
  return out;
}

/**
 * Resolve the WhatsApp session PK(s) for one or more explicit group JIDs (e.g. "<id>@g.us"). Unlike
 * {@link resolveGroupSessionPks} — which finds groups a contact BELONGS to via membership — this maps
 * a KNOWN group directly to its session PK so its whole thread can be read, regardless of whether the
 * user's own phone is a phone-identifiable member. Read-only; degrades to [] on any error.
 * @param {object} db  a better-sqlite3 handle
 * @param {string[]} jids  group contact JIDs
 * @returns {number[]} matching session PKs
 */
function resolveSessionPksByJid(db, jids) {
  if (!Array.isArray(jids) || jids.length === 0) return [];
  const escaped = jids
    .filter((j) => typeof j === 'string' && j.length > 0)
    .map((j) => `'${j.replace(/'/g, "''")}'`);
  if (escaped.length === 0) return [];
  const sql = `SELECT Z_PK AS pk FROM ZWACHATSESSION WHERE ZCONTACTJID IN (${escaped.join(',')})`;
  try {
    return db
      .prepare(sql)
      .all()
      .map((r) => Number(r.pk))
      .filter((n) => Number.isFinite(n));
  } catch {
    return [];
  }
}

/**
 * PURE: from all group-member rows, resolve which GROUP session PKs the contact belongs to, matching
 * the contact's phone value(s) against members stored with a phone-based JID
 * ("<e164>@s.whatsapp.net"). Members stored under a privacy "@lid" JID cannot be matched by phone and
 * are skipped — the accepted, documented limitation of local group-membership resolution.
 *
 * @param {object[]} memberRows  `[{ session, jid }]` from buildGroupMemberQuery
 * @param {string[]} contactValues  the person's phone/email contact points
 * @returns {number[]} the group session PKs the contact is a (phone-identifiable) member of
 */
function resolveGroupSessionPks(memberRows, contactValues) {
  const keys = new Set();
  for (const v of contactValues || []) {
    if (!v || isEmail(v)) continue;
    const k = phoneMatchKey(v);
    if (k) keys.add(k);
  }
  if (keys.size === 0) return [];
  const pks = new Set();
  for (const row of memberRows || []) {
    const jid = row && row.jid;
    if (!jid || !String(jid).endsWith(PERSONAL_JID_SUFFIX)) continue; // only phone JIDs are matchable
    const phone = jidToPhone(jid);
    if (phone && keys.has(phoneMatchKey(phone)) && row.session != null) pks.add(Number(row.session));
  }
  return [...pks];
}

/** PURE: index group-member rows (optionally scoped to `groupPkSet`) by member row PK. */
function buildGroupMemberMap(memberRows, groupPkSet) {
  const map = new Map();
  for (const r of memberRows || []) {
    if (groupPkSet && !groupPkSet.has(Number(r.session))) continue;
    map.set(Number(r.pk), {
      jid: r.jid || null,
      contactName: r.contact_name || null,
      firstName: r.first_name || null,
    });
  }
  return map;
}

/** PURE: index the push-name directory by JID. */
function buildPushNameMap(pushNameRows) {
  const map = new Map();
  for (const r of pushNameRows || []) {
    if (r && r.jid && r.name) map.set(String(r.jid), String(r.name));
  }
  return map;
}

/**
 * PURE: resolve a human sender NAME for a group message. Priority: the group member's locally-stored
 * contact name, then their first name, then their broadcast push name (by member JID or the message's
 * ZFROMJID), then — only for a phone-based JID — the "+e164" number. Returns null when nothing is
 * known (the UI then shows a neutral "Someone").
 *
 * @param {number|null} memberPk   `ZWAMESSAGE.ZGROUPMEMBER`
 * @param {string|null} fromJid    `ZWAMESSAGE.ZFROMJID`
 * @param {Map} memberMap  member-PK → { jid, contactName, firstName }
 * @param {Map} pushMap    JID → push name
 * @returns {string|null}
 */
function resolveWaSenderName(memberPk, fromJid, memberMap, pushMap) {
  const member = memberPk != null && memberMap ? memberMap.get(Number(memberPk)) : null;
  const jid = (member && member.jid) || fromJid || null;
  if (member) {
    if (member.contactName && member.contactName.trim()) return member.contactName.trim();
    if (member.firstName && member.firstName.trim()) return member.firstName.trim();
  }
  if (jid && pushMap && pushMap.has(String(jid))) return pushMap.get(String(jid));
  if (jid && String(jid).endsWith(PERSONAL_JID_SUFFIX)) {
    const phone = jidToPhone(jid);
    if (phone) return `+${phone}`;
  }
  return null;
}

/**
 * Match the caller's contact points to WhatsApp 1:1 session PKs. WhatsApp is phone-only, so email
 * values are ignored and phones are compared on the shared last-10-digit `phoneMatchKey` (so
 * "+1 604 555-1234" matches a JID of "16045551234@s.whatsapp.net"). The phone is recovered from BOTH
 * phone-JID and privacy-LID sessions (see {@link personalPhoneFromSession}), so a person whose chat
 * migrated to a "@lid" identity still resolves to their thread. Returns the numeric session PKs whose
 * phone matches ANY of the person's phone values.
 *
 * @param {{ prepare: (sql: string) => { all: () => object[] } }} db  injected read handle
 * @param {string[]} contactValues  the person's phone/email contact points
 * @returns {number[]}
 */
function resolveSessionPks(db, contactValues) {
  const keys = new Set();
  for (const v of contactValues || []) {
    if (!v || isEmail(v)) continue;
    const k = phoneMatchKey(v);
    if (k) keys.add(k);
  }
  if (keys.size === 0) return [];
  const pks = [];
  for (const row of db.prepare(buildSessionQuery()).all()) {
    const phone = personalPhoneFromSession(row.jid, row.identifier);
    if (phone && keys.has(phoneMatchKey(phone))) pks.push(Number(row.pk));
  }
  return pks;
}

/**
 * Read ONE bounded page of a person's 1:1 WhatsApp thread as normalized timeline items. DB-touching
 * but injectable: pass a read handle exposing `prepare(sql).all()` (tests inject a fake; the desktop
 * shell injects a real read-only better-sqlite3 handle). Returns `{ items, scanCapped }`, where
 * `items` carry `source: 'whatsapp'` and the shared timeline shape so they merge with Messages items,
 * and `scanCapped` is true when the bounded scan filled `scanLimit` (older rows may remain).
 *
 * Includes BOTH the person's 1:1 thread AND the group chats they participate in (best-effort — see
 * `resolveGroupSessionPks`). Each item: `{ source, id, messageRowId, text, isFromMe, macSeconds,
 * date, isGroup, chatId, chatName, senderName }` — `text` via `extractWhatsAppText` (real body or a
 * media placeholder), `isFromMe` from `ZISFROMME`, timestamps from `ZMESSAGEDATE` (Core Data → UTC).
 * For group rows, `chatName` is the group subject and `senderName` attributes the message to whoever
 * sent it (null for the user's own messages and for 1:1 rows). Order is the raw newest-first scan
 * order; the combined-thread orchestrator re-sorts ascending after merging with Messages.
 *
 * Group resolution is independently guarded: if the group schema is absent/unreadable it degrades to
 * the 1:1 thread and reports `groupsAvailable:false` (never throws for group-only failures).
 *
 * @param {object}   opts
 * @param {object}   opts.db                injected read handle (`prepare(sql).all()`)
 * @param {string[]} opts.contactValues     the person's phone/email contact points
 * @param {number}   opts.cutoffMacSeconds  lookback floor (mac-seconds)
 * @param {number}   [opts.scanLimit]       max rows examined this page
 * @param {number}   [opts.beforeMacSeconds] recency cursor — only rows strictly older than this
 * @param {string}   [opts.mediaRoot]       root that ZWAMEDIAITEM paths resolve under (`<container>/Message`)
 * @param {Function} [opts.existsSync]      fs seam for media presence (tests inject a fake)
 * @param {Function} [opts.statSync]        fs seam for the inline-video size gate
 * @returns {{ items: object[], scanCapped: boolean, groupsAvailable: boolean }}
 */
function readWhatsAppThread({
  db,
  contactValues,
  groupJids,
  cutoffMacSeconds,
  scanLimit = DEFAULT_THREAD_SCAN_LIMIT,
  beforeMacSeconds,
  mediaRoot = path.join(DEFAULT_WHATSAPP_CONTAINER, WHATSAPP_MEDIA_SUBDIR),
  existsSync = fs.existsSync,
  statSync = fs.statSync,
}) {
  const onePks = resolveSessionPks(db, contactValues);

  // Group membership + sender attribution is best-effort and independently guarded. WhatsApp's shift
  // to privacy "@lid" member JIDs means only phone-JID group members are matchable by phone, and the
  // group schema drifts across app versions; any failure here drops groups (keeping the 1:1 thread)
  // and flags groupsAvailable:false.
  let groupPks = [];
  let groupsAvailable = true;
  let memberMap = new Map();
  let pushMap = new Map();
  const sessionName = new Map();
  try {
    const memberRows = db.prepare(buildGroupMemberQuery()).all();
    groupPks = resolveGroupSessionPks(memberRows, contactValues);
    // Explicit group JIDs (opening a KNOWN group directly, e.g. from the Today inbox) join by session
    // PK rather than by membership, so a group whose only phone-identifiable member is unmatchable
    // still opens. Merge + dedupe with the membership-derived PKs.
    if (Array.isArray(groupJids) && groupJids.length > 0) {
      const byJid = resolveSessionPksByJid(db, groupJids);
      if (byJid.length > 0) groupPks = [...new Set([...groupPks.map(Number), ...byJid])];
    }
    if (groupPks.length > 0) {
      const groupPkSet = new Set(groupPks.map(Number));
      memberMap = buildGroupMemberMap(memberRows, groupPkSet);
      pushMap = buildPushNameMap(db.prepare(buildPushNameQuery()).all());
      for (const s of db.prepare(buildSessionMetaQuery()).all()) {
        if (groupPkSet.has(Number(s.pk))) sessionName.set(Number(s.pk), s.name || null);
      }
    }
  } catch {
    groupPks = [];
    groupsAvailable = false;
    memberMap = new Map();
    pushMap = new Map();
    sessionName.clear();
  }

  const allPks = [...onePks, ...groupPks];
  if (allPks.length === 0) return { items: [], scanCapped: false, groupsAvailable };

  const groupPkSet = new Set(groupPks.map(Number));
  const rows = db.prepare(buildThreadQuery(allPks, cutoffMacSeconds, scanLimit, beforeMacSeconds)).all();
  const items = rows.map((r) => {
    const session = r.session != null ? Number(r.session) : null;
    const isGroup = session != null && groupPkSet.has(session);
    const isFromMe = !!r.is_from_me;
    // Media ref (photo / GIF / video poster), resolved off disk and encoded downstream by the shared
    // `enrichPageAttachments` pass — so only the WINDOWED page ever reads files.
    const mediaRef = whatsappMediaRef(
      {
        messageType: r.message_type,
        mediaPath: r.media_path,
        thumbPath: r.thumb_path,
        mediaMime: r.media_mime,
        aspectRatio: r.aspect_ratio,
      },
      { mediaRoot, existsSync, statSync },
    );
    const type = r.message_type != null ? Number(r.message_type) : null;
    const rawText = typeof r.text === 'string' && r.text.trim().length > 0 ? r.text : null;
    const item = {
      source: 'whatsapp',
      id: `whatsapp:${Number(r.rowid)}`,
      messageRowId: Number(r.rowid),
      text: extractWhatsAppText({ text: r.text, messageType: r.message_type }),
      isFromMe,
      macSeconds: r.mac_seconds,
      date: macAbsoluteToDate(r.mac_seconds).toISOString(),
      isGroup,
      chatId: isGroup ? session : null,
      chatName: isGroup ? sessionName.get(session) || null : null,
      senderName: isGroup && !isFromMe ? resolveWaSenderName(r.group_member, r.from_jid, memberMap, pushMap) : null,
    };
    if (mediaRef) {
      item._imageRefs = [mediaRef];
      // The bracketed placeholder ("[Photo]", "[GIF]") exists so a media row is never blank, and it
      // becomes redundant chrome once the picture itself renders. But whether it renders is only known
      // AFTER encoding (the file can still be unreadable), so flag the intent and let
      // `enrichPageAttachments` drop the text only on success — otherwise a failed encode would leave
      // a bubble containing nothing at all, the very thing the placeholder is there to prevent.
      //
      // Two rows keep their text regardless: one with a real caption (never ours to remove), and a
      // real video, where the attachment is just a still frame and the label is what says it plays.
      if (!rawText && type !== WA_TYPE_VIDEO) item._placeholderOnly = true;
    }
    return item;
  });
  return { items, scanCapped: rows.length >= scanLimit, groupsAvailable };
}

// ── WhatsApp profile-photo resolution ─────────────────────────────────────────────────────────────
//
// WhatsApp's own profile photos are on disk and recoverable via a two-DB join that AddressBook can't
// provide (a WhatsApp-only contact has an empty Contacts card). Chain, all read-only:
//   1. phone digits (no '+')  → lid   via  LID.sqlite         ZWAZACCOUNT (ZPHONENUMBER → ZIDENTIFIER)
//   2. lid ("<lid>@lid")      → path  via  ChatStorage.sqlite ZWAPROFILEPICTUREITEM (ZJID → ZPATH)
//   3. path ("Media/Profile/…") → the on-disk file: the full-res ZPATH usually does NOT exist but the
//      "<ZPATH>.thumb" sibling (a valid 96×96 JPEG) DOES, so read the thumb first, full-res second.
// Everything degrades silently: a missing container / DB / file yields no photo, never a throw.

/** SQL: every phone→identifier row in LID.sqlite's ZWAZACCOUNT. */
function buildAccountQuery() {
  return `
SELECT ZPHONENUMBER AS phone,
       ZIDENTIFIER  AS jid
FROM ZWAZACCOUNT
WHERE ZPHONENUMBER IS NOT NULL AND ZIDENTIFIER IS NOT NULL
`;
}

/** SQL: every JID→path row in ChatStorage.sqlite's ZWAPROFILEPICTUREITEM (path present). */
function buildProfilePictureQuery() {
  return `
SELECT ZJID  AS jid,
       ZPATH AS path
FROM ZWAPROFILEPICTUREITEM
WHERE ZPATH IS NOT NULL AND ZPATH <> ''
`;
}

/**
 * PURE: true when `jid` can name a PERSON's profile photo file. Excludes `a_`-prefixed rows (avatar/
 * blob rows that don't point at a file) and group/newsletter JIDs (@g.us / @newsletter). A phone-JID
 * ("<phone>@s.whatsapp.net") or a lid-JID ("<lid>@lid") both pass.
 */
function isPersonPhotoJid(jid) {
  if (!jid || typeof jid !== 'string') return false;
  if (jid.startsWith('a_')) return false;
  if (jid.endsWith(GROUP_JID_SUFFIX) || jid.endsWith(NEWSLETTER_JID_SUFFIX)) return false;
  return true;
}

/**
 * PURE: index ZWAZACCOUNT rows into `phoneMatchKey → { jid: "<lid>@lid", phone: digits }`. Optionally
 * scoped to `wantedKeys` (a Set of phoneMatchKeys) so a large account table (thousands of rows) only
 * keeps the handles we're resolving. First writer wins per key (stable). `phone` is retained so the
 * secondary phone-JID lookup can be built even when the primary lid lookup misses.
 */
function buildLidByPhoneKey(accountRows, wantedKeys) {
  const want = wantedKeys instanceof Set ? wantedKeys : null;
  const map = new Map();
  for (const r of accountRows || []) {
    const phone = String(r && r.phone != null ? r.phone : '').replace(/\D/g, '');
    const jid = r && r.jid != null ? String(r.jid) : '';
    if (!phone || !jid) continue;
    const key = phoneMatchKey(phone);
    if (!key) continue;
    if (want && !want.has(key)) continue;
    if (!map.has(key)) map.set(key, { jid, phone });
  }
  return map;
}

/**
 * PURE: index ZWAPROFILEPICTUREITEM rows into `jid → ZPATH`, keeping only person JIDs (see
 * {@link isPersonPhotoJid}). First writer wins per JID (stable).
 */
function buildPhotoPathByJid(profileRows) {
  const map = new Map();
  for (const r of profileRows || []) {
    const jid = r && r.jid != null ? String(r.jid) : '';
    const p = r && r.path != null ? String(r.path) : '';
    if (!jid || !p || !isPersonPhotoJid(jid)) continue;
    if (!map.has(jid)) map.set(jid, p);
  }
  return map;
}

/**
 * Resolve a container-relative WhatsApp `ZPATH` to the absolute image file to read: the `<path>.thumb`
 * sibling if it exists, else the full-res `<path>`, else null. `existsSync` is injected (default the
 * real fs) so it unit-tests without touching disk. The container-escape guard (absolute paths and
 * `..` traversal that resolve outside `containerDir` are rejected) keeps a malformed ZPATH from ever
 * reading a file outside the WhatsApp container. Never throws.
 */
function resolveWhatsAppPhotoFile(relPath, containerDir, { existsSync = fs.existsSync } = {}) {
  if (!relPath || !containerDir) return null;
  const rel = String(relPath);
  if (path.isAbsolute(rel)) return null;
  const base = path.resolve(containerDir);
  const resolved = path.resolve(base, rel);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null; // escaped the container
  const thumb = `${resolved}.thumb`;
  try {
    if (existsSync(thumb)) return thumb;
  } catch {
    /* treat an existsSync failure as absent */
  }
  try {
    if (existsSync(resolved)) return resolved;
  } catch {
    /* treat an existsSync failure as absent */
  }
  return null;
}

/**
 * PURE (fs-only): from already-read ZWAZACCOUNT + ZWAPROFILEPICTUREITEM rows, build
 * `phoneMatchKey → absolute image file path` for the `wantedKeys`. lid is the PRIMARY join; the
 * phone-JID form ("<phone>@s.whatsapp.net") is a rare SECONDARY. Only keys whose resolved file
 * actually exists on disk are emitted.
 */
function buildWhatsAppPhotoPathIndexFromRows({
  accountRows,
  profileRows,
  wantedKeys,
  containerDir,
  existsSync = fs.existsSync,
}) {
  const lidByKey = buildLidByPhoneKey(accountRows, wantedKeys);
  const pathByJid = buildPhotoPathByJid(profileRows);
  const out = new Map();
  for (const [key, info] of lidByKey) {
    let rel = pathByJid.get(info.jid); // primary: the lid JID
    if (!rel && info.phone) rel = pathByJid.get(`${info.phone}${PERSONAL_JID_SUFFIX}`); // secondary
    if (!rel) continue;
    const file = resolveWhatsAppPhotoFile(rel, containerDir, { existsSync });
    if (file) out.set(key, file);
  }
  return out;
}

/**
 * Normalize the caller's phone values into the Set of phoneMatchKeys to resolve (emails ignored —
 * WhatsApp is phone-only). Shared by the path-index and data-URI builders.
 */
function wantedPhoneKeys(phoneValues) {
  const keys = new Set();
  for (const v of phoneValues || []) {
    if (v == null) continue;
    const s = String(v);
    if (isEmail(s)) continue;
    const k = phoneMatchKey(s);
    if (k) keys.add(k);
  }
  return keys;
}

/**
 * Build `phoneMatchKey → absolute image file path` for the given phone values by opening LID.sqlite +
 * ChatStorage.sqlite READ-ONLY (mirroring the existing WhatsApp reader: `openReadonly`, which sets
 * `query_only` and a busy timeout so a running WhatsApp with a WAL is read safely and never mutated).
 * Returns file PATHS (not bytes) so a caller can compute a cheap change key / read lazily. Degrades to
 * an EMPTY map on ANY miss (container/DB/file absent or unreadable) and NEVER throws.
 *
 * `openDb` / `existsSync` are injected (defaults the real ones) so the DB-touching path unit-tests
 * with fakes.
 *
 * @param {Iterable<string>} phoneValues  the contact phone values to resolve
 * @param {object} [opts]
 * @param {string} [opts.chatDbPath]   ChatStorage.sqlite path (default the real store)
 * @param {string} [opts.lidDbPath]    LID.sqlite path (default: sibling of chatDbPath)
 * @param {string} [opts.containerDir] media container dir (default: dirname(chatDbPath))
 * @param {(p:string)=>{prepare:Function,close:Function}} [opts.openDb]  read-only opener
 * @param {(p:string)=>boolean} [opts.existsSync]
 * @returns {Map<string,string>}
 */
function buildWhatsAppPhotoPathIndex(phoneValues, opts = {}) {
  const chatDbPath = opts.chatDbPath || DEFAULT_WHATSAPP_DB;
  const containerDir = opts.containerDir || path.dirname(chatDbPath);
  const lidDbPath = opts.lidDbPath || path.join(containerDir, 'LID.sqlite');
  const existsSync = opts.existsSync || fs.existsSync;
  const open = opts.openDb || openReadonly;

  const wanted = wantedPhoneKeys(phoneValues);
  if (wanted.size === 0) return new Map();

  let accountRows = [];
  let profileRows = [];
  try {
    if (!existsSync(lidDbPath) || !existsSync(chatDbPath)) return new Map();
    let db = open(lidDbPath);
    try {
      accountRows = db.prepare(buildAccountQuery()).all();
    } finally {
      try {
        db.close();
      } catch {
        /* best-effort close */
      }
    }
    db = open(chatDbPath);
    try {
      profileRows = db.prepare(buildProfilePictureQuery()).all();
    } finally {
      try {
        db.close();
      } catch {
        /* best-effort close */
      }
    }
  } catch {
    return new Map(); // missing/locked/odd-schema store → no photos, never throw
  }

  try {
    return buildWhatsAppPhotoPathIndexFromRows({
      accountRows,
      profileRows,
      wantedKeys: wanted,
      containerDir,
      existsSync,
    });
  } catch {
    return new Map();
  }
}

/**
 * Read a resolved WhatsApp photo file and emit a JPEG `data:` URI, or null. A `.thumb` (already a small
 * 96×96 JPEG) is base64'd RAW (no `sips` re-encode) to match how AddressBook thumbnails are emitted
 * while avoiding a subprocess spawn per contact; a full-res fallback is downscaled via the shared
 * `sips` thumbnailer. `readFileSync` is injected for tests. Never throws.
 */
function whatsAppPhotoFileToDataUri(absPath, { readFileSync = fs.readFileSync } = {}) {
  if (!absPath) return null;
  let bytes;
  try {
    bytes = readFileSync(absPath);
  } catch {
    return null;
  }
  if (!bytes || !bytes.length) return null;
  // eslint-disable-next-line global-require
  const { rawJpegDataUri, thumbnailDataUri } = require('../contacts');
  if (String(absPath).endsWith('.thumb')) {
    return rawJpegDataUri(bytes) || thumbnailDataUri(bytes) || null;
  }
  return thumbnailDataUri(bytes) || rawJpegDataUri(bytes) || null;
}

/**
 * Build `phoneMatchKey → JPEG data URI` for the given phone values: the batched, single-pass form of
 * the reader (one pair of queries for all handles, not N per-contact opens). Degrades to an EMPTY map
 * on any miss and NEVER throws. `readFileSync` (and the path-index injectables) can be overridden for
 * tests.
 */
function buildWhatsAppPhotoIndex(phoneValues, opts = {}) {
  const pathIndex = buildWhatsAppPhotoPathIndex(phoneValues, opts);
  const out = new Map();
  for (const [key, file] of pathIndex) {
    const uri = whatsAppPhotoFileToDataUri(file, opts);
    if (uri) out.set(key, uri);
  }
  return out;
}

/**
 * Memo for the {@link WhatsAppSource#isAvailable} read probe, keyed by store path.
 *
 * `canRead` OPENS ChatStorage.sqlite, prepares a statement, runs it and closes again — on a real
 * 30MB store that measured 387ms, and it was the single largest `prepare` cost in a profile of the
 * desktop main process, because a fresh `WhatsAppSource(...).isAvailable()` runs on EVERY thread open
 * (see lib/messages.js getThread) as well as the source checklist. The answer is a capability, not
 * data: if the file opened and had the expected schema a moment ago, it still does. Short TTL so a
 * genuinely broken/upgraded store is re-probed soon, and callers that need certainty can clear it via
 * {@link resetWhatsAppAvailabilityCache}.
 */
const READABLE_PROBE_TTL_MS = 60 * 1000;
const readableProbeCache = new Map();

/** Drop the availability memo (tests, and any caller that just replaced the store). */
function resetWhatsAppAvailabilityCache() {
  readableProbeCache.clear();
}

class WhatsAppSource extends MessageSource {
  constructor(dbPath = DEFAULT_WHATSAPP_DB, { lidDbPath, containerDir } = {}) {
    super();
    this.sourceName = 'whatsapp';
    this.dbPath = dbPath;
    // The media container + LID store are siblings of ChatStorage.sqlite; derive them so a test that
    // points dbPath at a temp fixture automatically finds the matching LID.sqlite + Media/ dir.
    this.containerDir = containerDir || path.dirname(dbPath);
    this.lidDbPath = lidDbPath || path.join(this.containerDir, 'LID.sqlite');
  }

  isAvailable() {
    // The existence check stays LIVE (a stat is free), so a removed store is reported immediately and
    // the memo below can never answer "available" for a file that's gone.
    if (!fs.existsSync(this.dbPath)) {
      return false;
    }
    const cached = readableProbeCache.get(this.dbPath);
    if (cached && Date.now() - cached.at < READABLE_PROBE_TTL_MS) {
      return cached.readable;
    }
    const readable = canRead(this.dbPath, 'SELECT 1 FROM ZWACHATSESSION LIMIT 1');
    readableProbeCache.set(this.dbPath, { at: Date.now(), readable });
    return readable;
  }

  fetchContacts(since) {
    const cutoffMacSeconds = dateToMacSeconds(since);
    const rows = queryDb(this.dbPath, buildAggQuery(cutoffMacSeconds));

    const contacts = [];
    for (const row of rows) {
      const handle = jidToPhone(row.jid);
      const lastMacSeconds = row.last_mac_seconds;
      if (!handle || lastMacSeconds === null || lastMacSeconds === undefined) {
        continue;
      }
      contacts.push({
        handle,
        // WhatsApp 1:1 JIDs are always phone-based, so every handle is a phone.
        handleType: HANDLE_PHONE,
        messageCount: Number(row.message_count),
        // last_mac_seconds is already normalized to seconds-since-2001 by the query.
        lastContacted: macAbsoluteToDate(lastMacSeconds),
        source: this.sourceName,
        // Fallback avatar (filled below): a WhatsApp-derived photo used by the pipeline ONLY when the
        // Contacts card carries no likeness — so a WhatsApp-only contact still gets a face. '' when
        // WhatsApp has no photo / the store is unreadable.
        photo: '',
      });
    }

    // Best-effort WhatsApp profile-photo enrichment. One batched pair of queries for all handles, fully
    // guarded so a missing/locked WhatsApp store degrades to today's behavior (no photos), never a throw.
    try {
      const photoIndex = buildWhatsAppPhotoIndex(
        contacts.map((c) => c.handle),
        { chatDbPath: this.dbPath, lidDbPath: this.lidDbPath, containerDir: this.containerDir },
      );
      if (photoIndex.size > 0) {
        for (const c of contacts) {
          const uri = photoIndex.get(phoneMatchKey(c.handle));
          if (uri) c.photo = uri;
        }
      }
    } catch {
      /* WhatsApp photo store unavailable → leave every photo '' (no regression) */
    }

    return contacts;
  }
}

module.exports = {
  WhatsAppSource,
  resetWhatsAppAvailabilityCache,
  DEFAULT_WHATSAPP_DB,
  DEFAULT_WHATSAPP_CONTAINER,
  DEFAULT_WHATSAPP_LID_DB,
  buildAggQuery,
  jidToPhone,
  personalPhoneFromSession,
  isGroupJid,
  // WhatsApp profile-photo reader
  buildAccountQuery,
  buildProfilePictureQuery,
  isPersonPhotoJid,
  buildLidByPhoneKey,
  buildPhotoPathByJid,
  resolveWhatsAppPhotoFile,
  buildWhatsAppPhotoPathIndexFromRows,
  buildWhatsAppPhotoPathIndex,
  whatsAppPhotoFileToDataUri,
  buildWhatsAppPhotoIndex,
  extractWhatsAppText,
  whatsappMediaRef,
  WHATSAPP_MEDIA_SUBDIR,
  WHATSAPP_INLINE_VIDEO_MAX_BYTES,
  buildSessionQuery,
  buildSessionMetaQuery,
  buildGroupMemberQuery,
  buildPushNameQuery,
  buildThreadQuery,
  resolveSessionPks,
  resolveGroupSessionPks,
  buildGroupMemberMap,
  buildPushNameMap,
  resolveWaSenderName,
  readWhatsAppThread,
  // Recent per-thread state for the Today unified inbox
  buildRecentSessionsQuery,
  isHumanPartnerName,
  recentInboundTextsByJid,
  readRecentWhatsAppThreads,
  readRecentWhatsAppGroups,
  WA_MESSAGE_TYPE_PLACEHOLDERS,
  DEFAULT_THREAD_SCAN_LIMIT,
};
