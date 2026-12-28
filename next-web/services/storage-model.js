import { formatStorageGB } from './storage-thresholds.js';

const UNAVAILABLE_LABELS = {
  'not-mounted': '未マウント',
  'wrong-storage': 'ストレージ不一致',
  'broken-link': 'リンク切れ',
  missing: 'パスなし',
  'read-only': '読み取り専用'
};

const BYTES_PER_MB = 1024 ** 2;
const BYTES_PER_GB = 1024 ** 3;
const BYTES_PER_TB = 1024 ** 4;

function isSafetyBlocked(storage) {
  return storage?.safetyBlocked === true || storage?.status === 'system-filesystem';
}

function storageCheckedAt(storage) {
  return isSafetyBlocked(storage) ? storage?.identityCheckedAt : storage?.capacityCheckedAt;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizePath(value) {
  const path = String(value || '').trim();
  if (!path) return '';
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

function formatCapacity(value, total) {
  if (!finite(value) || value < 0 || !finite(total) || total <= 0) return '未取得';
  const divisor = total >= BYTES_PER_TB ? BYTES_PER_TB : BYTES_PER_GB;
  return `${(value / divisor).toFixed(2)} ${divisor === BYTES_PER_TB ? 'TB' : 'GB'}`;
}

function formatCapacityPair(used, total) {
  if (!finite(used) || !finite(total) || total <= 0) return '未取得';
  const divisor = total >= BYTES_PER_TB ? BYTES_PER_TB : BYTES_PER_GB;
  return `${(used / divisor).toFixed(2)} / ${(total / divisor).toFixed(2)} ${divisor === BYTES_PER_TB ? 'TB' : 'GB'}`;
}

export function formatThreshold(value) {
  if (!finite(value) || value <= 0) return '未設定';
  return formatStorageGB(value);
}

function thresholdPosition(thresholdMB, total) {
  if (!finite(thresholdMB) || thresholdMB <= 0 || !finite(total) || total <= 0) return null;
  const thresholdBytes = thresholdMB * BYTES_PER_MB;
  if (!finite(thresholdBytes)) return null;
  return Math.max(0, Math.min(100, (1 - thresholdBytes / total) * 100));
}

function formatCheckedAt(value, options) {
  if (!value) return '未取得';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '未取得' : date.toLocaleString('ja-JP', options);
}

function formatCheckedAgo(value, now = Date.now()) {
  const checkedAt = Number(value);
  if (!finite(checkedAt) || checkedAt <= 0 || !finite(now)) return '未取得';
  const elapsed = Math.max(0, now - checkedAt);
  if (elapsed < 60000) return '1分未満前';
  const minutes = Math.floor(elapsed / 60000);
  if (minutes < 60) return `${minutes}分前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間前`;
  return `${Math.floor(hours / 24)}日前`;
}

function validWarningThreshold(thresholds) {
  return thresholds?.warningEnabled === true &&
    finite(thresholds.warningMB) && finite(thresholds.cleanupMB) &&
    thresholds.warningMB > thresholds.cleanupMB;
}

export function classifyStorageState(storage, thresholds = {}) {
  if (isSafetyBlocked(storage)) {
    return {
      key: 'safety-error',
      label: '録画禁止',
      safetyCode: storage?.status === 'system-filesystem' ? 'system-filesystem' : 'storage-safety-unknown'
    };
  }
  const stale = storage?.status === 'stale' || storage?.capacityStale === true;
  const observedStatus = stale ? storage?.observedStatus : storage?.status;
  const observedPhase = stale ? storage?.observedLowSpacePhase : storage?.lowSpacePhase;
  if (observedStatus === 'low-space') {
    const warning = observedPhase === 'warning' && (stale || validWarningThreshold(thresholds));
    return {
      key: warning ? 'warning' : 'low',
      label: stale ? (warning ? 'Warning（参考値）' : 'Low（参考値）') : (warning ? 'Warning' : 'Low'),
      stale,
      observedPhase: warning ? 'warning' : 'low'
    };
  }
  // Not low yet, but expected to be within the days to warn before.
  if (storage?.shortageSoon === true) return { key: 'warning', label: 'Warning', stale, observedPhase: 'soon' };
  if (storage.status === 'ok') return { key: 'normal', label: 'Normal' };
  if (stale) return { key: 'stale', label: '参考値', stale: true, observedPhase: 'normal' };
  if (storage.status === 'unobserved') return { key: 'unobserved', label: '未取得' };
  if (UNAVAILABLE_LABELS[storage.status]) return { key: 'unavailable', label: UNAVAILABLE_LABELS[storage.status] };
  return { key: 'error', label: '取得不可' };
}

function referenceCheckedText(storage, state, now) {
  const suffix = state.observedPhase === 'warning' ? '警告域' : state.observedPhase === 'low' ? 'Low域' : '参考値';
  return `最終確認：${formatCheckedAgo(storage.capacityCheckedAt, now)}（${suffix}）`;
}

// When the disk is expected to run short, worded by the server as in the external notification.
function forecastLines(storage) {
  return storage.shortageForecast ? [storage.shortageForecast] : [];
}

// The card shows the days left as a figure; below it stands when that is and what it is based on.
function basisLines(storage) {
  return storage.shortageLeft && storage.shortageBasis ? [storage.shortageBasis] : [];
}

// Destinations on one disk share its free space, so the outlook is also that of the others.
function sharedDiskLines(storage, storages) {
  const names = storage.shortageLeft && storage.filesystemId
    ? storages.filter(other => other !== storage && other.filesystemId === storage.filesystemId).map(other => other.name || other.id || 'Default') : [];
  return names.length ? [`${names.join('・')} と同じディスクです。`] : [];
}

function noteFor(storage, state, thresholds, now) {
  if (state.key === 'normal' || state.key === 'stale') return basisLines(storage);
  if (state.key === 'safety-error' && state.safetyCode === 'system-filesystem') {
    return [
      'システム領域への誤録画を検出しました。録画先がrootファイルシステムと同じため、録画を禁止しています。',
      'HDDのマウント状態を確認してください。',
      '録画禁止中'
    ];
  }
  if (state.key === 'safety-error') {
    return ['録画先のファイルシステムを安全に確認できないため、録画を禁止しています。', '録画禁止中'];
  }
  if (state.observedPhase === 'soon') {
    return [...basisLines(storage), ...(state.stale ? [referenceCheckedText(storage, state, now)] : [])];
  }
  if (state.stale && state.key === 'warning') {
    return ['空き容量に注意してください。', ...basisLines(storage), referenceCheckedText(storage, state, now)];
  }
  if (state.stale && state.key === 'low') {
    return ['空き容量に注意してください。', referenceCheckedText(storage, state, now)];
  }
  if (state.key === 'warning') return ['空き容量に注意してください。', ...basisLines(storage)];
  if (state.key === 'low') {
    const notes = ['空き容量に注意してください。'];
    notes.push(thresholds.action === 'remove'
      ? storage.cleanupFallbackStopAll === true
        ? '削除できる録画ファイルがないため、対象filesystemの録画中番組も停止しています。'
        : '容量不足時は古い録画ファイルを削除する設定です。削除できない場合は録画中も停止します。'
      : thresholds.action === 'stop-new'
        ? '新規録画の開始を停止中です。録画中の番組は継続します。'
        : '対象filesystemの新規録画と録画中番組を停止する設定です。');
    if (storage.lowSpaceCurrent === true && storage.stopNewRecordings === true) {
      notes.push('容量不足により新規録画の開始を停止中');
    }
    return notes;
  }
  if (state.key === 'unobserved') return ['容量情報はまだ取得されていません。', '右上の更新ボタンで空き容量を確認すると、あと何日もつかを表示します。'];
  if (state.key === 'unavailable') return [`録画先を利用できません（${state.label}）。`];
  return ['Storage情報を取得できません。'];
}

function storageIds(storage) {
  return [storage.id].concat(storage.aliasIds || [], storage.recordedDirIds || [])
    .filter(value => value !== null && value !== undefined && String(value).trim() !== '')
    .map(value => String(value).trim());
}

function isDefaultStorage(storage) {
  return storage.id === null || storage.id === undefined || storage.isDefault === true;
}

function storageIdentity(storage) {
  if (isSafetyBlocked(storage)) {
    return String(storage?.id || storage?.configuredPath || storage?.path || storage?.name || 'unknown');
  }
  return String(storage?.filesystemId || storage?.expectedMount || storage?.resolvedPath ||
    storage?.configuredPath || storage?.path || storage?.id || storage?.name || 'unknown');
}

function issueForStorage(storage, thresholds, now = Date.now()) {
  const state = classifyStorageState(storage, thresholds);
  const name = String(storage?.name || storage?.id || 'Default');
  const base = {
    id: storageIdentity(storage),
    name,
    path: String(storage?.configuredPath || storage?.path || ''),
    state,
    href: '#storage',
    checkedAt: formatCheckedAt(storageCheckedAt(storage)),
    checkedAgo: formatCheckedAgo(storageCheckedAt(storage), now)
  };
  if (state.key === 'normal' || state.key === 'stale') return null;
  if (state.key === 'safety-error') {
    const systemFilesystem = state.safetyCode === 'system-filesystem';
    return {
      ...base,
      code: state.safetyCode,
      level: 'error',
      priority: 5,
      message: systemFilesystem
        ? '録画先エラー：録画を禁止しています'
        : '録画先の安全性を確認できないため、録画を禁止しています。',
      detail: systemFilesystem
        ? `${name} の録画先がシステム領域と同じファイルシステムになっています。HDDのマウント状態を確認してください。`
        : `${name} の録画先ファイルシステムを確認してください。`
    };
  }
  if (state.key === 'warning') {
    return {
      ...base,
      level: 'warning',
      priority: 2,
      message: state.observedPhase === 'soon' ? forecastLines(storage)[0] || 'まもなく容量不足になる見込みです。' : state.stale
        ? '空き容量が警告閾値を下回っている可能性があります。'
        : '空き容量が少なくなっています。',
      detail: state.stale ? referenceCheckedText(storage, state, now) : `最終確認：${base.checkedAgo}`
    };
  }
  if (state.key === 'low') {
    return {
      ...base,
      level: 'low',
      priority: 3,
      message: state.stale
        ? '空き容量がLow閾値を下回っている可能性があります。'
        : '空き容量が不足しています。',
      detail: state.stale ? referenceCheckedText(storage, state, now) : `最終確認：${base.checkedAgo}`
    };
  }
  if (state.key === 'unavailable') {
    return { ...base, level: 'error', priority: 4, message: `録画先を利用できません（${state.label}）。`, detail: '' };
  }
  if (state.key === 'unobserved') {
    return { ...base, level: 'error', priority: 1, message: '容量情報はまだ取得されていません。', detail: '' };
  }
  return { ...base, level: 'error', priority: 1, message: 'ストレージ情報を取得できません。', detail: '' };
}

const SMART_DATE = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false };

/**
 * The disks smartd warned about (storage API `smart`), newest first, each with the names of the
 * recording destinations on it. A warning stays until marked as seen; seen ones are history.
 */
export function buildSmartWarnings(storageData) {
  const entries = Array.isArray(storageData?.smart) ? storageData.smart : [];
  const storages = Array.isArray(storageData?.storages) ? storageData.storages : [];
  return entries.filter(entry => typeof entry?.device === 'string' && entry.device).map(entry => {
    const destinations = (Array.isArray(entry.destinations) ? entry.destinations : []).map(value => {
      const storage = storages.find(item => normalizePath(item.configuredPath || item.path) === normalizePath(value));
      return storage ? String(storage.name || storage.id || 'Default') : String(value);
    });
    return {
      device: entry.device,
      disk: entry.deviceInfo ? `${entry.device}（${entry.deviceInfo}）` : entry.device,
      label: String(entry.label || entry.failType || '不明'),
      message: String(entry.message || ''),
      destinations,
      count: Number.isInteger(entry.count) && entry.count > 0 ? entry.count : 1,
      firstAt: formatCheckedAt(entry.firstAt, SMART_DATE),
      lastAt: formatCheckedAt(entry.lastAt, SMART_DATE),
      seen: Number.isFinite(entry.seenAt) && entry.seenAt > 0
    };
  }).sort((a, b) => Number(a.seen) - Number(b.seen));
}

function smartIssues(storageData) {
  return buildSmartWarnings(storageData).filter(warning => !warning.seen).map(warning => ({
    id: `smart:${warning.device}`,
    code: 'smart',
    name: warning.destinations.join('・') || warning.disk,
    path: '',
    level: 'error',
    priority: 4,
    message: `ディスクの異常（SMART）：${warning.label}`,
    detail: `${warning.disk}　最後に検出：${warning.lastAt}`,
    href: '#storage'
  }));
}

export function buildStorageWarnings(storageData, now = Date.now()) {
  if (!storageData || !Array.isArray(storageData.storages)) return [];
  const thresholds = storageData.thresholds || {};
  const byIdentity = new Map();
  storageData.storages.forEach(storage => {
    const issue = issueForStorage(storage, thresholds, now);
    if (issue === null) return;
    const current = byIdentity.get(issue.id);
    if (!current || issue.priority > current.priority) byIdentity.set(issue.id, issue);
  });
  return [...byIdentity.values(), ...smartIssues(storageData)]
    .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name, 'ja'));
}

