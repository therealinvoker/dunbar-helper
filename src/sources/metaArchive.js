'use strict';

// Meta "Download Your Information" archive source (Instagram + Facebook/Messenger).
//
// Faithful Node port of the phone's dunbar-app/src/lib/meta-import.ts. The user exports their own
// data from Meta as a JSON archive and points us at the `.zip` (or an already-unzipped folder). We
// unzip + parse locally with the same pure-JS unzipper the phone uses (`fflate`); nothing is
// uploaded and no Meta API / OAuth is involved. We read only direct-message threads
// (`messages/(inbox|archived_threads)/<thread>/message_N.json` — frequency + last-contact, never
// message text) and, for Facebook archives, the friends list (names only). Media is skipped by the
// unzip filter.
//
// Archives are NAME-only (Meta DMs carry no phone/email), so records are emitted as SourceContacts
// with `handleType: HANDLE_NAME`. They flow through the SAME `pipeline.mergeContacts` as iMessage /
// WhatsApp; a name only fuses with a phone/email person when the Contacts resolver ties the name to
// the same record (otherwise the person stands alone). See the phone module for the original logic.
//
// Intentional divergences from meta-import.ts (documented):
//   * Output is a plain array of SourceContact (not a DB write / progress store) — archives don't
//     fit the DB `MessageSource` interface, and Electron just needs the parsed contacts.
//   * The emitted `source` is the PLATFORM the user picked ('instagram' | 'facebook'), so the CSV
//     `source` column reads e.g. "imessage,instagram". The phone's finer 'messenger' label (FB DMs)
//     is folded into 'facebook'. The messenger-vs-facebook distinction is still used INTERNALLY by
//     the dedupe so a message-bearing thread outranks a name-only friend.
//   * A friend with no DM (no timestamp) surfaces with `lastContacted = new Date(0)` because the
//     CSV always needs a real Date; such rows are low-signal and mainly matter when they merge.

const fs = require('node:fs');
const path = require('node:path');

const { unzip, strFromU8 } = require('fflate');

const { HANDLE_NAME } = require('../models');
const { nameMatchKey } = require('../utils');

/**
 * DM `message_N.json` under `messages/(inbox|archived_threads)/<thread>/`, with an optional prefix
 * (e.g. `your_instagram_activity/`). Requires exactly one path segment for the thread folder so
 * nested media (`.../photos/x.jpg`) never matches.
 */
const DM_RE = /(^|\/)messages\/(inbox|archived_threads)\/[^/]+\/message_\d+\.json$/;

/** Facebook friends list (names only). */
const FRIENDS_RE = /(^|\/)friends_and_followers\/friends\.json$/;

/**
 * HTML variants of the same files. Meta's DEFAULT "Download Your Information" export is HTML, not
 * JSON, so we accept `message_N.html` / `friends.html` too. Parsing HTML is best-effort/brittle (see
 * {@link parseHtmlThread}); callers surface a "re-request JSON" warning when an HTML archive is used.
 */
const DM_HTML_RE = /(^|\/)messages\/(inbox|archived_threads)\/[^/]+\/message_\d+\.html$/;
const FRIENDS_HTML_RE = /(^|\/)friends_and_followers\/friends\.html$/;

/** Only extract DM thread files (JSON or HTML) + friends list; skip everything else (media, etc.). */
function unzipFilter(file) {
  const n = file.name;
  return DM_RE.test(n) || FRIENDS_RE.test(n) || DM_HTML_RE.test(n) || FRIENDS_HTML_RE.test(n);
}

/**
 * Which serialization an archive uses. JSON is preferred (structured, reliable). HTML is Meta's
 * default and is parsed best-effort. If BOTH are present we treat it as JSON silently.
 */
function detectArchiveFormat(paths) {
  let html = false;
  for (const p of paths) {
    if (DM_RE.test(p) || FRIENDS_RE.test(p)) return 'json';
    if (DM_HTML_RE.test(p) || FRIENDS_HTML_RE.test(p)) html = true;
  }
  return html ? 'html' : 'json';
}

/**
 * Repair Meta's classic mojibake: it double-encodes UTF-8 text as latin1, so a name like "José"
 * arrives as "JosÃ©". Reinterpret each char code as a raw byte and decode those bytes as UTF-8.
 * Guarded to strings whose char codes are all ≤ 0xFF; anything already carrying real multi-byte
 * Unicode is left untouched. Pure ASCII round-trips unchanged. (Ported verbatim.)
 */
