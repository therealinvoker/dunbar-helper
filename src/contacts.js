'use strict';

// Best-effort handle -> display name resolution using the local macOS Contacts store.
// Ported from dunbar_helper/contacts.py.
//
// Strategy (no third-party deps):
//   * Read the AddressBook SQLite databases under
//     ~/Library/Application Support/AddressBook/Sources/<UUID>/AddressBook-v22.abcddb
//     (and the legacy top-level AddressBook-v22.abcddb), READ-ONLY/immutable.
//   * Build lookup tables from normalized phone / email -> { contactKey, displayName }.
//
// If Contacts can't be read (no Full Disk Access, no data, unexpected schema), resolution
// degrades gracefully: every handle falls back to itself and no cross-handle merging happens.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { HANDLE_EMAIL, HANDLE_NAME } = require('./models');
const { queryDb } = require('./sqlite');
const { nameMatchKey, normalizeEmail, normalizePhone, phoneMatchKey } = require('./utils');

const ADDRESSBOOK_DIR = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'AddressBook',
);

/** Minimal glob matcher supporting a single `*` segment, mirroring the Python glob patterns. */
function globPaths(pattern) {
  // Split into fixed prefix dir + the segment containing `*` + fixed suffix segments.
  const star = pattern.indexOf('*');
  if (star === -1) {
    return fs.existsSync(pattern) ? [pattern] : [];
  }
  const sep = pattern.lastIndexOf(path.sep, star);
  const baseDir = pattern.slice(0, sep);
  const rest = pattern.slice(sep + 1); // e.g. "*/AddressBook-v22.abcddb"
  const slash = rest.indexOf(path.sep);
  const segPattern = slash === -1 ? rest : rest.slice(0, slash);
  const tail = slash === -1 ? '' : rest.slice(slash + 1);

  let entries;
  try {
    entries = fs.readdirSync(baseDir);
  } catch {
    return [];
  }
  const regex = new RegExp(
    '^' + segPattern.split('*').map(escapeRegex).join('.*') + '$',
  );
  const matches = [];
  for (const entry of entries.sort()) {
    if (!regex.test(entry)) continue;
    const candidate = tail ? path.join(baseDir, entry, tail) : path.join(baseDir, entry);
    if (fs.existsSync(candidate)) matches.push(candidate);
  }
  return matches;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * All candidate AddressBook SQLite files on this machine.
 * DUNBAR_ADDRESSBOOK_GLOB can override discovery (used by tests to point at a fixture); it accepts
 * one or more `path.delimiter`-separated glob patterns.
 */
function addressbookDbPaths() {
  const override = process.env.DUNBAR_ADDRESSBOOK_GLOB;
  let patterns;
  if (override) {
    patterns = override.split(path.delimiter);
  } else {
    patterns = [
      path.join(ADDRESSBOOK_DIR, 'Sources', '*', 'AddressBook-v22.abcddb'),
      path.join(ADDRESSBOOK_DIR, 'AddressBook-v22.abcddb'),
    ];
  }
  const paths = [];
  for (const pattern of patterns) {
    paths.push(...globPaths(pattern));
  }
  return paths;
}

function displayName(first, last, org, nick) {
  const parts = [first, last].filter(Boolean);
  if (parts.length) {
    return parts.join(' ');
  }
  return (nick || org || '').trim();
}

class ContactResolver {
  /**
   * @param {string[]|null} dbPaths Explicit DB paths. `[]` disables resolution; `null` (default)
   *   auto-discovers via addressbookDbPaths().
   */
  constructor(dbPaths = null) {
    // normalized phone match key -> { contactKey, displayName }
    this._phones = new Map();
    // normalized email -> { contactKey, displayName }
    this._emails = new Map();
    // normalized display name -> { contactKey, displayName }. Lets a name-only Meta handle merge
    // with a phone/email person that resolves to the SAME record (shared contactKey).
    this._names = new Map();
    this.loadedDbCount = 0;

    const paths = dbPaths !== null ? dbPaths : addressbookDbPaths();
    for (const p of paths) {
      try {
        this._loadDb(p);
        this.loadedDbCount += 1;
      } catch {
        // Unreadable/locked/unexpected schema: skip this DB, keep going.
      }
    }
  }

  get available() {
    return this._phones.size > 0 || this._emails.size > 0 || this._names.size > 0;
  }

  _loadDb(dbPath) {
    const records = new Map(); // Z_PK -> { contactKey, displayName }
    const recordRows = queryDb(
      dbPath,
      'SELECT Z_PK, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZNICKNAME FROM ZABCDRECORD',
    );
    for (const r of recordRows) {
      const name = displayName(r.ZFIRSTNAME, r.ZLASTNAME, r.ZORGANIZATION, r.ZNICKNAME);
      if (!name) continue;
      // contactKey is namespaced by db path so PKs from different DBs never collide.
      const contact = { contactKey: `${dbPath}#${r.Z_PK}`, displayName: name };
      records.set(r.Z_PK, contact);
      // Index by normalized name so a name-only Meta handle can resolve to this same record.
      // First writer wins (stable), matching the phone/email maps.
      const nameKey = nameMatchKey(name);
      if (nameKey && !this._names.has(nameKey)) this._names.set(nameKey, contact);
    }

    const phoneRows = queryDb(
      dbPath,
      'SELECT ZOWNER, ZFULLNUMBER FROM ZABCDPHONENUMBER WHERE ZFULLNUMBER IS NOT NULL',
    );
    for (const r of phoneRows) {
      const contact = records.get(r.ZOWNER);
      if (contact && r.ZFULLNUMBER) {
        const key = phoneMatchKey(String(r.ZFULLNUMBER));
        if (!this._phones.has(key)) this._phones.set(key, contact);
      }
    }

    const emailRows = queryDb(
      dbPath,
      'SELECT ZOWNER, ZADDRESS FROM ZABCDEMAILADDRESS WHERE ZADDRESS IS NOT NULL',
    );
    for (const r of emailRows) {
      const contact = records.get(r.ZOWNER);
      if (contact && r.ZADDRESS) {
        const key = normalizeEmail(String(r.ZADDRESS));
        if (!this._emails.has(key)) this._emails.set(key, contact);
      }
    }
  }

  /** Return the contact for a handle, or null if it can't be matched. */
  resolve(handle, handleType) {
    if (handleType === HANDLE_EMAIL) {
      return this._emails.get(normalizeEmail(handle)) || null;
    }
    if (handleType === HANDLE_NAME) {
      return this._names.get(nameMatchKey(handle)) || null;
    }
    return this._phones.get(phoneMatchKey(handle)) || null;
  }

  /** Resolved name if known, else a normalized version of the raw handle. */
  displayFor(handle, handleType) {
    const resolved = this.resolve(handle, handleType);
    if (resolved) return resolved.displayName;
    if (handleType === HANDLE_EMAIL) return handle;
    if (handleType === HANDLE_NAME) return handle;
    return normalizePhone(handle);
  }
}

module.exports = { ContactResolver, addressbookDbPaths, ADDRESSBOOK_DIR };
