'use strict';

// Build a synthetic chat.db (and matching AddressBook) that mimics the real schema.
// Node port of tests/make_fixture.py.
//
// Used to prove the query / aggregation / timestamp-conversion / CSV path end-to-end without
// needing Full Disk Access to the real ~/Library/Messages/chat.db. Fixtures are created with the
// same better-sqlite3 dependency the helper reads with -- no system binaries involved.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { strToU8, zipSync } = require('fflate');

const MAC_EPOCH_OFFSET = 978_307_200;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Encode a real UTF-8 string into the latin1 double-encoding Meta produces ("José" -> "JosÃ©"). */
function mojibake(s) {
  return String.fromCharCode(...strToU8(s));
}

/** UTC Date -> nanoseconds since 2001 (modern chat.db format). Exact via BigInt. */
function toMacNs(date) {
  const msSince2001 = BigInt(date.getTime()) - BigInt(MAC_EPOCH_OFFSET) * 1000n;
  return msSince2001 * 1_000_000n; // BigInt
}

/** UTC Date -> seconds since 2001 (legacy chat.db format). */
function toMacSeconds(date) {
  return Math.trunc(date.getTime() / 1000 - MAC_EPOCH_OFFSET);
}

function sqlStr(value) {
  if (value === null || value === undefined) return 'NULL';
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runSqlite(dbPath, sql) {
  if (fs.existsSync(dbPath)) fs.rmSync(dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function buildChatDb(dbPath) {
  const now = Date.now();
  const at = (days) => new Date(now - days * DAY_MS);

  const handles = [
    [1, '+1 (555) 111-2222', 'iMessage'],
    [2, 'alice@icloud.com', 'iMessage'],
    [3, '+15553334444', 'SMS'],
    [4, '+1-555-777-8888', 'iMessage'],
    [5, '+15550000001', 'iMessage'],
    [6, '+15550000002', 'iMessage'],
    [7, '+15559998888', 'SMS'],
  ];

  const chats = [
    [1, 'chat-alice-phone', 45],
    [2, 'chat-alice-email', 45],
    [3, 'chat-bob', 45],
    [4, 'chat-carol', 45],
    [5, 'chat-group', 43],
    [6, 'chat-frank', 45],
  ];

  const chatHandles = [
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 4],
    [5, 5], // group has TWO handles -> excluded
    [5, 6],
    [6, 7],
  ];

  const messages = []; // [mid, dateLiteral, handleId, isFromMe]
  const cmj = []; // [chatId, mid]
  let mid = 1;

  const addMsgs = (chatId, handleId, count, lastDate, legacy = false) => {
    for (let i = 0; i < count; i += 1) {
      const dt = new Date(lastDate.getTime() - i * DAY_MS);
      const val = legacy ? String(toMacSeconds(dt)) : toMacNs(dt).toString();
      messages.push([mid, val, handleId, i % 2]);
      cmj.push([chatId, mid]);
      mid += 1;
    }
  };

  // Alice phone: 30 msgs (ns), most recent 2 days ago.
  addMsgs(1, 1, 30, at(2));
  // Alice email: 12 msgs (LEGACY seconds), most recent 1 day ago -> merges with Alice phone.
  addMsgs(2, 2, 12, at(1), true);
  // Bob: 8 msgs (ns), most recent 10 days ago.
  addMsgs(3, 3, 8, at(10));
  // Carol (not in contacts): 5 msgs (ns), most recent 100 days ago.
  addMsgs(4, 4, 5, at(100));
  // GROUP chat: 50 msgs across Dave/Erin -> must be excluded entirely.
  addMsgs(5, 5, 25, at(3));
  addMsgs(5, 6, 25, at(4));
  // Frank: old, 7 years ago -> outside default 5y lookback, must be filtered out.
  addMsgs(6, 7, 9, at(365 * 7));

  const sql = `
CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, style INTEGER);
CREATE TABLE message (ROWID INTEGER PRIMARY KEY, date INTEGER, handle_id INTEGER, is_from_me INTEGER);
CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
BEGIN;
${handles
  .map((h) => `INSERT INTO handle (ROWID, id, service) VALUES (${h[0]}, ${sqlStr(h[1])}, ${sqlStr(h[2])});`)
  .join('\n')}
${chats
  .map((c) => `INSERT INTO chat (ROWID, guid, style) VALUES (${c[0]}, ${sqlStr(c[1])}, ${c[2]});`)
  .join('\n')}
${chatHandles
  .map((ch) => `INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (${ch[0]}, ${ch[1]});`)
  .join('\n')}
${messages
  .map(
    (m) =>
      `INSERT INTO message (ROWID, date, handle_id, is_from_me) VALUES (${m[0]}, ${m[1]}, ${m[2]}, ${m[3]});`,
  )
  .join('\n')}
${cmj
  .map((c) => `INSERT INTO chat_message_join (chat_id, message_id) VALUES (${c[0]}, ${c[1]});`)
  .join('\n')}
COMMIT;
`;
  runSqlite(dbPath, sql);
}

// Build a synthetic WhatsApp ChatStorage.sqlite mimicking the native macOS app's Core Data schema.
// Proves: group (@g.us) exclusion, lookback filtering, COUNT + MAX(date) per session, ns-vs-seconds
// timestamp normalization, and JID -> E.164 phone extraction that merges with iMessage by phone.
function buildWhatsAppDb(dbPath) {
  const now = Date.now();
  const at = (days) => new Date(now - days * DAY_MS);

  // [Z_PK, ZCONTACTJID, ZSESSIONTYPE, ZPARTNERNAME]
  const sessions = [
    [1, '15551112222@s.whatsapp.net', 0, 'Alice Anderson'], // matches Alice's Contacts phone -> merges
    [2, '15550009999@s.whatsapp.net', 0, 'Dana Doe'], // 1:1, not in Contacts
    [3, '120363000000000001@g.us', 1, 'Weekend Crew'], // GROUP -> excluded
    [4, '15551110000@s.whatsapp.net', 0, 'Old Pal'], // 1:1 but outside the lookback window
  ];

  const messages = []; // [zpk, sessionPk, dateLiteral, isFromMe]
  let zpk = 1;
  const addMsgs = (sessionPk, count, lastDate, legacy = false) => {
    for (let i = 0; i < count; i += 1) {
      const dt = new Date(lastDate.getTime() - i * DAY_MS);
      const val = legacy ? String(toMacSeconds(dt)) : toMacNs(dt).toString();
      messages.push([zpk, sessionPk, val, i % 2]);
      zpk += 1;
    }
  };

  // Alice: 6 msgs (ns form), most recent 1 day ago -> merges with her iMessage rows by phone.
  addMsgs(1, 6, at(1));
  // Dana: 4 msgs (LEGACY seconds form), most recent 5 days ago -> proves seconds normalization.
  addMsgs(2, 4, at(5), true);
  // GROUP: 10 msgs, recent -> must be excluded entirely by the @s.whatsapp.net filter.
  addMsgs(3, 10, at(2));
  // Old Pal: 3 msgs, 7 years ago -> outside default 5y lookback, must be filtered out.
  addMsgs(4, 3, at(365 * 7));

  const sql = `
CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZSESSIONTYPE INTEGER, ZPARTNERNAME TEXT);
CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMESSAGEDATE, ZISFROMME INTEGER);
BEGIN;
${sessions
  .map(
    (s) =>
      `INSERT INTO ZWACHATSESSION (Z_PK, ZCONTACTJID, ZSESSIONTYPE, ZPARTNERNAME) VALUES (${s[0]}, ${sqlStr(s[1])}, ${s[2]}, ${sqlStr(s[3])});`,
  )
  .join('\n')}
${messages
  .map(
    (m) =>
      `INSERT INTO ZWAMESSAGE (Z_PK, ZCHATSESSION, ZMESSAGEDATE, ZISFROMME) VALUES (${m[0]}, ${m[1]}, ${m[2]}, ${m[3]});`,
  )
  .join('\n')}
COMMIT;
`;
  runSqlite(dbPath, sql);
}

// Build a synthetic WhatsApp SHARED CONTAINER for the profile-photo reader: ChatStorage.sqlite (with
// the 1:1 message tables AND ZWAPROFILEPICTUREITEM), a sibling LID.sqlite (ZWAZACCOUNT phone→lid map),
// and the on-disk Media/Profile thumbnail files. Mirrors the real Group Container layout so the reader
// resolves phone → lid → ZPATH → "<ZPATH>.thumb" end-to-end. Proves: lid-primary + phone-JID-secondary
// joins, `.thumb` chosen over a missing full-res, a lid with a DB path but NO file on disk (→ null),
// and `a_`-prefixed / group JIDs being ignored.
//
// Cast of contacts:
//   * Alice (15551112222) — lid 111222@lid, thumb on disk  → resolves via the PRIMARY lid join.
//   * Dana  (15550009999) — lid 999000@lid, DB path but NO file on disk → resolves to NULL.
//   * Eve   (15557778888) — lid 777888@lid has NO profile row, but a phone-JID row DOES + thumb on disk
//                            → resolves via the SECONDARY phone-JID join.
//   * a group row (@g.us) and an `a_`-prefixed blob row are present but must be ignored.
function buildWhatsAppPhotoContainer(containerDir) {
  const now = Date.now();
  const at = (days) => new Date(now - days * DAY_MS);
  const chatDb = path.join(containerDir, 'ChatStorage.sqlite');
  const lidDb = path.join(containerDir, 'LID.sqlite');

  // 1:1 sessions so fetchContacts() returns Alice, Dana, Eve (recent messages).
  const sessions = [
    [1, '15551112222@s.whatsapp.net', 0, 'Alice Anderson'],
    [2, '15550009999@s.whatsapp.net', 0, 'Dana Doe'],
    [3, '15557778888@s.whatsapp.net', 0, 'Eve Example'],
  ];
  const messages = []; // [zpk, sessionPk, dateLiteral, isFromMe]
  let zpk = 1;
  const addMsgs = (sessionPk, count, lastDate) => {
    for (let i = 0; i < count; i += 1) {
      messages.push([zpk, sessionPk, toMacNs(new Date(lastDate.getTime() - i * DAY_MS)).toString(), i % 2]);
      zpk += 1;
    }
  };
  addMsgs(1, 5, at(1));
  addMsgs(2, 4, at(2));
  addMsgs(3, 3, at(3));

  // ZWAPROFILEPICTUREITEM (ZJID → ZPATH). Dana's file is intentionally NOT written to disk.
  const profilePics = [
    ['111222@lid', 'Media/Profile/111222-1'], // Alice: lid primary, thumb ON disk
    ['999000@lid', 'Media/Profile/999000-2'], // Dana: DB path but NO file on disk → null
    ['15557778888@s.whatsapp.net', 'Media/Profile/777888-3'], // Eve: phone-JID secondary, thumb ON disk
    ['a_blobrow@lid', 'Media/Profile/should-be-ignored'], // a_-prefixed → ignored
    ['120363000000000001@g.us', 'Media/Profile/group'], // group → ignored
  ];

  const chatSql = `
CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZSESSIONTYPE INTEGER, ZPARTNERNAME TEXT);
CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMESSAGEDATE, ZISFROMME INTEGER);
CREATE TABLE ZWAPROFILEPICTUREITEM (Z_PK INTEGER PRIMARY KEY, ZJID TEXT, ZPATH TEXT);
BEGIN;
${sessions
  .map(
    (s) =>
      `INSERT INTO ZWACHATSESSION (Z_PK, ZCONTACTJID, ZSESSIONTYPE, ZPARTNERNAME) VALUES (${s[0]}, ${sqlStr(s[1])}, ${s[2]}, ${sqlStr(s[3])});`,
  )
  .join('\n')}
${messages
  .map(
    (m) =>
      `INSERT INTO ZWAMESSAGE (Z_PK, ZCHATSESSION, ZMESSAGEDATE, ZISFROMME) VALUES (${m[0]}, ${m[1]}, ${m[2]}, ${m[3]});`,
  )
  .join('\n')}
${profilePics
  .map((p, i) => `INSERT INTO ZWAPROFILEPICTUREITEM (Z_PK, ZJID, ZPATH) VALUES (${i + 1}, ${sqlStr(p[0])}, ${sqlStr(p[1])});`)
  .join('\n')}
COMMIT;
`;
  runSqlite(chatDb, chatSql);

  // LID.sqlite ZWAZACCOUNT (phone digits, no '+') → ZIDENTIFIER ("<lid>@lid").
  const accounts = [
    ['15551112222', '111222@lid'], // Alice
    ['15550009999', '999000@lid'], // Dana
    ['15557778888', '777888@lid'], // Eve
  ];
  const lidSql = `
CREATE TABLE ZWAZACCOUNT (Z_PK INTEGER PRIMARY KEY, ZPHONENUMBER TEXT, ZIDENTIFIER TEXT);
BEGIN;
${accounts
  .map((a, i) => `INSERT INTO ZWAZACCOUNT (Z_PK, ZPHONENUMBER, ZIDENTIFIER) VALUES (${i + 1}, ${sqlStr(a[0])}, ${sqlStr(a[1])});`)
  .join('\n')}
COMMIT;
`;
  runSqlite(lidDb, lidSql);

  // On-disk thumbnails: Alice + Eve get a valid JPEG "<ZPATH>.thumb"; Dana's file is absent.
  const jpeg = Buffer.from(TINY_JPEG_BASE64, 'base64');
  const mediaDir = path.join(containerDir, 'Media', 'Profile');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.writeFileSync(path.join(mediaDir, '111222-1.thumb'), jpeg);
  fs.writeFileSync(path.join(mediaDir, '777888-3.thumb'), jpeg);

  return { containerDir, chatDb, lidDb, jpeg };
}

// Build a synthetic Calendar.sqlitedb mimicking the macOS CalendarStore schema (verified against a
// real store). Proves: small-meeting attendee cap (2..8), solo/huge-invite exclusion, lookback
// filtering, per-attendee co-attendance COUNT + MAX(date), Identity.address email fallback, and
// email aggregation that merges with iMessage/Contacts by address.
function buildCalendarDb(dbPath) {
  const now = Date.now();
  const at = (days) => new Date(now - days * DAY_MS);

  // Identity rows (implicit rowid = insertion order 1..N). Only Erin is reached via the address
  // fallback (her Participant.email is blank).
  const identities = [
    ['You', 'me@example.com'], // 1 (self)
    ['Alice Anderson', 'alice@icloud.com'], // 2 — matches the AddressBook fixture → merges
    ['Dana Doe', 'dana@example.com'], // 3
    ['Erin Example', 'erin@example.com'], // 4 — Participant.email blank → address fallback
    ['Big Boss', 'bigboss@corp.com'], // 5 — only in the huge all-hands → excluded
    ['Old Friend', 'oldfriend@example.com'], // 6 — only in an out-of-window event → excluded
  ];

  // Events: [ROWID, startDate, summary]
  const events = [
    [1, at(2), '1:1 with Alice'],
    [2, at(20), '1:1 with Alice'],
    [3, at(40), '1:1 with Alice'],
    [4, at(10), 'Small sync'], // self + Dana + Erin (3 attendees, within cap)
    [5, at(3), 'All hands'], // self + 9 others (10 attendees > cap) → excluded
    [6, at(365 * 7), 'Old 1:1'], // self + Old Friend, 7 years ago → outside lookback
    [7, at(1), 'Focus block'], // self only (1 attendee) → excluded by cap
  ];

  // Participants: [ownerEventId, identityId (for address fallback), email, isSelf]
  const participants = [];
  const add = (eventId, identityId, email, isSelf = 0) =>
    participants.push([eventId, identityId, email, isSelf]);

  // Alice 1:1s (events 1-3): self + Alice each.
  for (const e of [1, 2, 3]) {
    add(e, 1, 'me@example.com', 1);
    add(e, 2, 'alice@icloud.com', 0);
  }
  // Small sync (event 4): self + Dana (direct email) + Erin (blank email → Identity.address).
  add(4, 1, 'me@example.com', 1);
  add(4, 3, 'dana@example.com', 0);
  add(4, 4, '', 0); // Erin: email blank on Participant, resolved from Identity #4
  // All-hands (event 5): self + 9 others (10 total > MAX_ATTENDEES=8) → whole event excluded.
  add(5, 1, 'me@example.com', 1);
  add(5, 5, 'bigboss@corp.com', 0);
  for (let n = 1; n <= 8; n += 1) add(5, null, `person${n}@corp.com`, 0);
  // Old 1:1 (event 6): self + Old Friend, 7 years ago → filtered by lookback.
  add(6, 1, 'me@example.com', 1);
  add(6, 6, 'oldfriend@example.com', 0);
  // Focus block (event 7): self only → excluded (needs ≥2 attendees).
  add(7, 1, 'me@example.com', 1);

  const idRows = identities
    .map(
      (idn, i) =>
        `INSERT INTO Identity (ROWID, display_name, address) VALUES (${i + 1}, ${sqlStr(idn[0])}, ${sqlStr(idn[1])});`,
    )
    .join('\n');
  const evRows = events
    .map(
      (e) =>
        `INSERT INTO CalendarItem (ROWID, start_date, summary, entity_type) VALUES (${e[0]}, ${toMacSeconds(e[1])}, ${sqlStr(e[2])}, 2);`,
    )
    .join('\n');
  let pk = 1;
  const pRows = participants
    .map((p) => {
      const idField = p[1] === null || p[1] === undefined ? 'NULL' : p[1];
      return `INSERT INTO Participant (ROWID, owner_id, identity_id, email, is_self) VALUES (${pk++}, ${p[0]}, ${idField}, ${sqlStr(p[2])}, ${p[3]});`;
    })
    .join('\n');

  const sql = `
CREATE TABLE Identity (ROWID INTEGER PRIMARY KEY, display_name TEXT, address TEXT, first_name TEXT, last_name TEXT);
CREATE TABLE CalendarItem (ROWID INTEGER PRIMARY KEY, start_date REAL, summary TEXT, entity_type INTEGER);
CREATE TABLE Participant (ROWID INTEGER PRIMARY KEY, owner_id INTEGER, identity_id INTEGER, email TEXT, is_self INTEGER);
BEGIN;
${idRows}
${evRows}
${pRows}
COMMIT;
`;
  runSqlite(dbPath, sql);
}

// A tiny valid JPEG (8×8) used to give the fixture's Alice an embedded contact likeness, so the
// photo path can be proved end-to-end (AddressBook blob → thumbnail data URI → CSV `photo` column).
const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAACKADAAQAAAABAAAACAAAAAD/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAwMEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD5Dooor8LP9WD/2Q==';

function buildAddressbook(dbPath) {
  const sql = `
CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZUNIQUEID TEXT, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT, ZNICKNAME TEXT, ZTHUMBNAILIMAGEDATA BLOB, ZIMAGEDATA BLOB);
CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);
CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT);
-- Postal addresses (ZOWNER → ZABCDRECORD.Z_PK). Real macOS AddressBook v22 stores structured
-- street/city/state/zip/country here; the importer composes them into a single mailingAddress line.
CREATE TABLE ZABCDPOSTALADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZSTREET TEXT, ZCITY TEXT, ZSTATE TEXT, ZZIPCODE TEXT, ZCOUNTRYNAME TEXT);
BEGIN;
-- Alice carries the Contacts-framework STABLE record id (ZUNIQUEID) so the CSV surfaces a
-- contact_id; Bob's is NULL to exercise the phone/email fallback (older card / no stable id).
INSERT INTO ZABCDRECORD (Z_PK, ZUNIQUEID, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZNICKNAME) VALUES (1, 'ALICE-UUID-1:ABPerson', 'Alice', 'Anderson', NULL, NULL);
INSERT INTO ZABCDRECORD (Z_PK, ZUNIQUEID, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZNICKNAME) VALUES (2, NULL, 'Bob', 'Brown', NULL, NULL);
INSERT INTO ZABCDPHONENUMBER (Z_PK, ZOWNER, ZFULLNUMBER) VALUES (1, 1, '(555) 111-2222');
INSERT INTO ZABCDPHONENUMBER (Z_PK, ZOWNER, ZFULLNUMBER) VALUES (2, 2, '+1 555 333 4444');
INSERT INTO ZABCDEMAILADDRESS (Z_PK, ZOWNER, ZADDRESS) VALUES (1, 1, 'Alice@iCloud.com');
-- Alice has a FULL postal address → composes to "100 Main St, Vancouver, BC V6B 1A1, Canada".
-- Bob has NO postal row → his mailingAddress stays empty (proves the empty-address path end-to-end).
INSERT INTO ZABCDPOSTALADDRESS (Z_PK, ZOWNER, ZSTREET, ZCITY, ZSTATE, ZZIPCODE, ZCOUNTRYNAME) VALUES (1, 1, '100 Main St', 'Vancouver', 'BC', 'V6B 1A1', 'Canada');
COMMIT;
`;
  runSqlite(dbPath, sql);

  // Give Alice an embedded likeness. AddressBook prefixes the blob with a 0x01 "embedded" tag byte
  // ahead of the raw JPEG bytes (0x02 would mean an external reference); mirror that exactly so the
  // resolver's embeddedImageBytes() strips the tag just like it does on a real DB. Written with a
  // bound Buffer param (not a SQL literal) so the binary survives intact.
  const db = new Database(dbPath);
  try {
    const jpeg = Buffer.from(TINY_JPEG_BASE64, 'base64');
    const blob = Buffer.concat([Buffer.from([0x01]), jpeg]);
    db.prepare('UPDATE ZABCDRECORD SET ZTHUMBNAILIMAGEDATA = ? WHERE Z_PK = 1').run(blob);
  } finally {
    db.close();
  }
}

// ── Meta "Download Your Information" archive fixtures (Instagram + Facebook) ──
//
// Build a small synthetic DYI archive as a `{ relativePath: Uint8Array }` map, then zip it (fflate)
// or write it to a folder. Proves: multi-batch thread merge, group-chat exclusion, mojibake repair,
// friends.json parsing, and IG-vs-FB source tagging. Names mirror the AddressBook fixture (Alice
// Anderson) so a name-only Meta row can fuse with her phone/email person via the resolver.

/** Serialize a Meta thread (participants + messages) to JSON bytes. */
function threadBytes(participantNames, timestamps) {
  const thread = {
    participants: participantNames.map((name) => ({ name })),
    messages: timestamps.map((timestamp_ms) => ({ timestamp_ms })),
  };
  return strToU8(JSON.stringify(thread));
}

/**
 * A synthetic Instagram archive:
 *  - Alice Anderson: multi-batch thread (message_1 + message_2) -> counts sum, newest ts wins, and
 *    the name ties to the AddressBook's Alice so she merges across sources.
 *  - "José Muñoz" stored mojibaked -> proves the latin1/utf8 repair.
 *  - A 3-participant group thread -> must be excluded.
 */
function buildInstagramArchiveFiles() {
  return {
    'your_instagram_activity/messages/inbox/alice_123/message_1.json': threadBytes(
      ['Me', 'Alice Anderson'],
      [100, 200],
    ),
    'your_instagram_activity/messages/inbox/alice_123/message_2.json': threadBytes(
      ['Me', 'Alice Anderson'],
      [300],
    ),
    'your_instagram_activity/messages/inbox/jose_456/message_1.json': threadBytes(
      ['Me', mojibake('José Muñoz')],
      [1_700_000_000_000],
    ),
    'your_instagram_activity/messages/inbox/group_789/message_1.json': threadBytes(
      ['Me', 'Pat', 'Sam'],
      [50, 60],
    ),
  };
}

/**
 * A synthetic Facebook archive:
 *  - A Messenger DM dyad ("Dana Doe") -> message-bearing row.
 *  - friends.json (names only, one mojibaked) -> a friend who also DMs is folded; a solo friend
 *    stands alone with no timestamp.
 */
function buildFacebookArchiveFiles() {
  return {
    'messages/inbox/dana_doe_001/message_1.json': threadBytes(['Me', 'Dana Doe'], [900, 950]),
    'friends_and_followers/friends.json': strToU8(
      JSON.stringify({
        friends: [
          { name: 'Dana Doe', timestamp: 111 },
          { name: mojibake('Renée Léon'), timestamp: 222 },
        ],
      }),
    ),
  };
}

// ── Meta HTML export fixtures (the DEFAULT DYI format) ───────────────────────
//
// Mimic Meta's HTML message export: OBFUSCATED, versioned CSS classes and a per-message block of
// [sender heading, message content, date footer]. The <title> holds the dyad's other participant;
// a separate titled header uses its OWN class (so it can't be mistaken for the sender heading). We
// vary content text (as real exports do) and include a localized (unparseable) date to prove it is
// still counted but skipped for the max-timestamp.

/** One message block with obfuscated-looking classes; content varies, date may be localized. */
function htmlMessageBlock(sender, content, date) {
  return (
    '<div class="pam _3-95 _2ph- _a6-g uiBoxWhite noborder">' +
    '<div class="_a6-p"><div>' +
    `<div class="_2ph_ _a6-h _a6-i">${sender}</div>` +
    `<div class="_2ph_ _a6-h _a6-j"><div><div></div><div>${content}</div><div></div></div></div>` +
    `<div class="_a6-o"><div class="_2lem"></div><div class="_3-94 _a72d">${date}</div></div>` +
    '</div></div>' +
    '</div>'
  );
}

/** A full Meta-style message_N.html document. `messages` = [{ sender, content, date }]. */
function htmlThreadDoc(title, messages) {
  const blocks = messages.map((m) => htmlMessageBlock(m.sender, m.content, m.date)).join('\n');
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    `<title>${title}</title></head><body>` +
    // Header carries the title in its OWN class (not the sender-heading class).
    `<div class="_3-8y _3-95"><div class="_2ph_ _a70a">${title}</div></div>` +
    `<div class="_4t5n">${blocks}</div>` +
    '</body></html>'
  );
}

function htmlBytes(str) {
  return strToU8(str);
}

/**
 * Instagram HTML archive mirroring {@link buildInstagramArchiveFiles}:
 *  - Alice: multi-batch (message_1 + message_2) → 3 messages, newest date wins. message_1 includes a
 *    French/localized date that won't `Date.parse` → still counted, skipped for the max.
 *  - "José Muñoz" stored mojibaked → proves latin1/utf8 repair through the HTML path.
 *  - A 3-participant group thread → excluded.
 */
function buildInstagramHtmlArchiveFiles() {
  return {
    'your_instagram_activity/messages/inbox/alice_123/message_1.html': htmlBytes(
      htmlThreadDoc('Alice Anderson', [
        { sender: 'Me', content: 'Hey Alice!', date: 'Jan 1, 2023 10:00:00 AM' },
        // Localized (French) date JS can't parse — and it's LATER (Feb 3) than the eventual max, so
        // it proves the message is still counted but never becomes the max-timestamp.
        { sender: 'Alice Anderson', content: 'Salut!', date: '3 février 2023 à 09:30' },
      ]),
    ),
    'your_instagram_activity/messages/inbox/alice_123/message_2.html': htmlBytes(
      htmlThreadDoc('Alice Anderson', [
        { sender: 'Alice Anderson', content: 'See you soon', date: 'Jan 3, 2023 9:30:00 AM' },
      ]),
    ),
    'your_instagram_activity/messages/inbox/jose_456/message_1.html': htmlBytes(
      htmlThreadDoc(mojibake('José Muñoz'), [
        { sender: 'Me', content: 'Hola', date: 'Feb 2, 2023 8:00:00 PM' },
        { sender: mojibake('José Muñoz'), content: 'Buenas', date: 'Feb 2, 2023 8:05:00 PM' },
      ]),
    ),
    'your_instagram_activity/messages/inbox/group_789/message_1.html': htmlBytes(
      htmlThreadDoc('Trip Crew', [
        { sender: 'Me', content: 'who is in?', date: 'Mar 1, 2023 1:00:00 PM' },
        { sender: 'Pat', content: 'me!', date: 'Mar 1, 2023 1:05:00 PM' },
        { sender: 'Sam', content: 'same', date: 'Mar 1, 2023 1:06:00 PM' },
      ]),
    ),
  };
}

/** A Meta-style friends.html: one name-bearing class per row, plus a date column. */
function htmlFriendsDoc(friends) {
  const rows = friends
    .map(
      (f) =>
        '<div class="pam _3-95 _2pi0 _2lek uiBoxWhite noborder">' +
        `<div class="_2pin"><a href="#">${f.name}</a></div>` +
        `<div class="_a72d">${f.date}</div>` +
        '</div>',
    )
    .join('\n');
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Friends</title></head>' +
    `<body><div class="_4t5n">${rows}</div></body></html>`
  );
}

