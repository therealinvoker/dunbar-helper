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
const { dateToMacSeconds, macAbsoluteToDate, macDateSecondsExpr } = require('../utils');
const { MessageSource } = require('./base');

const DEFAULT_WHATSAPP_DB = path.join(
  os.homedir(),
  'Library',
  'Group Containers',
  'group.net.whatsapp.WhatsApp.shared',
  'ChatStorage.sqlite',
);

// The JID suffix that marks a 1:1 (person) chat. Group chats end in "@g.us" and are excluded.
const PERSONAL_JID_SUFFIX = '@s.whatsapp.net';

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

module.exports = { WhatsAppSource, DEFAULT_WHATSAPP_DB, buildAggQuery, jidToPhone };
