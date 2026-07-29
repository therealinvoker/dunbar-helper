'use strict';

// Combined per-person CONVERSATION reader: merges a friend's 1:1 macOS Messages (chat.db) thread and
// their 1:1 WhatsApp thread into ONE chronological (ascending) timeline for the desktop friend card's
// "Conversation" section. Companion to messagesSearch.js (which finds hits); this fetches the actual
// thread around a person / a clicked message.
//
// Design mirrors messagesSearch.js:
//   * Reads go through the shared read-only path and are BOUNDED (lookback floor + per-page scan
//     LIMIT + a recency cursor for older-page paging). Never loads unbounded history.
//   * The DB-touching orchestrator accepts injectable read handles (`db` for chat.db, `waDb` for the
//     WhatsApp store) so it is unit-testable without the Electron-ABI better-sqlite3 binary.
//   * All merge / sort / window logic is factored into PURE exported helpers.
//
// WhatsApp is best-effort: if its store is unavailable (no handle / a read throws) the section
// gracefully degrades to Messages-only and never errors.

const { openReadonly } = require('../sqlite');
const {
  macAbsoluteToDate,
  dateToMacSeconds,
  isEmail,
  normalizeEmail,
  phoneMatchKey,
} = require('../utils');
const { decodeAttributedBody } = require('../attributedBody');
const { buildContactIndex, resolveHandles, buildScanQuery } = require('./messagesSearch');
const { readWhatsAppThread } = require('./whatsapp');

const DEFAULT_THREAD_LOOKBACK_DAYS = 1825; // ~5 years, matching the search reader
const DEFAULT_THREAD_SCAN_LIMIT = 4000; // max rows examined PER SOURCE per page
const DEFAULT_THREAD_LIMIT = 80; // timeline items returned per page (window size)

/**
 * PURE: merge any number of per-source item lists into ONE list sorted ASCENDING by time (oldest
 * first, so the newest sits at the bottom like a chat). Deterministic tie-break for items sharing the
 * exact same mac-second: by `source` name, then numeric `messageRowId`. De-dupes on the stable `id`
 * (`"<source>:<rowid>"`), so a re-fetch overlap can never double-list a message. Does not mutate
 * inputs.
 *
 * @param {...object[]} lists  each `{ id, source, messageRowId, macSeconds, ... }[]`
 * @returns {object[]}
 */
function mergeThreadItems(...lists) {
  const seen = new Set();
  const merged = [];
  for (const list of lists) {
    for (const it of list || []) {
      if (!it || seen.has(it.id)) continue;
      seen.add(it.id);
      merged.push(it);
    }
  }
  merged.sort((a, b) => {
    if (a.macSeconds !== b.macSeconds) return a.macSeconds - b.macSeconds;
    if (a.source !== b.source) return a.source < b.source ? -1 : 1;
    return (a.messageRowId || 0) - (b.messageRowId || 0);
  });
  return merged;
}

/**
 * PURE: pick the page WINDOW out of an ascending, merged timeline.
 *
 * Two modes:
 *   1. "Zero in" (deep-link): when `aroundMessageRowId` (+ optional `aroundSource`, default
 *      'messages') matches an item, return a window of up to `limit` items that INCLUDES the focus,
 *      with a little context BELOW it and the remainder ABOVE (older). The focus's `id` is returned
 *      as `focusId` so the UI can highlight + scroll to it. If the focus isn't present, falls back to
 *      the tail window.
 *   2. Default: the most-recent `limit` items (the tail), so a normally-opened card shows recent
 *      conversation with the newest at the bottom.
 *
 * `hasOlder` is true when the window's first item is not the list's first item (older items exist
 * before the window and can be paged in on scroll-up).
 *
 * @param {object[]} items  ascending merged timeline
 * @param {object}   [opts]
 * @param {number}   [opts.limit]
 * @param {number}   [opts.aroundMessageRowId]
 * @param {string}   [opts.aroundSource]
 * @returns {{ page: object[], focusId: string|null, hasOlder: boolean }}
 */
function windowThreadItems(items, { limit = DEFAULT_THREAD_LIMIT, aroundMessageRowId, aroundSource = 'messages' } = {}) {
  const list = Array.isArray(items) ? items : [];
  const n = list.length;
  if (n === 0) return { page: [], focusId: null, hasOlder: false };

  let focusIdx = -1;
  if (Number.isFinite(aroundMessageRowId)) {
    focusIdx = list.findIndex(
      (it) => it.source === aroundSource && Number(it.messageRowId) === Number(aroundMessageRowId),
    );
  }

  let start;
  let focusId = null;
  if (focusIdx !== -1) {
    focusId = list[focusIdx].id;
    // Keep a quarter of the window BELOW the focus (newer context), the rest ABOVE (older history).
    const below = Math.floor(limit / 4);
    const end = Math.min(n, focusIdx + below + 1);
    start = Math.max(0, end - limit);
    return { page: list.slice(start, end), focusId, hasOlder: start > 0 };
  }

  start = Math.max(0, n - limit);
  return { page: list.slice(start), focusId, hasOlder: start > 0 };
}