function fixMojibake(s) {
  if (!s) return s;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0xff) return s;
  }
  try {
    return strFromU8(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  } catch {
    return s;
  }
}

/** Strip a `message_N.json`/`message_N.html` filename to get the thread folder key. */
function threadFolder(p) {
  return p.replace(/\/message_\d+\.(json|html)$/, '');
}

// ── HTML parsing (best-effort / brittle) ─────────────────────────────────────
//
// Meta's DEFAULT export is HTML with OBFUSCATED, VERSIONED CSS classes and LOCALIZED date strings,
// so we deliberately avoid brittle exact-class selectors. Instead we work structurally: pull leaf
// elements + their (obfuscated) class, detect timestamps by text pattern, identify the sender class
// by anchoring on the <title> (the dyad's other participant), and fall back to a repetition-ratio
// heuristic. It's best-effort by nature — a future layout change can still break it, which is WHY
// the JSON export stays preferred and HTML use triggers a "re-request JSON" warning.

/** Decode the handful of HTML entities Meta emits (numeric + the common named ones). */
function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const MONTH_RE =
  /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|janv|f[eé]vr|mars|avr|mai|juin|juil|ao[uû]t|d[eé]c)\b/i;

/**
 * Broad "does this text look like a date/time?" detector — deliberately permissive so a message's
 * footer is recognized even when its exact date string won't `Date.parse` (localized formats). Used
 * to separate date footers from sender/content leaves.
 */
function isDateLike(s) {
  if (!s) return false;
  if (/\d{1,2}:\d{2}/.test(s)) return true; // a clock time
  if (MONTH_RE.test(s)) return true; // an English/French month token
  if (/\b\d{1,4}[/.\-]\d{1,2}[/.\-]\d{1,4}\b/.test(s)) return true; // 2023-01-02, 1/2/23, …
  return false;
}

/**
 * Best-effort parse of a Meta HTML timestamp to epoch ms, or undefined. Tries `Date.parse` first,
 * then a light normalization for Meta's quirks (narrow no-break space + glued "am/pm"). Anything
 * still unparseable (e.g. non-English locales) returns undefined so the caller counts the message
 * but skips it for the max-timestamp.
 */
function parseMetaHtmlDate(s) {
  if (!s) return undefined;
  const direct = Date.parse(s);
  if (!Number.isNaN(direct)) return direct;
  const norm = s
    .replace(/[\u202f\u00a0]/g, ' ') // narrow / non-breaking spaces Meta puts before AM/PM
    .replace(/(\d)\s*(am|pm)\b/i, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  const parsed = Date.parse(norm);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * Extract leaf elements (`<div|span|td|a|h1-6>text</tag>` with NO nested tags) as { cls, text }.
 * The obfuscated class is captured but never hardcoded — it's only used to GROUP like leaves so we
 * can tell sender headings (few distinct, repeated) from message content (many distinct).
 */
function htmlLeafElements(html) {
  const out = [];
  const re = /<(div|span|td|a|h[1-6])\b([^>]*)>([^<]*)<\/\1>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const text = decodeEntities(m[3]).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const clsMatch = /class\s*=\s*"([^"]*)"/i.exec(m[2]);
    out.push({ cls: clsMatch ? clsMatch[1] : '', text });
  }
  return out;
}

/** A person-name-ish string: has a letter, reasonable length, no sentence punctuation. */
function looksLikeName(s) {
  return s.length >= 1 && s.length <= 60 && /\p{L}/u.test(s) && !/[?!]/.test(s);
}

/**
 * Parse ONE Meta message HTML file into { participants (raw, mojibake NOT yet fixed), messageCount,
 * timestamps }. Participants come from the sender-heading leaves; the sender class is found by
 * matching the <title> (dyad's other participant), else the non-date leaf class with the strongest
 * repetition (senders repeat; content doesn't). Names are left RAW so the shared merge applies
 * {@link fixMojibake} exactly once (same as the JSON path).
 */
