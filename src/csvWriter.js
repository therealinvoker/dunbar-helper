'use strict';

// Write Person rows to the exact CSV schema the Dunbar phone app importer depends on.
// Ported from dunbar_helper/csv_writer.py.
//
// Byte-compatibility note: Python's csv module (excel dialect) uses CRLF line endings and
// QUOTE_MINIMAL. We reproduce both so output is byte-identical to the Python tool.

const fs = require('node:fs');

const { isoUtc } = require('./utils');

// The importer in the Dunbar app depends on this header EXACTLY. Do not reorder/rename existing
// columns. New columns are APPENDED at the end (the app maps by header name, so older importers that
// don't know `photo` simply ignore the extra column — forward/backward compatible).
const CSV_HEADER = [
  'name',
  'phone',
  'email',
  'source',
  'message_count',
  'last_contacted_at',
  'photo',
];

/** QUOTE_MINIMAL: quote only fields containing the delimiter, quote char, CR, or LF. */
function csvField(value) {
  const s = String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function csvRow(values) {
  return values.map(csvField).join(',') + '\r\n';
}

/**
 * Write people to outPath; return the number of data rows written.
 * @param {Array} people Person objects.
 * @param {string} outPath
 * @returns {number}
 */
function writeCsv(people, outPath) {
  let out = csvRow(CSV_HEADER);
  let count = 0;
  for (const person of people) {
    out += csvRow([
      person.name,
      person.phone,
      person.email,
      person.source,
      person.messageCount,
      isoUtc(person.lastContactedAt),
      // A `data:image/jpeg;base64,…` URI (contains commas → csvField quotes it) or '' when the
      // person has no Contacts likeness.
      person.photo || '',
    ]);
    count += 1;
  }
  fs.writeFileSync(outPath, out, { encoding: 'utf8' });
  return count;
}

module.exports = { CSV_HEADER, writeCsv, csvField };
