'use strict';

// Shared "types" passed between message sources, contact resolution and CSV output.
// JS has no dataclasses; sources/pipeline emit plain objects with these shapes:
//
//   SourceContact: { handle, handleType, messageCount, lastContacted: Date, source }
//   Person:        { name, phone, email, source, messageCount, lastContactedAt: Date }

// Handle classification used across the whole pipeline.
const HANDLE_PHONE = 'phone';
const HANDLE_EMAIL = 'email';
// Name-only identity: Meta DM archives (Instagram/Facebook) key people by display name, not by
// phone/email. Such handles merge with a phone/email person ONLY when the Contacts resolver ties
// the name to the same record; otherwise they stand alone as their own row.
const HANDLE_NAME = 'name';

module.exports = { HANDLE_PHONE, HANDLE_EMAIL, HANDLE_NAME };
