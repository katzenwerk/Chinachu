'use strict';

// MP4 files found by the folder import are kept in their own ledger, never in
// recorded.json: they are library items, not broadcast records.
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createFiles } = require('./recorded-maintenance-files');
const { linuxDeviceId } = require('./storage-health');
const store = require('./reservation-store');
const { saveProgramMetadata } = require('./library-program');
const { parseMp4Name } = require('./library-mp4-name');

const SETTLE_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 60000;

function libraryFile(root) {
  return path.join(root, 'data', 'library-mp4.json');
}

function readLibrary(root) {
  try { return store.readArray(libraryFile(root)).filter(row => row && typeof row.path === 'string'); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function inode(fingerprint) {
  return fingerprint ? fingerprint.dev + ':' + fingerprint.ino : null;
}

function sameFile(a, b) {
  return !!a && !!b && ['path', 'dev', 'ino', 'size', 'mtimeMs'].every(key => a[key] === b[key]);
}

// The file at the registered path now: null when it is gone, undefined when that cannot be told.
function currentStat(root, row) {
  try { return fs.statSync(path.resolve(root, row.path)); }
  catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code) ? null : undefined; }
}

// Which disk this is, whatever it is mounted on: a disk that filled up may be put away
// and another one used in its place. Null when it cannot be told.
function diskOf({ mountSource, filesystemId }) {
  if (!mountSource?.startsWith('/dev/')) return mountSource || null;
  const folder = '/dev/disk/by-uuid';
  // By number first: the system disk can be listed as /dev/root, which does not exist.
  // By name for btrfs, whose files report a number of their own.
  const find = matches => fs.readdirSync(folder).find(uuid => matches(path.join(folder, uuid)));
  try {
    const byNumber = find(link => linuxDeviceId(fs.statSync(link).rdev) === filesystemId);
    if (byNumber) return byNumber;
    const device = fs.realpathSync(mountSource);
    return find(link => fs.realpathSync(link) === device) ?? null;
  } catch { return null; }
}

// The same video by size and time. Inode and device numbers change when a file is
// moved to another disk or a disk is mounted again.
function sameContent(a, b) {
  return !!a && !!b && a.size === b.size && Math.floor(a.mtimeMs / 1000) === Math.floor(b.mtimeMs / 1000);
}

// Notes that the file of an entry is gone, with the others gone from the same folder: they
// usually go together, and each write has the WUI read the library again. Nothing is made
// from an entry noted so until its file is found again.
async function noteMissing(root, row) {
  await store.withLockAsync(libraryFile(root), () => {
    if (renamePending(libraryFile(root))) return;
    const library = readLibrary(root);
    const folder = path.dirname(path.resolve(root, row.path));
    const gone = library.filter(item => !item.fileMissing && path.dirname(path.resolve(root, item.path)) === folder &&
      currentStat(root, item) === null);
    if (!gone.length) return;
    for (const item of gone) item.fileMissing = { checkedAt: Date.now() };
    store.writeArrayAtomic(libraryFile(root), library);
  }, { timeoutMs: 2000 });
}

async function noteFound(root, id) {
  await store.withLockAsync(libraryFile(root), () => {
    if (renamePending(libraryFile(root))) return;
    const library = readLibrary(root);
    const row = library.find(item => item.id === id);
    if (!row?.fileMissing || !currentStat(root, row)) return;
    delete row.fileMissing;
    store.writeArrayAtomic(libraryFile(root), library);
  }, { timeoutMs: 2000 });
}

function thumbnailKey(row) {
  const revision = createHash('sha256').update(JSON.stringify([row.path, row.fingerprint])).digest('hex').slice(0, 16);
  return row.id + '-' + revision;
}

// The thumbnail of an MP4 is named after its path: it follows a renamed or moved file instead of being made again.
function moveThumbnail(root, before, after) {
  const file = row => path.join(root, 'data', 'library-thumbnails', thumbnailKey(row) + '.jpg');
  try { fs.renameSync(file(before), file(after)); }
  catch (_) { /* Made again when it cannot follow. */ }
}

