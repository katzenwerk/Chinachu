export const SERIES_TITLE_DEFAULTS = Object.freeze({ detail: true, reserves: false, recorded: false });

let seriesTitleDisplay = SERIES_TITLE_DEFAULTS;

async function requestConfig(label, options = {}) {
  const response = await fetch('/api/wui-config.json', {
    cache: 'no-store', ...options,
    headers: { Accept: 'application/json', ...options.headers }
  });
  if (!response.ok) {
    const error = new Error(`${label}に失敗しました (HTTP ${response.status})`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export function readWuiConfig(signal) {
  return requestConfig('WUI設定の取得', { signal });
}

export function updateWuiConfig(patch, signal) {
  return requestConfig('WUI設定の保存', {
    method: 'PUT', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch)
  });
}

function applySeriesTitleDisplay(config) {
  seriesTitleDisplay = Object.fromEntries(Object.entries(SERIES_TITLE_DEFAULTS).map(([key, fallback]) => {
    const value = config.seriesTitleDisplay?.[key];
    return [key, typeof value === 'boolean' ? value : fallback];
  }));
  return { ...seriesTitleDisplay };
}

export async function loadSeriesTitleDisplay(signal) {
  return applySeriesTitleDisplay(await readWuiConfig(signal));
}

export async function saveSeriesTitleDisplay(patch, signal) {
  return applySeriesTitleDisplay(await updateWuiConfig({ seriesTitleDisplay: patch }, signal));
}

export function showSeriesTitles(surface) {
  return seriesTitleDisplay[surface] === true;
}

/** Playback engine per device class ({ pc, ios, android, tv }). */
// Playback settings as one object: the engine per device class plus `resume`.
function playbackSettings(config) {
  return { ...config.playbackEngines, resume: config.playbackResume === true };
}

export async function loadPlaybackEngines(signal) {
  return playbackSettings(await readWuiConfig(signal));
}

export async function savePlaybackEngines(patch, signal) {
  const { resume, ...engines } = patch;
  const body = {};
  if (Object.keys(engines).length) body.playbackEngines = engines;
  if (typeof resume === 'boolean') body.playbackResume = resume;
  return playbackSettings(await updateWuiConfig(body, signal));
}
