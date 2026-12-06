'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createFiles, fail } = require('./recorded-maintenance-files');
const store = require('./reservation-store');

const BATCH_SIZE = 16;
const RETRY_DELAY = 1000;

function folderSelection(roots, destination, subfolder = '') {
  if (!roots.some(item => item.path === destination) || typeof subfolder !== 'string' ||
      path.isAbsolute(subfolder) || subfolder.includes('\0') || subfolder.split('/').includes('..') ||
      Buffer.byteLength(subfolder) > 1024) {
    fail('設定済みの録画先と、その配下の相対フォルダを指定してください。', 'invalid_request');
  }
  return path.resolve(destination, subfolder);
}

function directoryIdentity(folder) {
  return [folder.real, folder.dev, folder.ino, folder.inspection.mountFingerprint];
}

async function checkFolder(root, config, folder, expected) {
  const checked = await createFiles(root, config).directory(folder);
  const identity = directoryIdentity(checked);
  if (expected && JSON.stringify(expected) !== JSON.stringify(identity)) fail('精査対象の録画フォルダが変更されています。');
  return { checked, identity };
}

async function scanFolder(root, config, folder) {
  const started = performance.now();
  const { checked, identity } = await checkFolder(root, config, folder);
  const fd = await fs.promises.open(checked.real, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let entries;
  try {
    const opened = await fd.stat();
    if (opened.dev !== checked.dev || opened.ino !== checked.ino) fail('一覧取得前に録画フォルダが変更されました。');
    entries = await fs.promises.readdir('/proc/self/fd/' + fd.fd, { withFileTypes: true });
  } finally {
    await fd.close();
  }
  const registered = new Set();
  for (const row of store.readArray(path.join(root, 'data', 'recorded.json'))) {
    if (typeof row?.recorded === 'string' && row.recorded) registered.add(path.resolve(root, row.recorded));
  }
  const paths = [];
  let excluded = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(ts|m2ts)$/i.test(entry.name)) continue;
    const filename = path.join(checked.absolute, entry.name);
    if (registered.has(filename) || registered.has(path.join(checked.real, entry.name))) excluded++;
    else paths.push(filename);
  }
  paths.sort();
  return { paths, excluded, identity, elapsedMs: performance.now() - started };
}

function matchIdentity(id, key) {
  return JSON.stringify([id, key]);
}

function importedMatchKeys(rows) {
  return new Set(rows.filter(row => row?.importSource === 'ts' && !row.deletion)
    .map(row => matchIdentity(row.recording?.recordedId, row.key)));
}

