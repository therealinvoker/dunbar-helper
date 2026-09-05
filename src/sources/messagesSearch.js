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
const DEFAULT_SCAN_LIMIT = 5000; // max messages examined PER PAGE (keeps every page responsive)
const DEFAULT_RESULT_LIMIT = 50; // max snippets returned per page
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

// A token that carries at least one letter or number (Unicode-aware) is a real search term; a token
// made up ENTIRELY of punctuation/symbols (a lone "+", "-", "!!!", …) is noise the user typed as a
// separator and must be dropped, so `joel + canada` tokenizes exactly like `joel canada` rather than
// injecting a phantom "+" content term that the conversation-level AND would then demand literally.
const HAS_ALNUM = /[\p{L}\p{N}]/u;

/**
 * Split a raw query into search TERMS: whitespace-separated, lowercased, empties dropped, and deduped
 * (preserving first-seen order). "Double-quoted phrases" are kept as a SINGLE literal term (so
 * `surf "new york"` → ['surf', 'new york']). Punctuation-only tokens (no letter/number, e.g. a lone
 * "+" in `joel + canada`) are dropped so they never become phantom content terms. This is the sole
 * tokenizer for the new multi-term AND semantics; both person-term detection and content matching
 * consume its output.
 */
function tokenizeQuery(query) {
  if (typeof query !== 'string') return [];
  const terms = [];
  // Either a "quoted phrase" (group 1, quotes stripped) or a bare run of non-whitespace (group 2).
  const re = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(query)) !== null) {
    const raw = (m[1] !== undefined ? m[1] : m[2]).trim().toLowerCase();
    if (raw && HAS_ALNUM.test(raw)) terms.push(raw);
  }
  return [...new Set(terms)];
}

/**
 * True when `term` names the contact `name` by its FIRST (given-name) token ONLY: the first
 * whitespace-delimited token of the lowercased name EQUALS `term` or STARTS WITH it (so "joel" and
 * "jo" both match "Joel Ramirez"). We deliberately do NOT match on a full-name substring, nor on any
 * trailing token — otherwise a content word like "canada" would be wrongly consumed as a PERSON term
 * merely because a contact is named "LEATT Canada" / "Mons Royale Canada" / "Air Canada Bat Phone",
 * suppressing the content filter and returning every recent message instead of only "canada" lines.
 */
function contactNameMatchesTerm(name, term) {
  if (typeof name !== 'string' || !term) return false;
  const firstToken = name.trim().toLowerCase().split(/\s+/)[0];
  if (!firstToken) return false;
  return firstToken === term || firstToken.startsWith(term);
}

/**
 * Partition query `terms` into PERSON terms (each matches ≥1 known contact's NAME) and CONTENT terms
 * (everything else — must appear in message bodies), and collect the `personScopeIds` of every
 * contact any person term named.
 *
 * Edge case (documented): a term that matches a contact's FIRST (given-name) token — see
 * `contactNameMatchesTerm` — is treated as a PERSON term (person-match wins) and is therefore
 * CONSUMED as scope, NOT also required in message content. This mirrors the intent that "joel" scopes
 * to the person Joel rather than demanding the literal word "joel" inside messages. Because matching
 * is restricted to the FIRST name token, a content word like "canada" stays a CONTENT term even when
 * contacts named "LEATT Canada" / "Air Canada Bat Phone" exist (their first token is not "canada").
 *
 * @returns {{ personTerms: string[], contentTerms: string[], personScopeIds: Set }}
 */
function detectPersonTerms(terms, contacts) {
  const list = Array.isArray(contacts) ? contacts : [];
  const personTerms = [];
  const contentTerms = [];
  const personScopeIds = new Set();
  for (const term of terms) {
    let matchedAny = false;
    for (const c of list) {
      if (c && contactNameMatchesTerm(c.name, term)) {
        matchedAny = true;
        if (c.personId != null) personScopeIds.add(c.personId);
      }
    }
    (matchedAny ? personTerms : contentTerms).push(term);
  }
  return { personTerms, contentTerms, personScopeIds };
}

/**
 * Produce a single-line snippet from `text`, windowed around the EARLIEST (case-insensitive) match of
 * any query term, with ellipses when truncated. `query` may be a single term (string) or a list of
 * content terms (array) — with a list, the window centres on whichever term appears first, so the
 * snippet is anchored on real matched content. Returns null when no term matches. Emphasis of ALL
 * matched terms within the snippet is a UI concern (the app re-highlights every content term).
 */
