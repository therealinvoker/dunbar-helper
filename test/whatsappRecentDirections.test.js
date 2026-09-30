'use strict';

// Unit tests for the WhatsApp side of the Today unified inbox: the per-thread recency/direction/unread
// reader (`readRecentWhatsAppThreads`) and the merge that folds it into an iMessage directions envelope
// (`mergeWhatsAppDirections`). No real DB / better-sqlite3 — an in-memory fake `db` is injected, so
// this runs under plain `node --test`.
//
// The fake models the two live-store hazards the reader deliberately routes around (see the comments in
// whatsapp.js): `ZLASTMESSAGEDATE` can hold a corrupt out-of-scale value, and `ZLASTMESSAGETEXT` is a
// protobuf blob rather than text. Both are present in the fixture so a regression that starts reading
// the session columns instead of the joined message row fails here.
//
// Run:  node --test test/whatsappRecentDirections.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  readRecentWhatsAppThreads,
  isHumanPartnerName,
} = require('../src/sources/whatsapp');
const {
  mergeWhatsAppDirections,
  mergeGroupThreads,
  groupTitleFromParticipants,
  CHANNEL_MESSAGES,
  CHANNEL_WHATSAPP,
} = require('../src/sources/messagesThread');
const { macAbsoluteToDate } = require('../src/utils');

// --- fake ChatStorage.sqlite: one row per 1:1 session, already joined to its latest message ---
//
// `sess_bad_date` / `sess_protobuf_text` mirror the corrupt columns in the live store; the reader must
// ignore both in favour of `mac_seconds` / `text` (which come from ZWAMESSAGE).
const SESSION_ROWS = [
  {
    jid: '16045551234@s.whatsapp.net', // Alice — a saved contact
    partner_name: 'Alice Adams',
    unread_count: 2,
    text: 'still on for friday?',
    message_type: 0,
    is_from_me: 0,
    mac_seconds: 5000,
  },
  {
    jid: '16045559999@s.whatsapp.net', // Bob — saved contact, thread already replied to
    partner_name: 'Bob Stone',
    unread_count: 0,
    text: 'sounds good',
    message_type: 0,
    is_from_me: 1,
    mac_seconds: 4000,
  },
  {
    jid: '447876137368@s.whatsapp.net', // stranger WhatsApp can only render as a NUMBER
    partner_name: '\u202a+44 7876 137368\u202c',
    unread_count: 1,
    text: null,
    message_type: 1, // photo ⇒ placeholder snippet
    is_from_me: 0,
    mac_seconds: 3000,
  },
  {
    jid: '15145677899@s.whatsapp.net', // stranger WhatsApp CAN name
    partner_name: 'Nick Bouchard',
    unread_count: 0,
    text: 'thanks!',
    message_type: 0,
    is_from_me: 0,
    mac_seconds: 2000,
  },
  {
    jid: '17778889999@s.whatsapp.net', // unread flag set but the LAST word was mine ⇒ not unread
    partner_name: 'Cara Diaz',
    unread_count: 3,
    text: 'on my way',
    message_type: 0,
    is_from_me: 1,
    mac_seconds: 1000,
  },
];

const CONTACTS = [
  { personId: 'p-alice', name: 'Alice Adams', values: ['+1 604-555-1234'] },
  { personId: 'p-bob', name: 'Bob Stone', values: ['16045559999'] },
];

/**
 * A fake read handle for ChatStorage.sqlite. Honors the lookback floor (`>= N`) and the LIMIT so the
 * reader's bounded-scan discipline is exercised rather than bypassed, and returns newest-first.
 */
function makeFakeWaDb(rows = SESSION_ROWS) {
  return {
    prepare(sql) {
      return {
        all() {
          if (!sql.includes('FROM ZWACHATSESSION')) return [];
          const cutoff = sql.match(/>=\s*(-?\d+)/);
          const limit = sql.match(/LIMIT\s+(\d+)/);
          let out = rows.map((r) => ({
            ...r,
            // The corrupt/unusable session columns, present so a regression that reads them shows up.
            sess_bad_date: r.mac_seconds * 274, // out-of-scale, like the live store's year-9026 row
            sess_protobuf_text: 'GAAqBAgAGABAn/z/////////AWIkNkFBNz',
          }));
          if (cutoff) out = out.filter((r) => r.mac_seconds >= Number(cutoff[1]));
          out = out.sort((a, b) => b.mac_seconds - a.mac_seconds);
          if (limit) out = out.slice(0, Number(limit[1]));
          return out;
        },
      };
    },
  };
}