function parseHtmlThread(html) {
  const titleMatch = /<title>([^<]*)<\/title>/i.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  const leaves = htmlLeafElements(html);
  const dateLeaves = leaves.filter((l) => isDateLike(l.text));
  const nonDate = leaves.filter((l) => !isDateLike(l.text));

  const timestamps = [];
  for (const l of dateLeaves) {
    const ms = parseMetaHtmlDate(l.text);
    if (typeof ms === 'number') timestamps.push(ms);
  }

  // Group non-date leaves by class to distinguish sender headings from content.
  const byClass = new Map();
  for (const l of nonDate) {
    let g = byClass.get(l.cls);
    if (!g) {
      g = { count: 0, texts: new Set() };
      byClass.set(l.cls, g);
    }
    g.count += 1;
    g.texts.add(l.text);
  }

  // Prefer the class that carries the <title> string (the dyad's other participant) — the strongest,
  // locale-proof signal. A one-off page header can share the title text, so pick the HIGHEST-count
  // class that contains it (senders repeat; a header appears once). Otherwise fall back to the
  // name-like class with the strongest repetition (senders repeat, message content doesn't).
  let senderClass;
  if (title) {
    let best = -1;
    for (const [cls, g] of byClass) {
      if (g.texts.has(title) && g.count > best) {
        best = g.count;
        senderClass = cls;
      }
    }
  }
  if (senderClass === undefined) {
    let bestScore = 0;
    for (const [cls, g] of byClass) {
      if (![...g.texts].every(looksLikeName)) continue;
      const score = g.count / g.texts.size;
      if (score > bestScore) {
        bestScore = score;
        senderClass = cls;
      }
    }
  }

  const senderLeaves =
    senderClass !== undefined ? nonDate.filter((l) => l.cls === senderClass) : [];
  const participantSet = new Set(senderLeaves.map((l) => l.text));
  if (participantSet.size === 0 && title) participantSet.add(title);

  // Every message carries a date footer, so the (broadly-detected) date-leaf count is the reliable
  // message counter — independent of whether each date string actually parses.
  const messageCount = dateLeaves.length > 0 ? dateLeaves.length : senderLeaves.length;
  return { participants: [...participantSet], messageCount, timestamps };
}

/**
 * Convert a parsed HTML thread into the SAME `{ path, thread }` shape a `message_N.json` file
 * yields, so it flows through the identical {@link mergeThreads}/{@link parseInbox} pipeline
 * (self-detection, dyad-only, multi-batch merge, mojibake repair). Unparseable-date messages are
 * still counted (padding entries with no timestamp) but don't affect the max.
 */
function htmlThreadToFile(path, parsed) {
  const messages = parsed.timestamps.map((timestamp_ms) => ({ timestamp_ms }));
  const untimed = Math.max(0, parsed.messageCount - parsed.timestamps.length);
  for (let i = 0; i < untimed; i += 1) messages.push({});
  return { path, thread: { participants: parsed.participants.map((name) => ({ name })), messages } };
}

/**
 * Parse a Facebook `friends.html` into name-only people (mojibake repaired), mirroring
 * {@link parseFacebookFriends}. Best-effort: friend names are the most-repeated non-date leaf class
 * (the list rows); page chrome and dates are dropped.
 */
function parseFacebookFriendsHtml(html) {
  const leaves = htmlLeafElements(html).filter((l) => !isDateLike(l.text) && looksLikeName(l.text));
  const byClass = new Map();
  for (const l of leaves) {
    let g = byClass.get(l.cls);
    if (!g) {
      g = { count: 0, texts: [] };
      byClass.set(l.cls, g);
    }
    g.count += 1;
    g.texts.push(l.text);
  }
  let best;
  for (const g of byClass.values()) {
    if (!best || g.count > best.count) best = g;
  }
  const names = best ? best.texts : [];
  return names.map((name) => ({ name: fixMojibake(name), messageCount: 0, source: 'facebook' }));
}

/**
 * Group `message_N.json` files by thread folder, merging multi-batch threads
 * (`message_1.json`, `message_2.json`, …) into one, and decoding every participant name via
 * {@link fixMojibake}. Participants are read from whichever batch carries the most.
 */