// Paths and file identities already in the library, for the scan to skip. An entry
// whose file is gone holds no identity, so that the file can be found elsewhere.
function libraryPaths(root) {
  const paths = new Set();
  const inodes = new Set();
  for (const row of readLibrary(root)) {
    paths.add(path.resolve(root, row.path));
    if (row.fingerprint?.path) paths.add(row.fingerprint.path);
    const stat = currentStat(root, row);
    if (stat) inodes.add(inode(stat));
    else if (stat === undefined && row.fingerprint) inodes.add(inode(row.fingerprint));
  }
  return { paths, inodes };
}

function probeDuration(filename) {
  return new Promise(resolve => {
    childProcess.execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filename],
      { timeout: PROBE_TIMEOUT_MS }, (error, stdout) => {
        const value = Number.parseFloat(String(stdout || '').trim());
        resolve(!error && Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : null);
      });
  });
}

function held(reason) {
  return { kind: 'mp4', status: 'held', reason };
}

async function extractMp4(root, filename, folderIdentity, { now = Date.now(), probe = probeDuration } = {}) {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  const files = createFiles(root, config);
  const source = await files.file(path.resolve(filename), { mp4: true });
  if (folderIdentity && (path.dirname(source.real) !== folderIdentity[0] ||
      source.inspection.mountFingerprint !== folderIdentity[3])) {
    throw new Error('精査対象の録画フォルダが変更されています。');
  }
  // An encoder may still be writing the file.
  if (now - source.fingerprint.mtimeMs < SETTLE_MS) return held('更新から10分未満のため、書き込み中として保留しました。');
  const durationSeconds = await probe(source.real);
  if (!durationSeconds) return held('MP4を読み取れません（書き込み中または破損の可能性）。');
  const after = await files.file(source.absolute, { mp4: true });
  if (!sameFile(source.fingerprint, after.fingerprint)) return held('MP4が確認中に変わりました。');
  return { kind: 'mp4', status: 'ready', path: source.absolute, fingerprint: source.fingerprint,
    storage: [source.inspection.rootIdentity, source.inspection.mountFingerprint], disk: diskOf(source.inspection),
    durationSeconds, name: parseMp4Name(source.absolute) };
}

function reviewMp4(root, receipts) {
  const { paths, inodes } = libraryPaths(root);
  const seen = new Set();
  return receipts.map(receipt => {
    if (receipt?.status !== 'ready' || !receipt.fingerprint) return { status: 'held', reason: receipt?.reason || 'MP4を確認できません。' };
    const identity = inode(receipt.fingerprint);
    if (paths.has(receipt.path) || paths.has(receipt.fingerprint.path) || inodes.has(identity)) {
      return { status: 'held', reason: 'ライブラリに登録済みです。' };
    }
    if (seen.has(identity)) return { status: 'held', reason: '同じ実体のMP4が一覧にあります。' };
    seen.add(identity);
    return { status: 'ready' };
  });
}

// Broadcast data is optional. A missing or unreadable guide must not block file import.
function readBroadcastData(root, filename) {
  try { return store.readArray(path.join(root, 'data', filename)); }
  catch (error) {
    if (error.code !== 'ENOENT') console.warn('MP4取り込み時に番組情報を読み込めませんでした', filename, error.message);
    return [];
  }
}

