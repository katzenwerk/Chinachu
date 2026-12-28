import { getPageScroll } from '../components/page-scroll.js';
import { createChannelLogo } from '../components/channel-logo.js';
import { createNotificationSettings } from '../components/notification-settings.js';
import { checkTranscodeProfile, loadClockRuntime, loadConfig, loadDramaDictionaryStatus, loadMirakurunServices, loadRuntimeMode, saveConfig } from '../services/config-client.js';
import { loadSeriesStatus } from '../services/series-client.js';
import { seriesTitleDisplayEnabled } from '../services/program-title.js';
import { loadPlaybackEngines, loadSeriesTitleDisplay, savePlaybackEngines, saveSeriesTitleDisplay, SERIES_TITLE_DEFAULTS } from '../services/wui-config-client.js';
import { setPlaybackPreferences } from '../lib/playback-preferences.js';
import { DEFAULT_PLAYBACK_ENGINES, DEVICE_CLASS_LABELS, DEVICE_CLASSES, detectDeviceClass, PLAYBACK_ENGINE_LABELS, PLAYBACK_ENGINES } from '../lib/player-device.js';
import {
  beginTotpSetup,
  changeAdminPassword,
  confirmTotpSetup,
  disableTotp,
  loadAuthSettings,
  updateAuthEnabled
} from '../services/auth-client.js';
import { getAutoTsStatus, subscribeAutoTsStatus, requestAutoTsAction } from '../services/auto-ts-analysis-client.js';
import { beginServiceRestart, loadServiceControl } from '../services/service-control-client.js';
import { restartButtonModel } from '../services/service-restart-model.js';
import { getPendingRestart, subscribePendingRestart } from '../services/service-restart-store.js';
import {
  DROP_DETECTION_MODES,
  cloneConfig,
  configDraft,
  configForSave,
  configPreview,
  configChanges,
  configApplicationEffects,
  configApplicationMessages,
  formatChangeValue,
  historyRetentionValues,
  setHistoryRetentionDays,
  normalizeRecordedDirs,
  parseFieldValue,
  setConfigValue,
  unknownConfigKeys,
  updateRecordedStorageRootProtection,
  validateConfig
} from '../services/config-model.js';
import { loadRelease } from '../services/release-store.js';
import { openReleaseDialog } from '../components/release-dialog.js';
import QrCreator from '../vendor/qr-creator.es6.min.js';

const TABS = [
  ['basic', '基本設定'], ['programs', '番組・予約'], ['recording', '録画設定'], ['playback', '再生'],
  ['storage', 'ストレージ'], ['history', '履歴管理'], ['series', 'シリーズ'], ['auth', 'ログイン認証'],
  ['clock', '時計'], ['notification', '通知'], ['advanced', '詳細設定']
];

const SERIES_TITLE_SETTING_LABEL = 'シリーズに紐付いた番組情報を表示';
const CREATE_FOLDERS_LABEL = 'シリーズ名のフォルダを作成';
const CREATE_FOLDERS_HELP = '振り分けで合うフォルダがないとき、シリーズ名のフォルダを作って移します。作品が確定した録画だけが対象です。作れないときは移しません。';
const PLAYBACK_SETTING_LABEL = '再生方式';
const PLAYBACK_RESUME_LABEL = '続きから再生';
const PLAYBACK_ENGINE_DESCRIPTIONS = {
  lotsumi: 'LoTSumi：端末のブラウザでTSを直接復号します。サーバーの負荷は小さく、端末の性能が必要です。',
  transcode: 'トランスコード：サーバーのFFmpegで変換します。古い端末でも再生しやすい反面、サーバーの負荷が大きく、字幕・文字スーパーは表示されません。'
};
const SERIES_TITLE_LABELS = { detail: '詳細', reserves: '予約済み', recorded: '録画済み' };

const FIELD = {
  mirakurunPath: { label: 'Mirakurun接続先', type: 'text', required: true },
  vaapiDevice: { label: 'VA-APIデバイス', type: 'text', empty: 'string', inputSize: 'medium' },
  transcodeProfile: { label: 'トランスコードの変換方式', type: 'text', select: [
    { value: 'software', label: '標準（CPUで変換）' },
    { value: 'vaapi', label: 'VA-API（GPUで変換。おすすめ）' },
    { value: 'vaapi-60p', label: 'VA-API・60p（動きがなめらか。GPUの負荷は約2倍）' }
  ] },
  recordedDir: { label: 'デフォルト録画先', type: 'text', required: true },
  recordedFormat: { label: '録画ファイル名の書式', type: 'text', required: true },
  seriesRenameFormat: { label: 'シリーズ整理時のファイル名の書式', type: 'text' },
  recordedFolderOrganizeOrder: { label: '振り分け判定の優先順位', type: 'text', select: [
    { value: 'filename', label: 'ファイル名 → 作品名 → 過去実績' },
    { value: 'title', label: '作品名 → ファイル名 → 過去実績' },
    { value: 'history', label: '過去実績 → ファイル名 → 作品名' }
  ] },
  recordedCommand: { label: '録画後コマンド', type: 'text', empty: 'string' },
  normalizationForm: { label: 'ルールの文字の照合', type: 'text' },
  recordingBoundaryPolicy: { label: 'チューナー不足時の優先', type: 'text', select: [
    { value: 'end', label: '終了優先（末尾を守る）' }, { value: 'start', label: '開始優先（先頭を守る）' }
  ] },
  recordingPriority: { label: '録画の優先度', type: 'number', integer: true },
  handoffPrepSeconds: { label: 'チューナー引継ぎ時間', type: 'number', min: 0 },
  dropDetectionMode: { label: 'DROP検出方式', type: 'text', select: DROP_DETECTION_MODES },
  autoTsMaxRecordings: { label: '解析を許可する同時録画数', type: 'number', integer: true, min: 0 },
  recordedStorageWakeupBeforeSec: { label: '録画先HDDの事前起動', type: 'number', integer: true, min: 0 },
  storageLowSpaceWarningThresholdGB: { label: '空き容量で警告（GB）', type: 'number', min: 0, step: 0.1 },
  storageShortageWarningDays: { label: '残り日数で警告（日）', type: 'number', min: 0, max: 60, step: 1 },
  storageLowSpaceWarningIntervalMinutes: { label: '再通知間隔', type: 'number', exclusiveMin: 0 },
  storageLowSpaceThresholdGB: { label: '残しておく空き容量（GB）', type: 'number', min: 0.1, step: 0.1 },
  storageLowSpaceCriticalNotifyIntervalMinutes: { label: '再通知間隔', type: 'number', exclusiveMin: 0 },
  storageLowSpaceAction: { label: '容量不足時の動作', type: 'text', select: [
    { value: 'stop-new', label: '新規録画のみ停止' },
    { value: 'stop', label: '録画中を含めて停止' },
    { value: 'remove', label: '古い録画ファイルを削除' }
  ] },
  matchRetentionDays: { label: '予約・録画照合履歴の保持期間', type: 'number', integer: true, min: 0 },
  reserves2RetentionDays: { label: '予約履歴の保持期間', type: 'number', integer: true, min: 0 },
  recordedHistoryRetentionDays: { label: '録画済み履歴の保持期間', type: 'number', integer: true, min: 0 },
  broadcastClockIntervalHours: {
    label: '確認間隔', type: 'number', integer: true,
    select: [3, 6, 12, 24].map(value => ({ value: String(value), label: `${value}時間ごと` }))
  },
  updateNotifyReleases: { label: '通知するリリース', type: 'text', select: [
    { value: 'all', label: 'すべて（プレリリースを含む）' }, { value: 'stable', label: '正式リリースのみ' }
  ] },
  wuiOpenHost: { label: '接続を受け付けるIPアドレス', type: 'text', empty: 'null', inputSize: 'medium' },
  wuiOpenPort: { label: 'ポート番号', type: 'number', integer: true, min: 1 }
};

function valueText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return JSON.stringify(value, null, 2);
  return String(value);
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function broadcastClockMirakurunArgument(value) {
  const configured = String(value || '').trim();
  if (/^https?:\/\//.test(configured)) return '--mirakurun-url ' + shellQuote(configured);
  const socket = configured.match(/^http\+unix:\/\/([^/]+)\/?$/);
  if (!socket) return null;
  try {
    return '--mirakurun-socket ' + shellQuote(decodeURIComponent(socket[1]));
  } catch (_) {
    return null;
  }
}

function card(title, description) {
  const section = document.createElement('section');
  section.className = 'settings-card panel';
  const header = document.createElement('header');
  const heading = document.createElement('h2');
  const note = document.createElement('p');
  heading.textContent = title;
  note.textContent = description;
  header.append(heading, note);
  const body = document.createElement('div');
  body.className = 'settings-card-body';
  section.append(header, body);
  return { section, body };
}

function globalAccessWarning() {
  const warning = document.createElement('aside');
  warning.className = 'settings-access-warning';
  warning.innerHTML = '<strong><span aria-hidden="true">⚠</span> 外部アクセスに関する注意</strong><p>この設定をOFFにすると、Chinachu WUIはグローバルIPからの接続を拒否しなくなります。</p><p>インターネットへ直接公開する構成では必要になる場合がありますが、不正アクセスなどのセキュリティリスクがあるため、WUIの直接公開は推奨しません。</p><p>外部から利用する場合は、VPN（Tailscale、WireGuardなど）や、remote.itなどのリモートアクセスサービスの利用を検討してください。</p>';
  return warning;
}

function fieldShell(label, key, description, options = {}) {
  const wrap = document.createElement('div');
  wrap.className = `settings-field${options.wide ? ' is-wide' : ''}${options.compact ? ' is-compact' : ''}`;
  const title = document.createElement('span');
  title.className = 'settings-field-title';
  title.textContent = label;
  if (key) {
    const code = document.createElement('code');
    code.textContent = key;
    title.append(code);
  }
  const help = document.createElement('span');
  help.className = 'settings-field-help';
  help.textContent = description;
  const control = document.createElement('span');
  control.className = 'settings-field-control';
  const error = document.createElement('span');
  error.className = 'settings-field-error';
  error.hidden = true;
  control.append(error);
  wrap.append(title, help, control);
  return { wrap, help, control, error };
}

function switchControl(label, checked) {
  const wrap = document.createElement('label');
  wrap.className = 'settings-switch';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  const track = document.createElement('span');
  track.className = 'settings-switch-track';
  track.setAttribute('aria-hidden', 'true');
  const state = document.createElement('span');
  state.className = 'settings-switch-state';
  const update = () => { state.textContent = input.checked ? 'ON' : 'OFF'; };
  input.addEventListener('change', update);
  update();
  wrap.append(input, track, state);
  wrap.setAttribute('aria-label', label);
  return { wrap, input };
}

function summarizeService(service) {
  const channel = service?.channel || {};
  return `${channel.type || '-'} / ${channel.channel || '-'} / SID ${service?.serviceId ?? '-'}`;
}

// Use the original service-list position for equal ranks and unranked services.
export function sortSettingsServices(services) {
  const rank = item => item.order !== '' && Number.isInteger(Number(item.order)) && Number(item.order) > 0 ? Number(item.order) : Infinity;
  return services.slice().sort((a, b) => (rank(a) - rank(b) || a.stableIndex - b.stableIndex));
}

function wikipediaCompletedRanges(years) {
  const ranges = [];
  for (const year of years.filter(row => row.completedAt).map(row => row.year).sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && year === last.end + 1) last.end = year;
    else ranges.push({ start: year, end: year });
  }
  return ranges.map(({ start, end }) => start === end ? start + '年' : start + '年〜' + end + '年').join('、');
}

// Keep each pair in one layout row so its item separators share a baseline.
function arrangeSettingRows(root) {
  for (const parent of root.querySelectorAll('.settings-card-body, .settings-fields, .settings-field-group, .settings-wui-column')) {
    let row = null;
    let count = 0;
    for (const field of [...parent.children]) {
      if (!field.classList.contains('settings-field')) { row = null; count = 0; continue; }
      const single = field.classList.contains('is-wide') || parent.classList.contains('settings-wui-column');
      if (!row || single || count === 2) {
        row = document.createElement('div');
        row.className = 'settings-field-row';
        parent.insertBefore(row, field);
        count = 0;
      }
      row.append(field);
      count++;
      if (single) row = null;
    }
  }
}

