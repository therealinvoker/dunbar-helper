'use strict';

// Tests for the read-only SQLite chokepoint (node:test, no third-party deps).
//
// Focus: canonicalPath() — the symlink-resolving guard that makes every source read open the
// CANONICAL, Full-Disk-Access-covered path. macOS TCC is enforced against the resolved on-disk
// path, so opening the realpath keeps us on the FDA-covered file rather than a symlink that could
// resolve into a differently-gated location (and be re-evaluated by the Sequoia "App Data" gate).
//
// Run:  node --test test/

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { canonicalPath, queryDb } = require('../src/sqlite');
const makeFixture = require('./makeFixture');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_sqlite_test_'));

test('canonicalPath resolves a symlink to the real underlying file', () => {
  const real = path.join(tmp, 'real.sqlite');
  makeFixture.buildWhatsAppDb(real);
  const link = path.join(tmp, 'link.sqlite');
  fs.symlinkSync(real, link);

  const resolved = canonicalPath(link);

  // The symlink resolves to the real file (both realpath'd so /var → /private/var etc. matches).
  assert.equal(resolved, fs.realpathSync(real));
});

test('canonicalPath returns the input unchanged for a plain (non-symlink) existing file', () => {
  const real = path.join(tmp, 'plain.sqlite');
  makeFixture.buildWhatsAppDb(real);

  const resolved = canonicalPath(real);

  assert.equal(resolved, fs.realpathSync(real));
});

test('canonicalPath never throws for a missing path — it falls back to the original', () => {
  const missing = path.join(tmp, 'does-not-exist.sqlite');

  const resolved = canonicalPath(missing);

  assert.equal(resolved, missing);
});

test('queryDb reads through a symlinked DB path via the canonical resolution', () => {
  const real = path.join(tmp, 'wa.sqlite');
  makeFixture.buildWhatsAppDb(real);
  const link = path.join(tmp, 'wa-link.sqlite');
  fs.symlinkSync(real, link);

  // Opening the symlink must succeed (canonicalPath resolves it to the real file first).
  const rows = queryDb(link, 'SELECT 1 AS ok');

  assert.equal(rows[0].ok, 1);
});
