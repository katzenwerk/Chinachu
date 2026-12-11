'use strict';

const fs = require('fs');
const { atomicWriteJson } = require('./storage-runtime-state');

// Operator-wide hold for automatic post-processing. Work already running is
// allowed to finish; nothing new starts until released. Persisted so that a
// restart (for example during disk maintenance) does not silently resume work.
function createPostProcessingHold({ file, fsImpl = fs, now = Date.now, log = () => {} }) {
  let since = null;
  try {
    const value = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (value?.version === 1 && value.held === true) since = Number.isFinite(value.since) && value.since > 0 ? value.since : now();
  } catch (error) {
    if (error.code !== 'ENOENT') log('WARNING: post-processing hold state: ' + error.message + ' (treated as held)');
    // An unreadable state must not resume work the user stopped.
    if (error.code !== 'ENOENT') since = now();
  }
  function persist(next) {
    atomicWriteJson(fsImpl, file, next === null ? { version: 1, held: false } : { version: 1, held: true, since: next });
  }
  return {
    held: () => since !== null,
    status: () => ({ postProcessingHoldVersion: 1, held: since !== null, since }),
    // Returns the held duration in ms on release (0 when nothing changed).
    set(held) {
      if (held === (since !== null)) return 0;
      const next = held ? now() : null;
      persist(next);
      const duration = held ? 0 : Math.max(0, now() - since);
      since = next;
      log(held ? 'post-processing hold: on' : 'post-processing hold: off');
      return duration;
    }
  };
}

module.exports = { createPostProcessingHold };
