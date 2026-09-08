'use strict';

// Unit tests for the self-introduced-name detector (pure; node --test, no deps).
//
// The whole point of this module is PRECISION: it must catch the real "-Dan Levitan" self-signature
// that motivated it, while refusing third-party mentions, greetings, and the user's own messages —
// because a wrong name files a stranger under a made-up identity.
//
// Run:  node --test test/selfIntroName.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  detectSelfIntroName,
  detectSelfIntroNameFromThread,
  isPlausibleName,
  cleanName,
} = require('../src/selfIntroName');

const name = (t, opts) => {
  const hit = detectSelfIntroName(t, opts);
  return hit ? hit.name : null;
};

// ── the motivating case ─────────────────────────────────────────────────────────────────────────

test('detects a trailing dash-signature (the +1 206 / Dan Levitan case)', () => {
  assert.equal(name('-Dan Levitan'), 'Dan Levitan');
  assert.equal(name('Any chance Monday morning works for you?\n\n-Dan Levitan'), 'Dan Levitan');
  assert.equal(name('Thanks so much! \u2014 Dan Levitan'), 'Dan Levitan');
  assert.equal(name('see you then -Dan'), 'Dan');
});

// ── first-person openers ────────────────────────────────────────────────────────────────────────

test('detects "it\u2019s / this is / I\u2019m / I am <Name>"', () => {
  assert.equal(name("Hey! It's Dan Levitan from the ski trip"), 'Dan Levitan');
  assert.equal(name('this is Dan'), 'Dan');
  assert.equal(name("I'm Dan Levitan, we met last week"), 'Dan Levitan');
  assert.equal(name('Hi, I am Sarah OBrien'), 'Sarah OBrien');
});

test('detects "my name is <Name>" and "<Name> here"', () => {
  assert.equal(name('My name is Dan Levitan'), 'Dan Levitan');
  assert.equal(name("My name's Dan"), 'Dan');
  assert.equal(name('Dan Levitan here, following up on Sun Valley'), 'Dan Levitan');
  assert.equal(name('Dan here'), 'Dan');
});

test('stops the name at the first lowercase word (no sentence swallowing)', () => {
  assert.equal(name('this is Dan from the school district calling about'), 'Dan');
  assert.equal(name("It's Mary Anne and I wanted to check in"), 'Mary Anne');
});

test('confidence ranks explicit forms above openers', () => {
  assert.equal(detectSelfIntroName('My name is Dan Levitan').confidence, 'high');
  assert.equal(detectSelfIntroName('-Dan Levitan').confidence, 'high');
  assert.equal(detectSelfIntroName("it's Dan").confidence, 'medium');
  assert.equal(detectSelfIntroName('Dan here').confidence, 'medium');
});

// ── precision guards ─────────────────────────────────────────────────────────────────────────────

test('ignores the USER\u2019s own outbound messages', () => {
  assert.equal(name("It's Dan Levitan", { isFromMe: true }), null);
  assert.equal(name('-Ryan', { isFromMe: true }), null);
});

test('does NOT fire on a third-party MENTION (not first-person)', () => {
  assert.equal(name('I talked to Dan Levitan yesterday'), null);
  assert.equal(name('Dan Levitan said he would call you'), null);
  assert.equal(name('can you introduce me to Dan Levitan?'), null);
});

test('rejects greetings, days, and months masquerading as names', () => {
  assert.equal(name('It\u2019s Monday, are we still on?'), null);
  assert.equal(name('this is December already!'), null);
  assert.equal(name('-Thanks'), null);
  assert.equal(name('Hey there'), null);
  assert.equal(name("It's great to hear from you"), null); // "great" is lowercase → no capital name
});

test('rejects all-caps shouting and too-short single tokens', () => {
  assert.equal(name('-OK'), null);
  assert.equal(name('this is ASAP'), null);
  // A one-letter or all-caps initialism as a lone token is not trusted.
  assert.equal(name('-JP'), null);
});

test('a mid-word hyphen never triggers the signature pattern', () => {
  assert.equal(name('this is a well-known issue'), null);
  assert.equal(name('the co-op is closed'), null);
});

test('empty / non-string input is null', () => {
  assert.equal(name(''), null);
  assert.equal(name('   '), null);
  assert.equal(name(null), null);
  assert.equal(name(undefined), null);
});

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

test('cleanName collapses whitespace and strips trailing punctuation', () => {
  assert.equal(cleanName('  Dan   Levitan.  '), 'Dan Levitan');
  assert.equal(cleanName('Dan!'), 'Dan');
});

test('isPlausibleName enforces 1\u20133 titlecase tokens', () => {
  assert.equal(isPlausibleName('Dan Levitan'), true);
  assert.equal(isPlausibleName('Mary Anne Kwan'), true);
  assert.equal(isPlausibleName('Dan Michael James Levitan'), false); // 4 tokens
  assert.equal(isPlausibleName('Monday'), false); // stopword
  assert.equal(isPlausibleName(''), false);
});

// ── thread-level selection ───────────────────────────────────────────────────────────────────────

test('detectSelfIntroNameFromThread prefers HIGH confidence, newest-first on ties', () => {
  const messages = [
    { text: 'Dan here', isFromMe: false }, // medium
    { text: '-Dan Levitan', isFromMe: false }, // high → should win despite being later in the array
    { text: 'thanks!', isFromMe: false },
  ];
  assert.deepEqual(detectSelfIntroNameFromThread(messages), { name: 'Dan Levitan', confidence: 'high' });
});

test('detectSelfIntroNameFromThread skips the user\u2019s own messages and honors reject()', () => {
  const messages = [
    { text: "It's Dan Levitan", isFromMe: false },
    { text: '-Ryan', isFromMe: true }, // mine, ignored
  ];
  // No reject → Dan.
  assert.equal(detectSelfIntroNameFromThread(messages).name, 'Dan Levitan');
  // reject Dan (e.g. it equals an owner/existing name) → nothing left.
  assert.equal(
    detectSelfIntroNameFromThread(messages, { reject: (n) => n === 'Dan Levitan' }),
    null,
  );
});

test('detectSelfIntroNameFromThread returns null for an empty or nameless thread', () => {
  assert.equal(detectSelfIntroNameFromThread([]), null);
  assert.equal(detectSelfIntroNameFromThread([{ text: 'ok sounds good', isFromMe: false }]), null);
});