/**
 * Resolve the chat.db chat ROWID(s) for a person's Messages thread. When a `chatId` is supplied (the
 * exact chat the user clicked in search), it wins verbatim — that IS the thread to zero in on. Else
 * resolve the person's handles → EVERY chat they participate in, BOTH their 1:1 thread AND the group
 * chats they're a member of, so the conversation section shows all of it merged. Never scans chats
 * the person isn't in.
 *
 * @param {object} db        injected read handle (`prepare(sql).all()`)
 * @param {object|null} contact  `{ personId, name, values: string[] }`
 * @param {number} [chatId]
 * @returns {number[]}
 */
function resolveMessagesChatIds(db, contact, chatId) {
  if (Number.isFinite(chatId)) return [Number(chatId)];
  if (!contact) return [];
  const index = buildContactIndex([contact]);
  if (index.phone.size === 0 && index.email.size === 0) return [];
  const rows = (sql) => db.prepare(sql).all();
  const handleToPerson = resolveHandles(rows('SELECT ROWID AS rowid, id AS handle FROM handle'), index);
  if (handleToPerson.size === 0) return [];

  const memberships = rows('SELECT chat_id AS chat_id, handle_id AS handle_id FROM chat_handle_join');
  const matched = new Set();
  for (const m of memberships) {
    if (handleToPerson.has(Number(m.handle_id))) matched.add(Number(m.chat_id));
  }
  return [...matched];
}

/**
 * PURE: build per-chat metadata for the scanned chats. A chat with more than one participant is a
 * GROUP; groups carry their `chat.display_name` (may be null for an unnamed group). 1:1 chats are not
 * groups and carry no name. `membershipRows` is `chat_handle_join` (participant rows); `chatRows` is
 * `[{ rowid, display_name }]` from `chat`.
 *
 * @returns {Map<number, { isGroup: boolean, chatName: string|null }>}
 */
function buildChatMeta(membershipRows, chatRows) {
  const participantCount = new Map();
  for (const m of membershipRows || []) {
    const cid = Number(m.chat_id);
    participantCount.set(cid, (participantCount.get(cid) || 0) + 1);
  }
  const nameByChat = new Map();
  for (const c of chatRows || []) nameByChat.set(Number(c.rowid), c.display_name || null);
  const meta = new Map();
  for (const [cid, count] of participantCount) {
    const isGroup = count > 1;
    meta.set(cid, { isGroup, chatName: isGroup ? nameByChat.get(cid) || null : null });
  }
  return meta;
}

/**
 * PURE: map each `handle` ROWID to a human sender NAME for group attribution: the owning contact's
 * name when the handle belongs to a known contact, else the raw handle (phone/email) as a fallback.
 * `handleRows` is `[{ rowid, handle }]`; `contacts` is the full app contact list (for name lookup).
 *
 * @returns {Map<number, string>}
 */
function buildMessagesSenderIndex(handleRows, contacts) {
  const index = buildContactIndex(Array.isArray(contacts) ? contacts : []);
  const byHandleId = new Map();
  for (const row of handleRows || []) {
    const handle = row.handle;
    if (!handle) continue;
    const owner = isEmail(handle)
      ? index.email.get(normalizeEmail(handle))
      : index.phone.get(phoneMatchKey(handle));
    byHandleId.set(Number(row.rowid), owner && owner.name ? owner.name : handle);
  }
  return byHandleId;
}

/**
 * Read ONE bounded page of a person's Messages (chat.db) thread as normalized timeline items — their
 * 1:1 thread AND any group chats they're in. Reuses messagesSearch.buildScanQuery (same bounded
 * newest-first scan + `< beforeMacSeconds` cursor) and the shared attributedBody decoder. Messages
 * with no decodable text (pure attachments / tapbacks with no body) are skipped — the conversation
 * view surfaces readable text; media-only rows are a documented v1 omission on the Messages side
 * (WhatsApp media DO surface via a placeholder).
 *
 * For group rows, `isGroup`/`chatName` come from `chatMeta` and `senderName` attributes an inbound
 * message to its sender via `senderIndex` (null for the user's own messages and for 1:1 rows).
 *
 * @returns {{ items: object[], scanCapped: boolean }}
 */