function resolveReservationStorage(storageData, reservation) {
  const storages = Array.isArray(storageData?.storages) ? storageData.storages : [];
  const recordedDirId = typeof reservation?.recordedDirId === 'string'
    ? reservation.recordedDirId.trim()
    : '';
  const recordedDir = typeof reservation?.recordedDir === 'string'
    ? normalizePath(reservation.recordedDir)
    : '';

  if (recordedDirId) {
    const storage = storages.find(item => storageIds(item).includes(recordedDirId));
    if (storage) return { storage, unresolved: false };
    if (recordedDir) {
      const byPath = storages.find(item => normalizePath(item.configuredPath || item.path) === recordedDir);
      if (byPath) return { storage: byPath, unresolved: false };
    }
    return { storage: null, unresolved: true };
  }
  if (recordedDir) {
    const storage = storages.find(item => normalizePath(item.configuredPath || item.path) === recordedDir);
    return storage ? { storage, unresolved: false } : { storage: null, unresolved: true };
  }
  const storage = storages.find(isDefaultStorage) || null;
  return { storage, unresolved: storage === null };
}

function reservationStorageNotice(storage, thresholds, unresolved) {
  if (unresolved || storage === null) {
    return {
      strong: true,
      label: '録画先：確認不可',
      message: '録画先の状態を取得できません。',
      tooltip: '状態：確認不可\n録画先の状態を取得できません。'
    };
  }
  const issue = issueForStorage(storage, thresholds);
  if (issue === null) return null;
  let label = '録画先：確認不可';
  let message = issue.message;
  if (issue.state.key === 'safety-error') {
    label = '録画先：録画禁止';
  } else if (issue.state.key === 'warning') {
    label = '録画先：容量警告';
    message = issue.state.observedPhase === 'soon' ? issue.message
      : `空き容量が警告の設定値（${formatThreshold(thresholds.warningMB)}）を下回っています。`;
  } else if (issue.state.key === 'low') {
    label = '録画先：容量不足';
    message = issue.state.stale
      ? '空き容量がLow閾値を下回っている可能性があります。'
      : (thresholds?.action === 'remove' && storage.cleanupFallbackStopAll !== true
        ? '録画先が容量不足です。自動削除を実行中です。'
        : thresholds?.action === 'stop-new'
          ? '録画先が容量不足のため、新規録画の開始を停止中です。'
          : '録画先が容量不足のため、録画停止・開始抑止の対象です。');
  }
  // The two kinds of warning, below the set value or short by the forecast, each say why.
  const capacity = ['warning', 'low'].includes(issue.state.key);
  const tooltip = capacity ? [
    `録画先：${issue.name}`,
    message,
    ...forecastLines(storage).filter(line => line !== message),
    `空き容量：${formatCapacity(storage.available, storage.total)}（確認：${issue.checkedAgo}）`
  ] : [
    `状態：${issue.state.label}`,
    `最終確認：${issue.checkedAgo}`,
    message
  ];
  if (capacity && issue.state.stale) tooltip.push('※ 録画が始まるか、ストレージ画面で更新すると新しくなります。');
  return {
    strong: issue.priority >= 3,
    label,
    message,
    tooltip: tooltip.join('\n')
  };
}

