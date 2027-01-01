import { deleteRecordedProgram } from './program-detail-client.js';
import { invalidateResources } from './api-client.js';
import { refreshStorageCapacity } from './storage-store.js';
import { loadSeriesProjection } from './series-client.js';
import { episodeRanges, episodesLostWith, episodesLostWithAll } from './series-multi-episode.js';

const DELETE_NOTE = '録画ファイルを削除します。録画履歴・元の保存先・保存済みサムネイルは台帳整理まで保持されます。この操作は元に戻せません。';
const BATCH_URL = '/api/recorded-deletion.json';
const deleting = new Map();
const listeners = new Set();
const resultListeners = new Set();

export function isRecordedDeletionPending(recordedId) {
  return deleting.has(String(recordedId ?? '').trim());
}

function pendingOperations() {
  return [...deleting.values()].filter(operation => operation.phase !== 'checking');
}

function notifyPending() {
  const snapshot = pendingOperations();
  listeners.forEach(listener => listener(snapshot));
}

export function subscribeRecordedDeletions(listener) {
  listeners.add(listener);
  listener(pendingOperations());
  return () => listeners.delete(listener);
}

export function subscribeRecordedDeletionResults(listener) {
  resultListeners.add(listener);
  return () => resultListeners.delete(listener);
}

export function receiveRecordedDeletionProgress({ token, phase } = {}) {
  if (phase !== 'lock-waiting' && phase !== 'deleting') return;
  const operation = [...deleting.values()].find(item => item.token === token && item.token !== null);
  if (!operation || operation.phase === phase) return;
  operation.phase = phase;
  notifyPending();
}

function notifyResult({ recordedId, title }, message, level, fileDeleted = false) {
  resultListeners.forEach(listener => listener({ recordedId, fileDeleted, message: `「${title}」 ${message}`, level }));
}

// What deleting a recording of several episodes takes away, for the confirmation; '' when nothing is lost.
export async function lostEpisodesNote(recordedId, eventKey) {
  if (!eventKey) return '';
  try {
    const { series } = await loadSeriesProjection({ event: eventKey });
    const lost = series.flatMap(item => episodesLostWith(item, String(recordedId)));
    return lost.length ? `この録画には複数の話が入っています。削除すると、第${episodeRanges(lost)}話の録画がなくなります。` : '';
  } catch (_) {
    return 'シリーズ情報を読めないため、ほかの話も入っている録画かどうかは確認できませんでした。';
  }
}

// Asks at once. What the deletion depends on (the ledger, the file, a recording in progress) is
// checked by the server when it deletes, so nothing here waits for it.
async function runDeletion({ recordedId, title, eventKey, signal, confirmed }) {
  const id = String(recordedId ?? '').trim();
  if (signal?.aborted || deleting.has(id)) return null;
  const initialHash = window.location.hash;
  const abandoned = () => signal?.aborted || window.location.hash !== initialHash;
  const operation = { recordedId: id, title: title || id || '録画', phase: 'checking', token: null };
  const release = () => {
    if (deleting.get(id) !== operation) return;
    deleting.delete(id);
    notifyPending();
  };
  if (!id) {
    notifyResult(operation, '録画対象を特定できません。', 'error');
    return null;
  }
  deleting.set(id, operation);
  signal?.addEventListener('abort', release, { once: true });
  notifyPending();
  let result;
  try {
    const lost = confirmed ? '' : await lostEpisodesNote(id, eventKey);
    if (abandoned()) return null;
    if (!confirmed && !window.confirm(`${operation.title}\n\n${lost && `${lost}\n\n`}${DELETE_NOTE}`)) {
      return null;
    }

    // From confirmation onward, the request and its result outlive the initiating view.
    signal?.removeEventListener('abort', release);
    operation.token = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    operation.phase = 'requesting';
    notifyPending();

    result = await deleteRecordedProgram(id, operation.token);
  } catch (error) {
    if (operation.phase === 'checking' && abandoned()) return null;
    if (error?.code === 'recorded-file-missing') {
      release();
      return removeProgramRecord({ recordedId: id }, operation.title);
    }
    const failure = error?.details?.result;
    notifyResult(operation, error?.message || '録画ファイルを削除できませんでした。',
      failure?.fileDeleted ? 'warning' : 'error', failure?.fileDeleted === true);
    return failure || null;
  } finally {
    signal?.removeEventListener('abort', release);
    release();
  }
  notifyResult(operation, result.message || '録画ファイルを削除しました。', 'activity', true);
  void result.storageRefreshPending?.then(error => {
    if (error) notifyResult(operation, `削除後の容量表示を更新できませんでした。 ${error}`, 'warning');
  });
  return result;
}

async function requestLedger(url, method = 'GET', body = undefined) {
  const response = await fetch(url, { method, body: body && JSON.stringify(body),
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, cache: 'no-store', credentials: 'same-origin' });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error?.message || result?.message || `台帳から削除できませんでした (HTTP ${response.status})`);
  return result;
}

const RECORD_REMOVAL_NOTES = {
  absent: '録画ファイルが見つかりません。録画結果と履歴を削除しますか？\n\nファイルを移動しただけの場合は、削除したあとに「ファイル取り込み」で登録し直せます（関連ルールの情報は戻りません）。',
  unknown: '保存先を確認できないため、録画ファイルが残っている可能性があります。録画結果と履歴を削除しますか？\n\nファイルは削除しません。残っていれば、保存先がつながったあとに「ファイル取り込み」で登録し直せます（関連ルールの情報は戻りません）。',
  none: '残っている録画の履歴を台帳から削除しますか？\n\n録画ファイルがなければ、履歴は元に戻せません。',
  mp4: 'このMP4をライブラリの台帳から削除しますか？\n\nファイルは削除しません。残っていれば「ファイル取り込み」で登録し直せます（手動で直したシリーズの指定は戻りません）。'
};

