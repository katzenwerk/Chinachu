import { invalidateResources, loadResource } from './api-client.js';
import { subscribeEventNotifications, subscribeRecordedNotifications, subscribeReservationNotifications } from './realtime-client.js';
import { subscribeRecordingData } from './recording-store.js';
import { buildStorageWarnings } from './storage-model.js';
import { retryStorageData, subscribeStorageData } from './storage-store.js';
import { subscribeBroadcastClock } from './broadcast-clock-store.js';
import { loadRecordedThumbnailStatus, notifyRecordedThumbnailReady, recordedThumbnailImageUrl } from './recorded-thumbnail-client.js';
import { loadRecordedProgram, programDetailUrl } from './program-detail-client.js';

const listeners = new Set();
const pendingCompletions = new Map();
let state = { issues: [], activities: [], pulseToken: 0, toast: null };
let knownIssuePriorities = null;
let previousRecordings = null;
let activitySequence = 0;
let unsubscribeStorage = null;
let unsubscribeRecording = null;
let unsubscribeRecorded = null;
let unsubscribeReserves = null;
let unsubscribeBroadcastClockState = null;
let unsubscribeEvents = null;
// Ids of failure, abort and analysis events already seen; null until the first read seeds it.
let seenEvents = null;
let eventsRefresh = null;
let recordedRefresh = null;
let recordedRefreshQueued = false;
let reserveRefreshSequence = 0;
let reserveExpiryTimer = null;
let reservePrograms = null;
let reserveLoadFailed = false;
let storageIssues = [];
let broadcastClockIssues = [];
let reservationIssues = [];
const completionWaits = new Map();
const THUMBNAIL_STATUS_INTERVAL_MS = 1000;
const THUMBNAIL_STATUS_MAX_CHECKS = 95;
const THUMBNAIL_TERMINAL_FAILURES = new Set(['failed', 'source-missing']);

function emit() {
  listeners.forEach(listener => listener(state));
}

function replaceIssues(issues, { track = true } = {}) {
  const nextPriorities = new Map(issues.map(issue => [issue.id, issue.priority]));
  const worsened = track && knownIssuePriorities !== null && issues.some(issue => {
    const previous = knownIssuePriorities.get(issue.id);
    return previous === undefined || issue.priority > previous;
  });
  if (track) knownIssuePriorities = nextPriorities;
  state = { ...state, issues, pulseToken: worsened ? state.pulseToken + 1 : state.pulseToken };
  emit();
}

function publishIssues(options) {
  replaceIssues(
    [...storageIssues, ...broadcastClockIssues, ...reservationIssues]
      .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name, 'ja')),
    options
  );
}

function handleStorageState(storageState) {
  if (storageState.data === null && storageState.status !== 'error') return;
  const issues = storageState.data === null ? [] : buildStorageWarnings(storageState.data, Date.now());
  if (storageState.status === 'error') {
    issues.push({
      id: 'storage-api',
      name: 'Storage API',
      level: 'error',
      priority: 1,
      message: 'ストレージ情報を更新できません。最後に取得した警告を表示しています。',
      detail: '',
      href: '#storage'
    });
  }
  storageIssues = issues;
  publishIssues({ track: storageState.data !== null });
}

function formatBroadcastObservedAt(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '不明';
  return date.toLocaleString('ja-JP', {
    timeZone: 'Asia/Tokyo', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  });
}

function handleBroadcastClockState(clockState) {
  const clock = clockState.data?.broadcastClock;
  const success = clock?.lastSuccess;
  const diffMs = Number(success?.diffMs);
  if (!clock || clock.warningActive !== true || !Number.isFinite(diffMs)) {
    broadcastClockIssues = [];
    publishIssues({ track: clockState.status === 'ready' });
    return;
  }
  const direction = diffMs < 0 ? '遅れています' : '進んでいます';
  const seconds = Math.max(3, Math.round(Math.abs(diffMs) / 1000));
  const failed = clock.status === 'failed';
  broadcastClockIssues = [{
    id: 'broadcast-clock-drift',
    name: 'サーバー時計',
    level: 'warning',
    priority: 2,
    message: '時刻ずれを検出しました',
    detail: `サーバー時計が放送波より約${seconds}秒${direction}。録画開始時刻に影響する可能性があります。` +
      ` 最終成功観測：${formatBroadcastObservedAt(success.observedAt)}${failed ? '（直近の観測は失敗）' : ''}`,
    href: '#log'
  }];
  publishIssues({ track: clockState.status === 'ready' });
}

