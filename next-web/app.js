import { createAppShell } from './components/app-shell.js';
import { createPageScrollHistory, installTvScrollPad } from './components/page-scroll.js';
import { initializeUiScale } from './services/ui-scale.js';
import { installTooltips } from './components/tooltip.js';
import { installProgramDetailDialogLinks } from './components/program-detail-dialog.js';
import { renderHomePage } from './pages/home-page.js';
import { renderRecordingPage } from './pages/recording-page.js';
import { renderRecordedPage } from './pages/recorded-page.js';
import { renderReservesPage } from './pages/reserves-page.js';
import { renderConflictsPage } from './pages/conflicts-page.js';
import { renderStoragePage } from './pages/storage-page.js';
import { renderLogPage } from './pages/log-page.js';
import { renderProgramDetailPage } from './pages/program-detail-page.js';
import { renderCleanerPage } from './pages/cleaner-page.js';
import { renderGuidePage } from './pages/guide-page.js';
import { renderSearchPage } from './pages/search-page.js';
import { renderSettingsPage } from './pages/settings-page.js';
import { renderHelpPage } from './pages/help-page.js';
import { renderRulesPage } from './pages/rules-page.js';
import { renderSeriesPage } from './pages/series-page.js';
import { renderLibraryPage } from './pages/library-page.js';
import { invalidateResources, loadResource, subscribeResourceInvalidation } from './services/api-client.js';
import { refreshRealtimeData, subscribeMatchNotifications, subscribeRealtimeConnection, subscribeReservationNotifications, subscribeRuleNotifications, subscribeRecordedDeletionProgress, subscribeRecordedNotifications, subscribeScheduleNotifications, subscribeSeriesNotifications } from './services/realtime-client.js';
import { watchReleases } from './services/release-store.js';
import { openReleaseDialog } from './components/release-dialog.js';
import { loadSeriesStatus } from './services/series-client.js';
import { receiveRecordedDeletionProgress, subscribeRecordedDeletionResults, subscribeRecordedDeletions } from './services/recorded-delete-action.js';
import { subscribeRecordingData } from './services/recording-store.js';
import { loadTaskMonitor } from './services/auto-ts-analysis-client.js';
import { loadRecordedResultsCounts } from './services/recorded-results-client.js';
import { pushSystemActivity, recordSystemActivity, subscribeNotificationCenter } from './services/notification-store.js';
import { subscribeTaskNotices } from './services/task-notice.js';
import { postprocessTypeName } from './services/postprocess-labels.js';
import {
  checkWuiConnectionNow,
  connectionActivityForTransition,
  resumeWuiConnectionMonitoring,
  setWuiConnectionSocketSubscriber,
  subscribeWuiConnection,
  suspendWuiConnectionMonitoring
} from './services/wui-connection-monitor.js';
import { loadServiceControl } from './services/service-control-client.js';
import { serviceGeneration, serviceGenerationChanged } from './services/service-restart-model.js';
import { completePendingRestart, subscribePendingRestart } from './services/service-restart-store.js';
import { initializeAuthentication, logout } from './services/auth-client.js';
import { refreshBroadcastClock, subscribeBroadcastClock } from './services/broadcast-clock-store.js';
import { subscribeReservationResults } from './services/timetable-client.js';
import { loadSeriesTitleDisplay } from './services/wui-config-client.js';