/**
 * Facebook HTML archive mirroring {@link buildFacebookArchiveFiles}: a Messenger DM dyad ("Dana
 * Doe") plus friends.html (names only, one mojibaked). Dana (DM + friend) folds into one row; the
 * solo friend "Renée Léon" stands alone with no timestamp.
 */
function buildFacebookHtmlArchiveFiles() {
  return {
    'messages/inbox/dana_doe_001/message_1.html': htmlBytes(
      htmlThreadDoc('Dana Doe', [
        { sender: 'Me', content: 'yo', date: 'Apr 4, 2023 12:00:00 PM' },
        { sender: 'Dana Doe', content: 'hi!', date: 'Apr 4, 2023 12:15:00 PM' },
      ]),
    ),
    'friends_and_followers/friends.html': htmlBytes(
      htmlFriendsDoc([
        { name: 'Dana Doe', date: 'Jan 2, 2020 9:00:00 AM' },
        { name: mojibake('Renée Léon'), date: 'Feb 3, 2020 9:00:00 AM' },
      ]),
    ),
  };
}

/** Zip a `{ path: Uint8Array }` file map into a Meta-style `.zip` on disk. */
function writeArchiveZip(zipPath, files) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(zipPath, Buffer.from(zipSync(files)));
  return zipPath;
}