const read = (over = {}) =>
  readRecentWhatsAppThreads({
    db: makeFakeWaDb(over.rows),
    contacts: over.contacts ?? CONTACTS,
    cutoffMacSeconds: over.cutoffMacSeconds ?? 0,
  });

// ── isHumanPartnerName: the auto-file gate ──────────────────────────────────────────────────────

test('isHumanPartnerName rejects WhatsApp bidi-wrapped phone renderings', () => {
  // This is the shape WhatsApp uses when it cannot name a number. Treating it as a name would file a
  // stranger as a contact under a phone-shaped "name".
  assert.equal(isHumanPartnerName('\u202a+44 7876 137368\u202c'), false);
  assert.equal(isHumanPartnerName('+1 (604) 555-1234'), false);
  assert.equal(isHumanPartnerName(''), false);
  assert.equal(isHumanPartnerName(null), false);
});

test('isHumanPartnerName accepts real names, including non-Latin scripts', () => {
  assert.equal(isHumanPartnerName('Nick Bouchard'), true);
  assert.equal(isHumanPartnerName('José Muñoz'), true);
  assert.equal(isHumanPartnerName('大山 太郎'), true);
  // A name that happens to contain digits is still a name.
  assert.equal(isHumanPartnerName('Rob Ironside -LOI 2'), true);
});

// ── readRecentWhatsAppThreads ───────────────────────────────────────────────────────────────────

test('matches a thread to its contact by the shared last-10-digit key', () => {
  // The JID carries bare digits ("16045551234") while the card stores "+1 604-555-1234"; folding both
  // through phoneMatchKey is what lands a WhatsApp thread on the same card as that person's SMS.
  const { matched } = read();
  const alice = matched.get('p-alice');
  assert.ok(alice, 'Alice must match her card');
  assert.equal(alice.macSeconds, 5000);
  assert.equal(alice.isFromMe, false);
  assert.equal(alice.snippet, 'still on for friday?');
});

test('reads recency and snippet from the joined MESSAGE row, not the corrupt session columns', () => {
  // Guards the two live-store hazards: an out-of-scale ZLASTMESSAGEDATE would pin the row to the top
  // of the inbox forever, and ZLASTMESSAGETEXT would render as a protobuf blob.
  const { matched } = read();
  const alice = matched.get('p-alice');
  assert.equal(alice.macSeconds, 5000, 'must use ZWAMESSAGE.ZMESSAGEDATE');
  assert.notEqual(alice.macSeconds, 5000 * 274);
  assert.equal(alice.snippet, 'still on for friday?', 'must use ZWAMESSAGE.ZTEXT');
  assert.ok(!alice.snippet.startsWith('GAAq'));
});

test('flags unread only when the session is unread AND the latest message is inbound', () => {
  const { matched, unmatched } = read();
  // Unread count + inbound latest ⇒ unread (mirrors the WhatsApp badge).
  assert.equal(matched.get('p-alice').unread, true);
  // Already replied to ⇒ not unread.
  assert.equal(matched.get('p-bob').unread, false);
  // Unread count set but MY message is the latest ⇒ not unread; a thread you just answered is done.
  assert.equal(unmatched.get('17778889999').unread, false);
});

test('names an unsaved thread only when WhatsApp has a real name for it', () => {
  const { unmatched } = read();
  // WhatsApp knows this stranger's name ⇒ the app is allowed to auto-file them.
  assert.equal(unmatched.get('15145677899').name, 'Nick Bouchard');
  // WhatsApp only has the number ⇒ surfaced, but never auto-filed.
  assert.equal(unmatched.get('447876137368').name, null);
});

test('renders a media message as a placeholder snippet rather than blank', () => {
  const { unmatched } = read();
  assert.equal(unmatched.get('447876137368').snippet, '[Photo]');
});

test('keys unsaved threads by E.164 digits and never mixes them into matched', () => {
  const { matched, unmatched } = read();
  assert.deepEqual([...matched.keys()].sort(), ['p-alice', 'p-bob']);
  assert.deepEqual(
    [...unmatched.keys()].sort(),
    ['15145677899', '17778889999', '447876137368'],
  );
});

test('honors the lookback floor', () => {
  const { matched, unmatched } = read({ cutoffMacSeconds: 3500 });
  assert.deepEqual([...matched.keys()].sort(), ['p-alice', 'p-bob']); // 5000, 4000
  assert.equal(unmatched.size, 0); // 3000, 2000, 1000 all excluded
});

