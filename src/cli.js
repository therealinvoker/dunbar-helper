'use strict';

// Command-line entry point for the Dunbar Messages Helper.
// Ported from dunbar_helper/cli.py, plus the new LAN QR handoff.

const os = require('node:os');
const path = require('node:path');

const { ContactResolver } = require('./contacts');
const { writeCsv } = require('./csvWriter');
const { mergeContacts } = require('./pipeline');
const { IMessageSource, DEFAULT_CHAT_DB } = require('./sources/imessage');
const { WhatsAppSource, DEFAULT_WHATSAPP_DB } = require('./sources/whatsapp');
const { CalendarSource, defaultCalendarDb } = require('./sources/calendar');
const { IMAPSource } = require('./sources/imap');
const { parseMetaArchive } = require('./sources/metaArchive');
const { runHandoff } = require('./serve');

const DEFAULT_OUTPUT = path.join(os.homedir(), 'Desktop', 'dunbar-messages.csv');
const DEFAULT_LOOKBACK_YEARS = 5;

const FULL_DISK_ACCESS_HINT =
  'Could not read the Messages database. This almost always means the program running this\n' +
  'helper (Terminal / iTerm / your IDE) needs Full Disk Access:\n' +
  '  System Settings > Privacy & Security > Full Disk Access > enable your terminal app,\n' +
  '  then fully quit and reopen it and run again.\n';

const USAGE = `Usage: dunbar-app [output] [--years N] [--chat-db PATH] [--whatsapp-db PATH]
                  [--calendar-db PATH] [--instagram-zip PATH] [--facebook-zip PATH]
                  [--no-contacts] [--no-serve]

Export per-person message frequency from local macOS stores (iMessage; WhatsApp when the native
Mac app is installed with history synced; and the local Calendar store) to a CSV for import into
the Dunbar app. Optionally fold in Instagram/Facebook "Download Your Information" archives
(name-keyed) and, when IMAP credentials are supplied via the environment, Email (headers-only).
Read-only; nothing leaves this machine (the optional QR handoff is LAN-only and single-use).
Sources for the same person merge into one row (source column e.g. "imessage,whatsapp,calendar").

  output               CSV output path (default: ${DEFAULT_OUTPUT})
  --years N            Lookback window in years (default: ${DEFAULT_LOOKBACK_YEARS})
  --chat-db PATH       Path to chat.db (default: ${DEFAULT_CHAT_DB}). Useful for testing fixtures.
  --whatsapp-db PATH   Path to WhatsApp ChatStorage.sqlite (default: ${DEFAULT_WHATSAPP_DB}). Useful for testing fixtures.
  --calendar-db PATH   Path to the Calendar store (default: auto-detect the macOS Calendar.sqlitedb). Useful for testing fixtures.
  --instagram-zip PATH Instagram DYI archive (.zip or unzipped folder) to include (name-keyed).
  --facebook-zip PATH  Facebook DYI archive (.zip or unzipped folder) to include (name-keyed).
  --no-contacts        Skip Contacts/AddressBook name resolution; use raw handles.
  --no-serve           Skip the LAN QR handoff; only write the CSV.
  -h, --help           Show this help and exit.

Email (IMAP, headers-only) is opt-in and credential-driven. Set these environment variables to
include it (the app-specific password is read from the environment, never a flag):
  IMAP_HOST, IMAP_USER, IMAP_PASSWORD   required to enable Email
  IMAP_PORT (default 993), IMAP_SECURE  (set to "false" to disable TLS)`;

/** Construct the list of enabled sources. Add new sources here (e.g. new WhatsAppSource()). */
function buildSources(args) {
  const sources = [new IMessageSource(args.chatDb)];
  // WhatsApp merges into the same CSV with source="whatsapp"; skipped automatically when the
  // native WhatsApp Mac app isn't installed/synced (isAvailable() -> false).
  sources.push(new WhatsAppSource(args.whatsappDb));
  // Calendar reads the local macOS Calendar store read-only (Full-Disk-Access-gated). Merges into
  // the same CSV with source="calendar"; skipped automatically when the store isn't readable.
  sources.push(new CalendarSource(args.calendarDb));
  // Email (IMAP, headers-only) needs credentials, so it's only enabled when they're supplied. The
  // app-specific password comes from the environment (IMAP_PASSWORD) — never a CLI flag — so it
  // never lands in shell history or `ps` output.
  if (args.imap && args.imap.host && args.imap.user && args.imap.password) {
    sources.push(new IMAPSource(args.imap));
  }
  return sources;
}

/**
 * Read IMAP credentials from the environment. The app-specific password comes from IMAP_PASSWORD
 * (never a CLI flag, so it stays out of shell history / process listings). Returns null when the
 * required trio (host/user/password) isn't fully present, so Email stays disabled by default.
 */
function imapCredsFromEnv(env = process.env) {
  const host = env.IMAP_HOST;
  const user = env.IMAP_USER;
  const password = env.IMAP_PASSWORD;
  if (!host || !user || !password) return null;
  return {
    host,
    user,
    password,
    port: env.IMAP_PORT ? Number(env.IMAP_PORT) : 993,
    secure: env.IMAP_SECURE !== 'false',
  };
}

