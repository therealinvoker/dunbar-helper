'use strict';

// Query-time message CONTENT search over the macOS Messages database (chat.db), scoped to the
// user's own known contacts (Part B / Phase 1 of the Dunbar message-search work).
//
// Design (see the design brief §4):
//   1. Resolve the searcher's known contacts (name + all their phone/email contact points, unioned
//      by Part A) into a set of match keys (last-10 digits for phones, lowercased email).
//   2. Fetch ALL `handle` rows and match each handle's `id` against those keys IN JS — this is far
//      more robust than trying to normalize phone numbers inside SQL, and mirrors how the rest of
//      this package matches handles.
//   3. Find every chat those matched handles participate in (`chat_handle_join`). We deliberately go
//      VIA CHATS rather than `message.handle_id`, so we capture BOTH directions of a conversation
//      (messages the friend sent AND messages the user sent), including group chats where a contact
//      participates. Non-contact conversations are never scanned.
//   4. Scan the messages in those chats (bounded by a lookback window + LIMIT), decode each body via
//      the `attributedBody` typedstream decoder (falling back to `message.text`), keep the ones that
//      contain the query, attribute each to a single friend, and return ranked, windowed snippets.
//      Group-chat hits are flagged and carry the chat's display name when present.
//
// Safety: reads go through the shared read-only path (`openReadonly`: readonly + query_only +
// busy_timeout). better-sqlite3 does not expose SQLite's `immutable=1` URI flag (see src/sqlite.js),
// so we instead keep scans BOUNDED (lookback + LIMIT) and rely on readonly + busy_timeout; a
// snapshot-copy of chat.db before scanning is a possible future hardening if SQLITE_BUSY is ever
// observed under the live Messages app (deferred — noted in the reader's docs).
//
// The DB-touching orchestrator accepts an injectable `db` handle so it can be unit-tested with a
// fake reader (the real better-sqlite3 binary is Electron-ABI-built and unavailable under plain
// `node --test`). All ranking/matching/snippet logic is factored into PURE exported helpers.

const { openReadonly } = require('../sqlite');
const {
  isEmail,
  phoneMatchKey,
  normalizeEmail,
  macDateSecondsExpr,
  macAbsoluteToDate,
  dateToMacSeconds,
} = require('../utils');
const { decodeAttributedBody } = require('../attributedBody');

// Bounded-scan defaults; all overridable via opts.
const DEFAULT_LOOKBACK_DAYS = 1825; // ~5 years
const DEFAULT_SCAN_LIMIT = 5000; // max messages examined per search
const DEFAULT_RESULT_LIMIT = 50; // max snippets returned
const SNIPPET_RADIUS = 40; // chars of context on each side of the match

/**
 * Build a lookup from a match key (last-10 phone digits / lowercased email) to the owning contact.
 * `contacts` is `[{ personId, name, values: string[] }]` where `values` unions the person's primary
 * phone/email with all of their Part-A contact points. First writer wins on key collisions.
 */
function buildContactIndex(contacts) {
  const phone = new Map();
  const email = new Map();
  for (const c of contacts || []) {
    const owner = { personId: c.personId, name: c.name };
    for (const raw of c.values || []) {
      if (!raw) continue;
      if (isEmail(raw)) {
        const key = normalizeEmail(raw);
        if (key && !email.has(key)) email.set(key, owner);
      } else {
        const key = phoneMatchKey(raw);
        if (key && !phone.has(key)) phone.set(key, owner);
      }
    }
  }
  return { phone, email };
}

/**
 * Map each `handle` ROWID to its owning contact, using the contact index. `handleRows` is
 * `[{ rowid, handle }]`. Handles that don't belong to a known contact are omitted.
 * @returns {Map<number, { personId, name, handle }>}
 */
function resolveHandles(handleRows, index) {
  const byRowId = new Map();
  for (const row of handleRows || []) {
    const handle = row.handle;
    if (!handle) continue;
    const owner = isEmail(handle)
      ? index.email.get(normalizeEmail(handle))
      : index.phone.get(phoneMatchKey(handle));
    if (owner) {
      byRowId.set(Number(row.rowid), { personId: owner.personId, name: owner.name, handle });
    }
  }
  return byRowId;
}

/** Case-insensitive count of non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  const h = haystack.toLowerCase();
  const n = needle.toLowerCase();
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = h.indexOf(n, from);
    if (idx === -1) break;
    count += 1;
    from = idx + n.length;
  }
  return count;
}

/**
 * Produce a single-line snippet windowed around the first (case-insensitive) match of `query` in
 * `text`, with ellipses when truncated. Returns null when there is no match.
 */
function buildSnippet(text, query, radius = SNIPPET_RADIUS) {
  if (!text || !query) return null;
  const flat = text.replace(/\s+/g, ' ').trim();
  const idx = flat.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return null;
  const start = Math.max(0, idx - radius);
  const end = Math.min(flat.length, idx + query.length + radius);
  const core = flat.slice(start, end);
  return `${start > 0 ? '…' : ''}${core}${end < flat.length ? '…' : ''}`;
}

/**
 * Rank hits by recency first, then by in-message hit count. Returns a NEW sorted array; does not
 * mutate the input.
 */
function rankHits(hits) {
  return [...hits].sort((a, b) => {
    if (b.macSeconds !== a.macSeconds) return b.macSeconds - a.macSeconds;
    return b.matchCount - a.matchCount;
  });
}

