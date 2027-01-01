const CONFIG_PATH = '/api/config.json';

async function parseJsonResponse(response) {
  let value = null;
  try { value = await response.json(); } catch (_) {}
  if (response.status === 503) throw new Error('保存APIの更新が必要です。WUIの再起動後に保存をやり直してください。');
  if (!response.ok) throw new Error(`設定APIがHTTP ${response.status}を返しました`);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('設定APIの応答形式が不正です');
  return value;
}

// Notification settings live in their own file; when the server cannot read it,
// the rest of the settings stay usable and externalNotifications is left out,
// so saving never sends (and overwrites) notification settings.
export async function loadConfig(signal) {
  const read = url => fetch(url, { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store', signal }).then(parseJsonResponse);
  const [config, externalNotifications] = await Promise.all([read(CONFIG_PATH), read('/api/notification.json').catch(error => {
    if (error.name === 'AbortError') throw error;
    return undefined;
  })]);
  return externalNotifications ? { ...config, externalNotifications } : config;
}

export async function loadClockRuntime(signal) {
  const response = await fetch('/api/clock.json', { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store', signal });
  const value = await parseJsonResponse(response);
  return value.runtime && typeof value.runtime === 'object' ? value.runtime : {};
}

export async function loadDramaDictionaryStatus(signal) {
  const response = await fetch('/api/drama-dictionary.json', { headers: { Accept: 'application/json' }, cache: 'no-store', signal });
  return parseJsonResponse(response);
}

export async function saveConfig(config, signal, original) {
  const { externalNotifications, ...mainConfig } = config;
  const json = JSON.stringify(mainConfig, null, '\t');
  const body = new URLSearchParams({ json });
  const notificationsChanged = JSON.stringify(externalNotifications) !== JSON.stringify(original?.externalNotifications);
  if (externalNotifications && notificationsChanged) body.set('notifications', JSON.stringify(externalNotifications));
  const response = await fetch(CONFIG_PATH, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body,
    signal
  });
  const saved = await parseJsonResponse(response);
  if (notificationsChanged && externalNotifications && !saved.externalNotifications) throw new Error('通知設定の保存結果を確認できませんでした。画面を更新してください。');
  return { ...saved, externalNotifications: saved.externalNotifications || externalNotifications };
}

// Tries a transcode profile on a short sample on the server; the answer says whether it works there.
export async function checkTranscodeProfile(profile, device) {
  const response = await fetch('/api/transcode/check.json', { method: 'POST', cache: 'no-store',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ profile, ...(device ? { device } : {}) }) });
  let value = null;
  try { value = await response.json(); } catch (_) {}
  if (response.status === 404) throw new Error('WUIを再起動してから試してください。');
  if (!response.ok || !value) throw new Error(value?.message || `HTTP ${response.status}`);
  return value;
}

export async function loadRuntimeMode(signal) {
  try {
    const response = await fetch('/api/service-control.json', { headers: { Accept: 'application/json' }, cache: 'no-store', signal });
    const report = await response.json();
    const targets = report?.targets;
    if (response.ok && targets?.wui?.manager === 'pm2-user' && targets?.operator?.manager === 'pm2-user') {
      return {
        mode: 'user',
        label: 'Chinachuの実行ユーザー',
        detail: 'WUIとOperatorは同じLinuxユーザーのPM2で実行されています。現在の起動方法では、uid/gidによる権限の切り替えは行われません。'
      };
    }
    return { mode: 'unknown', label: 'Chinachuの実行ユーザーを確認できません', detail: 'WUIとOperatorの起動方法を確認できないため、uid/gidの編集を無効にしています。' };
  } catch (_) {
    return { mode: 'unknown', label: 'Chinachuの実行ユーザーを確認できません', detail: 'サービス管理情報を取得できないため、uid/gidの編集を無効にしています。' };
  }
}

export function mirakurunBrowserBase(path, locationObject = window.location) {
  const value = String(path || '');
  // On the computer of Chinachu: seen from the browser, that is the host of this page. Mirakurun speaks http only.
  const local = /^http\+unix:\/\//.test(value) ? [] : /^http:\/\/(?:127\.0\.0\.1|localhost)(?::(\d+))?(?:\/|$)/.exec(value);
  if (local) return `http://${locationObject.hostname}:${local[1] || 40772}`;
  return value.replace(/\/$/, '');
}

export async function loadMirakurunServices(path, signal) {
  const base = mirakurunBrowserBase(path);
  if (!base || /^http\+unix:/.test(base)) throw new Error('ブラウザから利用できるMirakurun接続先を特定できません');
  const response = await fetch(`${base}/api/services`, { headers: { Accept: 'application/json' }, cache: 'no-store', signal });
  if (!response.ok) throw new Error(`Mirakurun servicesがHTTP ${response.status}を返しました`);
  const services = await response.json();
  if (!Array.isArray(services)) throw new Error('Mirakurun servicesの応答形式が不正です');
  return services;
}
