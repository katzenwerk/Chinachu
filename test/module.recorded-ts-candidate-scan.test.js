'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createTsCandidateScan } = require('../lib/recorded-ts-candidate-scan');
const storage = require('../lib/storage-health');
const store = require('../lib/reservation-store');

test('collects TS candidates in bounded turns without reopening directories after a recording starts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-ts-candidates-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'main');
  const flat = path.join(main, 'flat');
  const nested = path.join(main, 'nested');
  const denied = path.join(main, 'denied');
  const blocked = path.join(main, 'blocked');
  const foreign = path.join(main, 'foreign');
  const changedMount = path.join(main, 'changed-mount');
  const separate = path.join(root, 'separate');
  const outside = path.join(root, 'outside');
  const alias = path.join(root, 'alias');
  const missing = path.join(root, 'missing');
  const data = path.join(root, 'data');
  for (const dir of [main, flat, nested, denied, blocked, foreign, changedMount, separate, outside, data]) fs.mkdirSync(dir);
  fs.symlinkSync(main, alias, 'dir');
  fs.symlinkSync(outside, path.join(main, 'external-link'), 'dir');
  fs.symlinkSync(path.join(outside, 'outside.ts'), path.join(main, 'file-link.ts'));
  for (const dir of [nested, denied, blocked, foreign, changedMount, outside]) fs.writeFileSync(path.join(dir, 'outside.ts'), '');
  for (const file of ['recorded.ts', 'ordinary.M2TS', 'movie.mp4']) fs.writeFileSync(path.join(main, file), '');
  fs.writeFileSync(path.join(separate, 'other.ts'), '');
  const flatPaths = Array.from({ length: 1500 }, (_, i) => path.join(flat, `${i}.ts`));
  for (const file of flatPaths) fs.writeFileSync(file, '');
  const expected = [...flatPaths, path.join(nested, 'outside.ts'), path.join(separate, 'other.ts'), path.join(main, 'ordinary.M2TS')];
  const unrelated = Array.from({ length: 4000 }, (_, i) => ({ recorded: path.join(root, 'unrelated', `${i}.ts`) }));
  const recorded = path.join(data, 'recorded.json');
  fs.writeFileSync(recorded, JSON.stringify([{ recorded: './alias/recorded.ts' }, ...unrelated]));

  const mounts = storage.readMountInfo(fs);
  assert.equal(mounts.available, true);
  const hostMount = storage.findMount(mounts.mounts, fs.realpathSync(main));
  const fakeMount = { ...hostMount, mountId: '9999999', mountPoint: foreign };
  t.mock.method(storage, 'readMountInfo', () => ({ ...mounts, mounts: [fakeMount, ...mounts.mounts] }));
  const resolveDescriptor = filename => {
    const [, fd, name] = filename.match(/^\/proc\/self\/fd\/(\d+)(?:\/(.*))?$/) ?? [];
    return fd ? path.join(fs.readlinkSync('/proc/self/fd/' + fd), name ?? '') : filename;
  };
  const attempts = [];
  const opened = [];
  let tsOpens = 0;
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (filename, flags) => {
    const file = resolveDescriptor(filename);
    attempts.push(file);
    if (/\.(ts|m2ts)$/i.test(file)) tsOpens++;
    if (file === denied) throw Object.assign(new Error('branch denied by fixture'), { code: 'EACCES' });
    assert.ok(flags & fs.constants.O_DIRECTORY);
    return open(filename, flags);
  });
  const readFile = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', async (filename, ...args) => {
    const fd = filename.match(/^\/proc\/self\/fdinfo\/(\d+)$/)?.[1];
    const contents = await readFile(filename, ...args);
    return fd && resolveDescriptor('/proc/self/fd/' + fd) === changedMount ? 'mnt_id:\t9999999\n' : contents;
  });
  const checkPath = file => assert.ok(!String(file).startsWith(path.join(root, 'unrelated') + path.sep), 'no path from an unrelated ledger row is consulted');
  for (const method of ['statSync', 'lstatSync', 'realpathSync', 'accessSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (file, ...args) => { checkPath(file); return original(file, ...args); });
  }
  for (const method of ['stat', 'lstat', 'realpath', 'access']) {
    const original = fs.promises[method];
    t.mock.method(fs.promises, method, (file, ...args) => { checkPath(file); return original(file, ...args); });
  }
  const readArray = t.mock.method(store, 'readArray');
  let allowed = false;
  let entriesRead = 0;
  let flatReads = 0;
  const opendir = fs.promises.opendir;
  t.mock.method(fs.promises, 'opendir', async (filename, ...args) => {
    const actualPath = resolveDescriptor(filename);
    opened.push(actualPath);
    const directory = await opendir(filename, ...args);
    const read = directory.read.bind(directory);
    directory.read = async () => {
      entriesRead++;
      const entry = await read();
      if (actualPath === flat && ++flatReads === 5) allowed = false;
      return entry;
    };
    return directory;
  });

  const scan = createTsCandidateScan(root, { recordedDir: './main', recordedDirs: [
    { path: './alias' }, { path: './main/nested' }, { path: './main' }, { path: './separate' },
    { path: './missing' }, { path: './main/blocked', storage: { expectedMount: path.join(root, 'never-mounted') } }
  ] });
  const canRun = () => allowed;
  const candidates = [];
  const failures = [];
  let excluded = 0;
  try {
    assert.equal((await scan.next(canRun)).paused, true);
    assert.deepEqual(attempts, []);
    assert.equal(readArray.mock.callCount(), 0);
    allowed = true;
    let done = false;
    for (let turn = 0; turn < 250 && !done; turn++) {
      const before = entriesRead;
      const chunk = await scan.next(canRun);
      assert.ok(entriesRead - before <= 64);
      assert.ok(chunk.candidates.length <= 64);
      candidates.push(...chunk.candidates);
      failures.push(...chunk.failures);
      excluded += chunk.excluded;
      done = chunk.done;
      if (!chunk.paused) continue;
      assert.equal(flatReads, 5);
      const progress = [entriesRead, attempts.length, opened.length];
      assert.equal((await scan.next(canRun)).paused, true);
      assert.deepEqual([entriesRead, attempts.length, opened.length], progress);
      allowed = true;
    }
    assert.equal(done, true);
    assert.equal(flatReads, flatPaths.length + 1, 'the flat directory resumes on its existing handle');
    assert.deepEqual(candidates.map(candidate => candidate.path).sort(), expected.sort());
    assert.ok(candidates.every(candidate => candidate.folder === path.dirname(candidate.path) && candidate.identity.length === 4));
    assert.deepEqual(opened.sort(), [main, flat, nested, separate].sort());
    assert.ok(!attempts.includes(foreign), 'a known foreign mount is skipped before open');
    assert.ok(attempts.includes(changedMount), 'a new mount is detected before reading entries');
    assert.deepEqual(failures.map(({ path, code }) => [path, code]).sort(), [
      [denied, 'EACCES'], [blocked, 'not-mounted'], [missing, 'missing'], [foreign, 'outside-mount'], [changedMount, 'outside-mount']
    ].sort());
    assert.equal(excluded, 1);
    assert.equal(tsOpens, 0);
    assert.equal(readArray.mock.callCount(), 1);
    assert.deepEqual(readArray.mock.calls[0].arguments, [recorded]);
  } finally {
    await scan.close();
  }
});
