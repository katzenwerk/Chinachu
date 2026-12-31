'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const store = require('./reservation-store');
const resolver = require('./match-detail-resolver');
const matching = require('../app-matching');
const { createFiles, sameFile } = require('./recorded-maintenance-files');
const { locations, readOptional } = require('./recorded-folder-maintenance');
const { linuxDeviceId, findMount, parseMountInfo } = require('./storage-health');
const { extractProgram } = require('./ts-program-extractor');
const { readTsBroadcastTime } = require('./ts-broadcast-time');
const { parseMp4Name } = require('./library-mp4-name');

const held = (reason, details = {}) => ({ status: 'held', reason, ...details });
const fileChanged = '録画ファイル・録画先が確認後に変わりました。';
const ledgerChanged = '台帳が確認後に変わりました。再実行してください。';
const failure = error => ({ status: 'failed', reason: error.publicMessage || error.message });

function configAt(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
}

function fileFingerprint(stat, filename) {
  return { path: filename, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
}

function mountTable() {
  try { return fs.readFileSync('/proc/self/mountinfo', 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') return null;
    throw error;
  }
}

function storageIdentity(source) {
  const { rootIdentity, mountFingerprint } = source.inspection;
  return [rootIdentity, mountFingerprint];
}

function remember(map, key, read) {
  if (!map.has(key)) map.set(key, read(key));
  return map.get(key);
}

function inode(stat) {
  return stat ? stat.dev + ':' + stat.ino : null;
}

function statStamp(stat) {
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
}

function ledgerStamp(filename) {
  return statStamp(fs.statSync(filename, { bigint: true }));
}

function readLedger(filename) {
  const stamp = ledgerStamp(filename);
  const rows = store.readArray(filename);
  return { stamp: ledgerStamp(filename) === stamp ? stamp : null, rows };
}

function assertSource(candidate, roots, directories) {
  const { source, rootInode, ctimeMs } = candidate;
  const base = source.destination.path;
  const root = remember(roots, base, filename => {
    const stat = fs.statSync(filename, { bigint: true });
    fs.accessSync(filename, fs.constants.W_OK);
    return inode(stat);
  });
  if (root !== rootInode) throw new Error(fileChanged);
  const components = path.relative(base, path.dirname(source.absolute)).split(path.sep).filter(Boolean);
  let parent = base;
  for (const component of components) {
    parent = path.join(parent, component);
    if (!remember(directories, parent, filename => fs.lstatSync(filename).isDirectory())) throw new Error(fileChanged);
  }
  const stat = fs.lstatSync(source.absolute);
  if (!stat.isFile() || stat.ctimeMs !== ctimeMs || stat.nlink !== source.linkCount ||
      !sameFile(source.fingerprint, fileFingerprint(stat, source.real))) throw new Error(fileChanged);
}

function readImportChannels(root) {
  try {
    return store.readArray(path.join(root, 'data', 'schedule.json')).filter(Boolean)
      .map(({ id, nid, sid, type, channel, hasLogoData }) => ({ id, nid, sid, type, channel, hasLogoData }));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

async function extractTs(root, filename, channels, folderIdentity, mountId) {
  const config = configAt(root);
  const source = await createFiles(root, config).file(path.resolve(filename));
  if (folderIdentity && (path.dirname(source.real) !== folderIdentity[0] ||
      source.inspection.mountFingerprint !== folderIdentity[3])) {
    throw new Error('精査対象の録画フォルダが変更されています。');
  }
  channels ??= readImportChannels(root);
  const fd = fs.openSync(source.real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    if (!sameFile(source.fingerprint, fileFingerprint(before, source.real))) throw new Error('録画ファイルが確認後に変わりました。');
    if (mountId && fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8').match(/^mnt_id:\s*(\d+)$/m)?.[1] !== mountId) {
      throw new Error(fileChanged);
    }
    const program = extractProgram(fd, source.size, config, channels);
    const after = fs.fstatSync(fd);
    if (before.ctimeMs !== after.ctimeMs ||
        !sameFile(source.fingerprint, fileFingerprint(after, source.real))) throw new Error('録画ファイルが抽出中に変わりました。');
    if (!program || program.end > Date.now()) return held('TS内の情報から終了済みの番組を一意に特定できません。');
    return { status: 'ready', path: source.absolute, fingerprint: source.fingerprint, storage: storageIdentity(source), program,
      ...(mountId ? { mountId } : {}) };
  } finally { fs.closeSync(fd); }
}

function readReceipt(receipt) {
  if (receipt?.status !== 'ready') return null;
  const p = receipt.program;
  const key = resolver.makeCanonicalKey(p);
  const parsed = resolver.parseCanonicalKey(key);
  if (!parsed || typeof p.title !== 'string' || !p.title.trim() ||
      typeof p.id !== 'string' || !/^[a-z0-9]+$/.test(p.id) ||
      parsed.start !== p.start || parsed.seconds !== p.seconds || parsed.end !== p.end ||
      p.end > Date.now() || typeof receipt.path !== 'string' || !path.isAbsolute(receipt.path) ||
      !receipt.fingerprint) return null;
  const { id, channel, start, end, seconds, title, fullTitle, detail, description, extra, category, subTitle, episode, flags } = p;
  const measured = Number(receipt.durationSeconds);
  return { key, fields: { ...(measured > 0 ? { recordedDurationSeconds: measured } : {}), programId: id, channel, start, end, seconds, title, fullTitle, detail,
    description, extra, category, subTitle, episode, flags } };
}

function absolutePath(root, value) {
  return typeof value === 'string' && value.trim() ? path.resolve(root, value) : null;
}

function inspectPath(filename) {
  try { return inode(fs.statSync(filename)); }
  catch (error) { return error.code === 'ENOENT' ? null : error; }
}

function addTo(map, key, value) {
  if (key) remember(map, key, () => []).push(value);
}

function indexRecorded(root, items) {
  // Recorded paths and programme keys are ledger values. Only repair candidates need a stat.
  const byKey = new Map();
  const byId = new Map();
  const byPath = new Map();
  for (const row of items) {
    addTo(byKey, resolver.makeCanonicalKey(row), row);
    if (row?.id != null) addTo(byId, String(row.id), row);
    addTo(byPath, absolutePath(root, row?.recorded), row);
  }
  return { byKey, byId, byPath };
}

function indexActive(root, items) {
  const keys = new Set();
  const paths = new Set();
  for (const row of items) {
    keys.add(resolver.makeCanonicalKey(row));
    for (const value of [row?.recorded, row?._operatorFilenameFinalTarget]) {
      const filename = absolutePath(root, value);
      if (filename) paths.add(filename);
    }
  }
  const identities = new Set();
  let uncertain = false;
  for (const filename of paths) {
    const identity = inspectPath(filename);
    if (typeof identity === 'string') identities.add(identity);
    else if (identity !== null) uncertain = true;
  }
  return { keys, paths, identities, uncertain };
}

function indexMatch(items) {
  const byKey = new Map();
  const byId = new Map();
  for (const row of items) {
    const entry = resolver.normalizeMatchEntry(row, { includeAnalysis: false });
    const item = { row, entry };
    for (const key of new Set([row?.key, matching.getMatchEntryKey(row), entry.key])) addTo(byKey, key, item);
    addTo(byId, (entry.recording || entry.fileMissing)?.recordedId, item);
  }
  return { byKey, byId };
}

function classify(root, indexes, key, identity, candidatePaths) {
  const { recording, recorded, match, reserved } = indexes;
  if (recording.keys.has(key) || [...candidatePaths].some(filename => recording.paths.has(filename)) ||
      recording.identities.has(identity)) {
    return held('録画中の番組またはファイルと競合しています。');
  }
  if (recording.uncertain) return held('録画中の保存先を確認できませんでした。再実行してください。');

  const samePathRows = new Set();
  for (const filename of candidatePaths) {
    for (const row of recorded.byPath.get(filename) || []) samePathRows.add(row);
  }
  if (samePathRows.size > 1) return held('同じファイルが複数の録画IDに登録されています。');
  const [current] = samePathRows;
  if (current && current.importSource !== 'ts') return { status: 'skipped', id: current.id };
  if (current && (resolver.makeCanonicalKey(current) !== key || recorded.byId.get(current.id)?.length > 1)) {
    return held('登録済みファイルの番組キーまたは録画IDが競合しています。', { id: current.id });
  }

  const matches = [...new Set([...(match.byKey.get(key) || []), ...(match.byId.get(current?.id) || [])])];
  if (matches.some(({ entry }) => ['MISSED', 'SKIPPED_ONLY'].includes(entry.status))) {
    return held('同じ番組に録画漏れ・スキップの履歴があります。');
  }
  const other = (recorded.byKey.get(key) || []).filter(row => row !== current);
  if (other.length > 0) {
    const filename = absolutePath(root, other[0].recorded);
    if (!current && other.length === 1 && matches.length <= 1 && !resolver.isExplicitDeletion(matches[0]?.row) &&
        !other[0].deleted && other[0].cleanupState !== 'deleted' && filename && inspectPath(filename) === null) {
      return { status: 'repair-candidate', id: other[0].id, recorded: other[0].recorded };
    }
    return held('同じ番組の別の録画ファイルが登録されています。');
  }
  if (matches.length) {
    const [{ entry: match }] = matches;
    if (current && matches.length === 1 && match.key === key && match.importSource === 'ts' &&
        match.recording?.recordedId === current.id) {
      if (match.fileMissing || current.fileMissing || match.deletion?.reason === 'recorded-missing') {
        return { status: 'repair-candidate', id: current.id, recorded: current.recorded };
      }
      if (!match.deletion && match.status === 'RECORDED_UNTRACKED') return { status: 'skipped', id: current.id, current };
    }
    if (!current && matches.length === 1 && (match.fileMissing || match.deletion?.reason === 'recorded-missing')) {
      return { status: 'repair-candidate', id: (match.recording || match.fileMissing)?.recordedId };
    }
    return held('同じ番組に既存のMATCH履歴があります。');
  }
  if (reserved.has(key)) {
    return held('同じ番組の予約または予約履歴があります。');
  }
  if (current?.fileMissing) return { status: 'repair-candidate', id: current.id, recorded: current.recorded };
  return { status: 'ready', current };
}

function batchResult(candidate, row, status, matchPending) {
  return { status, id: row.id, key: candidate.metadata.key, matchPending, recorded: row.recorded,
    fingerprint: candidate.source.fingerprint, recordedDurationSeconds: row.recordedDurationSeconds,
    analysisStatus: row.savedTsAnalysis?.result?.status };
}

function resolveNewCandidates(candidates, results) {
  const byKey = new Map();
  for (const candidate of candidates) {
    addTo(byKey, candidate.metadata.key, candidate);
  }
  const additions = [];
  for (const group of byKey.values()) {
    const first = group[0];
    const identity = inode(first.source.fingerprint);
    if (group.some(candidate => inode(candidate.source.fingerprint) !== identity)) {
      for (const { index } of group) results[index] = held('取り込み候補同士で番組キーまたはファイル実体が競合しています。');
      continue;
    }
    const row = { ...first.metadata.fields, id: first.id ?? 'ts-' + randomUUID(), recorded: first.source.absolute, importSource: 'ts' };
    additions.push({ candidate: first, row, aliases: group.slice(1) });
  }
  return additions;
}

function registrationIndexes(root, recorded, reserves, reserves2, match) {
  const reserved = new Set();
  for (const row of reserves) reserved.add(resolver.makeCanonicalKey(row));
  for (const row of reserves2) {
    reserved.add(resolver.makeCanonicalKey(row));
    reserved.add(row?.key);
  }
  return { recorded: indexRecorded(root, recorded), match: indexMatch(match), reserved };
}

// Files of one broadcast that hold different parts of it, as a split recording does, each stand for their
// own share of its time. The clock of the broadcast tells them apart; a cut may leave a few seconds in both.
const PART_OVERLAP_MS = 10 * 1000;
const overlaps = (a, b) => Math.min(a.end, b.end) - Math.max(a.start, b.start) >
  Math.min(PART_OVERLAP_MS, (a.end - a.start) / 2, (b.end - b.start) / 2);
const knownTime = time => Number.isFinite(time?.start) && Number.isFinite(time?.end) && time.end > time.start;

async function broadcastTime(filename) {
  try {
    const time = await readTsBroadcastTime(filename);
    return knownTime(time) ? time : null;
  } catch { return null; }
}

// Named as a split names its parts: the work from the broadcast, the episode (or "EX") from the file name.
function partProgram(program, filename, time) {
  const name = parseMp4Name(filename);
  const start = Math.round(time.start / 1000) * 1000;
  const seconds = Math.max(1, Math.round((time.end - time.start) / 1000));
  const numbered = typeof name.episode === 'number';
  const known = name.episode !== null;
  return { ...program, id: program.id + 'x' + Math.max(0, Math.round((start - program.start) / 1000)),
    start, end: start + seconds * 1000, seconds, episode: name.episode, subTitle: known ? name.subTitle : '',
    fullTitle: numbered ? program.title + ' #' + String(name.episode).padStart(2, '0') + (name.subTitle ? '「' + name.subTitle + '」' : '') :
      name.fullTitle,
    // The notes of the whole broadcast name every episode, which would place an unnumbered part on one of them.
    detail: known ? program.detail : '', description: known ? program.description : '' };
}

// Review the entire folder before it is divided into small commits. In
// particular, different files for the same event may be far apart in the list.
async function reviewTsFolder(root, receipts) {
  const data = name => store.readArray(path.join(root, 'data', name + '.json'));
  const recorded = data('recorded');
  const indexes = registrationIndexes(root, recorded, data('reserves'), data('reserves2'), data('match'));
  indexes.recording = indexActive(root, data('recording'));
  // The recordings of one broadcast: the whole of it, and the parts that carry its ID with "x" and a number.
  const byBroadcast = new Map();
  for (const row of recorded) {
    const id = String(row?.programId || row?.id || '').replace(/x\d+$/u, '');
    if (id) addTo(byBroadcast, row.channel?.id + '|' + id, row);
  }
  const byKey = new Map();
  const keysByInode = new Map();
  const decisions = receipts.map((receipt, index) => {
    const metadata = readReceipt(receipt);
    if (!metadata) return held(receipt?.reason || '番組を一意に特定できません。');
    const identity = inode(receipt.fingerprint);
    addTo(byKey, metadata.key, { receipt, index, identity });
    remember(keysByInode, identity, () => new Set()).add(metadata.key);
    return null;
  });

  async function reviewParts(files, rows) {
    const times = [];
    for (const row of rows) {
      const filename = absolutePath(root, row.recorded);
      times.push(knownTime(row.recordedBroadcastTime) ? row.recordedBroadcastTime :
        filename && await broadcastTime(filename));
    }
    for (const file of files) file.time = await broadcastTime(file.receipt.path);
    for (const { receipt, index, identity, time } of files) {
      const paths = new Set([receipt.path, receipt.fingerprint.path]);
      if ([...paths].some(filename => indexes.recorded.byPath.has(filename))) decisions[index] = held('既に登録されています。');
      else if (!time || times.some(other => !other) || files.some(other => !other.time)) {
        decisions[index] = held('放送時刻を読めない録画があり、同じ番組のほかの録画と重ならないか確かめられません。');
      } else if (times.some(other => overlaps(time, other))) decisions[index] = held('同じ番組の別の録画ファイルが登録されています。');
      else if (files.some(other => other.index !== index && overlaps(time, other.time))) {
        decisions[index] = held('フォルダ内の候補が番組キーまたはファイル実体で競合しています。');
      } else {
        const program = partProgram(receipt.program, receipt.path, time);
        const result = classify(root, indexes, resolver.makeCanonicalKey(program), identity, paths);
        decisions[index] = result.status === 'ready' ? { status: 'ready', program } : held(result.reason || '既に登録されています。');
      }
    }
  }

  for (const [key, candidates] of byKey) {
    if (candidates.some(({ identity }) => keysByInode.get(identity).size > 1)) {
      for (const { index } of candidates) decisions[index] = held('フォルダ内の候補が番組キーまたはファイル実体で競合しています。');
      continue;
    }
    const files = [...new Map([...candidates].reverse().map(candidate => [candidate.identity, candidate])).values()].reverse();
    for (const candidate of candidates) {
      if (!files.includes(candidate)) decisions[candidate.index] = held('同じ実体の候補が一覧にあります。');
    }
    const { program } = files[0].receipt;
    // Broadcasters use an event ID again on another day.
    const rows = [...new Set([...(indexes.recorded.byKey.get(key) || []),
      ...(byBroadcast.get(program.channel.id + '|' + program.id) || []).filter(row => row.start < program.end && row.end > program.start)])];
    if (files.length === 1) {
      const candidatePaths = new Set(candidates.flatMap(({ receipt }) => [receipt.path, receipt.fingerprint.path]));
      const result = classify(root, indexes, key, files[0].identity, candidatePaths);
      if (!rows.length || result.current || result.id !== undefined) {
        decisions[files[0].index] = result.status === 'ready' && !result.current ? { status: 'ready' } :
          held(result.reason || (result.status === 'repair-candidate' ? '既存録画の所在修復候補です。' : '既に登録されています。'));
        continue;
      }
    }
    await reviewParts(files, rows);
  }
  return decisions;
}

async function registerReceipts(root, receipts, { beforeCommit, retryStale, ids, whole }) {
  root = path.resolve(root);
  const paths = locations(root);
  const ledgers = Object.fromEntries(['recorded', 'reserves', 'reserves2', 'match', 'recording']
    .map(name => [name, path.join(root, 'data', name + '.json')]));
  const results = [];
  const checked = receipts.map((receipt, index) => {
    const metadata = readReceipt(receipt);
    if (!metadata) results[index] = held('番組が確定した抽出結果を指定してください。');
    return { receipt, index, metadata, id: ids?.[index] };
  });
  if (!checked.some(({ metadata }) => metadata)) return { results };

  const config = configAt(root);
  const files = createFiles(root, config);
  const mounts = mountTable();
  const parsedMounts = checked.some(({ receipt }) => receipt?.mountId) ? parseMountInfo(mounts || '') : null;
  const candidates = [];
  for (const candidate of checked) {
    const { receipt, index, metadata } = candidate;
    if (!metadata) continue;
    try {
      const source = await files.file(receipt.path);
      const stat = fs.lstatSync(source.absolute);
      if (!sameFile(receipt.fingerprint, source.fingerprint) ||
          !sameFile(source.fingerprint, fileFingerprint(stat, source.real)) ||
          !stat.isFile() || stat.nlink !== source.linkCount ||
          receipt.storage && JSON.stringify(receipt.storage) !== JSON.stringify(storageIdentity(source))) {
        results[index] = held('録画ファイル・録画先が抽出後に変わりました。');
        continue;
      }
      if (receipt.mountId && findMount(parsedMounts, source.real, linuxDeviceId(stat.dev))?.mountId !== receipt.mountId) {
        results[index] = held(fileChanged);
        continue;
      }
      const rootStat = fs.statSync(source.destination.path, { bigint: true });
      const rootInode = inode(rootStat);
      const rootIdentity = 'linux-dev:' + linuxDeviceId(rootStat.dev) + ':ino:' + rootStat.ino;
      const resolvedRoot = source.inspection.resolvedPath;
      if (rootIdentity !== source.inspection.rootIdentity ||
          path.resolve(resolvedRoot, path.relative(source.destination.path, source.absolute)) !== source.real) {
        results[index] = held(fileChanged);
        continue;
      }
      candidates.push({ ...candidate, source, rootInode, ctimeMs: stat.ctimeMs });
    } catch (error) {
      results[index] = failure(error);
    }
  }
  if (!candidates.length) return { results };

  const stableLedgers = ['recorded', 'reserves', 'reserves2', 'match'];
  const snapshots = stableLedgers.map(name => readLedger(ledgers[name]));
  const [recorded, reserves, reserves2, match] = snapshots.map(snapshot => snapshot.rows);
  const indexes = registrationIndexes(root, recorded, reserves, reserves2, match);
  if (beforeCommit && !await beforeCommit()) return { status: 'deferred' };

  const lock = (filename, callback) => store.withLock(filename, callback, { timeoutMs: 0 });
  const lockPaths = [paths.lock, ...stableLedgers.map(name => ledgers[name])];
  function locked(index) {
    if (index < lockPaths.length) return lock(lockPaths[index], () => locked(index + 1));
    const reason = readOptional(paths.pending) ? '未完了のファイル操作を先に復旧してください。' :
      JSON.stringify(configAt(root)) !== JSON.stringify(config) ? '設定が確認後に変わりました。' :
        stableLedgers.some((name, index) => snapshots[index].stamp !== ledgerStamp(ledgers[name])) ? ledgerChanged : null;
    if (reason) {
      if (retryStale) {
        if (reason === ledgerChanged) return { status: 'deferred' };
        throw new Error(reason);
      }
      for (const { index } of candidates) results[index] = held(reason);
      return { results };
    }

    // Check the prepared ledgers under their locks and read the latest active recordings.
    return lock(ledgers.recording, () => {
      if (mountTable() !== mounts) {
        if (retryStale) throw new Error(fileChanged);
        for (const { index } of candidates) results[index] = held(fileChanged);
        return { results };
      }

      const roots = new Map();
      const directories = new Map();
      const byInode = new Map();
      for (const candidate of candidates) {
        try { assertSource(candidate, roots, directories); }
        catch {
          results[candidate.index] = held(fileChanged);
          continue;
        }
        addTo(byInode, inode(candidate.source.fingerprint), candidate);
      }
      if (!byInode.size) return { results };

      indexes.recording = indexActive(root, store.readArray(ledgers.recording));
      const fresh = [];
      for (const [identity, group] of byInode) {
        const key = group[0].metadata.key;
        if (group.some(candidate => candidate.metadata.key !== key)) {
          for (const { index } of group) results[index] = held('同じファイルに異なる番組キーが指定されています。');
          continue;
        }

        // Only explicit, verified candidates can establish an alias for a registered path.
        const candidatePaths = new Set();
        for (const { source } of group) {
          candidatePaths.add(source.absolute);
          candidatePaths.add(source.real);
        }
        const { current, ...result } = classify(root, indexes, key, identity, candidatePaths);
        for (const candidate of group) {
          const { index } = candidate;
          if (result.status !== 'ready') {
            results[index] = current ? batchResult(candidate, current, result.status, false) : result;
          } else if (current) {
            results[index] = batchResult(candidate, current, 'skipped', true);
          } else {
            fresh.push(candidate);
          }
        }
      }

      const additions = resolveNewCandidates(fresh, results);
      // The parts of one split recording: all of them or none.
      if (whole && additions.length !== receipts.length) return { results: receipts.map((_, index) => results[index] || held('ほかの話を登録できないため見送りました。')) };
      if (additions.length) {
        try {
          store.writeArrayAtomic(ledgers.recorded, [...recorded, ...additions.map(({ row }) => row)]);
        } catch (error) {
          if (retryStale) throw error;
          for (const { candidate, aliases } of additions) {
            for (const { index } of [candidate, ...aliases]) results[index] = failure(error);
          }
          return { results };
        }
      }
      for (const { candidate, row, aliases } of additions) {
        results[candidate.index] = batchResult(candidate, row, 'registered', true);
        for (const { index, metadata } of aliases) results[index] = { status: 'skipped', id: row.id, key: metadata.key };
      }
      return { results };
    });
  }
  // Same lock order as ledger cleanup. Contention unwinds the acquired locks
  // and lets the caller retry without waiting for Operator.
  return locked(0);
}

function registerTsBatch(root, receipts, { beforeCommit, retryStale, ids, whole } = {}) {
  return registerReceipts(root, receipts, { beforeCommit, retryStale, ids, whole });
}

// Reuse the import collision rules, but publish only the IDs owned by this task.
async function reflectTsBatch(root, targets, beforeCommit) {
  const names = ['recorded', 'reserves', 'reserves2', 'match', 'recording'];
  const paths = names.map(name => path.join(root, 'data', name + '.json'));
  const snapshots = paths.map(readLedger);
  const [recorded, reserves, reserves2, match, recording] = snapshots.map(snapshot => snapshot.rows);
  const indexes = registrationIndexes(root, recorded, reserves, reserves2, match);
  indexes.recording = indexActive(root, recording);
  const additions = [];
  const results = targets.map(({ id, key }) => {
    const rows = indexes.recorded.byId.get(id) || [];
    if (!rows.length) return { status: 'missing' };
    const [row] = rows;
    if (rows.length !== 1 || row.importSource !== 'ts' || resolver.makeCanonicalKey(row) !== key ||
        row.deleted || row.cleanupState === 'deleted' || !row.recorded) return held('取り込み済み録画が変更されています。');
    const result = classify(root, indexes, key, null, new Set([absolutePath(root, row.recorded)]));
    if (result.current?.id === id && result.status === 'ready') {
      const entry = matching.buildMatchItem('RECORDED_UNTRACKED', key, row, null, true);
      additions.push(entry);
      // Preserve key uniqueness even if the caller retries a duplicate target.
      addTo(indexes.match.byKey, key, { row: entry, entry: resolver.normalizeMatchEntry(entry) });
      return { status: 'complete' };
    }
    if (result.current?.id === id && result.status === 'skipped') return { status: 'complete' };
    return held(result.reason || '既存のMATCH履歴と競合しています。');
  });
  if (beforeCommit && !await beforeCommit()) return { status: 'deferred' };
  const lockPaths = [locations(root).lock, ...paths];
  function locked(index) {
    if (index < lockPaths.length) return store.withLock(lockPaths[index], () => locked(index + 1), { timeoutMs: 0 });
    if (readOptional(locations(root).pending) || paths.some((file, position) => snapshots[position].stamp !== ledgerStamp(file))) {
      return { status: 'deferred' };
    }
    if (additions.length) store.writeArrayAtomic(paths[3], [...match, ...additions]);
    return { results };
  }
  try { return locked(0); }
  catch (error) {
    if (error.code === 'RESERVATION_LOCK_TIMEOUT') return { status: 'deferred' };
    throw error;
  }
}

module.exports = { extractTs, registerTsBatch, reflectTsBatch, readImportChannels, reviewTsFolder };