export function buildReservationStorageDisplay(storageData, reservation) {
  if (!storageData || !Array.isArray(storageData.storages)) {
    return { name: null, tag: null, notice: null };
  }
  const resolved = resolveReservationStorage(storageData, reservation);
  const name = resolved.storage === null ? null : String(resolved.storage.name || resolved.storage.id || 'Default');
  return {
    name,
    tag: storageData.storages.length > 1 && name !== null ? { key: 'storage', label: name } : null,
    notice: reservationStorageNotice(resolved.storage, storageData.thresholds || {}, resolved.unresolved)
  };
}

// Same mark as the rules list: the name of the destination, colored when it is short of space.
export function storageHoverTag({ name, notice }) {
  if (name === null) return null;
  return { label: `録画先：${notice ? '⚠ ' : ''}${name}`, tone: notice ? (notice.strong ? 'danger' : 'warning') : null };
}

// Where a finished recording is. Its warnings are about future recordings, so only the name.
export function recordedStorageName(storageData, item) {
  const storage = resolveRecordedStorage(storageData, item);
  return storage === null ? null : String(storage.name || storage.id || 'Default');
}

export function buildRecordingStorageDisplay(storageData, recording) {
  if (!storageData || !Array.isArray(storageData.storages)) return { notice: null };
  const recordedPath = typeof recording?.recorded === 'string' ? normalizePath(recording.recorded) : '';
  if (!recordedPath) return { notice: null };
  const storage = storageData.storages
    .map(item => ({ item, path: normalizePath(item.configuredPath || item.path) }))
    .filter(candidate => candidate.path &&
      (recordedPath === candidate.path ||
        (candidate.path === '/' ? recordedPath.startsWith('/') : recordedPath.startsWith(`${candidate.path}/`))))
    .sort((a, b) => b.path.length - a.path.length)[0]?.item || null;
  if (storage === null) return { notice: null };
  return { notice: reservationStorageNotice(storage, storageData.thresholds || {}, false) };
}

