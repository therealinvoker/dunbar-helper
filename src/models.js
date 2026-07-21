'use strict';

// Shared "types" passed between message sources, contact resolution and CSV output.
// JS has no dataclasses; sources/pipeline emit plain objects with these shapes:
//
//   SourceContact: { handle, handleType, messageCount, lastContacted: Date, source }
//   Person:        { name, phone, email, source, messageCount, lastContactedAt: Date }

// Handle classification used across the whole pipeline.
const HANDLE_PHONE = 'phone';
const HANDLE_EMAIL = 'email';

module.exports = { HANDLE_PHONE, HANDLE_EMAIL };
