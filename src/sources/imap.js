'use strict';

// Email source: reads message HEADERS ONLY from an IMAP account over TLS, on-device.
//
// WHY IMAP (and NOT the Gmail API): this deliberately sidesteps OAuth / restricted Gmail scopes
// (e.g. the in-flight `calendar.readonly` verification). The user supplies their own server +
// email + an APP-SPECIFIC PASSWORD; we connect over TLS and read only envelope headers
// (Date, From, To, Cc). We NEVER fetch message bodies and NEVER touch the Gmail API.
//
// LIBRARY: imapflow (pure JS, no native build → no Electron rebuild). It is required LAZILY inside
// the default client factory so this module loads (and unit-tests run) even before `npm install`,
// and so tests can inject a mock client instead of hitting a real server.
//
// SIGNAL: aggregate per correspondent email address. `messageCount` = number of messages the
// correspondent appears in (across INBOX + the Sent mailbox); `lastContacted` = the most recent
// header date. Emitted as { handle:<email>, handleType:'email', messageCount, lastContacted,
// source:'email' } — folds into the SAME merge/CSV/handoff as every other source.
//
// SECURITY: the app-specific password is held only for the lifetime of the fetch (passed in, used
// to connect, never persisted to disk and never logged). See the desktop wiring for the UX.

const { HANDLE_EMAIL } = require('../models');
const { normalizeEmail } = require('../utils');
const { MessageSource } = require('./base');

// Sensible, provider-agnostic presets for the connect form. All use IMAP over TLS on 993 with an
// APP-SPECIFIC PASSWORD (not the account's login password).
const PROVIDER_PRESETS = {
  gmail: { label: 'Gmail', host: 'imap.gmail.com', port: 993, secure: true },
  icloud: { label: 'iCloud', host: 'imap.mail.me.com', port: 993, secure: true },
  outlook: { label: 'Outlook / Microsoft 365', host: 'outlook.office365.com', port: 993, secure: true },
};

// Mailbox names commonly used for the Sent folder across providers, tried when a \Sent special-use
// mailbox can't be auto-detected.
const SENT_MAILBOX_CANDIDATES = [
  'Sent',
  'Sent Mail',
  'Sent Messages',
  'Sent Items',
  '[Gmail]/Sent Mail',
  'INBOX.Sent',
];

/** Pull the bare email address out of an imapflow envelope address object. */
function addressOf(entry) {
  if (!entry) return '';
  const raw = typeof entry === 'string' ? entry : entry.address || '';
  return normalizeEmail(String(raw));
}

/** True for a syntactically usable email address (has a local part, an @, and a domain). */
function looksLikeEmail(addr) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr);
}

/**
 * Pure aggregation: fold a list of message envelopes into per-correspondent SourceContacts.
 *
 * Each `message` carries { date: Date|string|number, from: [], to: [], cc: [] } where each address
 * list holds imapflow-style { address, name } objects (or bare strings). For every message we take
 * the union of from+to+cc, drop the account owner (`selfAddress`), and for each remaining address
 * bump its messageCount and keep the latest date. Both directions (received + sent) count as an
 * exchanged message, so scanning INBOX + Sent gives a symmetric per-person frequency.
 *
 * Exported for unit tests so the header→SourceContact mapping is verified WITHOUT a live server.
 *
 * @param {Array} messages
 * @param {{ selfAddress?: string }} [opts]
 * @returns {Array} SourceContact objects.
 */
function aggregateEnvelopes(messages, { selfAddress } = {}) {
  const self = selfAddress ? normalizeEmail(selfAddress) : '';
  const byEmail = new Map(); // email -> { count, last: Date|null }

  for (const msg of messages || []) {
    if (!msg) continue;
    const when = msg.date ? new Date(msg.date) : null;
    const validDate = when && !Number.isNaN(when.getTime()) ? when : null;

    const addresses = new Set();
    for (const list of [msg.from, msg.to, msg.cc]) {
      for (const entry of list || []) {
        const addr = addressOf(entry);
        if (addr && addr !== self && looksLikeEmail(addr)) addresses.add(addr);
      }
    }

    for (const addr of addresses) {
      const acc = byEmail.get(addr) || { count: 0, last: null };
      acc.count += 1;
      if (validDate && (acc.last === null || validDate > acc.last)) acc.last = validDate;
      byEmail.set(addr, acc);
    }
  }

  const contacts = [];
  for (const [email, acc] of byEmail) {
    // A correspondent with no parseable date on ANY message carries no usable lastContacted; the
    // pipeline requires a Date, so skip these rather than invent an epoch. In practice every IMAP
    // message has a Date/internalDate, so this only guards pathological headers.
    if (acc.last === null) continue;
    contacts.push({
      handle: email,
      handleType: HANDLE_EMAIL,
      messageCount: acc.count,
      lastContacted: acc.last,
      source: 'email',
    });
  }
  contacts.sort((a, b) => b.messageCount - a.messageCount);
  return contacts;
}

