'use strict';

// Focused tests for the LAN QR-handoff server (node:test, no third-party deps).
// Verifies the SHARED CONTRACT with the Dunbar iPhone app:
//   * path /messages.csv only (any other path -> 404)
//   * token via X-Dunbar-Token header OR ?token= query (mismatch/missing -> 403)
//   * 200 + exact CSV body + text/csv content-type on success
//   * single-use: server shuts down after the first authorized GET
//   * deep-link format

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const {
  SERVE_PATH,
  buildDeepLink,
  createHandoffServer,
  generateToken,
} = require('../src/serve');

function request(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method: 'GET', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            contentType: res.headers['content-type'],
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('serves /messages.csv with X-Dunbar-Token header, then shuts down (single-use)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_serve_'));
  const csvPath = path.join(tmp, 'dunbar-messages.csv');
  const csvBody =
    'name,phone,email,source,message_count,last_contacted_at\r\nA,,,imessage,1,2025-01-01T00:00:00Z\r\n';
  fs.writeFileSync(csvPath, csvBody, 'utf8');

  const token = 'deadbeefdeadbeefdeadbeefdeadbeef';
  const { done, start } = createHandoffServer({ csvPath, token, timeoutMs: 30_000 });
  const port = await start('127.0.0.1', 0);

  // Wrong path -> 404 (even with a valid token).
  const notFound = await request(port, '/nope', { 'X-Dunbar-Token': token });
  assert.equal(notFound.status, 404);

  // Bad token -> 403, server stays up (no successful fetch yet).
  const forbidden = await request(port, SERVE_PATH, { 'X-Dunbar-Token': 'wrong-token' });
  assert.equal(forbidden.status, 403);

  // Missing token -> 403.
  const missing = await request(port, SERVE_PATH);
  assert.equal(missing.status, 403);

  // Good token via header -> 200, text/csv, exact body.
  const ok = await request(port, SERVE_PATH, { 'X-Dunbar-Token': token });
  assert.equal(ok.status, 200);
  assert.match(ok.contentType, /^text\/csv; charset=utf-8$/);
  assert.equal(ok.body, csvBody);

  // Single-use: the server shuts down after the first authorized GET.
  const reason = await done;
  assert.equal(reason, 'fetched');

  // A follow-up request must fail because the server is closed.
  await assert.rejects(() => request(port, SERVE_PATH, { 'X-Dunbar-Token': token }));
});

test('accepts the token via ?token= query param (single-use)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_serve_'));
  const csvPath = path.join(tmp, 'dunbar-messages.csv');
  fs.writeFileSync(csvPath, 'hello,world\r\n', 'utf8');

  const token = generateToken();
  const { done, start } = createHandoffServer({ csvPath, token, timeoutMs: 30_000 });
  const port = await start('127.0.0.1', 0);

  // Wrong query token -> 403.
  const bad = await request(port, `${SERVE_PATH}?token=nope`);
  assert.equal(bad.status, 403);

  const ok = await request(port, `${SERVE_PATH}?token=${encodeURIComponent(token)}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'hello,world\r\n');

  const reason = await done;
  assert.equal(reason, 'fetched');
});

test('serve path matches the contract', () => {
  assert.equal(SERVE_PATH, '/messages.csv');
});

test('buildDeepLink encodes host, port and token', () => {
  const link = buildDeepLink({ host: '192.168.1.50', port: 51234, token: 'abc' });
  assert.equal(link, 'dunbar://import?host=192.168.1.50&port=51234&token=abc');
});

test('generateToken yields a URL-safe token with >=16 bytes of entropy', () => {
  const token = generateToken();

  assert.match(token, /^[A-Za-z0-9_-]+$/);
  // base64url of 24 bytes -> 32 chars; comfortably above the 16-byte minimum.
  assert.ok(token.length >= 22, `token too short: ${token.length}`);
});