const appRoot = document.querySelector('#app');
initializeUiScale();
installTooltips();
const authentication = await initializeAuthentication(appRoot);
await loadSeriesTitleDisplay().catch(() => {});
const shell = createAppShell(appRoot);
const pageScrollHistory = createPageScrollHistory(shell.pageScroll, shell.outlet);
installTvScrollPad(shell.pageScroll);
const unsubscribeDeletionProgress = subscribeRecordedDeletionProgress(receiveRecordedDeletionProgress);
const unsubscribeDeletions = subscribeRecordedDeletions(shell.setRecordedDeletions);
const unsubscribeDeletionResults = subscribeRecordedDeletionResults(({ message, level }) => {
  shell.showToast(message, level === 'activity' ? 4000 : 7000, level);
});
const unsubscribeReservationResults = subscribeReservationResults(result => shell.showToast(result, 4000, 'activity'));
shell.setAuthentication(authentication.enabled === true, logout);
const unsubscribeBroadcastClock = subscribeBroadcastClock(state => shell.setServerClockState(state));
let autoTsActive = true;
let taskPollTimer = null;
let taskPolling = false;
// Post-processing the user started. Its completion is announced even when the
// dialog that registered it was closed.
const USER_TASK_TYPES = new Set(['rename', 'move', 'split']);
let seenCompletedTasks = null;
let lastTaskMonitor = null;
let lastFolderImport;
const taskMonitorSince = Date.now();
// File import (TS・MP4) is not in the completed list; announce when its job reaches the end.
function announceFolderImport(monitor) {
  const task = monitor.folderImport || null;
  const previous = lastFolderImport;
  lastFolderImport = task ? { id: task.id, done: task.phase === 'complete' } : null;
  if (previous === undefined || !task || task.phase !== 'complete') return;
  // The same job finishing, or a new one that started and finished between two reads.
  const finished = previous?.id === task.id ? !previous.done : Number(task.startedAt) >= taskMonitorSince;
  if (!finished) return;
  const counts = [['TS', task.registered], ['MP4', task.libraryRegistered], ['ファイルのないMP4の登録を削除', task.libraryRemoved],
    ['未登録', task.held]]
    .filter(([, count]) => Number(count) > 0).map(([label, count]) => `${label} ${count}件`).join('・');
  const name = postprocessTypeName('folder-import');
  const heading = task.error ? `${name}で完了できなかったものがあります` : task.ended ? `${name}を終了しました` : `${name}が完了しました`;
  const detail = task.error || counts || '新しいファイルはありませんでした';
  shell.showTaskNotice({ heading, detail, level: task.error || task.held > 0 ? 'warning' : 'activity' });
  recordSystemActivity(task.error ? 'task-failed' : 'task-complete', `${heading}（${detail}）`, '#log?tab=task');
}
function announceCompletedTasks(monitor) {
  const key = item => `${item.type}:${item.finishedAt}:${item.title}`;
  // Renames and moves, and requests for many recordings (batch) from the ledger check.
  const done = (monitor.completed || []).filter(item => USER_TASK_TYPES.has(item?.type) || item?.batch === true);
  if (seenCompletedTasks === null) {
    seenCompletedTasks = new Set(done.map(key));
    return;
  }
  for (const item of done.slice().reverse()) {
    if (seenCompletedTasks.has(key(item))) continue;
    seenCompletedTasks.add(key(item));
    const name = postprocessTypeName(item.type);
    const failed = item.status === 'failed';
    const heading = failed ? `${name}で完了できなかったものがあります` : `${name}が完了しました`;
    shell.showTaskNotice({ heading, detail: item.detail || item.title, level: failed ? 'warning' : 'activity' });
    recordSystemActivity(failed ? 'task-failed' : 'task-complete',
      `${heading}${item.detail ? `（${item.detail}）` : ''}`, '#log?tab=task');
  }
}
async function refreshTaskStatus() {
  if (!autoTsActive || taskPolling) return;
  clearTimeout(taskPollTimer);
  taskPolling = true;
  let nextDelay = 30000;
  try {
    const monitor = await loadTaskMonitor();
    shell.setTaskStatus(monitor);
    lastTaskMonitor = monitor;
    announceCompletedTasks(monitor);
    announceFolderImport(monitor);
    // Watch closely while work runs, and while user-started work waits so its completion is not late.
    if ((monitor.queues || []).some(row => row?.state === 'running' ||
        (USER_TASK_TYPES.has(row?.type) || row?.type === 'folder-import') && row.state === 'waiting') ||
        monitor.auto?.state === 'running' || (monitor.waiting || []).some(item => item?.batch === true)) nextDelay = 4000;
  } catch (_) {
    nextDelay = 120000; // An older Operator may not offer the monitor.
  } finally {
    taskPolling = false;
    if (autoTsActive) taskPollTimer = setTimeout(refreshTaskStatus, nextDelay);
  }
}
void refreshTaskStatus();
// Recorded notifications can arrive in bursts; coalesce them into one monitor read.
let taskNotifyTimer = null;
const unsubscribeAutoTsRecorded = subscribeRecordedNotifications(() => {
  clearTimeout(taskNotifyTimer);
  taskNotifyTimer = setTimeout(refreshTaskStatus, 1500);
});
const unsubscribeTaskNotices = subscribeTaskNotices(notice => {
  // Registered while everything is held: say it will not start yet.
  const held = notice.registered && lastTaskMonitor?.hold?.held === true;
  shell.showTaskNotice(held ? { ...notice, detail: '一時停止中のため、再開後に始まります', level: 'warning' } : notice);
  clearTimeout(taskNotifyTimer);
  taskNotifyTimer = setTimeout(refreshTaskStatus, 300);
});
window.addEventListener('chinachu-auth-state', event => shell.setAuthentication(event.detail?.enabled === true, logout));
const uninstallProgramDetailDialogLinks = installProgramDetailDialogLinks();
setWuiConnectionSocketSubscriber(subscribeRealtimeConnection);
const unsubscribeRecordingCount = subscribeRecordingData(state => {
  shell.setRecordingCount(state.status === 'ready' ? state.programs.length : 0);
});
let reservationCountRefresh = null;
let reservationCountRefreshQueued = false;
let reservationCountForceQueued = false;
let reservationCountGeneration = 0;
let recordedCountRefresh = null;
let recordedCountRefreshQueued = false;
let recordedCountGeneration = 0;

