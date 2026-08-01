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
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { HANDLE_EMAIL, HANDLE_NAME } = require('./models');
const { queryDb } = require('./sqlite');
const { nameMatchKey, normalizeEmail, normalizePhone, phoneMatchKey } = require('./utils');

const ADDRESSBOOK_DIR = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'AddressBook',
);

// Longest edge (px) of the thumbnail we embed in the CSV, and the JPEG quality passed to macOS
// `sips`. A saved AddressBook likeness can be 100 KB+; downscaling to a small square JPEG keeps the
// per-row data URI in the single-digit-KB range so a CSV with hundreds of photos stays LAN-friendly.
const PHOTO_MAX_EDGE_PX = 96;
const PHOTO_JPEG_QUALITY = 'low';

// Where AddressBook keeps externally-referenced likenesses: a file per contact under each Source's
// `.AddressBook-v22_SUPPORT/_EXTERNAL_DATA/<uuid>` (sibling of that Source's AddressBook-v22.abcddb).
const EXTERNAL_DATA_DIR = path.join('.AddressBook-v22_SUPPORT', '_EXTERNAL_DATA');

/**
 * AddressBook stores a contact's likeness in ZABCDRECORD.ZTHUMBNAILIMAGEDATA / .ZIMAGEDATA as a
 * BLOB whose FIRST byte is a type tag: 0x01 = the embedded image bytes follow inline; 0x02 = an
 * external UUID reference (the pixels live in a separate file — see {@link externalImagePath}).
 * Return the inline image bytes (tag stripped) for an embedded (0x01) blob, else null.
 */
function embeddedImageBytes(blob) {
  if (!blob || blob.length < 4 || blob[0] !== 0x01) return null;
  return blob.subarray(1);
}

/**
 * Parse the external-reference UUID from a 0x02-tagged likeness blob, else null.
 *
 * A 0x02 blob is `0x02` followed by the ASCII UUID that names the image file (commonly NUL-
 * terminated), e.g. `02 "B1636650-CB59-4E19-B04F-AF279CA8AEF6" 00`. Pure (no I/O) so it's trivially
 * unit-testable. The strict UUID shape both validates the reference AND is the security guard: only
 * hex + dashes can ever reach a filesystem path, so a malformed blob can't inject `../` traversal.
 */
function externalImageUuid(blob) {
  if (!blob || blob.length < 2 || blob[0] !== 0x02) return null;
  let end = blob.length;
  while (end > 1 && blob[end - 1] === 0x00) end -= 1; // strip trailing NUL terminator(s)
  const uuid = blob.toString('ascii', 1, end).trim();
  if (!/^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(uuid)) {
    return null;
  }
  return uuid;
}

/**
 * Resolve a 0x02 external-reference likeness blob to the absolute path of its image file, or null
 * when the blob isn't an external ref or the referenced file is absent. The file lives beside the
 * owning DB, under `<dir(dbPath)>/.AddressBook-v22_SUPPORT/_EXTERNAL_DATA/<uuid>`. Existence is
 * checked here so the loader's fallback chain (inline → external) only keeps a path that can
 * actually be read; the (heavier) read + sips downscale still defers to {@link contactPhotoDataUri}.
 */
function externalImagePath(blob, dbPath) {
  const uuid = externalImageUuid(blob);
  if (!uuid) return null;
  const full = path.join(path.dirname(dbPath), EXTERNAL_DATA_DIR, uuid);
  return fs.existsSync(full) ? full : null;
}

/**
 * A contact's `photoBlob` is either inline JPEG bytes (Buffer, from a 0x01 card) or an absolute path
 * to an external image file (string, from a 0x02 card). Return the raw image bytes for sips to
 * downscale, or null. Reading a large external file (a full-res likeness can be ~1 MB) is deferred to
 * export time (via contactPhotoDataUri) and never throws — an unreadable file yields initials.
 */
function readPhotoBytes(source) {
  if (!source) return null;
  if (Buffer.isBuffer(source)) return source;
  try {
    return fs.readFileSync(source);
  } catch {
    return null; // missing/locked/permission-denied external file → no photo
  }
}

/**
 * Downscale/re-encode raw image bytes to a small JPEG `data:` URI using macOS `sips` (always present
 * on darwin — the only platform this tool runs on — so no third-party image dependency). Writes to a
 * temp file, resizes with `sips -Z`, reads the result back as base64. Returns null on any failure so
 * a single unreadable photo never aborts the export; the person just falls back to initials.
 */