function readMessagesThread({
  db,
  chatIds,
  chatMeta,
  senderIndex,
  cutoffMacSeconds,
  scanLimit = DEFAULT_THREAD_SCAN_LIMIT,
  beforeMacSeconds,
}) {
  if (!Array.isArray(chatIds) || chatIds.length === 0) return { items: [], scanCapped: false };
  const rows = db.prepare(buildScanQuery(chatIds, cutoffMacSeconds, scanLimit, beforeMacSeconds)).all();
  const items = [];
  for (const r of rows) {
    const text = decodeAttributedBody(r.attributed_body, r.text);
    if (text == null || text.length === 0) continue;
    const chatId = Number(r.chat_id);
    const meta = (chatMeta && chatMeta.get(chatId)) || { isGroup: false, chatName: null };
    const isFromMe = !!r.is_from_me;
    items.push({
      source: 'messages',
      id: `messages:${Number(r.rowid)}`,
      messageRowId: Number(r.rowid),
      text,
      isFromMe,
      macSeconds: r.mac_seconds,
      date: macAbsoluteToDate(r.mac_seconds).toISOString(),
      isGroup: meta.isGroup,
      chatId,
      chatName: meta.isGroup ? meta.chatName : null,
      senderName:
        meta.isGroup && !isFromMe ? (senderIndex && senderIndex.get(Number(r.handle_id))) || null : null,
    });
  }
  return { items, scanCapped: rows.length >= scanLimit };
}

/** The empty envelope, returned by early exits (no contact/chat, nothing to read). */
function emptyThread(whatsappAvailable = false) {
  return {
    items: [],
    nextCursor: null,
    hasMore: false,
    whatsappAvailable,
    whatsappGroupsAvailable: false,
    focusId: null,
  };
}

/**
 * Fetch ONE bounded, merged page of a person's combined Messages + WhatsApp conversation.
 *
 * Paging + zero-in model:
 *   * Normal open: no cursor → scan the newest bounded window of EACH source, merge ascending, return
 *     the most-recent `limit` items (newest at the bottom).
 *   * Deep-link ("zero in"): pass `aroundMessageRowId` + `aroundMacSeconds` (from the clicked search
 *     hit). The scan is seeded just after that moment so the clicked message and its older context are
 *     fetched; the returned window is centered to INCLUDE the clicked message, whose `id` comes back
 *     as `focusId` for highlight + scroll.
 *   * Older paging (scroll-up): pass the previous page's `nextCursor` back as `beforeMacSeconds` to
 *     fetch strictly-older items.
 *
 * WhatsApp is best-effort: absent handle or a read error → Messages-only, `whatsappAvailable:false`,
 * never throws.
 *
 * @param {object}   opts
 * @param {string}   [opts.dbPath]            chat.db path (opened read-only when no `db` injected)
 * @param {object}   [opts.db]                injected chat.db read handle (tests / reuse)
 * @param {string}   [opts.whatsappDbPath]    WhatsApp store path (opened read-only when no `waDb`)
 * @param {object}   [opts.waDb]              injected WhatsApp read handle (tests / reuse)
 * @param {boolean}  [opts.whatsappAvailable] gate WhatsApp reads (desktop passes its FDA/existence probe)
 * @param {object}   opts.contact             `{ personId, name, values: string[] }`
 * @param {Array}    [opts.contacts]          full app contact list, for GROUP sender-name attribution
 * @param {number}   [opts.chatId]            exact clicked chat ROWID (wins over handle resolution)
 * @param {number}   [opts.aroundMessageRowId] clicked message ROWID to zero in on
 * @param {number}   [opts.aroundMacSeconds]  clicked message time — seeds the scan for deep-link
 * @param {number}   [opts.beforeMacSeconds]  recency cursor for older-page paging
 * @param {number}   [opts.limit]             timeline items per page
 * @param {number}   [opts.lookbackDays]      lookback floor override
 * @param {number}   [opts.scanLimit]         per-source scan cap override
 * @param {Date}     [opts.now]               clock injection for the lookback cutoff
 * @returns {{ items: object[], nextCursor: number|null, hasMore: boolean,
 *            whatsappAvailable: boolean, whatsappGroupsAvailable: boolean, focusId: string|null }}
 */