function parseArgs(argv) {
  const args = {
    output: DEFAULT_OUTPUT,
    years: DEFAULT_LOOKBACK_YEARS,
    chatDb: DEFAULT_CHAT_DB,
    whatsappDb: DEFAULT_WHATSAPP_DB,
    calendarDb: defaultCalendarDb(),
    instagramZip: null,
    facebookZip: null,
    noContacts: false,
    noServe: false,
    help: false,
    // IMAP creds come from the environment (password never via argv). Enabled only when host+user+
    // password are all present.
    imap: imapCredsFromEnv(),
  };
  let sawOutput = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '--years': {
        const value = argv[++i];
        if (value === undefined) throw new Error('--years requires a number');
        const years = Number(value);
        if (!Number.isFinite(years)) throw new Error(`invalid --years value: ${value}`);
        args.years = years;
        break;
      }
      case '--chat-db': {
        const value = argv[++i];
        if (value === undefined) throw new Error('--chat-db requires a path');
        args.chatDb = value;
        break;
      }
      case '--whatsapp-db': {
        const value = argv[++i];
        if (value === undefined) throw new Error('--whatsapp-db requires a path');
        args.whatsappDb = value;
        break;
      }
      case '--calendar-db': {
        const value = argv[++i];
        if (value === undefined) throw new Error('--calendar-db requires a path');
        args.calendarDb = value;
        break;
      }
      case '--instagram-zip': {
        const value = argv[++i];
        if (value === undefined) throw new Error('--instagram-zip requires a path');
        args.instagramZip = value;
        break;
      }
      case '--facebook-zip': {
        const value = argv[++i];
        if (value === undefined) throw new Error('--facebook-zip requires a path');
        args.facebookZip = value;
        break;
      }
      case '--no-contacts':
        args.noContacts = true;
        break;
      case '--no-serve':
        args.noServe = true;
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`unknown option: ${arg}`);
        }
        if (sawOutput) {
          throw new Error(`unexpected extra argument: ${arg}`);
        }
        args.output = arg;
        sawOutput = true;
    }
  }
  return args;
}

/** Format a number like Python's "%g" for the lookback message (drops trailing zeros). */
function formatYears(years) {
  return String(Number(years));
}

async function run(args, { log = console.log, errlog = (m) => process.stderr.write(m) } = {}) {
  const since = new Date(Date.now() - args.years * 365.25 * 24 * 60 * 60 * 1000);
  log(
    `Dunbar Helper: aggregating messages since ${since.toISOString().slice(0, 10)} ` +
      `(${formatYears(args.years)} year lookback)`,
  );

  const resolver = new ContactResolver(args.noContacts ? [] : null);
  if (args.noContacts) {
    log('Contacts resolution: disabled (--no-contacts), using raw handles');
  } else if (resolver.available) {
    log(`Contacts resolution: loaded ${resolver.loadedDbCount} AddressBook database(s)`);
  } else {
    log('Contacts resolution: unavailable, falling back to raw handles');
  }

  const allContacts = [];
  let anyAvailable = false;
  for (const source of buildSources(args)) {
    if (!source.isAvailable()) {
      log(`  - ${source.sourceName}: unavailable, skipping`);
      continue;
    }
    anyAvailable = true;
    // Most sources are synchronous DB reads; the Email (IMAP) source is async. Awaiting a plain
    // (non-promise) return value is a harmless no-op, so this handles both uniformly.
    const contacts = await source.fetchContacts(since);
    log(`  - ${source.sourceName}: ${contacts.length} 1:1 handles`);
    allContacts.push(...contacts);
  }

  // Meta DYI archives are name-keyed files (not live DBs), so they're parsed separately and folded
  // into the SAME merge as the message sources.
  for (const [flag, platform] of [
    [args.instagramZip, 'instagram'],
    [args.facebookZip, 'facebook'],
  ]) {
    if (!flag) continue;
    const { contacts, format } = await parseMetaArchive(flag, platform);
    const warn = format === 'html' ? ' (HTML export — imported, but JSON is more reliable)' : '';
    log(`  - ${platform} archive: ${contacts.length} people${warn}`);
    allContacts.push(...contacts);
    anyAvailable = anyAvailable || contacts.length > 0;
  }

  if (!anyAvailable) {
    errlog('\n' + FULL_DISK_ACCESS_HINT);
    return 2;
  }

  const people = mergeContacts(allContacts, resolver);
  const rows = writeCsv(people, args.output);
  log(`\nWrote ${rows} people to ${args.output}`);

  if (!args.noServe) {
    await runHandoff({ csvPath: args.output, log });
  }

  return 0;
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (exc) {
    process.stderr.write(`Error: ${exc.message}\n\n${USAGE}\n`);
    return 1;
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    return await run(args);
  } catch (exc) {
    process.stderr.write(`Error: ${exc && exc.message ? exc.message : exc}\n`);
    return 1;
  }
}

module.exports = {
  DEFAULT_OUTPUT,
  DEFAULT_LOOKBACK_YEARS,
  FULL_DISK_ACCESS_HINT,
  buildSources,
  imapCredsFromEnv,
  parseArgs,
  run,
  main,
};