/** Write a `{ path: Uint8Array }` file map to an unzipped archive folder on disk. */
function writeArchiveDir(root, files) {
  for (const [rel, bytes] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.from(bytes));
  }
  return root;
}

function buildFixture(outDir) {
  const chatDb = path.join(outDir, 'chat.db');
  const whatsappDb = path.join(outDir, 'ChatStorage.sqlite');
  const abDb = path.join(outDir, 'AddressBook', 'Sources', 'TEST', 'AddressBook-v22.abcddb');
  buildChatDb(chatDb);
  buildWhatsAppDb(whatsappDb);
  buildAddressbook(abDb);
  return { chatDb, whatsappDb, abDb };
}

module.exports = {
  toMacNs,
  toMacSeconds,
  mojibake,
  buildChatDb,
  buildWhatsAppDb,
  buildWhatsAppPhotoContainer,
  buildCalendarDb,
  buildAddressbook,
  buildInstagramArchiveFiles,
  buildFacebookArchiveFiles,
  buildInstagramHtmlArchiveFiles,
  buildFacebookHtmlArchiveFiles,
  htmlThreadDoc,
  htmlFriendsDoc,
  writeArchiveZip,
  writeArchiveDir,
  buildFixture,
};

// Allow `node test/makeFixture.js /tmp/dunbar_fixture` for manual use.
if (require.main === module) {
  const outDir = process.argv[2] || '/tmp/dunbar_fixture_node';
  const { chatDb, whatsappDb, abDb } = buildFixture(outDir);
  process.stdout.write(
    `chat.db:          ${chatDb}\nChatStorage.sqlite: ${whatsappDb}\nAddressBook:      ${abDb}\n`,
  );
}
