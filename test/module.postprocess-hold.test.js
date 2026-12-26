'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPostProcessingHold } = require('../lib/postprocess-hold');
const recordedThumbnail = require('../lib/recorded-thumbnail');

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-hold-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('post-processing hold survives restarts and an unreadable state', t => {
  // Post-processing hold persists across restarts and reports the held duration on release.
  {
    const file = path.join(temporary(t), 'postprocess-hold.json');
    let now = 1000;
    const hold = createPostProcessingHold({ file, now: () => now });
    assert.deepEqual(hold.status(), { postProcessingHoldVersion: 1, held: false, since: null });
    assert.equal(hold.set(true), 0);
    assert.equal(hold.set(true), 0, 'holding twice keeps the original start');

    now = 61000;
    const restarted = createPostProcessingHold({ file, now: () => now });
    assert.deepEqual(restarted.status(), { postProcessingHoldVersion: 1, held: true, since: 1000 });
    assert.equal(restarted.set(false), 60000);
    assert.equal(createPostProcessingHold({ file }).held(), false);
    assert.equal(restarted.set(false), 0);
  }
  // An unreadable hold state keeps post-processing stopped.
  {
    const file = path.join(temporary(t), 'postprocess-hold.json');
    fs.writeFileSync(file, '{broken');
    const logs = [];
    const hold = createPostProcessingHold({ file, log: message => logs.push(message) });
    assert.equal(hold.held(), true);
    assert.match(logs[0], /treated as held/);
  }
});

test('held thumbnail jobs neither run nor expire, and resume with their age shifted', t => {
  const outputDir = temporary(t);
  let held = true;
  const spawned = [];
  const generator = recordedThumbnail.createGenerator({
    outputDir, maxQueueAgeMs: 50, maxPending: 4,
    isHeld: () => held,
    getRunDelay: () => held ? Infinity : 0,
    probe: async () => 30,
    spawn: () => { spawned.push(true); throw new Error('spawn stub'); }
  });
  t.after(() => generator.stop());
  const input = path.join(outputDir, 'input.ts');
  fs.writeFileSync(input, '');
  assert.equal(generator.enqueue({ id: 'held1', inputPath: input, durationSeconds: 30 }).accepted, true);
  return new Promise(resolve => setTimeout(resolve, 120)).then(() => {
    generator.resume();
    assert.equal(generator.getStatus('held1').status, 'queued', 'the job outlived its queue age while held');
    assert.equal(spawned.length, 0);
    held = false;
    generator.shiftQueued(120);
    generator.resume();
    assert.notEqual(generator.getStatus('held1').reason, 'queue-expired');
  });
});