// Scheduler's isConflict is authoritative for this warning; do not recalculate tuner allocation.
function updateReservationIssues() {
  if (reserveExpiryTimer !== null) window.clearTimeout(reserveExpiryTimer);
  reserveExpiryTimer = null;

  const now = Date.now();
  const conflicts = (reservePrograms || []).filter(program =>
    program?.isConflict === true && program.isSkip !== true &&
    Number.isFinite(Number(program.end)) && Number(program.end) > now
  );
  reservationIssues = conflicts.length ? [{
    id: 'tuner-conflicts',
    name: 'チューナー競合',
    level: 'warning',
    priority: 2,
    message: `${conflicts.length}件`,
    detail: 'チューナー不足が予測されています。録画を試みますが、録画できない場合があります。',
    href: '#conflicts'
  }] : [];
  if (reserveLoadFailed) {
    reservationIssues.push({
      id: 'reserves-api',
      name: '予約情報',
      level: 'error',
      priority: 1,
      message: '予約情報を更新できませんでした',
      detail: 'チューナー競合の状態を確認できません。予約一覧から再確認してください。',
      href: '#reserves'
    });
  }
  publishIssues();

  // Remove ended conflicts even when no reservation-update notification arrives.
  if (conflicts.length) {
    const nextEnd = Math.min(...conflicts.map(program => Number(program.end)));
    reserveExpiryTimer = window.setTimeout(updateReservationIssues,
      Math.max(1, Math.min(nextEnd - now + 1, 0x7fffffff)));
  }
}

async function refreshReservations() {
  const requestSequence = ++reserveRefreshSequence;
  invalidateResources(['reserves']);
  try {
    const programs = await loadResource('reserves');
    if (requestSequence !== reserveRefreshSequence || unsubscribeReserves === null) return;
    if (!Array.isArray(programs)) throw new Error('Reserves API response is invalid');
    reservePrograms = programs;
    reserveLoadFailed = false;
  } catch (_) {
    if (requestSequence !== reserveRefreshSequence || unsubscribeReserves === null) return;
    // A failed read is not evidence that existing conflicts have disappeared.
    reserveLoadFailed = true;
  }
  updateReservationIssues();
}

function programId(program) {
  return typeof program?.id === 'string' && program.id !== '' ? program.id : null;
}

function programTitle(program) {
  return String(program?.fullTitle || program?.title || 'タイトル未取得');
}

function pushActivity(kind, title, href, toastText, details = {}) {
  const activity = { id: `${Date.now()}-${++activitySequence}`, kind, title, href, at: Date.now(), ...details };
  state = {
    ...state,
    activities: [activity, ...state.activities].slice(0, 5),
    toast: { id: activity.id, kind, text: toastText, level: 'activity', href, title, ...details }
  };
  emit();
}

export function pushSystemActivity(kind, title, href = '#home', toastText = title, details = {}) {
  pushActivity(kind, title, href, toastText, details);
}

// Kept in recent activity only: the caller shows its own notice.
export function recordSystemActivity(kind, title, href = '#home') {
  const activity = { id: `${Date.now()}-${++activitySequence}`, kind, title, href, at: Date.now() };
  state = { ...state, activities: [activity, ...state.activities].slice(0, 5) };
  emit();
}