function buildSnippet(text, query, radius = SNIPPET_RADIUS) {
  if (!text || !query) return null;
  const terms = (Array.isArray(query) ? query : [query])
    .map((t) => (typeof t === 'string' ? t.trim().toLowerCase() : ''))
    .filter(Boolean);
  if (terms.length === 0) return null;
  const flat = text.replace(/\s+/g, ' ').trim();
  const lower = flat.toLowerCase();
  let idx = -1;
  let matchLen = 0;
  for (const term of terms) {
    const i = lower.indexOf(term);
    if (i !== -1 && (idx === -1 || i < idx)) {
      idx = i;
      matchLen = term.length;
    }
  }
  if (idx === -1) return null;
  const start = Math.max(0, idx - radius);
  const end = Math.min(flat.length, idx + matchLen + radius);
  const core = flat.slice(start, end);
  return `${start > 0 ? '…' : ''}${core}${end < flat.length ? '…' : ''}`;
}

/**
 * Produce a lead snippet (the head of the flattened text, ellipsised when truncated) for hits with NO
 * content term to anchor on — the person-only query case ("joel"), where we surface a person's most
 * recent messages verbatim rather than a term-centred window.
 */
function buildHeadSnippet(text, radius = SNIPPET_RADIUS) {
  if (!text) return null;
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const end = Math.min(flat.length, radius * 2);
  return `${flat.slice(0, end)}${end < flat.length ? '…' : ''}`;
}

/**
 * Rank hits by recency first, then by match RICHNESS: more distinct content terms matched, then more
 * total occurrences. Returns a NEW sorted array; does not mutate the input. `distinctTermCount` is
 * optional (defaults to 0) so single-term / legacy hits rank purely on recency then occurrence count.
 */
function rankHits(hits) {
  return [...hits].sort((a, b) => {
    if (b.macSeconds !== a.macSeconds) return b.macSeconds - a.macSeconds;
    const bd = b.distinctTermCount || 0;
    const ad = a.distinctTermCount || 0;
    if (bd !== ad) return bd - ad;
    return b.matchCount - a.matchCount;
  });
}

/**
 * Build the bounded message-scan SQL for a set of chat ROWIDs (numeric, caller-controlled).
 *
 * Scans newest-first within the lookback floor (`>= cutoffMacSeconds`), capped at `scanLimit`
 * candidate messages so every page stays responsive. When a recency cursor `beforeMacSeconds` is
 * supplied (a finite number), the scan is further bounded to messages STRICTLY OLDER than the cursor
 * (`< beforeMacSeconds`) — this is how the caller pages deeper: pass the previous page's oldest hit
 * `macSeconds` back as the next `beforeMacSeconds`. The bound is EXCLUSIVE, so the boundary message
 * is never returned twice (note: because `mac_seconds` is whole-second granularity, distinct messages
 * sharing the cursor's exact second are not re-scanned on the next page — an accepted recall trade-off
 * for a simple, duplicate-free cursor).
 */
function buildScanQuery(chatIds, cutoffMacSeconds, scanLimit, beforeMacSeconds) {
  const dateSecs = macDateSecondsExpr('m.date');
  const idList = chatIds.join(',');
  const cursorClause =
    Number.isFinite(beforeMacSeconds) ? `\n  AND ${dateSecs} < ${beforeMacSeconds}` : '';
  return `
SELECT
    cmj.chat_id            AS chat_id,
    m.ROWID                AS rowid,
    m.text                 AS text,
    m.attributedBody       AS attributed_body,
    m.handle_id            AS handle_id,
    m.is_from_me           AS is_from_me,
    m.is_read              AS is_read,
    m.item_type            AS item_type,
    ${dateSecs}            AS mac_seconds
FROM chat_message_join cmj
JOIN message m ON m.ROWID = cmj.message_id
WHERE cmj.chat_id IN (${idList})
  AND ${dateSecs} >= ${cutoffMacSeconds}${cursorClause}
ORDER BY mac_seconds DESC
LIMIT ${scanLimit}
`;
}

/** The empty pagination envelope, returned by every early exit (no query/contacts/matches). */
function emptyPage() {
  return { hits: [], nextCursor: null, hasMore: false };
}

