'use strict';

// LAN "QR handoff": after writing the CSV, serve it once over the local network so the Dunbar
// iPhone app can pull it directly instead of going through AirDrop / Files.
//
// Privacy / safety properties (see README):
//   * Binds to the LAN only; makes no outbound/internet connections.
//   * Authorizes every request with a single-use random bearer token.
//   * Serves exactly one file, the just-written CSV, at one path.
//   * Self-destructs after the FIRST authorized successful GET, or after an idle timeout.
//
// SHARED CONTRACT with the Dunbar iPhone app (implemented EXACTLY -- the app already matches it):
//   * Deep link encoded in the QR: dunbar://import?host=<LAN_IPv4>&port=<PORT>&token=<TOKEN>
//   * The app fetches:             http://<host>:<port>/messages.csv?token=<TOKEN>
//       Token accepted via `?token=<TOKEN>` query OR an `X-Dunbar-Token: <TOKEN>` header.
//       -> 200, Content-Type "text/csv; charset=utf-8", body = the CSV.
//       Token mismatch/missing -> 403. Any other path -> 404.
//   * Single-use: after the first successful 200 for /messages.csv (or a 5-minute idle timeout)
//     the server shuts down and the process exits cleanly.

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const SERVE_PATH = '/messages.csv';
const TOKEN_HEADER = 'x-dunbar-token'; // Node lowercases incoming header names.
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Primary LAN IPv4 address, or null. Prefers en0 (Wi-Fi / primary Ethernet on macOS), then any
 * other non-internal IPv4 interface.
 */
function detectLanIPv4() {
  const ifaces = os.networkInterfaces();
  const pick = (entries) => {
    for (const addr of entries || []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
    return null;
  };
  // Prefer en0 (typically Wi-Fi), then en1, then anything else non-internal.
  const preferred = pick(ifaces.en0) || pick(ifaces.en1);
  if (preferred) return preferred;
  for (const name of Object.keys(ifaces)) {
    const addr = pick(ifaces[name]);
    if (addr) return addr;
  }
  return null;
}

/** A fresh random single-use URL-safe token (>=16 bytes of entropy). */
function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

/** Constant-time string compare that never throws on length mismatch. */
function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/** Extract the presented token from the X-Dunbar-Token header or a ?token= query param. */
function extractToken(req, url) {
  const header = req.headers[TOKEN_HEADER];
  if (typeof header === 'string' && header.length > 0) {
    return header.trim();
  }
  return url.searchParams.get('token');
}

/**
 * Build the deep link the QR encodes / the URL printed as text.
 * dunbar://import?host=<ip>&port=<port>&token=<token>
 */
function buildDeepLink({ host, port, token }) {
  const params = new URLSearchParams({ host, port: String(port), token });
  return `dunbar://import?${params.toString()}`;
}

/**
 * Create the one-time handoff HTTP server. Does not start listening yet.
 *
 * @param {object} opts
 * @param {string} opts.csvPath  Path of the CSV to serve.
 * @param {string} opts.token    Token required to fetch.
 * @param {number} [opts.timeoutMs] Auto-shutdown after this long with no activity.
 * @returns {{ server: http.Server, done: Promise<string>, start: Function }}
 *   `done` resolves with 'fetched' (after first authorized GET) or 'timeout'.
 *   `start(host, port)` resolves with the bound port number.
 */
function createHandoffServer({ csvPath, token, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  let finished = false;
  let timer = null;

  const shutdown = (reason) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    server.close(() => resolveDone(reason));
  };

  const armIdleTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => shutdown('timeout'), timeoutMs);
  };

  const server = http.createServer((req, res) => {
    // Any inbound request resets the idle timer (the handoff is "still being used").
    if (!finished) armIdleTimer();

    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad request');
      return;
    }

    if (url.pathname !== SERVE_PATH) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }

    const presented = extractToken(req, url);
    if (!presented || !safeEqual(presented, token)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    let body;
    try {
      body = fs.readFileSync(csvPath);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('CSV unavailable');
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Length': body.length,
    });
    res.end(body);
    // Single-use: tear down after the response is fully flushed.
    res.on('finish', () => shutdown('fetched'));
  });

  const start = (host = '0.0.0.0', port = 0) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        armIdleTimer();
        resolve(server.address().port);
      });
    });

  return { server, done, start };
}

/**
 * High-level handoff used by the CLI: detect LAN IP, mint a token, start the one-time server, and
 * print the QR + deep link + instructions. Resolves once the CSV has been fetched or the timeout
 * elapses.
 *
 * @returns {Promise<{ served: boolean, reason?: string }>}
 */
async function runHandoff({ csvPath, timeoutMs = DEFAULT_TIMEOUT_MS, log = console.log } = {}) {
  const host = detectLanIPv4();
  if (!host) {
    log(
      '\nQR handoff skipped: no LAN IPv4 address found (are you on Wi-Fi?).\n' +
        'You can still AirDrop the CSV to your iPhone (see README).',
    );
    return { served: false };
  }

  const token = generateToken();
  const { done, start } = createHandoffServer({ csvPath, token, timeoutMs });
  const port = await start('0.0.0.0', 0);
  const deepLink = buildDeepLink({ host, port, token });

  // Lazy-require so the QR dependency loads only when we actually print a QR.
  const qrcode = require('qrcode-terminal');

  log(`\nCSV ready: ${csvPath}`);
  log('\nScan this in the Dunbar app to import over Wi-Fi (phone and Mac on the same network):\n');
  qrcode.generate(deepLink, { small: true });
  log(`\n${deepLink}`);
  log(
    `\nWaiting for your phone to fetch the CSV (auto-stops after ${Math.round(
      timeoutMs / 60000,
    )} min of inactivity, or once imported)...`,
  );

  const reason = await done;
  if (reason === 'fetched') {
    log('\nSent \u2713');
  } else {
    log('\nTimed out');
  }
  return { served: true, reason };
}

module.exports = {
  SERVE_PATH,
  TOKEN_HEADER,
  DEFAULT_TIMEOUT_MS,
  detectLanIPv4,
  generateToken,
  buildDeepLink,
  createHandoffServer,
  runHandoff,
};