function wait(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForRecordedThumbnail(id, signal) {
  for (let check = 0; check < THUMBNAIL_STATUS_MAX_CHECKS; check += 1) {
    let thumbnail;
    try {
      thumbnail = await loadRecordedThumbnailStatus(id, { signal });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      return null;
    }
    if (thumbnail?.status === 'complete' && thumbnail.available === true) {
      notifyRecordedThumbnailReady(id, thumbnail.updatedAt);
      return recordedThumbnailImageUrl(id, thumbnail.updatedAt);
    }
    if (THUMBNAIL_TERMINAL_FAILURES.has(thumbnail?.status)) return null;
    await wait(THUMBNAIL_STATUS_INTERVAL_MS, signal);
  }
  return null;
}

function completeRecording(id, program, thumbnailUrl) {
  // An aborted recording is told by its own notice (録画を中止しました), not as a normal end.
  if (program?.operatorAbort === true) return;
  const title = programTitle(program);
  const channel = typeof program?.channel?.name === 'string' && program.channel.name.trim() !== ''
    ? program.channel.name.trim()
    : '放送局未取得';
  const href = programDetailUrl({ id }) || '#recorded';
  pushActivity('recording-complete', title, href, `録画が正常に終了しました：${title}`, {
    subtitle: channel,
    thumbnailUrl
  });
}

function beginRecordingCompletion(id, program) {
  if (completionWaits.has(id)) return;
  pendingCompletions.delete(id);
  const controller = new AbortController();
  const pending = waitForRecordedThumbnail(id, controller.signal)
    .then(thumbnailUrl => {
      if (!controller.signal.aborted) completeRecording(id, program, thumbnailUrl);
    })
    .catch(error => {
      if (error?.name !== 'AbortError' && !controller.signal.aborted) completeRecording(id, program, null);
    })
    .finally(() => {
      if (completionWaits.get(id)?.pending === pending) completionWaits.delete(id);
    });
  completionWaits.set(id, { controller, pending });
}

function handleRecordingState(recordingState) {
  if (recordingState.status !== 'ready') return;
  const current = new Map();
  recordingState.programs.forEach(program => {
    const id = programId(program);
    if (id !== null) current.set(id, program);
  });
  if (previousRecordings === null) {
    previousRecordings = current;
    return;
  }
  current.forEach((program, id) => {
    if (!previousRecordings.has(id)) {
      const title = programTitle(program);
      pushActivity('recording-start', title, '#recording', `録画を開始しました：${title}`);
    }
  });
  previousRecordings.forEach((program, id) => {
    if (current.has(id)) return;
    pendingCompletions.set(id, program);
  });
  previousRecordings = current;
  refreshRecorded();
}

function refreshRecorded() {
  // Only recordings that just ended are looked up; one not saved yet is tried at the next change.
  if (pendingCompletions.size === 0) return;
  recordedRefreshQueued = true;
  if (recordedRefresh !== null) return;
  recordedRefresh = (async () => {
    while (recordedRefreshQueued) {
      recordedRefreshQueued = false;
      await Promise.all([...pendingCompletions.keys()].map(async id => {
        const program = await loadRecordedProgram(id).catch(() => null);
        if (program !== null) beginRecordingCompletion(id, program);
      }));
    }
  })().finally(() => {
    recordedRefresh = null;
  });
}

// The moments the Operator sends outside (Slack, Pushover, mail, command): the same events here,
// whatever the external settings are (lib/external-notification.js, notification-events API).
const EVENT_NOTICES = {
  failure: ['録画に失敗しました', 'error'],
  missed: ['未録画を検出しました', 'error'],
  abort: ['録画を中止しました', 'warning'],
  autoSkip: ['録画済みの話を自動でスキップします', 'warning'],
  analysis: ['録画に異常の疑いがあります', 'warning'],
  disk: ['ディスクの異常を検知しました', 'error'],
  destination: ['録画先の異常を検知しました', 'error']
};

function announceEvent(entry) {
  let [heading, level] = EVENT_NOTICES[entry.missed ? 'missed' : entry.event] || [];
  if (!heading) return;
  if (entry.event === 'disk') {
    // smartd's lines: 内容, ディスク, 録画先. A test only shows the route reaches here.
    const lines = String(entry.detail || '').split('\n').map(line => line.replace(/^[^:：]+[:：]\s*/u, ''));
    const test = String(entry.detail || '').startsWith('内容: テスト');
    if (test) [heading, level] = ['smartd のテスト通知を受け取りました', 'activity'];
    pushActivity('disk-smart', `${heading}：${lines[1] || ''}`, '#storage', `${heading}：${lines[1] || ''}`,
      { level, toastObject: { heading, title: lines[0] || '', subtitle: lines.slice(1).join('　'), href: '#storage' } });
    if (!test) retryStorageData();
    return;
  }
  if (entry.event === 'destination') {
    // The periodic check's lines: 内容, 録画先, マウント先, 直近の予約.
    const lines = String(entry.detail || '').split('\n').map(line => line.replace(/^[^:：]+[:：]\s*/u, ''));
    if (lines[0]?.startsWith('復旧')) [heading, level] = ['録画先が復旧しました', 'activity'];
    pushActivity('storage-destination', `${heading}：${lines[1] || ''}`, '#storage', `${heading}：${lines[1] || ''}`,
      { level, toastObject: { heading, title: lines[1] || '', subtitle: level === 'activity' ? '' : lines[0] || '', href: '#storage' } });
    retryStorageData();
    return;
  }
  if (entry.event === 'autoSkip') {
    // Several at once come as one event without a programme.
    const title = String(entry.title || String(entry.detail || '').split('\n')[0]);
    const href = entry.programId ? programDetailUrl({ id: entry.programId }) : '#reserves?status=skip';
    pushActivity('auto-skip', `${heading}：${title}`, href, `${heading}：${title}`,
      { level, toastObject: { heading, title, subtitle: String(entry.channel || ''), href } });
    return;
  }
  const title = String(entry.title || 'タイトル未取得');
  // TS analysis says what it found; the others name the channel.
  const subtitle = entry.event === 'analysis'
    ? String(entry.detail || '').split('\n').find(line => line && !line.startsWith('異常・DROPの疑い')) || ''
    : String(entry.channel || '');
  const href = entry.missed ? '#recorded?results=missed' : programDetailUrl({ id: entry.programId }) || '#recorded';
  pushActivity(`recording-${entry.event}`, `${heading}：${title}`, href, `${heading}：${title}`,
    { level, toastObject: { heading, title, subtitle, href } });
}

function refreshEvents() {
  if (eventsRefresh !== null) return eventsRefresh;
  eventsRefresh = fetch('/api/notification-events.json', { headers: { Accept: 'application/json' }, cache: 'no-store' })
    .then(response => response.ok ? response.json() : null)
    .then(result => {
      const events = Array.isArray(result?.events) ? result.events.filter(entry => typeof entry?.id === 'string') : null;
      if (!events || unsubscribeEvents === null) return;
      // Events from before this page opened were already told (or missed); only new ones show.
      if (seenEvents !== null) events.filter(entry => !seenEvents.has(entry.id)).forEach(announceEvent);
      seenEvents = new Set(events.map(entry => entry.id));
    }).catch(() => {}).finally(() => { eventsRefresh = null; });
  return eventsRefresh;
}

function start() {
  if (unsubscribeStorage !== null) return;
  unsubscribeEvents = subscribeEventNotifications(refreshEvents);
  refreshEvents();
  unsubscribeStorage = subscribeStorageData(handleStorageState);
  unsubscribeRecording = subscribeRecordingData(handleRecordingState);
  unsubscribeRecorded = subscribeRecordedNotifications(refreshRecorded);
  unsubscribeReserves = subscribeReservationNotifications(refreshReservations);
  unsubscribeBroadcastClockState = subscribeBroadcastClock(handleBroadcastClockState);
  refreshReservations();
}

function stopIfUnused() {
  if (listeners.size !== 0 || unsubscribeStorage === null) return;
  unsubscribeStorage();
  unsubscribeRecording();
  unsubscribeRecorded();
  unsubscribeReserves();
  unsubscribeBroadcastClockState();
  unsubscribeEvents();
  unsubscribeEvents = null;
  seenEvents = null;
  unsubscribeStorage = null;
  unsubscribeRecording = null;
  unsubscribeRecorded = null;
  unsubscribeReserves = null;
  unsubscribeBroadcastClockState = null;
  ++reserveRefreshSequence;
  if (reserveExpiryTimer !== null) window.clearTimeout(reserveExpiryTimer);
  reserveExpiryTimer = null;
  reservePrograms = null;
  reserveLoadFailed = false;
  reservationIssues = [];
  publishIssues({ track: false });
  completionWaits.forEach(({ controller }) => controller.abort());
  completionWaits.clear();
}

export function subscribeNotificationCenter(listener) {
  listeners.add(listener);
  start();
  listener(state);
  return () => {
    listeners.delete(listener);
    stopIfUnused();
  };
}