export function itemMatchesStorage(item, storage, allowRecordedPath) {
  if (!storage) return false;
  const ids = storageIds(storage);
  const itemId = typeof item.recordedDirId === 'string' ? item.recordedDirId.trim() : '';
  const itemPath = allowRecordedPath ? normalizePath(item.recordedDir) : '';
  const storagePath = normalizePath(storage.path || storage.configuredPath);

  if (itemPath) return itemPath === storagePath;
  if (itemId) return ids.includes(itemId);
  return isDefaultStorage(storage);
}

function filterToken(storage) {
  if (storage.id !== null && storage.id !== undefined && String(storage.id).trim()) {
    return `id:${String(storage.id).trim()}`;
  }
  return `path:${normalizePath(storage.path || storage.configuredPath)}`;
}

export function resolveStorageFilter(storageData, token) {
  return (storageData?.storages || []).find(storage => {
    if (token?.startsWith('id:')) return storageIds(storage).includes(token.slice(3));
    if (token?.startsWith('path:')) return normalizePath(storage.path || storage.configuredPath) === normalizePath(token.slice(5));
    return false;
  }) || null;
}

export function resolveRecordedStorage(storageData, item) {
  const storages = storageData?.storages || [];
  const normalize = value => {
    const path = normalizePath(value);
    if (!path) return '';
    const parts = [];
    path.split('/').forEach(part => {
      if (!part || part === '.') return;
      if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
      else if (part !== '..' || !path.startsWith('/')) parts.push(part);
    });
    return `${path.startsWith('/') ? '/' : ''}${parts.join('/')}` || '.';
  };
  let recordedPath = normalize(item?.storageRecordingPath || item?.recordingPath);
  // A historical result without a saved destination must not inherit today's default.
  if (!recordedPath) return null;
  const contains = (root, path) => root && (path === root ||
    (root === '.' ? !path.startsWith('/') && path !== '..' && !path.startsWith('../')
      : path.startsWith(root === '/' ? '/' : `${root}/`)));
  if (!recordedPath.startsWith('/')) {
    // Storage API supplies the absolute form of each configured relative root.
    const relativeRoot = storages.map(storage => ({ path: normalize(storage.configuredPath), absolute: normalize(storage.path) }))
      .filter(root => root.path && !root.path.startsWith('/') && root.absolute.startsWith('/') && contains(root.path, recordedPath))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (relativeRoot) recordedPath = normalize(`${relativeRoot.absolute}/${relativeRoot.path === '.' ? recordedPath : recordedPath.slice(relativeRoot.path.length)}`);
  }
  return storages.flatMap(storage => [...new Set([storage.path, storage.configuredPath].map(normalize))]
    .map(path => ({ storage, path })))
    .filter(candidate => contains(candidate.path, recordedPath))
    .sort((a, b) => b.path.length - a.path.length)[0]?.storage || null;
}