export function renderSettingsPage(container) {
  const scroller = getPageScroll(container);
  let disposed = false;
  const controller = new AbortController();
  let seriesDictionaryStatusTimer;
  let seriesDictionaryStatusLoading = false;
  let original = null;
  let draft = null;
  let savedSeriesTitles = SERIES_TITLE_DEFAULTS;
  let draftSeriesTitles = null;
  let seriesTitleSettingsError = '';
  let seriesTitlesEnabled = false;
  let savedPlayback = { ...DEFAULT_PLAYBACK_ENGINES, resume: false };
  let draftPlayback = { ...DEFAULT_PLAYBACK_ENGINES };
  let playbackSettingsError = '';
  let applicationBaseline = null;
  let wuiApplicationBaseline = null;
  let savedEffects = null;
  let restartReport = null;
  let restartError = '';
  let restartChecking = false;
  let restartDialog = null;
  let restartOutcome = '';
  let restartingConfig = null;
  let runtimeMode = null;
  let clockRuntime = {};
  let authSettings = null;
  let activeTab = 'basic';
  let notificationView;
  let services = null;
  let broadcastClockChannels = null;
  let broadcastClockChannelsRequest = null;
  const fieldErrors = new Map();
  const dependentUpdates = [];
  let autoTsRuntime = getAutoTsStatus();
  let updateAutoTsDisplay = () => {};
  const unsubscribeAutoTs = subscribeAutoTsStatus(value => {
    autoTsRuntime = value;
    updateAutoTsDisplay();
  });

  container.innerHTML = '<section class="panel settings-loading">設定を読み込んでいます…</section>';

  const authenticationRequest = loadAuthSettings(controller.signal).then(
    value => ({ value }),
    error => {
      if (error?.name === 'AbortError') throw error;
      return { error };
    }
  );
  const clockRuntimeRequest = loadClockRuntime(controller.signal).catch(error => {
    if (error?.name === 'AbortError') throw error;
    return {};
  });
  const playbackRequest = loadPlaybackEngines(controller.signal).then(value => ({ value }), error => {
    if (error?.name === 'AbortError') throw error;
    return { error };
  });
  const seriesTitleRequest = Promise.allSettled([
    loadSeriesTitleDisplay(controller.signal), loadSeriesStatus({ signal: controller.signal })
  ]);
  Promise.all([
    loadConfig(controller.signal), loadRuntimeMode(controller.signal), clockRuntimeRequest, authenticationRequest, seriesTitleRequest, playbackRequest
  ]).then(([config, mode, clock, authentication, [seriesTitles, seriesStatus], playback]) => {
    if (disposed) return;
    original = cloneConfig(config);
    applicationBaseline = cloneConfig(config);
    wuiApplicationBaseline = cloneConfig(config);
    draft = configDraft(config);
    savedSeriesTitles = seriesTitles.value || SERIES_TITLE_DEFAULTS;
    draftSeriesTitles = { ...savedSeriesTitles };
    savedPlayback = { ...DEFAULT_PLAYBACK_ENGINES, resume: false, ...playback.value };
    draftPlayback = { ...savedPlayback };
    playbackSettingsError = playback.error ? playback.error.message : '';
    seriesTitleSettingsError = seriesTitles.reason?.message || seriesStatus.reason?.message || '';
    seriesTitlesEnabled = !seriesTitleSettingsError && seriesTitleDisplayEnabled(seriesStatus.value);
    runtimeMode = mode;
    clockRuntime = clock;
    authSettings = authentication.value || { loadError: authentication.error?.message || '認証状態を取得できませんでした。' };
    render();
  }).catch(error => {
    if (disposed || error?.name === 'AbortError') return;
    container.innerHTML = `<section class="panel empty-page"><h2>設定を読み込めません</h2><p></p></section>`;
    container.querySelector('p').textContent = error.message;
  });

  function markChanged() {
    updateStatus();
    dependentUpdates.forEach(update => update());
  }

  function setError(key, element, message) {
    if (message) {
      fieldErrors.set(key, message);
      element.textContent = message;
      element.hidden = false;
    } else {
      fieldErrors.delete(key);
      element.textContent = '';
      element.hidden = true;
    }
  }

  function bindValueField(key, description, options = {}) {
    const definition = { ...FIELD[key], ...options };
    const shell = fieldShell(definition.label, key, description, options);
    const input = document.createElement(options.multiline ? 'textarea' : definition.select ? 'select' : 'input');
    input.className = `settings-input${definition.inputSize ? ` is-${definition.inputSize}` : ''}`;
    if (!options.multiline && !definition.select) input.type = definition.type === 'number' ? 'number' : 'text';
    if (definition.type === 'number') {
      if (definition.min !== undefined) input.min = String(definition.min);
      if (definition.max !== undefined) input.max = String(definition.max);
      input.step = definition.integer ? '1' : String(definition.step ?? 'any');
    }
    if (definition.select) {
      definition.select.forEach(option => {
        const item = document.createElement('option');
        item.value = option.value;
        item.textContent = option.label;
        input.append(item);
      });
    }
    input.value = valueText(draft[key] ?? options.defaultValue);
    if (options.placeholder) input.placeholder = options.placeholder;
    const update = () => {
      const parsed = parseFieldValue(input.value, definition);
      setError(key, shell.error, parsed.error);
      if (!parsed.error) setConfigValue(draft, key, parsed.value, { remove: parsed.remove });
      markChanged();
    };
    input.addEventListener(definition.select ? 'change' : 'input', update);
    shell.control.append(input);
    return { ...shell, input };
  }

  function bindBoolean(key, label, description, options = {}) {
    const shell = fieldShell(label, key, description, options);
    const toggle = switchControl(label, draft[key] === true || (options.defaultTrue && draft[key] !== false));
    toggle.input.addEventListener('change', () => {
      draft[key] = toggle.input.checked;
      markChanged();
    });
    shell.control.append(toggle.wrap);
    return { ...shell, input: toggle.input };
  }

  function sectionFor(tab) {
    const section = document.createElement('div');
    section.className = 'settings-tab-panel';
    section.dataset.tab = tab;
    section.hidden = tab !== activeTab;
    return section;
  }

  function createBasicTab() {
    const tab = sectionFor('basic');
    const connection = card('接続と実行環境', 'Mirakurunの接続先と、Chinachuを動かすユーザーを設定します。');
    connection.section.classList.add('settings-connection');
    const path = bindValueField('mirakurunPath', '番組情報の取得とチューナーの制御を受け持つ、Mirakurunの場所です。http:// で始まるURLか、Unix socketのURLを書きます。', { placeholder: '例: http://127.0.0.1:40772/' });
    connection.body.append(path.wrap);
    const privilege = document.createElement('div');
    privilege.className = 'settings-runtime-status settings-access-warning';
    privilege.innerHTML = '<strong><span aria-hidden="true">⚠</span> </strong><p></p>';
    privilege.querySelector('strong').append(runtimeMode.label);
    privilege.querySelector('p').textContent = runtimeMode.detail;
    const identityGrid = document.createElement('div');
    identityGrid.className = 'settings-fields';
    ['uid', 'gid'].forEach(key => {
      const shell = fieldShell(key === 'uid' ? '権限切替先ユーザー' : '権限切替先グループ', key,
        `Chinachuをrootで起動したときに、実際に動かす${key === 'uid' ? 'ユーザー' : 'グループ'}です。この画面では変更できません。`, { compact: true });
      const input = document.createElement('input');
      input.className = 'settings-input';
      input.value = valueText(draft[key]);
      input.disabled = true;
      shell.control.append(input);
      identityGrid.append(shell.wrap);
    });
    connection.body.append(identityGrid, privilege);
    tab.append(connection.section, createWuiCard().section, createReleaseCard().section);
    return tab;
  }

  function createWuiCard() {
    const wui = card('WUIサーバー・アクセス制限', 'Web画面を開くときのアドレスと、接続できる相手を設定します。');
    const blockGlobal = bindBoolean('wuiBlockGlobalAccess', 'グローバルIPからの接続を拒否', '家庭内などのプライベートなIPアドレスからの接続だけを受け付けます。初期値はONです。', { defaultTrue: true });
    const host = bindValueField('wuiOpenHost', 'Web画面を開くときに使う、このサーバーのIPアドレスです。空欄なら家庭内のアドレスを自動で選びます。見つからないとWeb画面は起動しません。', { placeholder: '自動で選ぶ' });
    const port = bindValueField('wuiOpenPort', 'Web画面を開くときのポート番号です。変えると、ブラウザで開くURLも変わります。', { compact: true, placeholder: '例: 20772' });
    const serverColumn = document.createElement('div');
    serverColumn.className = 'settings-wui-column';
    const serverHeading = document.createElement('h3');
    serverHeading.textContent = 'WUIサーバー';
    serverColumn.append(serverHeading, host.wrap, port.wrap);
    const accessColumn = document.createElement('div');
    accessColumn.className = 'settings-wui-column';
    const accessHeading = document.createElement('h3');
    accessHeading.textContent = 'アクセス制限';
    const accessWarning = globalAccessWarning();
    accessWarning.setAttribute('role', 'note');
    accessColumn.append(accessHeading, blockGlobal.wrap, accessWarning);
    dependentUpdates.push(() => { accessWarning.hidden = draft.wuiBlockGlobalAccess !== false; });
    wui.body.append(serverColumn, accessColumn);
    return wui;
  }

  function createReleaseCard() {
    const release = card('Chinachuの更新', '新しいバージョンが公開されると、一度だけ通知し、更新するまでメニューに印を付けます。');
    const releaseStatus = document.createElement('div');
    releaseStatus.className = 'settings-release-status';
    releaseStatus.setAttribute('role', 'status');
    releaseStatus.textContent = '更新を確認しています…';
    loadRelease(controller.signal).then(report => {
      const text = document.createElement('p');
      const [latest] = report.releases;
      text.textContent = latest
        ? `現在は${report.current}です。${latest.version}${latest.prerelease ? '（プレリリース）' : ''}に更新できます。`
        : `現在は${report.current}です。新しいバージョンはありません。`;
      releaseStatus.replaceChildren(text);
      if (!latest) return;
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'button';
      open.textContent = '変更内容を見る';
      open.addEventListener('click', () => openReleaseDialog(report));
      releaseStatus.append(open);
    }).catch(error => {
      if (error?.name !== 'AbortError') releaseStatus.textContent = '更新を確認できませんでした。';
    });
    release.body.append(releaseStatus, bindValueField('updateNotifyReleases', 'プレリリースは、正式リリースの前に試すための版です。', { defaultValue: 'all' }).wrap);
    return release;
  }

  function createPlaybackTab() {
    const tab = sectionFor('playback');
    const video = card('動画処理', '再生時にサーバーで映像を変換する方法（トランスコード）と、GPUの使い方を設定します。GPUを使うと、変換中のCPUの負荷が下がります。');
    const profile = bindValueField('transcodeProfile', 'GPUが使えるならVA-APIの方式がおすすめです。CPUの負荷が小さく、画質も標準より良くなります。VA-APIの方式は、使う前に短い映像で動くかを確かめます。GPUがインターレース解除に対応していなければその部分だけCPUで行い、GPUで変換できなければ標準の方式で変換します。画質はGPUの世代でも変わるので、実際に再生して見比べてください。', { defaultValue: 'software' });
    const tryRow = document.createElement('div');
    tryRow.className = 'settings-service-controls';
    const tryButton = document.createElement('button');
    tryButton.className = 'button';
    tryButton.type = 'button';
    tryButton.textContent = 'この方式を試す';
    const tryResult = document.createElement('p');
    tryResult.className = 'settings-muted';
    tryResult.setAttribute('role', 'status');
    tryButton.addEventListener('click', async () => {
      tryButton.disabled = true;
      tryResult.textContent = '短い映像を変換して確かめています…';
      try {
        const result = await checkTranscodeProfile(draft.transcodeProfile || 'software', draft.vaapiDevice || '');
        tryResult.textContent = !result.ok ? `この方式では変換できません：${result.reason}` : ['この方式で変換できます。',
          result.deinterlace === 'cpu' ? 'このGPUはインターレース解除に対応していないため、インターレース解除だけCPUで行います。' : '',
          result.rateControl === 'cqp' ? 'このGPUではビットレートの上限を設けられないため、画質を一定にして変換します。' : ''].join('')
      } catch (error) {
        tryResult.textContent = `確かめられませんでした：${error.message}`;
      } finally { tryButton.disabled = false; }
    });
    profile.input.addEventListener('change', () => { tryResult.textContent = ''; });
    tryRow.append(tryButton, tryResult);
    profile.control.append(tryRow);
    const vaapi = bindBoolean('vaapiEnabled', 'VA-API（従来の視聴API）', '外部のアプリなどが使う、以前からの視聴・変換の処理でGPU（VA-API）を使います。この画面での再生には影響しません。対応するGPUとドライバーが必要です。');
    const device = bindValueField('vaapiDevice', '動画の変換に使うGPUです。通常は変える必要はありません。', { placeholder: '例: /dev/dri/renderD128' });
    dependentUpdates.push(() => {
      device.input.disabled = draft.vaapiEnabled !== true && !/^vaapi/.test(draft.transcodeProfile || '');
      device.wrap.classList.toggle('is-disabled', device.input.disabled);
    });
    video.body.append(profile.wrap, vaapi.wrap, device.wrap);
    tab.append(createPlaybackCard().section, video.section);
    return tab;
  }

  function createPlaybackCard() {
    const playback = card(PLAYBACK_SETTING_LABEL, '録画・ライブ・追っかけ再生で最初に使う再生方式を、端末の種類ごとに選びます。' +
      '再生できない場合は残りの方式へ自動で切り替え、再生中もプレイヤーの操作バーから変更できます。');
    const current = detectDeviceClass();
    const grid = document.createElement('div');
    grid.className = 'settings-fields';
    for (const device of DEVICE_CLASSES) {
      const shell = fieldShell(DEVICE_CLASS_LABELS[device] + (device === current ? '（この端末）' : ''), null,
        `初期値: ${PLAYBACK_ENGINE_LABELS[DEFAULT_PLAYBACK_ENGINES[device]]}`, { compact: true });
      const select = document.createElement('select');
      select.className = 'settings-input';
      select.setAttribute('aria-label', `${DEVICE_CLASS_LABELS[device]}の${PLAYBACK_SETTING_LABEL}`);
      for (const engine of PLAYBACK_ENGINES) select.add(new Option(PLAYBACK_ENGINE_LABELS[engine], engine));
      select.value = draftPlayback[device];
      select.disabled = Boolean(playbackSettingsError);
      select.addEventListener('change', () => {
        draftPlayback[device] = select.value;
        markChanged();
      });
      dependentUpdates.push(() => { select.value = draftPlayback[device]; });
      shell.control.append(select);
      grid.append(shell.wrap);
    }
    const resumeShell = fieldShell(PLAYBACK_RESUME_LABEL, null,
      '録画を、前回止めた位置から再生します。位置はブラウザごとに記録します。初期値: しない', { compact: true });
    const resume = switchControl(PLAYBACK_RESUME_LABEL, draftPlayback.resume);
    resume.input.disabled = Boolean(playbackSettingsError);
    resume.input.addEventListener('change', () => {
      draftPlayback.resume = resume.input.checked;
      markChanged();
    });
    dependentUpdates.push(() => {
      resume.input.checked = draftPlayback.resume;
      resume.wrap.querySelector('.settings-switch-state').textContent = draftPlayback.resume ? 'ON' : 'OFF';
    });
    resumeShell.control.append(resume.wrap);
    grid.append(resumeShell.wrap);
    const notes = document.createElement('div');
    notes.className = 'settings-field-help';
    for (const engine of PLAYBACK_ENGINES) {
      const line = document.createElement('p');
      line.textContent = PLAYBACK_ENGINE_DESCRIPTIONS[engine];
      notes.append(line);
    }
    if (playbackSettingsError) {
      const note = document.createElement('p');
      note.className = 'settings-muted';
      note.textContent = '再生方式の設定を読み込めないため、変更できません: ' + playbackSettingsError;
      notes.append(note);
    }
    const devices = document.createElement('p');
    devices.textContent = 'TVはFire TV・Android TV・各社のスマートTVのブラウザです。端末の種類はブラウザの名乗り（User-Agent）で判定します。';
    notes.append(devices);
    playback.body.append(grid, notes);
    return playback;
  }

  function createRecordedDirsEditor() {
    const wrap = document.createElement('div');
    wrap.className = 'settings-recorded-dirs';
    const list = document.createElement('div');
    list.className = 'settings-recorded-dir-list';
    const add = document.createElement('button');
    add.className = 'button';
    add.type = 'button';
    add.textContent = '追加録画先を追加';
    let rows = Array.isArray(draft.recordedDirs) ? draft.recordedDirs.map(item => ({
      original: cloneConfig(item || {}), id: item?.id || '', name: item?.name || '', path: item?.path || '',
      protectRootFilesystem: item?.storage?.protectRootFilesystem === true, createSeriesFolders: item?.createSeriesFolders === true
    })) : [];
    const error = document.createElement('p');
    error.className = 'settings-field-error';
    error.hidden = true;

    const commit = () => {
      const normalized = normalizeRecordedDirs(rows);
      if (normalized.errors.length) {
        fieldErrors.set('recordedDirs', normalized.errors.join('\n'));
        error.textContent = normalized.errors.join(' ');
        error.hidden = false;
      } else {
        fieldErrors.delete('recordedDirs');
        error.hidden = true;
        draft.recordedDirs = normalized.value;
      }
      markChanged();
    };
    const draw = () => {
      list.replaceChildren();
      if (!rows.length) {
        const empty = document.createElement('p');
        empty.className = 'settings-muted';
        empty.textContent = '追加録画先は登録されていません。デフォルト録画先を重複して登録する必要はありません。';
        list.append(empty);
      }
      rows.forEach((row, index) => {
        const item = document.createElement('article');
        item.className = 'settings-recorded-dir';
        const head = document.createElement('header');
        head.innerHTML = `<strong>追加録画先 ${index + 1}</strong>`;
        const remove = document.createElement('button');
        remove.className = 'button is-danger';
        remove.type = 'button';
        remove.textContent = '削除';
        remove.addEventListener('click', () => { rows.splice(index, 1); draw(); commit(); });
        head.append(remove);
        const grid = document.createElement('div');
        grid.className = 'settings-recorded-dir-fields';
        [['id', 'ID（録画先の識別名）'], ['name', '表示名（画面上の名前）'], ['path', 'パス（保存フォルダ）']].forEach(([key, label]) => {
          const field = document.createElement('label');
          field.innerHTML = `<span class="settings-field-title">${label}</span>`;
          const input = document.createElement('input');
          input.className = 'settings-input';
          input.value = row[key];
          input.addEventListener('input', () => { row[key] = input.value; commit(); });
          field.append(input);
          grid.append(field);
        });
        const protection = document.createElement('div');
        protection.className = 'settings-recorded-dir-protection';
        const protectionLabel = document.createElement('span');
        protectionLabel.className = 'settings-field-title';
        protectionLabel.textContent = 'システム領域への誤録画を防止';
        const protectionSwitch = switchControl('システム領域への誤録画を防止', row.protectRootFilesystem);
        protectionSwitch.input.addEventListener('change', () => {
          row.protectRootFilesystem = protectionSwitch.input.checked;
          commit();
        });
        protection.append(protectionLabel, protectionSwitch.wrap);
        const protectionHelp = document.createElement('div');
        protectionHelp.className = 'settings-recorded-dir-help settings-muted';
        protectionHelp.textContent = 'ONにすると、OSと同じ保存領域では録画を開始しません。';
        if (typeof row.original?.storage?.expectedMount === 'string' && row.original.storage.expectedMount.trim() !== '') {
          const legacy = document.createElement('small');
          legacy.textContent = 'マウント先の確認による保護も設定されています。この保護はスイッチとは別に動作します。';
          legacy.className = 'settings-legacy-protection';
          protectionHelp.append(legacy);
        }
        const folders = document.createElement('div');
        folders.className = 'settings-recorded-dir-protection';
        const foldersLabel = document.createElement('span');
        foldersLabel.className = 'settings-field-title';
        foldersLabel.textContent = CREATE_FOLDERS_LABEL;
        const foldersSwitch = switchControl(CREATE_FOLDERS_LABEL, row.createSeriesFolders);
        foldersSwitch.input.addEventListener('change', () => {
          row.createSeriesFolders = foldersSwitch.input.checked;
          commit();
        });
        folders.append(foldersLabel, foldersSwitch.wrap);
        const foldersHelp = document.createElement('div');
        foldersHelp.className = 'settings-recorded-dir-help settings-muted';
        foldersHelp.textContent = CREATE_FOLDERS_HELP;
        grid.append(protection, protectionHelp, folders, foldersHelp);
        item.append(head, grid);
        list.append(item);
      });
    };
    add.addEventListener('click', () => { rows.push({ original: {}, id: '', name: '', path: '', protectRootFilesystem: false, createSeriesFolders: false }); draw(); });
    draw();
    wrap.append(list, add, error);
    return wrap;
  }

  function createRecordingTab() {
    const tab = sectionFor('recording');
    tab.classList.add('settings-recording');
    const naming = card('録画ファイル名', '録画ファイルの名前の付け方を設定します。');
    const format = bindValueField('recordedFormat', '録画ファイルの名前の付け方です。通常は <fulltitle2> を使います。話数や副題まで入れたいときは、番組をシリーズに紐付けて、下の設定をONにしてください。', { wide: true });
    const seriesTitle = bindBoolean('recordedSeriesTitleEnabled', 'シリーズに紐付いた番組情報を使用',
      '作品名・話数・副題が確定した予約では、書式の <fulltitle2> を、それらを使う <fulltitle3> に置き換えます。確定していない予約は、上の書式のままです。名前が長すぎる場合（拡張子などを含めて255バイト、日本語で約85文字まで）は <fulltitle> を使います。画面の表示には影響しません。シリーズ機能を使うならONがおすすめです。初期値はOFFです。', { wide: true });
    const seriesFormat = bindValueField('seriesRenameFormat', 'シリーズの「ファイル名整理」で、録画済みのファイルの名前を変えるときの書式です。確定した作品名・話数・副題を使う <fulltitle3> がおすすめです。拡張子は自動で付くので、書かないでください。長すぎる名前（拡張子を含めて255バイト、日本語で約85文字まで）になるファイルは変更しません。', {
      wide: true, placeholder: '<fulltitle3> <channel-code>[<date:yyyy-mm-dd HHMM>]'
    });
    const prefix = bindBoolean('recordingFilenamePrefixEnabled', '録画中ファイル名に【録画中】を付与', '録画中だけ、ファイル名の先頭に【録画中】を付けます。録画後コマンドで同じことをしている場合は、一緒に使わないでください。');
    const replace = bindBoolean('recordedNameReplaceEnclosingCharacters', '囲み文字の置換', '録画ファイル名の「🈟」「🈞」「🈑」などを、「[新]」「[再]」「[字]」に置き換えます。番組表の表示は変わりません。');
    naming.body.append(format.wrap, seriesTitle.wrap, seriesFormat.wrap, prefix.wrap, replace.wrap);

    const organizing = card('録画フォルダ振り分け', '録画が終わったファイルを、録画先の中にあるフォルダへ移します。');
    const organizeEnabled = bindBoolean('recordedFolderOrganizeEnabled', '録画終了後に自動振り分け', '録画先のすぐ下にあるフォルダへ移します。別の録画先へは移しません。合うフォルダがないときに作るかどうかは、「ストレージ」で録画先ごとに選べます。');
    const organizeOrder = bindValueField('recordedFolderOrganizeOrder', 'どのフォルダへ入れるかを決める手がかりの順番です。手動で振り分けるときにも使います。');
    if (draft.recordedFolderOrganizeOrder === undefined) organizeOrder.input.value = 'filename';
    organizing.body.append(organizeEnabled.wrap, organizeOrder.wrap);

    const drop = card('DROP検出・保存TS解析', '録画した映像に欠け（DROP）がないかを調べる方法を設定します。自動解析の一時停止・再開は、押すとすぐに反映されます。');
    const dropMode = bindValueField('dropDetectionMode', '録画の映像が欠けていないかを調べる方法です。');
    if (draft.dropDetectionMode === undefined || draft.dropDetectionMode === null) {
      dropMode.input.value = 'mirakurun';
    } else if (['ts', 'both'].includes(draft.dropDetectionMode)) {
      const legacy = document.createElement('option');
      legacy.value = draft.dropDetectionMode;
      legacy.textContent = draft.dropDetectionMode === 'ts' ? '現在の設定：旧TSストリーム解析' : '現在の設定：旧Mirakurun＋ストリーム解析';
      dropMode.input.prepend(legacy);
      dropMode.input.value = draft.dropDetectionMode;
    } else if (!DROP_DETECTION_MODES.some(option => option.value === draft.dropDetectionMode)) {
      const current = document.createElement('option');
      current.value = '';
      current.disabled = true;
      current.textContent = `現在の設定: ${formatChangeValue(draft.dropDetectionMode, false, 'dropDetectionMode')}（選び直してください）`;
      dropMode.input.prepend(current);
      dropMode.input.value = '';
    }
    const dropDescription = document.createElement('span');
    dropDescription.className = 'settings-muted';
    dependentUpdates.push(() => {
      dropDescription.textContent = DROP_DETECTION_MODES.find(option => option.value === dropMode.input.value)?.description ||
        (['ts', 'both'].includes(dropMode.input.value) ? '以前の方式の設定をそのまま使っています。新しい方式にするには、選び直してください。' :
          '保存するにはDROP検出方式を選び直してください。現在の設定値は自動では変更しません。');
    });
    dropMode.wrap.querySelector('.settings-field-help').append(dropDescription);
    const autoControls = document.createElement('div');
    autoControls.className = 'settings-auto-ts-controls';
    const maxRecordings = bindValueField('autoTsMaxRecordings', '今の録画と、5分以内に始まる録画の本数が、この数以下のときに自動解析を始めます。初期値は0本（録画がないとき）です。', { compact: true });
    if (draft.autoTsMaxRecordings === undefined) maxRecordings.input.value = '0';
    const runtimeLine = document.createElement('p');
    runtimeLine.className = 'settings-muted';
    const pauseButton = document.createElement('button');
    pauseButton.type = 'button';
    pauseButton.className = 'button';
    const runtimeNotice = document.createElement('p');
    runtimeNotice.className = 'settings-muted';
    updateAutoTsDisplay = () => {
      const enabled = autoTsRuntime?.enabled === true;
      const running = autoTsRuntime?.state === 'running';
      const paused = autoTsRuntime?.paused === true;
      const counts = autoTsRuntime?.counts;
      runtimeLine.textContent = enabled && counts
        ? `稼働状態：${paused ? running ? '停止要求中' : '一時停止中' : running ? '解析中' : '待機中'} / 残り${counts.remaining}件・失敗${counts.failed}件`
        : 'Operatorで自動解析が有効になっていません。';
      pauseButton.textContent = paused ? '自動解析を再開' : '自動解析を一時停止';
      pauseButton.disabled = !enabled || runtimeNotice.dataset.busy === 'true';
    };
    pauseButton.addEventListener('click', async () => {
      runtimeNotice.dataset.busy = 'true';
      runtimeNotice.textContent = '';
      updateAutoTsDisplay();
      try { await requestAutoTsAction(autoTsRuntime?.paused ? 'auto-resume' : 'auto-pause'); }
      catch (error) { runtimeNotice.textContent = error.message; }
      finally { runtimeNotice.dataset.busy = 'false'; updateAutoTsDisplay(); }
    });
    const runtimeRow = document.createElement('div');
    runtimeRow.className = 'settings-auto-ts-runtime';
    runtimeRow.append(runtimeLine, pauseButton);
    autoControls.append(runtimeRow, runtimeNotice);
    const updateAutoControls = () => {
      autoControls.hidden = !['file', 'mirakurun-file'].includes(dropMode.input.value);
      maxRecordings.wrap.hidden = autoControls.hidden;
      updateAutoTsDisplay();
    };
    dependentUpdates.push(updateAutoControls);
    drop.body.append(dropMode.wrap, maxRecordings.wrap, autoControls);

    const priority = card('録画の優先順位', 'チューナーが足りないときに、どの録画を優先するかを設定します。');
    const boundary = bindValueField('recordingBoundaryPolicy', 'チューナーが足りず番組が続くとき、前の番組の終わりと次の番組の始まりのどちらを守るかです。ルールで「優先保護」にした番組があれば、そちらを守ります。初期値は終了優先です。', { compact: true });
    if (draft.recordingBoundaryPolicy === undefined) boundary.input.value = 'end';
    priority.body.append(boundary.wrap,
      bindValueField('handoffPrepSeconds', '番組が始まる何秒前から録画の準備をするかです。チューナーが足りないときは、前の番組の終わりをこの秒数まで早く切り上げることがあります。空欄なら10秒、最大60秒です。', { compact: true }).wrap,
      bindValueField('recordingPriority', 'ほかのソフトともチューナーを分け合うときの優先度です。数字が大きいほど優先されます。空欄か0なら2です。', { compact: true }).wrap
    );

    const commands = card('録画後の処理', '録画が終わった後に、自動で行う処理を設定します。');
    commands.body.append(
      bindValueField('recordedCommand', '録画が終わり、ファイルの保存が済んだ後に実行するコマンドです。途中で止めた録画でも実行します。空欄なら何もしません。', { multiline: true, wide: true }).wrap,
      bindBoolean('recordedCommandSerial', '録画後コマンドを1件ずつ実行', 'ONなら順番に1件ずつ、OFFなら同時に実行します。録画の開始・終了の前後15秒は、新しいコマンドを始めません。初期値はONです。', { defaultTrue: true }).wrap,
      bindBoolean('recordedThumbnailAutoEnabled', 'サムネイル自動作成', '録画が終わるとサムネイルを作ります。まだない録画の分も、あとから自動で作ります。OFFでも手動で作れます。作成済みの画像は消しません。初期値はONです。', { defaultTrue: true }).wrap
    );
    tab.append(naming.section, priority.section, commands.section, organizing.section, drop.section);
    return tab;
  }

  function createStorageTab() {
    const tab = sectionFor('storage');
    const destination = card('録画先', '録画ファイルを保存する場所と、間違った場所への録画を防ぐ設定です。');
    const defaultDir = bindValueField('recordedDir', 'ルールで録画先を選んでいない番組は、ここに保存します。');
    const rootProtection = fieldShell('システム領域への誤録画を防止', 'recordedStorage.protectRootFilesystem', '録画先がOSと同じ領域になっているときは、録画を始めずに警告します。HDDが外れたまま、OSのディスクに録画してしまうのを防ぎます。OSと同じ領域に録画する場合はOFFにしてください。');
    const rootProtectionSwitch = switchControl('デフォルト録画先のシステム領域への誤録画を防止', draft.recordedStorage?.protectRootFilesystem === true);
    rootProtectionSwitch.input.addEventListener('change', () => {
      updateRecordedStorageRootProtection(draft, rootProtectionSwitch.input.checked);
      markChanged();
    });
    rootProtection.control.append(rootProtectionSwitch.wrap);
    if (typeof draft.recordedStorage?.expectedMount === 'string' && draft.recordedStorage.expectedMount.trim() !== '') {
      const legacy = document.createElement('span');
      legacy.className = 'settings-legacy-protection';
      legacy.textContent = 'マウント先の確認による保護も設定されています。この保護はスイッチをOFFにしても引き続き動作します。';
      rootProtection.control.append(legacy);
    }
    destination.body.append(defaultDir.wrap, rootProtection.wrap,
      bindBoolean('recordedDirCreateSeriesFolders', CREATE_FOLDERS_LABEL, CREATE_FOLDERS_HELP).wrap);
    const dirs = fieldShell('追加録画先', null, 'ルールごとに選べる録画先を追加します。', { wide: true });
    dirs.control.append(createRecordedDirsEditor());
    destination.body.append(dirs.wrap);

    const wake = card('録画先HDDの事前起動', '録画の前に、休止中のHDDを起こしておきます。HDDの起動を待つ間に、録画の冒頭が欠けるのを防ぎます。');
    wake.body.append(bindValueField('recordedStorageWakeupBeforeSec', '録画開始の何秒前に起こすかです。300なら5分前です。空欄か0なら起こしません。', { compact: true }).wrap);

    const capacity = card('ストレージ容量の監視', '録画先の空きが少なくなったときの、警告と動作を設定します。');
    const warningGroup = document.createElement('section');
    warningGroup.className = 'settings-field-group';
    const warningHeading = document.createElement('h3');
    warningHeading.className = 'settings-subsection-title';
    warningHeading.textContent = '容量警告';
    const warningNote = document.createElement('p');
    warningNote.className = 'settings-muted is-wide';
    warningNote.textContent = '警告の方法は2つあり、それぞれ独立しています。片方だけでも、両方でも使えます。両方使うと、先に当てはまったほうで知らせます。';
    warningGroup.append(warningHeading, warningNote,
      bindValueField('storageLowSpaceWarningThresholdGB', '空き容量がこの値を下回ると警告します。下の「残しておく空き容量」より大きくしてください。空欄か0なら、この方法では警告しません。', { compact: true }).wrap,
      bindValueField('storageShortageWarningDays', '「残しておく空き容量」を下回るまで、あと何日になったら警告するかです。残り日数は、今の予約と録画のペースによる概算です。空欄なら7日、最大60日です。0なら、この方法では警告しません。', { compact: true }).wrap,
      bindValueField('storageLowSpaceWarningIntervalMinutes', 'どちらの方法でも、警告が続いているときに何分ごとに知らせ直すかです。1440なら24時間ごとです。', { compact: true }).wrap
    );
    capacity.body.append(warningGroup);

    const lowGroup = document.createElement('section');
    lowGroup.className = 'settings-field-group';
    const lowHeading = document.createElement('h3');
    lowHeading.className = 'settings-subsection-title';
    lowHeading.textContent = '容量不足';
    lowGroup.append(lowHeading,
      bindValueField('storageLowSpaceThresholdGB', '空き容量がこの値を下回らないように録画します。録り終えると下回る見込み（概算）の番組は、始めずに見送って知らせます。実際に下回ったときは、下で選んだ動作をします。空欄なら10 GBです。「古い録画ファイルを削除」では見送りをせず、空欄なら3 GBです。', { compact: true }).wrap,
      bindValueField('storageLowSpaceCriticalNotifyIntervalMinutes', '容量不足のままのとき、何分ごとに知らせ直すかです。', { compact: true }).wrap
    );
    const action = bindValueField('storageLowSpaceAction', [
      '空きが足りなくなった録画先での動きを選びます。',
      '・新規録画のみ停止：録画中の番組は続けます。空きがなくなると途中で切れることがあります。',
      '・録画中を含めて停止：録画中の番組も止めます。',
      '・古い録画ファイルを削除：録画先とその中のフォルダにあるTS・M2TSを、古い順に消します。自分で置いたファイルも消えます。消せないときは、録画中の番組も止めます。'
    ].join('\n'), { wide: true });
    if (!FIELD.storageLowSpaceAction.select.some(option => option.value === draft.storageLowSpaceAction)) action.input.value = 'stop';
    lowGroup.append(action.wrap);
    capacity.body.append(lowGroup);
    tab.append(destination.section, wake.section, capacity.section);
    return tab;
  }

  function createHistoryTab() {
    const tab = sectionFor('history');
    const retention = card('履歴保持期間', '予約や録画の履歴を、何日残すかを設定します。録画ファイルは消えません。');
    const shell = fieldShell('履歴の保持期間', null, '予約と録画の履歴を残す日数です。0なら自動で消しません。ここを変えると、3種類の履歴すべてが同じ日数になります。初期値は365日です。', { compact: true });
    const input = document.createElement('input');
    input.className = 'settings-input';
    input.type = 'number';
    input.min = '0';
    input.step = '1';
    input.setAttribute('aria-label', '履歴の保持期間（日）');
    const values = historyRetentionValues(draft);
    const same = values.every(item => item.days === values[0].days);
    input.value = same ? String(values[0].days) : '';
    input.placeholder = same ? '' : '個別設定中';
    const unit = document.createElement('span');
    unit.textContent = '日';
    const control = document.createElement('div');
    control.className = 'settings-retention-input';
    control.append(input, unit);
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '個別設定中：各履歴の保持期間を確認';
    const list = document.createElement('ul');
    details.append(summary, list);
    const updateDetails = () => {
      const current = historyRetentionValues(draft);
      details.hidden = current.every(item => item.days === current[0].days);
      list.replaceChildren(...current.map(item => {
        const row = document.createElement('li');
        const raw = draft[item.key];
        row.textContent = `${FIELD[item.key].label}：${item.days}日` +
          (raw === undefined ? '（未指定）' : `（設定値：${valueText(raw)}）`);
        return row;
      }));
    };
    dependentUpdates.push(updateDetails);
    input.addEventListener('input', () => {
      const parsed = parseFieldValue(input.value, { label: '履歴の保持期間', type: 'number', integer: true, min: 0, required: true });
      setError('historyRetention', shell.error, parsed.error);
      if (!parsed.error) {
        setHistoryRetentionDays(draft, parsed.value);
        input.placeholder = '';
      }
      markChanged();
    });
    shell.control.append(control);
    shell.control.append(details);
    retention.body.append(shell.wrap);
    const behavior = card('録画結果の記録', '録画結果をCSVファイルにも保存するか設定します。');
    behavior.body.append(
      bindBoolean('recordingResultCsvEnabled', '録画結果CSVの自動保存', '録画の結果を、月ごとのCSVファイルに書き足します。初期値はOFFです。').wrap
    );
    tab.append(retention.section, behavior.section);
    return tab;
  }

  function normalizeServices(raw) {
    const excluded = new Set((draft.excludeServices || []).map(String));
    const order = new Map((draft.serviceOrder || []).map((id, index) => [String(id), index + 1]));
    return raw.map(service => ({
      raw: service,
      id: Number(service.id),
      name: String(service.name || ''),
      excluded: excluded.has(String(service.id)),
      order: order.get(String(service.id)) || ''
    })).sort((a, b) => summarizeService(a.raw).localeCompare(summarizeService(b.raw), 'ja'))
      .map((item, stableIndex) => ({ ...item, stableIndex }));
  }

  function commitServices(kind) {
    if (!services) return;
    if (kind === 'excluded') draft.excludeServices = services.filter(item => item.excluded).map(item => item.id);
    else draft.serviceOrder = sortSettingsServices(services).filter(item => item.order !== '').map(item => item.id);
    markChanged();
  }

  function createProgramsTab() {
    const tab = sectionFor('programs');
    const matching = card('番組名とルールの照合', '番組名のそろえ方と、予約ルールに当てはまる番組の探し方を設定します。');
    matching.body.append(
      bindBoolean('epgTitleHalfWidthEnabled', '番組タイトルの英数字を半角に統一', '番組表を取得するときに、番組名の全角の英数字と一部の記号を半角にそろえます。すでにある録画の記録やファイル名は変わりません。').wrap,
      bindValueField('normalizationForm', '全角・半角などの違いを、同じ文字とみなして番組を探します。通常はNFKCのままにしてください。変えると、当てはまる番組が変わることがあります。', {
        select: [{ value: '', label: '使わない（違う文字として扱う）' }, { value: 'NFC', label: 'NFC' }, { value: 'NFD', label: 'NFD' }, { value: 'NFKC', label: 'NFKC' }, { value: 'NFKD', label: 'NFKD' }]
      }).wrap
    );

    const serviceCard = card('放送サービス', '使わないチャンネルを番組表と録画予約から外し、残りの並び順を決めます。外すものにチェックを入れてください。');
    const controls = document.createElement('div');
    controls.className = 'settings-service-controls';
    const load = document.createElement('button');
    load.className = 'button';
    load.type = 'button';
    load.textContent = 'サービス一覧を読み込む';
    const status = document.createElement('p');
    status.className = 'settings-muted';
    status.textContent = `現在の設定: 除外 ${(draft.excludeServices || []).length}件 / 順序 ${(draft.serviceOrder || []).length}件`;
    const list = document.createElement('div');
    list.className = 'settings-service-list';
    const updateServiceStatus = () => {
      status.textContent = `サービス ${services.length}件 / 除外 ${services.filter(item => item.excluded).length}件 / 順序指定 ${services.filter(item => item.order !== '').length}件`;
    };
    const rows = new Map();
    let pointerPending = false, reorderPending = false;
    const reorder = () => {
      const focused = list.contains(document.activeElement) ? document.activeElement : null;
      sortSettingsServices(services).forEach((item, index) => {
        const row = rows.get(item);
        if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
      });
      if (focused && document.activeElement !== focused) focused.focus({ preventScroll: true });
    };
    const finishPointer = () => {
      document.removeEventListener('click', finishPointer);
      document.removeEventListener('pointercancel', finishPointer);
      pointerPending = false;
      if (reorderPending) { reorderPending = false; reorder(); }
    };
    list.addEventListener('pointerdown', () => {
      pointerPending = true;
      // Keep the tapped row in place until its click has reached its target.
      document.addEventListener('click', finishPointer, { once: true, signal: controller.signal });
      document.addEventListener('pointercancel', finishPointer, { once: true, signal: controller.signal });
    });
    const draw = () => {
      list.replaceChildren();
      rows.clear();
      for (const key of fieldErrors.keys()) if (key.startsWith('serviceOrder:')) fieldErrors.delete(key);
      updateStatus();
      services.forEach(item => {
        const row = document.createElement('article');
        row.className = 'settings-service-row';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.checked = item.excluded;
        check.setAttribute('aria-label', `${item.name}を除外`);
        check.addEventListener('change', () => { item.excluded = check.checked; commitServices('excluded'); updateServiceStatus(); row.classList.toggle('is-excluded', item.excluded); });
        const info = document.createElement('div');
        info.innerHTML = '<strong></strong><small></small>';
        info.querySelector('strong').textContent = item.name || `サービス ${item.id}`;
        info.title = `${item.name} / ${summarizeService(item.raw)}`;
        info.querySelector('small').textContent = summarizeService(item.raw);
        const logo = createChannelLogo({ name: item.name, url: item.raw.hasLogoData === true
          ? `/api/channel/${item.id.toString(36)}/logo.png` : null });
        const orderLabel = document.createElement('label');
        orderLabel.innerHTML = '<span>順序</span>';
        const order = document.createElement('input');
        order.type = 'number';
        order.min = '1';
        order.className = 'settings-input';
        order.value = item.order;
        order.step = '1';
        order.setAttribute('aria-label', `${item.name}の表示順序`);
        const error = document.createElement('span');
        error.className = 'settings-field-error';
        error.hidden = true;
        const commitOrder = () => {
          const value = order.value;
          const invalid = order.validity.badInput || value !== '' && (!Number.isInteger(Number(value)) || Number(value) < 1);
          setError(`serviceOrder:${item.id}`, error, invalid ? '順序は1以上の整数で指定してください。' : '');
          if (invalid) { markChanged(); return; }
          if (item.order === value) { markChanged(); return; }
          item.order = value;
          commitServices('order');
          updateServiceStatus();
          if (pointerPending) reorderPending = true;
          else reorder();
        };
        order.addEventListener('blur', commitOrder);
        order.addEventListener('keydown', event => {
          if (event.key === 'Enter') { event.preventDefault(); commitOrder(); }
        });
        orderLabel.append(order);
        row.classList.toggle('is-excluded', item.excluded);
        const excludeLabel = document.createElement('label');
        excludeLabel.className = 'settings-service-exclude';
        excludeLabel.append(document.createTextNode('除外'), check);
        orderLabel.className = 'settings-service-order';
        row.append(excludeLabel, logo.element, info, orderLabel, error);
        row.addEventListener('click', event => {
          if (excludeLabel.contains(event.target) || orderLabel.contains(event.target)) return;
          check.click();
        });
        rows.set(item, row);
        list.append(row);
      });
      reorder();
      updateServiceStatus();
    };
    load.addEventListener('click', async () => {
      load.disabled = true;
      status.textContent = 'Mirakurunからサービス一覧を読み込んでいます…';
      try {
        services = normalizeServices(await loadMirakurunServices(draft.mirakurunPath, controller.signal));
        draw();
      } catch (error) {
        status.textContent = `${error.message}。現在のサービス選択と表示順は変更していません。`;
      } finally { load.disabled = false; }
    });
    controls.append(load, status);
    serviceCard.body.append(controls, list);
    tab.append(matching.section, serviceCard.section);
    return tab;
  }

  function createSeriesTab() {
    const tab = sectionFor('series');
    const info = card('シリーズ辞書',
      'シリーズの作品名・話数・副題を調べるための、外部の辞書を選びます。OFFにした辞書は、取得も利用もしません。取得済みのデータは残ります。');
    const grid = document.createElement('div');
    grid.className = 'settings-series-dictionary';
    const usageHeading = document.createElement('h3');
    usageHeading.textContent = '辞書の利用設定';
    usageHeading.className = 'settings-series-usage';
    const acquisitionHeading = document.createElement('h3');
    acquisitionHeading.textContent = '取得設定・取得状況';
    acquisitionHeading.className = 'settings-series-acquisition';
    const syobocal = bindBoolean('seriesUseSyobocal', 'しょぼいカレンダーを利用する',
      '主にアニメの作品名・話数・副題・放送の情報を補います。', { defaultTrue: true }).wrap;
    const bangumi = bindBoolean('bangumiEnabled', 'Bangumiを利用する',
      '主に国内の実写作品と、各話の情報を補います。Bangumi Archiveから取得します。').wrap;
    const wikipedia = bindBoolean('wikipediaEnabled', 'Wikipediaを利用する',
      '日本語版Wikipediaから、実写作品の放送・各話・副題の情報を取得して補います。').wrap;
    syobocal.classList.add('settings-series-syobocal');
    bangumi.classList.add('settings-series-bangumi');
    wikipedia.classList.add('settings-series-wikipedia');
    const startYear = bindValueField('wikipediaStartYear', '今年からこの年まで、さかのぼって作品の情報を集めます。変えても、取得済みのデータは残ります。', {
      label: 'Wikipediaの取得開始年', type: 'number', integer: true, min: 1, max: 9999, required: true, defaultValue: 2000
    }).wrap;
    startYear.classList.add('settings-series-start-year');
    const status = document.createElement('div');
    status.className = 'settings-runtime-status settings-series-status';
    status.innerHTML = '<div class="settings-series-sources" data-series-dictionary-status>取得状況を読み込んでいます…</div>' +
      '<section class="settings-series-progress" hidden aria-label="Wikipediaの初回収集状況">' +
      '<div data-wikipedia-completed></div><div data-wikipedia-active></div>' +
      '<progress hidden aria-label="処理中の年度の候補処理進捗"></progress></section>';
    grid.append(usageHeading, syobocal, bangumi, wikipedia, acquisitionHeading, startYear, status);
    info.body.append(grid);
    const display = card('番組情報の表示', 'シリーズに紐付いた番組の表示を、画面ごとに選びます。録画ファイル名には影響しません。');
    const titleDisplay = fieldShell(SERIES_TITLE_SETTING_LABEL, 'seriesTitleDisplay',
      'シリーズの作品名・話数・副題を、選んだ画面に表示します。「詳細」は、番組を開いた画面と、マウスを乗せたときの表示です。' +
      '元の番組情報も一緒に表示します。OFFのときや、シリーズの情報がない番組は、元の番組情報だけを表示します。', { wide: true });
    titleDisplay.help.id = 'settings-series-title-description';
    if (!seriesTitlesEnabled) {
      const note = document.createElement('span');
      note.className = 'settings-muted';
      note.textContent = seriesTitleSettingsError || 'シリーズ連携が無効のため、保存済みの表示設定を変更できません。';
      titleDisplay.help.append(note);
    }
    const checkboxes = document.createElement('fieldset');
    checkboxes.className = 'settings-series-title-options';
    checkboxes.setAttribute('aria-label', SERIES_TITLE_SETTING_LABEL);
    checkboxes.setAttribute('aria-describedby', titleDisplay.help.id);
    checkboxes.disabled = !seriesTitlesEnabled;
    titleDisplay.wrap.classList.toggle('is-disabled', !seriesTitlesEnabled);
    for (const [key, name] of Object.entries(SERIES_TITLE_LABELS)) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = draftSeriesTitles[key];
      input.addEventListener('change', () => {
        draftSeriesTitles[key] = input.checked;
        markChanged();
      });
      // Synchronize with the saved values returned after a partial WUI config update.
      dependentUpdates.push(() => { input.checked = draftSeriesTitles[key]; });
      label.append(input, name);
      checkboxes.append(label);
    }
    titleDisplay.control.append(checkboxes);
    display.body.append(titleDisplay.wrap);
    tab.append(info.section, display.section);
    return tab;
  }

  async function updateSeriesDictionaryStatus() {
    const target = container.querySelector('[data-series-dictionary-status]');
    if (disposed || activeTab !== 'series' || !target || seriesDictionaryStatusLoading) return;
    seriesDictionaryStatusLoading = true;
    try {
      const [series, drama] = await Promise.allSettled([
        loadSeriesStatus({ signal: controller.signal }), loadDramaDictionaryStatus(controller.signal)
      ]);
      const syobocal = series.value?.availability?.dictionaryStatus;
      const result = drama.value;
      const sources = {
        syobocal: syobocal && {
          phase: syobocal.phase, enabled: syobocal.enabled, publishedAt: syobocal.published?.lastSuccessAt,
          works: syobocal.published?.counts?.titles, episodes: syobocal.published?.counts?.episodes, error: syobocal.lastError?.message
        },
        ...result?.sources
      };
      if (disposed || !target.isConnected) return;
      const formatter = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'short', timeStyle: 'short' });
      const phases = { disabled: '無効', waiting: '取得待ち', preparing: '準備中', updating: '取得・更新中', ready: '取得済み', failed: '更新に失敗', paused: '一時停止' };
      const lines = [];
      for (const [key, label] of [['syobocal', 'しょぼいカレンダー'], ['bangumi', 'Bangumi'], ['wikipedia', 'Wikipedia']]) {
        const value = sources[key];
        const row = document.createElement('dl');
        const name = document.createElement('dt');
        const phase = document.createElement('dd');
        name.textContent = label;
        phase.textContent = value ? phases[value.phase] || '取得待ち' : '取得状況を確認できません';
        row.append(name, phase);
        if (value) {
          const detail = document.createElement('dd');
          detail.className = 'settings-series-source-detail';
          const counts = document.createElement('span');
          const updated = document.createElement('span');
          counts.textContent = (value.works || 0).toLocaleString() + '作品・' + (value.episodes || 0).toLocaleString() + '各話';
          updated.textContent = '最終更新 ' + (value.publishedAt ? formatter.format(value.publishedAt) : '未更新');
          detail.append(counts, updated);
          row.append(detail);
          if (value.enabled && value.error) {
            const error = document.createElement('dd');
            error.className = 'settings-series-source-error';
            error.textContent = value.error;
            row.append(error);
          }
        }
        lines.push(row);
      }
      target.replaceChildren(...lines);
      const progress = target.nextElementSibling;
      const years = result?.years || [];
      const currentYear = Number(formatter.formatToParts().find(part => part.type === 'year')?.value);
      const firstYear = Math.min(currentYear, result?.startYear ?? currentYear);
      // Status is source-wide. Only infer the active year when one initial collection has outstanding candidates.
      const pending = sources.wikipedia?.phase === 'updating' ? years.filter(row =>
        row.year >= firstYear && row.year <= currentYear + 1 && !row.completedAt && row.completed < row.total) : [];
      const active = pending.length === 1 ? pending[0] : null;
      const completed = wikipediaCompletedRanges(years);
      progress.hidden = !result;
      progress.querySelector('[data-wikipedia-completed]').textContent = '初回収集済み ' + (completed || 'なし');
      progress.querySelector('[data-wikipedia-active]').textContent = active ?
        '処理中の年度（推定） ' + active.year + '年 · ' +
          active.completed.toLocaleString() + ' / ' + active.total.toLocaleString() + '件処理済み' :
        pending.length > 1 ? '処理中の年度を特定できません' : '';
      const bar = progress.querySelector('progress');
      bar.hidden = !active;
      if (active) {
        bar.max = active.total;
        bar.value = active.completed;
        bar.setAttribute('aria-label', active.year + '年の候補処理進捗（推定）');
      }
    } catch (error) {
      if (!disposed && target.isConnected && error.name !== 'AbortError') target.textContent = error.message;
    } finally {
      seriesDictionaryStatusLoading = false;
    }
  }

  function normalizeBroadcastClockChannels(raw) {
    const channels = new Map();
    raw.forEach(service => {
      const channel = service?.channel;
      if (!channel || channel.type !== 'GR' || (typeof channel.channel !== 'string' && typeof channel.channel !== 'number')) return;
      const key = String(channel.channel);
      const names = channels.get(key)?.names || new Set();
      const name = String(channel.name || service.name || '').trim();
      if (name) names.add(name);
      channels.set(key, { channel: key, names });
    });
    return [...channels.values()].sort((left, right) => left.channel.localeCompare(right.channel, 'ja', { numeric: true }));
  }

  function drawBroadcastClockChannels(select, status) {
    const selected = typeof draft.broadcastClockGrChannel === 'string' ? draft.broadcastClockGrChannel : '';
    select.replaceChildren();
    const automatic = document.createElement('option');
    automatic.value = '';
    automatic.textContent = '自動（空きチューナーで受信可能な最初のGR局）';
    select.append(automatic);
    if (broadcastClockChannels) {
      broadcastClockChannels.forEach(item => {
        const option = document.createElement('option');
        option.value = item.channel;
        const names = [...item.names];
        option.textContent = `GR/${item.channel}${names.length ? ` — ${names[0]}${names.length > 1 ? ` ほか${names.length - 1}局` : ''}` : ''}`;
        option.title = `GR/${item.channel}${names.length ? ` — ${names.join(' / ')}` : ''}`;
        select.append(option);
      });
    }
    if (selected && ![...select.options].some(option => option.value === selected)) {
      const current = document.createElement('option');
      current.value = selected;
      current.textContent = `GR/${selected}（現在の設定・一覧では未確認）`;
      select.append(current);
    }
    select.value = selected;
    updateBroadcastClockChannelDescription(select);
    if (broadcastClockChannels) status.textContent = `MirakurunからGR物理チャンネル ${broadcastClockChannels.length}件を読み込みました。`;
  }

  function updateBroadcastClockChannelDescription(select) {
    const description = select.closest('.settings-field-control').querySelector('.settings-clock-channel-description');
    const channel = broadcastClockChannels?.find(item => item.channel === select.value);
    description.textContent = channel && channel.names.size ? `GR/${channel.channel}: ${[...channel.names].join(' / ')}` : '';
    description.hidden = !description.textContent;
    select.title = select.selectedOptions[0]?.title || select.selectedOptions[0]?.textContent || '';
  }

  async function loadBroadcastClockChannels(select, status, button) {
    if (broadcastClockChannelsRequest) return broadcastClockChannelsRequest;
    button.disabled = true;
    status.textContent = 'MirakurunからGRチャンネル一覧を読み込んでいます…';
    broadcastClockChannelsRequest = loadMirakurunServices(draft.mirakurunPath, controller.signal).then(raw => {
      broadcastClockChannels = normalizeBroadcastClockChannels(raw);
      if (!disposed && select.isConnected) drawBroadcastClockChannels(select, status);
    }).catch(error => {
      if (error?.name === 'AbortError') return;
      if (!disposed && status.isConnected) status.textContent = `${error.message}。自動選択または現在保存されている物理チャンネルはそのまま利用できます。`;
    }).finally(() => {
      broadcastClockChannelsRequest = null;
      if (!disposed && button.isConnected) button.disabled = draft.broadcastClockEnabled !== true;
    });
    return broadcastClockChannelsRequest;
  }

  function createClockTab() {
    const tab = sectionFor('clock');
    tab.classList.add('settings-clock');
    const monitor = card('放送波との時刻差を確認（オフライン向け）', '放送の時刻と、このサーバーの時刻の差を調べます。ONにしても、サーバーの時刻は変わりません。インターネットで時刻を合わせている環境（NTP）では、OFFのままで構いません。');
    const enabled = bindBoolean('broadcastClockEnabled', '定期的に時刻差を確認', '録画や近い予約がなく、チューナーが空いているときだけ調べます。初期値はOFFです。');
    const interval = bindValueField('broadcastClockIntervalHours', '日本時間の2時40分を基準に、この間隔で調べます。録画などで調べられないときは、その回を飛ばします。', { compact: true });
    if (draft.broadcastClockIntervalHours === undefined) interval.input.value = '3';

    const channel = fieldShell('基準GRチャンネル', 'broadcastClockGrChannel', '時刻を調べるのに使う地デジのチャンネルです。自動なら、空いているチューナーで受信できる最初の局を使います。局による差を避けたいときは、1つに決めてください。', { wide: true });
    const channelSelect = document.createElement('select');
    channelSelect.className = 'settings-input';
    channelSelect.dataset.broadcastClockChannel = 'true';
    const channelControls = document.createElement('div');
    channelControls.className = 'settings-clock-channel-controls';
    const load = document.createElement('button');
    load.className = 'button';
    load.type = 'button';
    load.textContent = 'GRチャンネル一覧を読み込む';
    const channelStatus = document.createElement('span');
    channelStatus.className = 'settings-muted';
    channelStatus.textContent = '未読込です。自動選択は一覧を読み込まなくても利用できます。';
    const channelDescription = document.createElement('span');
    channelDescription.className = 'settings-muted settings-clock-channel-description';
    channelSelect.addEventListener('change', () => {
      setConfigValue(draft, 'broadcastClockGrChannel', channelSelect.value, { remove: channelSelect.value === '' });
      updateBroadcastClockChannelDescription(channelSelect);
      markChanged();
    });
    load.addEventListener('click', () => loadBroadcastClockChannels(channelSelect, channelStatus, load));
    channelControls.append(channelSelect, load);
    channel.control.append(channelControls, channelStatus, channelDescription);
    drawBroadcastClockChannels(channelSelect, channelStatus);
    dependentUpdates.push(() => {
      const disabled = draft.broadcastClockEnabled !== true;
      [interval, channel].forEach(field => field.wrap.classList.toggle('is-disabled', disabled));
      interval.input.disabled = disabled;
      channelSelect.disabled = disabled;
      load.disabled = disabled || broadcastClockChannelsRequest !== null;
    });
    monitor.body.append(enabled.wrap, interval.wrap, channel.wrap);

    const adjustment = card('時刻補正について', 'インターネットに接続できる環境では、NICTなどのNTPサーバーを利用した時刻同期を推奨します。放送波による時刻確認・補正は、主にオフライン環境向けです。確認コマンドは時刻差の確認のみを行い、補正コマンドはOSの時刻を変更します。');
    const notes = document.createElement('details');
    notes.className = 'settings-clock-guide';
    const summary = document.createElement('summary');
    summary.textContent = '手動で時刻を確認・補正する';
    const intro = document.createElement('p');
    intro.textContent = '補正を使う前にchronyを導入し、/etc/chrony/chrony.confへ manual を追加してchronyを再起動してください。必要に応じて sudo chronyc manual on で手動補正を有効にします。';
    const thresholdNote = document.createElement('p');
    thresholdNote.textContent = '--min-adjust-sec 1 は、サーバー時刻と放送波時刻の差の絶対値が1秒以上の場合だけ補正し、1秒未満の場合は補正せず確認のみで終了する指定です。';
    const checkTitle = document.createElement('h3');
    checkTitle.textContent = '確認のみ（GRチャンネル自動選択）';
    const check = document.createElement('pre');
    const adjustTitle = document.createElement('h3');
    adjustTitle.textContent = '時刻補正（GR/13を指定）';
    const adjust = document.createElement('pre');
    const cronTitle = document.createElement('h3');
    cronTitle.textContent = 'sudo crontabへの登録例（6時間ごと・自動選択）';
    const cronLead = document.createElement('p');
    cronLead.textContent = 'これはWUIの定期観測とは別に、OS時刻の補正を定期実行する設定です。必要な場合だけ sudo crontab -e を実行し、次のどちらか1行を追加します。表示中の例には、このChinachuとMirakurunの実際のパスを反映しています。';
    const cron = document.createElement('pre');
    const fixedCronTitle = document.createElement('h3');
    fixedCronTitle.textContent = 'sudo crontabへの登録例（6時間ごと・GR/13指定）';
    const fixedCron = document.createElement('pre');
    const warning = document.createElement('p');
    warning.className = 'settings-clock-caution';
    warning.textContent = '安全確認：録画中、または次の予約が近い場合（目安10分）は、確認・補正を行わず終了します。MirakurunのGR対応チューナーに空きがない場合や、状態を確認できない場合も実行しません。';
    const updateExamples = () => {
      const root = typeof clockRuntime.chinachuRoot === 'string' ? clockRuntime.chinachuRoot : '';
      const node = typeof clockRuntime.nodeExecutable === 'string' ? clockRuntime.nodeExecutable : '';
      const mirakurunArgument = broadcastClockMirakurunArgument(draft.mirakurunPath);
      if (!root || !node || !mirakurunArgument) {
        const unavailable = '実行環境のパスを取得できないため、コマンド例を生成できません。WUIの再起動後に再確認してください。';
        check.textContent = unavailable;
        adjust.textContent = unavailable;
        cron.textContent = unavailable;
        fixedCron.textContent = unavailable;
        return;
      }
      const executable = shellQuote(node) + ' ' + shellQuote(root + '/tools/mirakurun-broadcast-clock.js');
      const common = mirakurunArgument + ' --priority 0 --chinachu-guard-dir ' + shellQuote(root);
      const adjustOptions = '--use-chrony --adjust --min-adjust-sec 1 --plain';
      check.textContent = executable + ' ' + common + ' --plain';
      adjust.textContent = 'sudo ' + executable + ' ' + common + ' --gr-channel 13 ' + adjustOptions;
      cron.textContent = '17 */6 * * * cd ' + shellQuote(root) + ' && ' + executable + ' ' + common + ' ' + adjustOptions + ' >> /var/log/chinachu-broadcast-clock.log 2>&1';
      fixedCron.textContent = '17 */6 * * * cd ' + shellQuote(root) + ' && ' + executable + ' ' + common + ' --gr-channel 13 ' + adjustOptions + ' >> /var/log/chinachu-broadcast-clock.log 2>&1';
    };
    dependentUpdates.push(updateExamples);
    const cronExamples = document.createElement('details');
    const cronSummary = document.createElement('summary');
    cronSummary.textContent = '管理者向け：補正を定期実行する例';
    cronExamples.append(cronSummary, cronLead, cronTitle, cron, fixedCronTitle, fixedCron);
    notes.append(summary, intro, thresholdNote, checkTitle, check, adjustTitle, adjust, warning, cronExamples);
    adjustment.body.append(notes);
    tab.append(monitor.section, adjustment.section);
    return tab;
  }

  function createAdvancedTab() {
    const tab = sectionFor('advanced');
    const preview = card('保存内容の確認', '保存前の設定全体を確認できます。画面に入力欄がない設定は、ここで内容を確認できます。');
    const details = document.createElement('details');
    details.className = 'settings-json-preview';
    details.innerHTML = '<summary>JSONを表示</summary><pre></pre>';
    const unknown = document.createElement('p');
    unknown.className = 'settings-muted';
    const update = () => {
      details.querySelector('pre').textContent = JSON.stringify(configPreview(draft), null, 2);
      const keys = unknownConfigKeys(draft);
      unknown.textContent = keys.length ? `この画面では編集しない設定: ${keys.join(', ')}` : '画面に入力欄がない設定はありません。';
    };
    dependentUpdates.push(update);
    preview.body.append(unknown, details);
    const notice = card('設定の反映', '設定を保存しても、WUIやOperatorは自動的に再起動しません。');
    notice.body.innerHTML = '<ul class="settings-notes"><li>再起動が必要かどうかを、保存確認画面と保存成功後の案内に表示します。</li><li>WUI再起動が必要な場合は、保存成功後に再起動ボタンを表示します。</li><li>Operatorをこの画面から停止・再起動することはありません。</li></ul>';
    tab.append(preview.section, notice.section);
    return tab;
  }

  function openAuthDialog(options) {
    const dialog = document.createElement('dialog');
    dialog.className = 'settings-save-dialog settings-auth-dialog';
    dialog.innerHTML = '<form method="dialog"><header><h2></h2><button value="cancel" aria-label="閉じる">×</button></header><p class="settings-auth-description"></p><div class="settings-auth-fields"></div><footer><button class="button" value="cancel">キャンセル</button><button class="button primary" type="button" data-submit></button></footer><p role="status"></p></form>';
    dialog.querySelector('h2').textContent = options.title;
    dialog.querySelector('.settings-auth-description').textContent = options.description || '';
    const fields = dialog.querySelector('.settings-auth-fields');
    (options.fields || []).forEach(definition => {
      const label = document.createElement('label');
      label.textContent = definition.label;
      const input = document.createElement('input');
      input.name = definition.name;
      input.type = definition.type || 'text';
      input.required = definition.required !== false;
      if (definition.autocomplete) input.autocomplete = definition.autocomplete;
      if (definition.inputmode) input.inputMode = definition.inputmode;
      if (definition.minlength) input.minLength = definition.minlength;
      if (definition.maxlength) input.maxLength = definition.maxlength;
      label.append(input);
      fields.append(label);
    });
    const submit = dialog.querySelector('[data-submit]');
    submit.textContent = options.submitLabel || '実行';
    if (options.danger) submit.classList.add('is-danger');
    const status = dialog.querySelector('[role="status"]');
    submit.addEventListener('click', async () => {
      const form = dialog.querySelector('form');
      if (!form.reportValidity()) return;
      submit.disabled = true;
      status.textContent = '確認しています…';
      status.classList.remove('is-error');
      const values = Object.fromEntries(new FormData(form).entries());
      try {
        const outcome = await options.submit(values, dialog);
        if (outcome !== false && dialog.open) dialog.close();
      } catch (error) {
        status.textContent = error.message;
        status.classList.add('is-error');
        submit.disabled = false;
      }
    });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('input')?.focus();
  }

  function credentialFields(includeNewPassword = false) {
    const fields = [{ name: 'password', label: '現在の管理者パスワード', type: 'password', autocomplete: 'current-password' }];
    if (includeNewPassword) {
      fields.push(
        { name: 'newPassword', label: '新しいパスワード（6文字以上）', type: 'password', autocomplete: 'new-password', minlength: 6 },
        { name: 'newPasswordConfirm', label: '新しいパスワード（確認）', type: 'password', autocomplete: 'new-password' }
      );
    }
    if (authSettings.totpEnabled) fields.push({ name: 'totp', label: '現在の6桁確認コード', inputmode: 'numeric', maxlength: 6, autocomplete: 'one-time-code' });
    return fields;
  }

  function reloadAfterAuthChange() {
    window.location.reload();
    return false;
  }

  function showAuthChange(result, message) {
    authSettings = {
      ...authSettings,
      enabled: typeof result.enabled === 'boolean' ? result.enabled : authSettings.enabled,
      totpEnabled: typeof result.totpEnabled === 'boolean' ? result.totpEnabled : authSettings.totpEnabled
    };
    render();
    const notice = container.querySelector('.settings-page-message');
    if (savedEffects) {
      const authMessage = document.createElement('p');
      authMessage.textContent = message;
      notice.prepend(authMessage);
    } else notice.textContent = message;
    notice.hidden = false;
  }

  async function copyAuthText(value, button) {
    let copied = false;
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        copied = true;
      } catch (_) {}
    }
    if (!copied) {
      const field = document.createElement('textarea');
      field.value = value;
      field.setAttribute('readonly', '');
      field.className = 'settings-copy-fallback';
      document.body.append(field);
      field.select();
      copied = document.execCommand('copy');
      field.remove();
      if (!copied) throw new Error('コピーできませんでした。');
    }
    const original = button.textContent;
    button.textContent = 'コピーしました';
    window.setTimeout(() => { button.textContent = original; }, 1600);
  }

  function openTotpSetupDialog(setup) {
    const dialog = document.createElement('dialog');
    dialog.className = 'settings-save-dialog settings-auth-dialog settings-totp-dialog';
    dialog.innerHTML = '<form method="dialog"><header><h2>2FA（TOTP）を設定</h2><button value="cancel" aria-label="閉じる">×</button></header><div class="settings-totp-steps"><section><h3><span>1</span>認証アプリを開く</h3><p>スマートフォンでGoogle Authenticator（Google 認証システム）などの認証アプリを開いてください。</p><p>アプリの「＋」から「QRコードをスキャン」を選択します。</p></section><section><h3><span>2</span>QRコードを読み取る</h3><div class="settings-totp-qr" data-qr></div><p class="settings-totp-account"></p><details><summary>QRコードを読み取れない場合</summary><p>認証アプリへ次の秘密鍵を手動で登録してください。</p><div class="settings-auth-copy"><code></code><button class="button" type="button">秘密鍵をコピー</button></div></details></section><section><h3><span>3</span>6桁の認証コードを入力する</h3><p>認証アプリに表示された6桁のコードを入力してください。</p><p>コードは30秒ごとに更新されます。切り替わった場合は、新しく表示されたコードを入力してください。</p><label>6桁の認証コード<input name="code" required inputmode="numeric" maxlength="6" pattern="[0-9]{6}" autocomplete="one-time-code"></label></section></div><footer><button class="button" value="cancel">キャンセル</button><button class="button primary" type="button" data-submit>確認して有効化</button></footer><p role="status"></p></form>';
    dialog.querySelector('.settings-totp-account').textContent = `登録名: ${setup.issuer} / ${setup.account}`;
    dialog.querySelector('details code').textContent = setup.secret;
    dialog.querySelector('.settings-auth-copy button').addEventListener('click', event => {
      copyAuthText(setup.secret, event.currentTarget).catch(error => {
        const status = dialog.querySelector('[role="status"]');
        status.textContent = error.message;
        status.classList.add('is-error');
      });
    });
    const status = dialog.querySelector('[role="status"]');
    try {
      QrCreator.render({ text: setup.otpauth, radius: 0, ecLevel: 'M', fill: '#000', background: '#fff', size: 240, quiet: 4 }, dialog.querySelector('[data-qr]'));
    } catch (_) {
      dialog.querySelector('details').open = true;
      status.textContent = 'QRコードを表示できませんでした。秘密鍵を手動で登録してください。';
      status.classList.add('is-error');
    }
    const submit = dialog.querySelector('[data-submit]');
    submit.addEventListener('click', async () => {
      const form = dialog.querySelector('form');
      if (!form.reportValidity()) return;
      submit.disabled = true;
      status.textContent = '確認しています…';
      status.classList.remove('is-error');
      try {
        const values = Object.fromEntries(new FormData(form).entries());
        const result = await confirmTotpSetup(setup.setupId, values.code, controller.signal);
        dialog.close();
        showAuthChange(result, '2FA（TOTP）を有効にしました。');
      } catch (error) {
        status.textContent = error.message;
        status.classList.add('is-error');
        submit.disabled = false;
      }
    });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('input[name="code"]').focus();
  }

  function createAuthTab() {
    const tab = sectionFor('auth');
    const warning = document.createElement('div');
    warning.className = 'settings-auth-warning';
    warning.textContent = 'WUIのインターネット直接公開は推奨しません。LAN内またはVPN経由で利用し、wuiBlockGlobalAccessも補助的な制限として併用してください。';
    const compatibilityNotice = document.createElement('section');
    compatibilityNotice.className = 'settings-card panel';
    compatibilityNotice.innerHTML = '<header><h2>ログイン認証に関する注意</h2></header><div class="settings-card-body"><div class="settings-auth-onboarding"><p>ログイン認証を有効にすると、一部の端末や再生アプリでは動画を再生できなくなる場合があります。</p><p>2FA（TOTP）を有効にすると、ログイン時に認証アプリの6桁コードが必要になります。認証コードを入力できない端末では、ログインできない場合があります。</p></div></div>';

    if (authSettings.loadError) {
      const unavailable = card('認証状態を確認できません', authSettings.loadError);
      unavailable.body.append(warning);
      tab.append(unavailable.section, compatibilityNotice);
      return tab;
    }

    if (!authSettings.configured) {
      const onboarding = card('管理者パスワードが未設定です', 'ログイン認証を利用するには、Chinachuを実行しているLinux端末で、最初に管理者パスワードを登録してください。');
      const instructions = document.createElement('div');
      instructions.className = 'settings-auth-onboarding';
      instructions.innerHTML = '<p>Chinachuのインストールディレクトリへ移動し、WUI実行ユーザーと同じLinuxユーザーで実行してください。</p><div class="settings-auth-copy"><code>./chinachu auth setup</code><button class="button" type="button">コマンドをコピー</button></div><p>登録後、この画面を再読み込みしてください。CLIをブラウザから自動実行することはありません。</p>';
      instructions.querySelector('button').addEventListener('click', event => {
        copyAuthText('./chinachu auth setup', event.currentTarget).catch(error => window.alert(error.message));
      });
      onboarding.body.append(instructions, warning);
      tab.append(onboarding.section, compatibilityNotice);
      return tab;
    }

    const overview = card('ログイン認証', '単一の管理者 admin とサーバー側セッションでWUIとAPIを保護します。認証情報は通常設定とは別に保存されます。');
    const statuses = document.createElement('dl');
    statuses.className = 'settings-auth-status';
    statuses.innerHTML = `<div><dt>ログイン認証</dt><dd>${authSettings.enabled ? 'ON' : 'OFF'}</dd></div><div><dt>管理者パスワード</dt><dd>設定済み</dd></div><div><dt>2FA（TOTP）</dt><dd>${authSettings.totpEnabled ? 'ON' : 'OFF'}</dd></div>`;
    overview.body.append(warning, statuses);

    const actions = card('認証設定の変更', '重要な変更では現在の管理者パスワードと、有効な場合はTOTP確認コードを再入力します。認証有効化と2FA設定では操作中のブラウザだけ継続し、その他の既存セッションは失効します。');
    const buttons = document.createElement('div');
    buttons.className = 'settings-auth-actions';
    const enable = document.createElement('button');
    enable.type = 'button';
    enable.className = `button${authSettings.enabled ? ' is-danger' : ' primary'}`;
    enable.textContent = authSettings.enabled ? 'ログイン認証をOFFにする' : 'ログイン認証をONにする';
    enable.addEventListener('click', () => openAuthDialog({
      title: enable.textContent,
		description: authSettings.enabled ? '認証を無効にすると、WUIとAPIへログインせずアクセスできるようになります。' : '本人確認後、このブラウザを認証済みにして設定画面で操作を継続します。',
      fields: credentialFields(),
      submitLabel: authSettings.enabled ? '認証をOFFにする' : '認証をONにする',
      danger: authSettings.enabled,
      submit: async values => {
        const result = await updateAuthEnabled(!authSettings.enabled, values.password, values.totp, controller.signal);
        if (!result.enabled) return reloadAfterAuthChange();
        showAuthChange(result, 'ログイン認証を有効にしました。');
      }
    }));

    const password = document.createElement('button');
    password.type = 'button';
    password.className = 'button';
    password.textContent = '管理者パスワードを変更';
    password.addEventListener('click', () => openAuthDialog({
      title: '管理者パスワードを変更',
      description: '変更すると、現在を含むすべてのログインセッションが失効します。',
      fields: credentialFields(true),
      submitLabel: 'パスワードを変更',
      submit: async values => {
        if (values.newPassword !== values.newPasswordConfirm) throw new Error('新しいパスワードが一致しません。');
        await changeAdminPassword(values.password, values.newPassword, values.totp, controller.signal);
        return reloadAfterAuthChange();
      }
    }));

    const totp = document.createElement('button');
    totp.type = 'button';
    totp.className = 'button';
    totp.textContent = authSettings.totpEnabled ? '2FAを再設定' : '2FA（TOTP）を設定';
    totp.addEventListener('click', () => openAuthDialog({
      title: authSettings.totpEnabled ? '2FAを再設定' : '2FA（TOTP）を設定',
      description: '現在の認証情報を確認した後、認証アプリへ登録するQRコードを表示します。',
      fields: credentialFields(),
      submitLabel: 'QRコードを表示',
      submit: async (values, dialog) => {
        const setup = await beginTotpSetup(values.password, values.totp, controller.signal);
        dialog.close();
        openTotpSetupDialog(setup);
        return false;
      }
    }));

    const removeTotp = document.createElement('button');
    removeTotp.type = 'button';
    removeTotp.className = 'button is-danger';
    removeTotp.textContent = '2FAを解除';
    removeTotp.addEventListener('click', () => openAuthDialog({
      title: '2FAを解除',
      description: '解除後は管理者パスワードだけでログインできます。既存セッションは失効します。',
      fields: credentialFields(),
      submitLabel: '2FAを解除',
      danger: true,
      submit: async values => {
        await disableTotp(values.password, values.totp, controller.signal);
        return reloadAfterAuthChange();
      }
    }));
    buttons.append(enable, password);
    if (authSettings.enabled) {
      buttons.append(totp);
      if (authSettings.totpEnabled) buttons.append(removeTotp);
    }
    actions.body.append(buttons);
    tab.append(overview.section, actions.section, compatibilityNotice);
    return tab;
  }

  function seriesTitleChanges() {
    return Object.keys(SERIES_TITLE_LABELS).filter(key => savedSeriesTitles[key] !== draftSeriesTitles[key]);
  }

  function playbackChanges() {
    return [...DEVICE_CLASSES, 'resume'].filter(key => savedPlayback[key] !== draftPlayback[key]);
  }

  function updateStatus() {
    if (!draft) return;
    const changes = configChanges(original, draft).length + seriesTitleChanges().length + playbackChanges().length;
    const count = container.querySelector('.settings-change-count');
    const save = container.querySelector('.settings-save');
    const discard = container.querySelector('.settings-discard');
    if (count) count.textContent = changes ? `${changes}項目を変更` : '未保存の変更はありません';
    if (save) save.disabled = changes === 0 || fieldErrors.size > 0;
    if (discard) discard.disabled = changes === 0;
  }

  function openSaveDialog() {
    const titleChanges = seriesTitleChanges();
    const enginesChanged = playbackChanges();
    const configChanged = configChanges(original, draft).length > 0;
    if (!configChanged && !titleChanges.length && !enginesChanged.length) return;
    const saveDraft = configForSave(draft);
    const errors = configChanged ? [...fieldErrors.values(), ...validateConfig(saveDraft)] : [];
    if (errors.length) {
      window.alert(`入力内容を確認してください。\n\n${[...new Set(errors)].join('\n')}`);
      return;
    }
    const changes = configChanged ? configChanges(original, saveDraft) : [];
    const effects = configApplicationEffects(original, configChanged ? saveDraft : original);
    const dialog = document.createElement('dialog');
    dialog.className = 'settings-save-dialog settings-config-dialog';
    dialog.innerHTML = `<form method="dialog"><header><h2>設定変更の確認</h2><button value="cancel" aria-label="閉じる">×</button></header><p>次の設定変更を保存します。サービスは再起動しません。</p><div class="settings-change-list"></div><footer><button class="button" value="cancel">キャンセル</button><button class="button primary" value="default" type="button" data-save>保存</button></footer><p role="status"></p></form>`;
    const list = dialog.querySelector('.settings-change-list');
    const applicationNotice = document.createElement('div');
    applicationNotice.className = 'settings-application-notice';
    configApplicationMessages(effects).forEach(text => {
      const paragraph = document.createElement('p');
      paragraph.textContent = text;
      applicationNotice.append(paragraph);
    });
    list.before(applicationNotice);
    if (changes.some(change => change.key === 'wuiBlockGlobalAccess' && change.after === false)) {
      list.append(globalAccessWarning());
    }
    const displayChanges = titleChanges.map(key => ({
      key: SERIES_TITLE_SETTING_LABEL + '・' + SERIES_TITLE_LABELS[key], before: savedSeriesTitles[key], after: draftSeriesTitles[key]
    }));
    displayChanges.push(...enginesChanged.map(key => key === 'resume' ? {
      key: PLAYBACK_RESUME_LABEL, before: savedPlayback.resume ? 'する' : 'しない', after: draftPlayback.resume ? 'する' : 'しない'
    } : {
      key: PLAYBACK_SETTING_LABEL + '・' + DEVICE_CLASS_LABELS[key],
      before: PLAYBACK_ENGINE_LABELS[savedPlayback[key]], after: PLAYBACK_ENGINE_LABELS[draftPlayback[key]]
    }));
    [...changes, ...displayChanges].forEach(change => {
      const row = document.createElement('div');
      row.innerHTML = '<strong></strong><span></span><span aria-hidden="true">→</span><span></span>';
      row.querySelector('strong').textContent = change.key === 'dropDetectionMode' ? FIELD.dropDetectionMode.label : change.key;
      const values = row.querySelectorAll('span');
      values[0].textContent = formatChangeValue(change.before, false, change.key);
      values[2].textContent = formatChangeValue(change.after, change.removed, change.key);
      list.append(row);
    });
    const button = dialog.querySelector('[data-save]');
    const status = dialog.querySelector('[role="status"]');
    button.addEventListener('click', async () => {
      button.disabled = true;
      status.textContent = '保存しています…';
      let configSaved = false;
      try {
        if (configChanged && configChanges(original, saveDraft).length) {
          const saved = await saveConfig(saveDraft, controller.signal, original);
          original = cloneConfig(saved);
          draft = cloneConfig(saved);
          configSaved = true;
          notificationView.refresh();
        }
        const titlePatch = Object.fromEntries(seriesTitleChanges().map(key => [key, draftSeriesTitles[key]]));
        if (Object.keys(titlePatch).length) {
          savedSeriesTitles = await saveSeriesTitleDisplay(titlePatch, controller.signal);
          draftSeriesTitles = { ...savedSeriesTitles };
        }
        const enginePatch = Object.fromEntries(playbackChanges().map(key => [key, draftPlayback[key]]));
        if (Object.keys(enginePatch).length) {
          savedPlayback = await savePlaybackEngines(enginePatch, controller.signal);
          draftPlayback = { ...savedPlayback };
          setPlaybackPreferences(savedPlayback);
        }
        fieldErrors.clear();
        dialog.close();
        markChanged();
        updateSavedEffects();
        restartOutcome = '';
        renderSavedApplication();
        if (savedEffects.wui) refreshRestartReport();
      } catch (error) {
        status.textContent = (configSaved ? 'Chinachu設定を保存しました。' : '') + error.message;
        status.classList.add('is-error');
        button.disabled = false;
        updateStatus();
        if (configSaved) {
          updateSavedEffects();
          renderSavedApplication();
          if (savedEffects.wui) refreshRestartReport();
        }
      }
    });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
  }

  function updateSavedEffects() {
    savedEffects = configApplicationEffects(applicationBaseline, original);
    const wuiEffects = configApplicationEffects(wuiApplicationBaseline, original);
    savedEffects.wui = wuiEffects.wui;
    savedEffects.connectionChanged = wuiEffects.connectionChanged;
  }

  async function refreshRestartReport() {
    if (restartChecking || disposed) return;
    restartChecking = true;
    restartError = '';
    renderSavedApplication();
    try { restartReport = await loadServiceControl(controller.signal); }
    catch (error) { if (error.name !== 'AbortError') { restartReport = null; restartError = error.message; } }
    finally { restartChecking = false; if (!disposed) renderSavedApplication(); }
  }

  function renderSavedApplication() {
    if (!savedEffects || disposed) return;
    const message = container.querySelector('.settings-page-message');
    if (!message) return;
    message.replaceChildren();
    const text = document.createElement('p');
    text.textContent = ['設定を保存しました。', ...configApplicationMessages(savedEffects), restartOutcome].filter(Boolean).join(' ');
    message.append(text);
    message.hidden = false;
    if (!savedEffects.wui) return;
    const pending = getPendingRestart();
    const model = restartButtonModel('wui', restartReport, pending);
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'button'; button.textContent = 'WUIを再起動';
    button.disabled = restartChecking || Boolean(pending) || !model.enabled;
    button.addEventListener('click', async () => {
      if (restartDialog || getPendingRestart()) return;
      await refreshRestartReport();
      if (disposed || getPendingRestart() || !restartButtonModel('wui', restartReport, null).enabled) return;
      restartDialog = document.createElement('dialog');
      restartDialog.className = 'settings-save-dialog';
      restartDialog.innerHTML = '<form method="dialog"><header><h2>WUIの再起動</h2></header><p></p><footer><button class="button" value="cancel">キャンセル</button><button class="button primary" value="restart">WUIを再起動</button></footer></form>';
      restartDialog.querySelector('p').textContent = 'WUIを再起動します。画面との接続が一時的に切断されますが、復旧後に自動接続します。Operatorは停止・再起動しません。 ' + configApplicationMessages(savedEffects).join(' ');
      const dialog = restartDialog;
      dialog.addEventListener('close', async () => {
        restartDialog = null;
        dialog.remove();
        if (dialog.returnValue !== 'restart' || disposed || getPendingRestart()) return;
        await refreshRestartReport();
        if (!disposed && !getPendingRestart() && restartReport?.targets?.wui?.restartable === true) {
          restartingConfig = cloneConfig(original);
          await beginServiceRestart('wui', restartReport);
        }
      }, { once: true });
      document.body.append(dialog); dialog.showModal();
    });
    message.append(button);
    const reason = document.createElement('span');
    reason.className = 'settings-restart-reason';
    reason.textContent = restartChecking ? '再起動可否を確認しています…' : restartError || (pending ? pending.message : restartReport?.targets?.wui?.restartSummary || model.reason);
    message.append(reason);
    if (!restartChecking && !pending && !model.enabled) {
      const retry = document.createElement('button');
      retry.type = 'button'; retry.className = 'button'; retry.textContent = '再起動可否を再確認';
      retry.addEventListener('click', refreshRestartReport);
      message.append(retry);
    }
  }

  const unsubscribeRestart = subscribePendingRestart(state => {
    if (!savedEffects || disposed) return;
    if (state.completion?.target === 'wui') {
      restartOutcome = state.completion.message;
      if (state.completion.succeeded) {
        wuiApplicationBaseline = cloneConfig(restartingConfig || original);
        updateSavedEffects();
      }
      restartingConfig = null;
    }
    renderSavedApplication();
  });

  function openDiscardDialog() {
    if (!configChanges(original, draft).length && !seriesTitleChanges().length && !playbackChanges().length) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'settings-save-dialog settings-discard-dialog';
    dialog.innerHTML = '<form method="dialog"><header><h2>未保存の変更を破棄</h2><button value="cancel" aria-label="閉じる">×</button></header><p>最後に保存された設定値へ戻します。保存済みの設定は変更しません。</p><footer><button class="button" value="cancel">キャンセル</button><button class="button is-danger" value="default" type="button" data-discard>変更を破棄</button></footer></form>';
    dialog.querySelector('[data-discard]').addEventListener('click', () => {
      draft = configDraft(original);
      draftSeriesTitles = { ...savedSeriesTitles };
      draftPlayback = { ...savedPlayback };
      fieldErrors.clear();
      services = null;
      broadcastClockChannels = null;
      const scrollTop = scroller.scrollTop;
      dialog.close();
      render();
      scroller.scrollTop = scrollTop;
    });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
  }

  function render() {
    dependentUpdates.length = 0;
    container.innerHTML = `<div class="settings-page"><div class="settings-intro"><div><h2>Chinachu設定</h2><p>Chinachuの接続先、番組と予約、録画、再生、ストレージなどを設定します。</p></div><div class="settings-intro-actions"><span class="settings-change-count"></span><a class="button settings-help-link" href="#help" target="_blank" rel="noopener" aria-label="設定のヘルプ（別タブで開く）">設定のヘルプ ↗</a></div></div><div class="settings-page-message" role="status" hidden></div><div class="settings-tabs" role="tablist" aria-label="設定カテゴリ"></div><div class="settings-content"></div><div class="settings-actions"><span>再起動が必要かどうかは、保存の確認画面に表示します。自動では再起動しません。</span><button class="button settings-discard" type="button">変更を破棄</button><button class="button primary settings-save" type="button">変更を確認して保存</button></div></div>`;
    const tabs = container.querySelector('.settings-tabs');
    const content = container.querySelector('.settings-content');
    TABS.forEach(([key, label]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.role = 'tab';
      button.textContent = label;
      button.dataset.tab = key;
      button.setAttribute('aria-selected', String(key === activeTab));
      button.addEventListener('click', () => {
        activeTab = key;
        tabs.querySelectorAll('[role="tab"]').forEach(item => item.setAttribute('aria-selected', String(item === button)));
        content.querySelectorAll('.settings-tab-panel').forEach(panel => { panel.hidden = panel.dataset.tab !== key; });
        container.querySelector('.settings-help-link').hash = key === 'series' ? 'help?section=help-topic-34' : 'help';
        if (key === 'series') updateSeriesDictionaryStatus();
        if (key === 'clock' && draft.broadcastClockEnabled === true && broadcastClockChannels === null) {
          const select = content.querySelector('[data-broadcast-clock-channel]');
          const loadButton = select?.parentElement?.querySelector('button');
          const status = select?.parentElement?.nextElementSibling;
          if (select && loadButton && status) loadBroadcastClockChannels(select, status, loadButton);
        }
      });
      tabs.append(button);
    });
    notificationView = createNotificationSettings({ signal: controller.signal,
      getSettings: () => draft.externalNotifications, getSaved: () => original.externalNotifications,
      getLegacyCommand: () => draft.notificationCommand || draft.storageLowSpaceCommand || null, onChange: markChanged,
      chinachuRoot: clockRuntime.chinachuRoot });
    notificationView.hidden = activeTab !== 'notification';
    content.append(createBasicTab(), createProgramsTab(), createRecordingTab(), createPlaybackTab(), createStorageTab(), createHistoryTab(), createSeriesTab(), createAuthTab(), createClockTab(), notificationView, createAdvancedTab());
    arrangeSettingRows(content);
    if (activeTab === 'series') container.querySelector('.settings-help-link').hash = 'help?section=help-topic-34';
    updateSeriesDictionaryStatus();
    if (!seriesDictionaryStatusTimer) seriesDictionaryStatusTimer = setInterval(updateSeriesDictionaryStatus, 5000);
    if (activeTab === 'clock' && draft.broadcastClockEnabled === true) {
      const select = content.querySelector('[data-broadcast-clock-channel]');
      const button = select?.parentElement?.querySelector('button');
      const status = select?.parentElement?.nextElementSibling;
      if (select && button && status) loadBroadcastClockChannels(select, status, button);
    }
    container.querySelector('.settings-save').addEventListener('click', openSaveDialog);
    container.querySelector('.settings-discard').addEventListener('click', openDiscardDialog);
    dependentUpdates.forEach(update => update());
    updateStatus();
    renderSavedApplication();
  }

  return () => {
    disposed = true;
    clearInterval(seriesDictionaryStatusTimer);
    unsubscribeAutoTs();
    unsubscribeRestart();
    controller.abort();
    document.querySelectorAll('.settings-save-dialog').forEach(dialog => dialog.close());
  };
}
