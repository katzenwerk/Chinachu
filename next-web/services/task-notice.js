// Notices about post-processing the user started (file organizing and the like).
// A dialog announces what it registered; the app shell shows it from the
// post-processing icon. Completion comes from the post-processing monitor.
const listeners = new Set();

export function announceTask(notice) {
  listeners.forEach(listener => listener(notice));
}

export function subscribeTaskNotices(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// A rename or move the Operator just queued (see fileOrganizeJobView in app-operator.js).
// The kind is named as in the post-processing panel (postprocess-labels.js).
export function announceFileOrganize(job) {
  const held = job?.waitReason === '後処理の一時停止中';
  const total = Number(job?.progress?.total);
  const rename = job?.action === 'rename';
  const named = rename || job?.action === 'gather';
  const detail = held ? '一時停止中のため、再開後に始まります' :
    named ? [job?.title, Number.isFinite(total) && total > 0 ? `${total}件` : ''].filter(Boolean).join('・') : '録画ファイルの振り分け';
  announceTask({ heading: `${rename ? 'リネーム' : '移動'}を後処理に登録しました`, detail, level: held ? 'warning' : 'activity' });
}

async function post(url, body) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, cache: 'no-store',
    body: JSON.stringify(body)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || `HTTP ${response.status}`);
  return result;
}

const TASK_NAMES = { rename: 'リネーム', move: '移動', ts: 'TS解析', thumbnail: 'サムネイル' };

// Cancel work that has not started (the post-processing panel's 取り消す): a rename or move
// (row.jobId), or a request for many recordings (row.batchId).
export async function cancelTask(row) {
  const result = row.batchId ? await post('/api/recorded-batch.json', { action: 'cancel', batchId: row.batchId }) :
    await post('/api/recorded-folder.json', { action: 'cancel', jobId: row.jobId });
  if (row.running) {
    announceTask({ heading: `${TASK_NAMES[row.type] || '処理'}を中止します`, detail: '移し終えたファイルは移動先に、残りは元の場所にあります' });
    return result;
  }
  announceTask({ heading: `${TASK_NAMES[row.type] || '処理'}の登録を取り消しました`,
    detail: row.batchId ? 'まとめて依頼' : 'ファイルは変更していません' });
  return result;
}

// TS analysis or thumbnails for many recordings at once (from the ledger check).
export const BATCH_REQUEST_BYTES = 48 * 1024;
export async function requestRecordingBatch(kind, ids) {
  const result = await post('/api/recorded-batch.json', { action: 'start', kind, ids });
  announceTask({ heading: `${TASK_NAMES[kind]}を後処理に登録しました`, detail: `まとめて依頼・${ids.length}件`, registered: true });
  return result;
}