function refreshReservationCounts(force = false) {
  reservationCountGeneration += 1;
  reservationCountRefreshQueued = true;
  reservationCountForceQueued = reservationCountForceQueued || force;
  if (reservationCountRefresh !== null) return reservationCountRefresh;
  reservationCountRefresh = (async () => {
    while (reservationCountRefreshQueued) {
      const shouldForce = reservationCountForceQueued;
      const generation = reservationCountGeneration;
      reservationCountRefreshQueued = false;
      reservationCountForceQueued = false;
      try {
        const programs = await loadResource('reserves', { force: shouldForce });
        if (!Array.isArray(programs)) throw new Error('Reserves API response is invalid');
        if (generation === reservationCountGeneration) {
          shell.setReservationCounts(
            programs.length,
            programs.filter(program => program?.isConflict === true).length
          );
        }
      } catch (_) {}
    }
  })().finally(() => {
    reservationCountRefresh = null;
    if (reservationCountRefreshQueued) refreshReservationCounts();
  });
  return reservationCountRefresh;
}

const unsubscribeReservationCount = subscribeReservationNotifications(() => refreshReservationCounts(true));
refreshReservationCounts();

function refreshRecordedCount() {
  recordedCountGeneration += 1;
  recordedCountRefreshQueued = true;
  if (recordedCountRefresh !== null) return recordedCountRefresh;
  recordedCountRefresh = (async () => {
    while (recordedCountRefreshQueued) {
      const generation = recordedCountGeneration;
      recordedCountRefreshQueued = false;
      try {
        const counts = await loadRecordedResultsCounts();
        if (generation === recordedCountGeneration) shell.setRecordedCounts(counts);
      } catch (_) {}
    }
  })().finally(() => {
    recordedCountRefresh = null;
    if (recordedCountRefreshQueued) refreshRecordedCount();
  });
  return recordedCountRefresh;
}

const unsubscribeRecordedCount = subscribeMatchNotifications(refreshRecordedCount);
refreshRecordedCount();
let recordedCountConnected = false;
const unsubscribeRecordedCountReconnect = subscribeRealtimeConnection(connectionState => {
  if (connectionState.status !== 'connected') return;
  if (recordedCountConnected) {
    refreshRecordedCount();
    refreshSeriesAttentionCount();
  }
  recordedCountConnected = true;
});
let seriesAttentionRefresh = null;
let seriesAttentionQueued = false;
function refreshSeriesAttentionCount() {
  seriesAttentionQueued = true;
  if (seriesAttentionRefresh !== null) return seriesAttentionRefresh;
  seriesAttentionRefresh = (async () => {
    while (seriesAttentionQueued) {
      seriesAttentionQueued = false;
      try {
        const state = await loadSeriesStatus();
        const usable = !['disabled', 'unavailable'].includes(state?.availability?.status);
        shell.setSeriesCounts(usable ? state?.summary?.series : null, usable ? state?.summary?.unassigned : null);
      } catch (_) {}
    }
  })().finally(() => { seriesAttentionRefresh = null; });
  return seriesAttentionRefresh;
}
const unsubscribeSeriesAttention = subscribeSeriesNotifications(refreshSeriesAttentionCount);
refreshSeriesAttentionCount();