function mergeThreads(files) {
  const byFolder = new Map();
  for (const { path: p, thread } of files) {
    const key = threadFolder(p);
    let merged = byFolder.get(key);
    if (!merged) {
      merged = { participants: [], messageCount: 0, lastContactAt: 0 };
      byFolder.set(key, merged);
    }
    const names = (thread.participants ?? [])
      .map((part) => (typeof part?.name === 'string' ? fixMojibake(part.name) : ''))
      .filter(Boolean);
    if (names.length > merged.participants.length) merged.participants = names;
    for (const m of thread.messages ?? []) {
      merged.messageCount += 1;
      if (typeof m.timestamp_ms === 'number' && m.timestamp_ms > merged.lastContactAt) {
        merged.lastContactAt = m.timestamp_ms;
      }
    }
  }
  return [...byFolder.values()];
}

/**
 * Detect the archive owner ("self"): the participant present in EVERY thread, else the most
 * frequent participant across threads. Returns undefined only when there are no participants.
 * (Ported verbatim.)
 */
function detectSelf(threads) {
  const counts = new Map();
  for (const t of threads) {
    for (const name of new Set(t.participants)) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  if (counts.size === 0) return undefined;
  const total = threads.length;
  const inAll = [...counts.entries()].filter(([, c]) => c === total).map(([n]) => n);
  if (inAll.length === 1) return inAll[0];
  let best;
  let bestCount = -1;
  for (const [name, c] of counts) {
    if (c > bestCount) {
      best = name;
      bestCount = c;
    }
  }
  return best;
}

/**
 * Parse a Meta DM inbox into per-person frequency signals. Merges multi-batch threads, subtracts
 * self, keeps only dyads (exactly two participants; group chats excluded), and repairs mojibake.
 * (Ported verbatim.)
 */
function parseInbox(files, source) {
  const threads = mergeThreads(files);
  const self = detectSelf(threads);
  const people = [];
  for (const t of threads) {
    if (t.participants.length !== 2) continue;
    const others = t.participants.filter((n) => n !== self);
    if (others.length !== 1) continue;
    people.push({
      name: others[0],
      messageCount: t.messageCount,
      lastContactAt: t.lastContactAt > 0 ? t.lastContactAt : undefined,
      source,
    });
  }
  return people;
}

/**
 * Parse a Facebook `friends.json` into name-only people. Tolerates `{ friends: [{ name }] }` and a
 * bare array root. (Ported verbatim.)
 */
function parseFacebookFriends(json) {
  const list = Array.isArray(json)
    ? json
    : Array.isArray(json?.friends)
      ? json.friends
      : [];
  const people = [];
  for (const entry of list) {
    const name = entry?.name;
    if (typeof name === 'string' && name.trim()) {
      people.push({ name: fixMojibake(name), messageCount: 0, source: 'facebook' });
    }
  }
  return people;
}

/**
 * Combine people from every parsed group and dedupe by normalized name: sum message counts, keep
 * the newest last-contact, and prefer a message-bearing source label (instagram/messenger) over a
 * name-only "facebook" friend. (Ported verbatim; returns MetaPerson-shaped rows.)
 */
function combineAndDedupe(groups) {
  const byName = new Map();
  for (const group of groups) {
    for (const p of group) {
      const key = nameMatchKey(p.name);
      if (!key) continue;
      const existing = byName.get(key);
      if (!existing) {
        byName.set(key, { ...p });
        continue;
      }
      existing.messageCount += p.messageCount;
      if ((p.lastContactAt ?? 0) > (existing.lastContactAt ?? 0)) {
        existing.lastContactAt = p.lastContactAt;
      }
      if (existing.source === 'facebook' && p.source !== 'facebook') {
        existing.source = p.source;
        existing.name = p.name;
      }
    }
  }
  return [...byName.values()].map((p) => ({
    name: p.name,
    messageCount: p.messageCount > 0 ? p.messageCount : undefined,
    lastContactAt: p.lastContactAt,
    source: p.source,
  }));
}

// ── Archive reading ──────────────────────────────────────────────────────────

/** Promisified fflate `unzip` with the DM/friends filter (drops media before decompressing). */
function unzipFiltered(bytes) {
  return new Promise((resolve, reject) => {
    unzip(bytes, { filter: unzipFilter }, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
}

/**
 * Collect the DM/friends JSON files from an already-unzipped archive folder. Walks the tree and
 * keeps only paths matching {@link DM_RE} / {@link FRIENDS_RE} (relative, forward-slashed), so a
 * huge media library on disk is never read into memory.
 */
function readArchiveDir(root) {
  const out = {};
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, relPath);
      } else if (
        DM_RE.test(relPath) ||
        FRIENDS_RE.test(relPath) ||
        DM_HTML_RE.test(relPath) ||
        FRIENDS_HTML_RE.test(relPath)
      ) {
        try {
          out[relPath] = fs.readFileSync(abs);
        } catch {
          // Skip an unreadable file rather than aborting the whole parse.
        }
      }
    }
  };
  walk(root, '');
  return out;
}