test('an empty contact list routes every thread to unmatched', () => {
  const { matched, unmatched } = read({ contacts: [] });
  assert.equal(matched.size, 0);
  assert.equal(unmatched.size, SESSION_ROWS.length);
});

// ── @lid (privacy identity) sessions ────────────────────────────────────────────────────────────
//
// WhatsApp migrates chats to a "@lid" JID whose local part is an OPAQUE id, not the phone number; the
// paired phone JID lives in ZCONTACTIDENTIFIER. These threads were dropped entirely before — the +86
// "why isn't this in Dunbar" bug — because the scan only looked at "@s.whatsapp.net" JIDs and derived
// the phone from the JID's local part.

test('surfaces an UNSAVED @lid thread keyed by its real E.164 (from ZCONTACTIDENTIFIER), not the LID', () => {
  const { unmatched } = read({
    contacts: [],
    rows: [
      {
        jid: '33840819110048@lid', // opaque LID — its digits are NOT a phone number
        identifier: '8613556460407@s.whatsapp.net', // the paired phone JID
        partner_name: '\u202a+86 135 5646 0407\u202c', // WhatsApp renders the number ⇒ not a name
        unread_count: 0,
        text: null,
        message_type: 2, // video ⇒ placeholder snippet
        is_from_me: 0,
        mac_seconds: 5500,
      },
    ],
  });
  assert.ok(unmatched.has('8613556460407'), 'keyed by the real number, not the LID digits');
  assert.equal(unmatched.has('33840819110048'), false, 'the opaque LID must never be a key');
  assert.equal(unmatched.get('8613556460407').name, null, 'a phone-shaped partner name is not a name');
  assert.equal(unmatched.get('8613556460407').snippet, '[Video]');
});

test('folds a SAVED contact\u2019s @lid thread onto their card by phone match', () => {
  const { matched, unmatched } = read({
    rows: [
      {
        jid: '77770000@lid',
        identifier: '16045551234@s.whatsapp.net', // Alice's number, reached via a LID chat
        partner_name: 'Alice Adams',
        unread_count: 1,
        text: 'moved to lid',
        message_type: 0,
        is_from_me: 0,
        mac_seconds: 6000,
      },
    ],
  });
  const alice = matched.get('p-alice');
  assert.ok(alice, 'a LID thread must match the same card as the phone number');
  assert.equal(alice.macSeconds, 6000);
  assert.equal(alice.snippet, 'moved to lid');
  assert.equal(unmatched.size, 0, 'a matched LID thread never leaks into the unsaved tier');
});

test('skips a @lid session with no paired phone identifier rather than keying it by the LID', () => {
  const { matched, unmatched } = read({
    contacts: [],
    rows: [
      {
        jid: '33840819110048@lid',
        identifier: null, // no phone recoverable
        partner_name: 'Mystery',
        unread_count: 0,
        text: 'hi',
        message_type: 0,
        is_from_me: 0,
        mac_seconds: 5500,
      },
    ],
  });
  assert.equal(matched.size, 0);
  assert.equal(unmatched.size, 0, 'unresolvable LID is dropped, never surfaced under opaque digits');
});

// ── mergeWhatsAppDirections ─────────────────────────────────────────────────────────────────────

const iMessageEnvelope = (over = {}) => ({
  available: true,
  directions: over.directions ?? [],
  unmatched: over.unmatched ?? [],
});

const merge = (messages, over = {}) =>
  mergeWhatsAppDirections({
    messages,
    waDb: makeFakeWaDb(over.rows),
    contacts: over.contacts ?? CONTACTS,
    cutoffMacSeconds: 0,
    ...over.opts,
  });

test('adds a WhatsApp-only person who has no iMessage thread at all', () => {
  // The reported bug: a conversation that only ever happens on WhatsApp never reached Today.
  const out = merge(iMessageEnvelope());
  const alice = out.directions.find((d) => d.personId === 'p-alice');
  assert.ok(alice, 'a WhatsApp-only conversation must be surfaced');
  assert.equal(alice.channel, CHANNEL_WHATSAPP);
  assert.equal(alice.lastMessageAt, macAbsoluteToDate(5000).getTime());
  assert.equal(alice.unread, true);
});