// A count refresh that runs once more if asked again while it runs.
function queuedRefresh(task) {
  let running = null;
  let queued = false;
  return function refresh() {
    queued = true;
    if (running) return running;
    running = (async () => {
      while (queued) {
        queued = false;
        try { await task(); } catch (_) {}
      }
    })().finally(() => { running = null; });
    return running;
  };
}

const refreshLibraryCount = queuedRefresh(async () => {
  const response = await fetch('/api/library/summary.json', { cache: 'no-store' });
  const body = response.ok ? await response.json() : null;
  shell.setLibraryCounts(body?.counts || null);
});
const refreshRuleCount = queuedRefresh(async () => {
  const rules = await loadResource('rules');
  if (Array.isArray(rules)) shell.setRuleCount(rules.length, rules.filter(rule => rule.isDisabled === true).length);
});
// New recordings reach the library through the match; rule edits invalidate the rules resource.
const unsubscribeLibraryCount = subscribeMatchNotifications(refreshLibraryCount);
// Kept between screens, so an update must drop it on any of them. The next screen to need it reads it.
const unsubscribeSchedule = subscribeScheduleNotifications(() => invalidateResources(['schedule']));
// Also changed from another tab or device.
const unsubscribeRules = subscribeRuleNotifications(() => invalidateResources(['rules']));
const unsubscribeRuleCount = subscribeResourceInvalidation(names => {
  if (names.includes('rules')) refreshRuleCount();
});
const unsubscribeCountsReconnect = subscribeRealtimeConnection(connectionState => {
  if (connectionState.status !== 'connected') return;
  refreshLibraryCount();
  refreshRuleCount();
});
refreshLibraryCount();
refreshRuleCount();
let lastToastId = null;
const unsubscribeNotifications = subscribeNotificationCenter(state => {
  shell.setNotifications(state);
  if (state.toast?.id && state.toast.id !== lastToastId) {
    lastToastId = state.toast.id;
    const recordingEvent = state.toast.kind === 'recording-start' || state.toast.kind === 'recording-complete';
    shell.showToast(state.toast.toastObject || (recordingEvent && state.toast.kind === 'recording-complete' ? state.toast : state.toast.text),
      recordingEvent ? 4000 : 10000, state.toast.level);
  }
});
const unwatchReleases = watchReleases(report => shell.setRelease(report, () => openReleaseDialog(report)));
const routeTitles = {
  home: 'ホーム',
  guide: '番組表',
  search: '番組検索',
  recording: '録画中',
  recorded: '録画結果',
  reserves: '予約一覧',
  conflicts: 'タイムライン',
  rules: 'ルール',
  library: 'ライブラリ',
  series: 'シリーズ',
  status: 'ステータス',
  storage: 'ストレージ',
  log: 'サービスとログ',
  settings: '設定',
  help: 'ヘルプ',
  program: '番組詳細',
  cleaner: '台帳整理'
};
let disposeCurrentPage = null;
let routeReady = false;
let lastConnectionTransition = 0;
let lastRestartCompletion = 0;
let restartPollTimer = null;
let restartPollBusy = false;
let pendingRestartState = null;

function scheduleRestartPoll(delay = 0) {
  clearTimeout(restartPollTimer);
  if (pendingRestartState) restartPollTimer = setTimeout(pollPendingRestart, delay);
}

