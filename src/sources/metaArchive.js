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

/** Only extract DM thread JSON + friends.json; skip everything else (media, etc.). */
function unzipFilter(file) {
  return DM_RE.test(file.name) || FRIENDS_RE.test(file.name);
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

/** Strip a `message_N.json` filename to get the thread folder key. */
function threadFolder(p) {
  return p.replace(/\/message_\d+\.json$/, '');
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
      } else if (DM_RE.test(relPath) || FRIENDS_RE.test(relPath)) {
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

/** Turn the raw `{ path: bytes }` map into deduped MetaPerson rows for `platform`. */
function peopleFromFileMap(files, platform) {
  const inboxSource = platform === 'instagram' ? 'instagram' : 'messenger';
  const threadFiles = [];
  const friendGroups = [];
  for (const [p, data] of Object.entries(files)) {
    try {
      const json = JSON.parse(strFromU8(data));
      if (FRIENDS_RE.test(p)) {
        friendGroups.push(parseFacebookFriends(json));
      } else {
        threadFiles.push({ path: p, thread: json });
      }
    } catch {
      // Skip a malformed entry rather than failing the whole import.
    }
  }
  const inbox = parseInbox(threadFiles, inboxSource);
  return combineAndDedupe([inbox, ...friendGroups]);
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
 * Parse a Meta DYI archive into SourceContacts. `inputPath` may be a `.zip` file OR an
 * already-unzipped folder. `platform` is 'instagram' or 'facebook' (drives the source label +
 * whether messenger vs friends outranking applies). Async so a large zip's decompression doesn't
 * block the caller's event loop. Returns [] for an empty/irrelevant archive.
 */
async function parseMetaArchive(inputPath, platform) {
  const stat = fs.statSync(inputPath);
  const files = stat.isDirectory()
    ? readArchiveDir(inputPath)
    : await unzipFiltered(fs.readFileSync(inputPath));
  return toSourceContacts(peopleFromFileMap(files, platform), platform);
}

module.exports = {
  DM_RE,
  FRIENDS_RE,
  unzipFilter,
  fixMojibake,
  threadFolder,
  mergeThreads,
  detectSelf,
  parseInbox,
  parseFacebookFriends,
  combineAndDedupe,
  readArchiveDir,
  peopleFromFileMap,
  toSourceContacts,
  parseMetaArchive,
};
