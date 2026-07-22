'use strict';

// Merge SourceContacts from one or more sources into one Person row per real person.
// Ported from dunbar_helper/pipeline.py.

const { HANDLE_EMAIL, HANDLE_NAME } = require('./models');
const { contactPhotoDataUri } = require('./contacts');
const { nameMatchKey, normalizeEmail, normalizePhone } = require('./utils');

class Accumulator {
  constructor() {
    this.name = '';
    this.phones = new Set();
    this.emails = new Set();
    this.sources = []; // ordered, de-duplicated
    this.messageCount = 0;
    this.lastContacted = null; // Date | null
    this.photo = ''; // data URI from the resolved Contacts record, when it has a likeness
  }

  add(contact, name, photo) {
    if (name && !this.name) {
      this.name = name;
    }
    // First real photo wins (stable). Only a Contacts-resolved handle carries one; message-source /
    // Meta rows pass '' so they never clobber a photo an earlier handle already contributed.
    if (photo && !this.photo) {
      this.photo = photo;
    }
    if (contact.handleType === HANDLE_EMAIL) {
      this.emails.add(normalizeEmail(contact.handle));
    } else if (contact.handleType === HANDLE_NAME) {
      // Name-only (Meta) handle: no phone/email column to fill — the person is keyed by name (or by
      // the resolved contact). The display name is carried via the `name` arg above.
    } else {
      this.phones.add(normalizePhone(contact.handle));
    }
    if (!this.sources.includes(contact.source)) {
      this.sources.push(contact.source);
    }
    this.messageCount += contact.messageCount;
    if (this.lastContacted === null || contact.lastContacted > this.lastContacted) {
      this.lastContacted = contact.lastContacted;
    }
  }
}

/**
 * Collapse handles into people.
 *
 * Two handles merge into one person when Contacts resolves them to the same contact record.
 * Unresolved handles each become their own person (keyed by their normalized handle), so we never
 * wrongly fuse strangers.
 *
 * @param {Array} contacts SourceContact objects.
 * @param {import('./contacts').ContactResolver} resolver
 * @returns {Array} Person objects sorted by messageCount desc (stable for ties).
 */
function mergeContacts(contacts, resolver) {
  const groups = new Map(); // key -> Accumulator (insertion order preserved)

  for (const contact of contacts) {
    const resolved = resolver.resolve(contact.handle, contact.handleType);
    let key;
    let name;
    // Only a Contacts-resolved handle can carry a likeness; unresolved handles get ''. Computed
    // lazily (sips runs once per resolved contact, memoized) so unexported records cost nothing.
    const photo = resolved !== null ? contactPhotoDataUri(resolved) : '';
    if (resolved !== null) {
      key = `contact:${resolved.contactKey}`;
      name = resolved.displayName;
    } else if (contact.handleType === HANDLE_EMAIL) {
      key = `email:${normalizeEmail(contact.handle)}`;
      name = normalizeEmail(contact.handle);
    } else if (contact.handleType === HANDLE_NAME) {
      // Name-only (Meta) handle with no Contacts match: key by normalized name so Instagram +
      // Facebook rows for the same person fold together and stand on their own; they can't fuse
      // with a phone/email person unless the resolver tied the name above.
      key = `name:${nameMatchKey(contact.handle)}`;
      name = contact.handle;
    } else {
      key = `phone:${normalizePhone(contact.handle)}`;
      name = normalizePhone(contact.handle);
    }

    if (!groups.has(key)) groups.set(key, new Accumulator());
    groups.get(key).add(contact, name, photo);
  }

  const people = [];
  for (const acc of groups.values()) {
    const phones = [...acc.phones].sort();
    const emails = [...acc.emails].sort();
    people.push({
      name: acc.name,
      // If a person has several handles of one type, pick a deterministic one (sorted) so output
      // is stable; the other column may stay blank.
      phone: phones.length ? phones[0] : '',
      email: emails.length ? emails[0] : '',
      source: acc.sources.join(','),
      messageCount: acc.messageCount,
      lastContactedAt: acc.lastContacted, // guaranteed set: every acc has >=1 contact
      photo: acc.photo, // '' when the person has no Contacts likeness
    });
  }

  // Most-contacted first -- handy when eyeballing the CSV. Array.sort is stable in Node 18+, so
  // ties preserve insertion order, matching Python's stable sort.
  people.sort((a, b) => b.messageCount - a.messageCount);
  return people;
}

module.exports = { mergeContacts };
