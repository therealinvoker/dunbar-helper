'use strict';

// iMessage / SMS source: reads the macOS Messages SQLite database (chat.db) read-only.
// Ported from dunbar_helper/sources/imessage.py.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { HANDLE_EMAIL, HANDLE_PHONE } = require('../models');
const { queryDb, canRead } = require('../sqlite');
const {
  dateToMacSeconds,
  isEmail,
  macAbsoluteToDate,
  macDateSecondsExpr,
} = require('../utils');
const { MessageSource } = require('./base');

const DEFAULT_CHAT_DB = path.join(os.homedir(), 'Library', 'Messages', 'chat.db');

// Aggregate per handle over 1:1 chats only.
//
// A "1:1 chat" is a row in `chat` whose participant set in `chat_handle_join` is exactly one other
// handle. Group chats join to multiple handles and are excluded by the HAVING clause. We then
// count every message in those chats (both directions) and take the most recent date.
//
// `message.date` is Mac absolute time; the date expression normalizes ns vs legacy seconds in SQL
// so the lookback filter is correct regardless of format. The same normalized value is returned as
// `last_mac_seconds` and converted to a real UTC Date in JS.
//
// The cutoff (a number we compute) is inlined into the SQL because the system sqlite3 CLI does not
// take bound parameters; there is no untrusted input here.
function buildAggQuery(cutoffMacSeconds) {
  const dateSecs = macDateSecondsExpr('m.date');
  return `
WITH one_to_one AS (
    SELECT chat_id, MIN(handle_id) AS handle_id
    FROM chat_handle_join
    GROUP BY chat_id
    HAVING COUNT(*) = 1
)
SELECT
    h.id                                   AS handle,
    COUNT(m.ROWID)                         AS message_count,
    MAX(${dateSecs})                       AS last_mac_seconds
FROM one_to_one o
JOIN handle h             ON h.ROWID = o.handle_id
JOIN chat_message_join cmj ON cmj.chat_id = o.chat_id
JOIN message m            ON m.ROWID = cmj.message_id
WHERE h.id IS NOT NULL AND h.id != ''
  AND ${dateSecs} >= ${cutoffMacSeconds}
GROUP BY h.id
HAVING message_count > 0
ORDER BY message_count DESC
`;
}

class IMessageSource extends MessageSource {
  constructor(dbPath = DEFAULT_CHAT_DB) {
    super();
    this.sourceName = 'imessage';
    this.dbPath = dbPath;
  }

  isAvailable() {
    if (!fs.existsSync(this.dbPath)) {
      return false;
    }
    return canRead(this.dbPath, 'SELECT 1 FROM message LIMIT 1');
  }

  fetchContacts(since) {
    const cutoffMacSeconds = dateToMacSeconds(since);
    const rows = queryDb(this.dbPath, buildAggQuery(cutoffMacSeconds));

    const contacts = [];
    for (const row of rows) {
      const handle = row.handle;
      const lastMacSeconds = row.last_mac_seconds;
      if (!handle || lastMacSeconds === null || lastMacSeconds === undefined) {
        continue;
      }
      const handleType = isEmail(handle) ? HANDLE_EMAIL : HANDLE_PHONE;
      contacts.push({
        handle,
        handleType,
        messageCount: Number(row.message_count),
        // last_mac_seconds is already normalized to seconds-since-2001 by the query.
        lastContacted: macAbsoluteToDate(lastMacSeconds),
        source: this.sourceName,
      });
    }
    return contacts;
  }
}

module.exports = { IMessageSource, DEFAULT_CHAT_DB, buildAggQuery };