async function registerMp4Batch(root, receipts, { beforeCommit, now = Date.now() } = {}) {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  const files = createFiles(root, config);
  const results = [];
  const rows = [];
  for (const receipt of receipts) {
    try {
      if (receipt?.kind !== 'mp4' || receipt.status !== 'ready') throw new Error('確認済みのMP4を指定してください。');
      const current = await files.file(receipt.path, { mp4: true });
      if (!sameFile(current.fingerprint, receipt.fingerprint)) throw new Error('MP4が確認後に変わりました。');
      const row = { id: 'mp4-' + randomUUID(), path: receipt.path, fingerprint: receipt.fingerprint, storage: receipt.storage,
        ...(receipt.disk ? { disk: receipt.disk } : {}),
        durationSeconds: receipt.durationSeconds, name: receipt.name, registeredAt: now,
        ...(current.createdAt ? { createdAt: current.createdAt } : {}) };
      rows.push(row);
      results.push({ library: true, libraryId: row.id, path: row.path });
    } catch (error) {
      results.push({ library: true, reason: String(error.publicMessage || error.message).slice(0, 200) });
    }
  }
  if (!rows.length) return { results };
  if (rows.some(row => row.name?.startMs)) {
    saveProgramMetadata(rows, readBroadcastData(root, 'recorded.json'),
      readBroadcastData(root, 'schedule.json'), readBroadcastData(root, 'match.json'));
  }
  if (beforeCommit && !(await beforeCommit())) return { status: 'deferred' };
  // Read again just before writing: a duplicate found now is held, not doubled.
  // The WUI writes to the same ledger.
  await store.withLockAsync(libraryFile(root), () => {
    const library = readLibrary(root);
    const { paths, inodes } = libraryPaths(root);
    const known = new Set([...paths, ...inodes]);
    const gone = library.filter(row => row.fingerprint && currentStat(root, row) === null);
    let moved = false;
    const saved = [];
    for (const row of rows) {
      const result = results.find(item => item.libraryId === row.id);
      if (known.has(row.path) || known.has(inode(row.fingerprint))) {
        delete result.libraryId;
        result.reason = 'ライブラリに登録済みです。';
        continue;
      }
      known.add(row.path).add(inode(row.fingerprint));
      // A file that only moved keeps its entry, with the work and programme details saved in it.
      const same = gone.filter(item => sameContent(item.fingerprint, row.fingerprint));
      const entry = same.find(item => item.fingerprint.ino === row.fingerprint.ino) ?? (same.length === 1 ? same[0] : null);
      if (entry) {
        gone.splice(gone.indexOf(entry), 1);
        const { id, registeredAt, ...current } = row;
        Object.assign(entry, current);
        delete entry.fileMissing;
        result.libraryId = entry.id;
        moved = true;
        continue;
      }
      saved.push(row);
    }
    if (saved.length || moved) store.writeArrayAtomic(libraryFile(root), [...library, ...saved]);
  });
  return { results };
}

// Brings the library in line with the disk after an import: entries whose file is gone
// are taken out, and a file changed in place is read again. Files are never touched.
async function reconcileLibrary(root, { destinations, probe = probeDuration, now = Date.now(), budgetMs = 60000, beforeCommit } = {}) {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  const files = createFiles(root, config);
  const currentDisk = row => {
    try { return diskOf(files.checkedRoot(path.resolve(root, row.path)).inspection); }
    catch { return null; }
  };
  // Gone only when the disk it was on is the one connected now. Files on a disk that was
  // put away, or that is not known, stay in the library.
  const missing = row => currentStat(root, row) === null && !!row.disk && row.disk === currentDisk(row);
  const inScope = row => !destinations || destinations.some(item => {
    const relative = path.relative(item, path.resolve(root, row.path));
    return relative && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  });
  const removed = new Set();
  const changed = new Map();
  const found = new Set();
  const disks = new Map();
  const deadline = Date.now() + budgetMs;
  for (const row of readLibrary(root)) {
    if (!inScope(row)) continue;
    const stat = currentStat(root, row);
    if (missing(row)) removed.add(row.id);
    if (!stat) continue;
    if (row.fileMissing) found.add(row.id);
    const disk = currentDisk(row);
    if (disk && disk !== row.disk) disks.set(row.id, disk);
    // Read only what changed; the rest of a long list waits for the next import.
    if (!row.fingerprint || sameContent(row.fingerprint, stat) || now - stat.mtimeMs < SETTLE_MS || Date.now() > deadline) continue;
    try {
      const { real, fingerprint } = await files.file(path.resolve(root, row.path), { mp4: true });
      const durationSeconds = await probe(real);
      if (durationSeconds) changed.set(row.id, { fingerprint, durationSeconds });
    } catch { /* Not readable now: left as registered. */ }
  }
  if (removed.size || changed.size || disks.size || found.size) {
    if (beforeCommit && !await beforeCommit()) return { status: 'deferred' };
    await store.withLockAsync(libraryFile(root), () => {
      if (renamePending(libraryFile(root))) { removed.clear(); changed.clear(); return; }
      const rest = [];
      for (const row of readLibrary(root)) {
        if (removed.has(row.id) && missing(row)) continue;
        removed.delete(row.id);
        const current = { ...row, ...(disks.has(row.id) ? { disk: disks.get(row.id) } : {}), ...changed.get(row.id) };
        if (found.has(row.id)) delete current.fileMissing;
        rest.push(current);
      }
      store.writeArrayAtomic(libraryFile(root), rest);
    }, { timeoutMs: 2000 });
  }
  removeUnusedThumbnails(root);
  return { removed: removed.size, updated: changed.size };
}

