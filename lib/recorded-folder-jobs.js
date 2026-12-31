'use strict';
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const maintenance = require('./recorded-folder-maintenance');

// Operator owns the complete organization job and pauses its post-processing.
// File organizing (moves and renames) waits in the post-processing queue (enqueue) until the Operator starts it (startQueued).
function createJobs({ root, canStart = () => {}, renameBlocked = () => false, onDone = () => {}, compact = false }) {
  let job = null, worker = null;
  let awaitingRename = false;
  let stopping = false;
  let aborting = false;
  function get() {
    if (!job) return null;
    const value = { ...job };
    delete value.request;
    if (compact) delete value.result;
    return value;
  }
  function resume() {
    if (!awaitingRename || !worker) return;
    job.waiting = !stopping && !aborting && renameBlocked();
    if (job.waiting) return;
    awaitingRename = false;
    worker.postMessage(!stopping && !aborting);
  }
  function assertIdle() {
    if (worker !== null) throw maintenance.conflict('リネームまたは移動の処理中です。完了後に再操作してください。');
    if (job?.status === 'queued') throw maintenance.conflict('リネームまたは移動が後処理に登録済みです。完了後に再操作してください。');
  }
  function launch() {
    const id = job.id;
    job.status = 'running';
    aborting = false;
    job.startedAt = Date.now();
    job.waiting = ['rename', 'gather'].includes(job.action) && renameBlocked();
    job.progress = { ...job.progress, phase: '開始中', processed: 0 };
    try { worker = new Worker(path.join(__dirname, 'recorded-folder-worker.js'), { workerData: { root, action: job.action, ...job.request } }); }
    catch (error) { job.status = 'failed'; job.error = { message: error.message }; throw error; }
    const finish = error => {
      if (job.id !== id || job.status !== 'running') return;
      job.status = error ? 'failed' : 'complete';
      job.error = error ? { message: error.message } : null;
      // The worker may still be releasing its transaction lock. Resume only on exit.
    };
    worker.on('message', message => {
      if (job.id !== id) return;
      if (message.progress) job.progress = { ...message.progress, total: message.progress.total ?? job.progress.total };
      if (message.readyToRename) { awaitingRename = true; resume(); }
      if (message.error) finish(message.error);
      if (message.result) { job.result = message.result; finish(); }
    });
    worker.on('error', finish);
    worker.on('exit', () => {
      if (job.status === 'running') finish(new Error('処理が中断されました。未完了操作を確認してください。'));
      worker = null;
      awaitingRename = false;
      onDone(job);
    });
    return get();
  }
  function create(action, input, status) {
    const { title, total, ...request } = input;
    job = { id: randomUUID(), queuedAt: Date.now(), startedAt: null, action, status, title, waiting: false,
      progress: { phase: status === 'queued' ? '待機中' : '開始中', total, processed: 0 }, result: null, error: null, request };
  }
  function start(action, input = {}) {
    assertIdle();
    canStart(action);
    create(action, input, 'running');
    return launch();
  }
  function enqueue(action, input = {}) {
    assertIdle();
    create(action, input, 'queued');
    return get();
  }
  // Throws (and stays queued) while canStart refuses.
  function startQueued() {
    if (job?.status !== 'queued' || worker !== null) return null;
    canStart(job.action);
    return launch();
  }
  function cancel(id) {
    // Copying to another disk takes long. What has been moved stays there, and the file being copied stays where it was.
    if (job?.status === 'running' && job.action === 'gather' && job.id === id) {
      aborting = true;
      job.aborted = true;
      resume();
      return get();
    }
    if (job?.status !== 'queued' || job.id !== id) throw maintenance.conflict('取り消せる登録がありません。すでに始まっているか、完了しています。');
    job.status = 'cancelled';
    job.progress = { ...job.progress, phase: '取り消し' };
    return get();
  }
  return { get, start, enqueue, startQueued, cancel, resume, stop: () => { stopping = true; resume(); },
    isBusy: () => worker !== null, queued: () => job?.status === 'queued',
    pending: () => maintenance.pendingId(root) !== null };
}
module.exports = { createJobs };
