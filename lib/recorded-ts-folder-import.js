'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createFiles, fail } = require('./recorded-maintenance-files');
const store = require('./reservation-store');
const { makeCanonicalKey } = require('./match-detail-resolver');

const BATCH_SIZE = 16;
const RETRY_DELAY = 1000;
// The unregistered-files list names at most this many files; the counts stay complete.
const UNREGISTERED_LIST_LIMIT = 3000;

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

function importKinds(value) {
  const kinds = Array.isArray(value) ? [...new Set(value)] : [];
  if (!kinds.length || kinds.some(kind => !['ts', 'mp4'].includes(kind))) fail('取り込む種類はTSまたはMP4を指定してください。', 'invalid_request');
  return ['ts', 'mp4'].filter(kind => kinds.includes(kind));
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
  const followUps = new Map();
  const pendingMatches = new Set();
  const pendingProbes = new Set();
  let activeMatch = null;
  let activeProbe = null;
  let matchRetryAt = 0;
  let matchError = null;
  let probeRetryAt = 0;
  let droppingProbes = false;

  function setFollowUp(target) {
    const { id, match, probe } = target;
    if (match || probe) followUps.set(id, target);
    else followUps.delete(id);
    if (match) pendingMatches.add(id);
    else pendingMatches.delete(id);
    if (!match && probe === 'pending') pendingProbes.add(id);
    else pendingProbes.delete(id);
  }

  function handoff(targets, probe, queuedAt) {
    for (const target of targets) {
      const needsProbe = probe && !(target.recordedDurationSeconds > 0);
      setFollowUp({ ...target, match: true, probe: needsProbe ? 'pending' : null, queuedAt });
    }
  }

  function apply(event) {
    switch (event.type) {
      case 'start':
        job = { id: event.id, folder: event.folder, phase: 'scan', paused: false, startedAt: event.startedAt,
          handoff: event.handoff === true, library: event.library ? {} : null,
          receipts: [], eligible: [], registrations: [], pendingMatch: new Set(), probes: [], reasons: new Map(), held: 0,
          unregistered: [], ledgerNote: event.ledgerNote,
          carriedProbes: new Map((event.carriedProbes ?? []).map(target => [target.id, target])) };
        if (event.all) Object.assign(job, { all: true, candidates: [], paths: new Set(), completed: new Set(),
          scanExcluded: 0, scanFailures: 0, matchCursor: 0, kinds: event.kinds ?? ['ts'],
          // The destinations on one disk (a storage card), or every destination when absent.
          ...(event.destinations ? { destinations: event.destinations } : {}) });
        for (const target of event.followUps ?? []) setFollowUp(target);
        pausedForRequest = false;
        waiting = false;
        matchRequested = false;
        probing = false;
        retryAt = 0;
        readChannels = undefined;
        break;
      case 'scan-chunk':
        for (const candidate of event.chunk.candidates) {
          if (job.paths.has(candidate.path)) continue;
          job.paths.add(candidate.path);
          job.candidates.push(candidate);
        }
        for (const directory of event.chunk.completed) job.completed.add(directory);
        for (const failure of event.chunk.failures) addReason(failure.path + ' · ' + failure.reason);
        job.scanFailures += event.chunk.failures.length;
        job.scanExcluded += event.chunk.completedExcluded ?? event.chunk.excluded;
        if (event.chunk.done) {
          if (job.candidates.length) job.phase = 'inspect';
          else finishFiles();
        }
        break;
      case 'scan':
        job.manifest = event.manifest;
        job.phase = event.manifest.paths.length ? 'inspect' : 'complete';
        break;
      case 'inspect':
        job.receipts.push(event.receipt);
        if (job.receipts.length === (job.all ? job.candidates.length : job.manifest.paths.length)) job.phase = 'review';
        break;
      case 'review':
        for (const [index, decision] of event.decisions.entries()) {
          if (decision.status === 'ready') {
            job.eligible.push(index);
            // One part of a broadcast: its own time and episode take the place of the whole.
            if (decision.program) job.receipts[index] = { ...job.receipts[index], program: decision.program };
          }
          else { job.held++; addReason(decision.reason); job.unregistered.push({ index, reason: decision.reason }); }
        }
        if (job.eligible.length) job.phase = job.all ? 'register' : 'approval';
        else finishFiles();
        break;
      case 'approve':
        job.phase = 'register';
        break;
      case 'register-intent':
        job.intent = event.targets;
        break;
      case 'register':
        rememberPendingMatch(event.results);
        for (const result of event.results) {
          // Results come in the order of the eligible candidates.
          const index = job.eligible[job.registrations.length];
          job.registrations.push(result);
          if (result.library ? !result.libraryId : !result.recorded || !result.fingerprint) {
            const reason = result.reason || '既存録画との照合により登録を見送りました。';
            job.held++;
            addReason(reason);
            job.unregistered.push({ index, reason });
          }
        }
        job.intent = null;
        if (job.registrations.length === job.eligible.length) {
          job.targets = job.registrations.filter(result => !result.library && result.recorded && result.fingerprint);
          if (job.handoff) {
            handoff(job.targets, true, event.at);
            finishFiles();
            break;
          }
          if (job.all) job.matchTargets = job.targets;
          job.phase = job.targets.length ? 'match' : 'complete';
        }
        break;
      case 'library':
        job.library = event.result;
        job.phase = 'complete';
        break;
      case 'target-match':
        job.matchCursor += event.results.length;
        if (job.matchCursor === job.matchTargets.length) {
          job.pendingMatch.clear();
          if (job.ended) job.phase = 'complete';
          else beginProbes();
        }
        break;
      case 'match':
        job.pendingMatch.clear();
        beginProbes();
        break;
      case 'retry-probes': {
        const plan = new Map([...job.carriedProbes].map(([id, target]) => [id, { target }]));
        for (const probe of ownRetryableProbes()) plan.set(probe.target.id, probe);
        job.probePlan = [...plan.values()];
        job.probeCursor = 0;
        job.phase = 'probe';
        job.paused = false;
        job.error = undefined;
        break;
      }
      case 'probe': {
        const { target, index } = job.probePlan[job.probeCursor];
        if (index !== undefined) job.probes[index] = event.result;
        if (event.result !== 'retryable') job.carriedProbes.delete(target.id);
        job.probeCursor++;
        if (job.probeCursor === job.probePlan.length) job.phase = 'complete';
        break;
      }
      case 'pause':
        job.paused = event.paused;
        job.error = event.error;
        break;
      case 'end':
        job.phase = 'complete';
        job.ended = true;
        job.endError = job.error;
        job.error = undefined;
        if (job.all) {
          job.paused = false;
          pausedForRequest = false;
          const saved = job.matchTargets ?? job.registrations.filter(result => result.recorded && result.fingerprint);
          if (job.handoff) {
            job.recoveredOnEnd = event.savedIntent;
            handoff([...saved, ...(event.savedIntent ?? job.intent ?? [])], false, event.at);
            break;
          }
          job.matchTargets = [...saved, ...(job.intent ?? [])];
          if (job.matchCursor < job.matchTargets.length) job.phase = 'match';
        }
        break;
      case 'follow-up-match':
        for (const id of event.ids) {
          const target = followUps.get(id);
          if (target) setFollowUp({ ...target, match: false });
        }
        break;
      case 'follow-up-probe': {
        for (const id of event.ids ?? [event.id]) {
          const target = followUps.get(id);
          if (target) setFollowUp({ ...target, probe: event.result === 'retryable' ? 'retryable' : null });
          if (event.result !== 'missing' || job?.phase !== 'complete') continue;
          job.carriedProbes.delete(id);
          for (const probe of ownRetryableProbes()) if (probe.target.id === id) job.probes[probe.index] = 'missing';
        }
        break;
      }
      case 'follow-up-retry':
        for (const target of followUps.values()) {
          if (target.probe === 'retryable') setFollowUp({ ...target, probe: 'pending' });
        }
        break;
      default:
        throw new Error('TS folder import journal event is invalid');
    }
  }

  // An import that covers MP4 ends by bringing the library in line with the disk.
  function finishFiles() {
    job.phase = job.library ? 'library' : 'complete';
  }

  function beginProbes() {
    job.probePlan = job.targets.map((target, index) => ({ target, index }));
    job.probeCursor = 0;
    job.phase = 'probe';
  }

  function ownRetryableProbes() {
    if (!job || job.ended) return [];
    return job.probes.flatMap((result, index) => result === 'retryable' ? [{ target: job.targets[index], index }] : []);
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
      if (event.type === 'start') event.followUps = [...followUps.values()];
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
      const wasComplete = job?.phase === 'complete';
      apply(event);
      if (!wasComplete && job?.phase === 'complete') recordCompletion();
    });
    pending = operation.catch(() => {});
    return operation;
  }

  function recordCompletion() {
    const saved = [...job.registrations.filter(result => result.fingerprint && result.recorded), ...(job.recoveredOnEnd ?? [])];
    const library = job.registrations.filter(result => result.libraryId).length;
    const first = saved[0]?.recorded ?? job.registrations.find(result => result.libraryId)?.path ??
      job.receipts[0]?.source?.recorded ?? job.candidates?.[0]?.path;
    const title = first ? path.basename(first) + (saved.length + library > 1 ? ' ほか' : '') : (job.folder || '全録画先');
    const held = heldCount();
    const notes = [`登録 ${saved.length}件`];
    if (library) notes.push(`ライブラリ ${library}件`);
    if (job.ledgerNote) notes.push(job.ledgerNote);
    if (job.library?.removed) notes.push(`ファイルのないMP4の登録を削除 ${job.library.removed}件`);
    if (held) notes.push(`未登録 ${held}件`);
    if (job.scanFailures) notes.push(`到達不能 ${job.scanFailures}箇所`);
    if (job.ended && job.intent && !job.recoveredOnEnd) notes.push('登録結果の一部は確認待ち');
    if (job.endError) notes.push(job.endError);
    options.onTaskCompleted?.('folder-import', title, job.ended ? 'interrupted' : held ? 'held' : 'complete',
      job.startedAt, null, notes.join('・'));
  }

  function heldCount() {
    return job.phase === 'inspect' || job.phase === 'review'
      ? job.receipts.filter(receipt => receipt.status !== 'ready').length
      : job.held;
  }

  function savedIntent() {
    if (!job.handoff || !job.intent?.length) return undefined;
    try {
      const targets = new Map(job.intent.map(target => [target.id, target]));
      return store.readArray(path.join(options.root, 'data', 'recorded.json')).flatMap(row => {
        const target = targets.get(row?.id);
        return target && row.importSource === 'ts' && row.recorded && makeCanonicalKey(row) === target.key ?
          [{ ...target, recorded: row.recorded }] : [];
      });
    } catch {
      // The targeted MATCH worker also verifies saved IDs when the ledger can be read again.
      return undefined;
    }
  }

  function status() {
    if (loadError) return { phase: 'unavailable', error: loadError };
    if (!job) return null;
    const runnable = canRun();
    const recordingWait = runnable && Boolean(importBlocked());
    return {
      id: job.id, folder: job.folder, phase: job.phase, paused: job.paused || pausedForRequest,
      startedAt: job.startedAt, active: options.isFolderStepActive?.() === true,
      waiting: runnable && (waiting || options.importDelay() > 0 || recordingWait), ended: job.ended, error: job.error,
      total: job.manifest?.paths.length ?? job.candidates?.length ?? null, excluded: job.manifest?.excluded ?? job.scanExcluded ?? 0,
      ...(job.all ? { all: true, scanFailures: job.scanFailures, recordingWait, destinations: job.destinations ?? null,
        matched: job.matchCursor, matchTotal: job.matchTargets?.length ?? 0 } : {}),
      scanMs: job.manifest?.elapsedMs ?? null, inspected: job.receipts.length,
      eligible: job.eligible.length, held: heldCount(),
      attempted: job.registrations.length, registered: job.registrations.filter(result => result.fingerprint && result.recorded).length +
        (job.recoveredOnEnd?.length ?? 0),
      ...(job.kinds?.includes('mp4') ? { kinds: job.kinds, libraryRegistered: job.registrations.filter(result => result.libraryId).length,
        libraryRemoved: job.library?.removed ?? 0 } : {}),
      probed: job.probes.filter(result => result === 'complete').length,
      probeRetryable: job.ended ? 0 : job.probes.filter(result => result === 'retryable').length,
      carriedProbeRetryable: job.carriedProbes.size,
      reasons: [...job.reasons].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, count]) => ({ reason, count }))
    };
  }

  // The files the last import left unregistered, grouped by reason, for the task monitor to show.
  function unregistered() {
    if (loadError || !job) return { jobId: null, total: 0, truncated: false, groups: [] };
    const groups = new Map();
    let listed = 0;
    for (const { index, reason } of job.unregistered ?? []) {
      const message = String(reason || '判定保留').slice(0, 200);
      const group = groups.get(message) ?? groups.set(message, { reason: message, count: 0, files: [] }).get(message);
      group.count++;
      if (listed >= UNREGISTERED_LIST_LIMIT) continue;
      const source = job.all ? job.candidates?.[index]?.path : job.receipts[index]?.path ?? job.manifest?.paths?.[index];
      group.files.push(typeof source === 'string' ? source : '');
      listed++;
    }
    const total = job.unregistered?.length ?? 0;
    return { jobId: job.id, startedAt: job.startedAt, total, truncated: listed < total,
      groups: [...groups.values()].sort((a, b) => b.count - a.count) };
  }

  async function request(input, roots) {
    if (!loaded) await ready;
    if (input.action === 'folder-import-destinations') return { destinations: roots.map(({ path, name }) => ({ path, name })) };
    if (input.action === 'folder-import-status') return status();
    if (input.action === 'folder-import-unregistered') return unregistered();
    if (loadError || changing) fail(loadError || '取り込みタスクを更新中です。');
    if (input.action === 'folder-import-retry-match') {
      matchError = null;
      options.wake();
      return status();
    }
    if (input.action === 'folder-import-retry-ffprobe') {
      changing = true;
      try {
        if ([...followUps.values()].some(target => target.probe === 'retryable')) await checkpoint({ type: 'follow-up-retry' });
        if (job?.phase === 'complete' && !probing && (job.carriedProbes.size || ownRetryableProbes().length)) {
          await checkpoint({ type: 'retry-probes' });
        }
      } finally {
        changing = false;
        options.wake();
      }
      return status();
    }
    const retryProbes = input.action === 'folder-import-resume' && job?.phase === 'complete' && !probing &&
      (job.carriedProbes.size > 0 || !job.ended && job.probes.includes('retryable'));
    if (['folder-import-start', 'folder-import-start-all'].includes(input.action)) {
      if (job && job.phase !== 'complete') fail('実行中のフォルダ取り込みがあります。');
    } else if (!job || job.id !== input.jobId || job.phase === 'complete' && !retryProbes) {
      fail('実行中のフォルダ取り込みが見つかりません。');
    }
    changing = true;
    try {
      switch (input.action) {
        case 'folder-import-start':
        case 'folder-import-start-all': {
          const all = input.action === 'folder-import-start-all';
          const folder = all ? undefined : folderSelection(roots, input.destination, input.subfolder);
          const carry = new Map(job?.carriedProbes);
          for (const { target } of ownRetryableProbes()) carry.set(target.id, target);
          // Replace the task and preserve its retryable probes in the same checkpoint.
          const event = { type: 'start', id: randomUUID(), folder, startedAt: Date.now() };
          if (all) Object.assign(event, { all: true, handoff: true });
          // What the ledger check before this import did, for the line it leaves when done.
          if (all && input.ledgerNote) event.ledgerNote = String(input.ledgerNote).slice(0, 200);
          if (all && input.kinds !== undefined) event.kinds = importKinds(input.kinds);
          if (all && input.destinations !== undefined) {
            const destinations = Array.isArray(input.destinations) ? [...new Set(input.destinations)] : [];
            if (!destinations.length || destinations.some(value => !roots.some(item => item.path === value))) {
              fail('録画先を指定してください。', 'invalid_request');
            }
            event.destinations = destinations;
          }
          if (event.kinds?.includes('mp4')) event.library = true;
          if (carry.size) event.carriedProbes = [...carry.values()];
          await checkpoint(event);
          break;
        }
        case 'folder-import-approve':
          if (job.phase !== 'approval' || job.paused || pausedForRequest) fail('精査が完了した未停止のタスクを指定してください。');
          await checkpoint({ type: 'approve' });
          break;
        case 'folder-import-pause':
          pausedForRequest = true;
          await checkpoint({ type: 'pause', paused: true });
          if (job.all && probing) options.cancelImportProbe?.(job.probePlan[job.probeCursor]?.target.id);
          break;
        case 'folder-import-resume':
          await checkpoint(retryProbes ? { type: 'retry-probes' } : { type: 'pause', paused: false });
          pausedForRequest = false;
          retryAt = 0;
          break;
        case 'folder-import-end':
          if (!job.paused || options.isFolderStepActive?.() || probing || matchRequested) fail('停止中の処理が終了してからタスクを閉じてください。');
          await checkpoint({ type: 'end', at: Date.now(), savedIntent: savedIntent() });
          options.closeAllWorker?.();
          if (!job.all && needsMatchOnEnd()) options.scheduleImportMatch();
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

  function importBlocked() {
    return job?.all && options.importBlocked?.();
  }

  function allowedToCommit() {
    return canRun() && !importBlocked() && options.importCanCommit();
  }

  function followUpStatus() {
    const probes = new Map();
    let canRetryProbes = false;
    for (const target of followUps.values()) {
      if (target.probe) probes.set(target.id, target);
      if (target.probe === 'retryable') canRetryProbes = true;
    }
    for (const target of job?.carriedProbes.values() ?? []) probes.set(target.id, { ...target, probe: 'retryable' });
    for (const { target } of ownRetryableProbes()) probes.set(target.id, { ...target, probe: 'retryable' });
    if (job?.phase === 'probe') {
      for (let index = job.probeCursor; index < job.probePlan.length; index++) {
        const { target } = job.probePlan[index];
        probes.set(target.id, { ...target, probe: 'pending', queuedAt: job.startedAt });
      }
    }
    const legacyMatch = job?.phase === 'match';
    const first = followUps.get(pendingMatches.values().next().value);
    return { probes: [...probes.values()], activeMatch, legacyMatch, matchError,
      canRetryProbes: canRetryProbes ||
        job?.phase === 'complete' && (job.carriedProbes.size > 0 || ownRetryableProbes().length > 0),
      matchAt: first?.queuedAt ?? (legacyMatch ? job.startedAt ?? 0 : null) };
  }

  function recordMatchCompletion(targets, results, startedAt) {
    const first = targets[results.findIndex(row => row.status !== 'missing')];
    if (!first) return;
    const count = results.filter(row => row.status === 'complete').length;
    const reason = results.find(row => row.reason)?.reason;
    options.onTaskCompleted?.('match', first.recorded ? path.basename(first.recorded) : options.titleForId?.(first.id),
      reason ? 'held' : 'complete', startedAt, first.id,
      [`反映確認 ${count}件`, reason].filter(Boolean).join('・'));
  }

  function nextMatch(step) {
    if (!pendingMatches.size || matchError || options.importBlocked?.()) return false;
    const delay = Math.max(options.importDelay(), matchRetryAt - Date.now());
    if (delay > 0) { options.wake(delay); return false; }
    const targets = [];
    for (const id of pendingMatches) {
      targets.push(followUps.get(id));
      if (targets.length === BATCH_SIZE) break;
    }
    activeMatch = Date.now();
    step(async run => {
      try {
        const result = await run('import-target-match', { targets: targets.map(({ id, key }) => ({ id, key })) });
        if (result.status === 'deferred') { matchRetryAt = Date.now() + RETRY_DELAY; return; }
        await checkpoint({ type: 'follow-up-match', ids: targets.map(({ id }) => id) });
        recordMatchCompletion(targets, result.results, activeMatch);
      } catch (error) {
        if (!options.isStopped()) matchError = String(error.publicMessage || error.message).slice(0, 240);
      } finally {
        activeMatch = null;
      }
    }, true);
    return true;
  }

  // A recording taken out of the ledger needs no duration: its probe, held for a retry or not, ends here.
  function dropGoneProbes() {
    if (droppingProbes || activeProbe || Date.now() < probeRetryAt) return droppingProbes;
    const { probes } = followUpStatus();
    if (!probes.length || job && job.phase !== 'complete') return false;
    const exists = options.recordedExists?.();
    const gone = exists ? probes.filter(target => !exists(target.id)) : [];
    if (!gone.length) return false;
    droppingProbes = true;
    checkpoint({ type: 'follow-up-probe', ids: gone.map(target => target.id), result: 'missing' }).then(() => {
      const title = gone[0].recorded ? path.basename(gone[0].recorded) : gone[0].id;
      options.onTaskCompleted?.('ffprobe', title + (gone.length > 1 ? ` ほか${gone.length - 1}件` : ''),
        'cancelled', Date.now(), null, '録画が削除されているため中止しました。');
    }).catch(error => {
      probeRetryAt = Date.now() + RETRY_DELAY;
      options.log?.('WARNING: imported ffprobe checkpoint: ' + error.message);
    }).finally(() => {
      droppingProbes = false;
      options.wake();
    });
    return true;
  }

  function nextHandoffProbe() {
    if (activeProbe || !pendingProbes.size || options.importBlocked?.()) return false;
    const delay = Math.max(options.importDelay(), probeRetryAt - Date.now());
    if (delay > 0) { options.wake(delay); return false; }
    const id = pendingProbes.values().next().value;
    const target = followUps.get(id);
    activeProbe = id;
    let reported = false;
    const done = async result => {
      if (reported) return;
      reported = true;
      try {
        if (result !== 'deferred') await checkpoint({ type: 'follow-up-probe', id, result });
      } catch (error) {
        probeRetryAt = Date.now() + RETRY_DELAY;
        options.log?.('WARNING: imported ffprobe checkpoint: ' + error.message);
      } finally {
        activeProbe = null;
        options.wake();
      }
    };
    if (options.importDurationKnown?.(id)) {
      void done('complete');
      return true;
    }
    if (options.queueImportProbe({ id, source: { recorded: target.recorded, fingerprint: target.fingerprint } }, (_id, result) => {
      if (result !== 'running') void done(result);
    }) !== false || reported) return true;
    activeProbe = null;
    probeRetryAt = Date.now() + RETRY_DELAY;
    options.wake(RETRY_DELAY);
    return false;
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
    const { target } = job.probePlan[job.probeCursor];
    let settled = false;
    const done = async result => {
      if (settled) return;
      settled = true;
      try { await checkpoint({ type: 'probe', result }); }
      catch (error) { await stopOnError(error); }
      finally { probing = false; options.wake(); }
    };
    if (target.recordedDurationSeconds > 0 || options.importDurationKnown?.(target.id)) {
      void done('complete');
    } else {
      const queued = options.queueImportProbe({ id: target.id, source: { recorded: target.recorded, fingerprint: target.fingerprint } },
        (_id, phase) => {
          if (phase === 'deferred') { settled = true; probing = false; options.wake(); }
          else if (['complete', 'missing', 'retryable'].includes(phase)) void done(phase);
        });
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
    if (importBlocked()) return false;
    if (job.phase === 'match' && !job.all) return triggerMatch();
    if (job.phase === 'probe') return nextProbe();
    if (job.phase === 'register' && !allowedToCommit()) return false;
    registerStep(async run => {
      try {
        const folder = job.folder;
        const identity = job.manifest?.identity;
        if (job.phase === 'scan' && job.all) {
          const chunk = await run('import-candidates', () => ({ completed: [...job.completed], kinds: job.kinds, destinations: job.destinations }));
          if (chunk.status === 'deferred') return;
          if (chunk.done || chunk.candidates.length || chunk.completed.length || chunk.failures.length) {
            await checkpoint({ type: 'scan-chunk', chunk });
          }
        } else if (job.phase === 'scan') {
          const manifest = await run('import-folder-scan', { folder });
          await checkpoint({ type: 'scan', manifest });
        } else if (job.phase === 'inspect') {
          const candidate = job.candidates?.[job.receipts.length];
          if (candidate?.kind === 'mp4') {
            const { receipt, status } = await run('import-extract-mp4', { filename: candidate.path, identity: candidate.identity });
            if (status === 'deferred') return;
            await checkpoint({ type: 'inspect', receipt });
            return;
          }
          const input = candidate ? { filename: candidate.path, folder: candidate.folder, identity: candidate.identity, mountId: candidate.mountId } :
            { filename: job.manifest.paths[job.receipts.length], channels: readChannels, folder, identity };
          const { receipt, channels, status } = await run('import-extract', input);
          if (status === 'deferred') return;
          readChannels ??= channels;
          await checkpoint({ type: 'inspect', receipt });
        } else if (job.phase === 'review') {
          const decisions = await run('import-folder-review', { receipts: job.receipts });
          if (decisions.status === 'deferred') return;
          await checkpoint({ type: 'review', decisions });
        } else if (job.phase === 'register') {
          const offset = job.registrations.length;
          const batch = job.eligible.slice(offset, offset + BATCH_SIZE).map(index => job.receipts[index]);
          // A batch holds one kind: MP4 goes to the library, the rest to the recordings.
          const mp4 = batch[0]?.kind === 'mp4';
          const end = batch.findIndex(receipt => (receipt?.kind === 'mp4') !== mp4);
          const receipts = end === -1 ? batch : batch.slice(0, end);
          if (mp4) {
            const result = await run('import-register-mp4', { receipts });
            if (result.status === 'deferred') { retryAt = Date.now() + RETRY_DELAY; return; }
            await checkpoint({ type: 'register', results: result.results, at: Date.now() });
            return;
          }
          if (job.all && !job.intent) {
            const targets = receipts.map(receipt => ({ id: 'ts-' + randomUUID(), key: makeCanonicalKey(receipt.program) }));
            await checkpoint({ type: 'register-intent', targets });
          }
          const ids = job.intent?.map(target => target.id);
          const result = await run('import-register', { folder, identity, receipts, retryStale: true, ids });
          if (result.status === 'deferred') { retryAt = Date.now() + RETRY_DELAY; return; }
          const results = result.results.map((value, index) => {
            if (!(value.fingerprint && value.recorded) || ids && ids[index] !== value.id) {
              return { reason: value.reason, status: value.status };
            }
            return value;
          });
          // The worker has already saved recorded.json even if the checkpoint fails.
          rememberPendingMatch(results);
          await checkpoint({ type: 'register', results, at: Date.now() });
          if (results.some(value => value.fingerprint)) options.onChanged();
        } else if (job.phase === 'library') {
          const result = await run('import-reconcile-mp4', { destinations: job.destinations });
          if (result.status === 'deferred') { retryAt = Date.now() + RETRY_DELAY; return; }
          await checkpoint({ type: 'library', result });
        } else if (job.phase === 'match' && job.all) {
          const targets = job.matchTargets.slice(job.matchCursor, job.matchCursor + BATCH_SIZE).map(({ id, key }) => ({ id, key }));
          const startedAt = Date.now();
          const result = await run('import-target-match', { targets });
          if (result.status === 'deferred') { retryAt = Date.now() + RETRY_DELAY; return; }
          await checkpoint({ type: 'target-match', results: result.results });
          recordMatchCompletion(targets, result.results, startedAt);
          if (job.phase !== 'match') options.closeAllWorker?.();
        }
      } catch (error) {
        if (job.all) options.closeAllWorker?.();
        if (!options.isStopped()) await stopOnError(error);
      } finally {
        if (job.all && job.phase === 'complete') options.closeAllWorker?.();
      }
    }, job.all);
    return true;
  }

  return { request, status, next, allowedToCommit, matchFinished, followUpStatus, nextMatch, nextHandoffProbe, dropGoneProbes };
}

module.exports = { createFolderImport, scanFolder, checkFolder, folderSelection };