export function buildStorageViewModels(resources, now = Date.now()) {
  const thresholds = resources.storage.thresholds || {};
  const recordedCounts = new Map();
  (resources.recordedResults || []).forEach(item => {
    const storage = resolveRecordedStorage(resources.storage, item);
    if (storage) recordedCounts.set(storage, (recordedCounts.get(storage) || 0) + 1);
  });
  return resources.storage.storages.map(storage => {
    const state = classifyStorageState(storage, thresholds);
    const reliable = storage.capacityReliable === true && finite(storage.total) && storage.total > 0;
    const used = reliable && finite(storage.used) ? storage.used : null;
    const available = reliable && finite(storage.available) ? storage.available : null;
    const percent = reliable && available !== null
      ? Math.max(0, Math.min(100, (storage.total - available) / storage.total * 100))
      : null;
    const rules = resources.rules.filter(rule => itemMatchesStorage(rule, storage, false));
    const reserves = resources.reserves.filter(reserve => itemMatchesStorage(reserve, storage, true));
    const token = filterToken(storage);
    const warningThresholdValid = thresholds.warningEnabled === true &&
      finite(thresholds.warningMB) && thresholds.warningMB > 0;
    const lowThresholdValid = storage.lowStorageManaged !== false &&
      finite(thresholds.cleanupMB) && thresholds.cleanupMB > 0;
    const warningMarker = reliable && warningThresholdValid
      ? thresholdPosition(thresholds.warningMB, storage.total)
      : null;
    const lowMarker = reliable && lowThresholdValid
      ? thresholdPosition(thresholds.cleanupMB, storage.total)
      : null;

    return {
      id: token,
      refreshStorageId: storage.id ?? null,
      name: String(storage.name || storage.id || 'Default'),
      path: String(storage.configuredPath || storage.path || ''),
      // The recording destinations on this disk, for importing files from it alone.
      importRoots: (Array.isArray(storage.roots) && storage.roots.length ? storage.roots : [storage.path])
        .filter(value => typeof value === 'string' && value),
      state,
      free: reliable ? formatCapacity(available, storage.total) : '未取得',
      total: reliable ? formatCapacity(storage.total, storage.total) : '未取得',
      usagePercent: percent === null ? null : percent.toFixed(1),
      left: storage.shortageLeft || '',
      usage: reliable ? formatCapacityPair(used, storage.total) : '未取得',
      warningThreshold: warningThresholdValid ? formatThreshold(thresholds.warningMB) : null,
      lowThreshold: storage.lowStorageManaged === false ? '対象外' : formatThreshold(thresholds.cleanupMB),
      warningMarker,
      lowMarker,
      thresholdMarkersClose: warningMarker !== null && lowMarker !== null && Math.abs(warningMarker - lowMarker) < 1.5,
      checkedAt: formatCheckedAt(storageCheckedAt(storage)),
      checkedAgo: formatCheckedAgo(storageCheckedAt(storage), now),
      notes: [...sharedDiskLines(storage, resources.storage.storages), ...noteFor(storage, state, thresholds, now)],
      ruleCount: rules.length,
      reserveCount: reserves.length,
      recordedCount: recordedCounts.get(storage) || 0,
      ruleHref: `#rules?storage=${encodeURIComponent(token)}`,
      reserveHref: `#reserves?storage=${encodeURIComponent(token)}`,
      recordedHref: `#recorded?storage=${encodeURIComponent(token)}&results=recorded`
    };
  });
}

