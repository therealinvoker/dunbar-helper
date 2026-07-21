#!/usr/bin/env node
'use strict';

// Executable entry point so `npx dunbar-app` and `node ./bin/dunbar-app.js` both work.

const { main } = require('../src/cli');

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`Error: ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  });