/** Lazily require imapflow and build a real client. Isolated so tests can inject a mock instead. */
function defaultClientFactory(creds) {
  // eslint-disable-next-line global-require
  const { ImapFlow } = require('imapflow');
  return new ImapFlow({
    host: creds.host,
    port: creds.port || 993,
    secure: creds.secure !== false,
    auth: { user: creds.user, pass: creds.password },
    // Never emit imapflow's own logs (they can include mailbox contents / addresses); we keep the
    // fetch silent. The password lives only in `auth` for the connection's lifetime.
    logger: false,
    // Fail fast rather than hang the import if the server is unreachable.
    socketTimeout: creds.socketTimeout || 30_000,
    greetingTimeout: creds.greetingTimeout || 15_000,
  });
}

class IMAPSource extends MessageSource {
  /**
   * @param {object} creds
   * @param {string} creds.host        IMAP server host (e.g. imap.gmail.com)
   * @param {number} [creds.port=993]
   * @param {boolean} [creds.secure=true]  TLS
   * @param {string} creds.user        the account email address
   * @param {string} creds.password    an APP-SPECIFIC password (never the login password)
   * @param {string[]} [creds.mailboxes]   explicit mailbox list to scan (default: INBOX + Sent)
   * @param {Function} [creds.clientFactory]  injected for tests → returns an imapflow-like client
   */
  constructor(creds = {}) {
    super();
    this.sourceName = 'email';
    this.host = creds.host;
    this.port = creds.port || 993;
    this.secure = creds.secure !== false;
    this.user = creds.user;
    this.password = creds.password;
    this.mailboxes = Array.isArray(creds.mailboxes) ? creds.mailboxes : null;
    this.clientFactory =
      typeof creds.clientFactory === 'function' ? creds.clientFactory : defaultClientFactory;
    this._creds = creds;
  }

  /** We can only attempt a connection when we have a host + credentials. No local file to probe. */
  isAvailable() {
    return Boolean(this.host && this.user && this.password);
  }

  /** Resolve the mailboxes to scan: INBOX + the account's Sent folder (best-effort detection). */
  async _resolveMailboxes(client) {
    if (this.mailboxes) return this.mailboxes;
    const boxes = ['INBOX'];
    try {
      const list = typeof client.list === 'function' ? await client.list() : [];
      const sent = list.find(
        (m) => m && (m.specialUse === '\\Sent' || /(^|[/.])sent/i.test(m.path || m.name || '')),
      );
      if (sent && sent.path) {
        boxes.push(sent.path);
      } else {
        // No special-use flag: probe common Sent names and take the first that exists.
        const paths = new Set(list.map((m) => m && (m.path || m.name)).filter(Boolean));
        const guess = SENT_MAILBOX_CANDIDATES.find((c) => paths.has(c));
        if (guess) boxes.push(guess);
      }
    } catch {
      // Listing failed — INBOX alone still yields useful signal.
    }
    return boxes;
  }

  /**
   * Connect over TLS, fetch envelope HEADERS ONLY (Date/From/To/Cc) from INBOX + Sent for messages
   * on/after `since`, and aggregate per correspondent. Never fetches bodies. Returns SourceContact[].
   */
  async fetchContacts(since) {
    const client = this.clientFactory({
      host: this.host,
      port: this.port,
      secure: this.secure,
      user: this.user,
      password: this.password,
      socketTimeout: this._creds.socketTimeout,
      greetingTimeout: this._creds.greetingTimeout,
    });

    const messages = [];
    await client.connect();
    try {
      const mailboxes = await this._resolveMailboxes(client);
      for (const mailbox of mailboxes) {
        let lock = null;
        try {
          lock = typeof client.getMailboxLock === 'function' ? await client.getMailboxLock(mailbox) : null;
        } catch {
          // Mailbox may not exist (e.g. a guessed Sent name) — skip it.
          continue;
        }
        try {
          // Envelope-only fetch: this pulls parsed From/To/Cc/Date + the server's internalDate.
          // It does NOT download the body. We search by date so only in-window messages transfer.
          const range = since instanceof Date ? { since } : '1:*';
          for await (const msg of client.fetch(range, { envelope: true, internalDate: true })) {
            const env = msg.envelope || {};
            messages.push({
              date: env.date || msg.internalDate || null,
              from: env.from || [],
              to: env.to || [],
              cc: env.cc || [],
            });
          }
        } finally {
          if (lock && typeof lock.release === 'function') lock.release();
        }
      }
    } finally {
      try {
        await client.logout();
      } catch {
        // Best-effort close; if logout fails the socket times out on its own.
      }
    }

    return aggregateEnvelopes(messages, { selfAddress: this.user });
  }
}

module.exports = {
  IMAPSource,
  aggregateEnvelopes,
  looksLikeEmail,
  addressOf,
  defaultClientFactory,
  PROVIDER_PRESETS,
  SENT_MAILBOX_CANDIDATES,
};
