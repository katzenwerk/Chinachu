const pendingReads = new Map();
const projections = new Map();
let pendingManualGeneration = 0;

// Shared reads are independent of a page's lifetime. Aborting one consumer
// must not cancel a read still used by another page or dialog.
function consume(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
function sharedRead(path, options = {}, signal) {
  const key = path + (options.body || '');
  if (!pendingReads.has(key)) {
    const promise = requestJson(path, options).finally(() => pendingReads.delete(key));
    pendingReads.set(key, promise);
  }
  return consume(pendingReads.get(key), signal);
}
export function loadSeriesStatus({ signal } = {}) {
  return sharedRead('/api/series/status.json', { method: 'GET' }, signal).then(state => {
    if ((state.manualGeneration || 0) < pendingManualGeneration) {
      return { ...state, manualPending: true, availability: { ...state.availability, message: '補正を保存しました。シリーズ情報への反映を待っています。' } };
    }
    return state;
  });
}
// Reservations of an episode already held as a sound recording, by reservation ID.
export async function loadRepeatRecordings() {
  const data = await sharedRead('/api/series/repeats.json', { method: 'GET' });
  return new Map(data.repeats.map(item => [item.id, item]));
}
export async function loadSeriesRecordingJobs(signal) {
  const value = await sharedRead('/api/recorded/auto-analysis.json?monitor=series', { method: 'GET' }, signal);
  if (value?.recordingJobsVersion !== 1 || !Array.isArray(value.waiting) || !Array.isArray(value.running)) {
    throw new Error('録画後処理の状態を取得できませんでした。');
  }
  return value;
}

// The published projection of a few events, for context menus: no status read and no refresh
// is scheduled, so reading ahead on hover never starts a series rebuild on the server. Entries
// carry the generation, as loadSeriesProjection's do; a correction checks it again when saved.
export async function loadPublishedSeriesEvents(eventKeys, { signal } = {}) {
  const keys = [...new Set(eventKeys)].filter(Boolean).sort();
  const data = await sharedRead('/api/series/events.json', {
    method: 'POST', body: JSON.stringify({ eventKeys: keys, publishedOnly: true })
  }, signal);
  if (!data || data.schemaVersion !== 1 || !Array.isArray(data.series) || !Array.isArray(data.attention)) {
    throw new Error('シリーズAPIの応答形式が不正です');
  }
  const tag = entry => ({ ...entry, generation: data.generation });
  return { ...data,
    series: data.series.map(item => ({ ...item, episodes: (item.episodes || []).map(episode =>
      ({ ...episode, events: (episode.events || []).map(tag) })) })),
    attention: data.attention.map(group => ({ ...tag(group), events: (group.events || []).map(tag) })) };
}

export function loadPublishedSeriesEvent(eventKey) {
  return sharedRead('/api/series/events.json', {
    method: 'POST', body: JSON.stringify({ eventKeys: [eventKey], publishedOnly: true })
  });
}

export async function loadSeriesProjection({ signal, id, groupId, event, eventKeys, filter = 'all', view = 'list', page = 1, q = '', generation, refreshThumbnails = false, skipped = false, retry = true } = {}) {
  const state = await loadSeriesStatus({ signal });
  if (generation && state.generation !== generation) {
    const error = new Error('シリーズ情報が更新されました'); error.status = 409; throw error;
  }
  const query = id ? ['/api/series/detail.json?id=' + encodeURIComponent(id) + (event ? '&event=' + encodeURIComponent(event) : '') + (skipped ? '&skipped=1' : ''), {}] :
    groupId ? ['/api/series/attention.json?id=' + encodeURIComponent(groupId), {}] :
    event ? ['/api/series/event.json?event=' + encodeURIComponent(event), {}] :
    eventKeys ? ['/api/series/events.json', { method: 'POST', body: JSON.stringify({ eventKeys: [...new Set(eventKeys)].filter(Boolean).sort() }) }] :
    ['/api/series/overview.json?' + new URLSearchParams({ filter, view, page, q }), {}];
  if (query[1].body) {
    query[1].body = JSON.stringify({ ...JSON.parse(query[1].body), generation: state.generation });
  } else query[0] += (query[0].includes('?') ? '&' : '?') + 'generation=' + encodeURIComponent(state.generation);
  // Only pages of the list are kept. The others carry recording results, which change without a new generation.
  const keep = !id && !groupId && !event && !eventKeys;
  const key = state.generation + ':' + query[0];
  let data = keep && !refreshThumbnails ? projections.get(key) : null;
  if (!data) {
    try {
      data = await sharedRead(query[0], query[1], signal);
    } catch (error) {
      if (retry && error.status === 409) return loadSeriesProjection({ signal, id, groupId, event, eventKeys, filter, view, page, q, generation, refreshThumbnails, skipped, retry: false });
      throw error;
    }
    if (!data || data.schemaVersion !== 1 || !Array.isArray(data.series) || !Array.isArray(data.attention)) {
      throw new Error('シリーズAPIの応答形式が不正です');
    }
    for (const item of data.series) for (const episode of item.episodes || []) {
      for (const entry of episode.events || []) entry.generation = data.generation;
    }
    for (const group of data.attention) {
      group.generation = data.generation;
      for (const entry of group.events || []) entry.generation = data.generation;
    }
    // Bound navigation cache memory; never retain complete historical projections.
    if (keep && data.generation) {
      if (!projections.has(key) && projections.size >= 24) projections.delete(projections.keys().next().value);
      projections.set(key, data);
    }
  }
  return { ...data, availability: data.generation === state.generation ? state.availability : data.availability };
}

async function requestJson(path, options = {}) {
  const response = await fetch(path, {
    cache: 'no-store',
    credentials: 'same-origin',
    ...options,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  const body = await response.text();
  if (!response.ok) {
    let detail = null;
    try { detail = JSON.parse(body).error; } catch (_) {}
    const error = new Error(detail?.message || `シリーズAPIの操作に失敗しました (HTTP ${response.status})`);
    error.status = response.status;
    error.code = detail?.code;
    error.contextToken = detail?.contextToken;
    error.currentContext = detail?.currentContext;
    throw error;
  }
  if (!body.trim()) {
    const error = new Error(`シリーズAPIの応答本文が空です (HTTP ${response.status})`);
    error.status = response.status;
    error.resultUnknown = true;
    throw error;
  }
  try {
    const result = JSON.parse(body);
    if (Number.isSafeInteger(result.result?.manualGeneration)) pendingManualGeneration = Math.max(pendingManualGeneration, result.result.manualGeneration);
    return result;
  } catch (_error) {
    const error = new Error(`シリーズAPIの応答形式が不正です (HTTP ${response.status})`);
    error.status = response.status;
    error.resultUnknown = true;
    throw error;
  }
}

export async function searchSeriesTitles(query, { signal, kind } = {}) {
  const result = await requestJson(`/api/series/search.json?q=${encodeURIComponent(query)}${kind ? '&kind=' + encodeURIComponent(kind) : ''}`, { method: 'GET', signal });
  if (!result || result.schemaVersion !== 1 || !Array.isArray(result.results)) {
    throw new Error('作品辞書検索APIの応答形式が不正です');
  }
  return result.results;
}

// Asked for when a correction starts; lists and details do not carry it. Other programmes may have
// updated the series since the event was shown. Only a change of this event has to be confirmed again:
// without a token the server answers with the current state.
export async function loadSeriesCorrectionToken(event) {
  const data = await loadSeriesProjection({ event: event.key });
  const current = [...data.series.flatMap(item => item.episodes.flatMap(episode => episode.events)),
    ...data.attention.flatMap(group => group.events || [])].find(item => item.key === event.key);
  const shown = item => JSON.stringify([item.title, item.fullTitle, item.resolution.manual, item.resolution.workRule]);
  if (!current || event.resolution && shown(event) !== shown(current)) return null;
  return current.correctionToken || null;
}

export async function previewSeriesSelection({ eventKey, tid, seriesId, episode = null, episodeKeys, generation, contextToken }, { signal } = {}) {
  const result = await requestJson('/api/series/preview.json', {
    method: 'POST', signal, body: JSON.stringify({ eventKey, tid, seriesId, episode, episodeKeys, generation, contextToken })
  });
  if (!result || result.schemaVersion !== 1 || !result.result) {
    throw new Error('シリーズ補正プレビューAPIの応答形式が不正です');
  }
  return result.result;
}

export async function saveSeriesOverride({ eventKey, tid, seriesId, episode, episodeKeys, generation, validationToken }, { signal } = {}) {
  return requestJson('/api/series/override.json', {
    method: 'POST', signal, body: JSON.stringify({ eventKey, tid, seriesId, episode, episodeKeys, generation, validationToken })
  });
}

export async function saveSeriesOverridesBulk({ groupId, eventKeys, tid, seriesId, generation, dictionaryGeneration }, { signal } = {}) {
  return requestJson('/api/series/override-bulk.json', {
    method: 'POST', signal, body: JSON.stringify({ groupId, eventKeys, tid, seriesId, generation, dictionaryGeneration })
  });
}

export async function removeSeriesOverride(eventKey, { signal, generation, contextToken } = {}) {
  return requestJson('/api/series/override.json', {
    method: 'DELETE', signal, body: JSON.stringify({ eventKey, generation, contextToken })
  });
}

export async function removeSeriesWorkRule(id, { signal, generation, eventKey, contextToken, ruleToken } = {}) {
  return requestJson('/api/series/work-rule.json', {
    method: 'DELETE', signal, body: JSON.stringify({ id, generation, eventKey, contextToken, ruleToken })
  });
}

export async function setSeriesHidden(tid, hidden, { signal, generation } = {}) {
  const response = await requestJson('/api/series/hidden.json', {
    method: 'POST', signal, body: JSON.stringify({ tid, hidden, generation })
  });
  if (!response || response.schemaVersion !== 1 || !response.result ||
      Number(response.result.tid) !== Number(tid) || response.result.hidden !== hidden) {
    throw new Error('シリーズ表示設定APIの応答形式が不正です');
  }
  return response.result;
}

export function requestSeriesRename(input) {
  return requestJson('/api/series/rename.json', { method: 'POST', body: JSON.stringify(input) });
}
// Renaming and gathering the files of a series. The server holds a preview or registration until a
// series rebuild ends; onWaiting is called when that takes a while.
export async function requestSeriesFiles(input, onWaiting) {
  let done = false;
  const timer = window.setTimeout(async () => {
    const state = await loadSeriesStatus().catch(() => null);
    if (!done && (state?.building || state?.manualPending)) onWaiting?.();
  }, 1000);
  try { return await requestSeriesRename(input); }
  finally { done = true; window.clearTimeout(timer); }
}

export function listLocalSeries(q = '', { signal } = {}) {
  return requestJson('/api/series/local.json?q=' + encodeURIComponent(q), { method: 'GET', signal });
}
export function createLocalSeries(title, { signal } = {}) {
  return requestJson('/api/series/local.json', { method: 'POST', body: JSON.stringify({ title }), signal });
}
export function deleteLocalSeries(ids, manualGeneration, { signal } = {}) {
  return requestJson('/api/series/local.json', { method: 'DELETE', body: JSON.stringify({ ids, manualGeneration }), signal });
}

export async function loadSeriesDictionary({ q = '', page = 1, tid, id, browse, source, dictionaryGeneration, signal } = {}) {
  const query = id !== undefined ? new URLSearchParams({ id }) :
    tid === undefined ? new URLSearchParams({ q, page }) : new URLSearchParams({ tid });
  if (browse) query.set('browse', '1');
  if (source) query.set('source', source);
  if (dictionaryGeneration) query.set('dictionaryGeneration', dictionaryGeneration);
  const request = () => requestJson('/api/series/dictionary.json?' + query, { method: 'GET', signal });
  let data;
  try {
    data = await request();
  } catch (error) {
    // Static assets can reach the browser before the existing Worker is restarted.
    if (!browse || id !== undefined || source === 'drama' || error.status !== 400 || error.message !== 'Unknown series command') throw error;
    query.delete('browse'); query.delete('source');
    data = await request();
  }
  if (browse && data.results) {
    data.results = data.results.map(item => item.id ? item : { ...item, id: 'syobocal:' + item.tid, source: 'syobocal' });
  }
  return data;
}

export function saveMp4SeriesOverride(input) {
  return requestJson('/api/series/mp4-override.json', { method: 'POST', body: JSON.stringify(input) });
}