/** Build the bounded message-scan SQL for a set of chat ROWIDs (numeric, caller-controlled). */
function buildScanQuery(chatIds, cutoffMacSeconds, scanLimit) {
  const dateSecs = macDateSecondsExpr('m.date');
  const idList = chatIds.join(',');
  return `
SELECT
    cmj.chat_id            AS chat_id,
    m.ROWID                AS rowid,
    m.text                 AS text,
    m.attributedBody       AS attributed_body,
    m.handle_id            AS handle_id,
    m.is_from_me           AS is_from_me,
    ${dateSecs}            AS mac_seconds
FROM chat_message_join cmj
JOIN message m ON m.ROWID = cmj.message_id
WHERE cmj.chat_id IN (${idList})
  AND ${dateSecs} >= ${cutoffMacSeconds}
ORDER BY mac_seconds DESC
LIMIT ${scanLimit}
`;
}

/**
 * Search message CONTENT for `query`, scoped to `contacts`, returning ranked snippet hits.
 *
 * @param {object}   opts
 * @param {string}   [opts.dbPath]        path to chat.db (used when no `db` is injected)
 * @param {object}   [opts.db]            an injected read handle exposing `prepare(sql).all()`
 *                                        (for testing / reuse); when omitted we open `dbPath`
 *                                        read-only and close it when done
 * @param {string}   opts.query           the search term (case-insensitive substring)
 * @param {Array}    opts.contacts        `[{ personId, name, values: string[] }]`
 * @param {number}   [opts.lookbackDays]  scan window in days (default ~5y)
 * @param {number}   [opts.scanLimit]     max messages examined (default 5000)
 * @param {number}   [opts.limit]         max snippets returned (default 50)
 * @param {Date}     [opts.now]           clock injection for the lookback cutoff (default new Date())
 * @returns {Array<object>} ranked hits; [] when the query/contacts are empty or nothing matches
 */
function searchMessages(opts) {
  const {
    dbPath,
    db: injectedDb,
    query,
    contacts,
    lookbackDays = DEFAULT_LOOKBACK_DAYS,
    scanLimit = DEFAULT_SCAN_LIMIT,
    limit = DEFAULT_RESULT_LIMIT,
    now = new Date(),
  } = opts || {};

  const trimmed = typeof query === 'string' ? query.trim() : '';
  if (!trimmed || !Array.isArray(contacts) || contacts.length === 0) return [];

  const index = buildContactIndex(contacts);
  if (index.phone.size === 0 && index.email.size === 0) return [];

  const db = injectedDb || openReadonly(dbPath);
  const ownsDb = !injectedDb;
  try {
    const rows = (sql) => db.prepare(sql).all();

    const handleToPerson = resolveHandles(rows('SELECT ROWID AS rowid, id AS handle FROM handle'), index);
    if (handleToPerson.size === 0) return [];

    // Chats each matched handle participates in, with participant counts (group detection) and names.
    const memberships = rows('SELECT chat_id AS chat_id, handle_id AS handle_id FROM chat_handle_join');
    const participantCount = new Map();
    const matchedParticipants = new Map(); // chatId -> [{ personId, name, handle }]
    for (const m of memberships) {
      const chatId = Number(m.chat_id);
      participantCount.set(chatId, (participantCount.get(chatId) || 0) + 1);
      const person = handleToPerson.get(Number(m.handle_id));
      if (person) {
        const list = matchedParticipants.get(chatId) || [];
        list.push(person);
        matchedParticipants.set(chatId, list);
      }
    }
    const chatIds = [...matchedParticipants.keys()];
    if (chatIds.length === 0) return [];

    const displayName = new Map();
    for (const c of rows('SELECT ROWID AS rowid, display_name AS display_name FROM chat')) {
      displayName.set(Number(c.rowid), c.display_name || null);
    }

    const cutoff = dateToMacSeconds(new Date(now.getTime() - lookbackDays * 86_400_000));
    const messages = rows(buildScanQuery(chatIds, cutoff, scanLimit));

    const hits = [];
    for (const msg of messages) {
      const text = decodeAttributedBody(msg.attributed_body, msg.text);
      if (!text) continue;
      const matchCount = countOccurrences(text, trimmed);
      if (matchCount === 0) continue;

      const chatId = Number(msg.chat_id);
      const isGroup = (participantCount.get(chatId) || 0) > 1;

      // Attribute the hit to a single friend: the sending contact when a contact sent it, otherwise
      // the chat's matched participant (the sole partner in a 1:1, or the first matched contact in a
      // group where the user or a non-contact sent the message).
      let person = null;
      if (!msg.is_from_me) person = handleToPerson.get(Number(msg.handle_id)) || null;
      if (!person) person = (matchedParticipants.get(chatId) || [])[0] || null;
      if (!person) continue;

      hits.push({
        personId: person.personId,
        personName: person.name,
        handle: person.handle,
        isGroup,
        chatName: isGroup ? displayName.get(chatId) || null : null,
        snippet: buildSnippet(text, trimmed),
        matchCount,
        macSeconds: msg.mac_seconds,
        date: macAbsoluteToDate(msg.mac_seconds).toISOString(),
        messageRowId: Number(msg.rowid),
      });
    }

    return rankHits(hits).slice(0, limit);
  } finally {
    if (ownsDb && db && typeof db.close === 'function') db.close();
  }
}

module.exports = {
  searchMessages,
  buildContactIndex,
  resolveHandles,
  countOccurrences,
  buildSnippet,
  rankHits,
  buildScanQuery,
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_SCAN_LIMIT,
  DEFAULT_RESULT_LIMIT,
};
