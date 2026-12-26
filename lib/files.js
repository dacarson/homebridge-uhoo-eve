'use strict';
const fs = require('fs');

/** Read a JSON file; returns null if it is missing or damaged. */
function readJson(path) {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Replace a JSON file in one step, readable only by this user. */
function writeJson(path, value) {
  const tmp = `${path}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, path);
}

module.exports = { readJson, writeJson };
