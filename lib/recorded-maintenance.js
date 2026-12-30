'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const childProcess = require('child_process');
const { randomUUID } = require('crypto');
const { createFiles, sameFile, fail } = require('./recorded-maintenance-files');
const tsBroadcastTime = require('./ts-broadcast-time');
const { extractionPercent } = require('./recorded-thumbnail');
const { createFolderImport } = require('./recorded-ts-folder-import');
const { removeSplit } = require('./recorded-split');
const tsAnalysisReview = require('../next-web/services/ts-analysis-review');
const { getMirakurunDropTotal: resolverDropTotal } = require('./match-detail-resolver');

// Jobs keep their target after they finish. The whole ledgers it was found in would stay with each of them.
function withoutLedgers(files) {
  const light = ({ recorded, matches, ...target }) => target;
  return { ...files, target: id => light(files.target(id)), assertTarget: t => light(files.assertTarget(t)),
    save: async (...args) => light(await files.save(...args)),
    saveAnalysis: async (...args) => {
      const saved = await files.saveAnalysis(...args);
      return { ...saved, target: light(saved.target) };
    } };
}

// Single-record requests are drained only by Operator's existing post-processing arbiter.
// This module does not start an independent execution queue or execute recording hooks.
function createMaintenance(options) {
  const files = withoutLedgers(createFiles(options.root, options.config, { readRecorded: options.readRecorded }));
  const jobs = new Map();
  const queue = [];
  let active = null;
  let activeAuto = null;
  let activeAutoThumbnail = null;
  let thumbnailPaused = false;
  let thumbnailError = null;
  let autoPaused = false;
  let autoError = null;
  let stopped = false;
  let wakeTimer = null;
  let thumbnailWait = null;
  let allWorker = null;
  const folderImport = createFolderImport({ ...options, isStopped: () => stopped,
    isFolderStepActive: () => active?.folderImport, closeAllWorker });
  const tickets = new Map();
  // A request for many recordings at once (TS analysis or thumbnails, from the ledger check).
  // Its items enter the single-record queue one at a time, only while nothing else runs,
  // no recording needs the disks and post-processing is not held.
  let batch = null;
  // Recordings being split into episodes, oldest first. One part is written per turn, so other
  // post-processing gets its turn between parts, and a recording that starts costs one part at most.
  const splits = [];
  const SPLIT_LIMIT = 16;
  const splitChecks = new Set();
  const splitOpen = split => ['queued', 'running'].includes(split.status);
  const BATCH_KINDS = new Set(['ts', 'thumbnail']);
  const BATCH_LIMIT = 5000; // The WUI also keeps one request within the Operator socket's message size.
  const WAIT_MS = 10 * 60 * 1000;
  const errorText = error => error.publicMessage || error.message || String(error);
  const changed = () => options.onChanged();
  const thumb = () => options.thumbnail;
  function closeAllWorker() {
    if (!allWorker || (active?.child === allWorker && active.committing)) return;
    allWorker.kill('SIGKILL');
    allWorker = null;
  }
  function diskRequest(job, action, extra = {}) {
    return new Promise((resolve, reject) => {
      if (stopped || job.cancelled && action !== 'assertFile') return reject(new Error('Operator停止・録画優先による中断です。'));
      if (job.allImport && options.importBlocked?.()) return resolve({ status: 'deferred' });
      if (!fs.existsSync('/usr/bin/ionice')) return reject(new Error('低I/O優先度で実行するioniceがありません。'));
      const reusable = job.folderImport && job.allImport;
      const previous = reusable && allWorker;
      const child = previous || childProcess.fork(path.join(options.root, 'lib/recorded-maintenance-file-worker.js'), [], {
        execPath: '/usr/bin/ionice', execArgv: ['-c', '3', process.execPath], stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      });
      if (reusable && !previous) {
        allWorker = child;
        child.once('close', () => { if (allWorker === child) allWorker = null; });
      }
      job.child = child;
      job.diskAction = action;
      job.committing = false;
      let response = null, failure = null, stderr = '';
      const expired = () => {
        failure = new Error('ファイル確認・捜索の120秒期限に達しました。');
        child.kill('SIGKILL');
      };
      let timer = setTimeout(expired, 120000);
      try { if (!previous && child.pid) os.setPriority(child.pid, 19); } catch (error) { failure = error; child.kill('SIGKILL'); }
      const onStderr = data => { stderr = (stderr + data).slice(-1024); };
      const onError = error => { failure = error; };
      function onMessage(message) {
        if (message.phase === 'progress') {
          // Writing a part may take longer than the limit, as long as it moves on.
          clearTimeout(timer);
          timer = setTimeout(expired, 120000);
          job.onProgress?.(message.bytes);
          return;
        }
        if (message.phase === 'commit') {
          if (stopped || job.cancelled || action === 'autoThumbnailSource' &&
              (thumbnailPaused || !options.canStart() || !options.thumbnailAllowed() || job.imported && options.importBlocked?.())) { failure = new Error('台帳反映前に中断しました。'); child.kill('SIGKILL'); return; }
          if (['import-register', 'import-register-mp4', 'import-reconcile-mp4', 'import-target-match', 'split-finish'].includes(action) && (job.cancelRequested || !options.canStart() ||
              job.allImport && options.importBlocked?.() ||
              !(job.folderImport ? folderImport.allowedToCommit() : options.importCanCommit()))) {
            child.send({ commit: false });
            return;
          }
          job.committing = true;
          clearTimeout(timer);
          child.send({ commit: true });
          return;
        }
        response = message;
        if (reusable) finish();
      }
      function finish() {
        clearTimeout(timer); job.child = null; job.committing = false;
        child.stderr.off('data', onStderr);
        child.off('error', onError);
        child.off('message', onMessage);
        child.off('close', finish);
        if (job.recordingInterrupted && !response?.ok) return resolve({ status: 'deferred' });
        if (failure) return reject(failure);
        if (!response?.ok) return reject(new Error(response?.message || stderr || 'ファイル確認を完了できませんでした。'));
        resolve(response.result);
      }
      child.stderr.on('data', onStderr);
      child.once('error', onError);
      child.on('message', onMessage);
      child.once('close', finish);
      const payload = typeof extra === 'function' ? (previous ? {} : extra()) : extra;
      child.send({ root: options.root, config: options.config, id: job.id, identity: job.target?.identity, action,
        reuse: reusable, deadline: Math.min(job.createdAt + WAIT_MS, Date.now() + 120000), ...payload }, error => {
        if (error) { failure = error; child.kill('SIGKILL'); }
      });
    });
  }
  async function assertSource(job) {
    files.assertTarget(job.target);
    const result = await diskRequest(job, 'assertFile', { fingerprint: job.source.fingerprint });
    files.assertTarget(job.target);
    return result;
  }
  function keepTicket(candidate) {
    if (candidate?._ticket) {
      tickets.set(candidate.token, candidate._ticket);
      delete candidate._ticket;
    }
    for (const [key, value] of tickets) if (value.expiresAt < Date.now()) tickets.delete(key);
    return candidate;
  }
  function saved(t) {
    const rows = [t.recordedEntry, t.program, ...t.linked.flatMap(row => [row, row.recordingResult, row.program, row.recorded])].filter(Boolean);
    const durationRow = rows.find(row => Object.prototype.hasOwnProperty.call(row, 'recordedDurationSeconds'));
    const seconds = Number(durationRow?.recordedDurationSeconds);
    const analysisRow = rows.find(row => Object.prototype.hasOwnProperty.call(row, 'savedTsAnalysis'));
    return { duration: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
      analysis: analysisRow?.savedTsAnalysis || null };
  }
  function snapshot(t, job) {
    const data = saved(t);
    if (data.analysis && job?.target.identity === t.identity && job.source &&
        !sameFile(data.analysis.file, job.source.fingerprint)) data.analysis = { ...data.analysis, stale: true };
    const thumbnail = thumb().getStatus(t.id);
    return { maintenanceVersion: 1, id: t.id, path: t.registeredPath, historical: t.historical,
      roots: files.roots().map(root => ({ id: root.id || 'default', name: root.name, path: root.configuredPath })),
      fileMissing: t.fileMissing || null,
      file: t.fileMissing ? { state: 'missing', checkedAt: t.fileMissing.checkedAt } : job?.target.identity === t.identity ? job.file : { state: 'assumed' },
      ffprobe: { state: data.duration ? 'complete' : 'missing', seconds: data.duration },
      thumbnail, analysis: data.analysis, split: splitView(splits.findLast(split => split.id === t.id)),
      job: job ? { status: job.status, action: job.action, stage: job.stage, createdAt: job.createdAt,
        waitReason: job.status === 'queued' ? options.waitReason?.(job.action === 'run' &&
          (job.tasks.ts.selected || job.tasks.ts.redo)) || null : null,
        ...(job.action === 'split-check' && job.split ? { split: splitPlanView(job) } : {}),
        stages: job.stages, tasks: job.tasks, message: job.message || '', search: job.search, candidate: job.candidate } : null };
  }
  function splitPlanView({ split, token }) {
    return { token, directory: split.directory, conflicts: split.conflicts, needBytes: split.needBytes, freeBytes: split.freeBytes,
      parts: split.parts.map(({ kind, name, cut, seconds, bytes }) => ({ kind, name, at: cut.at, seconds, bytes })) };
  }
  function splitView(split) {
    if (!split) return null;
    const { status, message, queuedAt, startedAt, finishedAt, done, parts, writtenBytes, needBytes } = split;
    return { status, message, queuedAt, startedAt, finishedAt, done, total: parts.length, writtenBytes, needBytes,
      waitReason: status === 'queued' || status === 'running' && active?.split !== split ? options.importBlocked?.() ? 'recording' : 'post-processing' : null };
  }
  function requestSplit(t, input) {
    const checked = jobs.get(t.id);
    if (input.action === 'split-cancel') {
      const split = splits.find(item => item.id === t.id && splitOpen(item));
      if (!split) fail('中止できる分割がありません。すでに完了しています。');
      if (active?.split === split && active.committing) fail('分けた録画を登録しているところです。');
      split.cancelled = true;
      if (active?.split === split) active.child?.kill('SIGKILL');
      else void endSplit(split, 'cancelled', '分割を中止しました。');
      return snapshot(t, checked);
    }
    if (stopped) fail('Operator停止中です。');
    if (splits.some(item => item.id === t.id && splitOpen(item))) fail('この録画は分割中です。');
    if (!checked?.split || checked.token !== input.token || checked.target.identity !== t.identity) {
      fail('分割の内容を確認し直してください。');
    }
    if (checked.split.conflicts.length) fail('同じ名前のファイルがあります: ' + checked.split.conflicts[0]);
    if (checked.split.needBytes > checked.split.freeBytes) fail('空き容量が足りません。');
    if (splits.filter(splitOpen).length >= SPLIT_LIMIT) fail('分割の登録が多すぎます。完了後に再操作してください。');
    const { directory, fingerprint, parts, needBytes } = checked.split;
    splits.push({ id: t.id, token: checked.token, title: t.program.title || t.id, directory, fingerprint, needBytes,
      parts: parts.map((part, index) => ({ ...part, index })).filter(part => part.kind !== 'skip'),
      done: 0, writtenBytes: 0, status: 'queued', queuedAt: Date.now(), startedAt: null, finishedAt: null, retryAt: 0, message: '' });
    while (splits.length > SPLIT_LIMIT * 2 && !splitOpen(splits[0])) splits.shift();
    delete checked.token; // One check, one split.
    logSplit(splits.at(-1), `queued ${splits.at(-1).parts.length} parts in ${directory}`);
    options.wake();
    return snapshot(t, checked);
  }
  const logSplit = (split, text) => options.log?.(`SPLIT: #${split.id} ${text}`);
  async function endSplit(split, status, message = '') {
    split.status = status; split.message = message; split.finishedAt = Date.now();
    logSplit(split, `${status} ${split.done}/${split.parts.length} parts${message ? ' (' + message + ')' : ''}`);
    if (status !== 'complete') {
      try {
        logSplit(split, `removed ${await removeSplit(split.directory, split.token)} unfinished files`);
        if (status === 'failed') split.message += `（${split.done} / ${split.parts.length}本まで書いた分は片付けました）`;
      }
      catch (error) { options.log?.('WARNING: split leftovers: ' + errorText(error)); }
    }
    if (status !== 'cancelled') options.onTaskCompleted?.('split', split.title, status, split.startedAt || split.queuedAt, split.id,
      status === 'complete' ? `${split.title}・${split.parts.length}本` : `${split.title}・${split.message}`);
  }
  // Only reads a little around each cut, so it does not wait behind long work such as another split.
  async function checkSplit(job) {
    splitChecks.add(job);
    try {
      job.split = await diskRequest(job, 'split-check', { split: job.plan });
      job.token = randomUUID();
      job.status = 'complete';
    } catch (error) { job.status = 'failed'; job.message = errorText(error); }
    finally { job.stage = null; splitChecks.delete(job); }
  }
  function cancelCheck(job) { job.cancelled = true; job.child?.kill('SIGKILL'); }
  async function stepSplit(split, job) {
    const { directory, fingerprint, token } = split;
    const part = split.parts[split.done];
    const before = split.writtenBytes;
    job.onProgress = bytes => { split.writtenBytes += bytes; };
    try {
      // The ledger may have moved on since the last part; the file itself is compared each time.
      try { job.target = files.target(split.id); }
      catch (error) {
        logSplit(split, 'source: ' + errorText(error));
        fail('元の録画を確認できないため、分割できませんでした。削除された可能性があります。');
      }
      if (part) {
        const result = await diskRequest(job, 'split-part', { live: splits.filter(splitOpen).map(item => item.token),
          split: { directory, fingerprint, token, index: part.index, part: { cut: part.cut, next: part.next } } });
        // A recording started: this part is written again later.
        if (result.status === 'deferred') { split.writtenBytes = before; return; }
        split.writtenBytes = before + part.bytes;
        split.done++;
        logSplit(split, `wrote ${split.done}/${split.parts.length} ${part.name}`);
        if (split.cancelled) throw new Error('');
        return;
      }
      const result = await diskRequest(job, 'split-finish', { split: { directory, fingerprint, token,
        parts: split.parts.map(({ index, name, program, seconds }) => ({ index, name, program, seconds })) } });
      if (result.status === 'deferred') { split.retryAt = Date.now() + 15000; return; }
      changed();
      await endSplit(split, 'complete');
      options.scheduleImportMatch?.();
    } catch (error) {
      if (stopped) return;
      if (split.cancelled) await endSplit(split, 'cancelled', '分割を中止しました。');
      else await endSplit(split, 'failed', errorText(error));
    }
  }
  function runNextSplit() {
    const split = splits.find(splitOpen);
    if (!split || stopped || isBusy() || queue.length || !options.canStart() || options.importBlocked?.()) return false;
    const delay = Math.max(options.importDelay?.() || 0, split.retryAt - Date.now());
    if (delay > 0) { options.wake(delay); return false; }
    const job = { id: split.id, split, allImport: true, stages: {}, createdAt: Date.now() };
    active = job;
    split.status = 'running';
    split.startedAt ??= Date.now();
    void stepSplit(split, job).finally(() => { active = null; options.wake(); });
    return true;
  }
  // Manual "checked by playback" verdict for DROP/TS findings. Stored beside the
  // analysis result (never inside it) with the fingerprint the reviewer saw;
  // any later change to the findings or file makes the verdict lapse.
  async function reviewTs(t, input) {
    if (!['ok', 'clear'].includes(input.verdict)) fail('確認結果が不正です。', 'invalid_request');
    let changed = false;
    await files.save(t, current => {
      const rows = [current.recorded.find(row => String(row.id) === current.id && row.recorded === current.program.recorded),
        current.program, ...current.linked.flatMap(row => [row, row.recordingResult, row.program, row.recorded])].filter(Boolean);
      const analysis = rows.find(row => row.savedTsAnalysis?.result)?.savedTsAnalysis;
      if (!analysis) fail('TS解析結果がありません。');
      if (input.verdict === 'ok' && !(analysis.result.completed === true && analysis.result.status === 'SUSPECT')) {
        fail('異常が検出された解析結果だけを問題なしにできます。', 'invalid_request');
      }
      if (input.verdict === 'clear') {
        if (!analysis.review) return null;
        const { review, ...rest } = analysis;
        changed = true;
        return { savedTsAnalysis: rest };
      }
      const dropRow = rows.find(row => row.mirakurunDrop && typeof row.mirakurunDrop === 'object');
      const item = { savedTsAnalysis: analysis,
        mirakurunDrop: dropRow ? { dropTotal: resolverDropTotal(dropRow.mirakurunDrop) } : null };
      const fingerprint = tsAnalysisReview.reviewFingerprint(item);
      if (!fingerprint || fingerprint !== input.fingerprint) fail('解析結果が更新されています。再表示してから確認してください。', 'conflict');
      changed = true;
      return { savedTsAnalysis: { ...analysis, review: { verdict: 'ok', fingerprint, reviewedAt: Date.now() } } };
    });
    return { maintenanceVersion: 1, tsReview: true, changed, ...state(t.id) };
  }
  function state(id) { const t = files.target(id); return snapshot(t, jobs.get(id)); }
  function isBusy() { return active !== null || activeAuto !== null || activeAutoThumbnail !== null; }
  function thumbnailSummary(remainingIds) {
    try { return options.getThumbnailSummary(remainingIds); }
    catch (error) {
      thumbnailPaused = true;
      thumbnailError = 'サムネイル候補を確認できません: ' + errorText(error);
      return { remaining: null, candidate: null };
    }
  }
  function autoThumbnailStatus(remainingIds) {
    const summary = thumbnailSummary(remainingIds);
    const held = options.isHeld?.() === true;
    return { autoThumbnailVersion: 1, paused: thumbnailPaused, held, error: thumbnailError, remaining: summary.remaining,
      state: activeAutoThumbnail ? 'running' : held ? 'held' : thumbnailPaused ? 'paused' : summary.remaining === 0 ? 'complete' : 'waiting',
      current: activeAutoThumbnail ? { id: activeAutoThumbnail.id, title: activeAutoThumbnail.title } : null };
  }
  function interruptAutoThumbnail(reason) {
    if (!activeAutoThumbnail || activeAutoThumbnail.cancelled) return;
    activeAutoThumbnail.cancelled = true;
    activeAutoThumbnail.message = reason;
    activeAutoThumbnail.child?.kill('SIGKILL');
    if (activeAutoThumbnail.library) options.libraryThumbnails.interrupt();
    else thumb().cancel(activeAutoThumbnail.id, 'interrupted');
  }
  // A library MP4 has no recording entry: only its thumbnail is made, in the same turn and under the same pause.
  function startLibraryThumbnail(entry) {
    if (stopped || thumbnailPaused || isBusy() || queue.length || !options.canStart() || !options.thumbnailAllowed()) return false;
    const job = activeAutoThumbnail = { id: entry.id, title: entry.title, library: true, cancelled: false, createdAt: Date.now() };
    options.libraryThumbnails.fill(entry.id).catch(error => ({ reason: errorText(error) })).then(result => {
      if (result.interrupted || result.absent) return;
      if (result.reason) options.log?.('WARNING: AUTO THUMBNAIL: ' + entry.id + ' (' + result.reason + ')');
      options.onTaskCompleted?.('thumbnail', job.title, result.reason ? 'failed' : 'complete', job.createdAt, job.id, result.reason || '');
    }).finally(() => { activeAutoThumbnail = null; options.wake(); });
    return true;
  }
  function startAutoThumbnail(record) {
    const imported = record.importSource === 'ts';
    if (stopped || thumbnailPaused || isBusy() || queue.length || !options.canStart() || !options.thumbnailAllowed() ||
        imported && options.importBlocked?.()) return false;
    let target;
    try {
      target = files.target(String(record.id));
      if (target.fileMissing || target.program.recorded !== record.recorded) throw new Error('録画台帳の対象が変更されています。');
    } catch (error) { thumb().markFailed(record.id, errorText(error)); options.wake(); return false; }
    const job = { id: String(record.id), title: record.title || record.fullTitle || '', target,
      stage: 'file', child: null, cancelled: false, createdAt: Date.now(), imported };
    activeAutoThumbnail = job;
    Promise.resolve().then(async () => {
      try {
        if (imported && options.importBlocked?.()) return;
        job.source = await diskRequest(job, 'autoThumbnailSource');
        if (job.source.state === 'failed') throw new Error(job.source.message);
        if (job.source.state === 'missing') {
          thumb().markSourceMissing(job.id);
          options.log?.('AUTO THUMBNAIL: source missing #' + job.id);
          return;
        }
        if (stopped || job.cancelled || thumbnailPaused || !options.thumbnailAllowed() || imported && options.importBlocked?.()) return;
        job.stage = 'thumbnail';
        await new Promise((resolve, reject) => {
          thumbnailWait = { id: job.id, resolve, reject };
          const result = thumb().enqueue({ id: job.id, inputPath: job.source.real,
            durationSeconds: saved(target).duration,
            percent: 35, replace: false,
            validate: async () => {
              if (stopped || job.cancelled) throw new Error('サムネイル自動補完を中断しました。');
              files.assertTarget(target);
              const current = await inspectAutoFile(job, record.recorded);
              if (!sameFile(job.source.fingerprint, current.fingerprint)) throw new Error('録画ファイルが変更されました。');
            }
          });
          if (result.reason === 'existing') resolve();
          else if (!result.accepted) reject(new Error(result.reason));
        }).finally(() => { thumbnailWait = null; });
      } catch (error) {
        if (!stopped && !job.cancelled) {
          thumb().markFailed(job.id, errorText(error));
          options.log?.('WARNING: AUTO THUMBNAIL: ' + errorText(error));
        }
      }
    }).finally(() => { activeAutoThumbnail = null; options.wake(); });
    return true;
  }
  function monitorState({ pendingLimit = 5, includeActiveStages = false } = {}) {
    const names = job => job.action === 'run' ? ['ffprobe', 'thumbnail', 'ts'].filter(name =>
      job.tasks?.[name]?.selected || job.tasks?.[name]?.redo) : [];
    const pendingCounts = { ffprobe: 0, thumbnail: 0, ts: 0 };
    const pendingJobs = [];
    for (const job of queue) {
      for (const name of names(job)) {
        pendingCounts[name]++;
        if (pendingJobs.length < pendingLimit) pendingJobs.push({ id: job.id, type: name, queuedAt: job.createdAt });
      }
    }
    if (includeActiveStages && active) {
      for (const name of names(active)) {
        if (!active.stages[name]) pendingJobs.push({ id: active.id, type: name, queuedAt: active.createdAt });
      }
    }
    return { pendingCounts, pendingJobs, activeTask: active?.stages[active.stage]?.state === 'running' ?
      { id: active.id, type: active.stage } : null,
      autoTsId: activeAuto?.id, autoTsPaused: autoPaused, autoThumbnailId: activeAutoThumbnail?.id,
      active: active ? { id: active.id,
      type: ['ffprobe', 'thumbnail', 'ts'].includes(active.stage) ? active.stage : names(active)[0] || 'maintenance',
      startedAt: active.startedAt || active.createdAt } : null };
  }
  function autoStatus(remainingIds) {
    const { counts } = options.getAutoSummary(remainingIds);
    const enabled = options.autoEnabled === true;
    return {
      autoAnalysisVersion: 1, enabled, paused: autoPaused, held: options.isHeld?.() === true,
      state: !enabled ? 'disabled' : activeAuto ? 'running' : options.isHeld?.() ? 'held' : autoPaused ? 'paused' : active ? 'manual-running' :
        options.autoWaitReason() || 'idle',
      counts, error: autoError,
      current: activeAuto ? { id: activeAuto.id, title: activeAuto.title,
        size: activeAuto.source?.size || null, bytesRead: activeAuto.bytesRead || 0, stage: activeAuto.stage } : null
    };
  }
  function interruptAuto(reason) {
    if (!activeAuto || activeAuto.cancelled) return;
    activeAuto.cancelled = true;
    activeAuto.message = reason;
    activeAuto.child?.kill('SIGKILL');
  }
  function inspectAutoFile(job, filename) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync('/usr/bin/ionice')) return reject(new Error('低I/O優先度で実行するioniceがありません。'));
      const child = childProcess.fork(path.join(options.root, 'lib/recorded-auto-file-worker.js'), [], {
        execPath: '/usr/bin/ionice', execArgv: ['-c', '3', process.execPath], stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      });
      job.child = child;
      let response = null, failure = null, stderr = '';
      const timer = setTimeout(() => {
        failure = new Error('録画ファイル確認の120秒期限に達しました。');
        child.kill('SIGKILL');
      }, 120000);
      try { if (child.pid) os.setPriority(child.pid, 19); }
      catch (error) { failure = error; child.kill('SIGKILL'); }
      child.stderr.on('data', data => { stderr = (stderr + data).slice(-1024); });
      child.once('error', error => { failure = error; });
      child.on('message', message => { response = message; });
      child.once('close', () => {
        clearTimeout(timer);
        job.child = null;
        if (failure) return reject(failure);
        if (!response?.ok) return reject(Object.assign(new Error(response?.message || stderr || '録画ファイルを確認できませんでした。'), { code: response?.code }));
        resolve(response.file);
      });
      child.send({ root: options.root, config: options.config, filename }, error => {
        if (error) { failure = error; child.kill('SIGKILL'); }
      });
    });
  }
  // Notes in the ledger that the file is gone, so that nothing is tried on it again.
  // False when that cannot be told or saved.
  async function recordMissing(job) {
    try {
      job.target = files.target(job.id);
      if ((await diskRequest(job, 'recordMissing')).state !== 'missing') return false;
      job.target = files.target(job.id);
      changed();
      return true;
    } catch (error) {
      options.log?.('WARNING: missing file not noted: #' + job.id + ' (' + errorText(error) + ')');
      return false;
    }
  }
  function startAuto(record) {
    const imported = record.importSource === 'ts';
    if (!options.autoEnabled || stopped || autoPaused || isBusy() || queue.length ||
        !options.canStart() || !options.autoAllowed() || imported && options.importBlocked?.()) return false;
    const job = { id: String(record.id), title: record.title || record.fullTitle || '',
      stage: 'file', startedAt: Date.now(), source: null, child: null, cancelled: false, timedOut: false, imported };
    activeAuto = job;
    Promise.resolve().then(async () => {
      let result;
      try {
        if (imported && options.importBlocked?.()) return;
        job.source = await inspectAutoFile(job, record.recorded);
        if (stopped || job.cancelled || autoPaused || !options.autoAllowed() || imported && options.importBlocked?.()) return;
        job.stage = 'running';
        try { result = await analyze(job); }
        catch (error) { result = { status: 'ERROR', completed: false, error: errorText(error) }; }
        if (stopped || job.cancelled && !job.timedOut) return;
        if (job.timedOut) {
          result = { status: 'ERROR', completed: false, error: job.message };
        } else {
          const current = await inspectAutoFile(job, job.source.absolute);
          if (!sameFile(job.source.fingerprint, current.fingerprint)) {
            throw new Error('TS解析中に録画ファイルが変更されました。');
          }
          if (!result.completed) result = { status: 'ERROR', completed: false,
            error: result.error || result.stopReason || 'TS解析を完了できませんでした。' };
        }
      } catch (error) {
        if (stopped || job.cancelled && !job.timedOut) return;
        if (error.code === 'ENOENT' && await recordMissing(job)) {
          options.log?.('AUTO TS: source missing #' + job.id);
          return;
        }
        if (stopped || job.cancelled) return;
        result = { status: 'ERROR', completed: false, error: errorText(error) };
      }
      if (stopped || job.cancelled && !job.timedOut || imported && options.importBlocked?.()) return;
      try {
        const saved = await files.saveAutoAnalysis(record, {
          checkedAt: Date.now(), registeredPath: record.recorded,
          file: job.source?.fingerprint || { path: path.resolve(options.root, record.recorded) }, result
        });
        if (saved) options.onCompleted?.({ id: job.id, title: job.title, mode: 'auto',
          status: result.status === 'ERROR' ? 'failed' : result.status === 'SUSPECT' ? 'suspect' : 'complete',
          startedAt: job.startedAt });
        // Also refresh when another writer already completed or removed this entry.
        changed();
        options.log?.('AUTO TS: ' + result.status + ' #' + job.id);
      } catch (error) {
        // A ledger failure cannot be persisted as a per-file failure. Stop automatic
        // work rather than re-reading the same TS indefinitely.
        autoPaused = true;
        autoError = '解析結果を保存できませんでした: ' + errorText(error);
        options.log?.('ERROR: AUTO TS: ' + autoError);
      }
    }).finally(() => {
      activeAuto = null;
      options.wake();
    });
    return true;
  }
  function currentThumbnail(job) {
    const current = active || activeAutoThumbnail;
    return current?.id === job.id && current.stage === 'thumbnail' &&
      [current.source?.real, current.target.program.recorded].includes(job.inputPath);
  }
  function nextRequestedAt() { return queue.length ? queue[0].createdAt : Infinity; }
  function scheduleWake(delay) {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => {
      wakeTimer = null; expire(); options.wake();
      if (!stopped && queue.length) scheduleWake(queue[0].createdAt + WAIT_MS - Date.now());
    }, Math.max(1, Math.min(delay, WAIT_MS)));
  }
  function expire() {
    for (let index = queue.length - 1; index >= 0; index--) {
      const job = queue[index];
      if (Date.now() - job.createdAt < WAIT_MS) continue;
      queue.splice(index, 1);
      job.stage = null;
      job.status = 'failed'; job.message = '実行待ちの10分期限が切れました。録画が落ち着いてから再実行してください。';
      // A batch item that could not start in time goes back to the batch and is tried again later.
      if (job.batchId && batch?.id === job.batchId && batch.current === job.id) { batch.current = null; batch.next--; }
    }
  }
  function importMatchFinished(readMatch) {
    void folderImport.matchFinished(readMatch);
  }
  function runImportStep(next, folderImportStep) {
    if (stopped || isBusy() || queue.length || !options.canStart()) return false;
    return next((task, allImport) => {
      const job = { id: 'folder-import', folderImport: folderImportStep, allImport, stages: {}, createdAt: Date.now() };
      active = job;
      void task((action, input) => diskRequest(job, action, input)).finally(() => {
        active = null;
        if (stopped && folderImportStep && allImport) closeAllWorker();
        options.wake();
      });
    });
  }
  function runNextFolderImport() { return runImportStep(folderImport.next, true); }
  function runNextImportMatch() { return runImportStep(folderImport.nextMatch, false); }
  function interruptImportForRecording() {
    if (active?.allImport && active.child && !active.committing && !active.recordingInterrupted) {
      active.recordingInterrupted = true;
      if (active.diskAction === 'import-candidates') active.child.send({ suspend: true }, () => {});
      else active.child.kill('SIGKILL');
    }
    if (activeAuto?.imported) interruptAuto('録画優先による取り込み後のTS解析中断');
    if (activeAutoThumbnail?.imported) interruptAutoThumbnail('録画優先による取り込み後のサムネイル中断');
  }
  function request(input) {
    if (typeof input.action === 'string' && input.action.startsWith('folder-import-')) return folderImport.request(input, files.roots());
    if (input.action === 'thumbnail-auto-status') return autoThumbnailStatus();
    if (input.action === 'thumbnail-auto-pause') {
      thumbnailPaused = true; interruptAutoThumbnail('自動補完を一時停止しました。'); return autoThumbnailStatus();
    }
    if (input.action === 'thumbnail-auto-resume') {
      thumbnailPaused = false; thumbnailError = null; options.wake(); return autoThumbnailStatus();
    }
    if (input.action === 'batch-request') return requestBatch(input);
    if (input.action === 'batch-cancel') return cancelBatch(String(input.batchId || ''));
    if (input.action === 'auto-status') return autoStatus();
    if (input.action === 'auto-pause') { autoPaused = true; return autoStatus(); }
    if (input.action === 'auto-resume') { autoPaused = false; autoError = null; options.wake(); return autoStatus(); }
    let percent;
    try { percent = extractionPercent(input.percent); }
    catch (error) { fail(error.message, 'invalid_request'); }
    const t = files.target(String(input.id || ''));
    if (input.action === 'state') return state(t.id);
    if (input.action === 'ts-review') return reviewTs(t, input);
    if (['split', 'split-cancel'].includes(input.action)) return requestSplit(t, input);
    if (!['run', 'verify', 'search', 'apply', 'split-check'].includes(input.action)) fail('操作が不正です。', 'invalid_request');
    if (input.action === 'run' && t.fileMissing) fail('行方不明の録画です。明示的に捜索・復帰してから実行してください。');
    if (stopped) fail('Operator停止中です。');
    expire();
    const previous = jobs.get(t.id);
    // Checked again with other times: the answer to the earlier ones is no longer wanted.
    if (input.action === 'split-check' && splitChecks.has(previous)) cancelCheck(previous);
    else if (previous && ['queued', 'running'].includes(previous.status)) return snapshot(t, previous);
    if (input.action !== 'split-check' && queue.length >= 16) fail('個別確認が混雑しています。後ほど再試行してください。');
    const tasks = {};
    for (const name of ['ffprobe', 'thumbnail', 'ts']) tasks[name] = { selected: input.tasks?.[name] === true, redo: input.redo?.[name] === true };
    if (input.action === 'run' && (tasks.ts.selected || tasks.ts.redo) && activeAuto) {
      fail('自動TS解析中です。解析完了後に手動解析を実行してください。');
    }
    if (input.action === 'run') {
      const data = saved(t);
      const known = previous?.target.identity === t.identity && previous.file?.state === 'present';
      const complete = { ffprobe: !!data.duration, thumbnail: thumb().getStatus(t.id).available,
        ts: !!data.analysis?.result?.completed && known && sameFile(data.analysis.file, previous.source?.fingerprint) };
      const names = Object.keys(tasks);
      if (names.every(name => !tasks[name].redo && (!tasks[name].selected || known && complete[name]))) {
        const noop = { id: t.id, target: t, action: 'run', status: 'complete', stage: null,
          createdAt: Date.now(), tasks, stages: {}, file: known ? previous.file : { state: 'unchecked' },
          source: known ? previous.source : null, message: '補完が必要な項目はありません。' };
        jobs.set(t.id, noop);
        return snapshot(t, noop);
      }
    }
    if (input.action === 'apply' && input.confirm !== true) fail('新旧パスを確認し、反映を承認してください。', 'invalid_request');
    if (input.action === 'search' && (!Array.isArray(input.selectedIds) || !input.selectedIds.length)) fail('捜索先を選択してください。', 'invalid_request');
    const job = { id: t.id, target: t, action: input.action, path: input.path, token: input.token, plan: input.split,
      selectedIds: Array.isArray(input.selectedIds) ? input.selectedIds.filter(id => typeof id === 'string').slice(0, 64) : [],
      tasks, percent, createdAt: Date.now(), status: 'queued', stage: 'waiting', stages: {},
      file: previous?.target.identity === t.identity ? previous.file : { state: 'unchecked' },
      source: previous?.target.identity === t.identity ? previous.source : null };
    jobs.set(t.id, job);
    if (job.action === 'split-check') {
      job.status = 'running';
      dropOldJobs();
      void checkSplit(job);
      return snapshot(t, job);
    }
    queue.push(job);
    interruptAutoThumbnail('手動メンテナンスを優先するため自動補完を中断しました。');
    dropOldJobs();
    options.wake();
    scheduleWake(queue[0].createdAt + WAIT_MS - Date.now());
    return snapshot(t, job);
  }
  function dropOldJobs() {
    for (const [id, value] of jobs) if (jobs.size > 128 && !['queued', 'running'].includes(value.status)) jobs.delete(id);
  }
  function batchStatus() {
    if (!batch) return null;
    const { ids, ...value } = batch;
    return { ...value, total: ids.length, remaining: ids.length - batch.next + (batch.current ? 1 : 0),
      pendingIds: ids.slice(batch.next) };
  }
  function requestBatch(input) {
    if (stopped) fail('Operator停止中です。');
    if (batch && ['queued', 'running'].includes(batch.status)) fail('まとめて頼んだ処理が残っています。完了後に再操作してください。');
    if (!BATCH_KINDS.has(input.kind)) fail('処理の種類が不正です。', 'invalid_request');
    const ids = Array.isArray(input.ids) ? [...new Set(input.ids.filter(id => typeof id === 'string' && id))] : [];
    if (!ids.length || ids.length > BATCH_LIMIT) fail('対象の録画を指定してください。', 'invalid_request');
    // Only recordings in the ledger; the files are checked again when each one runs.
    for (const id of ids) files.target(id);
    batch = { id: randomUUID(), kind: input.kind, ids, next: 0, current: null, complete: 0, failed: 0,
      status: 'queued', queuedAt: Date.now(), startedAt: null, finishedAt: null };
    options.wake();
    return batchStatus();
  }
  function cancelBatch(id) {
    if (!batch || batch.id !== id || batch.status !== 'queued') fail('取り消せる登録がありません。すでに始まっているか、完了しています。');
    batch.status = 'cancelled';
    batch.finishedAt = Date.now();
    return batchStatus();
  }
  function finishBatch() {
    batch.status = 'complete';
    batch.finishedAt = Date.now();
    options.onBatchCompleted?.(batchStatus());
  }
  // Moves the next batch item into the queue. Called by runNext when the queue is empty.
  function pullBatch() {
    if (!batch || !['queued', 'running'].includes(batch.status) || batch.current || queue.length || isBusy()) return;
    if (options.isHeld?.() || options.importBlocked?.() || options.delay(batch.kind === 'ts') > 0) return;
    while (batch.next < batch.ids.length) {
      const id = batch.ids[batch.next++];
      let t;
      try { t = files.target(id); } catch (_) { batch.failed++; continue; }
      if (t.fileMissing) { batch.failed++; continue; }
      const previous = jobs.get(t.id);
      const tasks = { ffprobe: { selected: false, redo: false },
        thumbnail: { selected: false, redo: batch.kind === 'thumbnail' }, ts: { selected: false, redo: batch.kind === 'ts' } };
      const job = { id: t.id, target: t, action: 'run', tasks, percent: undefined, selectedIds: [], batchId: batch.id,
        createdAt: Date.now(), status: 'queued', stage: 'waiting', stages: {},
        file: previous?.target.identity === t.identity ? previous.file : { state: 'unchecked' },
        source: previous?.target.identity === t.identity ? previous.source : null };
      jobs.set(t.id, job);
      dropOldJobs();
      queue.push(job);
      batch.current = t.id;
      if (batch.status === 'queued') { batch.status = 'running'; batch.startedAt = Date.now(); }
      return;
    }
    finishBatch();
  }
  function check(job) {
    if (stopped || job.cancelled) fail('録画優先のため中断しました。再実行できます。');
    if (Date.now() - job.createdAt > WAIT_MS) fail('個別確認の待機・確認期限が切れました。再実行してください。');
  }
  async function delayUntilReady(job, ts = false) {
    check(job);
    const delay = options.delay(ts);
    if (delay > 0) fail('録画開始・切替が近いため処理を中断しました。再実行してください。');
  }
  async function stage(job, name, fn) {
    job.stage = name;
    job.stages[name] = { state: 'checking' };
    try {
      await delayUntilReady(job, name === 'ts');
      await assertSource(job);
      await delayUntilReady(job, name === 'ts');
      job.stages[name] = { state: 'running' };
      const result = await fn();
      job.stages[name] = { state: 'complete' };
      return result;
    } catch (error) {
      job.stages[name] = { state: job.cancelled ? 'interrupted' : 'failed', message: errorText(error) };
      job.message = errorText(error);
      return null;
    }
  }
  function thumbnailStatus(id, value) {
    if (!thumbnailWait || thumbnailWait.id !== id) return;
    if (value.status === 'complete') thumbnailWait.resolve(value);
    else if (!['queued', 'processing'].includes(value.status)) thumbnailWait.reject(new Error('サムネイル: ' + (value.reason || value.status)));
  }
  async function generateThumbnail(job) {
    if (['queued', 'processing'].includes(thumb().getStatus(job.id).status)) {
      await new Promise((resolve, reject) => {
        thumbnailWait = { id: job.id, resolve, reject };
        thumb().resume();
      }).finally(() => { thumbnailWait = null; });
      if (!job.tasks.thumbnail.redo) return;
      await assertSource(job);
    }
    return new Promise((resolve, reject) => {
      thumbnailWait = { id: job.id, resolve, reject };
      const result = thumb().enqueue({ id: job.id, inputPath: job.source.real,
        percent: job.percent,
        durationSeconds: saved(job.target).duration,
        replace: job.tasks.thumbnail.redo,
        validate: () => assertSource(job)
      });
      if (result.reason === 'existing') resolve(thumb().getStatus(job.id));
      else if (!result.accepted) reject(new Error('サムネイル要求を受け付けられません: ' + result.reason));
    }).finally(() => { thumbnailWait = null; });
  }
  function analyze(job) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync('/usr/bin/ionice')) return reject(new Error('低I/O優先度で実行するioniceがありません。'));
      const child = childProcess.spawn('/usr/bin/ionice', ['-c', '3', process.execPath,
        path.join(options.root, 'tools/ts-analyzer.js'), '--json', ...(activeAuto === job ? ['--progress'] : []), job.source.real], { stdio: ['ignore', 'pipe', 'pipe'] });
      job.child = child;
      let stdout = '', stderr = '', error = null;
      try { if (child.pid) os.setPriority(child.pid, 19); } catch (cause) { error = cause; child.kill('SIGKILL'); }
      const deadline = setTimeout(() => { job.cancelled = true; job.timedOut = true; job.message = 'TS解析の実行上限60分に達しました。'; child.kill('SIGKILL'); }, 60 * 60 * 1000);
      child.stdout.on('data', data => {
        stdout += data;
        if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) { error = new Error('解析結果が出力上限を超えました。'); child.kill('SIGKILL'); }
      });
      let progressText = '';
      child.stderr.on('data', data => {
        const value = progressText + data.toString();
        const lines = value.split('\n');
        progressText = lines.pop().slice(-512);
        for (const line of lines) {
          if (activeAuto === job && /^TS_PROGRESS [0-9]+$/.test(line)) {
            job.bytesRead = Number(line.slice(12));
          } else {
            stderr = (stderr + line + '\n').slice(-2048);
          }
        }
      });
      child.once('error', cause => { error = cause; });
      child.once('close', code => {
        clearTimeout(deadline); job.child = null;
        if (job.cancelled || stopped) return resolve({ status: 'INCOMPLETE', completed: false, stopReason: job.message || 'Operator停止による中断' });
        try {
          if (error) throw error;
          const result = JSON.parse(stdout.trim());
          if (![0, 1, 2].includes(code) || !['NO_FINDINGS', 'SUSPECT', 'INCOMPLETE'].includes(result.status)) {
            throw new Error(result.error || stderr || 'TS解析に失敗しました。');
          }
          resolve(result);
        } catch (cause) { reject(cause); }
      });
    });
  }
  async function execute(job) {
    check(job);
    job.status = 'running';
    const t = files.assertTarget(job.target);
    job.target = t;
    if (job.action === 'verify') { job.candidate = keepTicket(await diskRequest(job, 'verify', { path: job.path })); return; }
    if (job.action === 'apply') {
      const ticket = tickets.get(job.token);
      if (!ticket || ticket.expiresAt < Date.now() || ticket.identity !== t.identity) fail('候補の確認期限が切れたか、録画履歴が変わりました。再確認してください。');
      await diskRequest(job, 'apply', { ticket });
      tickets.delete(job.token);
      job.target = files.target(job.id);
      if (job.target.program.recorded !== t.program.recorded) thumb().cancel(t.id);
      changed();
    }
    if (job.action === 'search') {
      job.search = await diskRequest(job, 'search', { selectedIds: job.selectedIds });
      job.search.candidates.forEach(keepTicket);
      if (job.search.persisted) { job.target = files.target(job.id); job.file = { state: 'missing' }; changed(); }
      return;
    }
    job.stage = 'file';
    job.file = await diskRequest(job, 'inspect');
    if (job.file.state !== 'present') {
      job.message = job.file.message;
      if (job.action === 'run' && job.file.state === 'missing') await recordMissing(job);
      return;
    }
    job.source = job.file;
    // IPC only exposes the explicit check result, not the filesystem helper internals.
    job.file = { state: 'present', checkedAt: job.file.checkedAt, path: job.source.absolute, size: job.source.size };
    if (job.action !== 'run') return;
    let count = 0;
    for (const name of ['ffprobe', 'thumbnail', 'ts']) {
      const selected = job.tasks[name];
      if (!selected.selected && !selected.redo) continue;
      const before = saved(job.target);
      const exists = name === 'ffprobe' ? before.duration : name === 'thumbnail' ? thumb().getStatus(job.id).available :
        before.analysis?.result?.completed && sameFile(before.analysis.file, job.source.fingerprint);
      if (exists && !selected.redo) { job.stages[name] = { state: 'skipped' }; continue; }
      count++;
      if (name === 'ffprobe') await stage(job, name, async () => {
        const probed = await options.probe(job.source.real);
        const duration = typeof probed === 'number' ? probed : probed?.duration;
        if (!Number.isFinite(duration) || duration <= 0) throw new Error('ffprobeから正常な録画時間を取得できませんでした。');
        await assertSource(job);
        job.target = await files.save(job.target, { recordedDurationSeconds: duration,
          recordedBroadcastTime: tsBroadcastTime.ledgerValue(probed?.broadcastTime) }); changed();
      });
      if (name === 'thumbnail') await stage(job, name, async () => { await generateThumbnail(job); changed(); });
      if (name === 'ts') await stage(job, name, async () => {
        let result;
        try { result = await analyze(job); }
        catch (error) { result = { status: 'ERROR', completed: false, error: errorText(error) }; }
        if (result.completed || !stopped) await assertSource(job);
        else files.assertTarget(job.target); // Only an incomplete attempt is saved during shutdown; no more HDD requests.
        const analysis = { checkedAt: Date.now(), registeredPath: job.target.program.recorded, file: job.source.fingerprint, result };
        // A failed reanalysis must not discard the last completed result.
        job.target = (await files.saveAnalysis(job.target, analysis)).target; changed();
        if (!result.completed) throw new Error(result.stopReason || result.error || 'TS解析が未完了です。');
      });
      if (job.cancelled) break;
    }
    if (!count) job.message = '補完が必要な項目はありません。';
  }
  function runNext() {
    expire();
    if (!stopped && !queue.length && options.canStart()) pullBatch();
    if (stopped || isBusy() || !queue.length || !options.canStart()) return;
    const job = queue[0];
    const needsTs = job.action === 'run' && (job.tasks.ts.selected || job.tasks.ts.redo);
    const delay = options.delay(needsTs);
    if (delay > 0) { scheduleWake(Math.min(delay, job.createdAt + WAIT_MS - Date.now())); return; }
    queue.shift(); active = job; job.startedAt = Date.now();
    Promise.resolve().then(() => execute(job)).then(() => {
      job.status = Object.values(job.stages).some(stage => ['failed', 'interrupted'].includes(stage.state)) ? 'failed' : 'complete';
    }).catch(error => { job.status = 'failed'; job.message = errorText(error); }).finally(() => {
      if (job.action === 'run' && job.stages.ts) {
        options.onCompleted?.({ id: job.id, title: job.target?.program?.title || job.id,
          mode: 'manual', status: job.stages.ts.state === 'complete' ? 'complete' :
            job.stages.ts.state === 'interrupted' ? 'interrupted' : 'failed',
          startedAt: job.startedAt });
      }
      if (job.batchId && batch?.id === job.batchId) {
        if (job.status === 'complete') batch.complete++; else batch.failed++;
        batch.current = null;
        if (batch.next >= batch.ids.length) finishBatch();
      }
      job.stage = null; active = null; options.wake();
    });
  }
  function stop() {
    stopped = true;
    if (wakeTimer) clearTimeout(wakeTimer);
    for (const job of queue.splice(0)) { job.status = 'failed'; job.message = 'Operator停止のため未実行です。'; }
    // What is under way cannot be picked up again after a restart.
    for (const split of splits.filter(splitOpen)) if (!(active?.split === split && active.committing)) void endSplit(split, 'cancelled', 'Operator停止のため中止しました。');
    if (active) { active.cancelled = true; if (!active.committing) active.child?.kill('SIGKILL'); }
    splitChecks.forEach(cancelCheck);
    closeAllWorker();
    interruptAuto('Operator停止による中断');
    interruptAutoThumbnail('Operator停止による中断');
  }
  return { request, state, runNext, noteMissing: id => recordMissing({ id }), startAuto, interruptAuto, autoStatus, stop, isBusy,
    nextRequestedAt, currentThumbnail, thumbnailStatus, monitorState, batchStatus, runNextSplit,
    splitStatus: () => splits.filter(splitOpen).map(split => ({ id: split.id, title: split.title, ...splitView(split) })),
    runNextFolderImport, runNextImportMatch, runNextHandoffProbe: folderImport.nextHandoffProbe,
    dropGoneProbes: folderImport.dropGoneProbes,
    importFollowUpStatus: folderImport.followUpStatus,
    importMatchFinished, interruptImportForRecording, folderImportStatus: folderImport.status,
    startAutoThumbnail, startLibraryThumbnail, interruptAutoThumbnail, autoThumbnailStatus, thumbnailSummary };
}
module.exports = { createMaintenance };
