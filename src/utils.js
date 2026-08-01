'use strict';

// Pure helpers shared across sources: Mac-absolute-time conversion and handle normalization.
// Ported 1:1 from the original Python dunbar_helper/utils.py.

// Seconds between the Unix epoch (1970-01-01) and the Mac/Cocoa epoch (2001-01-01), both UTC.
const MAC_EPOCH_OFFSET = 978_307_200;

// Any Mac-absolute value larger than this is nanoseconds, not seconds.
// Seconds-since-2001 today is ~8e8; nanoseconds-since-2001 today is ~8e17. 1e11 is a safe split.
const NS_THRESHOLD = 1_000_000_000_000;

/**
 * SQL snippet that converts `col` (Mac absolute time, ns or s) to seconds, defensively handling
 * both modern (nanoseconds) and legacy (seconds) chat.db formats.
 */
function macDateSecondsExpr(col) {
  return `(CASE WHEN ${col} > ${NS_THRESHOLD} THEN ${col} / 1000000000 ELSE ${col} END)`;
}

/** Convert a raw Mac-absolute-time value (ns or s since 2001) to a UTC Date. */
function macAbsoluteToDate(value) {
  const seconds = value > NS_THRESHOLD ? value / 1_000_000_000 : value;
  return new Date((seconds + MAC_EPOCH_OFFSET) * 1000);
}

/** Convert a Date to Mac-absolute *seconds* (for building SQL cutoffs). */
function dateToMacSeconds(date) {
  return date.getTime() / 1000 - MAC_EPOCH_OFFSET;
}

/** Format a Date as ISO 8601 UTC with a trailing Z, e.g. 2025-03-14T00:00:00Z. */
function isoUtc(date) {
  // toISOString() yields e.g. 2025-03-14T00:00:00.000Z; drop the milliseconds to match Python's
  // strftime("%Y-%m-%dT%H:%M:%SZ").
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** True if the handle looks like an email / Apple ID rather than a phone number. */
function isEmail(handle) {
  return handle.includes('@');
}

/**
 * Strip a trailing dialing EXTENSION ("x123", "ext 4", "ext. 12", "extension 9", "#123", ";123") so
 * its digits can't bleed into the number itself — an un-stripped extension lengthens the value and
 * shifts the last-10 match key off the real trailing digits. Mirrors dunbar-app's
 * `stripPhoneExtension` so desktop and mobile derive the same canonical form + match key. Pure.
 */
function stripPhoneExtension(raw) {
  return String(raw).replace(/\s*(?:ext(?:ension)?\.?|x|#|;)\s*\.?\s*\d+\s*$/i, '');
}

/**
 * Normalize a phone number for display/storage: drop any trailing extension, strip spaces &
 * punctuation, keep a leading +. "(555) 123-4567" -> "5551234567"; "+1 555 123 4567" ->
 * "+15551234567". Never truncates the number's own digits.
 */
function normalizePhone(raw) {
  const trimmed = stripPhoneExtension(raw.trim());
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  return hasPlus ? `+${digits}` : digits;
}

/**
 * Stable comparison key for matching the same number across formats. Drops any extension, then uses
 * the last 10 digits (national significant number for NANP and most numbers), so "+15551234567"
 * matches a Contacts entry stored as "(555) 123-4567" — and "+1 555 123 4567 x88" keys identically.
 * Falls back to all digits for short numbers. A KEY for matching only — never a stored phone value.
 */
function phoneMatchKey(raw) {
  const digits = stripPhoneExtension(raw).replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

/** Lowercase + trim an email/Apple ID for consistent matching. */
function normalizeEmail(raw) {
  return raw.trim().toLowerCase();
}

/**
 * Stable comparison key for matching the same person by display name across sources (Meta archives
 * are name-only). Lowercases and strips everything but [a-z0-9] so "José Muñoz" and "Jose Munoz"
 * collapse together — matching the phone's `normName` in meta-import.ts. Returns '' when there's no
 * usable name (never merge on an empty key).
 */
function nameMatchKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

module.exports = {
  MAC_EPOCH_OFFSET,
  NS_THRESHOLD,
  macDateSecondsExpr,
  macAbsoluteToDate,
  dateToMacSeconds,
  isoUtc,
  isEmail,
  normalizePhone,
  phoneMatchKey,
  normalizeEmail,
  nameMatchKey,
};
