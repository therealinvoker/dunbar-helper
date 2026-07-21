'use strict';

// The common interface every message source implements.
// Ported from dunbar_helper/sources/base.py.
//
// This is the seam that makes the helper multi-source. The pipeline only ever talks to a
// MessageSource; it does not know or care whether the data came from iMessage, WhatsApp, or
// anything added later. A new source is a drop-in: implement these methods and register the class
// in cli.buildSources.
//
// Contract for subclasses:
//   sourceName: string  -- value written to the CSV `source` column for rows from this source.
//   isAvailable(): boolean
//       True if this source's database exists and is readable on this machine. Never throws; if
//       access is blocked (e.g. missing Full Disk Access) return false.
//   fetchContacts(since: Date): SourceContact[]
//       Aggregated 1:1 contacts with activity at or after `since` (UTC). Implementations MUST:
//         * open their database read-only / immutable so the live store is never locked/mutated;
//         * count only 1:1 conversations (skip group chats);
//         * return UTC Date `lastContacted` values.

class MessageSource {
  constructor() {
    this.sourceName = 'unknown';
  }

  isAvailable() {
    throw new Error('not implemented');
  }

  // eslint-disable-next-line no-unused-vars
  fetchContacts(since) {
    throw new Error('not implemented');
  }
}

module.exports = { MessageSource };
