'use strict';

// Unit tests for the shared phone helpers (node:test, no third-party deps). Guards the parity the
// desktop importer relies on: normalizePhone / phoneMatchKey must keep every digit of the number,
// drop extensions, and derive the SAME last-10 match key mobile's phoneKey does — so a friend is
// never stored one digit short (the "+1415844053" corruption) or keyed off an extension.
//
// Run:  node --test test/

const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizePhone, phoneMatchKey } = require('../src/utils');

const NANP_VARIANTS = ['+1 415 844 0539', '+14158440539', '(415) 844-0539', '415-844-0539'];

test('normalizePhone keeps the "+" and all digits', () => {
  assert.equal(normalizePhone('+1 (415) 844-0539'), '+14158440539');
});

test('normalizePhone drops a trailing extension instead of merging its digits', () => {
  assert.equal(normalizePhone('+1 415 844 0539 x123'), '+14158440539');
  assert.equal(normalizePhone('+1 415 844 0539 ext. 12'), '+14158440539');
});

test('phoneMatchKey derives one stable key across every NANP variant', () => {
  const keys = new Set(NANP_VARIANTS.map((raw) => phoneMatchKey(raw)));
  assert.deepEqual([...keys], ['4158440539']);
});

test('phoneMatchKey ignores a trailing extension', () => {
  assert.equal(phoneMatchKey('+1 415 844 0539 x123'), '4158440539');
  assert.equal(phoneMatchKey('+14158440539'), '4158440539');
});

test('phoneMatchKey keys "+44" and "0044" forms of the same UK number identically', () => {
  assert.equal(phoneMatchKey('+44 20 7946 0958'), '2079460958');
  assert.equal(phoneMatchKey('0044 20 7946 0958'), '2079460958');
});

test('a corrupt digit-short value keys differently than the correct number', () => {
  assert.equal(phoneMatchKey('+1415844053'), '1415844053');
  assert.equal(phoneMatchKey('+14158440539'), '4158440539');
  assert.notEqual(phoneMatchKey('+1415844053'), phoneMatchKey('+14158440539'));
});