test('takes recency, direction and channel from whichever channel is NEWER', () => {
  // Alice's iMessage is older and outbound; her WhatsApp is newer and inbound. The row must show the
  // WhatsApp state — this is what made a person sort by a stale anchor before.
  const older = macAbsoluteToDate(1).getTime();
  const out = merge(
    iMessageEnvelope({
      directions: [
        {
          personId: 'p-alice',
          lastMessageAt: older,
          isFromMe: true,
          unread: false,
          channel: CHANNEL_MESSAGES,
        },
      ],
    }),
  );
  const alice = out.directions.find((d) => d.personId === 'p-alice');
  assert.equal(alice.lastMessageAt, macAbsoluteToDate(5000).getTime());
  assert.equal(alice.isFromMe, false);
  assert.equal(alice.channel, CHANNEL_WHATSAPP);
});

test('keeps the newer iMessage state but still ORs in an unread WhatsApp message', () => {
  // A read iMessage arriving after an unread WhatsApp one must not hide the WhatsApp dot: both apps'
  // own badges would still be lit.
  const newer = macAbsoluteToDate(9999).getTime();
  const out = merge(
    iMessageEnvelope({
      directions: [
        {
          personId: 'p-alice',
          lastMessageAt: newer,
          isFromMe: true,
          unread: false,
          channel: CHANNEL_MESSAGES,
        },
      ],
    }),
  );
  const alice = out.directions.find((d) => d.personId === 'p-alice');
  assert.equal(alice.lastMessageAt, newer, 'newer iMessage keeps the recency');
  assert.equal(alice.channel, CHANNEL_MESSAGES);
  assert.equal(alice.unread, true, 'the unread WhatsApp message still counts');
});

test('dedupes an unsaved number the two sources spell differently', () => {
  // chat.db yields "+15145677899", a WhatsApp JID yields "15145677899". Keyed naively this stranger
  // would render as TWO rows and be counted twice in the Dock badge.
  const out = merge(
    iMessageEnvelope({
      unmatched: [
        {
          handle: '+15145677899',
          name: null,
          lastMessageAt: macAbsoluteToDate(10).getTime(),
          isFromMe: false,
          unread: false,
          channel: CHANNEL_MESSAGES,
        },
      ],
    }),
  );
  const rows = out.unmatched.filter((u) => u.handle.replace(/\D/g, '').endsWith('5145677899'));
  assert.equal(rows.length, 1, 'one number ⇒ one row');
  assert.equal(rows[0].handle, '+15145677899', 'the chat.db E.164 spelling is kept for filing');
  // WhatsApp is newer here, so its state wins — and its name unlocks auto-filing.
  assert.equal(rows[0].channel, CHANNEL_WHATSAPP);
  assert.equal(rows[0].name, 'Nick Bouchard');
});

test('promotes a WhatsApp-only unsaved handle to +E.164', () => {
  const out = merge(iMessageEnvelope());
  const nick = out.unmatched.find((u) => u.name === 'Nick Bouchard');
  assert.equal(nick.handle, '+15145677899');
});

test('inContacts reflects the Contacts resolver, NEVER the WhatsApp profile name', () => {
  // The Diana Bolo bug: WhatsApp can name a stranger who is NOT in the address book. That name must
  // unlock display, but must not make the app treat them as an already-saved contact.
  const out = merge(iMessageEnvelope());
  const nick = out.unmatched.find((u) => u.handle === '+15145677899');
  assert.equal(nick.name, 'Nick Bouchard', 'WhatsApp can name him');
  assert.equal(nick.inContacts, false, 'but he is not in macOS Contacts');

  // A resolver that DOES know the number flips inContacts true (his card exists, just not in Dunbar).
  const out2 = merge(iMessageEnvelope(), {
    opts: { resolveName: (h) => (h === '+15145677899' ? 'Nick B' : null) },
  });
  const nick2 = out2.unmatched.find((u) => u.handle === '+15145677899');
  assert.equal(nick2.inContacts, true);
});

test('firstMessageAt is the earliest message across both channels', () => {
  // A long WhatsApp history that resurfaces must carry its true first-contact date so intake can tell
  // it apart from a brand-new conversation. The iMessage side supplies the earliest here; the WhatsApp
  // fake has none, so the min-with-undefined keeps it.
  const out = merge(
    iMessageEnvelope({
      unmatched: [
        {
          handle: '+15145677899',
          name: null,
          lastMessageAt: macAbsoluteToDate(10).getTime(),
          firstMessageAt: 111,
          isFromMe: false,
          unread: false,
          channel: CHANNEL_MESSAGES,
        },
      ],
    }),
  );
  const nick = out.unmatched.find((u) => u.handle === '+15145677899');
  assert.equal(nick.firstMessageAt, 111);
});

