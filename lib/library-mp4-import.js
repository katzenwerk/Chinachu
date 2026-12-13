'use strict';

// MP4 files found by the folder import are kept in their own ledger, never in
// recorded.json: they are library items, not broadcast records.
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createFiles } = require('./recorded-maintenance-files');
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

// Paths and file identities already in the library, for the scan to skip.
function libraryPaths(root) {
  const paths = new Set();
  const inodes = new Set();
  for (const row of readLibrary(root)) {
    paths.add(path.resolve(root, row.path));
    if (row.fingerprint?.path) paths.add(row.fingerprint.path);
    if (row.fingerprint) inodes.add(inode(row.fingerprint));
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
    storage: [source.inspection.rootIdentity, source.inspection.mountFingerprint],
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
  const library = readLibrary(root);
  const known = new Set(library.flatMap(row => [row.path, row.fingerprint?.path, inode(row.fingerprint)]).filter(Boolean));
  const saved = [];
  for (const row of rows) {
    const result = results.find(item => item.libraryId === row.id);
    if (known.has(row.path) || known.has(inode(row.fingerprint))) {
      delete result.libraryId;
      result.reason = 'ライブラリに登録済みです。';
      continue;
    }
    known.add(row.path).add(inode(row.fingerprint));
    saved.push(row);
  }
  if (saved.length) store.writeArrayAtomic(libraryFile(root), [...library, ...saved]);
  return { results };
}

module.exports = { extractMp4, reviewMp4, registerMp4Batch, readLibrary, libraryPaths, libraryFile, probeDuration };
