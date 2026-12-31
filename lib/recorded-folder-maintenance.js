'use strict';

const fs = require('node:fs');
const path = require('node:path');
const dlnaTable = require('./dlna-table');
const { createHash } = require('node:crypto');
const store = require('./reservation-store');
const resolver = require('./match-detail-resolver');
const health = require('./storage-health');
const { createFiles, sameFile } = require('./recorded-maintenance-files');
const organizer = require('./recorded-folder-organizer');
const seriesName = require('./recorded-series-name');
const { writeAtomic } = require('./wui-config');
const { readLibrary, libraryFile, thumbnailKey, moveThumbnail, diskOf } = require('./library-mp4-import');
const { copyToStage, dropStages } = require('./file-stage-copy');
const { resolveStorageThresholds, formatStorageGB } = require('./storage-low');

const digestJson = json => createHash('sha256').update(json).digest('hex');
const digest = value => digestJson(JSON.stringify(value));
const conflict = message => Object.assign(new Error(message), { statusCode: 409, publicMessage: message });
function locations(root) {
  return { request: path.join(root, 'data/recorded-folder-request.json'),
    result: path.join(root, 'data/recorded-folder-result.json'),
    pending: path.join(root, 'data/recorded-folder-pending.json'),
    lock: path.join(root, 'data/recorded-file-maintenance') };
}
function readOptional(filename) {
  try { return JSON.parse(fs.readFileSync(filename, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function pendingId(root) {
  const pending = readOptional(locations(root).pending);
  if (!pending) return null;
  if (pending.version !== 1 || typeof pending.id !== 'string' || !pending.id) throw new Error('未完了の振り分け記録が不正です。記録を確認・修復してから再実行してください。');
  return pending.id;
}
// Each file moved or renamed reads the ledgers several times and saves them once. One job keeps what it
// last read or saved, and reads a ledger again only when another process has replaced it since.
function createLedgerCache() {
  const kept = new Map();
  const version = filename => {
    const stat = fs.statSync(filename, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  };
  return {
    readArray(filename) {
      const current = version(filename);
      if (kept.get(filename)?.version !== current) {
        kept.delete(filename);
        const rows = store.readArray(filename);
        if (version(filename) !== current) return rows; // Replaced while reading.
        kept.set(filename, { version: current, rows });
      }
      return kept.get(filename).rows.slice();
    },
    // The caller holds the ledger's lock.
    writeArray(filename, rows) {
      kept.delete(filename);
      store.writeArrayAtomic(filename, rows);
      kept.set(filename, { version: version(filename), rows: rows.slice() });
    }
  };
}
function snapshot(root, { readArray } = store) {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  const recorded = readArray(path.join(root, 'data/recorded.json'));
  const match = readArray(path.join(root, 'data/match.json'));
  const recording = readArray(path.join(root, 'data/recording.json'));
  return { config, recorded, match, recording };
}
function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function persist(filename, value) { writeAtomic(filename, value); syncDirectory(path.dirname(filename)); }
function removePending(filename) { fs.unlinkSync(filename); syncDirectory(path.dirname(filename)); }
function present(filename) {
  try { return fs.lstatSync(filename); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function sameObject(stat, fingerprint) {
  return stat && stat.isFile() && !stat.isSymbolicLink() &&
    stat.dev === fingerprint.dev && stat.ino === fingerprint.ino && stat.size === fingerprint.size && stat.mtimeMs === fingerprint.mtimeMs;
}
function checkRenameDestination(root, data, row, allowExisting = false, byPath) {
  const destination = row.newPath || row.target;
  if (row.action !== 'gather' && path.dirname(row.currentPath || row.source) !== path.dirname(destination) ||
      path.extname(row.currentPath || row.source) !== path.extname(destination)) throw new Error('保存先または拡張子が変わっています。');
  if (!allowExisting && present(destination)) throw new Error('同名のファイルがあります。');
  const recorded = byPath ? byPath.get(destination) || [] : data.recorded;
  if (recorded.some(item => String(item?.id) !== row.id && item?.recorded && path.resolve(root, item.recorded) === destination) ||
      data.recording.some(item => [item?.recorded, item?._operatorFilenameFinalTarget].some(value =>
        typeof value === 'string' && value && path.resolve(root, value) === destination))) {
    throw new Error('変更先のパスを別の録画が使用しています。');
  }
}
function rootState(destination, inspection = health.inspectDestination(destination, { checkCapacity: false })) {
  if (inspection.status !== 'ok') throw new Error('録画先を確認できません: ' + inspection.status + ' / ' + (inspection.detail || ''));
  return { rootIdentity: inspection.rootIdentity, mountFingerprint: inspection.mountFingerprint };
}
function checkDirectory(destination, directory) {
  const base = fs.realpathSync(destination.path);
  const parts = path.relative(destination.path, directory).split(path.sep).filter(Boolean);
  if (parts.some(part => part === '..')) throw new Error('録画先の範囲外です。');
  let current = destination.path;
  const device = fs.statSync(base).dev;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== device) throw new Error('移動先・捜索先のディレクトリを安全に確認できません。');
  }
}
function checkDirectories(destination, source, target, targetDestination = destination) {
  checkDirectory(destination, source);
  if (target !== source) checkDirectory(targetDestination, target);
}
// The recording folders of an operation noted in pending. Only 'gather' may end below another one.
function pendingRoots(files, pending) {
  const find = (rootPath, state) => {
    const destination = files.roots().find(item => item.path === rootPath);
    if (!destination || digest(rootState(destination)) !== digest(state)) throw new Error('録画先・マウントが変わったため復旧できません。');
    return destination;
  };
  const destination = find(pending.rootPath, pending.rootState);
  return { destination, targetDestination: pending.targetRootPath ? find(pending.targetRootPath, pending.targetRootState) : destination };
}
// Going to another disk, the finished copy is another file: it has a fingerprint of its own.
const targetPrint = pending => pending.targetFingerprint || pending.fingerprint;
function linkTarget(pending) {
  fs.linkSync(pending.stage || pending.source, pending.target); // EEXIST must never overwrite another file.
}
function dropStage(pending) { if (pending.stage) fs.rmSync(pending.stage, { force: true }); }
function indexNames(destination, progress) {
  const names = new Map(), queue = [destination.path];
  let visited = 0;
  while (queue.length) {
    const directory = queue.pop();
    checkDirectory(destination, directory);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (++visited > 100000) throw new Error('捜索上限を超えました。台帳整理で対象を絞って確認してください。');
      const filename = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) queue.push(filename);
      else if (entry.isFile()) {
        if (!names.has(entry.name)) names.set(entry.name, []);
        names.get(entry.name).push(filename);
      }
    }
    progress({ phase: '所在確認', visited });
  }
  return names;
}
async function evaluate(root, series, progress) {
  const data = snapshot(root), files = createFiles(root, data.config);
  const lookup = resolver.createRecordedLookup(data.recorded, data.match);
  const destinations = files.roots();
  const byId = new Map((series.entries || []).map(([id, tid, title]) => [id, { tid, title }]));
  const results = [], roots = new Map();
  const originalSignature = digest(data);
  for (const program of data.recorded) {
    if (!program) continue;
    const oldPath = typeof program.recorded === 'string' && program.recorded.trim() ? path.resolve(root, program.recorded) : '';
    const destination = destinations.filter(item => oldPath && (path.dirname(oldPath) === item.path || oldPath.startsWith(item.path + path.sep)))
      .sort((a, b) => b.path.length - a.path.length)[0];
    const row = { id: String(program.id), title: program.fullTitle || program.title || '', oldPath,
      currentPath: oldPath, newPath: null, action: 'none', reason: '', status: 'excluded' };
    results.push(row);
    try {
      const target = files.target(row.id, data, { lookup });
      if (!target.key || target.linked.length > 1 || data.recorded.filter(item => String(item.id) === row.id).length !== 1 ||
          data.recorded.some(item => item !== program && item.recorded && path.resolve(root, item.recorded) === oldPath)) throw new Error('録画と台帳の対応が一意ではありません。');
      if (target.fileMissing || program.fileMissing || program.deleted || program.cleanupState === 'deleted') throw new Error('行方不明・削除済みの録画です。');
      row.status = 'checking';
      if (!destination) throw new Error('登録済み録画先に属する保存パスを確認できません。');
      row.rootPath = destination.path;
      if (!roots.has(destination.path)) {
        const state = rootState(destination);
        const folders = organizer.listExistingFolders(destination.path);
        const entry = { destination, state, folders, names: null, error: null, planned: new Map() };
        roots.set(destination.path, entry);
        if (digest(rootState(destination)) !== digest(state)) throw new Error('確認中にマウントが変わりました。');
      }
      const state = roots.get(destination.path);
      if (state.error) throw new Error(state.error);
      let currentPath = oldPath;
      if (!present(currentPath)) {
        if (!state.names) {
          try { state.names = indexNames(destination, progress); }
          catch (error) { state.error = error.message; throw error; }
        }
        const candidates = (state.names.get(path.basename(oldPath)) || []).filter(filename => path.dirname(filename) !== destination.path);
        if (candidates.length !== 1) throw new Error(candidates.length ? '同名ファイルが複数あります。' : '同じ録画先内にファイルが見つかりません。');
        currentPath = candidates[0];
      }
      if (data.recorded.some(item => item !== program && item.recorded && path.resolve(root, item.recorded) === currentPath)) throw new Error('確認したパスは別録画が使用しています。');
      const source = await files.file(currentPath);
      if (source.destination.path !== destination.path) throw new Error('確認先が別の登録録画先に属しています。');
      row.currentPath = currentPath;
      row.fingerprint = source.fingerprint;
      row.identity = target.identity;
      row.rootPath = destination.path;
      row.rootState = state.state;
      row.destination = { id: destination.id, configuredPath: destination.configuredPath };
      row.status = 'unchanged';
      row.reason = '登録パスと実際の保存先が一致しています。';
      if (currentPath !== oldPath) {
        row.action = 'repair'; row.status = 'ready'; row.newPath = currentPath; row.reason = '同じ録画先内の同名ファイルを一意に確認';
      }
    } catch (error) { row.status = row.status === 'checking' ? 'failed' : 'excluded'; row.reason = error.publicMessage || error.message; }
    progress({ phase: '評価', evaluated: results.length });
  }
  // Repairs are projected once; planned moves never become history for later rows.
  const projected = data.recorded.map(item => {
    const repair = results.find(row => row.status === 'ready' && row.action === 'repair' && row.id === String(item.id));
    return repair ? { ...item, recorded: repair.currentPath } : item.recorded ? { ...item, recorded: path.resolve(root, item.recorded) } : item;
  });
  for (const row of results.filter(item => ['unchanged', 'ready'].includes(item.status))) {
    if (path.dirname(row.currentPath) !== row.rootPath) continue;
    const state = roots.get(row.rootPath);
    const selection = organizer.chooseRecordedFolder({ program: projected.find(item => String(item.id) === row.id),
      sourcePath: row.currentPath, root: row.rootPath, folderNames: state.folders,
      recorded: projected, series: byId.get(row.id), seriesByRecordedId: byId, order: data.config.recordedFolderOrganizeOrder,
      createFolders: data.config.recordedFolderCreateEnabled === true, plannedFolders: state.planned });
    if (!selection) { if (row.action === 'none') { row.status = 'unmatched'; row.reason = '一致候補なし、または最長候補が同率で決定できません。'; } continue; }
    try {
      const planned = selection.create || state.planned.has(selection.folderName);
      checkDirectory(state.destination, planned ? row.rootPath : selection.directoryPath);
      const newPath = path.join(selection.directoryPath, path.basename(row.currentPath));
      if (present(newPath)) throw new Error('移動先に同名ファイルがあります。');
      if (data.recorded.some(item => String(item.id) !== row.id && item.recorded && path.resolve(root, item.recorded) === newPath)) throw new Error('移動先パスが別録画に登録されています。');
      row.action = 'move'; row.status = 'ready'; row.newPath = newPath; row.reason = selection.reason; row.method = selection.method;
      if (planned) row.createFolder = true;
      if (selection.create) { state.folders.push(selection.folderName); state.planned.set(selection.folderName, byId.get(row.id)); }
    } catch (error) { row.status = 'failed'; row.action = 'none'; row.reason = error.message; }
  }
  const claims = new Map();
  for (const row of results.filter(item => item.action !== 'none')) {
    if (!claims.has(row.newPath)) claims.set(row.newPath, []);
    claims.get(row.newPath).push(row);
  }
  for (const rows of claims.values()) if (rows.length > 1) for (const row of rows) {
    row.action = 'none'; row.status = 'failed'; row.reason = '複数の録画が同じ適用先を要求しています。';
  }
  for (const state of roots.values()) {
    try {
      if (state.error) throw new Error(state.error);
      if (digest(rootState(state.destination)) !== digest(state.state)) throw new Error('評価中に録画先が変わりました。もう一度振り分けてください。');
    } catch (error) {
      for (const row of results.filter(item => item.rootPath === state.destination.path)) {
        row.action = 'none'; row.status = 'failed'; row.reason = error.message;
      }
    }
  }
  if (digest(snapshot(root)) !== originalSignature) throw conflict('評価中に設定・台帳が変わりました。もう一度振り分けてください。');
  return { sourceSignature: originalSignature, configSignature: digest(data.config), order: data.config.recordedFolderOrganizeOrder || 'filename', results,
    createdAt: Date.now() };
}
async function evaluateRename(root, entries, { saveMissing = true } = {}) {
  const data = snapshot(root), files = createFiles(root, data.config);
  if (!seriesName.validFormat(data.config.seriesRenameFormat)) throw conflict('シリーズ整理時のファイル名形式が不正です。');
  const lookup = resolver.createRecordedLookup(data.recorded, data.match);
  const byPath = new Map();
  let invalidRecordedPath = false;
  for (const item of data.recorded) {
    if (typeof item?.recorded !== 'string') {
      if (item?.recorded) invalidRecordedPath = true;
      continue;
    }
    const filename = path.resolve(root, item.recorded);
    if (!byPath.has(filename)) byPath.set(filename, []);
    byPath.get(filename).push(item);
  }
  const roots = new Map();
  const results = [];
  const missing = [];
  for (const entry of entries.filter(item => item.kind !== 'mp4')) {
    const row = { id: entry.id, action: 'none', status: 'excluded' };
    let target;
    results.push(row);
    try {
      target = files.target(entry.id, data, { lookup });
      const program = target.program;
      row.oldPath = target.registeredPath;
      if (target.key !== entry.key || target.linked.length > 1 || target.fileMissing ||
          target.recordedEntry.fileMissing ||
          program.deleted || program.cleanupState === 'deleted' ||
          byPath.get(target.registeredPath).some(item => item !== target.recordedEntry)) {
        throw new Error('現存する録画とシリーズの対応を一意に確認できません。');
      }
      const { destination, fingerprint, inspection } = await files.file(target.registeredPath);
      const name = seriesName.nameFor(program, entry, target.registeredPath, data.config);
      if (!name) throw new Error('有効なファイル名を生成できません。');
      if (name === path.basename(target.registeredPath)) {
        row.status = 'unchanged';
        continue;
      }
      const newPath = path.join(path.dirname(target.registeredPath), name);
      Object.assign(row, { newPath, currentPath: target.registeredPath });
      checkRenameDestination(root, data, row, false, invalidRecordedPath ? null : byPath);
      if (!roots.has(destination.path)) roots.set(destination.path, rootState(destination, inspection));
      Object.assign(row, { action: 'rename', status: 'ready', entry, identity: target.identity, fingerprint,
        rootPath: destination.path, rootState: roots.get(destination.path) });
    } catch (error) {
      noteFailure(row, error, '録画ファイルが見つかりません。');
      if (row.status === 'missing') missing.push({ id: target.id, identity: target.identity, registeredPath: target.registeredPath });
    }
  }
  const claimRenames = () => {
    const claims = new Map();
    for (const row of results.filter(item => item.action === 'rename')) {
      if (!claims.has(row.newPath)) claims.set(row.newPath, []);
      claims.get(row.newPath).push(row);
    }
    for (const rows of claims.values()) if (rows.length > 1) for (const row of rows) {
      Object.assign(row, { action: 'none', status: 'excluded', reason: '複数のファイルの改名先が同じです。' });
    }
  };
  claimRenames();
  const mp4Entries = entries.filter(item => item.kind === 'mp4');
  if (mp4Entries.length) {
    await evaluateMp4Renames(root, data, files, mp4Entries, results, roots, byPath);
    claimRenames();
  }
  if (missing.length && saveMissing) {
    // The preview is shown even when they cannot be noted now; the next check does it.
    const saved = new Set(await files.saveMissing(missing).catch(() => []));
    for (const row of results) {
      if (row.status === 'missing' && saved.has(row.id)) row.reason = '録画ファイルが見つからないため、行方不明にしました。';
    }
  }
  return { configSignature: digest(seriesName.captureConfig(data.config)), results };
}
function noteFailure(row, error, missingReason) {
  if (error.code === 'ENOENT') row.status = 'missing';
  row.reason = error.publicMessage || (error.code === 'ENOENT' ? missingReason : error.message);
}
const stemOf = filename => path.basename(filename, path.extname(filename));
// An MP4 named after a TS recording keeps that name, so it follows the recording's rename and
// stays where it is when the recording does. A recording whose file is gone has no say.
function mp4Sibling(root, data, results, libraryRow) {
  const base = stemOf(libraryRow.path), tail = libraryRow.name?.splitTail;
  const own = tail && base.endsWith(tail) ? base.slice(0, -tail.length) : base;
  const gone = item => item.fileMissing || results.some(row => row.kind !== 'mp4' && row.id === String(item.id) && row.status === 'missing') ||
    data.match.some(row => row?.fileMissing && String(row.fileMissing.recordedId) === String(item.id));
  const recorded = data.recorded.filter(item => typeof item?.recorded === 'string' && stemOf(item.recorded) === own && !gone(item));
  if (!recorded.length) return null;
  if (recorded.length > 1) throw new Error('同じ名前の録画（TS）が複数あるため、改名しません。');
  const ts = results.find(row => row.kind !== 'mp4' && row.id === String(recorded[0].id));
  if (!ts || !['ready', 'unchanged'].includes(ts.status)) throw new Error('同じ名前の録画（TS）を改名しないため、MP4もそのままにします。');
  const target = ts.status === 'ready' ? ts.newPath : path.resolve(root, recorded[0].recorded);
  return { id: ts.id, path: target, stem: stemOf(target), tail: own === base ? '' : tail };
}
function mp4Name(libraryRow, entry, sibling, config) {
  const extension = path.extname(libraryRow.path);
  if (!sibling) return seriesName.nameForMp4(libraryRow, entry, libraryRow.path, config);
  const name = sibling.stem + sibling.tail + extension;
  if (Buffer.byteLength(name) > 255) throw new Error('ファイル名が拡張子込みで255バイトを超えるため、改名しません。');
  return name;
}
function checkMp4Destination(root, data, library, row, allowExisting = false) {
  const source = row.currentPath || row.source, destination = row.newPath || row.target;
  if (row.action !== 'gather' && path.dirname(source) !== path.dirname(destination) ||
      path.extname(source) !== path.extname(destination)) throw new Error('保存先または拡張子が変わっています。');
  if (!allowExisting && present(destination)) throw new Error('同名のファイルがあります。');
  if (library.some(item => item.id !== row.id && path.resolve(root, item.path) === destination)) throw new Error('変更先のパスを別のMP4が使用しています。');
  if (data.recorded.some(item => typeof item?.recorded === 'string' && path.resolve(root, item.recorded) === destination) ||
      data.recording.some(item => [item?.recorded, item?._operatorFilenameFinalTarget].some(value =>
        typeof value === 'string' && value && path.resolve(root, value) === destination))) {
    throw new Error('変更先のパスを録画が使用しています。');
  }
}
async function evaluateMp4Renames(root, data, files, entries, results, roots) {
  const library = readLibrary(root);
  const byId = new Map(library.map(item => [item.id, item]));
  for (const entry of entries) {
    const row = { id: entry.id, kind: 'mp4', action: 'none', status: 'excluded' };
    results.push(row);
    try {
      const libraryRow = byId.get(entry.id);
      if (!libraryRow || !path.isAbsolute(libraryRow.path)) throw new Error('ライブラリの登録を確認できません。');
      row.oldPath = libraryRow.path;
      const { destination, fingerprint, inspection } = await files.file(libraryRow.path, { mp4: true });
      const sibling = mp4Sibling(root, data, results, libraryRow);
      const name = mp4Name(libraryRow, entry, sibling, data.config);
      if (!name) throw new Error('有効なファイル名を生成できません。');
      if (name === path.basename(libraryRow.path)) {
        row.status = 'unchanged';
        continue;
      }
      Object.assign(row, { newPath: path.join(path.dirname(libraryRow.path), name), currentPath: libraryRow.path });
      checkMp4Destination(root, data, library, row);
      if (!roots.has(destination.path)) roots.set(destination.path, rootState(destination, inspection));
      Object.assign(row, { action: 'rename', status: 'ready', entry, identity: digest(libraryRow), fingerprint, sibling,
        rootPath: destination.path, rootState: roots.get(destination.path) });
    } catch (error) { noteFailure(row, error, 'MP4ファイルが見つかりません。'); }
  }
}
async function applyMp4(root, row, configSignature, ledgers, copy) {
  const data = snapshot(root, ledgers), files = createFiles(root, data.config);
  const gather = row.action === 'gather';
  if (configDigest(row.action, data.config) !== configSignature) throw new Error('適用中に設定が変更されました。もう一度確認してください。');
  const before = readLibrary(root).find(item => item.id === row.id);
  if (!before || digest(before) !== row.identity) throw new Error('評価後にライブラリの登録が変わりました。');
  if (gather) {
    // The name stays the same.
  } else if (row.sibling) {
    const ts = data.recorded.find(item => String(item?.id) === row.sibling.id);
    if (typeof ts?.recorded !== 'string' || path.resolve(root, ts.recorded) !== row.sibling.path) {
      throw new Error('同じ名前の録画（TS）の改名が済んでいないため、MP4は改名しません。');
    }
  } else if (seriesName.nameForMp4(before, row.entry, before.path, data.config) !== path.basename(row.newPath)) {
    throw new Error('評価後にファイル名の生成条件が変わりました。');
  }
  checkMp4Destination(root, data, readLibrary(root), row);
  const verified = await files.file(row.currentPath, { mp4: true });
  if (!sameFile(verified.fingerprint, row.fingerprint)) throw new Error('評価後にファイルが変更されました。');
  const moved = gather ? await prepareGather(files, data.config, row, copy) : {};
  if (moved === null) return null;
  const realTarget = path.join(fs.realpathSync(path.dirname(row.newPath)), path.basename(row.newPath));
  const after = { ...before, path: row.newPath, ...(before.fingerprint ? { fingerprint: { ...before.fingerprint, ...moved.targetFingerprint, path: realTarget } } : {}) };
  if (gather) {
    const { inspection } = files.checkedRoot(row.newPath);
    const disk = diskOf(inspection);
    after.storage = [inspection.rootIdentity, inspection.mountFingerprint];
    if (disk) after.disk = disk; else delete after.disk;
  }
  const pending = { version: 1, kind: 'mp4', id: row.id, title: row.entry?.title || row.title, source: row.currentPath, target: row.newPath,
    rootPath: row.rootPath, rootState: row.rootState, fingerprint: row.fingerprint, action: row.action, before, after, ...moved };
  await store.withLockAsync(libraryFile(root), () => {
    const latest = readLibrary(root).find(item => item.id === row.id);
    if (!latest || digest(latest) !== digest(before)) throw new Error('作業記録の保存前にライブラリの登録が変わりました。');
    if (!sameObject(present(row.currentPath), row.fingerprint)) throw new Error('作業記録の保存前にファイルが変わりました。');
    checkMp4Destination(root, snapshot(root, ledgers), readLibrary(root), row);
    persist(locations(root).pending, pending);
  }, lockWait(row));
  if (dlnaTable.enabled(data.config)) {
    try { dlnaTable.willRename(root, row.currentPath, row.newPath, thumbnailKey(after)); } catch (_) { /* Never block the rename. */ }
  }
  return finishMp4Pending(root, pending, ledgers);
}
async function finishMp4Pending(root, pending, ledgers) {
  return store.withLockAsync(libraryFile(root), () => {
    const current = snapshot(root, ledgers);
    const { destination, targetDestination } = pendingRoots(createFiles(root, current.config), pending);
    const sourceDir = path.dirname(pending.source), targetDir = path.dirname(pending.target);
    checkDirectories(destination, sourceDir, targetDir, targetDestination);
    const sourceStat = present(pending.source), targetStat = present(pending.target);
    if (sourceStat && !sameObject(sourceStat, pending.fingerprint) || targetStat && !sameObject(targetStat, targetPrint(pending)) || !sourceStat && !targetStat) throw new Error('適用直前にファイルが変わりました。');
    const library = readLibrary(root);
    checkMp4Destination(root, current, library, pending, Boolean(targetStat));
    const index = library.findIndex(item => item.id === pending.id);
    const hash = index < 0 ? null : digest(library[index]);
    if (hash !== digest(pending.before) && hash !== digest(pending.after)) throw new Error('対象のライブラリ登録が変わっているため復旧できません。');
    moveThumbnail(root, pending.before, pending.after);
    if (!targetStat) linkTarget(pending);
    checkDirectory(targetDestination, targetDir);
    if (!sameObject(present(pending.target), targetPrint(pending))) throw new Error('移動先の実体が変わりました。');
    syncDirectory(targetDir);
    library[index] = pending.after;
    store.writeArrayAtomic(libraryFile(root), library);
    syncDirectory(path.join(root, 'data'));
    checkDirectories(destination, sourceDir, targetDir, targetDestination);
    const latestSource = present(pending.source);
    if ((latestSource && !sameObject(latestSource, pending.fingerprint)) ||
        !sameObject(present(pending.target), targetPrint(pending))) throw new Error('元リンクを安全に解除できません。');
    if (latestSource) fs.unlinkSync(pending.source);
    syncDirectory(sourceDir);
    dropStage(pending);
    removePending(locations(root).pending);
    return { id: pending.id, kind: 'mp4', title: pending.title, oldPath: pending.before.path, currentPath: pending.source,
      newPath: pending.target, action: pending.action, status: 'complete',
      reason: pending.action === 'gather' ? '移動・ライブラリ更新完了' : '改名・ライブラリ更新完了' };
  }, lockWait(pending));
}
function mp4PendingUntouched(root, pending) {
  const row = readLibrary(root).find(item => item.id === pending.id);
  return row && digest(row) === digest(pending.before) && sameObject(present(pending.source), pending.fingerprint) &&
    !sameObject(present(pending.target), targetPrint(pending));
}
function updateAnalysis(result, source, row, realTarget) {
  const { action, newPath, fingerprint, targetFingerprint } = row;
  const verified = action !== 'repair', preserve = ['rename', 'gather'].includes(action);
  if (result?.savedTsAnalysis?.file) {
    if (verified && [source, fingerprint.path].includes(result.savedTsAnalysis.file.path) &&
        ['dev', 'ino', 'size', 'mtimeMs'].every(key => result.savedTsAnalysis.file[key] === fingerprint[key])) Object.assign(result.savedTsAnalysis.file, targetFingerprint, { path: realTarget() });
    else if (!preserve) result.savedTsAnalysis = null;
  }
  if (!verified && source !== newPath) {
    if (Object.hasOwn(result, 'savedTsAnalysis')) result.savedTsAnalysis = null;
    if (Object.hasOwn(result, 'recordedDurationSeconds')) result.recordedDurationSeconds = null;
    if (Object.hasOwn(result, 'recordedBroadcastTime')) result.recordedBroadcastTime = null;
  }
  for (const key of preserve ? ['recordingResult', 'recorded', 'program', 'snapshot'] : ['recordingResult', 'recorded', 'program']) {
    if (result[key] && typeof result[key] === 'object') updateAnalysis(result[key], source, row, realTarget);
  }
  return result;
}
function findLegacyMatchAfter(target, item, hash) {
  // Removing a legacy top-level path can expose a different program container.
  // In that case the exact saved version is still evidence for recovery.
  if (typeof item.before?.recorded !== 'string' || Object.hasOwn(item.after, 'recorded') ||
      resolver.matchesRecordedProgram(item.after, target.program)) return null;
  const key = item.after.key;
  let candidate = null;
  for (const [index, row] of target.matches.entries()) {
    if ((key === undefined || typeof key === 'string') && row?.key !== key) continue;
    if (digest(row) !== hash) continue;
    if (candidate) throw new Error('対応するmatchが一意ではありません。');
    candidate = { hash, index };
  }
  return candidate;
}
function pendingMatchUpdates(target, pending) {
  const candidates = target.linkedEntries.map(({ row, index }) => ({ hash: digest(row), index }));
  const verified = new Set();
  const updates = [];
  for (const item of pending.matches) {
    const before = JSON.stringify(item.before), after = JSON.stringify(item.after);
    const afterHash = digestJson(after), beforeHash = before === after ? afterHash : digestJson(before);
    const linked = candidates.find(({ hash }) => hash === beforeHash || hash === afterHash);
    const legacy = findLegacyMatchAfter(target, item, afterHash);
    if (linked && legacy) throw new Error('対応するmatchが一意ではありません。');
    const candidate = linked || legacy;
    if (!candidate) throw new Error('対応するmatchが変更されています。');
    if (verified.has(candidate.index)) throw new Error('対応するmatchが一意ではありません。');
    verified.add(candidate.index);
    if (candidate.hash !== afterHash) updates.push({ index: candidate.index, after: item.after });
  }
  if (candidates.some(({ index }) => !verified.has(index))) throw new Error('match対応の変化により復旧できません。');
  return updates;
}
async function finishPending(root, pending, ledgers = createLedgerCache()) {
  // Acquire both ledger locks before linking or updating. Never restore whole snapshots.
  return store.withLockAsync(path.join(root, 'data/recorded.json'), () => store.withLockAsync(path.join(root, 'data/match.json'), () => {
    const current = snapshot(root, ledgers);
    const files = createFiles(root, current.config);
    const { destination, targetDestination } = pendingRoots(files, pending);
    const sourceDir = path.dirname(pending.source), targetDir = path.dirname(pending.target);
    checkDirectories(destination, sourceDir, targetDir, targetDestination);
    const sourceStat = present(pending.source), targetStat = present(pending.target);
    if (sourceStat && !sameObject(sourceStat, pending.fingerprint) || targetStat && !sameObject(targetStat, targetPrint(pending)) || !sourceStat && !targetStat) throw new Error('適用直前にファイルが変わりました。');
    const target = files.target(pending.id, current, { includeIdentity: false });
    if (['rename', 'gather'].includes(pending.action)) checkRenameDestination(root, current, pending, Boolean(targetStat));
    const index = current.recorded.indexOf(target.recordedEntry);
    const recordedHash = digest(target.recordedEntry);
    if (target.key !== pending.key || recordedHash !== digest(pending.before) && recordedHash !== digest(pending.after)) throw new Error('対象台帳が変更されているため復旧できません。');
    if (current.recorded.some((item, at) => at !== index && item.recorded && [pending.source, pending.target].includes(path.resolve(root, item.recorded)))) throw new Error('別録画と保存パスが競合しています。');
    if (target.fileMissing) throw new Error('行方不明記録のため復旧できません。');
    const matches = pendingMatchUpdates(target, pending);
    if (!targetStat) linkTarget(pending);
    checkDirectory(targetDestination, targetDir);
    if (!sameObject(present(pending.target), targetPrint(pending))) throw new Error('移動先の実体が変わりました。');
    const changesPath = pending.source !== pending.target;
    // Retry directory sync even when the preceding hard link or unlink survived.
    if (changesPath) syncDirectory(targetDir);
    current.recorded[index] = pending.after;
    for (const { index, after } of matches) current.match[index] = after;
    ledgers.writeArray(path.join(root, 'data/recorded.json'), current.recorded);
    if (matches.length) ledgers.writeArray(path.join(root, 'data/match.json'), current.match);
    syncDirectory(path.join(root, 'data'));
    if (changesPath) {
      checkDirectories(destination, sourceDir, targetDir, targetDestination);
      const latestSource = present(pending.source);
      if ((latestSource && !sameObject(latestSource, pending.fingerprint)) ||
          !sameObject(present(pending.target), targetPrint(pending))) throw new Error('元リンクを安全に解除できません。');
      if (latestSource) fs.unlinkSync(pending.source);
      syncDirectory(sourceDir);
    }
    dropStage(pending);
    removePending(locations(root).pending);
    return { id: pending.id, title: pending.before.fullTitle || pending.before.title, oldPath: pending.before.recorded,
      currentPath: pending.source, newPath: pending.target, action: pending.action, status: 'complete',
      reason: pending.action === 'repair' ? '台帳パス修復完了' : pending.action === 'rename' ? '改名・台帳更新完了' : '移動・台帳更新完了' };
  }, lockWait(pending)), lockWait(pending));
}
// Matching holds the ledgers for up to about 35 seconds. A long copy is not thrown away for that.
const lockWait = ({ action }) => ({ timeoutMs: action === 'gather' ? 45000 : 2000 });
const gatherConfig = config => [config.recordedDir, config.recordedStorage, config.recordedDirs];
function configDigest(action, config) {
  return digest(action === 'rename' ? seriesName.captureConfig(config) : action === 'gather' ? gatherConfig(config) : config);
}
// Why a copy of this size does not fit below the folder, keeping the space recordings are to have; or null.
function shortage(config, directory, bytes) {
  const { bavail, bsize } = fs.statfsSync(directory);
  const keepMB = resolveStorageThresholds(config).cleanupThresholdMB;
  return bavail * bsize - bytes >= keepMB * 1024 * 1024 ? null :
    `移動先の空き容量が足りません（空き ${formatStorageGB(bavail * bsize / 1024 / 1024, 1)}、残しておく容量 ${formatStorageGB(keepMB)}）。`;
}
// Makes the folder and, for another disk, the copy. Null when the user or a shutdown stopped it.
async function prepareGather(files, config, row, { proceed, onBytes }) {
  const destination = files.roots().find(item => item.path === row.targetRootPath);
  if (!destination || digest(rootState(destination)) !== digest(row.targetRootState)) throw new Error('移動先の録画先・マウントが変わりました。');
  const directory = path.dirname(row.newPath);
  if (row.createFolder && !present(directory)) {
    fs.mkdirSync(directory);
    syncDirectory(path.dirname(directory));
  }
  checkDirectory(destination, directory);
  const moved = { targetRootPath: row.targetRootPath, targetRootState: row.targetRootState };
  if (fs.statSync(directory).dev === row.fingerprint.dev) return moved;
  const short = shortage(config, directory, row.fingerprint.size);
  if (short) throw new Error(short);
  const copied = await copyToStage(row.currentPath, row.newPath, row.fingerprint.size, { proceed, onBytes });
  if (!copied) return null;
  return { ...moved, stage: copied.stage, targetFingerprint: copied.fingerprint };
}
async function apply(root, plan, progress, beforeRename) {
  if (readOptional(locations(root).pending)) throw conflict('未完了の操作を先に復旧してください。');
  if (plan.sourceSignature && digest(snapshot(root)) !== plan.sourceSignature) throw conflict('設定・台帳が変わりました。もう一度振り分けてください。');
  const results = plan.results.map(row => ({ ...row, status: row.action === 'none' ? row.status : 'unapplied' }));
  const actions = results.filter(item => item.action !== 'none').sort((a, b) => Number(b.action === 'move') - Number(a.action === 'move'));
  let completed = results.filter(item => item.status === 'complete').length;
  let processed = 0;
  const totalBytes = actions.reduce((sum, row) => sum + (row.action === 'gather' ? row.fingerprint.size : 0), 0);
  let bytes = 0;
  const report = (extra = 0) => progress({ phase: '適用', total: actions.length, processed, completed,
    ...(totalBytes ? { bytes: bytes + extra, totalBytes } : {}) });
  const copy = { proceed: beforeRename, onBytes: report };
  const ledgers = createLedgerCache();
  if (beforeRename) report();
  for (const row of actions) {
    if (beforeRename && !await beforeRename()) break;
    processed++;
    try {
      if (row.kind === 'mp4') {
        const applied = await applyMp4(root, row, plan.configSignature, ledgers, copy);
        if (!applied) break;
        Object.assign(row, applied);
        completed++;
        bytes += row.fingerprint.size;
        report();
        continue;
      }
      const data = snapshot(root, ledgers), files = createFiles(root, data.config), target = files.target(row.id, data);
      const rename = row.action === 'rename', gather = row.action === 'gather';
      if (configDigest(row.action, data.config) !== plan.configSignature) throw new Error('適用中に設定が変更されました。もう一度確認してください。');
      if (target.identity !== row.identity) throw new Error('評価後に対象台帳が変更されました。');
      const before = target.recordedEntry;
      if (rename || gather) {
        if (target.fileMissing || before.fileMissing || before.deleted || before.cleanupState === 'deleted') {
          throw new Error('行方不明または削除済みの録画です。');
        }
        if (rename && seriesName.nameFor(target.program, row.entry, row.currentPath, data.config) !== path.basename(row.newPath)) {
          throw new Error('評価後にファイル名の生成条件が変わりました。');
        }
        checkRenameDestination(root, data, row);
      }
      const verified = await files.file(row.currentPath);
      if (!sameFile(verified.fingerprint, row.fingerprint)) throw new Error('評価後にファイルが変更されました。');
      if (!gather && row.createFolder && !present(path.dirname(row.newPath))) {
        fs.mkdirSync(path.dirname(row.newPath));
        syncDirectory(row.rootPath);
      }
      const moved = gather ? await prepareGather(files, data.config, row, copy) : {};
      if (moved === null) break;
      let realPath;
      const realTarget = () => realPath ??= path.join(fs.realpathSync(path.dirname(row.newPath)), path.basename(row.newPath));
      const updatedAnalysis = (value, source) => updateAnalysis(structuredClone(value), source, { ...row, ...moved }, realTarget);
      const after = updatedAnalysis(before, before.recorded);
      after.recorded = row.newPath;
      if (Object.hasOwn(after, 'path')) after.path = row.newPath;
      if (!rename) {
        after.recordedDir = row.destination.configuredPath;
        after.recordedDirId = row.destination.id;
      }
      const matches = target.linked.map(before => ({ before, after: resolver.stripRecordingPaths(updatedAnalysis(before, row.oldPath)) }));
      const pending = { version: 1, id: row.id, key: target.key, source: row.currentPath, target: row.newPath,
        rootPath: row.rootPath, rootState: row.rootState, fingerprint: row.fingerprint,
        action: row.action, before, after, matches, ...moved };
      await store.withLockAsync(path.join(root, 'data/recorded.json'), () => store.withLockAsync(path.join(root, 'data/match.json'), () => {
        const latest = snapshot(root, ledgers);
        const current = files.target(row.id, latest);
        if (current.identity !== row.identity || (rename || gather) && digest(current.recordedEntry) !== digest(before)) {
          throw new Error('作業記録の保存前に対象台帳が変わりました。');
        }
        if (!sameObject(present(row.currentPath), row.fingerprint)) throw new Error('作業記録の保存前にファイルが変わりました。');
        if (rename || gather) checkRenameDestination(root, latest, row);
        persist(locations(root).pending, pending);
      }, lockWait(row)), lockWait(row));
      if (dlnaTable.enabled(data.config)) {
        try { dlnaTable.willRename(root, row.currentPath, row.newPath); } catch (_) { /* Never block the rename. */ }
      }
      Object.assign(row, await finishPending(root, pending, ledgers));
      completed++;
      if (gather) bytes += row.fingerprint.size;
    } catch (error) {
      row.reason = error.publicMessage || error.message;
      if (['rename', 'gather'].includes(row.action)) row.status = 'failed';
      const pending = readOptional(locations(root).pending);
      if (pending?.kind === 'mp4') {
        if (mp4PendingUntouched(root, pending)) { dropStage(pending); removePending(locations(root).pending); }
        else { row.status = 'recovery'; break; }
      } else if (pending) {
        // A failed no-overwrite link (including unsupported hard links) changed no ledger.
        const current = snapshot(root);
        const original = current.recorded.find(item => String(item.id) === pending.id);
        const untouched = ['move', 'rename', 'gather'].includes(pending.action) && original && digest(original) === digest(pending.before) &&
          pending.matches.every(({ before }) => {
            const hash = digest(before), key = before?.key;
            return current.match.some(row => (typeof key !== 'string' || row?.key === key) && digest(row) === hash);
          }) && sameObject(present(pending.source), pending.fingerprint) && !sameObject(present(pending.target), targetPrint(pending));
        if (untouched) { dropStage(pending); removePending(locations(root).pending); }
        else { row.status = 'recovery'; break; }
      } else if (row.action === 'gather') dropStages(path.dirname(row.newPath));
    }
    report();
  }
  return { results, completedAt: Date.now() };
}
async function run(root, series, progress = () => {}) {
  const lock = store.acquire(locations(root).lock);
  try {
    const pending = readOptional(locations(root).pending);
    let recovered = null;
    if (pending) {
      progress({ phase: '未完了処理の確認' });
      recovered = await (pending.kind === 'mp4' ? finishMp4Pending : finishPending)(root, pending);
    }
    if (['rename', 'gather'].includes(pending?.action) || !series) {
      if (!recovered) throw conflict('復旧対象が見つかりません。');
      return { results: [recovered], completedAt: Date.now() };
    }
    const plan = await evaluate(root, series, progress);
    const result = await apply(root, plan, progress);
    if (recovered) {
      const index = result.results.findIndex(row => row.id === recovered.id);
      if (index < 0) result.results.push(recovered);
      else if (result.results[index].status === 'unchanged') result.results[index] = recovered;
    }
    return result;
  } finally { lock.release(); }
}
async function applyRename(root, plan, progress = () => {}, beforeRename) {
  const lock = store.acquire(locations(root).lock);
  try { return await apply(root, plan, progress, beforeRename); }
  finally { lock.release(); }
}
module.exports = { run, evaluateRename, applyRename, checkRenameDestination, checkMp4Destination, rootState, configDigest, shortage, digest, snapshot, locations, readOptional, persist, conflict, pendingId };