async function pollPendingRestart() {
  if (!pendingRestartState || restartPollBusy) return;
  if (Date.now() > pendingRestartState.deadline) {
    completePendingRestart(false, '復旧状態を確認できません');
    return;
  }
  restartPollBusy = true;
  try {
    const report = await loadServiceControl();
    const pending = pendingRestartState;
    const operation = report.operations?.[pending.target];
    const target = report.targets?.[pending.target];
    if (operation && pending.id && operation.id === pending.id && operation.state === 'failed') {
      completePendingRestart(false, operation.message || '再起動に失敗しました');
    } else if (pending.target === 'operator' && target?.operable === true && target.status === 'online'
      && serviceGenerationChanged(pending.before, serviceGeneration(target))) {
      completePendingRestart(true, 'Operatorの再起動後の稼働を確認しました');
    }
  } catch (_) {
    // A liveness failure is handled separately; never convert a transient GET failure into PM2 unavailability.
  } finally {
    restartPollBusy = false;
    if (pendingRestartState) scheduleRestartPoll(1500);
  }
}

const unsubscribeRestartState = subscribePendingRestart(restartState => {
  pendingRestartState = restartState.pending;
  shell.setServiceRestartState(pendingRestartState);
  if (restartState.completion && restartState.completion.id !== lastRestartCompletion) {
    lastRestartCompletion = restartState.completion.id;
    const completion = restartState.completion;
    if (completion.target === 'operator' && completion.succeeded) {
      pushSystemActivity('operator-restarted', 'Operatorが再起動しました', '#log');
    } else if (!completion.succeeded && completion.notify !== false) {
      pushSystemActivity('service-restart-error', completion.message || 'サービスの再起動を確認できません', '#log');
    }
  }
  scheduleRestartPoll();
});

shell.setConnectionRetryHandler(checkWuiConnectionNow);
const unsubscribeWuiConnection = subscribeWuiConnection(connectionState => {
  shell.setConnectionState(connectionState);
  if (connectionState.status === 'connected') refreshBroadcastClock();
  const event = connectionState.transition;
  if (!event || event.id === lastConnectionTransition) return;
  lastConnectionTransition = event.id;
  const activity = connectionActivityForTransition(event);
  if (activity) pushSystemActivity(activity.kind, activity.title, '#log');
  if ((event.kind === 'started' || event.kind === 'reconnected') && pendingRestartState?.target === 'wui') {
    completePendingRestart(true, event.kind === 'started' ? 'WUIの起動を確認しました' : 'WUIへの再接続を確認しました');
  }
  // A new WUI process may serve updated client code and version metadata.
  // Re-rendering the route alone keeps the old JavaScript modules in memory.
  if (event.kind === 'started') {
    window.location.reload();
    return;
  }
  if (routeReady && event.kind === 'reconnected') {
    invalidateResources();
    refreshRealtimeData();
  }
});

let currentPageName = null;
let currentPageSearch = '';

