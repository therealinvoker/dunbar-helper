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
const { queryDb, canRead } = require('../sqlite');
const {
  dateToMacSeconds,
  macAbsoluteToDate,
  macDateSecondsExpr,
  isEmail,
  phoneMatchKey,
} = require('../utils');
const { MessageSource } = require('./base');

const DEFAULT_WHATSAPP_DB = path.join(
  os.homedir(),
  'Library',
  'Group Containers',
  'group.net.whatsapp.WhatsApp.shared',
  'ChatStorage.sqlite',
);

// The JID suffix that marks a 1:1 (person) chat. Group chats end in "@g.us".
const PERSONAL_JID_SUFFIX = '@s.whatsapp.net';
// The JID suffix that marks a GROUP chat session (e.g. "12036...@g.us").
const GROUP_JID_SUFFIX = '@g.us';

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

/** Build the SQL that lists every 1:1 (person) chat session's PK + JID, so we can match in JS. */
function buildSessionQuery() {
  return `
SELECT
    Z_PK          AS pk,
    ZCONTACTJID   AS jid
FROM ZWACHATSESSION
WHERE ZCONTACTJID LIKE '%${PERSONAL_JID_SUFFIX}'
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
    ${dateSecs}     AS mac_seconds
FROM ZWAMESSAGE m
WHERE m.ZCHATSESSION IN (${idList})
  AND ${dateSecs} >= ${cutoffMacSeconds}${cursorClause}
ORDER BY mac_seconds DESC
LIMIT ${scanLimit}
`;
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
 * "+1 604 555-1234" matches a JID of "16045551234@s.whatsapp.net"). Returns the numeric session PKs
 * whose JID phone matches ANY of the person's phone values.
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
    const phone = jidToPhone(row.jid);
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
 * @returns {{ items: object[], scanCapped: boolean, groupsAvailable: boolean }}
 */
function readWhatsAppThread({
  db,
  contactValues,
  cutoffMacSeconds,
  scanLimit = DEFAULT_THREAD_SCAN_LIMIT,
  beforeMacSeconds,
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
    return {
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
  });
  return { items, scanCapped: rows.length >= scanLimit, groupsAvailable };
}

class WhatsAppSource extends MessageSource {
  constructor(dbPath = DEFAULT_WHATSAPP_DB) {
    super();
    this.sourceName = 'whatsapp';
    this.dbPath = dbPath;
  }

  isAvailable() {
    if (!fs.existsSync(this.dbPath)) {
      return false;
    }
    return canRead(this.dbPath, 'SELECT 1 FROM ZWACHATSESSION LIMIT 1');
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
      });
    }
    return contacts;
  }
}

module.exports = {
  WhatsAppSource,
  DEFAULT_WHATSAPP_DB,
  buildAggQuery,
  jidToPhone,
  isGroupJid,
  extractWhatsAppText,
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
  WA_MESSAGE_TYPE_PLACEHOLDERS,
  DEFAULT_THREAD_SCAN_LIMIT,
};