/**
 * Turn the raw `{ path: bytes }` map into deduped MetaPerson rows for `platform`, plus the detected
 * `format`. JSON is parsed when present (preferred); otherwise the HTML files are parsed best-effort.
 * @returns {{ people: object[], format: 'json' | 'html' }}
 */
function peopleFromFileMap(files, platform) {
  const inboxSource = platform === 'instagram' ? 'instagram' : 'messenger';
  const format = detectArchiveFormat(Object.keys(files));
  const threadFiles = [];
  const friendGroups = [];

  if (format === 'json') {
    for (const [p, data] of Object.entries(files)) {
      if (!DM_RE.test(p) && !FRIENDS_RE.test(p)) continue; // ignore HTML twins if both exist
      try {
        const json = JSON.parse(strFromU8(data));
        if (FRIENDS_RE.test(p)) friendGroups.push(parseFacebookFriends(json));
        else threadFiles.push({ path: p, thread: json });
      } catch {
        // Skip a malformed entry rather than failing the whole import.
      }
    }
  } else {
    for (const [p, data] of Object.entries(files)) {
      try {
        const html = strFromU8(data);
        if (FRIENDS_HTML_RE.test(p)) {
          friendGroups.push(parseFacebookFriendsHtml(html));
        } else if (DM_HTML_RE.test(p)) {
          threadFiles.push(htmlThreadToFile(p, parseHtmlThread(html)));
        }
      } catch {
        // Skip an unreadable/oddly-shaped HTML entry rather than failing the whole import.
      }
    }
  }

  const inbox = parseInbox(threadFiles, inboxSource);
  return { people: combineAndDedupe([inbox, ...friendGroups]), format };
}

/** Map deduped MetaPerson rows to SourceContacts tagged with the picked platform. */
function toSourceContacts(people, platform) {
  return people.map((p) => ({
    handle: p.name,
    handleType: HANDLE_NAME,
    messageCount: typeof p.messageCount === 'number' ? p.messageCount : 0,
    // Friends carry no timestamp → epoch 0 (a real Date is required downstream). When a friend also
    // has a DM (or merges with a phone/email person), that newer date wins in mergeContacts.
    lastContacted: new Date(p.lastContactAt ?? 0),
    source: platform,
  }));
}

/**
 * Parse a Meta DYI archive into SourceContacts + the detected format. `inputPath` may be a `.zip`
 * file OR an already-unzipped folder. `platform` is 'instagram' or 'facebook'. Async so a large
 * zip's decompression doesn't block the caller's event loop.
 *
 * @returns {Promise<{ contacts: object[], format: 'json' | 'html' }>} — `format` lets the caller
 *   warn when an HTML (default) export was used, since HTML parsing is best-effort.
 */
async function parseMetaArchive(inputPath, platform) {
  const stat = fs.statSync(inputPath);
  const files = stat.isDirectory()
    ? readArchiveDir(inputPath)
    : await unzipFiltered(fs.readFileSync(inputPath));
  const { people, format } = peopleFromFileMap(files, platform);
  return { contacts: toSourceContacts(people, platform), format };
}

module.exports = {
  DM_RE,
  FRIENDS_RE,
  DM_HTML_RE,
  FRIENDS_HTML_RE,
  unzipFilter,
  detectArchiveFormat,
  fixMojibake,
  threadFolder,
  mergeThreads,
  detectSelf,
  parseInbox,
  parseFacebookFriends,
  decodeEntities,
  isDateLike,
  parseMetaHtmlDate,
  htmlLeafElements,
  parseHtmlThread,
  parseFacebookFriendsHtml,
  combineAndDedupe,
  readArchiveDir,
  peopleFromFileMap,
  toSourceContacts,
  parseMetaArchive,
};