/**
 * Removes only the records: a recording without its file, or an MP4's library entry.
 * target is the model's actions.removeRecord. Resolves to true when removed.
 */
export async function removeProgramRecord({ recordedId = null, key = null, libraryId = null }, title) {
  const id = String(libraryId ?? recordedId ?? '').trim();
  if (!id || deleting.has(id)) return false;
  const operation = { recordedId: id, title: title || id, phase: 'checking', token: null };
  deleting.set(id, operation);
  try {
    const url = `/api/${libraryId ? 'library' : 'recorded'}/${encodeURIComponent(id)}/ledger.json`;
    const target = key ? { key } : {};
    const state = libraryId ? 'mp4' : (await requestLedger(`${url}?${new URLSearchParams(target)}`)).file;
    if (state === 'present') throw new Error('録画ファイルが残っています。「録画ファイルを削除」を使ってください。');
    if (!window.confirm(`${operation.title}\n\n${RECORD_REMOVAL_NOTES[state]}`)) return false;
    await requestLedger(url, 'DELETE', libraryId ? undefined : { ...target, file: state });
    invalidateResources(['recorded']);
    notifyResult(operation, state === 'mp4' || state === 'none' ? '台帳から削除しました。' : '録画結果と履歴を削除しました。', 'activity');
    return true;
  } catch (error) {
    notifyResult(operation, String(error?.message || error), 'error');
    return false;
  } finally {
    deleting.delete(id);
  }
}

export function deleteRecordedFromContext({ key = null, recordedId, title }, { signal } = {}) {
  return runDeletion({ recordedId, title, eventKey: key, signal });
}

// Several recordings of one series after a single confirmation. The server deletes them as one job, and
// the series and the storage are updated once at its end (lib/recorded-batch-delete.js).
// targets: [{ recordedId, title, label }]. onProgress(job) gets { total, removed, failed }.
// Resolves to the ids whose file is gone, or null when declined.
export async function deleteRecordings(series, targets, onProgress = () => {}) {
  const lost = episodesLostWithAll(series, new Set(targets.map(target => target.recordedId)));
  const lines = targets.slice(0, 15).map(target => `・${target.label}`);
  if (targets.length > lines.length) lines.push(`・ほか ${targets.length - lines.length}件`);
  if (!window.confirm(`${series.title}\n選択した録画 ${targets.length}件\n\n${lines.join('\n')}\n\n${
    lost.length ? `第${episodeRanges(lost)}話は、録画がすべてなくなります。\n\n` : ''}${DELETE_NOTE}\n\nファイルが見つからない録画と、外してあるHDDの録画は、録画結果と履歴だけを台帳から削除します。`)) return null;
  const operations = targets.map(target => ({ recordedId: target.recordedId, title: target.title, phase: 'queued', token: null }));
  operations.forEach(operation => deleting.set(operation.recordedId, operation));
  notifyPending();
  let job = null;
  try {
    job = (await requestLedger(BATCH_URL, 'POST', { ids: targets.map(target => target.recordedId) })).job;
    for (let misses = 0; job.status === 'running';) {
      onProgress(job);
      const settled = new Set([...job.removed, ...job.failed.map(item => item.id)]);
      operations.forEach(operation => {
        if (settled.has(operation.recordedId)) deleting.delete(operation.recordedId);
      });
      const current = operations.find(operation => !settled.has(operation.recordedId));
      if (current) current.phase = 'deleting';
      notifyPending();
      await new Promise(resolve => window.setTimeout(resolve, 1000));
      const next = await requestLedger(BATCH_URL).then(result => result.job, () => undefined);
      if (next === undefined && ++misses < 10) continue;
      if (next?.id !== job.id) throw new Error('削除結果を受信できませんでした。録画一覧で結果を確認してください。');
      misses = 0;
      job = next;
    }
    onProgress(job);
    const failed = job.failed.length ? ` ${job.failed.length}件は削除できませんでした。${[...new Set(job.failed.map(item => item.message))].join(' ')}` : '';
    notifyResult({ recordedId: null, title: series.title }, `${[
      job.removed.length > job.missing || !job.missing ? `録画ファイルを${job.removed.length - job.missing}件削除しました。` : '',
      job.missing ? `ファイルが見つからない${job.missing}件は、台帳から削除しました。` : ''].join('')}${failed}${job.error || ''}`,
      failed || job.error ? 'warning' : 'activity');
  } catch (error) {
    notifyResult({ recordedId: null, title: series.title }, String(error?.message || error), 'error');
  } finally {
    operations.forEach(operation => { if (deleting.get(operation.recordedId) === operation) deleting.delete(operation.recordedId); });
    notifyPending();
  }
  if (job?.removed.length) {
    invalidateResources(['recorded', 'storage']);
    void (async () => { for (const id of job.storageIds) await refreshStorageCapacity(id); })()
      .catch(error => notifyResult({ recordedId: null, title: series.title }, `削除後の容量表示を更新できませんでした。 ${error.message}`, 'warning'));
  }
  return new Set(job?.removed);
}

export function deleteRecordingFromDetail({ recordedId, title, eventKey, signal, confirmed = false }) {
  return runDeletion({ recordedId, title, eventKey, signal, confirmed });
}