// Reads the length of one registered MP4 again. The saved identity follows only a file that
// was replaced: its thumbnail belongs to it.
async function refreshDuration(root, id, { probe = probeDuration } = {}) {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  const find = () => {
    const row = readLibrary(root).find(item => item.id === id);
    if (!row) throw new Error('ライブラリに登録されていません。');
    return row;
  };
  const row = find();
  if (currentStat(root, row) === null) throw new Error('MP4ファイルが見つかりません。移動または削除された可能性があります。');
  const { real, fingerprint } = await createFiles(root, config).file(path.resolve(root, row.path), { mp4: true });
  const durationSeconds = await probe(real);
  if (!durationSeconds) throw new Error('MP4を読み取れません（書き込み中または破損の可能性）。');
  await store.withLockAsync(libraryFile(root), () => {
    if (renamePending(libraryFile(root))) throw new Error('MP4のファイル名を変更中です。終わってからもう一度お試しください。');
    const library = readLibrary(root);
    const current = library.find(item => item.id === id);
    if (!current || current.path !== row.path) throw new Error('確認中にライブラリの登録が変わりました。もう一度お試しください。');
    current.durationSeconds = durationSeconds;
    if (!sameContent(current.fingerprint, fingerprint)) current.fingerprint = fingerprint;
    store.writeArrayAtomic(libraryFile(root), library);
  }, { timeoutMs: 2000 });
}

function removeUnusedThumbnails(root) {
  const folder = path.join(root, 'data', 'library-thumbnails');
  let names;
  try { names = fs.readdirSync(folder); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const used = new Set(readLibrary(root).map(row => thumbnailKey(row) + '.jpg'));
  for (const name of names) {
    if (/^mp4-[0-9a-f-]{36}-[0-9a-f]{16}\.jpg$/u.test(name) && !used.has(name)) fs.rmSync(path.join(folder, name), { force: true });
  }
}

// A rename in progress has noted the row as it was and refuses to finish if it changed.
function renamePending(filename) {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(filename), 'recorded-folder-pending.json'), 'utf8'))?.kind === 'mp4';
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Adds what was learnt from TS recordings to the rows it belongs to.
async function saveTsEvidence(filename, evidence) {
  if (!evidence.size) return 0;
  return store.withLockAsync(filename, () => {
    // The renamed ledger is read again, and the rest is saved then.
    if (renamePending(filename)) return 0;
    let changed = 0;
    const library = store.readArray(filename);
    for (const row of library) {
      const fields = evidence.get(row?.id);
      if (fields) { Object.assign(row, fields); changed++; }
    }
    if (changed) store.writeArrayAtomic(filename, library);
    return changed;
  }, { timeoutMs: 2000 });
}

// Takes one MP4 out of the library. The file itself stays where it is.
async function unregisterMp4(root, id) {
  const removed = await store.withLockAsync(libraryFile(root), () => {
    if (renamePending(libraryFile(root))) {
      throw Object.assign(new Error('MP4のファイル名を変更中です。終わってからもう一度お試しください。'), { statusCode: 409, code: 'rename-pending' });
    }
    const library = readLibrary(root);
    const rest = library.filter(row => row.id !== id);
    if (rest.length === library.length) return false;
    store.writeArrayAtomic(libraryFile(root), rest);
    return true;
  }, { timeoutMs: 2000 });
  if (!removed) throw Object.assign(new Error('ライブラリに登録されていません。'), { statusCode: 404, code: 'not-registered' });
  return { status: 'complete' };
}

module.exports = { extractMp4, reviewMp4, registerMp4Batch, readLibrary, libraryPaths, libraryFile, probeDuration, thumbnailKey, moveThumbnail, diskOf, reconcileLibrary, noteMissing, noteFound, refreshDuration, unregisterMp4, saveTsEvidence };