test('either source naming a stranger is enough to allow auto-filing', () => {
  // chat.db couldn't name them; WhatsApp could. The merged row must carry the name.
  const out = merge(
    iMessageEnvelope({
      unmatched: [
        {
          handle: '+15145677899',
          name: null,
          lastMessageAt: macAbsoluteToDate(9999).getTime(), // iMessage NEWER, so its fields win…
          isFromMe: false,
          unread: false,
          channel: CHANNEL_MESSAGES,
        },
      ],
    }),
  );
  const nick = out.unmatched.find((u) => u.handle === '+15145677899');
  assert.equal(nick.channel, CHANNEL_MESSAGES, 'newer iMessage keeps the channel');
  assert.equal(nick.name, 'Nick Bouchard', '…but the WhatsApp name still fills the gap');
});

test('leaves the Messages tiers untouched when WhatsApp is gated off', () => {
  const messages = iMessageEnvelope({
    directions: [
      { personId: 'p-zed', lastMessageAt: 1, isFromMe: false, unread: false, channel: CHANNEL_MESSAGES },
    ],
  });
  const out = mergeWhatsAppDirections({
    messages,
    waDb: makeFakeWaDb(),
    contacts: CONTACTS,
    cutoffMacSeconds: 0,
    whatsappAvailable: false,
  });
  assert.deepEqual(out.directions, messages.directions, 'no WhatsApp read attempted');
  assert.deepEqual(out.unmatched, messages.unmatched);
  // The groups tier is always present — chat.db groups don't depend on WhatsApp — and empty here
  // because no iMessage groups were passed in.
  assert.deepEqual(out.groups, []);
});

test('degrades to Messages-only when the WhatsApp read throws', () => {
  // A missing store, schema drift, or a locked read must never cost the user their Messages inbox.
  const messages = iMessageEnvelope({
    directions: [
      { personId: 'p-zed', lastMessageAt: 1, isFromMe: false, unread: false, channel: CHANNEL_MESSAGES },
    ],
  });
  const out = mergeWhatsAppDirections({
    messages,
    waDb: {
      prepare() {
        throw new Error('no such table: ZWACHATSESSION');
      },
    },
    contacts: CONTACTS,
    cutoffMacSeconds: 0,
  });
  assert.deepEqual(out.directions, messages.directions);
  assert.deepEqual(out.unmatched, messages.unmatched);
  assert.deepEqual(out.groups, []);
});

// ── Group threads ───────────────────────────────────────────────────────────────────────────────

test('groupTitleFromParticipants names a small group outright', () => {
  const title = groupTitleFromParticipants([
    { name: 'Alice Adams', handle: '+15551110000' },
    { name: 'Bob Stone', handle: '+15552220000' },
  ]);
  assert.equal(title, 'Alice Adams & Bob Stone');
});

test('groupTitleFromParticipants summarizes a large group', () => {
  const people = ['Alice', 'Bob', 'Cara', 'Dan', 'Eve'].map((n) => ({ name: n, handle: null }));
  assert.equal(groupTitleFromParticipants(people), 'Alice, Bob & 3 others');
});

test('groupTitleFromParticipants falls back to handles, then to a generic label', () => {
  // A group of numbers macOS Contacts can't name still needs a non-blank row.
  assert.equal(
    groupTitleFromParticipants([{ name: null, handle: '+15551110000' }, { name: null, handle: '+15552220000' }]),
    '+15551110000 & +15552220000',
  );
  assert.equal(groupTitleFromParticipants([]), 'Group message');
  assert.equal(groupTitleFromParticipants(null), 'Group message');
});

test('groupTitleFromParticipants uses the Contacts resolver for unsaved participants', () => {
  const resolve = (h) => (h === '+15551110000' ? 'Nick Bouchard' : null);
  const title = groupTitleFromParticipants(
    [{ name: null, handle: '+15551110000' }, { name: 'Bob Stone', handle: '+15552220000' }],
    resolve,
  );
  assert.equal(title, 'Nick Bouchard & Bob Stone');
});