function createFolderImport(options) {
  const journal = path.join(options.root, 'data', 'ts-folder-import.jsonl');
  let job = null;
  let loadError = null;
  let pending = Promise.resolve();
  let changing = false;
  let loaded = false;
  let pausedForRequest = false;
  let waiting = false;
  let matchRequested = false;
  let probing = false;
  let retryAt = 0;
  let readChannels;

  function apply(event) {
    switch (event.type) {
      case 'start':
        job = { id: event.id, folder: event.folder, phase: 'scan', paused: false,
          receipts: [], eligible: [], registrations: [], pendingMatch: new Set(), probes: [], reasons: new Map() };
        pausedForRequest = false;
        waiting = false;
        matchRequested = false;
        probing = false;
        retryAt = 0;
        readChannels = undefined;
        break;
      case 'scan':
        job.manifest = event.manifest;
        job.phase = event.manifest.paths.length ? 'inspect' : 'complete';
        break;
      case 'inspect':
        job.receipts.push(event.receipt);
        if (job.receipts.length === job.manifest.paths.length) job.phase = 'review';
        break;
      case 'review':
        for (const [index, decision] of event.decisions.entries()) {
          if (decision.status === 'ready') job.eligible.push(index);
          else addReason(decision.reason);
        }
        job.phase = job.eligible.length ? 'approval' : 'complete';
        break;
      case 'approve':
        job.phase = 'register';
        break;
      case 'register':
        rememberPendingMatch(event.results);
        for (const result of event.results) {
          job.registrations.push(result);
          if (!result.recorded || !result.fingerprint) addReason(result.reason || '既存録画との照合により登録を見送りました。');
        }
        if (job.registrations.length === job.eligible.length) {
          job.targets = job.registrations.filter(result => result.recorded && result.fingerprint);
          job.phase = job.targets.length ? 'match' : 'complete';
        }
        break;
      case 'match':
        job.pendingMatch.clear();
        job.probePlan = job.targets.map((_target, index) => index);
        job.probeCursor = 0;
        job.phase = 'probe';
        break;
      case 'retry-probes':
        job.probePlan = job.probes.flatMap((result, index) => result === 'retryable' ? [index] : []);
        job.probeCursor = 0;
        job.phase = 'probe';
        break;
      case 'probe':
        job.probes[job.probePlan[job.probeCursor]] = event.result;
        job.probeCursor++;
        if (job.probeCursor === job.probePlan.length) job.phase = 'complete';
        break;
      case 'pause':
        job.paused = event.paused;
        job.error = event.error;
        break;
      case 'end':
        job.phase = 'complete';
        job.ended = true;
        break;
      default:
        throw new Error('TS folder import journal event is invalid');
    }
  }

  function addReason(reason) {
    const message = String(reason || '判定保留').slice(0, 200);
    job.reasons.set(message, (job.reasons.get(message) || 0) + 1);
  }

  function rememberPendingMatch(results) {
    for (const { matchPending, id, key } of results) {
      if (matchPending) job.pendingMatch.add(matchIdentity(id, key));
    }
  }

  function needsMatchOnEnd() {
    if (!job.pendingMatch.size) return false;
    try {
      const keys = importedMatchKeys(store.readArray(path.join(options.root, 'data', 'match.json')));
      return [...job.pendingMatch].some(key => !keys.has(key));
    } catch {
      return true;
    }
  }

  const ready = (async () => {
    try {
      const data = await fs.promises.readFile(journal);
      const end = data.lastIndexOf(10) + 1;
      for (const line of data.subarray(0, end).toString('utf8').split('\n').filter(Boolean)) apply(JSON.parse(line));
      if (end !== data.length) await fs.promises.truncate(journal, end);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        job = null;
        loadError = '取り込みのチェックポイントを読み込めません。';
        options.log?.('WARNING: folder TS import: ' + error.message);
      }
    } finally {
      loaded = true;
      if (job) options.wake();
    }
  })();

  function checkpoint(event) {
    const operation = pending.then(async () => {
      const line = JSON.stringify(event) + '\n';
      if (event.type === 'start') {
        const temporary = journal + '.' + randomUUID() + '.tmp';
        try {
          await fs.promises.writeFile(temporary, line, { flag: 'wx', mode: 0o600, flush: true });
          await fs.promises.rename(temporary, journal);
          const directory = await fs.promises.open(path.dirname(journal), 'r');
          try { await directory.sync(); } finally { await directory.close(); }
        } finally { await fs.promises.rm(temporary, { force: true }); }
      } else {
        const file = await fs.promises.open(journal, 'a+');
        try {
          const offset = (await file.stat()).size;
          try {
            await file.writeFile(line);
            await file.sync();
          } catch (error) {
            await file.truncate(offset);
            throw error;
          }
        } finally { await file.close(); }
      }
      apply(event);
    });
    pending = operation.catch(() => {});
    return operation;
  }

  function status() {
    if (loadError) return { phase: 'unavailable', error: loadError };
    if (!job) return null;
    return {
      id: job.id, folder: job.folder, phase: job.phase, paused: job.paused || pausedForRequest,
      waiting: canRun() && (waiting || options.importDelay() > 0), ended: job.ended, error: job.error,
      total: job.manifest?.paths.length ?? null, excluded: job.manifest?.excluded ?? 0,
      scanMs: job.manifest?.elapsedMs ?? null, inspected: job.receipts.length,
      eligible: job.eligible.length, held: job.phase === 'inspect' || job.phase === 'review'
        ? job.receipts.filter(receipt => receipt.status !== 'ready').length
        : [...job.reasons.values()].reduce((a, b) => a + b, 0),
      attempted: job.registrations.length, registered: job.registrations.filter(result => result.fingerprint && result.recorded).length,
      probed: job.probes.filter(result => result === 'complete').length,
      probeRetryable: job.probes.filter(result => result !== 'complete').length,
      reasons: [...job.reasons].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, count]) => ({ reason, count }))
    };
  }

  async function request(input, roots) {
    if (!loaded) await ready;
    if (input.action === 'folder-import-destinations') return { destinations: roots.map(({ path, name }) => ({ path, name })) };
    if (input.action === 'folder-import-status') return status();
    if (loadError || changing) fail(loadError || '取り込みタスクを更新中です。');
    const retryProbes = job?.phase === 'complete' && !job.ended && !probing &&
      input.action === 'folder-import-resume' && job.probes.includes('retryable');
    if (input.action === 'folder-import-start') {
      if (job && job.phase !== 'complete') fail('実行中のフォルダ取り込みがあります。');
    } else if (!job || job.id !== input.jobId || job.phase === 'complete' && !retryProbes) {
      fail('実行中のフォルダ取り込みが見つかりません。');
    }
    changing = true;
    try {
      switch (input.action) {
        case 'folder-import-start':
          await checkpoint({ type: 'start', id: randomUUID(), folder: folderSelection(roots, input.destination, input.subfolder) });
          break;
        case 'folder-import-approve':
          if (job.phase !== 'approval' || job.paused || pausedForRequest) fail('精査が完了した未停止のタスクを指定してください。');
          await checkpoint({ type: 'approve' });
          break;
        case 'folder-import-pause':
          pausedForRequest = true;
          await checkpoint({ type: 'pause', paused: true });
          break;
        case 'folder-import-resume':
          await checkpoint(retryProbes ? { type: 'retry-probes' } : { type: 'pause', paused: false });
          pausedForRequest = false;
          retryAt = 0;
          break;
        case 'folder-import-end':
          if (!job.paused || options.isFolderStepActive?.() || probing || matchRequested) fail('停止中の処理が終了してからタスクを閉じてください。');
          await checkpoint({ type: 'end' });
          if (needsMatchOnEnd()) options.scheduleImportMatch();
          break;
        default:
          fail('フォルダ取り込みの操作が不正です。', 'invalid_request');
      }
    } finally {
      changing = false;
      options.wake();
    }
    return status();
  }

  function canRun() {
    return loaded && job && !job.paused && !pausedForRequest && !changing &&
      !['approval', 'complete'].includes(job.phase);
  }

  function allowedToCommit() {
    return canRun() && options.importCanCommit();
  }

  async function stopOnError(error) {
    pausedForRequest = true;
    const message = String(error.publicMessage || error.message).slice(0, 240);
    try { await checkpoint({ type: 'pause', paused: true, error: message }); }
    catch { job.error = message; }
  }

  function triggerMatch() {
    if (matchRequested) return false;
    matchRequested = true;
    options.scheduleImportMatch();
    return true;
  }

  async function matchFinished(readMatch) {
    if (job?.phase !== 'match' || matchRequested !== true) return;
    matchRequested = 'checking';
    try {
      if (!readMatch) throw new Error('MATCHの更新に失敗しました。再開で再試行します。');
      const keys = importedMatchKeys(readMatch());
      if (job.targets.some(target => !keys.has(matchIdentity(target.id, target.key)))) {
        throw new Error('MATCHに反映できていない録画があります。再開で再確認します。');
      }
      await checkpoint({ type: 'match' });
    } catch (error) { await stopOnError(error); }
    finally { matchRequested = false; options.wake(); }
  }

  function nextProbe() {
    if (probing) return false;
    probing = true;
    const target = job.targets[job.probePlan[job.probeCursor]];
    let settled = false;
    const done = async result => {
      if (settled) return;
      settled = true;
      try { await checkpoint({ type: 'probe', result }); }
      catch (error) { await stopOnError(error); }
      finally { probing = false; options.wake(); }
    };
    if (target.recordedDurationSeconds > 0 || options.importDurationKnown?.(target.id, target.recorded)) {
      void done('complete');
    } else {
      const queued = options.queueImportProbe({ id: target.id, source: { recorded: target.recorded, fingerprint: target.fingerprint } },
        (_id, phase) => { if (phase === 'complete' || phase === 'retryable') void done(phase); });
      if (queued === false && !settled) {
        probing = false;
        retryAt = Date.now() + RETRY_DELAY;
        options.wake(RETRY_DELAY);
        return false;
      }
    }
    return true;
  }

  function next(registerStep) {
    if (!canRun()) return false;
    const delay = Math.max(options.importDelay(), retryAt - Date.now());
    waiting = delay > 0;
    if (waiting) { options.wake(delay); return false; }
    if (job.phase === 'match') return triggerMatch();
    if (job.phase === 'probe') return nextProbe();
    if (job.phase === 'register' && !allowedToCommit()) return false;
    registerStep(async run => {
      try {
        const folder = job.folder;
        const identity = job.manifest?.identity;
        if (job.phase === 'scan') {
          const manifest = await run('import-folder-scan', { folder });
          await checkpoint({ type: 'scan', manifest });
        } else if (job.phase === 'inspect') {
          const filename = job.manifest.paths[job.receipts.length];
          const { receipt, channels } = await run('import-extract', { filename, channels: readChannels, folder, identity });
          readChannels ??= channels;
          await checkpoint({ type: 'inspect', receipt });
        } else if (job.phase === 'review') {
          const decisions = await run('import-folder-review', { receipts: job.receipts });
          await checkpoint({ type: 'review', decisions });
        } else if (job.phase === 'register') {
          const offset = job.registrations.length;
          const receipts = job.eligible.slice(offset, offset + BATCH_SIZE).map(index => job.receipts[index]);
          const result = await run('import-register', { folder, identity, receipts, retryStale: true });
          if (result.status === 'deferred') { retryAt = Date.now() + RETRY_DELAY; return; }
          const results = result.results.map(value => {
            if (!(value.fingerprint && value.recorded)) return { reason: value.reason, status: value.status };
            return value;
          });
          // The worker has already saved recorded.json even if the checkpoint fails.
          rememberPendingMatch(results);
          await checkpoint({ type: 'register', results });
          if (results.some(value => value.fingerprint)) options.onChanged();
        }
      } catch (error) { if (!options.isStopped()) await stopOnError(error); }
    });
    return true;
  }

  return { request, status, next, allowedToCommit, matchFinished };
}

module.exports = { createFolderImport, scanFolder, checkFolder, folderSelection };
