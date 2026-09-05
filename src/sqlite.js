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

const fs = require('node:fs');

// A short busy timeout so a transient lock from the live Messages app doesn't fail the read.
const BUSY_TIMEOUT_MS = 2000;

// ── The SQLite driver, resolved LAZILY and overridable by the host ──
//
// This package is consumed two ways, and they must not load two different builds of the same native
// addon into one process:
//   * CLI (`dunbar-helper`, system Node) — nothing injects, so we fall back to this package's own
//     `better-sqlite3` dependency, exactly as before.
//   * Electron desktop — the shell is symlinked to this package, so a bare `require('better-sqlite3')`
//     here resolves to `dunbar-helper/node_modules/better-sqlite3`: a SECOND copy alongside the one the
//     shell already loaded for the app database. Two builds of the same addon share a module registry
//     but not an Environment, and a `Statement` finalized after the wrong Environment is torn down
//     aborts the whole process (`Assertion failed: (env) != nullptr` in `~Statement`). The shell
//     therefore hands us its single instance via `setSqliteDriver` at startup.
//
// The require is deferred so an injected driver means this package's copy is never loaded at all.
let driverOverride = null;
let cachedDriver = null;

/**
 * Point every read in this package at the host's already-loaded `better-sqlite3` instead of our own
 * copy. Call once, before the first database open. Passing null/undefined restores the default.
 */
function setSqliteDriver(driver) {
  driverOverride = driver || null;
  cachedDriver = null;
}

/** The active driver: the host's injected instance, else this package's own dependency. */
function sqliteDriver() {
  if (driverOverride) return driverOverride;
  if (!cachedDriver) cachedDriver = require('better-sqlite3');
  return cachedDriver;
}

/**
 * Resolve a source DB path to its CANONICAL absolute path, following any symlinks (realpath). macOS
 * TCC / Full Disk Access is enforced against the resolved on-disk path, so opening the canonical
 * path guarantees we read the exact FDA-covered file rather than a symlink that could resolve into
 * a differently-gated location (and could otherwise be evaluated by the Sequoia "App Data" TCC
 * service). If the file is missing (realpath throws ENOENT), fall back to the original path so the
 * caller's `fileMustExist` still surfaces a normal "not found" error. Never throws.
 */
function canonicalPath(dbPath) {
  try {
    return fs.realpathSync(dbPath);
  } catch {
    return dbPath;
  }
}

/** Open a database read-only. Caller is responsible for calling .close(). */
function openReadonly(dbPath) {
  const Database = sqliteDriver();
  const db = new Database(canonicalPath(dbPath), { readonly: true, fileMustExist: true });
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

module.exports = { openReadonly, queryDb, canRead, canonicalPath, setSqliteDriver };
