'use strict';

// SELF-INTRODUCED NAME detector (PURE, side-effect-free, unit-tested).
//
// Purpose: an UNSAVED conversation (a number macOS Contacts and WhatsApp can't name) sometimes tells
// you who it is IN the messages — the counterpart signs off "-Dan Levitan", opens with "Hey, it's
// Dan", or says "this is Dan Levitan from the school". This module extracts that self-introduced name
// so the Assistant can SUGGEST adding them as a friend (never auto-creates — the caller confirms).
//
// PRECISION over recall — a wrong name is worse than no name, because it would file a stranger under
// a made-up identity. Two guards make this safe:
//   1. INBOUND ONLY. The caller passes `isFromMe`; a name only counts when the OTHER party wrote it
//      (they are identifying THEMSELVES). "this is Dan" from ME is my name, not theirs.
//   2. FIRST-PERSON / SIGNATURE framing only. We match a small set of high-signal shapes — a trailing
//      dash-signature, and first-person openers ("it's X", "this is X", "I'm X", "my name is X",
//      "X here"). A bare mention of a third party ("talked to Dan Levitan") is NOT first-person and
//      is deliberately ignored.
//
// Everything here is pure string logic; there is no DB, network, or model. The caller (the main
// process) is responsible for scoping to unsaved threads and for suppressing the account owner's own
// name.

// ── name shape ──────────────────────────────────────────────────────────────────────────────────
// A name token: an initial capital (any script) then letters, with internal apostrophes/hyphens/dots
// allowed ("O'Brien", "Jean-Luc", "Jr."). 1–3 tokens — enough for "Dan", "Dan Levitan", "Mary Anne
// Kwan" without swallowing a whole sentence (the trailing tokens stop at the first lowercase word).
const NAME_TOKEN = "\\p{Lu}[\\p{L}'\u2019.-]*";
const NAME = `${NAME_TOKEN}(?:\\s+${NAME_TOKEN}){0,2}`;

// Words that LOOK like a capitalized name at a sentence/greeting start but are not. If the FIRST
// captured token is one of these, the match is rejected. Lower-cased for comparison.
const STOPWORDS = new Set([
  // greetings / fillers
  'hey', 'hi', 'hello', 'hiya', 'yo', 'thanks', 'thank', 'thankyou', 'cheers', 'please', 'sorry',
  'yes', 'yeah', 'yep', 'no', 'nope', 'ok', 'okay', 'sure', 'great', 'good', 'morning', 'afternoon',
  'evening', 'night', 'welcome', 'congrats', 'congratulations', 'lol', 'haha', 'omg', 'well', 'so',
  'just', 'actually', 'btw', 'also', 'and', 'but', 'the', 'this', 'that', 'here', 'there', 'sir',
  'maam', 'madam', 'dear', 'happy', 'love', 'best', 'regards', 'talk', 'call', 'text', 'see',
  // common leading verbs/adverbs that could precede "here" ("Come here", "Click here")
  'come', 'click', 'right', 'left', 'over', 'back', 'look', 'stay', 'get', 'up', 'down', 'out', 'in',
  // days / months (a date is not a name — "It's Monday", "this is December")
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october',
  'november', 'december', 'today', 'tomorrow', 'tonight', 'yesterday',
]);

// ── patterns ────────────────────────────────────────────────────────────────────────────────────
// Each pattern captures the candidate name in group 1. Ordered by confidence; the first that matches
// AND survives validation wins. Flag is `u` ONLY — deliberately NOT `i`: the `i` flag would make the
// NAME class's leading `\p{Lu}` match lowercase letters too, so "this is a well-known issue" would
// capture "a well-known issue". Trigger words therefore encode their own optional-capital first letter
// (e.g. `[Ii]t`), while the NAME stays strictly Titlecase.

// "My name is Dan Levitan" — the most explicit; highest confidence.
const RE_MY_NAME_IS = new RegExp(`\\b[Mm]y name(?:['\u2019]s| is)\\s+(${NAME})`, 'u');

// Trailing dash-signature: the message (or its last line) ends with "- Dan Levitan" / "—Dan".
// Anchored to the END so a mid-sentence hyphen ("well-known") can't trigger it.
const RE_SIGNATURE = new RegExp(`[-\u2013\u2014]\\s*(${NAME})\\s*[.!]?\\s*$`, 'u');