function thumbnailDataUri(imageBytes) {
  if (!imageBytes || imageBytes.length === 0) return null;
  const id = crypto.randomBytes(8).toString('hex');
  const inPath = path.join(os.tmpdir(), `dunbar-ab-${id}.img`);
  const outPath = path.join(os.tmpdir(), `dunbar-ab-${id}.jpg`);
  try {
    fs.writeFileSync(inPath, imageBytes);
    execFileSync(
      'sips',
      [
        '-Z',
        String(PHOTO_MAX_EDGE_PX),
        '-s',
        'format',
        'jpeg',
        '-s',
        'formatOptions',
        PHOTO_JPEG_QUALITY,
        inPath,
        '--out',
        outPath,
      ],
      { stdio: 'ignore' },
    );
    const jpeg = fs.readFileSync(outPath);
    if (!jpeg.length) return null;
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(inPath, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    try {
      fs.rmSync(outPath, { force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}

/**
 * Lazily produce a contact's thumbnail `data:` URI (or '' when it has no usable embedded photo),
 * memoizing the result on the contact object. Deferred so `sips` runs ONLY for the contacts that
 * actually make it into the exported CSV — not for every record loaded into the lookup maps — and
 * the raw blob is released after the first conversion.
 */
function contactPhotoDataUri(contact) {
  if (!contact) return '';
  if (contact._photo !== undefined) return contact._photo;
  // `photoBlob` is inline bytes (0x01) or an external file path (0x02); readPhotoBytes normalizes
  // both to raw bytes for the sips downscale, reading the external file lazily only now.
  contact._photo = thumbnailDataUri(readPhotoBytes(contact.photoBlob)) || '';
  contact.photoBlob = null;
  return contact._photo;
}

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

/**
 * Index `contact` under `key` in `map`, preferring a card that carries an embedded likeness.
 *
 * First-writer-wins keeps the winning card's IDENTITY stable (its displayName / contactKey), so
 * merge grouping and displayed names are unchanged. BUT when the already-indexed card has no
 * embedded photo and this duplicate does, we adopt the duplicate's `photoBlob` onto the stored
 * contact. Without this, a photoless duplicate Contacts card (extremely common — e.g. a local
 * card plus a Google/iCloud card sharing one phone number) that happened to load first would
 * SHADOW a real face: the resolver returned the photoless card and the person fell back to
 * initials even though another card for the same number/email/name has a picture.
 *
 * Returns the (possibly photo-upgraded) contact now stored under `key`, or null for an empty key.
 */
function indexContactByKey(map, key, contact) {
  if (!key) return null;
  const existing = map.get(key);
  if (!existing) {
    map.set(key, contact);
    return contact;
  }
  // Same match key => same person/number across duplicate cards. Fill a missing likeness only;
  // never downgrade a photo the first card already had.
  if (!existing.photoBlob && contact.photoBlob) {
    existing.photoBlob = contact.photoBlob;
  }
  return existing;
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
    const records = new Map(); // Z_PK -> { contactKey, displayName, photoBlob }
    const recordRows = queryDb(
      dbPath,
      'SELECT Z_PK, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZNICKNAME, ' +
        'ZTHUMBNAILIMAGEDATA, ZIMAGEDATA FROM ZABCDRECORD',
    );
    for (const r of recordRows) {
      const name = displayName(r.ZFIRSTNAME, r.ZLASTNAME, r.ZORGANIZATION, r.ZNICKNAME);
      if (!name) continue;
      // Prefer inline embedded bytes (0x01), thumbnail then full image. When BOTH are external
      // references (0x02) — common for iCloud/CardDAV cards whose full-res likeness lives in a file
      // (e.g. Daniel Silverstein) — fall back to the referenced file path so those photos import too
      // (macOS Messages renders them from the same file). The heavy read + sips downscale defers to
      // contactPhotoDataUri() so it runs only for exported people.
      const photoBlob =
        embeddedImageBytes(r.ZTHUMBNAILIMAGEDATA) ||
        embeddedImageBytes(r.ZIMAGEDATA) ||
        externalImagePath(r.ZTHUMBNAILIMAGEDATA, dbPath) ||
        externalImagePath(r.ZIMAGEDATA, dbPath) ||
        null;
      // contactKey is namespaced by db path so PKs from different DBs never collide.
      const contact = { contactKey: `${dbPath}#${r.Z_PK}`, displayName: name, photoBlob };
      records.set(r.Z_PK, contact);
      // Index by normalized name so a name-only Meta handle can resolve to this same record.
      // First writer wins for identity (stable), but a photoless first card never shadows a
      // later same-name card's likeness (see indexContactByKey).
      indexContactByKey(this._names, nameMatchKey(name), contact);
    }

    const phoneRows = queryDb(
      dbPath,
      'SELECT ZOWNER, ZFULLNUMBER FROM ZABCDPHONENUMBER WHERE ZFULLNUMBER IS NOT NULL',
    );
    for (const r of phoneRows) {
      const contact = records.get(r.ZOWNER);
      if (contact && r.ZFULLNUMBER) {
        // First writer wins for identity, but a photoless duplicate can't shadow a real face.
        indexContactByKey(this._phones, phoneMatchKey(String(r.ZFULLNUMBER)), contact);
      }
    }

    const emailRows = queryDb(
      dbPath,
      'SELECT ZOWNER, ZADDRESS FROM ZABCDEMAILADDRESS WHERE ZADDRESS IS NOT NULL',
    );
    for (const r of emailRows) {
      const contact = records.get(r.ZOWNER);
      if (contact && r.ZADDRESS) {
        // First writer wins for identity, but a photoless duplicate can't shadow a real face.
        indexContactByKey(this._emails, normalizeEmail(String(r.ZADDRESS)), contact);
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

/**
 * Read every ZABCDRECORD in one AddressBook DB into the shared `byKey` map (contactKey -> record),
 * collecting each contact's name, ALL phones/emails, and its embedded photo blob. Mirrors
 * `ContactResolver._loadDb`'s reads but keeps a per-record shape suitable for EMITTING people
 * (rather than the handle->contact lookup maps resolution needs). First writer wins per contactKey
 * so a record already loaded from another DB isn't duplicated. Never throws for a missing row; the
 * caller wraps the whole DB in try/catch so a locked/odd-schema DB is skipped.
 */
/**
 * The ZABCDRECORD columns the person-emitting path reads, INCLUDING the stable
 * Contacts identifier `ZUNIQUEID`. Real macOS AddressBook v22 DBs always carry
 * `ZUNIQUEID`, but a fixture or an unexpected schema variant may not — so this
 * tries the id-bearing SELECT first and, ONLY if the column is missing, falls
 * back to the original id-less SELECT (mapping `ZUNIQUEID` to null). Without the
 * fallback a missing column would throw and the caller's per-DB try/catch would
 * skip the ENTIRE address book, which would be a far worse regression than
 * simply degrading to no stable id.
 */
function queryRecordRowsWithSourceId(dbPath) {
  const withId =
    'SELECT Z_PK, ZUNIQUEID, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZNICKNAME, ' +
    'ZTHUMBNAILIMAGEDATA, ZIMAGEDATA FROM ZABCDRECORD';
  try {
    return queryDb(dbPath, withId);
  } catch {
    const withoutId =
      'SELECT Z_PK, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZNICKNAME, ' +
      'ZTHUMBNAILIMAGEDATA, ZIMAGEDATA FROM ZABCDRECORD';
    return queryDb(dbPath, withoutId).map((r) => ({ ...r, ZUNIQUEID: null }));
  }
}

/** Trimmed non-empty stable identifier, or null. Keeps empty/absent ids from becoming a match key. */
function normalizeSourceId(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  return s ? s : null;
}

function collectAddressBookRecords(dbPath, byKey) {
  const local = new Map(); // Z_PK -> record (this DB only)
  const recordRows = queryRecordRowsWithSourceId(dbPath);
  for (const r of recordRows) {
    const name = displayName(r.ZFIRSTNAME, r.ZLASTNAME, r.ZORGANIZATION, r.ZNICKNAME);
    if (!name) continue; // a nameless card can't become a person
    const contactKey = `${dbPath}#${r.Z_PK}`;
    if (byKey.has(contactKey)) {
      local.set(r.Z_PK, byKey.get(contactKey));
      continue;
    }
    const photoBlob =
      embeddedImageBytes(r.ZTHUMBNAILIMAGEDATA) ||
      embeddedImageBytes(r.ZIMAGEDATA) ||
      externalImagePath(r.ZTHUMBNAILIMAGEDATA, dbPath) ||
      externalImagePath(r.ZIMAGEDATA, dbPath) ||
      null;
    // `sourceId` is the Contacts-framework STABLE record identifier (ZABCDRECORD.ZUNIQUEID, e.g.
    // `41B4…-…:ABPerson`). Unlike `contactKey` (which embeds this machine's db path + a per-DB
    // rowid, and shifts if AddressBook is rebuilt or read from a different Source), ZUNIQUEID stays
    // the SAME across edits to the card's phone/email/name — so a re-import can recognise an
    // already-imported person by identity even after the user corrected a phone number inside Dunbar
    // (the duplicate-on-edit bug). Null when the schema variant doesn't expose the column.
    const sourceId = normalizeSourceId(r.ZUNIQUEID);
    const record = { contactKey, sourceId, name, phones: new Set(), emails: new Set(), photoBlob };
    byKey.set(contactKey, record);
    local.set(r.Z_PK, record);
  }

  const phoneRows = queryDb(
    dbPath,
    'SELECT ZOWNER, ZFULLNUMBER FROM ZABCDPHONENUMBER WHERE ZFULLNUMBER IS NOT NULL',
  );
  for (const r of phoneRows) {
    const record = local.get(r.ZOWNER);
    if (record && r.ZFULLNUMBER) record.phones.add(normalizePhone(String(r.ZFULLNUMBER)));
  }

  const emailRows = queryDb(
    dbPath,
    'SELECT ZOWNER, ZADDRESS FROM ZABCDEMAILADDRESS WHERE ZADDRESS IS NOT NULL',
  );
  for (const r of emailRows) {
    const record = local.get(r.ZOWNER);
    if (record && r.ZADDRESS) record.emails.add(normalizeEmail(String(r.ZADDRESS)));
  }
}

/**
 * Enumerate the local macOS Contacts (AddressBook) as importable people — the desktop equivalent of
 * the phone's "Contacts" connector. Reuses the SAME AddressBook discovery + read + photo-thumbnail
 * pipeline as the merge-time {@link ContactResolver}, but emits one `{ name, phone, email, photo }`
 * per contact card instead of building handle lookup maps. A contact with several phones/emails
 * contributes the first (sorted) of each, matching `mergeContacts`. Photos are the same small JPEG
 * `data:` URIs the CSV already carries.
 *
 * Reading AddressBook is Full-Disk-Access-gated (like Messages); with no access it degrades to an
 * empty list rather than throwing, so the caller can surface a "grant Full Disk Access" hint.
 *
 * @param {string[]|null} dbPaths Explicit DB paths (tests pass a fixture). `null` (default)
 *   auto-discovers via addressbookDbPaths().
 * @returns {Array<{ name: string, phone: string, email: string, photo: string }>}
 */
function listAddressBookPeople(dbPaths = null) {
  const paths = dbPaths !== null ? dbPaths : addressbookDbPaths();
  const byKey = new Map(); // contactKey -> record
  for (const dbPath of paths) {
    try {
      collectAddressBookRecords(dbPath, byKey);
    } catch {
      // Unreadable/locked/unexpected schema: skip this DB, keep going (mirrors ContactResolver).
    }
  }
  const people = [];
  for (const record of byKey.values()) {
    const phones = [...record.phones].sort();
    const emails = [...record.emails].sort();
    people.push({
      name: record.name,
      phone: phones.length ? phones[0] : '',
      email: emails.length ? emails[0] : '',
      // Stable Contacts identifier (ZUNIQUEID) so a re-import matches the SAME person even after the
      // user edited a phone/email inside Dunbar. '' when the card had no stable id (older schema).
      contactId: record.sourceId || '',
      // '' when the card has no embedded likeness; sips downscale runs lazily, once per exported card.
      photo: contactPhotoDataUri(record) || '',
    });
  }
  return people;
}

module.exports = {
  ContactResolver,
  addressbookDbPaths,
  collectAddressBookRecords,
  ADDRESSBOOK_DIR,
  contactPhotoDataUri,
  embeddedImageBytes,
  externalImageUuid,
  externalImagePath,
  readPhotoBytes,
  indexContactByKey,
  thumbnailDataUri,
  listAddressBookPeople,
  normalizeSourceId,
};
