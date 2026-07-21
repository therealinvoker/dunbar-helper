'use strict';

// Read-only SQLite access via better-sqlite3.
//
// Why better-sqlite3 (not a native build-from-source dep, not the system sqlite3 CLI):
//   * It ships prebuilt binaries for common Node/OS/arch combos, so `npx dunbar-app` installs
//     and runs without a C/C++ toolchain on the user's machine.
//   * Synchronous API maps cleanly onto this batch tool (open, run a couple of SELECTs, close).
//
// Safety: every database is opened READ-ONLY (`readonly: true`), so SQLite will never modify the
// database file. We additionally set `query_only = ON` as a belt-and-suspenders guard. This is the
// macOS Messages live database and the Contacts AddressBook, which we must never lock or mutate.
//
// Note on the Python original: it opened with the URI `file:<path>?mode=ro&immutable=1`.
// better-sqlite3 does not expose SQLite's URI/immutable flag, but `readonly: true` is sufficient
// here because the user owns these files (so reading a WAL database succeeds) and read-only mode
// guarantees the file is never written.

const Database = require('better-sqlite3');

// A short busy timeout so a transient lock from the live Messages app doesn't fail the read.
const BUSY_TIMEOUT_MS = 2000;

/** Open a database read-only. Caller is responsible for calling .close(). */
function openReadonly(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.pragma('query_only = ON');
  return db;
}

/**
 * Run a SELECT against `dbPath` read-only and return parsed rows.
 *
 * Each row is a plain object keyed by column/alias name. Returns an empty array for an empty
 * result set. Throws if the database cannot be opened (missing file, no Full Disk Access, locked,
 * unexpected schema, etc.) -- callers decide how to surface that.
 */
function queryDb(dbPath, sql) {
  // The SQL is built from constant strings plus numeric cutoffs we compute, never from untrusted
  // input, so string interpolation in callers carries no injection surface.
  const db = openReadonly(dbPath);
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

/** True if the database can be opened read-only and a trivial query succeeds. Never throws. */
function canRead(dbPath, probeSql) {
  try {
    queryDb(dbPath, probeSql);
    return true;
  } catch {
    return false;
  }
}

module.exports = { openReadonly, queryDb, canRead };