test('mergeGroupThreads surfaces ALL recent groups, carrying each one\'s real unread flag', () => {
  // Recent groups behave like 1:1 rows now: a group you've already read still shows up in the inbox
  // (recency-ordered), it just carries unread:false so it doesn't dot and doesn't feed any count.
  const imessage = new Map([
    [1, { chatGuid: 'g1', name: 'Radical Daddies', unread: true, isFromMe: false, macSeconds: 5000, participants: [] }],
    [2, { chatGuid: 'g2', name: 'Mex Fam', unread: false, isFromMe: false, macSeconds: 6000, participants: [] }],
  ]);
  const out = mergeGroupThreads(imessage, null);
  // Both surface; newest-first ordering puts the read Mex Fam ahead of the unread Radical Daddies.
  assert.deepEqual(out.map((g) => g.name), ['Mex Fam', 'Radical Daddies']);
  assert.equal(out.find((g) => g.name === 'Radical Daddies').unread, true);
  assert.equal(out.find((g) => g.name === 'Mex Fam').unread, false);
});

test('mergeGroupThreads counts one row per group, never per message', () => {
  // KIDSTOCK holds 120 unread messages in the live store. Counting messages would put "120" on the
  // Dock for a single group chat — a group is ONE row regardless of how many messages it holds.
  const whatsapp = new Map([
    ['a@g.us', { jid: 'a@g.us', name: 'KIDSTOCK', unread: true, isFromMe: false, macSeconds: 5000, snippet: 'hi' }],
    ['b@g.us', { jid: 'b@g.us', name: 'Casa Simpática', unread: true, isFromMe: false, macSeconds: 4000, snippet: 'ok' }],
  ]);
  const out = mergeGroupThreads(null, whatsapp);
  assert.equal(out.length, 2, 'two groups ⇒ two rows, never one-per-message');
  assert.ok(out.every((g) => g.unread === true));
});

test('mergeGroupThreads merges both sources newest-first and tags each channel', () => {
  const imessage = new Map([
    [1, { chatGuid: 'g1', name: 'Mex Fam', unread: true, isFromMe: false, macSeconds: 1000, participants: [{ name: 'A', handle: null }] }],
  ]);
  const whatsapp = new Map([
    ['x@g.us', { jid: 'x@g.us', name: 'KIDSTOCK', unread: true, isFromMe: false, macSeconds: 9000, snippet: 'hi' }],
  ]);
  const out = mergeGroupThreads(imessage, whatsapp);
  assert.deepEqual(out.map((g) => g.name), ['KIDSTOCK', 'Mex Fam'], 'newest first');
  assert.deepEqual(out.map((g) => g.channel), [CHANNEL_WHATSAPP, CHANNEL_MESSAGES]);
});

test('mergeGroupThreads carries the reply ADDRESS for each channel', () => {
  // Messages replies are addressed by chat GUID; WhatsApp has no addressable id, so the JID is only an
  // identity and the NAME is what a send has to be routed by.
  const imessage = new Map([
    [1, { chatGuid: 'iMessage;+;chat123', name: 'Mex Fam', unread: true, isFromMe: false, macSeconds: 1, participants: [] }],
  ]);
  const whatsapp = new Map([
    ['x@g.us', { jid: 'x@g.us', name: 'KIDSTOCK', unread: true, isFromMe: false, macSeconds: 2, snippet: '' }],
  ]);
  const out = mergeGroupThreads(imessage, whatsapp);
  assert.equal(out.find((g) => g.channel === CHANNEL_MESSAGES).id, 'iMessage;+;chat123');
  assert.equal(out.find((g) => g.channel === CHANNEL_WHATSAPP).id, 'x@g.us');
});

test('mergeGroupThreads flags a DERIVED title so it is never mistaken for the real name', () => {
  // 39 of 44 live iMessage groups have no display_name. Their row title is invented for display and
  // must never be written back anywhere as the group's name.
  const imessage = new Map([
    [1, { chatGuid: 'g1', name: null, unread: true, isFromMe: false, macSeconds: 1, participants: [{ name: 'Alice', handle: null }, { name: 'Bob', handle: null }] }],
    [2, { chatGuid: 'g2', name: 'Mex Fam', unread: true, isFromMe: false, macSeconds: 2, participants: [] }],
  ]);
  const out = mergeGroupThreads(imessage, null);
  const derived = out.find((g) => g.id === 'g1');
  const real = out.find((g) => g.id === 'g2');
  assert.equal(derived.named, false);
  assert.equal(derived.name, 'Alice & Bob');
  assert.equal(real.named, true);
  assert.equal(real.name, 'Mex Fam');
});

test('mergeGroupThreads tolerates both sources being absent', () => {
  assert.deepEqual(mergeGroupThreads(null, null), []);
  assert.deepEqual(mergeGroupThreads(new Map(), new Map()), []);
});
