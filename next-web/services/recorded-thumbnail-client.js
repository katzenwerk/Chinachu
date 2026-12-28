const TERMINAL_FAILURES = new Set(['source-missing', 'failed']);
const readyListeners = new Set();
// The newest version seen for each recording's thumbnail. Within one page the browser reuses
// an image it already loaded from the same URL, so a regenerated thumbnail needs a new URL
// even where the screen is redrawn with the address it had before.
const latestVersions = new Map();

export function subscribeRecordedThumbnailReady(listener) {
  readyListeners.add(listener);
  return () => readyListeners.delete(listener);
}

export function notifyRecordedThumbnailReady(recordedId, updatedAt) {
  rememberVersion(recordedId, updatedAt || Date.now());
  readyListeners.forEach(listener => listener({ recordedId, updatedAt }));
}

function thumbnailBaseUrl(recordedId) {
  return `/api/recorded/${encodeURIComponent(recordedId)}/thumbnail`;
}

// The address of a thumbnail made again while this page is open, for a URL that carries no version.
export function currentThumbnailUrl(id, url) {
  const version = latestVersions.get(String(id));
  return url && version !== undefined ? `${url}?_n=${encodeURIComponent(version)}` : url;
}

function rememberVersion(recordedId, version) {
  const id = String(recordedId);
  const value = Number(version);
  if (Number.isFinite(value) && !(latestVersions.get(id) >= value)) latestVersions.set(id, value);
}

// cacheKey: the version the caller knows (the file's update time). The newer of it and
// the one remembered from a ready notice goes into the URL.
export function recordedThumbnailImageUrl(recordedId, cacheKey = null) {
  const url = `${thumbnailBaseUrl(recordedId)}.jpg`;
  if (cacheKey !== null) rememberVersion(recordedId, cacheKey);
  const version = latestVersions.get(String(recordedId)) ?? cacheKey;
  return version === null || version === undefined ? url : `${url}?_n=${encodeURIComponent(version)}`;
}

async function readJson(response, fallbackMessage) {
  let body = null;
  try { body = await response.json(); } catch (_) {}
  if (!response.ok) {
    const error = new Error(body?.message || `${fallbackMessage} (HTTP ${response.status})`);
    error.status = response.status;
    error.code = body?.error || body?.reason || null;
    error.thumbnailStatus = body?.status || null;
    throw error;
  }
  return body || {};
}

export async function requestRecordedThumbnail(recordedId, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(`${thumbnailBaseUrl(recordedId)}.json`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options.signal
  });
  return readJson(response, 'サムネイル生成を要求できませんでした');
}

export async function loadRecordedThumbnailStatus(recordedId, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(`${thumbnailBaseUrl(recordedId)}.json`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options.signal
  });
  return readJson(response, 'サムネイル生成状態を取得できませんでした');
}

function wait(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('Aborted');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    const timer = window.setTimeout(resolve, milliseconds);
    signal?.addEventListener('abort', () => {
      window.clearTimeout(timer);
      const error = new Error('Aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
}

export async function generateAndWaitForRecordedThumbnail(recordedId, options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(250, options.intervalMs) : 1000;
  const maxChecks = Number.isInteger(options.maxChecks) ? Math.max(1, options.maxChecks) : 30;
  const waitImpl = options.waitImpl || wait;
  const notify = typeof options.onStatus === 'function' ? options.onStatus : () => {};
  let state = await requestRecordedThumbnail(recordedId, options);
  notify(state);
  if (state.status === 'complete') return state;
  if (TERMINAL_FAILURES.has(state.status)) return state;
  if (state.status !== 'queued' && state.status !== 'processing') return state;

  for (let index = 0; index < maxChecks; index += 1) {
    await waitImpl(intervalMs, options.signal);
    state = await loadRecordedThumbnailStatus(recordedId, options);
    notify(state);
    if (state.status === 'complete' || TERMINAL_FAILURES.has(state.status)) return state;
    if (state.status !== 'queued' && state.status !== 'processing') return state;
  }
  return { ...state, status: 'failed', available: false, reason: 'status-timeout' };
}