// First-person openers: "it's Dan", "this is Dan Levitan", "I'm Dan", "I am Dan".
const RE_INTRO = new RegExp(
  `\\b(?:[Ii]t['\u2019]s|[Ii]t is|[Tt]his is|[Ii]['\u2019]m|[Ii] am)\\s+(${NAME})`,
  'u',
);

// "Dan here" / "Dan Levitan here" — name FIRST, then the word "here". Anchored at start of a line so
// "click here"-style text can't match.
const RE_NAME_HERE = new RegExp(`(?:^|\\n)\\s*(${NAME})\\s+here\\b`, 'u');

const PATTERNS = [
  { re: RE_MY_NAME_IS, confidence: 'high' },
  { re: RE_SIGNATURE, confidence: 'high' },
  { re: RE_INTRO, confidence: 'medium' },
  { re: RE_NAME_HERE, confidence: 'medium' },
];

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

/** Collapse whitespace and strip trailing sentence punctuation from a captured name. */
function cleanName(raw) {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,!?;:]+$/, '')
    .trim();
}

/** True when a cleaned name passes the shape/stopword guards. */
function isPlausibleName(name) {
  if (!name) return false;
  const tokens = name.split(' ');
  if (tokens.length < 1 || tokens.length > 3) return false;
  // First token must not be a greeting/filler/day/month masquerading as a name.
  if (STOPWORDS.has(tokens[0].toLowerCase().replace(/[.'\u2019-]/g, ''))) return false;
  // A single ALL-CAPS token ("OK", "ASAP") is shouting, not a name; but "JP" / "TJ" are too short to
  // trust either. Require the first token to be Titlecase-ish: capital followed by at least one
  // lowercase letter, OR be part of a multi-token name.
  if (tokens.length === 1 && !/\p{Lu}\p{Ll}/u.test(tokens[0])) return false;
  return true;
}

// ── entry point ─────────────────────────────────────────────────────────────────────────────────

/**
 * Detect a self-introduced name in ONE message. Returns `{ name, confidence }` or null.
 * @param {string} text        the message body
 * @param {object} [opts]
 * @param {boolean} [opts.isFromMe]  true when the USER sent this message → always null (they're not
 *                                   introducing the counterpart). Defaults to false (inbound).
 */
function detectSelfIntroName(text, { isFromMe = false } = {}) {
  if (isFromMe) return null;
  const body = typeof text === 'string' ? text : '';
  if (!body.trim()) return null;
  for (const { re, confidence } of PATTERNS) {
    const m = body.match(re);
    if (!m) continue;
    const name = cleanName(m[1]);
    if (isPlausibleName(name)) return { name, confidence };
  }
  return null;
}

/**
 * Pick the best self-introduced name across a thread's inbound messages. `messages` is an array of
 * `{ text, isFromMe }` in ANY order; the NEWEST is preferred on ties (pass newest-first, or set
 * `newestFirst:false` and we sort by an optional `date`). High confidence beats medium; among equal
 * confidence the first encountered (newest-first input) wins. Returns `{ name, confidence }` or null.
 *
 * @param {Array<{text:string,isFromMe?:boolean,date?:number}>} messages
 * @param {object} [opts]
 * @param {(name:string)=>boolean} [opts.reject]  optional predicate to drop a name (e.g. the account
 *                                                owner's own name, or an existing contact name)
 */
function detectSelfIntroNameFromThread(messages, { reject } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const rank = { high: 2, medium: 1 };
  let best = null;
  for (const msg of messages) {
    const hit = detectSelfIntroName(msg && msg.text, { isFromMe: !!(msg && msg.isFromMe) });
    if (!hit) continue;
    if (typeof reject === 'function' && reject(hit.name)) continue;
    if (!best || rank[hit.confidence] > rank[best.confidence]) best = hit;
    if (best.confidence === 'high') break; // can't do better; keep the first (newest) high hit
  }
  return best;
}

module.exports = {
  NAME,
  STOPWORDS,
  cleanName,
  isPlausibleName,
  detectSelfIntroName,
  detectSelfIntroNameFromThread,
};
