'use strict';

// Calendar source: reads the local macOS Calendar store (CalendarStore / EventKit backing DB)
// read-only, mirroring the iMessage/WhatsApp SQLite pattern (src/sources/imessage.js).
//
// WHERE THE DB LIVES
//   Modern macOS (Catalina+) keeps the store in the Calendar app's group container:
//       ~/Library/Group Containers/group.com.apple.calendar/Calendar.sqlitedb
//   Older macOS used the classic per-user path:
//       ~/Library/Calendars/Calendar.sqlitedb
//   We default to whichever exists (group container first). Reading the group container is
//   Full-Disk-Access-gated exactly like Messages, so isAvailable() returns false (never throws)
//   when access is blocked.
//
// SCHEMA (verified read-only on a real macOS Calendar.sqlitedb)
//   CalendarItem  — one row per event.
//         ROWID          primary key (FK target for Participant.owner_id)
//         start_date     REAL, Mac absolute time (seconds since 2001-01-01)
//   Participant   — one row per attendee on an event.
//         owner_id       -> CalendarItem.ROWID
//         email          the attendee's email address (may be '' / NULL)
//         is_self        1 for the account owner, 0 for everyone else
//         identity_id    -> Identity.ROWID (fallback address lookup)
//   Identity      — display_name, address, first_name, last_name (implicit rowid).
//
// SIGNAL
//   Per attendee email we emit messageCount ≈ co-attendance count (distinct events attended
//   together) and lastContacted = most recent event start date. We cap attendees per event at
//   MAX_ATTENDEES (mirrors the mobile calendar path's cap) so a big all-hands is not treated as a
//   1:1 relationship signal — only reasonably small meetings count.
//
// The schema is treated as fragile: isAvailable() feature-detects the required tables/columns, and
// fetchContacts() is wrapped defensively so an unexpected schema yields no rows rather than a throw.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { HANDLE_EMAIL } = require('../models');
const { queryDb, canRead } = require('../sqlite');
const {
  dateToMacSeconds,
  macAbsoluteToDate,
  macDateSecondsExpr,
  normalizeEmail,
} = require('../utils');
const { MessageSource } = require('./base');

// Modern (group container) and legacy (per-user) locations of the Calendar store.
const GROUP_CONTAINER_DB = path.join(
  os.homedir(),
  'Library',
  'Group Containers',
  'group.com.apple.calendar',
  'Calendar.sqlitedb',
);
const LEGACY_DB = path.join(os.homedir(), 'Library', 'Calendars', 'Calendar.sqlitedb');

// Only count attendees from reasonably small meetings — a 30-person all-hands is a weak
// relationship signal, a 1:1 or small recurring sync is a strong one. Mirrors the mobile
// calendar path's MAX_ATTENDEES (dunbar-app/src/lib/contacts.ts).
const MAX_ATTENDEES = 8;

/** Pick the Calendar store path that exists on this Mac (group container preferred). */
function defaultCalendarDb() {
  try {
    if (fs.existsSync(GROUP_CONTAINER_DB)) return GROUP_CONTAINER_DB;
    if (fs.existsSync(LEGACY_DB)) return LEGACY_DB;
  } catch {
    // fall through to the modern default
  }
  return GROUP_CONTAINER_DB;
}

// Aggregate per attendee email over reasonably small meetings only.
//
// `sized` restricts to events whose total attendee count is 2..MAX_ATTENDEES (solo events and big
// broadcasts are dropped). We then join every non-self attendee with a usable email, count the
// DISTINCT events they co-attended (co-attendance = the meeting signal) and take the most recent
// event date. Identity.address is a fallback when Participant.email is blank.
//
// `start_date` is Mac absolute time; the date expression normalizes ns vs seconds in SQL so the
// lookback filter is correct regardless of format, and the same normalized value is returned as
// `last_mac_seconds` and converted to a real UTC Date in JS.
//
// The cutoff (a number we compute) is inlined into the SQL because there is no untrusted input here.
function buildAggQuery(cutoffMacSeconds) {
  const dateSecs = macDateSecondsExpr('c.start_date');
  const emailExpr = "LOWER(TRIM(COALESCE(NULLIF(TRIM(p.email), ''), i.address)))";
  return `
WITH sized AS (
    SELECT owner_id AS oid, COUNT(*) AS attendee_count
    FROM Participant
    GROUP BY owner_id
    HAVING attendee_count BETWEEN 2 AND ${MAX_ATTENDEES}
)
SELECT
    ${emailExpr}              AS email,
    COUNT(DISTINCT c.ROWID)  AS meeting_count,
    MAX(${dateSecs})         AS last_mac_seconds
FROM sized
JOIN CalendarItem c ON c.ROWID = sized.oid
JOIN Participant p  ON p.owner_id = sized.oid
LEFT JOIN Identity i ON i.ROWID = p.identity_id
WHERE p.is_self = 0
  AND ${emailExpr} IS NOT NULL
  AND ${emailExpr} != ''
  AND ${emailExpr} LIKE '%_@_%'
  AND c.start_date IS NOT NULL
  AND ${dateSecs} >= ${cutoffMacSeconds}
GROUP BY ${emailExpr}
HAVING meeting_count > 0
ORDER BY meeting_count DESC
`;
}

class CalendarSource extends MessageSource {
  constructor(dbPath = defaultCalendarDb()) {
    super();
    this.sourceName = 'calendar';
    this.dbPath = dbPath;
  }

  isAvailable() {
    if (!fs.existsSync(this.dbPath)) {
      return false;
    }
    // Feature-detect the exact tables/columns the aggregation needs. If the schema doesn't match
    // (or access is blocked), canRead swallows the throw and we report unavailable — never throw.
    return (
      canRead(this.dbPath, 'SELECT is_self, email, owner_id, identity_id FROM Participant LIMIT 1') &&
      canRead(this.dbPath, 'SELECT ROWID, start_date FROM CalendarItem LIMIT 1') &&
      canRead(this.dbPath, 'SELECT address FROM Identity LIMIT 1')
    );
  }

  fetchContacts(since) {
    const cutoffMacSeconds = dateToMacSeconds(since);
    let rows;
    try {
      rows = queryDb(this.dbPath, buildAggQuery(cutoffMacSeconds));
    } catch {
      // Defensive: an unexpected schema shape (unknown macOS build) yields no contacts rather than
      // crashing the whole export. isAvailable() should already have gated this.
      return [];
    }

    const contacts = [];
    for (const row of rows) {
      const handle = row.email;
      const lastMacSeconds = row.last_mac_seconds;
      if (!handle || lastMacSeconds === null || lastMacSeconds === undefined) {
        continue;
      }
      contacts.push({
        handle: normalizeEmail(handle),
        handleType: HANDLE_EMAIL,
        messageCount: Number(row.meeting_count),
        // last_mac_seconds is already normalized to seconds-since-2001 by the query.
        lastContacted: macAbsoluteToDate(lastMacSeconds),
        source: this.sourceName,
      });
    }
    return contacts;
  }
}

module.exports = {
  CalendarSource,
  defaultCalendarDb,
  GROUP_CONTAINER_DB,
  LEGACY_DB,
  MAX_ATTENDEES,
  buildAggQuery,
};
