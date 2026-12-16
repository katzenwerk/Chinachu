const URL = '/api/recorded/auto-analysis.json';
let latest = null;
const listeners = new Set();

async function request(action, signal) {
  const thumbnail = action.startsWith('thumbnail-auto-');
  const hold = action.startsWith('postprocess-');
  const reading = action === 'auto-status';
  const response = await fetch(URL, {
    method: reading ? 'GET' : 'POST',
    headers: { Accept: 'application/json', ...(!reading ? { 'Content-Type': 'application/json' } : {}) },
    cache: 'no-store', signal, ...(!reading ? { body: JSON.stringify({ action }) } : {})
  });
  const value = await response.json();
  const version = thumbnail ? value?.autoThumbnailVersion : hold ? value?.postProcessingHoldVersion : value?.autoAnalysisVersion;
  if (!response.ok || version !== 1) {
    throw new Error(value?.message || (thumbnail ? 'サムネイル自動補完の状態を取得できませんでした。' :
      hold ? '後処理の全体停止を切り替えられませんでした。' : '自動TS解析の状態を取得できませんでした。'));
  }
  if (!thumbnail && !hold) {
    latest = value;
    listeners.forEach(listener => listener(value));
  }
  return value;
}

export const loadAutoTsStatus = signal => request('auto-status', signal);
// Same Operator monitor the task screen reads; the header shows its queue counts.
export async function loadTaskMonitor(signal) {
  const response = await fetch(`${URL}?monitor=1`, { headers: { Accept: 'application/json' }, cache: 'no-store', signal });
  const value = await response.json();
  if (!response.ok || value?.monitorVersion !== 1) throw new Error(value?.message || 'タスクの状態を取得できませんでした。');
  // The monitor carries the automatic TS analysis state too; one read serves both.
  if (value.auto?.autoAnalysisVersion === 1) {
    latest = value.auto;
    listeners.forEach(listener => listener(value.auto));
  }
  return value;
}
export const requestAutoTsAction = action => request(action);
export const requestAutoThumbnailAction = (action, signal) => request(action, signal);
export const requestPostProcessingHold = (held, signal) => request(held ? 'postprocess-hold' : 'postprocess-release', signal);
export const getAutoTsStatus = () => latest;
export function subscribeAutoTsStatus(listener) {
  listeners.add(listener);
  if (latest) listener(latest);
  return () => listeners.delete(listener);
}
