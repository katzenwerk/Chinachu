'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const CHUNK = 4 * 1024 * 1024;
const TURN = 64 * 1024 * 1024;

// The copy of a file going to another disk is written beside its destination under this name, and gets
// its own name only when it is complete.
const stagePath = target => path.join(path.dirname(target),
  '.chinachu-move-' + createHash('sha256').update(path.basename(target)).digest('hex').slice(0, 16) + '.part');
// One job at a time moves files, so a copy found here was left by an interrupted one.
function dropStages(directory) {
  let names;
  try { names = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const name of names) {
    if (/^\.chinachu-move-[0-9a-f]{16}\.part$/u.test(name)) fs.rmSync(path.join(directory, name), { force: true });
  }
}

// proceed is asked between turns: it waits while a recording needs the disks, and false gives the copy up.
async function copyToStage(source, target, size, { proceed = async () => true, onBytes = () => {} } = {}) {
  const stage = stagePath(target);
  dropStages(path.dirname(target));
  const input = await fs.promises.open(source, 'r');
  let output;
  try {
    const before = await input.stat();
    output = await fs.promises.open(stage, 'wx', before.mode & 0o777);
    const buffer = Buffer.allocUnsafe(CHUNK);
    let copied = 0, turn = 0;
    for (;;) {
      if (turn >= TURN) {
        turn = 0;
        onBytes(copied);
        if (!await proceed()) return null;
      }
      const { bytesRead } = await input.read(buffer, 0, CHUNK, null);
      if (!bytesRead) break;
      for (let at = 0; at < bytesRead;) at += (await output.write(buffer, at, bytesRead - at, null)).bytesWritten;
      copied += bytesRead;
      turn += bytesRead;
    }
    await output.utimes(before.atime, before.mtime);
    await output.sync();
    const stat = await output.stat();
    if (stat.size !== size) throw new Error('コピーしたファイルの大きさが元と違います。');
    onBytes(copied);
    const done = { stage, fingerprint: { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs } };
    await output.close();
    output = null;
    return done;
  } finally {
    await input.close();
    if (output) {
      await output.close().catch(() => {});
      await fs.promises.rm(stage, { force: true });
    }
  }
}

module.exports = { copyToStage, dropStages };
