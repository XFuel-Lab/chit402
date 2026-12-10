/**
 * Test-only injection for one CLI spawn. Not imported by the package.
 * Replaces the bundled issuer-history file and adds one throwaway kid
 * to the default pin so a fixture signed by that kid can be checked.
 */
if (process.env.NODE_ENV !== 'test') {
  throw new Error('pending-cli-preload refuses to run unless NODE_ENV is test');
}
const fs = require('node:fs');
const Module = require('node:module');

const historyFile = process.env.CHIT402_TEST_HISTORY_FILE;
const kid = process.env.CHIT402_TEST_KID;
const readFileSync = fs.readFileSync;

fs.readFileSync = function readReleasedHistory(path, options) {
  if (historyFile && typeof path === 'string' && path.endsWith('issuer-history.snapshot.json')) {
    return readFileSync(historyFile, options);
  }
  return readFileSync(path, options);
};

const requireImpl = Module.prototype.require;
Module.prototype.require = function requireWithTestKid(id) {
  const exported = requireImpl.apply(this, arguments);
  if (kid && typeof id === 'string' && (id === './jws.js' || id.endsWith('/jws.js'))) {
    const pins = exported && exported.DEFAULT_TRUSTED_ISSUER_KIDS;
    if (Array.isArray(pins) && !pins.includes(kid)) pins.push(kid);
  }
  return exported;
};