/**
 * Search message CONTENT for `query`, scoped to `contacts`, returning ONE ranked, bounded PAGE of
 * snippet hits plus a recency cursor for fetching older pages (lazy loading / infinite scroll).
 *
 * Paging model: hits are ranked newest-first (recency, then in-message match count). Each call scans
 * up to `scanLimit` candidate messages — the newest ones older than the `beforeMacSeconds` cursor and
 * within the lookback floor — and returns up to `limit` ranked matches. To fetch the next (older)
 * page, pass the returned `nextCursor` back as `beforeMacSeconds`. `hasMore` is true when the page did
 * not exhaust the recall: either the bounded scan filled its `scanLimit` (older candidates may remain)
 * or more matches were found in the scanned window than the `limit` returned.
 *
 * @param {object}   opts
 * @param {string}   [opts.dbPath]           path to chat.db (used when no `db` is injected)
 * @param {object}   [opts.db]               an injected read handle exposing `prepare(sql).all()`
 *                                           (for testing / reuse); when omitted we open `dbPath`
 *                                           read-only and close it when done
 * @param {string}   opts.query              the raw search string. Tokenized on whitespace into TERMS
 *                                           (lowercased; "quoted phrases" kept whole). Terms that name
 *                                           a known contact SCOPE the search to that person's chats;
 *                                           the rest are CONTENT terms ANDed across each conversation.
 * @param {Array}    opts.contacts           `[{ personId, name, values: string[] }]`
 * @param {number}   [opts.lookbackDays]     scan window in days (default ~5y)
 * @param {number}   [opts.scanLimit]        max messages examined per page (default 5000)
 * @param {number}   [opts.limit]            max snippets returned per page (default 50)
 * @param {number}   [opts.beforeMacSeconds] recency cursor — only scan/return messages strictly OLDER
 *                                           than this mac-seconds value (omit for the first page)
 * @param {Date}     [opts.now]              clock injection for the lookback cutoff (default new Date())
 * @returns {{ hits: object[], nextCursor: number|null, hasMore: boolean }} one ranked page + cursor;
 *          an empty page when the query/contacts are empty or nothing matches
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
    beforeMacSeconds,
    now = new Date(),
  } = opts || {};

  const trimmed = typeof query === 'string' ? query.trim() : '';
  if (!trimmed || !Array.isArray(contacts) || contacts.length === 0) return emptyPage();

  // Multi-term semantics: tokenize, then split into PERSON terms (name a known contact → scope) and
  // CONTENT terms (must appear in bodies, ANDed per conversation). `personScopeIds` is the union of
  // every person a person term named.
  const terms = tokenizeQuery(trimmed);
  if (terms.length === 0) return emptyPage();
  const { contentTerms, personScopeIds } = detectPersonTerms(terms, contacts);
  const hasContent = contentTerms.length > 0;

  const index = buildContactIndex(contacts);
  if (index.phone.size === 0 && index.email.size === 0) return emptyPage();

  const db = injectedDb || openReadonly(dbPath);
  const ownsDb = !injectedDb;
  try {
    const rows = (sql) => db.prepare(sql).all();

    const handleToPerson = resolveHandles(rows('SELECT ROWID AS rowid, id AS handle FROM handle'), index);
    if (handleToPerson.size === 0) return emptyPage();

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
    let chatIds = [...matchedParticipants.keys()];
    // Person scoping: when one or more terms named a contact, restrict the scan to chats in which one
    // of those matched persons participates (INTERSECTED with the existing contact-scoping above).
    if (personScopeIds.size > 0) {
      chatIds = chatIds.filter((chatId) =>
        (matchedParticipants.get(chatId) || []).some((p) => personScopeIds.has(p.personId)),
      );
    }
    if (chatIds.length === 0) return emptyPage();

    const displayName = new Map();
    for (const c of rows('SELECT ROWID AS rowid, display_name AS display_name FROM chat')) {
      displayName.set(Number(c.rowid), c.display_name || null);
    }

    const cutoff = dateToMacSeconds(new Date(now.getTime() - lookbackDays * 86_400_000));
    const cursor = Number.isFinite(beforeMacSeconds) ? beforeMacSeconds : undefined;
    const messages = rows(buildScanQuery(chatIds, cutoff, scanLimit, cursor));

    // First pass: decode each scanned message, record which CONTENT terms it contains (and how many
    // occurrences), and group by conversation so we can apply the conversation-level AND gate. Message
    // order (recency desc) is preserved within each chat's bucket.
    //
    // KNOWN LIMITATION: the conversation-level AND is evaluated ONLY over the messages in THIS page's
    // bounded scan window (lookback floor + `scanLimit`, older than the cursor). A content term that
    // appears solely OUTSIDE that window won't be seen, so a conversation that truly contains every
    // term across all time can be missed on a given page. This is an accepted recall trade-off for a
    // simple, responsive, duplicate-free cursor (paging deeper scans older windows).
    const perChat = new Map(); // chatId -> { termsSeen: Set<string>, msgs: [{ msg, text, matchedTerms, occ }] }
    for (const msg of messages) {
      const text = decodeAttributedBody(msg.attributed_body, msg.text);
      if (!text) continue;
      const matchedTerms = [];
      let occ = 0;
      for (const term of contentTerms) {
        const c = countOccurrences(text, term);
        if (c > 0) {
          matchedTerms.push(term);
          occ += c;
        }
      }
      const chatId = Number(msg.chat_id);
      let entry = perChat.get(chatId);
      if (!entry) {
        entry = { termsSeen: new Set(), msgs: [] };
        perChat.set(chatId, entry);
      }
      for (const t of matchedTerms) entry.termsSeen.add(t);
      entry.msgs.push({ msg, text, matchedTerms, occ });
    }

    // Second pass: keep only conversations that satisfy the AND gate — every content term appears
    // somewhere in the chat's scanned window (person-only queries, with no content terms, qualify
    // every scoped chat). For qualifying chats, emit a snippet hit per message that carries at least
    // one content term (or every message, for person-only). Snippets window on the matched terms;
    // person-only hits fall back to a lead snippet of the recent message.
    const hits = [];
    for (const entry of perChat.values()) {
      const qualifies = !hasContent || contentTerms.every((t) => entry.termsSeen.has(t));
      if (!qualifies) continue;

      for (const { msg, text, matchedTerms, occ } of entry.msgs) {
        if (hasContent && matchedTerms.length === 0) continue;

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
          // The chat.db chat ROWID this hit belongs to. Threaded through so the friend card can
          // "zero in" on the EXACT clicked conversation (see messagesThread.getCombinedThread) rather
          // than re-resolving the person's chats from scratch.
          chatId,
          isGroup,
          chatName: isGroup ? displayName.get(chatId) || null : null,
          snippet: hasContent ? buildSnippet(text, matchedTerms) : buildHeadSnippet(text),
          matchCount: occ,
          distinctTermCount: matchedTerms.length,
          macSeconds: msg.mac_seconds,
          date: macAbsoluteToDate(msg.mac_seconds).toISOString(),
          messageRowId: Number(msg.rowid),
        });
      }
    }

    // Rank the whole scanned window, then slice to one page. `hasMore` is honest about deeper recall:
    //  - the bounded scan FILLED its `scanLimit`, so older candidates may remain unexamined; or
    //  - the scanned window yielded MORE matches than this page returned (the remainder pages next).
    // The cursor to continue from is the oldest hit RETURNED (its `macSeconds`). If the window was
    // capped but produced no hits at all, we still advance — using the oldest CANDIDATE scanned — so
    // paging never stalls on a dense run of non-matching messages.
    const ranked = rankHits(hits);
    const page = ranked.slice(0, limit);
    const scanCapped = messages.length >= scanLimit;
    const moreInWindow = ranked.length > page.length;
    const hasMore = scanCapped || moreInWindow;

    let nextCursor = null;
    if (hasMore) {
      if (page.length > 0) {
        nextCursor = page[page.length - 1].macSeconds;
      } else if (messages.length > 0) {
        nextCursor = messages[messages.length - 1].mac_seconds;
      }
    }

    return { hits: page, nextCursor, hasMore };
  } finally {
    if (ownsDb && db && typeof db.close === 'function') db.close();
  }
}

module.exports = {
  searchMessages,
  buildContactIndex,
  resolveHandles,
  countOccurrences,
  tokenizeQuery,
  contactNameMatchesTerm,
  detectPersonTerms,
  buildSnippet,
  buildHeadSnippet,
  rankHits,
  buildScanQuery,
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_SCAN_LIMIT,
  DEFAULT_RESULT_LIMIT,
};