// Home consumes the same Warning/Low classification as the storage screen.
// This is a view of the Operator snapshot, never a new capacity check.
export function buildHomeStorageWarning(storageData, snapshotUnavailable = false) {
  if (!storageData || !Array.isArray(storageData.storages)) return null;
  const models = buildStorageViewModels({ storage: storageData, rules: [], reserves: [] });
  const entries = models.flatMap((model, index) => {
    if (!['warning', 'low'].includes(model.state.key)) return [];
    const storage = storageData.storages[index];
    const control = !snapshotUnavailable && !model.state.stale && storage.lowSpaceCurrent === true && storage.stopNewRecordings === true
      ? '新規録画の開始を停止中' : '';
    return [{ id: model.id, name: model.name, level: model.state.key,
      free: storage.capacityReliable === true ? formatCapacity(storage.available, Math.max(storage.available, 1)) : '未取得',
      usagePercent: model.usagePercent,
      forecast: model.state.key === 'warning' && !snapshotUnavailable ? forecastLines(storage)[0] || '' : '',
      note: snapshotUnavailable ? '参考値・最新の取得状態を確認できません' : model.state.stale ? `参考値・${model.checkedAgo}` : control }];
  }).sort((a, b) => Number(b.level === 'low') - Number(a.level === 'low') || a.name.localeCompare(b.name, 'ja'));
  if (!entries.length) return null;
  return { level: entries[0].level, title: entries[0].level === 'low' ? 'ストレージ容量不足' : 'ストレージ容量低下',
    entries: entries.slice(0, 2), remaining: Math.max(0, entries.length - 2), href: '#storage' };
}