function getCombinedThread(opts) {
  const {
    dbPath,
    db: injectedDb,
    whatsappDbPath,
    waDb: injectedWaDb,
    whatsappAvailable = injectedWaDb != null || whatsappDbPath != null,
    contact,
    contacts,
    chatId,
    aroundMessageRowId,
    aroundMacSeconds,
    beforeMacSeconds,
    limit = DEFAULT_THREAD_LIMIT,
    lookbackDays = DEFAULT_THREAD_LOOKBACK_DAYS,
    scanLimit = DEFAULT_THREAD_SCAN_LIMIT,
    now = new Date(),
  } = opts || {};

  const cutoff = dateToMacSeconds(new Date(now.getTime() - lookbackDays * 86_400_000));

  // The scan cursor: an explicit older-page cursor wins; otherwise a deep-link seeds the scan just
  // AFTER the clicked message (exclusive `< aroundMacSeconds + 1`) so that message + its history load.
  const cursor = Number.isFinite(beforeMacSeconds)
    ? beforeMacSeconds
    : Number.isFinite(aroundMacSeconds) && !Number.isFinite(beforeMacSeconds)
      ? aroundMacSeconds + 1
      : undefined;

  const db = injectedDb || (dbPath ? openReadonly(dbPath) : null);
  if (!db) return emptyThread(whatsappAvailable);
  const ownsDb = !injectedDb && db;

  let waDb = injectedWaDb || null;
  let ownsWaDb = false;
  try {
    const chatIds = resolveMessagesChatIds(db, contact, chatId);

    // Per-chat metadata (group flag + name) and a handle→sender-name index, so GROUP rows can be
    // labeled with who sent them and which group they belong to. Only read when there are chats.
    let chatMeta = new Map();
    let senderIndex = new Map();
    if (chatIds.length > 0) {
      const rows = (sql) => db.prepare(sql).all();
      const membershipRows = rows('SELECT chat_id AS chat_id, handle_id AS handle_id FROM chat_handle_join');
      const chatRows = rows('SELECT ROWID AS rowid, display_name AS display_name FROM chat');
      chatMeta = buildChatMeta(membershipRows, chatRows);
      const handleRows = rows('SELECT ROWID AS rowid, id AS handle FROM handle');
      const nameContacts = Array.isArray(contacts) && contacts.length > 0 ? contacts : [contact].filter(Boolean);
      senderIndex = buildMessagesSenderIndex(handleRows, nameContacts);
    }

    const { items: messagesItems, scanCapped: messagesCapped } = readMessagesThread({
      db,
      chatIds,
      chatMeta,
      senderIndex,
      cutoffMacSeconds: cutoff,
      scanLimit,
      beforeMacSeconds: cursor,
    });

    // WhatsApp (best-effort). Open the store read-only only when gated available and no handle was
    // injected; any failure degrades to Messages-only.
    let whatsappItems = [];
    let whatsappCapped = false;
    let waOk = false;
    let waGroupsOk = false;
    if (whatsappAvailable && contact) {
      try {
        if (!waDb && whatsappDbPath) {
          waDb = openReadonly(whatsappDbPath);
          ownsWaDb = true;
        }
        if (waDb) {
          const wa = readWhatsAppThread({
            db: waDb,
            contactValues: contact.values,
            cutoffMacSeconds: cutoff,
            scanLimit,
            beforeMacSeconds: cursor,
          });
          whatsappItems = wa.items;
          whatsappCapped = wa.scanCapped;
          waGroupsOk = wa.groupsAvailable !== false;
          waOk = true;
        }
      } catch {
        // Swallow: the section shows Messages only when WhatsApp can't be read.
        whatsappItems = [];
        whatsappCapped = false;
        waOk = false;
        waGroupsOk = false;
      }
    }

    const merged = mergeThreadItems(messagesItems, whatsappItems);
    // Only treat the FIRST deep-link load (no older-page cursor) as a zero-in; subsequent scroll-up
    // pages are plain tail windows of the older slice.
    const around = !Number.isFinite(beforeMacSeconds) ? aroundMessageRowId : undefined;
    const { page, focusId, hasOlder } = windowThreadItems(merged, {
      limit,
      aroundMessageRowId: around,
      aroundSource: 'messages',
    });

    const hasMore = hasOlder || messagesCapped || whatsappCapped;
    const nextCursor = hasMore && page.length > 0 ? page[0].macSeconds : null;

    return {
      items: page,
      nextCursor,
      hasMore,
      whatsappAvailable: waOk,
      whatsappGroupsAvailable: waOk && waGroupsOk,
      focusId,
    };
  } finally {
    if (ownsDb && typeof db.close === 'function') db.close();
    if (ownsWaDb && waDb && typeof waDb.close === 'function') waDb.close();
  }
}

module.exports = {
  getCombinedThread,
  mergeThreadItems,
  windowThreadItems,
  resolveMessagesChatIds,
  buildChatMeta,
  buildMessagesSenderIndex,
  readMessagesThread,
  DEFAULT_THREAD_LOOKBACK_DAYS,
  DEFAULT_THREAD_SCAN_LIMIT,
  DEFAULT_THREAD_LIMIT,
};