async function route() {
  pageScrollHistory.save();
  const raw = window.location.hash.slice(1) || 'home';
  const [name, queryString = ''] = raw.split('?');
  const query = new URLSearchParams(queryString);
  const searchKey = name === 'search' ? 'q' : 'search';
  const focusPage = currentPageName !== null && currentPageName !== name;
  if (currentPageName === name) {
    const input = document.querySelector('#header-page-actions input[type="search"]') || shell.outlet.querySelector('input[type="search"]');
    if (input) currentPageSearch = input.value;
    if (!query.has(searchKey)) query.set(searchKey, currentPageSearch);
  } else {
    currentPageSearch = '';
  }
  if (query.has(searchKey)) currentPageSearch = query.get(searchKey) || '';
  // A search supplied by a link is consumed once, not retained in browser history.
  const addressQuery = new URLSearchParams(queryString);
  if (addressQuery.has(searchKey)) {
    addressQuery.delete(searchKey);
    history.replaceState(history.state, '', `#${name}${addressQuery.size ? `?${addressQuery}` : ''}`);
  }
  currentPageName = name;
  if (disposeCurrentPage !== null) {
    disposeCurrentPage();
    disposeCurrentPage = null;
  }
  shell.setPageActions();
  shell.setActiveRoute(name);
  shell.title.textContent = routeTitles[name] || '未実装';
  const page = document.createElement('div');
  shell.outlet.replaceChildren(page);
  pageScrollHistory.enter();
  if (focusPage) shell.pageScroll.focus({ preventScroll: true });
  if (name === 'home') {
    disposeCurrentPage = renderHomePage(page, { setHeaderActions: shell.setPageActions });
    return;
  }
  if (name === 'guide') {
    disposeCurrentPage = renderGuidePage(page, { setHeaderActions: shell.setPageActions });
    return;
  }
  if (name === 'search') {
    disposeCurrentPage = renderSearchPage(page, query, { setHeaderActions: shell.setPageActions });
    return;
  }
  if (name === 'recording') {
    disposeCurrentPage = renderRecordingPage(page);
    return;
  }
  if (name === 'recorded') {
    disposeCurrentPage = renderRecordedPage(page, query, {
      setHeaderActions: shell.setPageActions
    });
    return;
  }
  if (name === 'reserves') {
    disposeCurrentPage = renderReservesPage(page, query, {
      setHeaderActions: shell.setPageActions
    });
    return;
  }
  if (name === 'conflicts') {
    disposeCurrentPage = renderConflictsPage(page, { setHeaderActions: shell.setPageActions });
    return;
  }
  if (name === 'rules') {
    disposeCurrentPage = renderRulesPage(page, query, {
      setHeaderActions: shell.setPageActions,
      showToast: shell.showToast
    });
    return;
  }
  if (name === 'library') {
    disposeCurrentPage = renderLibraryPage(page, query, { setHeaderActions: shell.setPageActions });
    return;
  }
  if (name === 'series') {
    disposeCurrentPage = renderSeriesPage(page, query, {
      setHeaderActions: shell.setPageActions
    });
    return;
  }
  if (name === 'storage') {
    disposeCurrentPage = renderStoragePage(page, { setHeaderActions: shell.setPageActions });
    return;
  }
  if (name === 'log') {
    disposeCurrentPage = renderLogPage(page, query);
    return;
  }
  // Keep existing #postprocess bookmarks working after moving Task into the log screen.
  if (name === 'postprocess') {
    history.replaceState(history.state, '', '#log?tab=task');
    shell.setActiveRoute('log');
    shell.title.textContent = routeTitles.log;
    disposeCurrentPage = renderLogPage(page, new URLSearchParams('tab=task'));
    return;
  }
  if (name === 'program') {
    disposeCurrentPage = renderProgramDetailPage(page, query);
    return;
  }
  if (name === 'cleaner') {
    disposeCurrentPage = renderCleanerPage(page);
    return;
  }
  if (name === 'settings') {
    disposeCurrentPage = renderSettingsPage(page);
    return;
  }
  if (name === 'help') {
    disposeCurrentPage = renderHelpPage(page, query);
    return;
  }
  page.innerHTML = '<section class="panel empty-page"><h2>この画面は現在準備中です</h2></section>';
  routeReady = true;
}

window.addEventListener('hashchange', route);
window.addEventListener('pagehide', event => {
  if (event.persisted) {
    suspendWuiConnectionMonitoring();
    return;
  }
  if (disposeCurrentPage !== null) disposeCurrentPage();
  unsubscribeRecordingCount();
  autoTsActive = false;
  clearTimeout(taskPollTimer);
  clearTimeout(taskNotifyTimer);
  unsubscribeAutoTsRecorded();
  unsubscribeDeletionProgress();
  unsubscribeDeletions();
  unsubscribeDeletionResults();
  unsubscribeReservationResults();
  unsubscribeReservationCount();
  unsubscribeRecordedCount();
  unsubscribeRecordedCountReconnect();
  unsubscribeSeriesAttention();
  unsubscribeLibraryCount();
  unsubscribeSchedule();
  unsubscribeRules();
  unsubscribeRuleCount();
  unsubscribeCountsReconnect();
  unsubscribeTaskNotices();
  unsubscribeNotifications();
  unwatchReleases();
  unsubscribeWuiConnection();
  unsubscribeRestartState();
  unsubscribeBroadcastClock();
  uninstallProgramDetailDialogLinks();
  clearTimeout(restartPollTimer);
});
window.addEventListener('pageshow', event => {
  if (event.persisted) resumeWuiConnectionMonitoring();
});
	if (!window.location.hash) history.replaceState(null, '', '#home');
route().finally(() => { routeReady = true; });
