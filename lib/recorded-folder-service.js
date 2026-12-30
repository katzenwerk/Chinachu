'use strict';
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { locations, readOptional, persist, conflict, pendingId, evaluateRename } = require('./recorded-folder-maintenance');
const { candidates, validFormat } = require('./recorded-series-name');

function renameRows(rows) {
  return rows.map(row => ({ before: row.oldPath && path.basename(row.oldPath), after: row.newPath && path.basename(row.newPath),
    status: row.status, reason: row.reason, ...(row.kind === 'mp4' ? { kind: 'mp4' } : {}) }));
}

function renameSeriesId(input) {
  if (input.scope === 'all' && input.seriesId === undefined) return null;
  if (input.scope === undefined && typeof input.seriesId === 'string' && input.seriesId && input.seriesId.length <= 256) return input.seriesId;
  throw conflict('改名するシリーズの指定が不正です。');
}

const PREVIEW_MS = 5 * 60_000;
const activeJob = remote => ['queued', 'running'].includes(remote.job?.status) ? remote.job : null;

function createService({ root, operatorRequest, getSeries, getSeriesDetail, getRenameCandidates, getMp4RenameCandidates = async () => [], cleanerBusy, onChanged }) {
  let starting = false, lastOperatorJob = null;
  // The latest preview only, until it expires: one of all series takes over ten megabytes.
  let latestPreview = null;
  function keepPreview(preview) {
    clearTimeout(latestPreview?.timer);
    latestPreview = preview && { ...preview, timer: setTimeout(() => keepPreview(null), PREVIEW_MS).unref() };
  }
  // Linked MP4s follow the recordings: their rows come after the TS rows they may share a name with.
  const entriesForRename = async seriesId => [
    ...(seriesId === null ? await getRenameCandidates() : candidates(await getSeriesDetail(seriesId))),
    ...await getMp4RenameCandidates(seriesId)];
  async function request(input) {
    const remote = await operatorRequest({ folderOrganize: true, action: 'state' });
    if (remote.version !== 1) throw conflict('Operatorを更新・再起動してください。');
    if ((input.action === 'state' || input.action === 'rename-state') && !remote.busy && remote.job &&
        remote.job.id !== lastOperatorJob && ['complete', 'failed'].includes(remote.job.status)) {
      lastOperatorJob = remote.job.id;
      onChanged();
    }
    const paths = locations(root);
    if (input.action === 'state') {
      const job = remote.job?.action === 'rename' ? null : remote.job;
      return { version: 1, pending: remote.pending, busy: remote.busy || remote.queued === true || starting, seriesReady: remote.pending || getSeries() !== null, job,
        result: job?.status === 'complete' ? readOptional(paths.result) : null };
    }
    // 'cancel' is the post-processing panel's name for cancelling a queued rename or move.
    if (input.action === 'cancel') input = { ...input, action: 'rename-cancel' };
    if (['rename-preview', 'rename-run', 'rename-state', 'rename-cancel'].includes(input.action)) {
      if (remote.seriesRename !== true || remote.renameQueue !== true) throw conflict('ファイル名整理を利用するにはOperatorの更新・再起動が必要です。');
      if (input.action === 'rename-state') {
        if (remote.job?.action !== 'rename' || input.jobId !== remote.job.id) {
          throw conflict('登録したファイル名整理が見つかりません。Operatorが再起動した可能性があります。もう一度確認してください。');
        }
        const result = remote.job.status === 'complete' && !remote.busy ? readOptional(paths.result) : null;
        return { busy: remote.busy || remote.queued === true, job: remote.job, result: result && renameRows(result.results) };
      }
      if (input.action === 'rename-cancel') {
        return operatorRequest({ folderOrganize: true, action: 'rename-cancel', jobId: String(input.jobId || '') });
      }
      if (remote.pending) throw conflict('未完了の処理があります。録画ファイルの振り分け画面から復旧してください。');
      // Reasons that waiting does not clear: the button stays disabled and says why.
      const active = activeJob(remote);
      const blocked = active || starting || remote.busy || remote.queued ? 'リネームまたは移動が後処理に登録済みです。完了後にもう一度確認してください。' :
        cleanerBusy() ? '台帳整理の処理中です。完了後にもう一度確認してください。' : '';
      if (input.action === 'rename-preview') {
        // A rename already registered is shown as progress; other file organizing only blocks.
        if (active?.action === 'rename') return { rows: [], count: 0, blocked, job: active };
        const seriesId = renameSeriesId(input);
        const plan = await evaluateRename(root, await entriesForRename(seriesId), { saveMissing: !blocked });
        const token = randomUUID();
        keepPreview({ token, seriesId, plan });
        return { token, rows: renameRows(plan.results), count: plan.results.filter(row => row.status === 'ready').length,
          blocked: blocked || null, job: null };
      }
      if (blocked) throw conflict(blocked);
    } else if (input.action !== 'run') throw conflict('操作内容が不正です。画面を再読み込みしてください。');
    else if (remote.organizeQueue !== true) throw conflict('振り分けを利用するにはOperatorの更新・再起動が必要です。');
    if (starting || remote.busy || remote.queued) throw conflict('リネームまたは移動が後処理に登録済みです。完了後に再操作してください。');
    if (cleanerBusy()) throw conflict('台帳整理の処理中です。完了後に再操作してください。');
    starting = true;
    try {
      const id = randomUUID();
      if (input.action === 'rename-run') {
        const preview = latestPreview;
        if (!preview || preview.token !== input.token || preview.seriesId !== renameSeriesId(input)) {
          throw conflict('プレビューの期限が切れました。もう一度確認してください。');
        }
        const latest = new Map((await entriesForRename(preview.seriesId)).map(entry => [entry.id, entry]));
        const plan = { ...preview.plan, results: preview.plan.results.map(row =>
          row.action === 'rename' && JSON.stringify(latest.get(row.id)) !== JSON.stringify(row.entry) ?
            { ...row, action: 'none', status: 'failed', reason: 'プレビュー後にシリーズ・話数の紐づけが変わりました。' } : row) };
        const changes = plan.results.filter(row => row.action === 'rename');
        if (!changes.length) throw conflict('改名できる対象がありません。もう一度プレビューしてください。');
        persist(paths.request, { id, plan });
        const title = preview.seriesId === null ? '全シリーズ' : changes[0].entry.title;
        const result = await operatorRequest({ folderOrganize: true, action: 'rename', requestId: id,
          title, total: changes.length });
        if (latestPreview === preview) keepPreview(null);
        return result;
      }
      const series = getSeries();
      if (!series && !remote.pending) throw conflict('シリーズ情報を準備しています。完了後に振り分けてください。');
      // The existing Operator socket accepts small messages; do not send the full series index over IPC.
      persist(paths.request, { id, series });
      return await operatorRequest({ folderOrganize: true, action: 'run', requestId: id });
    } finally { starting = false; }
  }
  // Renames everything the preview would offer, without showing it.
  async function renameAll() {
    const selection = { scope: 'all' };
    const { blocked, count, token } = await request({ action: 'rename-preview', ...selection });
    if (blocked) throw conflict(blocked);
    if (count) await request({ action: 'rename-run', ...selection, token });
    return { count };
  }
  return { request, renameAll, validRenameFormat: validFormat, pendingId: () => pendingId(root) };
}
module.exports = { createService };
