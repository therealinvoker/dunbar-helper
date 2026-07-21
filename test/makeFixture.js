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

function buildAddressbook(dbPath) {
  const sql = `
CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT, ZNICKNAME TEXT);
CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);
CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT);
BEGIN;
INSERT INTO ZABCDRECORD (Z_PK, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZNICKNAME) VALUES (1, 'Alice', 'Anderson', NULL, NULL);
INSERT INTO ZABCDRECORD (Z_PK, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZNICKNAME) VALUES (2, 'Bob', 'Brown', NULL, NULL);
INSERT INTO ZABCDPHONENUMBER (Z_PK, ZOWNER, ZFULLNUMBER) VALUES (1, 1, '(555) 111-2222');
INSERT INTO ZABCDPHONENUMBER (Z_PK, ZOWNER, ZFULLNUMBER) VALUES (2, 2, '+1 555 333 4444');
INSERT INTO ZABCDEMAILADDRESS (Z_PK, ZOWNER, ZADDRESS) VALUES (1, 1, 'Alice@iCloud.com');
COMMIT;
`;
  runSqlite(dbPath, sql);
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
  buildAddressbook,
  buildInstagramArchiveFiles,
  buildFacebookArchiveFiles,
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
