/*!
 *  Chinachu Task Operator Service (chinachu-operator)
 *
 *  Copyright (c) 2016 Yuki KAN and Chinachu Project Contributors
 *  https://chinachu.moe/
**/
'use strict';

process.env.PATH = `${__dirname}/usr/bin:${process.env.PATH}`;

const CONFIG_FILE = __dirname + '/config.json';
const RULES_FILE = __dirname + '/rules.json';
const SCHEDULE_DATA_FILE = __dirname + '/data/schedule.json';
const RESERVES_DATA_FILE  = __dirname + '/data/reserves.json';
const RESERVES2_DATA_FILE = __dirname + '/data/reserves2.json';
const RECORDING_DATA_FILE = __dirname + '/data/recording.json';
const RECORDED_DATA_FILE  = __dirname + '/data/recorded.json';
const MATCH_DATA_FILE     = __dirname + '/data/match.json';
const BITRATE_STATS_FILE = __dirname + '/data/bitrate-stats.json';
const STORAGE_STATE_FILE  = __dirname + '/data/storage-state.json';
const RECORDED_THUMBNAIL_DIR = __dirname + '/data/thumbnails';
const SCHEDULER_STATE_FILE = __dirname + '/data/scheduler-state.json';
const LEGACY_SCHEDULER_STATE_FILE = __dirname + '/data/epg-scheduler-state.json';
const BROADCAST_CLOCK_STATE_FILE = __dirname + '/data/broadcast-clock-state.json';
const POSTPROCESS_HOLD_FILE = __dirname + '/data/postprocess-hold.json';
const BROADCAST_CLOCK_TOOL = __dirname + '/tools/mirakurun-broadcast-clock.js';

// 標準モジュールのロード
const path = require('path');
const fs = require('fs');
const { handoffDelay } = require('./lib/handoff-delay');
const tunerHandoff = require('./lib/tuner-handoff');
const http = require('http');
const https = require('https');
const os = require('os');
const { setTimeout: wait } = require('node:timers/promises');

function formatJstLogTime() {
	const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
	const yyyy = d.getUTCFullYear().toString();
	const mm = (d.getUTCMonth() + 1).toString().padStart(2, '0');
	const dd = d.getUTCDate().toString().padStart(2, '0');
	const hh = d.getUTCHours().toString().padStart(2, '0');
	const ii = d.getUTCMinutes().toString().padStart(2, '0');
	const ss = d.getUTCSeconds().toString().padStart(2, '0');

	return yyyy + '/' + mm + '/' + dd + ' ' + hh + ':' + ii + ':' + ss;
}

function operatorLog() {
	console.log(formatJstLogTime() + ' - ' + Array.prototype.join.call(arguments, ' '));
}

const child_process = require('child_process');

// ディレクトリチェック
if (!fs.existsSync('./data/') || !fs.existsSync('./log/')) {
	console.error('必要なディレクトリが存在しないか、カレントワーキングディレクトリが不正です。');
	process.exit(1);
}

// 例外処理
process.on('uncaughtException', (err) => {
	console.error('uncaughtException: ' + err.stack);
});

// 追加モジュールのロード
const dateFormat = require('dateformat').default;
// Node.js 18.15.0 以降の fs.statfs() を使用するため diskusage は不要
const notification = require('./lib/notification');
const recordingHistoryCsv = require('./lib/recording-history-csv');
const externalNotifier = require('./lib/external-notification').createNotifier(__dirname, operatorLog);
const recordingAttempt = require('./lib/recording-attempt');
const reservedSeriesName = require('./lib/reserved-series-name');
const storageLow = require('./lib/storage-low');
const storageHealth = require('./lib/storage-health');
const storageForecast = require('./lib/storage-forecast');
const { StorageMonitor } = require('./lib/storage-monitor');
const storageRuntimeState = require('./lib/storage-runtime-state');
const storageRefreshIpc = require('./lib/storage-refresh-ipc');
const storageManualRefresh = require('./lib/storage-manual-refresh');
const recordedThumbnail = require('./lib/recorded-thumbnail');
const recordedMaintenanceModule = require('./lib/recorded-maintenance');
const recordedAutoAnalysis = require('./lib/recorded-auto-analysis');
const matchOutput = require('./lib/match-output');
const runtimePrivileges = require('./lib/runtime-privileges');
const runtimePathsModule = require('./lib/runtime-paths');
const mirakurunConnection = require('./lib/mirakurun-connection');
const mirakurunDropWatch = require('./lib/mirakurun-drop-watch');
const mirakurunEpgJobWatch = require('./lib/mirakurun-epg-job-watch');
const mirakurunEpgReconcile = require('./lib/mirakurun-epg-reconcile');
const operatorSchedulerRequest = require('./lib/operator-scheduler-request');
const operatorSchedulerPreflight = require('./lib/operator-scheduler-preflight');
const schedulerState = require('./lib/scheduler-state');
const reservationStore = require('./lib/reservation-store');
const repeatRecording = require('./lib/repeat-recording');
const matchV2 = require('./lib/match-v2');
const bitrateStats = require('./lib/bitrate-stats');
const tsBroadcastTime = require('./lib/ts-broadcast-time');
const chinachu = require('chinachu-common');
const mirakurun = new (require("mirakurun").default)();

//
let reserves = [];
let recorded = [];
let recording = [];

// 設定の読み込み
const pkg = require("./package.json");
const config = require(CONFIG_FILE);

// settings
const schedulerIntervalTime = 1000 * 60 * 10;// 最長10分毎
const prepTime = getHandoffPrepMillis();// 録画開始前の準備猶予・末尾短縮の共通上限（ms）
const recordingExpireGraceTime = 1000 * 60 * 5;// 終了後、データが5分届かなければ録画中固着として掃除
// 番組の終了前に受信が切れたら、この間隔でつなぎ直す。
const INPUT_RECONNECT_INTERVAL_MS = 3000;
// つなぎ直してからTSが届くまで待つ時間の上限。Mirakurunは放送中の番組でなければ何も送ってこない。
const INPUT_RECONNECT_DATA_TIMEOUT_MS = 20000;
// Mirakurunが正常に閉じたとき、終了時刻までこの時間以内なら番組の終わりとみなす。
const INPUT_END_MARGIN_MS = 30000;
// 延長中（台帳の終了時刻が古いまま）に異常な切れ方をしたとき、つなぎ直しを試す時間。固着の掃除より先に終える。
const INPUT_OVERRUN_RECONNECT_MS = recordingExpireGraceTime - 30000;
const recordingPriority = config.recordingPriority || 2;
const storageThresholds = storageLow.resolveStorageThresholds(config);
const storageLowSpaceThresholdMB = storageThresholds.cleanupThresholdMB;
const storageLowSpaceWarningThresholdMB = storageThresholds.warningThresholdMB;
const storageLowSpaceWarningEnabled = storageThresholds.warningEnabled;
const storageShortageWarningDays = storageLow.resolveShortageWarningDays(config);
const storageLowSpaceWarningIntervalMinutes = storageLow.resolvePositiveNumber(
	config.storageLowSpaceWarningIntervalMinutes,
	180
);
const storageLowSpaceWarningIntervalTime = storageLowSpaceWarningIntervalMinutes * 60 * 1000;
const storageLowSpaceCriticalNotifyIntervalMinutes = storageLow.resolvePositiveNumber(
	config.storageLowSpaceCriticalNotifyIntervalMinutes,
	180
);
const storageLowSpaceCriticalNotifyIntervalTime = storageLowSpaceCriticalNotifyIntervalMinutes * 60 * 1000;
const storageLowSpaceConfiguredAction = config.storageLowSpaceAction;
const storageLowSpaceAction = storageLow.normalizeAction(storageLowSpaceConfiguredAction);
const notificationSettings = notification.resolveNotificationCommand(config);
const sendNotification = notification.createNotificationQueue(
	notification.createNotificationSender(notificationSettings.command, { log: operatorLog,
		enabled: () => !require('./lib/external-notification').isCommandManaged(__dirname) })
);
const recordedStorageWakeupBeforeSec = getRecordedStorageWakeupBeforeSec();// 録画開始前HDD起動秒数。0/null/未指定は無効
const recordedStorageWakeupBeforeTime = recordedStorageWakeupBeforeSec * 1000;
const dropDetectionMode = getDropDetectionMode();// 未指定時は既存Mirakurun方式
const mirakurunDropDetectionEnabled = ['mirakurun', 'mirakurun-file'].includes(dropDetectionMode);
const autoTsAnalysisEnabled = dropDetectionMode === 'file' || dropDetectionMode === 'mirakurun-file';
const autoTsMaxRecordings = Number.isInteger(config.autoTsMaxRecordings) && config.autoTsMaxRecordings >= 0
	? config.autoTsMaxRecordings : 0;
const mirakurunDropCheckIntervalTime = getMirakurunDropCheckIntervalTime();// 録画中drop監視間隔。0以下で無効
const reserveCheckIntervalTime = getReserveCheckIntervalTime();// 通常時の予約チェック間隔
const prepReserveCheckIntervalTime = getPrepReserveCheckIntervalTime();// 準備期間内の予約チェック間隔。通常間隔以上なら高速化なし
const recordedDurationProbeTimeoutMs = getRecordedDurationProbeTimeoutMs();// 録画済みTSのffprobe timeout
const BROADCAST_CLOCK_RESERVE_GUARD_MS = 10 * 60 * 1000;
const BROADCAST_CLOCK_TIMEOUT_MS = 60 * 1000;
const BROADCAST_CLOCK_WARNING_MS = 3000;
const BROADCAST_CLOCK_SAMPLES = 5;
const BROADCAST_CLOCK_PRIORITY = 0;
const BROADCAST_CLOCK_JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const BROADCAST_CLOCK_ENABLED = config.broadcastClockEnabled === true;
const BROADCAST_CLOCK_INTERVAL_HOURS = [ 3, 6, 12, 24 ].includes(Number(config.broadcastClockIntervalHours))
	? Number(config.broadcastClockIntervalHours)
	: 3;
const BROADCAST_CLOCK_GR_CHANNEL = typeof config.broadcastClockGrChannel === 'string' && config.broadcastClockGrChannel.trim() !== ''
	? config.broadcastClockGrChannel.trim()
	: null;
const BROADCAST_CLOCK_SLOT_HOURS = (() => {
	const hours = [];
	for (let hour = 2; hour < 24; hour += BROADCAST_CLOCK_INTERVAL_HOURS) hours.push(hour);
	return hours;
})();
const BROADCAST_CLOCK_SLOT_MINUTES = [ 40, 42, 44, 46, 48 ];


// 録画境界の準備猶予を取得する
// 未指定時は10秒、指定時は0〜60秒の範囲で使用する
function getHandoffPrepMillis() {
	const seconds = Number(config.handoffPrepSeconds);

	if (!Number.isFinite(seconds) || seconds < 0) {
		return 1000 * 10;
	}

	return Math.min(seconds, 60) * 1000;
}

// 録画開始前HDD起動秒数を取得する
// 0 / null / undefined / 空文字 / 数値不正は無効として扱う。
// 1以上の数値は秒単位で使用する。
function getRecordedStorageWakeupBeforeSec() {
	if (config.recordedStorageWakeupBeforeSec === null || typeof config.recordedStorageWakeupBeforeSec === 'undefined') {
		return 0;
	}

	const seconds = Number(config.recordedStorageWakeupBeforeSec);

	if (!Number.isFinite(seconds) || seconds <= 0) {
		return 0;
	}

	return Math.floor(seconds);
}


// 録画中drop監視間隔を取得する
// 未指定時は6秒、0以下は無効として扱う。
function getMirakurunDropCheckIntervalTime() {
	if (config.mirakurunDropCheckIntervalSec === null || typeof config.mirakurunDropCheckIntervalSec === 'undefined') {
		return 1000 * 6;
	}

	const seconds = Number(config.mirakurunDropCheckIntervalSec);

	if (!Number.isFinite(seconds) || seconds <= 0) {
		return 0;
	}

	return Math.max(1, Math.floor(seconds)) * 1000;
}

function getDropDetectionMode() {
	if (config.dropDetectionMode === null || typeof config.dropDetectionMode === 'undefined') {
		return 'mirakurun';
	}

	const mode = typeof config.dropDetectionMode === 'string' ? config.dropDetectionMode.trim().toLowerCase() : '';
	if (['mirakurun', 'off', 'file', 'mirakurun-file'].includes(mode)) return mode;

	operatorLog('WARNING: invalid dropDetectionMode=' + JSON.stringify(config.dropDetectionMode) +
		'; fallback to mirakurun');
	return 'mirakurun';
}

// 通常時の予約チェック間隔を取得する
// 未指定時は1秒、1秒未満は1秒に丸める。
function getReserveCheckIntervalTime() {
	if (config.operatorReserveCheckIntervalSec === null || typeof config.operatorReserveCheckIntervalSec === 'undefined') {
		return 1000;
	}

	const seconds = Number(config.operatorReserveCheckIntervalSec);

	if (!Number.isFinite(seconds) || seconds <= 0) {
		return 1000;
	}

	return Math.max(1, Math.floor(seconds)) * 1000;
}

// 準備期間内の予約チェック間隔を取得する
// 未指定時は1秒。0以下は高速化無効として通常間隔を使う。
function getPrepReserveCheckIntervalTime() {
	if (config.operatorPrepReserveCheckIntervalSec === null || typeof config.operatorPrepReserveCheckIntervalSec === 'undefined') {
		return 1000;
	}

	const seconds = Number(config.operatorPrepReserveCheckIntervalSec);

	if (!Number.isFinite(seconds) || seconds <= 0) {
		return reserveCheckIntervalTime;
	}

	return Math.max(1, Math.floor(seconds)) * 1000;
}

// ffprobeは録画完了・shutdownの必須経路に含めない。
// timeoutは通常時の補助情報取得を長時間残さないための上限で、未指定時は8秒。
function getRecordedDurationProbeTimeoutMs() {
	const timeoutMs = Number(config.recordedDurationProbeTimeoutMs);

	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return 8000;
	}

	return Math.min(Math.floor(timeoutMs), 0x7fffffff);
}

// root管理方式ではsupplementary groupsを初期化してから権限を降格する。
try {
	runtimePrivileges.dropPrivileges(process, config);
} catch (error) {
	console.error('[fatal] failed to drop privileges: ' + error.message);
	process.exit(1);
}

let runtimePaths;
try {
	runtimePaths = runtimePathsModule.resolveRuntimePaths(__dirname);
} catch (error) {
	console.error('[fatal] failed to prepare runtime directory: ' + error.message);
	process.exit(1);
}
const STORAGE_REFRESH_SOCKET = runtimePaths.storageRefreshSocket;
const RECORDED_THUMBNAIL_SOCKET = runtimePaths.recordedThumbnailSocket;

// Mirakurun Client
const mirakurunPath = mirakurunConnection.configureClient(mirakurun, config);

mirakurun.userAgent = `Chinachu/${pkg.version} (operator)`;
mirakurun.priority = recordingPriority;

notificationSettings.warnings.forEach(message => operatorLog('WARNING: ' + message));
if (storageThresholds.invalidCleanupKey) {
	operatorLog(`WARNING: ${storageThresholds.invalidCleanupKey} is invalid; using ${storageLow.formatStorageGB(storageLowSpaceThresholdMB)}.`);
}
if (storageThresholds.invalidWarningKey) {
	operatorLog(`WARNING: ${storageThresholds.invalidWarningKey} is invalid; capacity warning is disabled.`);
} else if (storageThresholds.legacyWarningDisabled) {
	operatorLog('WARNING: capacity warning is disabled by legacy storageLowSpaceWarningEnabled=false.');
} else if (storageLowSpaceWarningThresholdMB !== null && !storageLowSpaceWarningEnabled) {
	operatorLog(`WARNING: Capacity warning is disabled (${storageLow.formatStorageGB(storageLowSpaceWarningThresholdMB)} <= ${storageLow.formatStorageGB(storageLowSpaceThresholdMB)}).`);
}
if (typeof config.storageLowSpaceWarningIntervalMinutes !== 'undefined' && config.storageLowSpaceWarningIntervalMinutes !== storageLowSpaceWarningIntervalMinutes) {
	operatorLog('WARNING: storageLowSpaceWarningIntervalMinutes is invalid; using ' + storageLowSpaceWarningIntervalMinutes + ' minutes.');
}
if (typeof config.storageLowSpaceCriticalNotifyIntervalMinutes !== 'undefined' && config.storageLowSpaceCriticalNotifyIntervalMinutes !== storageLowSpaceCriticalNotifyIntervalMinutes) {
	operatorLog('WARNING: storageLowSpaceCriticalNotifyIntervalMinutes is invalid; using ' + storageLowSpaceCriticalNotifyIntervalMinutes + ' minutes.');
}
if (typeof storageLowSpaceConfiguredAction === 'undefined') {
	operatorLog('WARNING: storageLowSpaceAction is not configured; using stop.');
} else if (storageLowSpaceConfiguredAction === 'none') {
	operatorLog('WARNING: storageLowSpaceAction none is deprecated; using stop without rewriting config.json.');
} else if (!['stop-new', 'stop', 'remove'].includes(storageLowSpaceConfiguredAction)) {
	operatorLog('WARNING: Unknown storageLowSpaceAction `' + storageLowSpaceConfiguredAction + '`; using stop.');
}

// 初回起動や clean 環境向けに、不足している台帳JSONだけを作成する
reservationStore.ensureArrayFile(RESERVES_DATA_FILE);
ensureJsonArrayFile(RESERVES2_DATA_FILE);
ensureJsonArrayFile(RECORDING_DATA_FILE);
ensureJsonArrayFile(RECORDED_DATA_FILE);
ensureJsonArrayFile(MATCH_DATA_FILE);

try {
	const matchV2Startup = matchV2.runV2Fix({
		matchFile: MATCH_DATA_FILE,
		backupFile: MATCH_DATA_FILE + '.v1-backup',
		reservationStore,
		legacyOnly: true,
		reuseMatchingBackup: true
	});
	operatorLog('MATCH V2FIX: ' + (matchV2Startup.changed ?
		'converted=' + matchV2Startup.converted + ' total=' + matchV2Startup.total + ' backup=' + matchV2Startup.backupFile :
		'skipped; all entries are already v2'));
} catch (error) {
	console.error('[fatal] match v2 startup conversion failed: ' + error.message);
	process.exit(1);
}

// Keep started recordings until their history transaction has committed. A
// previous process may have exited while waiting for the recorded ledger lock.
try {
	recording = reservationStore.readArray(RECORDING_DATA_FILE);
} catch (error) {
	console.error('[fatal] recording recovery data cannot be read: ' + error.message);
	process.exit(1);
}

// 保存先ディレクトリが存在しない場合には作成
if (!fs.existsSync(config.recordedDir)) {
	const defaultDestination = storageHealth.findDestination(config, null);
	const defaultHealth = defaultDestination && storageHealth.inspectDestination(defaultDestination, {
		warningEnabled: storageLowSpaceWarningEnabled,
		warningThresholdMB: storageLowSpaceWarningThresholdMB,
		cleanupThresholdMB: storageLowSpaceThresholdMB,
		checkCapacity: false
	});
	if (!defaultDestination || !defaultDestination.protected || (defaultHealth && defaultHealth.canCreate)) {
		operatorLog('MKDIR: ' + config.recordedDir);
		fs.mkdirSync(config.recordedDir, { recursive: true });
	} else {
		operatorLog('WARNING: MKDIR blocked by Storage Health: ' + config.recordedDir + ' (' + defaultHealth.status + ')');
	}
}

let clock = Date.now();
let scheduler = null;
let schedulerStartedAt = 0;
let scheduled = 0;
const storageMonitor = new StorageMonitor({
	inspect: storageHealth.inspectDestination,
	checkIntervalMs: 20000,
	inspectOptions: {
		warningEnabled: storageLowSpaceWarningEnabled,
		warningThresholdMB: storageLowSpaceWarningThresholdMB,
		cleanupThresholdMB: storageLowSpaceThresholdMB
	}
});
let storageCleanupState = {};
let storageLastPersistedRevision = -1;
let storageDisplaySnapshots = loadStorageDisplaySnapshots();
const runManualStorageRefresh = storageManualRefresh.createSingleFlight(handleManualStorageRefresh);
let storageRefreshServer = null;
let recordedThumbnailServer = null;
let recordedFolderApply = null;
function isFolderOrganizing() { return recordedFolderApply?.isBusy() === true; }
function isSeriesRenaming() { return isFolderOrganizing() && recordedFolderApply.get()?.action === 'rename'; }
function folderPendingId() {
	try { return require('./lib/recorded-folder-maintenance').pendingId(__dirname); }
	catch (error) { operatorLog('WARNING: folder organize recovery record: ' + error.message); return '*'; }
}

let recordingChecked = 0;
const handoffEndLackUsed = new Set();
// チューナーの引き継ぎ（arrangeHandoff）を待っている予約のID
const handoffHeld = new Set();
// Programmes not started because they would not fit: ID -> the capacity last seen, what was missing, and what was freed since.
const storageRefused = new Map();
let storageRefusals = [];
const storageShortages = new Map();
const readStorageRates = storageForecast.createRateReader(() => bitrateStats.readState(fs, BITRATE_STATS_FILE).channels);
// 最後に取れたチューナーの一覧。次の切り替わりで一覧が取れないときに使う。
let handoffSurvey = null;
// 録画先が使えず、まだ録画を始められない予約のID。この番組のためには前の番組を終えない。
let handoffBlocked = new Set();
let handoffSurveyTriedAt = 0;
let handoffSurveying = false;
let recordedStorageWakeupHistory = {};
let mirakurunDropChecked = 0;
let mirakurunDropChecking = false;
let mirakurunDropSnapshots = {};
let reserveCheckTimer = null;
let operatorInterval = null;
let periodicPreflightPending = false;
let shutdownStarted = false;
let broadcastClockTimer = null;
let broadcastClockProcess = null;
let broadcastClockChecking = false;
let broadcastClockState = null;
let broadcastClockStateWritable = true;
const activeRecordingOutputs = new Set();
const activeDurationProbes = new Set();
const activeDurationProbeJobs = new Map();
const durationProbeQueue = [];
const recordedCommandQueue = [];
let recordedCommandRunning = false;
let recordedCommandsInFlight = 0;
let recordedCommandTimer = null;
let recordedLedgerWrites = Promise.resolve();
let pendingRecordedLedgerWrites = 0;
// The ledger as the last queued transaction left it, and whether a watcher update was
// skipped while writes were pending. Only a skipped update needs the ledger read again.
let recordedLedgerLatest = null;
let recordedLedgerLatestStamp = null;
let recordedLedgerMissed = false;
// The file `recorded` was read from or written to. Null while its rows differ from that file.
let recordedStamp = null;
const failedRecordingSaves = new Set();
let lastRecordingTransitionAt = 0;
let importWasBlocked = false;
let recordedMaintenance = null;
const postProcessingHold = require('./lib/postprocess-hold').createPostProcessingHold({
	file: POSTPROCESS_HOLD_FILE, log: message => operatorLog(message)
});
// Running work finishes; queued work waits without aging and resumes on release.
function setPostProcessingHold(held) {
	const heldMs = postProcessingHold.set(held);
	if (!held) {
		for (const job of durationProbeQueue) job.queuedAt += heldMs;
		recordedThumbnailGenerator.shiftQueued(heldMs);
		recordedFolderApply.resume();
		wakePostProcessing();
		recordedThumbnailGenerator.resume();
	}
	return postProcessingHold.status();
}
let autoPostProcessingReviewTimer = null;
let lastAutomaticPostProcessing = 'ts';
// Dashboard-only, bounded in-memory history; never writes to recording ledgers.
const recentPostProcessing = [];
const thumbnailProcessingStarts = new Map();
function rememberPostProcessing(type, title, status, startedAt, id = null, detail = '') {
	const finishedAt = Date.now();
	recentPostProcessing.unshift({ type, title: String(title || ''), status,
		startedAt: Number(startedAt) || finishedAt, finishedAt,
		durationMs: Math.max(0, finishedAt - (Number(startedAt) || finishedAt)),
		id: id === null ? null : String(id), detail: String(detail || '') });
	recentPostProcessing.length = Math.min(recentPostProcessing.length, 20);
}
function recordedTitleForId(id) {
	const row = recorded.find(item => item && String(item.id) === String(id));
	return row && (row.title || row.fullTitle) || String(id);
}
function recordedForPath(filePath) {
	return recorded.find(item => item && item.recorded === filePath) || null;
}
const libraryThumbnails = require('./lib/library-media').createMp4Thumbnails(__dirname, config, { log: operatorLog });
const recordedThumbnailGenerator = recordedThumbnail.createGenerator({
	outputDir: RECORDED_THUMBNAIL_DIR,
	log: operatorLog,
	timeoutMs: 30000,
	maxPending: 64,
	maxQueueAgeMs: 10 * 60 * 1000,
	probe: filePath => new Promise(resolve => startDurationProbe({ filePath, queuedAt: Date.now(), maintenance: true,
		callback: duration => resolve(duration) })),
	isHeld: () => postProcessingHold.held(),
	getRunDelay: job => {
		if (isFolderOrganizing()) return Infinity;
		if (recordedMaintenance && recordedMaintenance.isBusy() && !recordedMaintenance.currentThumbnail(job)) return Infinity;
		if (shutdownStarted || matchLedgerProcess || activeDurationProbes.size !== 0 ||
			pendingRecordedLedgerWrites !== 0) return Infinity;
		if (recordedMaintenance && recordedMaintenance.currentThumbnail(job)) return postProcessingDelay();
		// Only an explicitly requested maintenance thumbnail (above) runs during a hold.
		if (postProcessingHold.held()) return Infinity;
		const nextProbeAt = durationProbeQueue.find(probe => !probe.importId)?.queuedAt ?? Infinity;
		const nextMatchAt = matchLedgerUpdateReason && scheduler === null ? matchLedgerPendingAt : Infinity;
		if (job.requestedAt >= Math.min(nextProbeAt, nextMatchAt)) return Infinity;
		return postProcessingDelay();
	},
	onIdle: () => wakePostProcessing(),
	onStatus: (id, state) => {
		if (recordedMaintenance) recordedMaintenance.thumbnailStatus(id, state);
		const key = String(id);
		if (state.status === 'processing') thumbnailProcessingStarts.set(key, Date.now());
		else if (thumbnailProcessingStarts.has(key) && ['complete', 'failed'].includes(state.status)) {
			rememberPostProcessing('thumbnail', recordedTitleForId(id), state.status === 'complete' ? 'complete' : 'failed',
				thumbnailProcessingStarts.get(key), key, state.reason || '');
			thumbnailProcessingStarts.delete(key);
		} else if (state.status === 'source-missing') thumbnailProcessingStarts.delete(key);
	}
});
recordedMaintenance = recordedMaintenanceModule.createMaintenance({
	readRecorded: heldRecorded,
	root: __dirname, config, thumbnail: recordedThumbnailGenerator, libraryThumbnails,
	autoEnabled: autoTsAnalysisEnabled,
	getThumbnailSummary: getAutoThumbnailSummary,
	thumbnailAllowed: () => postProcessingDelay() === 0,
	getAutoSummary: remainingIds => recordedAutoAnalysis.summarize(recorded, Date.now(), undefined, remainingIds, goneRecordings()),
	autoAllowed: () => autoTsAnalysisEnabled && postProcessingDelay() === 0 &&
		Math.max(activeRecordingOutputs.size,
			recordedAutoAnalysis.peakRecordings(recording, reserves, isRecordedForReserve)) <= autoTsMaxRecordings,
	autoWaitReason: () => {
		if (postProcessingDelay() > 0) return 'recording-transition';
		if (recordedAutoAnalysis.peakRecordings(recording, reserves, isRecordedForReserve) > autoTsMaxRecordings) return 'recording-limit';
		return recordedAutoAnalysis.summarize(recorded, Date.now(), undefined, undefined, goneRecordings()).counts.remaining > 0 ? 'idle' : 'complete';
	},
	log: operatorLog,
	// One entry for a request covering many recordings; the WUI announces it as the user's own work.
	onBatchCompleted: batch => {
		rememberPostProcessing(batch.kind, 'まとめて依頼', batch.failed ? 'failed' : 'complete', batch.startedAt || batch.queuedAt, null,
			[['完了', batch.complete], ['失敗', batch.failed]].filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}件`).join('・'));
		recentPostProcessing[0].batch = true;
	},
	onCompleted: event => rememberPostProcessing('ts', event.title || recordedTitleForId(event.id),
		event.status, event.startedAt, event.id, event.mode === 'manual' ? '手動解析' : '自動解析'),
	canStart: () => !shutdownStarted && !isFolderOrganizing() && !matchLedgerProcess && activeDurationProbes.size === 0 &&
		pendingRecordedLedgerWrites === 0 && !recordedThumbnailGenerator.getState().active,
	isHeld: () => postProcessingHold.held(),
	wake: delay => { wakePostProcessing(delay); completeOperatorShutdown(); },
	importDelay: () => postProcessingDelay(),
	importBlocked: importRecordingBlocked,
	importCanCommit: () => !shutdownStarted && scheduler === null && postProcessingDelay() === 0 && !pendingRecordedLedgerWrites &&
		!matchLedgerUpdateReason && !durationProbeQueue.some(job => !job.importId) &&
		!recordedThumbnailGenerator.getState().pending && !Number.isFinite(recordedMaintenance.nextRequestedAt()),
	scheduleImportMatch: () => scheduleMatchLedgerUpdate('TS import'),
	onTaskCompleted: rememberPostProcessing,
	titleForId: recordedTitleForId,
	queueImportProbe,
	cancelImportProbe,
	// Only told from rows that are still those of the file; null leaves the queue as it is.
	recordedExists: () => {
		const rows = heldRecorded();
		if (!rows) return null;
		const ids = new Set(rows.map(row => row?.id));
		return id => ids.has(id);
	},
	importDurationKnown: id => recorded.some(row => row?.id === id && row.recordedDurationSeconds > 0),
	delay: ts => {
		if (shutdownStarted) return Infinity;
		return ts ? 0 : postProcessingDelay();
	},
	waitReason(ts) {
		if (shutdownStarted) return null;
		if (this.delay(ts) > 0) return 'recording-transition';
		if (recordedMaintenance.isBusy() || matchLedgerProcess || activeDurationProbes.size ||
			pendingRecordedLedgerWrites || recordedThumbnailGenerator.getState().active) return 'post-processing';
		return null;
	},
	probe: filePath => new Promise(resolve => startDurationProbe({ filePath, queuedAt: Date.now(), maintenance: true, broadcastTime: true,
		callback: (duration, _queuedAt, _reason, broadcastTime) => resolve({ duration, broadcastTime }) })),
	onChanged: () => { if (pendingRecordedLedgerWrites !== 0) return; try {
		reloadRecorded();
	} catch (error) {
		operatorLog('WARNING: maintenance ledger reload failed: ' + error.message);
	} }
});

recordedFolderApply = require('./lib/recorded-folder-jobs').createJobs({
	root: __dirname, compact: true,
	renameBlocked: () => postProcessingHold.held() || importRecordingBlocked(),
	canStart: action => {
		if (shutdownStarted || recordedMaintenance.isBusy() || (recordedThumbnailGenerator.getState().active || recordedThumbnailGenerator.getState().pending) ||
			durationProbeQueue.length || activeDurationProbes.size || importProbeVerifying || pendingRecordedLedgerWrites || matchLedgerProcess ||
			Number.isFinite(recordedMaintenance.nextRequestedAt())) {
			throw ipcRequestError('postprocessing_busy', 409, '録画後処理・録画保守の処理中です。完了後に再実行してください。');
		}
		if (recordedCommandsInFlight || recordedCommandQueue.length) {
			throw ipcRequestError('recorded_command_busy', 409, '録画後コマンドの完了後に再実行してください。');
		}
	},
	onDone: job => {
		if (job.status !== 'cancelled') {
			const counts = fileOrganizeCounts(job);
			// The job view drops results (compact); keep the one-line counts on the job.
			job.counts = counts.text;
			rememberPostProcessing(fileOrganizeType(job), fileOrganizeTitle(job), counts.failed || job.error ? 'failed' : counts.held ? 'held' : 'complete',
				job.startedAt, null, [counts.text, job.error?.message].filter(Boolean).join('・'));
		}
		try { reloadRecorded(); }
		catch (error) { operatorLog('WARNING: folder organize ledger reload failed: ' + error.message); }
		wakePostProcessing();
		wakeRecordedCommandQueue();
		if (shutdownStarted) completeOperatorShutdown();
	}
});

// EPG由来のscheduler要求だけをsingle pendingへ集約する。
// periodic schedulerはpreflightがdirtyの場合のみstartScheduler()を要求する。
const schedulerStateStore = new schedulerState.SchedulerStateStore(SCHEDULER_STATE_FILE, {
	legacyFilePath: LEGACY_SCHEDULER_STATE_FILE
});
const schedulerRequest = operatorSchedulerRequest.createSchedulerRequest({
	isSchedulerRunning: () => scheduler !== null,
	getSchedulerStartedAt: () => schedulerStartedAt,
	startScheduler: startScheduler,
	isShuttingDown: () => shutdownStarted,
	log: operatorLog,
	stateStore: schedulerStateStore
});

async function fetchMirakurunJobs() {
	const response = await mirakurun.call('getJobs');
	return response && Object.prototype.hasOwnProperty.call(response, 'body') ? response.body : response;
}

const schedulerPreflight = new operatorSchedulerPreflight.OperatorSchedulerPreflight({
	worker: true,
	stateStore: schedulerStateStore,
	fetchJobs: fetchMirakurunJobs,
	fetchServices: () => mirakurun.getServices(),
	fetchTuners: () => mirakurun.getTuners(),
	paths: {
		state: SCHEDULER_STATE_FILE,
		rules: RULES_FILE,
		config: CONFIG_FILE,
		schedule: SCHEDULE_DATA_FILE,
		reserves: RESERVES_DATA_FILE,
		reserves2: RESERVES2_DATA_FILE,
		recorded: RECORDED_DATA_FILE
	}
});
const shadowPeriodicScheduler = new operatorSchedulerPreflight.ShadowPeriodicScheduler({
	preflight: schedulerPreflight,
	startScheduler: startScheduler,
	isShuttingDown: () => shutdownStarted,
	log: operatorLog
});

const epgJobWatcher = mirakurunEpgJobWatch.createWatcher({
	client: mirakurun,
	fetchJobs: fetchMirakurunJobs,
	log: operatorLog,
	onCycleSettled: (parentId, summary) => schedulerRequest.requestEpgCycle(parentId, summary)
});
epgJobWatcher.start();

const epgJobReconciler = mirakurunEpgReconcile.createReconciler({
	fetchJobs: fetchMirakurunJobs,
	requestCycle: (parentId, summary, metadata) => schedulerRequest.requestEpgCycle(parentId, summary, metadata),
	log: operatorLog
});
epgJobReconciler.start();


// メインループ
// 1秒ごとに確認する。間隔が長いと、その分だけ録画の準備を始めるのが遅れる。
// 設定で通常の間隔を延ばしたときも、録画準備期間に入っている予約がある間は1秒程度で確認する。
// prepRecord() の判定は従来どおり reservesChecker() 側で行う。
function reserveCheckLoop() {
	if (shutdownStarted) {
		return;
	}

	clock = Date.now();
	abortBroadcastClockObservationIfNeeded();

	wakeReservedRecordedStorage();
	checkRepeatSkips();
	checkHandoff();

	for (let i = 0, l = reserves.length; i < l; i++) {
		reservesChecker(reserves[i]);
	}

	scheduleReserveCheckLoop();
}

function scheduleReserveCheckLoop() {
	const interval = getCurrentReserveCheckIntervalTime();

	reserveCheckTimer = setTimeout(reserveCheckLoop, interval);
}

function getCurrentReserveCheckIntervalTime() {
	if (prepReserveCheckIntervalTime < reserveCheckIntervalTime && hasPrepReserveCheckTarget()) {
		return prepReserveCheckIntervalTime;
	}

	return reserveCheckIntervalTime;
}

function hasPrepReserveCheckTarget() {
	for (let i = 0, l = reserves.length; i < l; i++) {
		const program = reserves[i];

		if (!program) {
			continue;
		}

		if (program.isSkip) {
			continue;
		}

		if (clock > program.end) {
			continue;
		}

		// 録画済みの確認は録画済み台帳を全件たどるため、時刻で絞ってから行う。
		if (!(program.start - clock < prepTime)) {
			continue;
		}

		if (isRecordedForReserve(program)) {
			continue;
		}

		// 番組開始前の準備期間中は、prepRecord() 済みかどうかに関係なく高速側を維持する。
		if (clock <= program.start) {
			return true;
		}

		// 番組開始後にまだ録画中扱いでない場合は、失敗後の再準備を拾いやすくする。
		if (isRecording(program) === false) {
			return true;
		}
	}

	return false;
}

// Start checking reservations after recovering the previous recording state.

// 裏ループ
operatorInterval = setInterval(() => {

	if ((scheduler === null) && (clock - scheduled > schedulerIntervalTime)) {
		if (scheduled === 0) {
			if (startScheduler()) {
				scheduled = clock;
			}
		} else {
			startPeriodicSchedulerWithPreflight();
		}
	}

	checkActiveRecordingStorage();
	stopAutoIfRecordingLimitExceeded();

	if (clock - recordingChecked > 1000 * 30) {
		recordingStaleChecker();
		recordingChecked = clock;
	}

	if (mirakurunDropDetectionEnabled && mirakurunDropCheckIntervalTime > 0 &&
		clock - mirakurunDropChecked > mirakurunDropCheckIntervalTime) {
		mirakurunDropChecker();
		mirakurunDropChecked = clock;
	}
}, 1000 * 6);

function startPeriodicSchedulerWithPreflight() {
	if (periodicPreflightPending || shutdownStarted) {
		return;
	}
	periodicPreflightPending = true;
	shadowPeriodicScheduler.request().then(outcome => {
		if (outcome && (outcome.started || (outcome.result && outcome.result.dirty === false))) {
			scheduled = clock;
		}
	}).finally(() => {
		periodicPreflightPending = false;
	});
}

// 録画済みのため自動でスキップする番組を、始まる前にもう一度確かめる。
// 手元の録画がなくなっていれば（容量不足での削除など）、スキップを取り消して録画する。
const REPEAT_SKIP_CHECK_MS = 2 * 60 * 1000;
const repeatSkipChecks = new Map();
function checkRepeatSkips() {
	for (const id of repeatSkipChecks.keys()) {
		if (!reserves.some(program => program?.id === id && program.end >= clock)) repeatSkipChecks.delete(id);
	}
	for (const program of reserves) {
		if (!repeatRecording.isAutoSkipped(program) || clock > program.end || !(program.start - clock < REPEAT_SKIP_CHECK_MS)) continue;
		if (clock - (repeatSkipChecks.get(program.id) || 0) < 30 * 1000) continue;
		repeatSkipChecks.set(program.id, clock);
		const row = repeatRecording.stillHeld(program, recorded);
		(row ? fs.promises.access(path.resolve(__dirname, row.recorded)) : Promise.reject(new Error('not held')))
			.catch(() => releaseRepeatSkip(program))
			.catch(error => operatorLog('WARNING: REPEAT SKIP release failed: ' + error.message));
	}
}

function releaseRepeatSkip(program) {
	return reservationStore.withLockAsync(RESERVES_DATA_FILE, () => {
		const latest = reservationStore.readArray(RESERVES_DATA_FILE);
		const target = latest.find(item => item?.id === program.id);
		if (!repeatRecording.isAutoSkipped(target)) return;
		delete target.isSkip;
		delete target.repeatSkip;
		reservationStore.writeArrayAtomic(RESERVES_DATA_FILE, latest);
		reserves = latest;
		operatorLog('REPEAT SKIP: the recording is gone, recording this one: ' + printProgram(program));
	});
}

// 予約時間チェック
function reservesChecker(program) {

	// スキップする
	if (program.isSkip || program._operatorNg || program._operatorAbort || handoffHeld.has(program.id)) {
		return;
	}

	// 予約時間超過
	if (clock > program.end) {
		return;
	}

	// 予約準備時間外。録画済みの確認は台帳を全件たどるため、この後に行う。
	if (!(program.start - clock < prepTime)) {
		return;
	}

	// すでに録画済みとして確定した番組は、同一放送時間内で再準備しない。
	// 手動中止や LACK は短縮録画済みとして recorded.json に残すため、
	// ここで再 PREPARE / 再 RECORD を防ぐ。
	if (isRecordedForReserve(program)) {
		return;
	}

	if (isRecording(program) === false) {
		prepRecord(program);
	}
}

// これから始まる番組のチューナーが足りるかを見て、足りなければ前の番組を終える。
// 準備時間（prepTime）に入ったときに決める。決めるときにチューナーの一覧が取れなければ、
// 少し前に取っておいた一覧で判断する。それも古ければ、Mirakurunが不足と返してから判断する。
const HANDOFF_SURVEY_MS = 5000;
// 取っておいた一覧で判断してよい古さの上限。これより古いと、視聴などの利用状況が変わっていることがある。
const HANDOFF_SURVEY_MAX_AGE_MS = 15000;
// 切り替わりでは終了と開始が続くので、落ち着いてからまとめて1回取る。取れなければ同じ間隔で取り直す。
const HANDOFF_SETTLE_MS = 10000;
// 空いたことや割り当てを確かめる時間の上限。過ぎたら残りの番組をそのまま要求する。
const HANDOFF_ARRANGE_MS = 3000;
// 競合した番組が、優先保護の番組に先を譲って待つ時間の上限（保護側の開始から）。
const HANDOFF_YIELD_MS = 5000;
// 要求してから映像が届くまでを見る時間の上限。過ぎたら「届かなかった」とログに残してやめる。
const TUNER_READY_LIMIT_MS = 20000;
// 録画結果の保存を、次の録画の映像が届くまで待たせる時間の上限（要求してから）。
const HANDOFF_SAVE_HOLD_MS = 3000;

function findHandoffPrograms(limitMs) {
	return reserves.filter(program => program && !program.isSkip && !program._operatorNg && !program._operatorAbort &&
		program.start > clock && program.start - clock < limitMs && !storageRefused.has(program.id) && !isRecordedForReserve(program));
}

function planTunerHandoff(tuners, limitMs, closed) {
	return tunerHandoff.planHandoff({
		// チューナーを取れた要求は、もう数えない。
		programs: findHandoffPrograms(limitMs).filter(program => !handoffBlocked.has(program.id) && !tunerHandoff.findTuner(tuners, program)),
		recording, reserves, tuners, closed, now: clock, prepTime: limitMs,
		priorityOf: getRecordingPriority,
		isProtected: boundaryOverride, mayEnd: mayHandoffEndEarly
	});
}

// 要求してから映像が届くまでの時間をログに残す。Mirakurunは番組が始まるまで映像を渡さないので、
// RECORDの時刻では分からない。待っている間も数えているパケットを、チューナーの一覧で見る。
const tunerWaits = new Map();
let tunerWaitRunning = false;

const hasStarted = item => item.program.operatorRecordingStart >= item.requestedAt;

async function logTunerReady(program) {
	tunerWaits.set(program.id, { program, requestedAt: Date.now() });
	if (tunerWaitRunning) return;
	tunerWaitRunning = true;
	try {
		while (tunerWaits.size && !shutdownStarted) {
			await wait(200);
			const result = await getMirakurunJson('/tuners', 1000);
			const now = Date.now();
			for (const [id, item] of tunerWaits) {
				const seconds = ((now - item.requestedAt) / 1000).toFixed(1);
				const tuner = result.ok && Array.isArray(result.data) ? tunerHandoff.findTuner(result.data, item.program) : null;
				if (tuner && tunerHandoff.isReceiving(tuner, item.program)) {
					operatorLog('TUNER READY: ' + tuner.name + ' ' + seconds + ' seconds after request' +
						(tuner.users.length > 1 ? ' (shared)' : '') + ': ' + printProgram(item.program));
				} else if (now - item.requestedAt < TUNER_READY_LIMIT_MS && isRecording(item.program) && !hasStarted(item)) {
					continue;
				} else if (!hasStarted(item)) {
					operatorLog('TUNER READY: not seen in ' + seconds + ' seconds: ' + printProgram(item.program));
				}
				if (tunerWaits.get(id) === item) tunerWaits.delete(id);
			}
		}
	} finally {
		tunerWaitRunning = false;
	}
}

// 録画結果の台帳は大きく、保存の間はOperatorのほかの処理が止まる。録画を終えて次を要求するまでの間に
// 保存が入ると要求が遅れるので、次の録画が動き出してから保存する。復旧用の控えは先に書いてある。
const handoffRequesting = new Set();

async function waitForHandoffRequests() {
	while (!shutdownStarted && (handoffRequesting.size ||
		[...tunerWaits.values()].some(item => !hasStarted(item) && Date.now() - item.requestedAt < HANDOFF_SAVE_HOLD_MS))) await wait(50);
}

async function getHandoffTuners() {
	const result = await getMirakurunJson('/tuners', 1000);
	clock = Date.now();
	return result.ok && Array.isArray(result.data) ? result.data : null;
}

function checkHandoff() {
	if (prepTime <= 0) return;
	const programs = findHandoffPrograms(prepTime + HANDOFF_SURVEY_MS).filter(program => !isRecording(program) && !handoffHeld.has(program.id));
	// Decided before a tuner is freed, so that no recording is cut for one that will not start.
	const near = programs.filter(program => program.start - clock < prepTime);
	handoffBlocked = new Set(near.filter(program => !ensureRecordingDestinationHealthy(program, true)).map(program => program.id));
	const due = near.filter(program => !handoffBlocked.has(program.id) && hasStorageRoom(program));
	if (due.length) {
		due.forEach(program => { handoffHeld.add(program.id); handoffRequesting.add(program.id); });
		arrangeHandoff(due.map(program => program.id)).catch(error => {
			operatorLog('WARNING: tuner handoff failed: ' + error.message);
		}).finally(() => {
			due.forEach(program => { handoffHeld.delete(program.id); handoffRequesting.delete(program.id); });
			if (shutdownStarted) return;
			clock = Date.now();
			due.forEach(program => startHandoffProgram(program.id));
		});
		return;
	}

	const now = Date.now();
	const surveyedAt = handoffSurvey ? handoffSurvey.at : 0;
	const upcoming = programs.length > 0 && now - surveyedAt >= HANDOFF_SURVEY_MS * 2;
	const settled = lastRecordingTransitionAt > 0 && surveyedAt < lastRecordingTransitionAt + HANDOFF_SETTLE_MS &&
		now - lastRecordingTransitionAt >= HANDOFF_SETTLE_MS && now - handoffSurveyTriedAt >= HANDOFF_SETTLE_MS;
	if (handoffSurveying || !(upcoming || settled)) return;
	handoffSurveying = true;
	handoffSurveyTriedAt = now;
	getHandoffTuners().then(tuners => {
		if (shutdownStarted || !tuners) return;
		handoffSurvey = { at: Date.now(), tuners };
		if (!upcoming) return;
		planTunerHandoff(tuners, prepTime + HANDOFF_SURVEY_MS, []).closings.forEach(closing => {
			operatorLog('HANDOFF PLAN: tuner shortage expected: ' + closing.recordings.map(printProgram).join(', ') + ' -> ' + printProgram(closing.next));
		});
	}).catch(error => operatorLog('WARNING: tuner handoff survey failed: ' + error.message)).finally(() => {
		handoffSurveying = false;
	});
}

// 予約は待っている間に読み直されることがあるので、IDで今の予約を引き直す。
function startHandoffProgram(id) {
	handoffHeld.delete(id);
	const program = reserves.find(item => item.id === id);
	if (program) reservesChecker(program);
}

async function arrangeHandoff(ids) {
	const deadline = Date.now() + HANDOFF_ARRANGE_MS;
	let tuners = await getHandoffTuners();
	if (!tuners && handoffSurvey && Date.now() - handoffSurvey.at <= HANDOFF_SURVEY_MAX_AGE_MS) {
		tuners = handoffSurvey.tuners;
		operatorLog('HANDOFF: tuner list unavailable, use the list from ' + Math.round((Date.now() - handoffSurvey.at) / 1000) + ' seconds ago');
	}
	// 使える一覧がなければ、Mirakurunが不足と返してから判断する（prepRecord）。
	if (!tuners || shutdownStarted) return;

	// 1件終えるごとに、まだ足りないかを確かめる。
	const closed = [];
	let endedAt = 0;
	let plan = planTunerHandoff(tuners, prepTime, closed);
	while (plan.closings.length && !shutdownStarted) {
		const { recordings, next } = plan.closings[0];
		endedAt = endedAt || Date.now();
		recordings.forEach(program => {
			closed.push(program);
			finishRecordingForEndLack(program, next);
		});
		// Mirakurunの返事を待って判断する側で、もう1本終えないようにする。
		handoffEndLackUsed.add(next.id);
		if (Date.now() < deadline) tuners = await getHandoffTuners() || tuners;
		plan = planTunerHandoff(tuners, prepTime, closed);
	}
	while (closed.some(program => tunerHandoff.findTuner(tuners, program)) && Date.now() < deadline && !shutdownStarted) {
		await wait(100);
		const latest = await getHandoffTuners();
		// 一覧で確かめられなければ、空き待ちはMirakurunに任せて要求する。
		if (!latest) break;
		tuners = latest;
	}

	// 優先保護の番組がまだ空きを待つなら、競合した番組は後に回す。先に要求すると、
	// 同じチャンネルの続きとして入ったり、空いたチューナーを先に取ったりするため。
	const waiting = plan.unassigned.flat().filter(boundaryOverride);
	const yieldsTo = program => program.isConflict && !boundaryOverride(program) ?
		waiting.filter(item => item.channel.type === program.channel.type && item.start <= program.start) : [];
	const yielding = findHandoffPrograms(prepTime).filter(program => ids.includes(program.id) && yieldsTo(program).length);

	// 空いているチューナーは要求した順に割り当てられるので、取り合いになるときは1件ずつ確かめる。
	for (const programs of plan.order) {
		if (shutdownStarted) return;
		clock = Date.now();
		const requested = programs.filter(program => ids.includes(program.id) && !yielding.some(item => item.id === program.id));
		if (requested.length && endedAt) {
			operatorLog('HANDOFF REQUEST: ' + ((Date.now() - endedAt) / 1000).toFixed(1) + ' seconds after the first of ' +
				closed.length + ' recording(s) was ended: ' + requested.map(printProgram).join(', '));
		}
		requested.forEach(program => startHandoffProgram(program.id));
		if (!requested.length || !plan.tight || programs === plan.order.at(-1)) continue;
		while (Date.now() < deadline && !shutdownStarted) {
			await wait(50);
			const latest = await getHandoffTuners();
			if (!latest || programs.some(program => tunerHandoff.findTuner(latest, program))) break;
			if (plan.unassigned.includes(programs)) break;
		}
	}

	ids.forEach(id => handoffRequesting.delete(id));

	await Promise.all(yielding.map(async program => {
		const stillWaits = item => Date.now() < item.start + HANDOFF_YIELD_MS &&
			reserves.some(reserve => reserve.id === item.id && !reserve.isSkip) && !tunerHandoff.findTuner(tuners, item);
		while (!shutdownStarted && yieldsTo(program).some(stillWaits)) {
			await wait(500);
			tuners = await getHandoffTuners() || tuners;
		}
		if (shutdownStarted) return;
		clock = Date.now();
		startHandoffProgram(program.id);
	}));
}

// 録画中か
function isRecording(program) {

	for (let i = 0, l = recording.length; i < l; i++) {
		if (recording[i].id === program.id) {
			return true;
		}
	}

	return false;
}

// 録画したか
function isRecorded(program) {

	for (let i = 0, l = recorded.length; i < l; i++) {
		if (recorded[i].id === program.id && clock < recorded[i].end) {
			return true;
		}
	}

	return false;
}

// graceful shutdown で中断し、有効な予約が残る録画開始済み番組を再開対象にする。
// isRecorded() の通常の終端判定は変更せず、その前段で限定的に使用する。
function getResumableInterruptedRecording(program) {
	if (!program || clock > program.end) {
		return null;
	}

	for (let i = 0, l = recorded.length; i < l; i++) {
		const interrupted = recorded[i];

		if (!interrupted ||
			interrupted.id !== program.id ||
			(interrupted.isManualReserved === true) !== (program.isManualReserved === true) ||
			interrupted.operatorResumePending !== true ||
			interrupted.operatorAbort === true ||
			interrupted.operatorEndLack === true ||
			typeof interrupted.recorded !== 'string' ||
			interrupted.recorded.trim() === '') {
			continue;
		}

		return interrupted;
	}

	return null;
}

function isRecordedForReserve(program) {
	return isRecorded(program) && getResumableInterruptedRecording(program) === null;
}

function inheritInterruptedRecording(program, interrupted) {
	if (!program || !interrupted) {
		return;
	}

	program.operatorResumePending = true;
	program.operatorInterruptedAt = interrupted.operatorInterruptedAt;
	program.operatorInterruptionCount = Number(interrupted.operatorInterruptionCount) || 1;

	if (interrupted.operatorResumedAt) {
		program.operatorResumedAt = interrupted.operatorResumedAt;
	}
	if (interrupted._operatorFilenamePrefixApplied === true) {
		program._operatorFilenamePrefixApplied = true;
	}

	Object.defineProperty(program, '_operatorResumeRecordedPath', {
		enumerable: false,
		configurable: true,
		value: interrupted.recorded
	});
}

function markRecordingInterruptedForResume(program) {
	const interruptedAt = Date.now();

	if (!program ||
		program._operatorNg ||
		program._operatorAbort ||
		program._operatorEndLack ||
		program.operatorAbort === true ||
		program.operatorEndLack === true ||
		interruptedAt >= program.end ||
		(program.isManualReserved === true && !reserves.some(reserve =>
			reserve && reserve.id === program.id && reserve.isManualReserved === true && interruptedAt < reserve.end))) {
		return false;
	}

	program.operatorResumePending = true;
	program.operatorInterruptedAt = interruptedAt;
	program.operatorInterruptionCount = (Number(program.operatorInterruptionCount) || 0) + 1;
	return true;
}

// 同一番組を異なる保存先へ録画した場合の旧録画IDを一意にする。
// 最初の衝突では従来互換の <program id>-<start base36> を維持し、
// そのIDも使用済みの場合だけ -2, -3, ... を付ける。
function getUniqueRecordedCollisionId(program, recordedPrograms) {
	const baseId = program.id + '-' + program.start.toString(36);
	let candidate = baseId;
	let sequence = 2;

	while (recordedPrograms.some(recordedProgram => recordedProgram.id === candidate)) {
		candidate = baseId + '-' + sequence;
		sequence++;
	}

	return candidate;
}

// 録画中の番組を更新
// reserves.json 側の状態を recording.json 側へ丸ごと逆流させない。
// recording は「現在録画中の実行状態」であり、isSkip などの予約判断フラグは持ち込まない。
// 録画開始後に反映してよい可能性が高い番組メタ情報・録画条件だけを限定的に同期する。
function recordingUpdater(program) {

	const copyKeys = [
		'title',
		'fullTitle',
		'detail',
		'description',
		'extra',
		'category',
		'channel',
		'flags',
		'subTitle',
		'episode',
		'start',
		'end',
		'seconds',
		'recordedFormat',
		'recordedDir',
		'recordedDirId',
		'allowEndLack',
		'recordingBoundaryPolicy',
		'recordingHandoffProtected',
		'priority'
	];

	for (let i = 0, l = recording.length; i < l; i++) {
		if (recording[i].id === program.id) {
			if (recording[i]._operatorHistoryPending || recording[i]._operatorManualRemovalPending) return;
			copyKeys.forEach(k => {
				if (program.hasOwnProperty(k)) {
					recording[i][k] = program[k];
				} else if (k === 'recordingHandoffProtected') {
					delete recording[i][k];
				}
			});
			return;
		}
	}
}

// スケジューラーを停止
function stopScheduler() {
	if (scheduler === null) { return; }

	const signal = 'SIGINT';
	try {
		if (process.platform !== 'win32') {
			process.kill(-scheduler.pid, signal);
		} else {
			scheduler.kill(signal);
		}
		operatorLog('KILL: ' + signal + ' -> Scheduler group (pid=' + scheduler.pid + ')');
	} catch (error) {
		if (error.code !== 'ESRCH') {
			operatorLog('WARNING: Scheduler stop failed: ' + error.message);
		}
	}
}

// スケジューラーを開始
function startScheduler() {
	if (scheduler !== null) { return false; }

	let finalized = false;
	const overlappedMatch = matchLedgerProcess !== null;

	try {
		scheduler = child_process.spawn('./chinachu', [ 'update' ], {
			detached: process.platform !== 'win32'
		});
	} catch (error) {
		operatorLog('ERROR: Scheduler start failed: ' + error.message);
		return false;
	}
	schedulerStartedAt = Date.now();
	const startedScheduler = scheduler;

	const finalize = function (code, signal) {
		if (finalized) return;
		finalized = true;

		operatorLog('EXIT: node app-scheduler.js (pid=' + startedScheduler.pid + ')');

		scheduler = null;
		schedulerStartedAt = 0;
		// Its synchronous match worker may have timed out on our match lock,
		// while our earlier snapshot missed the Scheduler's new reservations.
		if (overlappedMatch) scheduleMatchLedgerUpdate('scheduler overlap');
		if (code === 0 && signal === null) externalNotifier.refreshOutcomes();
		wakePostProcessing();
		schedulerRequest.onSchedulerExit({
			successful: code === 0 && signal === null,
			finishedAt: Date.now()
		});
		completeOperatorShutdown();
	};

	startedScheduler.on('error', error => {
		operatorLog('ERROR: Scheduler process failed: ' + error.message);
		// A failed spawn has no PID and may emit close without exit. Errors
		// from signalling a running child must not release its execution slot.
		if (!startedScheduler.pid) finalize(null, null);
	});
	startedScheduler.once('exit', finalize);
	startedScheduler.once('close', finalize);
	operatorLog('SPAWN: ./chinachu update (pid=' + startedScheduler.pid + ')');

	// ./chinachu update 側の tee が scheduler log を保存する。
	// 転送された stdout は再追記せず、pipe が詰まらないよう明示的に drain する。
	if (startedScheduler.stdout) startedScheduler.stdout.resume();
	return true;

}

function completeOperatorShutdown() {
	if (!shutdownStarted || scheduler !== null || activeRecordingOutputs.size !== 0 ||
		matchLedgerProcess !== null || activeDurationProbes.size !== 0 || pendingRecordedLedgerWrites !== 0 || recordedMaintenance.isBusy() || isFolderOrganizing()) {
		return;
	}

	operatorLog('SHUTDOWN: ' + (failedRecordingSaves.size ? 'incomplete; recovery data retained in recording.json' : 'complete'));
	process.exit(failedRecordingSaves.size ? 1 : 0);
}

function shutdownOperator(signal) {
	if (shutdownStarted) {
		return;
	}
	shutdownStarted = true;
	recordedFolderApply.stop();
	operatorLog('SHUTDOWN: ' + signal);
	if (recordedCommandTimer !== null) {
		clearTimeout(recordedCommandTimer);
		recordedCommandTimer = null;
	}
	recordedCommandQueue.length = 0;
	if (matchLedgerUpdateTimer !== null) {
		clearTimeout(matchLedgerUpdateTimer);
		matchLedgerUpdateTimer = null;
	}
	matchLedgerUpdateReason = '';
	if (matchLedgerProcess) {
		try { matchLedgerProcess.kill('SIGTERM'); } catch (error) {
			operatorLog('WARNING: match stop failed: ' + error.message);
		}
	}

	if (reserveCheckTimer !== null) {
		clearTimeout(reserveCheckTimer);
		reserveCheckTimer = null;
	}
	if (operatorInterval !== null) {
		clearInterval(operatorInterval);
		operatorInterval = null;
	}
	if (autoPostProcessingReviewTimer !== null) {
		clearTimeout(autoPostProcessingReviewTimer);
		autoPostProcessingReviewTimer = null;
	}
	stopBroadcastClockMonitor();
	if (storagePresenceTimer !== null) {
		clearInterval(storagePresenceTimer);
		storagePresenceTimer = null;
	}
	if (storageRefreshServer) {
		storageRefreshServer.close();
		storageRefreshServer = null;
	}
	if (recordedThumbnailServer) {
		recordedThumbnailServer.close();
		recordedThumbnailServer = null;
	}

	epgJobReconciler.stop();
	epgJobWatcher.stop();
	shadowPeriodicScheduler.stop();
	schedulerPreflight.stop();
	stopScheduler();
	recordedMaintenance.stop();
	recordedThumbnailGenerator.stop();
	libraryThumbnails.stop();
	stopActiveDurationProbes();
	recording.slice().forEach(program => {
		if (typeof program._operatorFinalize === 'function') {
			markRecordingInterruptedForResume(program);
			program._operatorFinalize();
		}
	});

	setTimeout(() => {
		operatorLog('FATAL: graceful shutdown timed out.');
		if (matchLedgerProcess) {
			try { matchLedgerProcess.kill('SIGKILL'); } catch (_) {}
		}
		activeDurationProbes.forEach(probe => { try { probe.kill('SIGKILL'); } catch (_) {} });
		if (scheduler !== null && process.platform !== 'win32') {
			try {
				process.kill(-scheduler.pid, 'SIGKILL');
			} catch (error) {
				if (error.code !== 'ESRCH') {
					operatorLog('WARNING: Scheduler force stop failed: ' + error.message);
				}
			}
		}
		process.exit(1);
	}, 10000);
	completeOperatorShutdown();
}

[ 'SIGINT', 'SIGTERM', 'SIGQUIT' ].forEach(signal => {
	process.on(signal, () => shutdownOperator(signal));
});

// 番組ログ用
function printProgram(program) {
	return `#${program.id} ${dateFormat(new Date(program.start), "isoDateTime")} [${program.channel.name}] ${program.title}`
}

// 録画中リストを書き込む
function writeRecordingData() {
	reservationStore.withLock(RECORDING_DATA_FILE, () => reservationStore.writeArrayAtomic(RECORDING_DATA_FILE, recording));
	operatorLog('WRITE: ' + RECORDING_DATA_FILE);
}

// 録画済みTSの実ファイル長をffprobeで取得する。
// probeは録画完了後のbest-effort処理であり、失敗しても完了状態を変更しない。
function probeRecordedDuration(filePath, callback, importId, onStart) {
	if (shutdownStarted) return false;
	if (durationProbeQueue.length >= 128) {
		const replace = importId ? -1 : durationProbeQueue.findLastIndex(job => job.importId);
		if (replace < 0) {
			operatorLog('WARNING: ffprobe queue full: ' + filePath);
			callback(null, Date.now(), 'queue-full');
			return false;
		}
		const [deferred] = durationProbeQueue.splice(replace, 1);
		deferred.callback(null, deferred.queuedAt, 'queue-preempted');
	}
	durationProbeQueue.push({ filePath, callback, importId, onStart, broadcastTime: true, queuedAt: Date.now() });
	wakePostProcessing();
	return true;
}

let importProbeVerifying = false;
function queueImportProbe(row, report) {
	const { id, source: { recorded: importedPath, fingerprint } } = row;
	// The file may have been renamed since the import; the ledger has its current name.
	const filePath = recorded.find(item => item?.id === id)?.recorded || importedPath;
	const active = [...activeDurationProbeJobs.values()].some(job => job.importId === id);
	if (active || durationProbeQueue.some(job => job.importId === id)) return false;
	let startedAt = null;
	const finish = (phase, reason, detail) => {
		if (startedAt !== null && !shutdownStarted) {
			rememberPostProcessing('ffprobe', recordedTitleForId(id), phase === 'complete' ? 'complete' : 'failed',
				startedAt, id, detail || '');
		}
		report(id, phase, reason);
	};
	// A file that is gone is marked as missing instead of being kept for a retry.
	const finishFailed = async (reason, detail) => {
		importProbeVerifying = true;
		try {
			if (await recordedMaintenance.noteMissing(id)) finish('missing', reason, '録画ファイルが見つからないため、行方不明にしました。');
			else finish('retryable', reason, detail);
		} finally {
			importProbeVerifying = false;
			wakePostProcessing();
		}
	};
	return probeRecordedDuration(filePath, async (duration, _queuedAt, reason, broadcastTime) => {
		if (reason === 'import-paused') { report(id, 'deferred'); return; }
		if (reason || shutdownStarted) { finish('retryable', reason || 'probe-failed', '再生時間を取得できませんでした。'); return; }
		if (importRecordingBlocked()) { report(id, 'deferred'); return; }
		if (!duration) { await finishFailed('probe-failed', '再生時間を取得できませんでした。'); return; }
		importProbeVerifying = true;
		try {
			const stat = await fs.promises.stat(filePath);
			// The device number is left out: it can change when the server restarts.
			if (!stat.isFile() || !['ino', 'size', 'mtimeMs'].every(key => stat[key] === fingerprint[key])) {
				finish('retryable', 'source-changed', '録画ファイルが変更されています。');
				return;
			}
			if (await persistRecordedDuration(id, filePath, duration, undefined, true, broadcastTime)) finish('complete');
			else if (importRecordingBlocked()) report(id, 'deferred');
			else finish('retryable', 'save-failed', '再生時間を保存できませんでした。');
		} catch (error) {
			operatorLog('WARNING: TS import ffprobe: ' + error.message);
			finish('retryable', 'file-check-failed', '録画ファイルを確認できませんでした。');
		} finally {
			importProbeVerifying = false;
			wakePostProcessing();
		}
	}, id, () => { startedAt = Date.now(); report(id, 'running'); });
}

function cancelImportProbe(id) {
	if (!id) return;
	const queued = durationProbeQueue.findIndex(job => job.importId === id);
	if (queued >= 0) {
		const [job] = durationProbeQueue.splice(queued, 1);
		job.callback(null, job.queuedAt, 'import-paused');
	}
	for (const [child, entry] of activeDurationProbeJobs) {
		if (entry.importId === id) entry.interrupt(false);
	}
}

function lowerPostProcessingPriority(child, label) {
	if (!child || !child.pid) return;
	try { os.setPriority(child.pid, 19); } catch (error) {
		operatorLog('WARNING: ' + label + ' priority adjustment failed: ' + error.message);
	}
}

function startDurationProbe(job) {
	if (job.importId && importRecordingBlocked()) {
		durationProbeQueue.unshift(job);
		return;
	}
	const startedAt = Date.now();
	job.onStart?.();
	const configuredCommand = typeof config.ffprobeCommand === 'string' ? config.ffprobeCommand.trim() : '';
	let probe = null;
	let completed = false;
	let interrupted = null;
	function complete(duration, broadcastTime = null) {
		if (completed) return;
		completed = true;
		if (probe) { activeDurationProbes.delete(probe); activeDurationProbeJobs.delete(probe); }
		const recordedRow = recordedForPath(job.filePath);
		if (!job.importId && !shutdownStarted && !interrupted) rememberPostProcessing('ffprobe', recordedRow?.title || path.basename(job.filePath),
			duration === null ? 'failed' : 'complete', startedAt, recordedRow?.id ?? null);
		try {
			if (interrupted === 'recording' && !shutdownStarted && durationProbeQueue.length < 128) {
				durationProbeQueue.push({ ...job, queuedAt: Date.now() });
			} else if (!shutdownStarted || job.maintenance === true) {
				job.callback(duration, job.queuedAt, interrupted ? 'import-paused' : undefined, broadcastTime);
			}
		} finally {
			wakePostProcessing();
			recordedThumbnailGenerator.resume();
			completeOperatorShutdown();
		}
	}
	try {
		probe = child_process.execFile(configuredCommand || 'ffprobe', [
			'-v', 'fatal', '-threads', '1', '-show_entries', 'format=duration',
			'-of', 'default=noprint_wrappers=1:nokey=1', job.filePath
		], {
			timeout: recordedDurationProbeTimeoutMs,
			maxBuffer: 64 * 1024,
			encoding: 'utf8',
			killSignal: 'SIGKILL'
		}, (error, stdout) => {
			if (interrupted) { complete(null); return; }
			const duration = Number(String(stdout || '').trim());
			if (error || !Number.isFinite(duration) || duration <= 0) {
				operatorLog('WARNING: ffprobe duration failed: ' + job.filePath +
					' (' + (error ? error.message : 'invalid duration: ' + String(stdout || '').trim()) + ')');
				complete(null);
				return;
			}
			const seconds = Math.round(duration * 1000000) / 1000000;
			if (!job.broadcastTime) { complete(seconds); return; }
			// ffprobeの長さとは別に、先頭・末尾の放送時刻をTOTから読む。読めなくても長さは保存する。
			tsBroadcastTime.readTsBroadcastTime(job.filePath, { shouldStop: () => Boolean(interrupted) || shutdownStarted })
				.catch(readError => {
					operatorLog('WARNING: TOT read failed: ' + job.filePath + ' (' + readError.message + ')');
					return null;
				})
				.then(broadcastTime => complete(interrupted ? null : seconds, tsBroadcastTime.ledgerValue(broadcastTime)));
		});
		activeDurationProbes.add(probe);
		activeDurationProbeJobs.set(probe, { filePath: job.filePath, startedAt, importId: job.importId,
			interrupt(requeue) {
				if (interrupted === 'cancelled' || interrupted && requeue) return;
				interrupted = requeue ? 'recording' : 'cancelled';
				probe.kill('SIGKILL');
			} });
		lowerPostProcessingPriority(probe, 'ffprobe');
	} catch (error) {
		operatorLog('WARNING: ffprobe start failed: ' + job.filePath + ' (' + error.message + ')');
		complete(null);
	}
}

// Null when it cannot be told: the ledger is then read, which reports any real error.
function ledgerStamp(file) {
	try {
		const stat = fs.statSync(file, { bigint: true });
		return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
	} catch (_) { return null; }
}

// The rows held here when recorded.json is still that file, else null.
function heldRecorded() {
	return recordedStamp !== null && pendingRecordedLedgerWrites === 0 &&
		ledgerStamp(RECORDED_DATA_FILE) === recordedStamp ? recorded : null;
}

function reloadRecorded() {
	if (heldRecorded()) return;
	// Taken before reading: a change in between only makes the next look read again.
	const stamp = ledgerStamp(RECORDED_DATA_FILE);
	recorded = reservationStore.readArray(RECORDED_DATA_FILE);
	recordedStamp = stamp;
}

// Serialize short recorded transactions, not recording streams. Other writers use
// the same existing recorded lock; no stale in-memory array is written back.
function queueRecordedLedgerUpdate(reason, update, afterSave, retryLock, ready) {
	pendingRecordedLedgerWrites++;
	const transaction = recordedLedgerWrites.then(async () => {
		// Resolve any in-flight tuner lookup before taking the ledger lock.
		if (ready) await ready;
		await waitForHandoffRequests();
		// Three bounded attempts span the existing 30s incomplete-lock grace
		// period. Only contention is retried; parse/write/I/O failures are not.
		const retryDelays = retryLock ? [1000, 5000] : [];
		for (let attempt = 0; ; attempt++) {
			try {
				return await reservationStore.withLockAsync(RECORDED_DATA_FILE, () => {
					const stamp = ledgerStamp(RECORDED_DATA_FILE);
					const current = reservationStore.readArray(RECORDED_DATA_FILE);
					const next = update(current);
					recordedLedgerLatest = next === null ? current : next;
					recordedLedgerLatestStamp = next === null ? stamp : null;
					if (next === null) return false;
					reservationStore.writeArrayAtomic(RECORDED_DATA_FILE, next);
					recordedLedgerLatestStamp = ledgerStamp(RECORDED_DATA_FILE);
					operatorLog('WRITE: ' + RECORDED_DATA_FILE);
					return true;
				}, { timeoutMs: 10000 });
			} catch (error) {
				if (error.code !== 'RESERVATION_LOCK_TIMEOUT' || attempt >= retryDelays.length || shutdownStarted) throw error;
				operatorLog('WARNING: recorded lock busy (' + reason + '); retry ' + (attempt + 1));
				await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
			}
		}
	});
	// A later match-history reconciliation must not delay new recorded saves.
	recordedLedgerWrites = transaction.catch(() => {});
	const result = transaction.then(async saved => {
		if (saved && afterSave) await afterSave();
		return saved;
	});
	result.catch(error => {
		operatorLog('ERROR: recorded ledger update failed (' + reason + '): ' + error.message);
	}).finally(() => {
		pendingRecordedLedgerWrites--;
		if (pendingRecordedLedgerWrites === 0) {
			const latest = recordedLedgerLatest;
			recordedLedgerLatest = null;
			if (recordedLedgerMissed) {
				recordedLedgerMissed = false;
				try { reloadRecorded(); } catch (error) {
					operatorLog('WARNING: recorded ledger reload failed: ' + error.message);
				}
			} else if (latest) {
				recorded = latest;
				recordedStamp = recordedLedgerLatestStamp;
			}
		}
		wakePostProcessing();
		completeOperatorShutdown();
	});
	return result;
}

function finishPendingRecording(program, historySaved = false) {
	const remaining = recording.filter(entry => entry !== program);
	// Remove the durable recovery row before dropping its in-memory reference.
	reservationStore.withLock(RECORDING_DATA_FILE, () => reservationStore.writeArrayAtomic(RECORDING_DATA_FILE, remaining));
	recording = remaining;
	operatorLog('WRITE: ' + RECORDING_DATA_FILE);
	delete mirakurunDropSnapshots[program.id];
	failedRecordingSaves.delete(program);
	if (!historySaved) scheduleMatchAfterRecordingRemoval(program);
}

function reportRecordingSaveFailure(program, error) {
	failedRecordingSaves.add(program);
	operatorLog('ERROR: recording finalization incomplete #' + program.id + ': ' + error.message +
		'; recording.json retained. Resolve the storage/lock error and restart Operator to recover.');
}

// Independent from ledger writes and other post-processing queues. Only new
// launches wait for the existing recording-transition window; running hooks stay.
// Serial execution is the default; parallel mode shares all launch conditions.
function wakeRecordedCommandQueue() {
	if (shutdownStarted || isSeriesRenaming() || (config.recordedCommandSerial !== false && recordedCommandRunning) ||
		recordedCommandTimer !== null || !recordedCommandQueue.length) return;
	recordedCommandTimer = setTimeout(() => {
		recordedCommandTimer = null;
		runRecordedCommandQueue();
	}, 0);
}

function runRecordedCommandQueue() {
	const serial = config.recordedCommandSerial !== false;
	if (shutdownStarted || isSeriesRenaming() || (serial && recordedCommandRunning) || !recordedCommandQueue.length) return;
	const delay = postProcessingDelay();
	if (delay > 0) {
		recordedCommandTimer = setTimeout(() => {
			recordedCommandTimer = null;
			runRecordedCommandQueue();
		}, Math.min(delay, 0x7fffffff));
		return;
	}
	const job = recordedCommandQueue.shift();
	recordedCommandRunning = serial;
	recordedCommandsInFlight++;
	let finished = false;
	const finish = () => {
		if (finished) return;
		finished = true;
		recordedCommandsInFlight--;
		if (serial) recordedCommandRunning = false;
		wakeRecordedCommandQueue();
		// Queued file organizing waits for post-recording commands.
		if (recordedFolderApply.queued()) wakePostProcessing();
	};
	try {
		const child = child_process.spawn(job.command, job.args, { stdio: 'ignore' });
		child.once('spawn', () => operatorLog('RECORDED COMMAND: started #' + job.id + ' pid=' + child.pid));
		child.on('error', error => {
			operatorLog('ERROR: recorded command #' + job.id + ' pid=' + child.pid + ' error=' + (error.code || error.name));
			// Node emits close after a spawn error too; serial mode waits for it.
		});
		child.once('close', (code, signal) => {
			operatorLog((code === 0 ? '' : 'WARNING: ') + 'RECORDED COMMAND: closed #' + job.id +
				' pid=' + child.pid + ' code=' + code + ' signal=' + signal);
			finish();
		});
	} catch (error) {
		operatorLog('ERROR: recorded command #' + job.id + ' start failed: ' + (error.code || error.name));
		finish();
	}
	if (!serial) wakeRecordedCommandQueue();
}

function enqueueRecordedCommand(recordedPath, completedProgram) {
	if (!config.recordedCommand || shutdownStarted) return;
	recordedCommandQueue.push({ command: config.recordedCommand, id: completedProgram.id,
		args: [recordedPath, JSON.stringify(completedProgram)] });
	operatorLog('RECORDED COMMAND: queued #' + completedProgram.id);
	wakeRecordedCommandQueue();
}

async function requestCompletedRecordingCsv(program) {
	const warn = message => operatorLog('WARNING: recording history CSV save failed #' + program.id + ': ' + message);
	// The setting takes effect on the next history operation, even if Operator was
	// already running. The short-lived writer takes only the CSV locks.
	try {
		const text = await fs.promises.readFile(CONFIG_FILE, 'utf8');
		if (JSON.parse(text.replace(/^\uFEFF/, '')).recordingResultCsvEnabled !== true) return;
		const entry = recordingHistoryCsv.completedRecordingEntry(program);
		if (!entry) return;
		child_process.execFile(process.execPath, [require.resolve('./lib/recording-history-csv'), __dirname, JSON.stringify(entry)],
			{ timeout: 30000, killSignal: 'SIGKILL' }, (error, _stdout, stderr) => {
				if (error) warn(stderr.trim() || error.code || error.message);
			});
	} catch (error) { warn(error.message); }
}

function saveCompletedRecording(program, recovering, originalRecordedPath = program.recorded, outputClosed = Promise.resolve(true)) {
	const replayingPendingSave = recovering && program._operatorHistoryPending === true;
	program._operatorHistoryPending = true;
	try {
		writeRecordingData();
	} catch (error) {
		// The previous started-recording row is still the recovery source if
		// this snapshot cannot be written. Do not discard it on a save failure.
		operatorLog('ERROR: recording recovery snapshot failed #' + program.id + ': ' + error.message);
	}
	let completedProgram = JSON.parse(JSON.stringify(program));
	delete completedProgram._operatorHistoryPending;
	delete completedProgram._operatorFilenameFinalTarget;
	delete completedProgram._operatorFilenameFinalIdentity;
	if (completedProgram.operatorResumePending !== true) delete completedProgram._operatorFilenamePrefixApplied;
	operatorLog('FIN SAVE PENDING: ' + printProgram(program));
	return queueRecordedLedgerUpdate('recorded finalize', current => {
		if (program.mirakurunDrop) completedProgram.mirakurunDrop = JSON.parse(JSON.stringify(program.mirakurunDrop));
		// A crash can occur after recorded was saved but before recording was
		// cleared. Keep later duration/metadata updates when replaying that row.
		const saved = current.find(entry => entry.id === completedProgram.id &&
			entry.recorded === completedProgram.recorded &&
			entry.operatorRecordingStart === completedProgram.operatorRecordingStart);
		if (recovering && saved &&
			((replayingPendingSave && saved.operatorRecordingEnd === completedProgram.operatorRecordingEnd) ||
			(!completedProgram.operatorRecordingEnd && saved.operatorRecordingEnd))) {
			// Also covers a failed recording.json snapshot followed by a
			// successful history save: an older running row must not undo it.
			completedProgram = Object.assign({}, saved);
			return current;
		}
		const previous = current.find(entry => entry.id === completedProgram.id);
		if (previous && previous.recorded !== completedProgram.recorded && previous.recorded !== originalRecordedPath) {
			previous.id = getUniqueRecordedCollisionId(previous, current);
		}
		return current.filter(entry => entry.id !== completedProgram.id).concat(completedProgram);
	}, async () => {
		// The recorded ledger already contains the result. Probes, MATCH,
		// thumbnails and TS analysis track their progress independently.
		const isResumePending = completedProgram.operatorResumePending === true &&
			completedProgram.operatorAbort !== true && completedProgram.operatorEndLack !== true;
		if (!isResumePending) {
			await removeManualReserve(program);
		}
		// In the no-rename path the history commit can precede close. Keep the
		// recovery row visible to MATCH/CSV readers until both sides are finished.
		await outputClosed;
		// Keep recovery data until both history and manual-reservation removal
		// have succeeded. A hook never runs against an uncommitted history.
		finishPendingRecording(program, true);
		if (!isResumePending) {
			scheduleMatchLedgerUpdate('recorded finalize', completedProgram.operatorRecordingEnd);
		}
		if (!recovering && !isResumePending) {
			externalNotifier.recordingResult(completedProgram);
			const sendResult = completedProgram.operatorAbort ? externalNotifier.finish : externalNotifier.notify;
			sendResult(completedProgram.operatorAbort ? 'abort' : 'complete', completedProgram,
				completedProgram.operatorAbortReason || (completedProgram.operatorEndLack ? '尻切れ許可による終了' : '録画結果を保存しました。'));
		}
		if (recovering) operatorLog('RECOVERED HISTORY: ' + printProgram(program));
		else if (isResumePending) operatorLog('FIN INTERRUPTED: resume pending: ' + printProgram(program));
		else if (program._operatorEndLack) operatorLog('FIN END LACK: ' + printProgram(program));
		else if (program._operatorAbort) operatorLog('FIN ABORT SHORT: ' + printProgram(program));
		else operatorLog('FIN: ' + printProgram(program));
	}, true, program._operatorTunerInfoPromise).then(saved => {
		const isResumePending = completedProgram.operatorResumePending === true &&
			completedProgram.operatorAbort !== true && completedProgram.operatorEndLack !== true;
		if (saved && !isResumePending) void requestCompletedRecordingCsv(completedProgram);
		if (saved && !isResumePending && config.recordedCommand) {
			const recordedPath = program.recorded;
			// Do not hold the history transaction (or shutdown) for file closure
			// or the external process. Recovery rows have no live output stream.
			outputClosed.then(closed => {
				if (closed) enqueueRecordedCommand(recordedPath, completedProgram);
			});
		}
		return saved;
	}).catch(error => {
		reportRecordingSaveFailure(program, error);
		return false;
	});
}

function discardRecordingAfterManualRemoval(program) {
	// Retain a pre-stream abort/NG until asynchronous reservation removal
	// completes; reserveCheckLoop must not prepare the same manual job again.
	program._operatorManualRemovalPending = true;
	try { writeRecordingData(); } catch (error) {
		operatorLog('ERROR: manual removal recovery snapshot failed: ' + error.message);
	}
	pendingRecordedLedgerWrites++;
	return removeManualReserve(program).then(() => finishPendingRecording(program)).catch(error => {
		reportRecordingSaveFailure(program, error);
	}).finally(() => {
		pendingRecordedLedgerWrites--;
		wakePostProcessing();
		completeOperatorShutdown();
	});
}

function recoverRecordingHistory() {
	// These are ledger reads only; no recording-file existence checks or probes.
	try {
		reserves = reservationStore.readArray(RESERVES_DATA_FILE);
		reloadRecorded();
		const previous = recording;
		for (const program of previous) {
			if (!program || typeof program !== 'object' ||
				(program._operatorHistoryPending && (typeof program.recorded !== 'string' || !program.recorded.trim()))) {
				throw new Error('invalid recording recovery row');
			}
		}
		recording = previous.filter(program => program &&
			(program._operatorManualRemovalPending || (typeof program.recorded === 'string' && program.recorded.trim() !== '')));
		for (const program of recording) {
			if (!program.id || !Number.isFinite(program.start) || !Number.isFinite(program.end) || !program.channel) {
				throw new Error('invalid started-recording recovery row');
			}
		}
		writeRecordingData();
	} catch (error) {
		console.error('[fatal] recording recovery cannot start: ' + error.message);
		process.exit(1);
	}
	const recoveries = [];
	for (const program of recording.slice()) {
		delete program.pid;
		if (program._operatorManualRemovalPending) {
			recoveries.push(discardRecordingAfterManualRemoval(program));
			continue;
		}
		const originalRecordedPath = program.recorded;
		// Only pending prefix renames need file access during recovery.
		if (program._operatorFilenameFinalTarget && !finalizeRecordingFilename(program)) continue;
		if (!program._operatorHistoryPending && !program.operatorRecordingEnd) {
			// Actual crash/end time is unknown: do not invent a measured duration.
			markRecordingInterruptedForResume(program);
		}
		recoveries.push(saveCompletedRecording(program, true, originalRecordedPath));
	}
	return Promise.all(recoveries);
}

function persistRecordedDuration(programId, recordedPath, duration, requestedAt, imported = false, broadcastTime = null) {
	return queueRecordedLedgerUpdate('recorded duration', current => {
		if (imported && importRecordingBlocked()) return null;
		const entry = current.find(value => value && value.id === programId && value.recorded === recordedPath);
		if (!entry || entry.operatorResumePending === true || imported && entry.importSource !== 'ts') {
			operatorLog('WARNING: ffprobe duration target changed, skip update: ' + recordedPath);
			return null;
		}
		entry.recordedDurationSeconds = duration;
		// TOTから読んだファイル先頭・末尾の放送時刻。読めなければ残さない（古い値も消す）。
		if (broadcastTime) entry.recordedBroadcastTime = broadcastTime;
		else delete entry.recordedBroadcastTime;
		return current;
	}, () => {
		operatorLog('DURATION: ' + duration.toFixed(6) + ' sec ' + recordedPath);
		// Imported durations are read directly from recorded.json. The batch
		// already requested its MATCH update, and later regular updates mirror them.
		if (!imported) scheduleMatchLedgerUpdate('recorded duration', requestedAt);
	}).catch(() => false);
}

// close済み録画ファイル1件だけを実測し、正常録画のビットレート統計をbest-effortで更新する。
// recordedDurationSecondsは実ファイル内のmedia時間なので、予定時間や壁時計時間より容量との対応がよい。
function updateBitrateStatsAfterClose(program, recordedPath, recordedDurationSeconds) {
	try {
		if (!bitrateStats.isEligibleRecording(program, recordedDurationSeconds)) {
			return false;
		}

		const fileStat = fs.statSync(recordedPath);
		if ((typeof fileStat.isFile === 'function' && !fileStat.isFile()) ||
			!Number.isSafeInteger(fileStat.size) || fileStat.size <= 0) {
			return false;
		}

		const measurement = bitrateStats.createRecordingMeasurement(
			program,
			fileStat.size,
			recordedDurationSeconds
		);
		if (!measurement) {
			return false;
		}

		const result = bitrateStats.tryUpdateFile(BITRATE_STATS_FILE, measurement);
		if (result.error) {
			throw result.error;
		}
		if (result.updated) {
			operatorLog('BITRATE STATS: channel=' + measurement.channelKey +
				' program=' + measurement.recording.programId +
				' mbps=' + measurement.recording.mbps.toFixed(6));
		}
		return result.updated;
	} catch (error) {
		operatorLog('WARNING: bitrate stats update failed: ' + recordedPath + ' (' + error.message + ')');
		return false;
	}
}

function stopActiveDurationProbes() {
	durationProbeQueue.length = 0;
	activeDurationProbes.forEach(probe => {
		try {
			probe.kill('SIGTERM');
		} catch (error) {
			operatorLog('WARNING: ffprobe stop failed: ' + error.message);
		}
	});
}

let matchLedgerUpdateTimer = null;
let matchLedgerUpdateReason = '';
let matchLedgerProcess = null;
let matchLedgerReadyAt = 0;
let matchLedgerPendingAt = 0;
let matchLedgerProbesRemaining = null;
let matchLedgerWakeAt = 0;

// Merge overlapping start/end windows and wake at the next actual opening.
// Queue expiry handles overload; waiting must never bypass a handoff window.
function postProcessingDelay() {
	return handoffDelay(Date.now(), reserves, recording, {
		windows: [[lastRecordingTransitionAt, lastRecordingTransitionAt + 15000]],
		isRecorded: isRecordedForReserve
	});
}

function importRecordingBlocked(delay = postProcessingDelay()) {
	return delay > 0 || activeRecordingOutputs.size > 0 || recording.some(program => program && !program.operatorRecordingEnd &&
		!program.operatorResumePending && !program._operatorManualRemovalPending);
}

// The automatic queue is a view of recorded.json, not a separately persisted list.
// Only the candidate currently being written is excluded; other recordings can
// still be analyzed up to the configured concurrent-recording limit.
function nextAutoTsCandidate() {
	const openFiles = new Set(Array.from(activeRecordingOutputs, output => String(output.path || '')));
	const pendingId = folderPendingId();
	return recordedAutoAnalysis.summarize(recorded, Date.now(), entry => pendingId === '*' || String(entry.id) === pendingId || openFiles.has(path.resolve(__dirname, entry.recorded)),
		undefined, goneRecordings()).candidate;
}

// Tells the recordings whose file is deleted or missing, which are not analysed.
function goneRecordings() {
	const resolver = require('./lib/match-detail-resolver');
	try {
		const blocked = thumbnailBlockedEntries(resolver);
		return entry => isBlockedRecording(resolver, blocked, entry);
	} catch (error) {
		// Without the match ledger they cannot be told apart: analysed like the others.
		return () => false;
	}
}

function isBlockedRecording(resolver, { blockedById, blockedKeys }, entry) {
	const key = resolver.makeCanonicalKey(entry);
	return blockedKeys.has(key) || (blockedById.get(String(entry.id)) || []).some(value => !value || !key || value === key);
}

function getAutoThumbnailSummary(remainingIds) {
	const pendingId = folderPendingId();
	if (config.recordedThumbnailAutoEnabled === false) return { remaining: 0, candidate: null };
	const resolver = require('./lib/match-detail-resolver');
	const blocked = thumbnailBlockedEntries(resolver);
	const recordingIds = new Set(recording.map(item => String(item.id)));
	const openPaths = new Set(Array.from(activeRecordingOutputs, output => String(output.path || '')));
	for (const item of recording) if (item.recorded) openPaths.add(path.resolve(__dirname, item.recorded));
	const summary = recordedThumbnail.summarizeMissing(recorded, RECORDED_THUMBNAIL_DIR, {
		remainingIds,
		taskStatus: id => recordedThumbnailGenerator.getTaskStatus(id),
		excluded: entry => {
			return pendingId === '*' || String(entry.id) === pendingId || entry.deleted === true || entry.cleanupState === 'deleted' || recordingIds.has(String(entry.id)) ||
				openPaths.has(path.resolve(__dirname, entry.recorded)) || isBlockedRecording(resolver, blocked, entry);
		}
	});
	// Not while a rename waits to be finished: it may be of an MP4.
	const library = pendingId ? { remaining: 0, candidate: null } : libraryThumbnails.missing(remainingIds);
	return { remaining: summary.remaining + library.remaining, candidate: summary.candidate, library: library.candidate };
}

// Recordings the match ledger marks deleted or missing. Read again only when match.json changes:
// the post-processing status asks for the thumbnail summary every few seconds.
let thumbnailBlockedCache = null;
function thumbnailBlockedEntries(resolver) {
	const stamp = ledgerStamp(MATCH_DATA_FILE);
	if (stamp && thumbnailBlockedCache?.stamp === stamp) return thumbnailBlockedCache;
	const blockedById = new Map(), blockedKeys = new Set();
	for (const item of reservationStore.readArray(MATCH_DATA_FILE)) {
		const entry = resolver.normalizeMatchEntry(item);
		if (!resolver.isExplicitDeletion(item) && !entry.fileMissing) continue;
		const id = (entry.recording || entry.fileMissing)?.recordedId;
		if (id) {
			if (!blockedById.has(id)) blockedById.set(id, []);
			blockedById.get(id).push(entry.key);
		} else if (entry.key) blockedKeys.add(entry.key);
	}
	thumbnailBlockedCache = { stamp, blockedById, blockedKeys };
	return thumbnailBlockedCache;
}

function stopAutoIfRecordingLimitExceeded() {
	const delay = postProcessingDelay();
	if (delay > 0) recordedMaintenance.interruptAutoThumbnail('録画開始・終了付近のため自動補完を中断しました。');
	const importsBlocked = importRecordingBlocked(delay);
	if (importsBlocked) {
		recordedMaintenance.interruptImportForRecording();
		for (const entry of activeDurationProbeJobs.values()) if (entry.importId) entry.interrupt(true);
	} else if (importWasBlocked) wakePostProcessing();
	importWasBlocked = importsBlocked;
	if (!autoTsAnalysisEnabled) return;
	const actual = recording.filter(program => program && !program.operatorRecordingEnd &&
		!program.operatorResumePending && !program._operatorManualRemovalPending).length;
	if (Math.max(actual, activeRecordingOutputs.size) > autoTsMaxRecordings) {
		recordedMaintenance.interruptAuto('録画本数が許可上限を超えたため自動TS解析を中断しました。');
	}
}

function scheduleAutoPostProcessingReview() {
	if (shutdownStarted) return;
	autoPostProcessingReviewTimer = setTimeout(() => {
		autoPostProcessingReviewTimer = null;
		wakePostProcessing();
		scheduleAutoPostProcessingReview();
	}, recordedAutoAnalysis.nextReviewDelay());
}

function wakePostProcessing(delay = 0) {
	if (shutdownStarted) return;
	delay = Math.max(0, Math.min(delay, 0x7fffffff));
	const wakeAt = Date.now() + delay;
	if (matchLedgerUpdateTimer !== null) {
		if (matchLedgerWakeAt <= wakeAt) return;
		clearTimeout(matchLedgerUpdateTimer);
	}
	matchLedgerWakeAt = wakeAt;
	matchLedgerUpdateTimer = setTimeout(() => {
		matchLedgerUpdateTimer = null;
		runPostProcessing();
	}, delay);
}

function runPostProcessing() {
	if (isFolderOrganizing()) recordedFolderApply.resume();
	if (isFolderOrganizing()) return;
	if (recordedMaintenance.isBusy()) return;
	if (shutdownStarted || matchLedgerProcess || activeDurationProbes.size !== 0 ||
		recordedThumbnailGenerator.getState().active) return;
	if (pendingRecordedLedgerWrites !== 0) return;
	if (postProcessingHold.held()) {
		// Requests the user made explicitly from a recording's detail still run.
		// Automatic queues neither start nor expire until the hold is released.
		if (Number.isFinite(recordedMaintenance.nextRequestedAt())) recordedMaintenance.runNext();
		return;
	}
	if (recordedMaintenance.dropGoneProbes?.()) return;
	const now = Date.now();
	const delay = postProcessingDelay();
	const importsBlocked = importRecordingBlocked(delay);
	const eligibleMatch = importsBlocked && matchLedgerUpdateReason === 'TS import' ? '' : matchLedgerUpdateReason;
	const probeEligible = job => !importsBlocked || !job.importId;
	for (let index = durationProbeQueue.findIndex(job => probeEligible(job) && now - job.queuedAt >= 10 * 60 * 1000);
		index >= 0; index = durationProbeQueue.findIndex(job => probeEligible(job) && now - job.queuedAt >= 10 * 60 * 1000)) {
		const [expired] = durationProbeQueue.splice(index, 1);
		if (!expired.importId && matchLedgerProbesRemaining > 0) matchLedgerProbesRemaining--;
		operatorLog('WARNING: ffprobe job expired in queue: ' + expired.filePath);
		expired.callback(null, expired.queuedAt, 'queue-expired');
	}
	// A failed/expired probe's fallback callback can start a thumbnail directly.
	if (recordedThumbnailGenerator.getState().active) return;
	if ((matchLedgerUpdateReason || durationProbeQueue.length) && delay > 0) {
		const nextExpiry = durationProbeQueue.find(probeEligible);
		const expiryDelay = nextExpiry ? nextExpiry.queuedAt + 10 * 60 * 1000 - now : Infinity;
		wakePostProcessing(Math.min(delay, expiryDelay));
		return;
	}
	const thumbnail = recordedThumbnailGenerator.getState();
	const nextProbeIndex = durationProbeQueue.findIndex(job => !job.importId);
	const nextProbeAt = durationProbeQueue[nextProbeIndex]?.queuedAt ?? Infinity;
	const nextMatchAt = eligibleMatch && scheduler === null ? matchLedgerPendingAt : Infinity;
	const nextManualAt = recordedMaintenance.nextRequestedAt();
	// An older recording's thumbnail must not fall behind every later batch.
	if (thumbnail.pending && thumbnail.pendingSince < Math.min(nextProbeAt, nextMatchAt, nextManualAt)) {
		recordedThumbnailGenerator.resume();
		return;
	}
	if (Number.isFinite(nextManualAt) && nextManualAt < Math.min(nextProbeAt, nextMatchAt)) {
		recordedMaintenance.runNext();
		// A TS request may be deferred by recording. Existing automatic work can still proceed.
		if (recordedMaintenance.isBusy()) return;
	}
	const matchDue = eligibleMatch && scheduler === null && now >= matchLedgerReadyAt;
	// Drain up to the eight recordings in one handoff before rebuilding match.
	// Later arrivals cannot extend the batch or crowd out older thumbnails.
	if (eligibleMatch && matchLedgerProbesRemaining === null) {
		matchLedgerProbesRemaining = Math.min(8, durationProbeQueue.filter(job => !job.importId).length);
	}
	if (nextProbeIndex >= 0 && (!matchDue || matchLedgerProbesRemaining > 0)) {
		if (matchLedgerProbesRemaining > 0) matchLedgerProbesRemaining--;
		startDurationProbe(durationProbeQueue.splice(nextProbeIndex, 1)[0]);
		return;
	}
	if (matchDue) {
		const reason = matchLedgerUpdateReason;
		matchLedgerUpdateReason = '';
		updateMatchLedger(reason);
		return;
	}
	if (eligibleMatch && scheduler === null) wakePostProcessing(Math.max(0, matchLedgerReadyAt - now));
	else {
		recordedThumbnailGenerator.resume();
		recordedMaintenance.runNext();
		// Optional full-file reads run only after existing post-processing work.
		if (!recordedMaintenance.isBusy() &&
			!recordedThumbnailGenerator.getState().pending && !recordedThumbnailGenerator.getState().active &&
			!eligibleMatch && scheduler === null &&
			!Number.isFinite(recordedMaintenance.nextRequestedAt())) {
			if (importProbeVerifying) return;
			// File organizing the user queued goes before automatic full-file reads (TS analysis, thumbnails, imports).
			if (!importsBlocked && startQueuedFileOrganize()) return;
			if (!importsBlocked && recordedMaintenance.runNextImportMatch?.()) return;
			if (!importsBlocked && recordedMaintenance.runNextSplit()) return;
			const { candidate: thumbnail, library: libraryThumbnail } = recordedMaintenance.thumbnailSummary();
			const ts = autoTsAnalysisEnabled ? nextAutoTsCandidate() : null;
			const candidates = { thumbnail, ts };
			const kinds = lastAutomaticPostProcessing === 'ts' ? ['thumbnail', 'ts'] : ['ts', 'thumbnail'];
			kinds.sort((a, b) => Number(candidates[a]?.importSource === 'ts') - Number(candidates[b]?.importSource === 'ts'));
			let folderChecked = false;
			for (const kind of kinds) {
				if (!candidates[kind]) continue;
				if (importsBlocked && candidates[kind].importSource === 'ts') continue;
				if (!folderChecked && candidates[kind].importSource === 'ts') {
					folderChecked = true;
					if (durationProbeQueue.length && delay === 0) break;
					if (recordedMaintenance.runNextHandoffProbe?.()) return;
					if (recordedMaintenance.runNextFolderImport()) return;
				}
				if (candidates[kind].importSource === 'ts' && durationProbeQueue.length && delay === 0) break;
				const started = kind === 'thumbnail' ? thumbnail && recordedMaintenance.startAutoThumbnail(thumbnail) :
					ts && recordedMaintenance.startAuto(ts);
				if (started) { lastAutomaticPostProcessing = kind; break; }
			}
			if (!importsBlocked && !recordedMaintenance.isBusy() && !durationProbeQueue.length &&
				recordedMaintenance.runNextHandoffProbe?.()) return;
			if (!importsBlocked && !recordedMaintenance.isBusy() && durationProbeQueue.length && delay === 0) {
				startDurationProbe(durationProbeQueue.shift());
				return;
			}
			if (!folderChecked && !recordedMaintenance.isBusy() && recordedMaintenance.runNextFolderImport()) return;
			// Library MP4s come last: nothing else waits for their thumbnails.
			if (!recordedMaintenance.isBusy() && libraryThumbnail && recordedMaintenance.startLibraryThumbnail(libraryThumbnail)) return;
			if (!recordedMaintenance.isBusy() && (thumbnail || libraryThumbnail) && delay > 0) wakePostProcessing(delay);
		}
	}
}

function startQueuedFileOrganize() {
	if (!recordedFolderApply.queued() || recordedCommandsInFlight || recordedCommandQueue.length) return false;
	try { return recordedFolderApply.startQueued() !== null; }
	catch (error) {
		if (error.statusCode !== 409) operatorLog('WARNING: queued file organizing could not start: ' + error.message);
		return false;
	}
}

function scheduleMatchLedgerUpdate(reason, sourceAt) {
	if (shutdownStarted) return;
	if (!matchLedgerUpdateReason) {
		const requestedAt = Date.now();
		// A recording's close callback can queue its probe before its ledger save
		// requests match. Keep that batch ahead of its own thumbnails either way.
		matchLedgerPendingAt = Number.isFinite(sourceAt) && sourceAt > 0 ? Math.min(requestedAt, sourceAt) : requestedAt;
		matchLedgerProbesRemaining = null;
		matchLedgerReadyAt = requestedAt +
			(Number(config.matchUpdateDelayMs) >= 0 ? Number(config.matchUpdateDelayMs) : 3000);
	}
	if (reason !== 'TS import' || !matchLedgerUpdateReason) {
		matchLedgerUpdateReason = reason || matchLedgerUpdateReason || 'scheduled';
	}
	wakePostProcessing();
}

function scheduleMatchAfterRecordingRemoval(program) {
	// An ended reservation may still be RESERVED from the last MATCH build.
	if (program.end < Date.now()) scheduleMatchLedgerUpdate('unrecorded finalize');
}

function compactMatchOutput(stdout) {
	const compacted = matchOutput.compactKeepRecordedStatus(stdout);
	const lines = compacted.lines;
	const summary = {};
	const keepRecordedOverMissed = compacted.keepRecordedOverMissed;
	let cleanup = null;
	let oldNgRemoved = null;
	let inSummary = false;
	let messages = [];

	lines.forEach(line => {
		let m;

		if (line === '---- match summary ----') {
			inSummary = true;
			return;
		}

		m = line.match(/^MATCH_PRUNE_OLD_NG removed=(\d+)/);
		if (m) {
			oldNgRemoved = Number(m[1]);
			return;
		}

		m = line.match(/^RECORDED_HISTORY_CLEANUP days=(\d+) cutoff=(.+?) keep=(\d+) removed=(\d+)/);
		if (m) {
			cleanup = {
			days: Number(m[1]),
			cutoff: m[2],
			keep: Number(m[3]),
			removed: Number(m[4])
			};
			return;
		}

		m = line.match(/^([a-zA-Z0-9_()]+):\s*(.*)$/);
		if (inSummary && m) {
			summary[m[1]] = m[2];
			return;
		}

		messages.push(line);
	});

	if (Object.keys(summary).length > 0 || keepRecordedOverMissed > 0 || cleanup || oldNgRemoved !== null) {
		const parts = [];

		if (typeof summary.total !== 'undefined') { parts.push('total=' + summary.total); }
		if (typeof summary.recorded_all !== 'undefined') { parts.push('recorded=' + summary.recorded_all); }
		if (typeof summary.reserves2_all !== 'undefined') { parts.push('reserves2=' + summary.reserves2_all); }
		if (keepRecordedOverMissed > 0) { parts.push('keep_recorded_over_missed=' + keepRecordedOverMissed); }
		if (oldNgRemoved !== null) { parts.push('prune_old_ng=' + oldNgRemoved); }
		if (cleanup) { parts.push('cleanup_keep=' + cleanup.keep); parts.push('cleanup_removed=' + cleanup.removed); }
		if (typeof summary.saved !== 'undefined') { parts.push('saved=' + summary.saved); }

		if (parts.length > 0) {
			operatorLog('MATCH: updated ' + parts.join(' '));
		}

		if (config.matchVerbose === true) {
			const verboseParts = [];

			[ 'initial_build', 'read_days', 'keep_days', 'keep_months_compat', 'recorded_win', 'reserves2_win', 'window_by_key', 'reserves2_key_fallback', 'reserves2_key_mismatch', 'update_cutoff_day_start(JST)', 'keep_cutoff_month_start(JST)' ].forEach(key => {
				if (typeof summary[key] !== 'undefined') {
					verboseParts.push(key + '=' + summary[key]);
				}
			});

			if (cleanup) {
				verboseParts.push('cleanup_days=' + cleanup.days);
				verboseParts.push('cleanup_cutoff=' + cleanup.cutoff);
			}

			if (verboseParts.length > 0) {
				operatorLog('MATCH: detail ' + verboseParts.join(' '));
			}
		}
	}

	messages.forEach(line => {
		operatorLog('MATCH: ' + line);
	});
}

function emitMatchProcessOutput(commandProcess) {
	if (!commandProcess) {
		return;
	}

	compactMatchOutput(commandProcess.stdout || '');

	String(commandProcess.stderr || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).forEach(line => {
		operatorLog('MATCH STDERR: ' + line);
	});
}

// match.json を更新する
function updateMatchLedger(reason) {
	const appMatchingFile = __dirname + '/app-matching.js';
	const startedAt = Date.now();
	let child = null;
	let settled = false;
	let spawnError = null;
	let stdout = '';
	let stderr = '';
	function complete(code, signal) {
		if (settled) return;
		settled = true;
		matchLedgerProcess = null;
		if (!shutdownStarted) rememberPostProcessing('match', reason || 'match更新',
			spawnError || code !== 0 || signal ? 'failed' : 'complete', startedAt);
		emitMatchProcessOutput({ stdout, stderr });
		operatorLog('MATCH EXIT: pid=' + (child && child.pid || '-') +
			' elapsed_ms=' + (Date.now() - startedAt) + ' code=' + code + ' signal=' + (signal || '-'));
		if (spawnError || code !== 0 || signal) {
			operatorLog('WARNING: match.json update failed: ' +
				(spawnError ? spawnError.message : 'code=' + code + ' signal=' + signal));
		} else if (reason !== 'TS import') {
			externalNotifier.refreshOutcomes();
		}
		recordedMaintenance.importMatchFinished(spawnError || code !== 0 || signal ? null :
			() => reservationStore.readArray(MATCH_DATA_FILE));
		wakePostProcessing();
		recordedThumbnailGenerator.resume();
		completeOperatorShutdown();
	}
	try {
		if (!fs.existsSync(appMatchingFile)) throw new Error('app-matching.js is missing');
		operatorLog('RUN: ' + appMatchingFile + (reason ? ' (' + reason + ')' : ''));
		child = child_process.spawn(process.execPath, [
			appMatchingFile,
			'--recorded', RECORDED_DATA_FILE,
			'--recording', RECORDING_DATA_FILE,
			'--reserves2', RESERVES2_DATA_FILE,
			'--old-match', MATCH_DATA_FILE,
			'--output', MATCH_DATA_FILE,
			'--config', CONFIG_FILE
		], {
			cwd: __dirname, stdio: [ 'ignore', 'pipe', 'pipe' ],
			// A stuck optional worker must not hold the other post-processing jobs
			// indefinitely. Five minutes allows ample headroom over observed ~35s.
			timeout: 5 * 60 * 1000, killSignal: 'SIGKILL'
		});
		matchLedgerProcess = child;
		child.once('error', error => { spawnError = error; });
		child.once('close', complete);
		lowerPostProcessingPriority(child, 'match');
		// Drain both pipes even if verbose output exceeds the retained log tail.
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-1024 * 1024); });
		child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-64 * 1024); });
	} catch (error) {
		spawnError = error;
		if (child) {
			try { child.kill('SIGTERM'); } catch (_) {}
		} else complete(null, null);
	}
}

// JSON配列ファイルが未作成の場合だけ初期化する
// 既存ファイルが壊れている場合は上書きせず、各読み込み側の検知に任せる
function ensureJsonArrayFile(file) {
	if (fs.existsSync(file)) {
		return;
	}

	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, '[]');
	operatorLog('INIT JSON: ' + file);
}


// 録画保存先ディレクトリを正規化する
function normalizeRecordedDir(dir) {
	dir = String(dir || '').trim();

	if (dir === '') {
		return '';
	}

	return dir.replace(/\/+$/, '') + '/';
}

// 録画ファイル名を保存先ディレクトリからの相対パスとして正規化する
function normalizeRecordedName(name) {
	name = String(name || '').trim();

	// recordedFormat 側の先頭スラッシュは絶対パス扱いにせず、保存先配下の相対パスとして扱う
	return name.replace(/^\/+/, '');
}

// 録画保存先ディレクトリと録画ファイル名を結合する
function joinRecordedPath(dir, name) {
	dir = normalizeRecordedDir(dir);
	name = normalizeRecordedName(name);

	return dir + name;
}

// 録画保存先ディレクトリを取得する
function getRecordedDir(program) {
	if (program && typeof program.recordedDir === 'string' && program.recordedDir.trim() !== '') {
		return normalizeRecordedDir(program.recordedDir);
	}

	return normalizeRecordedDir(config.recordedDir);
}

const RECORDING_FILENAME_PREFIX = '【録画中】';

// 録画保存先パスを取得する
function getRecordedPath(program, useRecordingPrefix = true, options = {}) {
	const format = options.format || program.recordedFormat || config.recordedFormat;
	const recordedName = chinachu.formatRecordedName(program, format, {
		series: options.series,
		requireCompleteName: options.requireCompleteName,
		filenamePrefix: useRecordingPrefix && config.recordingFilenamePrefixEnabled === true ? RECORDING_FILENAME_PREFIX : '',
		replaceEnclosingCharacters: config.recordedNameReplaceEnclosingCharacters === true ||
			config.needToReplaceEnclosingCharacters === true,
		enclosingCharacterMap: config.recordedNameEnclosingCharacterMap || null
	});
	return recordedName === null ? null : joinRecordedPath(getRecordedDir(program), recordedName);
}

// ファイル名確定は、その予定をrecording.jsonに記録してから行う。
function recordingFilenameIdentity(filename) {
	try {
		const stat = fs.lstatSync(filename, { bigint: true });
		if (!stat.isFile()) throw new Error('not a regular recording file: ' + filename);
		return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
	} catch (error) {
		if (error.code === 'ENOENT') return null;
		throw error;
	}
}

function syncRecordingFilenameDirectory(filename) {
	const descriptor = fs.openSync(path.dirname(filename), 'r');
	try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

function finalizeRecordingFilename(program) {
	const source = program.recorded;
	const target = program._operatorFilenameFinalTarget;
	if (!target) return true;
	let identity = program._operatorFilenameFinalIdentity;
	const finish = filename => {
		program.recorded = filename;
		delete program._operatorFilenameFinalTarget;
		delete program._operatorFilenameFinalIdentity;
		return true;
	};
	try {
		const current = recordingFilenameIdentity(source);
		if (!current || identity && current !== identity) {
			if (identity && recordingFilenameIdentity(target) === identity) return finish(target);
			throw new Error('recording identity cannot be verified');
		}
		identity = current;
		if (path.basename(source) === path.basename(target)) {
			const sourceDir = fs.statSync(path.dirname(source), { bigint: true });
			const targetDir = fs.statSync(path.dirname(target), { bigint: true });
			if (sourceDir.dev === targetDir.dev && sourceDir.ino === targetDir.ino) return finish(source);
		}

		// The stream has closed. Persist its identity before removing either name.
		if (!program._operatorFilenameFinalIdentity) {
			program._operatorFilenameFinalIdentity = identity;
			writeRecordingData();
		}
		try { fs.linkSync(source, target); } // Only this operation claims the new name.
		catch (error) { if (error.code !== 'EEXIST') throw error; }
		if (recordingFilenameIdentity(target) !== identity) throw new Error('recording rename target exists: ' + target);
		syncRecordingFilenameDirectory(target);
		if (recordingFilenameIdentity(source) !== identity || recordingFilenameIdentity(target) !== identity) {
			throw new Error('recording changed before unlink');
		}
		fs.unlinkSync(source);
		syncRecordingFilenameDirectory(source);
		operatorLog('RENAME: ' + source + ' -> ' + target);
		return finish(target);
	} catch (error) {
		operatorLog('WARNING: recording rename failed: ' + source + ' (' + error.message + ')');
		try {
			if (identity && recordingFilenameIdentity(source) === identity) return finish(source);
			if (identity && recordingFilenameIdentity(target) === identity) return finish(target);
		} catch (verifyError) {
			operatorLog('WARNING: recording rename verification failed: ' + verifyError.message);
		}
		operatorLog('ERROR: pending recording rename needs recovery: ' + source + ' / ' + target);
		return false;
	}
}

function recordingFinalName(recordedPath) {
	const name = path.basename(recordedPath);
	if (!name.startsWith(RECORDING_FILENAME_PREFIX) || name === RECORDING_FILENAME_PREFIX) return null;
	return recordedPath.slice(0, -name.length) + name.slice(RECORDING_FILENAME_PREFIX.length);
}

// WUIのシリーズ管理Workerが公開した確定TID。新しい台帳は作らない。
const recordedFolderOrganizer = require('./lib/recorded-folder-organizer');
let recordedSeriesIndex = new Map();
// Being received; replaces the index above only when complete.
let pendingSeriesIndex = null;
let pendingSeriesGeneration = '';

function completedRecordedPath(program) {
	const source = program.recorded;
	const withoutPrefix = program._operatorFilenamePrefixApplied === true ? recordingFinalName(source) || source : source;
	if (config.recordedFolderOrganizeEnabled !== true) return withoutPrefix === source ? null : withoutPrefix;
	const root = path.resolve(getRecordedDir(program));
	if (path.dirname(path.resolve(source)) !== root) return withoutPrefix === source ? null : withoutPrefix;
	try {
		const selection = recordedFolderOrganizer.chooseRecordedFolder({
			program, sourcePath: withoutPrefix, root,
			folderNames: recordedFolderOrganizer.listExistingFolders(root),
			recorded, series: recordedSeriesIndex.get(String(program.id)) || null,
			seriesByRecordedId: recordedSeriesIndex,
			order: config.recordedFolderOrganizeOrder || 'filename',
			createFolders: config.recordedFolderCreateEnabled === true
		});
		// When the folder cannot be made, the catch below leaves the recording where it is.
		if (selection?.create) {
			fs.mkdirSync(selection.directoryPath);
			operatorLog('MKDIR: ' + selection.directoryPath);
		}
		if (selection) return path.join(selection.directoryPath, path.basename(withoutPrefix));
	} catch (error) {
		operatorLog('WARNING: recorded folder selection failed: ' + error.message);
	}
	return withoutPrefix === source ? null : withoutPrefix;
}

// 既存のOperator Unix socket経由で、小さな単位の確定TID索引を受け取る。
function updateRecordedSeriesIndex(message) {
	if (config.recordedFolderOrganizeEnabled !== true) return { accepted: false };
	if (typeof message.generation !== 'string' || !message.generation ||
		!Array.isArray(message.entries) || message.entries.length > 512) return { accepted: false };
	if (message.reset === true) {
		pendingSeriesIndex = new Map();
		pendingSeriesGeneration = message.generation;
	}
	if (!pendingSeriesIndex || pendingSeriesGeneration !== message.generation) return { accepted: false };
	for (const row of message.entries) {
		if (!Array.isArray(row) || row.length !== 3 || typeof row[0] !== 'string' ||
			!row[0] || !Number.isSafeInteger(row[1]) || row[1] <= 0 || typeof row[2] !== 'string') continue;
		pendingSeriesIndex.set(row[0], { tid: row[1], title: row[2] });
	}
	if (message.last === true) {
		recordedSeriesIndex = pendingSeriesIndex;
		pendingSeriesIndex = null;
	}
	return { accepted: true };
}

// expectedMount / root filesystem guardと、Low対象filesystemの録画開始guardを適用する。
// 未設定の従来録画先にはmount必須条件やroot領域保護を適用しない。
function ensureRecordingDestinationHealthy(program, allowCreate, options) {
	options = options || {};
	if (program && typeof program.recordedDirId === 'string' && program.recordedDirId.trim() !== '' &&
		(typeof program.recordedDir !== 'string' || program.recordedDir.trim() === '')) {
		const now = Date.now();
		if (!program._storageHealthRetryAt || now >= program._storageHealthRetryAt) {
			operatorLog('WARNING: Recording destination blocked by Storage Health: unresolved recordedDirId `' +
				program.recordedDirId + '`; default fallback is disabled.');
			Object.defineProperty(program, '_storageHealthRetryAt', {
				enumerable: false,
				configurable: true,
				writable: true,
				value: now + 5000
			});
		}
		return false;
	}

	const destination = storageHealth.findDestination(config, program);
	if (!destination) {
		return false;
	}

	const cachedGroup = storageMonitor.getByDestination(destination);
	const cleanupState = cachedGroup && storageCleanupState[cachedGroup.filesystemKey];
	let health = storageMonitor.check(destination, {
		now: Date.now(),
		force: options.force === true,
		refreshAfterMs: cleanupState && cleanupState.awaitingCapacityRefresh === true ? 1000 : undefined
	});

	if (allowCreate && health.status === 'missing' && health.canCreate) {
		try {
			operatorLog('MKDIR: ' + destination.path);
			fs.mkdirSync(destination.path, { recursive: true });
			health = storageMonitor.check(destination, { now: Date.now(), force: true });
		} catch (error) {
			health.status = error.code === 'EROFS' ? 'read-only' : 'unknown';
			health.detail = error.message;
		}
	}

	if (health.filesystemKey) {
		Object.defineProperty(program, '_storageFilesystemKey', {
			enumerable: false,
			configurable: true,
			writable: true,
			value: health.filesystemKey
		});
	}

	if (health.filesystemKey && health.capacityCheckedAt) {
		handleStorageGroup(health, options.recordingEvent);
	} else {
		persistStorageRuntimeState();
	}

	if (health.stopNewRecordings === true) {
		const now = Date.now();
		if (!program || !program._storageHealthRetryAt || now >= program._storageHealthRetryAt) {
			operatorLog('WARNING: Recording destination blocked by Storage: ' + destination.path +
				' (' + (health.phase || health.status || 'unknown') + ', action=' + storageLowSpaceAction + ')');
			if (program) {
				Object.defineProperty(program, '_storageHealthRetryAt', {
					enumerable: false,
					configurable: true,
					writable: true,
					value: now + 5000
				});
			}
		}
		return false;
	}

	if (health.status === 'ok' || health.status === 'low-space') {
		return true;
	}

	const now = Date.now();
	if (!program || !program._storageHealthRetryAt || now >= program._storageHealthRetryAt) {
		operatorLog('WARNING: Recording destination blocked by Storage Health: ' + destination.path +
			' (' + health.status + (health.detail ? ': ' + health.detail : '') + ')');
		if (program) {
			Object.defineProperty(program, '_storageHealthRetryAt', {
				enumerable: false,
				configurable: true,
				writable: true,
				value: now + 5000
			});
		}
	}
	return false;
}

// 録画保存先HDDを起こす対象か確認する
function shouldWakeRecordedStorage(program) {
	if (recordedStorageWakeupBeforeTime <= 0) {
		return false;
	}

	if (!program || !program.id || !program.start) {
		return false;
	}

	if (program.isSkip) {
		return false;
	}

	if (clock > program.end) {
		return false;
	}

	const remainTime = program.start - clock;

	if (!(remainTime > 0 && remainTime <= recordedStorageWakeupBeforeTime)) {
		return false;
	}

	if (recordedStorageWakeupHistory[program.id]) {
		return false;
	}

	return !isRecorded(program) && !isRecording(program);
}

// 録画保存先HDD起動履歴を掃除する
function cleanupRecordedStorageWakeupHistory() {
	const activeProgramIds = {};

	for (let i = 0, l = reserves.length; i < l; i++) {
		if (reserves[i] && reserves[i].id && clock <= reserves[i].end) {
			activeProgramIds[reserves[i].id] = true;
		}
	}

	Object.keys(recordedStorageWakeupHistory).forEach(id => {
		if (!activeProgramIds[id]) {
			delete recordedStorageWakeupHistory[id];
		}
	});
}

// 録画保存先HDDを起こす
// 実録画ファイル名の末尾に一時ファイル名を付け、短い内容を書き込んですぐ削除する。
function wakeRecordedStorage(program) {
	let wakeFile = null;

	try {
		if (!ensureRecordingDestinationHealthy(program, true)) {
			return false;
		}
		const recPath = getRecordedPath(program);
		const targetDir = path.dirname(recPath);

		if (!fs.existsSync(targetDir)) {
			operatorLog('MKDIR: ' + targetDir);
			fs.mkdirSync(targetDir, { recursive: true });
		}

		wakeFile = recPath + '.chinachu-wakeup.tmp';

		fs.writeFileSync(wakeFile, [
			Date.now(),
			program.id,
			program.title || ''
		].join('\t'));
		fs.unlinkSync(wakeFile);

		operatorLog('WAKE: recorded storage ' + wakeFile);
		return true;
	} catch (e) {
		try {
			if (wakeFile && fs.existsSync(wakeFile)) {
				fs.unlinkSync(wakeFile);
			}
		} catch (_) {}

		operatorLog('WARNING: recorded storage wake failed: ' + e.message);
		return false;
	}
}

// 予約一覧から、録画開始前HDD起動対象を巡回する
function wakeReservedRecordedStorage() {
	if (recordedStorageWakeupBeforeTime <= 0) {
		return;
	}

	cleanupRecordedStorageWakeupHistory();

	for (let i = 0, l = reserves.length; i < l; i++) {
		const program = reserves[i];

		if (!shouldWakeRecordedStorage(program)) {
			continue;
		}

		if (wakeRecordedStorage(program)) {
			recordedStorageWakeupHistory[program.id] = true;
		}
	}
}

// 録画中番組をNG扱いにする
function markRecordingNg(program, reason) {
	if (!program) {
		return;
	}

	if (!program._operatorNg) externalNotifier.finish(program.operatorAbort ? 'abort' : 'failure', program, reason || 'NG RECORDING');
	try {
		Object.defineProperty(program, '_operatorNg', {
			enumerable: false,
			configurable: true,
			value: reason || 'NG RECORDING'
		});
	} catch (e) {
		// 既に定義済みの場合は無視する
	}
}

// 録画中リストから削除する
function removeRecording(programId, reason) {
	let removed;

	for (let i = recording.length - 1; i >= 0; i--) {
		if (recording[i].id !== programId) {
			continue;
		}

		operatorLog((reason || 'REMOVE RECORDING') + ': ' + printProgram(recording[i]));
		[removed] = recording.splice(i, 1);
	}

	if (removed) {
		writeRecordingData();
		scheduleMatchAfterRecordingRemoval(removed);
	}
}

// 手動予約はskipではなく予約解除として扱う。
// 録画開始後のfinalizeと、ユーザーによるstream取得前の停止で同じ削除処理を使う。
async function removeManualReserve(program) {
	if (!program || !program.isManualReserved) {
		return false;
	}

	try {
		return await reservationStore.withLockAsync(RESERVES_DATA_FILE, () => {
			const latestReserves = reservationStore.readArray(RESERVES_DATA_FILE);

			for (let i = 0, l = latestReserves.length; i < l; i++) {
				if (latestReserves[i].id !== program.id || !latestReserves[i].isManualReserved) {
					continue;
				}

				latestReserves.splice(i, 1);
				reservationStore.writeArrayAtomic(RESERVES_DATA_FILE, latestReserves);
				reserves = latestReserves;
				operatorLog('WRITE: ' + RESERVES_DATA_FILE);
				return true;
			}

			return false;
		});
	} catch (error) {
		operatorLog('WARNING: manual reserve removal failed: ' + error.message);
		throw error;
	}

}

// ストリームを安全に中止する
function safeAbortStream(stream, reason) {
	if (!stream) {
		return;
	}

	try {
		if (typeof stream.unpipe === 'function') {
			stream.unpipe();
		}
	} catch (e) {
		operatorLog('WARNING: stream unpipe failed: ' + e.message);
	}

	try {
		if (stream.req && typeof stream.req.abort === 'function') {
			stream.req.abort();
		} else if (typeof stream.destroy === 'function') {
			stream.destroy();
		}
	} catch (e) {
		operatorLog('WARNING: ' + (reason || 'stream abort') + ' failed: ' + e.message);
	}
}

// Use the same explicit protection flag as reservation generation.
function boundaryOverride(program) {
	return reservationStore.isRecordingHandoffProtected(program);
}

// Mirakurunは優先度の差だけで、残り時間を見ずに録画を止める。競合していても差をつけない。
function getRecordingPriority(program) {
	return program.priority || recordingPriority;
}

function mayHandoffEndEarly(current, next) {
	const currentProtected = boundaryOverride(current);
	const nextProtected = boundaryOverride(next);
	if (currentProtected !== nextProtected) return nextProtected;
	return config.recordingBoundaryPolicy === 'start';
}

// 同一チャンネルの予約か確認する
function isSameChannelProgram(a, b) {
	if (!a || !b || !a.channel || !b.channel) {
		return false;
	}

	return (
		a.channel.type === b.channel.type &&
		String(a.channel.channel || '') === String(b.channel.channel || '')
	);
}

// チャンネル切替のため末尾切れ候補になる録画を探す
// チューナー不足時だけ、終了直前かつ実際に解放できるチューナーの録画を対象にする。
function canHandoffTuner(current, nextType, tuners) {
	if (!Array.isArray(tuners) || !current.mirakurunStreamPath) return false;
	const matches = tuners.filter(tuner => Array.isArray(tuner?.users) &&
		tuner.users.some(user => user?.url === current.mirakurunStreamPath));
	if (matches.length !== 1) return false;
	const tuner = matches[0];
	// Closing one service cannot release a tuner still shared by another user.
	return tuner.isAvailable !== false && tuner.isDisabled !== true &&
		Array.isArray(tuner.types) && tuner.types.includes(current.channel.type) && tuner.types.includes(nextType) &&
		tuner.users.length === 1;
}

function getHandoffEndLackCandidateInfo(nextProgram, tuners = null) {
	let candidate = null;
	let candidateRemainSeconds = Infinity;
	let skipped = null;
	let skippedRemainSeconds = Infinity;
	let needsTunerInfo = false;
	const nextType = nextProgram && nextProgram.channel && nextProgram.channel.type;

	for (let i = 0, l = recording.length; i < l; i++) {
		const current = recording[i];
		const remainSeconds = getEarlyFinishSeconds(current, clock);

		if (!current || current.id === (nextProgram && nextProgram.id)) {
			continue;
		}

		if (!current._stream || current._stream.destroyed || current.operatorRecordingEnd ||
			current._operatorHistoryPending || current.operatorResumePending || current._operatorNg || current._operatorAbort || current._operatorEndLack) {
			continue;
		}

		if (!mayHandoffEndEarly(current, nextProgram)) {
			continue;
		}

		if (isSameChannelProgram(current, nextProgram)) {
			continue;
		}

		// 既に終了時刻を過ぎている番組はLACKではなく通常終了/固着掃除側に任せる。
		if (!current.end || Number(current.end) <= clock) {
			continue;
		}

		const currentType = current.channel && current.channel.type;
		if (typeof currentType !== 'string' || !currentType || typeof nextType !== 'string' || !nextType) {
			continue;
		}
		if (remainSeconds <= prepTime / 1000) {
			if (tuners === null) { needsTunerInfo = true; continue; }
			if (!canHandoffTuner(current, nextType, tuners)) continue;
			if (!candidate || Number(boundaryOverride(current)) < Number(boundaryOverride(candidate)) ||
				(boundaryOverride(current) === boundaryOverride(candidate) && remainSeconds < candidateRemainSeconds)) {
				candidate = current;
				candidateRemainSeconds = remainSeconds;
			}
			continue;
		}

		if (!skipped || remainSeconds < skippedRemainSeconds) {
			skipped = current;
			skippedRemainSeconds = remainSeconds;
		}
	}

	return {
		candidate: candidate,
		candidateRemainSeconds: candidateRemainSeconds,
		skipped: skipped,
		skippedRemainSeconds: skippedRemainSeconds,
		needsTunerInfo: needsTunerInfo
	};
}

function logHandoffEndLackSkip(info, nextProgram) {
	if (!info || !info.skipped) {
		return;
	}

	operatorLog('HANDOFF END LACK SKIP: tuner shortage but candidate remains ' +
		formatSecondsForLog(info.skippedRemainSeconds) + ', over limit ' +
		formatSecondsForLog(prepTime / 1000) + ': ' +
		printProgram(info.skipped) + (nextProgram ? ' -> ' + printProgram(nextProgram) : ''));
}

function isTunerShortageError(err) {
	const statusCode = Number(err && (err.statusCode || err.status) || 0);
	const reason = err && (err.statusMessage || err.statusText || (err.body && err.body.reason));
	// Mirakurunは資源不足だけをこのreasonの503で返す。
	// 現行clientのstream取得ではHTTPエラーがmessageだけのErrorに変換される。
	return (statusCode === 503 && reason === 'Tuner Resource Unavailable') ||
		/^Bad status respond \(503 Tuner Resource Unavailable\)\.$/.test(String(err && err.message || ''));
}

function getEarlyFinishSeconds(program, at) {
	const end = Number(program && program.end || 0);
	const finishAt = Number(at || Date.now());

	if (!end || finishAt >= end) {
		return 0;
	}

	return Math.ceil((end - finishAt) / 1000);
}

function formatSecondsForLog(seconds) {
	seconds = Math.max(0, Math.floor(Number(seconds) || 0));

	if (seconds >= 60) {
		return Math.floor(seconds / 60) + '分' + ('0' + (seconds % 60)).slice(-2) + '秒';
	}

	return seconds + '秒';
}


// Mirakurun APIからJSONを1回取得する
function getMirakurunJson(endpoint, timeoutMs) {
	return new Promise((resolve) => {
		timeoutMs = Number(timeoutMs) || 1000;

		let finished = false;
		let req = null;
		let chunks = [];
		const requestPath = mirakurunDropWatch.getApiRequestPath(mirakurun, endpoint);

		function done(err, data) {
			if (finished) {
				return;
			}

			finished = true;
			clearTimeout(timer);

			try {
				if (req) {
					req.destroy();
				}
			} catch (_) {}

			if (err) {
				resolve({
					ok: false,
					error: err.message,
					path: requestPath
				});
				return;
			}

			resolve({
				ok: true,
				data: data,
				path: requestPath
			});
		}

		const timer = setTimeout(() => {
			done(new Error('timeout'));
		}, timeoutMs);

		try {
			if (mirakurunDropWatch.usesUnixSocket(mirakurun)) {
				req = http.request({
					socketPath: mirakurun.socketPath,
					path: requestPath,
					method: 'GET',
					headers: {
						'User-Agent': mirakurun.userAgent || 'Chinachu operator'
					}
				}, handleResponse);
			} else {
				const baseUrl = new URL(mirakurunPath);
				const client = baseUrl.protocol === 'https:' ? https : http;

				baseUrl.pathname = requestPath;
				baseUrl.search = '';

				req = client.request(baseUrl, {
					method: 'GET',
					headers: {
						'User-Agent': mirakurun.userAgent || 'Chinachu operator'
					}
				}, handleResponse);
			}

			req.on('error', err => done(err));
			req.end();
		} catch (e) {
			done(e);
		}

		function handleResponse(res) {
			res.on('data', chunk => chunks.push(chunk));
			res.on('end', () => {
				try {
					if (res.statusCode < 200 || res.statusCode >= 300) {
						done(new Error('HTTP ' + res.statusCode));
						return;
					}

					done(null, JSON.parse(Buffer.concat(chunks).toString('utf8')));
				} catch (e) {
					done(e);
				}
			});
		}
	});
}

function readBroadcastClockState() {
	try {
		const state = JSON.parse(fs.readFileSync(BROADCAST_CLOCK_STATE_FILE, 'utf8'));
		if (!state || state.schemaVersion !== 1 || !Number.isFinite(state.nextAttemptAt) || typeof state.warningActive !== 'boolean') {
			throw new Error('invalid state');
		}
		const lastSuccess = getBroadcastClockLastSuccess(state);
		if (lastSuccess) state.lastSuccess = lastSuccess;
		state.warningActive = lastSuccess ? isBroadcastClockWarning(lastSuccess) : false;
		return state;
	} catch (error) {
		if (error.code === 'ENOENT') {
			return null;
		}
		broadcastClockStateWritable = false;
		operatorLog('[BroadcastClock] ERROR: state read failed; existing file will not be overwritten: ' + error.message);
		return null;
	}
}

function getBroadcastClockDiffMs(result) {
	if (result && Number.isFinite(result.diffMs)) return Number(result.diffMs);
	if (result && Number.isFinite(result.diffSeconds)) return Number(result.diffSeconds) * 1000;
	return null;
}

function isBroadcastClockSuccess(result) {
	return !!result && Number.isFinite(getBroadcastClockDiffMs(result)) &&
		Number.isFinite(Date.parse(result.observedAt)) &&
		['TDT', 'TOT'].includes(result.source) && Number(result.sampleCount) >= BROADCAST_CLOCK_SAMPLES;
}

function getBroadcastClockLastSuccess(state) {
	if (isBroadcastClockSuccess(state && state.lastSuccess)) return state.lastSuccess;
	if (isBroadcastClockSuccess(state && state.lastResult)) return state.lastResult;
	return null;
}

function isBroadcastClockWarning(result) {
	const diffMs = getBroadcastClockDiffMs(result);
	return diffMs !== null && (diffMs <= -BROADCAST_CLOCK_WARNING_MS || diffMs >= BROADCAST_CLOCK_WARNING_MS);
}

function getBroadcastClockJstParts(at) {
	const date = new Date(Number(at) + BROADCAST_CLOCK_JST_OFFSET_MS);
	return {
		year: date.getUTCFullYear(),
		month: date.getUTCMonth(),
		date: date.getUTCDate(),
		hour: date.getUTCHours(),
		minute: date.getUTCMinutes()
	};
}

function getBroadcastClockSlotKey(at) {
	const parts = getBroadcastClockJstParts(at);
	if (!BROADCAST_CLOCK_SLOT_HOURS.includes(parts.hour) || parts.minute < 40 || parts.minute > 49) return null;
	return [
		parts.year,
		String(parts.month + 1).padStart(2, '0'),
		String(parts.date).padStart(2, '0'),
		String(parts.hour).padStart(2, '0')
	].join('-');
}

function getNextBroadcastClockAttempt(now, state) {
	const parts = getBroadcastClockJstParts(now);
	const lastSuccess = getBroadcastClockLastSuccess(state);
	const completedSlot = lastSuccess ? getBroadcastClockSlotKey(Date.parse(lastSuccess.observedAt)) : null;
	for (let dayOffset = 0; dayOffset < 3; dayOffset++) {
		for (let h = 0; h < BROADCAST_CLOCK_SLOT_HOURS.length; h++) {
			for (let m = 0; m < BROADCAST_CLOCK_SLOT_MINUTES.length; m++) {
				const candidate = Date.UTC(
					parts.year,
					parts.month,
					parts.date + dayOffset,
					BROADCAST_CLOCK_SLOT_HOURS[h] - 9,
					BROADCAST_CLOCK_SLOT_MINUTES[m]
				);
				if (candidate <= now) continue;
				if (completedSlot && getBroadcastClockSlotKey(candidate) === completedSlot) continue;
				return candidate;
			}
		}
	}
	throw new Error('failed to calculate next broadcast clock slot');
}

function formatBroadcastClockJst(at) {
	const date = new Date(Number(at) + BROADCAST_CLOCK_JST_OFFSET_MS);
	const pad = value => String(value).padStart(2, '0');
	return date.getUTCFullYear() + '/' + pad(date.getUTCMonth() + 1) + '/' + pad(date.getUTCDate()) + ' ' +
		pad(date.getUTCHours()) + ':' + pad(date.getUTCMinutes()) + ':' + pad(date.getUTCSeconds()) + ' JST';
}

function persistBroadcastClockState() {
	if (!broadcastClockStateWritable || !broadcastClockState) {
		return;
	}
	try {
		storageRuntimeState.atomicWriteJson(fs, BROADCAST_CLOCK_STATE_FILE, broadcastClockState);
	} catch (error) {
		operatorLog('[BroadcastClock] ERROR: state write failed: ' + error.message);
	}
}

function scheduleBroadcastClockObservation(at) {
	if (shutdownStarted) {
		return;
	}
	if (broadcastClockTimer !== null) {
		clearTimeout(broadcastClockTimer);
	}
	const delay = Math.max(1000, Number(at) - Date.now());
	broadcastClockTimer = setTimeout(() => {
		broadcastClockTimer = null;
		runBroadcastClockObservation();
	}, delay);
	broadcastClockTimer.unref?.();
}

function updateBroadcastClockState(status, result, successful) {
	const now = Date.now();
	broadcastClockState = Object.assign({
		schemaVersion: 1,
		warningActive: false
	}, broadcastClockState || {}, {
		status: status,
		updatedAt: new Date(now).toISOString()
	});
	if (result !== undefined) {
		broadcastClockState.lastResult = result;
	}
	if (successful === true) {
		broadcastClockState.lastSuccess = result;
	}
	broadcastClockState.nextAttemptAt = getNextBroadcastClockAttempt(now, broadcastClockState);
	persistBroadcastClockState();
	scheduleBroadcastClockObservation(broadcastClockState.nextAttemptAt);
	return broadcastClockState.nextAttemptAt;
}

function getBroadcastClockLocalDeferralReason(now, requiredRunMs) {
	if (recording.length > 0) {
		return 'recording-active';
	}
	const guardMs = BROADCAST_CLOCK_RESERVE_GUARD_MS + Math.max(0, Number(requiredRunMs) || 0);
	for (let i = 0; i < reserves.length; i++) {
		const program = reserves[i];
		if (!program || program.isSkip === true || !Number.isFinite(Number(program.start)) || !Number.isFinite(Number(program.end))) {
			continue;
		}
		if (Number(program.end) <= now) {
			continue;
		}
		if (Number(program.start) - now < guardMs) {
			return requiredRunMs ? 'insufficient-time-before-next-recording' : 'recording-reserved-within-10-minutes';
		}
	}
	return null;
}

function selectBroadcastClockChannel(tuners, channels) {
	if (!Array.isArray(tuners) || !Array.isArray(channels)) {
		return null;
	}
	const freeTuners = tuners.filter(tuner => tuner && tuner.isAvailable === true && tuner.isFree === true &&
		Array.isArray(tuner.users) && tuner.users.length === 0 && Array.isArray(tuner.types) && tuner.types.length > 0);
	if (freeTuners.length === 0) {
		return null;
	}
	return channels.find(channel => channel && channel.type === 'GR' &&
		(typeof channel.channel === 'string' || typeof channel.channel === 'number') &&
		(BROADCAST_CLOCK_GR_CHANNEL === null || String(channel.channel) === BROADCAST_CLOCK_GR_CHANNEL) &&
		freeTuners.some(tuner => tuner.types.indexOf(channel.type) !== -1)) || null;
}

function buildBroadcastClockToolArgs(channel) {
	const requestPath = mirakurunDropWatch.getApiRequestPath(
		mirakurun,
		'channels/' + encodeURIComponent(channel.type) + '/' + encodeURIComponent(String(channel.channel)) + '/stream'
	) + '?decode=0';
	const args = [
		BROADCAST_CLOCK_TOOL,
		'--samples', String(BROADCAST_CLOCK_SAMPLES),
		'--timeout', String(BROADCAST_CLOCK_TIMEOUT_MS),
		'--priority', String(BROADCAST_CLOCK_PRIORITY)
	];
	if (mirakurunDropWatch.usesUnixSocket(mirakurun)) {
		args.push('--socket-path', mirakurun.socketPath, '--request-path', requestPath);
	} else {
		const streamUrl = new URL(mirakurunPath);
		streamUrl.pathname = requestPath.split('?')[0];
		streamUrl.search = requestPath.indexOf('?') === -1 ? '' : requestPath.slice(requestPath.indexOf('?'));
		args.push('--url', streamUrl.toString());
	}
	return args;
}

function deferBroadcastClockObservation(reason) {
	const nextAt = updateBroadcastClockState('deferred', {
		checkedAt: new Date().toISOString(),
		reason: reason
	});
	operatorLog('[BroadcastClock] DEFER: ' + reason + '; NEXT: ' + formatBroadcastClockJst(nextAt));
}

function failBroadcastClockObservation(error) {
	const nextAt = updateBroadcastClockState('failed', {
		checkedAt: new Date().toISOString(),
		error: error.message
	});
	operatorLog('[BroadcastClock] ERROR: observation failed: ' + error.message + '; NEXT: ' + formatBroadcastClockJst(nextAt));
}

function handleBroadcastClockResult(result, channel) {
	if (!result || result.ok !== true || !Number.isFinite(result.diffMs) ||
		!['TDT', 'TOT'].includes(result.source) || result.sampleCount < BROADCAST_CLOCK_SAMPLES ||
		!Number.isFinite(Date.parse(result.broadcastTimeUtc)) || !Number.isFinite(Date.parse(result.systemTime))) {
		failBroadcastClockObservation(new Error('invalid or incomplete probe result'));
		return;
	}
	const diffMs = result.diffMs;
	const diffSeconds = diffMs / 1000;
	const warning = diffMs <= -BROADCAST_CLOCK_WARNING_MS || diffMs >= BROADCAST_CLOCK_WARNING_MS;
	const wasWarning = broadcastClockState && broadcastClockState.warningActive === true;
	if (warning && !wasWarning) {
		operatorLog('[BroadcastClock] WARN: server clock ' + (diffSeconds >= 0 ? 'ahead of' : 'behind') +
			' broadcast by ' + Math.abs(diffSeconds).toFixed(3) + ' seconds');
	} else if (!warning && wasWarning) {
		operatorLog('[BroadcastClock] RECOVERED: server clock is within +/-3 seconds; difference is ' +
			diffSeconds.toFixed(3) + ' seconds');
	} else if (!warning) {
		operatorLog('[BroadcastClock] OK: server clock is within +/-3 seconds; difference is ' +
			diffSeconds.toFixed(3) + ' seconds');
	}
	broadcastClockState = Object.assign({ schemaVersion: 1 }, broadcastClockState || {}, { warningActive: warning });
	const nextAt = updateBroadcastClockState(warning ? 'warning' : 'normal', {
		observedAt: new Date().toISOString(),
		channel: { type: channel.type, channel: String(channel.channel), name: channel.name || null },
		source: result.source,
		broadcastTimeUtc: result.broadcastTimeUtc,
		systemTimeUtc: result.systemTime,
		diffMs: diffMs,
		diffSeconds: diffSeconds,
		sampleCount: result.sampleCount
	}, true);
	operatorLog('[BroadcastClock] NEXT: ' + formatBroadcastClockJst(nextAt));
}

function startBroadcastClockProbe(channel) {
	const args = buildBroadcastClockToolArgs(channel);
	let stdout = '';
	let stderr = '';
	const child = child_process.spawn(process.execPath, args, {
		stdio: [ 'ignore', 'pipe', 'pipe' ]
	});
	broadcastClockProcess = child;
	operatorLog('[BroadcastClock] START: channel=' + channel.type + '/' + channel.channel +
		' samples=' + BROADCAST_CLOCK_SAMPLES + ' timeout=' + BROADCAST_CLOCK_TIMEOUT_MS + 'ms priority=' + BROADCAST_CLOCK_PRIORITY);
	const timeout = setTimeout(() => {
		child._broadcastClockFailure = new Error('probe timed out after ' + BROADCAST_CLOCK_TIMEOUT_MS + ' ms');
		try { child.kill('SIGTERM'); } catch (_) {}
	}, BROADCAST_CLOCK_TIMEOUT_MS);
	timeout.unref?.();
	child.stdout.on('data', chunk => {
		stdout += chunk.toString('utf8');
		if (stdout.length > 256 * 1024) {
			child._broadcastClockFailure = new Error('probe output exceeded limit');
			try { child.kill('SIGTERM'); } catch (_) {}
		}
	});
	child.stderr.on('data', chunk => {
		stderr += chunk.toString('utf8');
		if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
	});
	child.once('error', error => {
		clearTimeout(timeout);
		if (broadcastClockProcess === child) broadcastClockProcess = null;
		broadcastClockChecking = false;
		if (!shutdownStarted) failBroadcastClockObservation(error);
	});
	child.once('close', (code, signal) => {
		clearTimeout(timeout);
		if (broadcastClockProcess !== child) return;
		broadcastClockProcess = null;
		broadcastClockChecking = false;
		if (shutdownStarted) return;
		if (child._broadcastClockFailure) {
			failBroadcastClockObservation(child._broadcastClockFailure);
			return;
		}
		if (child._broadcastClockAbortReason) {
			deferBroadcastClockObservation(child._broadcastClockAbortReason);
			return;
		}
		if (code !== 0 || signal) {
			let detail = stderr.trim();
			try {
				const failure = JSON.parse(detail);
				detail = failure.error || detail;
			} catch (_) {}
			failBroadcastClockObservation(new Error(detail || ('probe exit=' + code + (signal ? ' signal=' + signal : ''))));
			return;
		}
		try {
			handleBroadcastClockResult(JSON.parse(stdout), channel);
		} catch (error) {
			failBroadcastClockObservation(new Error('probe output parse failed: ' + error.message));
		}
	});
}

async function runBroadcastClockObservation() {
	if (shutdownStarted || broadcastClockChecking || broadcastClockProcess) {
		return;
	}
	broadcastClockChecking = true;
	const now = Date.now();
	const nextAttemptAt = getNextBroadcastClockAttempt(now, broadcastClockState);
	broadcastClockState = Object.assign({ schemaVersion: 1, warningActive: false }, broadcastClockState || {}, {
		lastAttemptAt: now,
		nextAttemptAt: nextAttemptAt,
		status: 'checking',
		updatedAt: new Date(now).toISOString()
	});
	persistBroadcastClockState();
	try {
		const localReason = getBroadcastClockLocalDeferralReason(now, BROADCAST_CLOCK_TIMEOUT_MS);
		if (localReason) {
			broadcastClockChecking = false;
			deferBroadcastClockObservation(localReason);
			return;
		}
		const tunersResult = await getMirakurunJson('/tuners', 3000);
		if (!tunersResult.ok) throw new Error('tuner state unavailable: ' + tunersResult.error);
		const channelsResult = await getMirakurunJson('/channels', 3000);
		if (!channelsResult.ok) throw new Error('channel state unavailable: ' + channelsResult.error);
		if (shutdownStarted) {
			broadcastClockChecking = false;
			return;
		}
		const channel = selectBroadcastClockChannel(tunersResult.data, channelsResult.data);
		if (!channel) {
			broadcastClockChecking = false;
			deferBroadcastClockObservation(BROADCAST_CLOCK_GR_CHANNEL === null
				? 'no confirmed free tuner and GR channel'
				: 'configured channel GR/' + BROADCAST_CLOCK_GR_CHANNEL + ' is unavailable or has no confirmed free tuner');
			return;
		}
		const changedReason = getBroadcastClockLocalDeferralReason(Date.now(), BROADCAST_CLOCK_TIMEOUT_MS);
		if (changedReason) {
			broadcastClockChecking = false;
			deferBroadcastClockObservation(changedReason);
			return;
		}
		startBroadcastClockProbe(channel);
	} catch (error) {
		broadcastClockChecking = false;
		failBroadcastClockObservation(error);
	}
}

function abortBroadcastClockObservationIfNeeded() {
	if (!broadcastClockProcess) {
		return;
	}
	const reason = getBroadcastClockLocalDeferralReason(Date.now());
	if (!reason) {
		return;
	}
	broadcastClockProcess._broadcastClockAbortReason = reason;
	try { broadcastClockProcess.kill('SIGTERM'); } catch (error) {
		operatorLog('[BroadcastClock] ERROR: probe stop failed: ' + error.message);
	}
}

function startBroadcastClockMonitor() {
	broadcastClockState = readBroadcastClockState();
	if (!broadcastClockState) {
		broadcastClockState = {
			schemaVersion: 1,
			warningActive: false,
			status: 'scheduled',
			nextAttemptAt: 0,
			updatedAt: new Date().toISOString()
		};
	}
	if (!BROADCAST_CLOCK_ENABLED) {
		broadcastClockState.warningActive = false;
		broadcastClockState.status = 'disabled';
		broadcastClockState.nextAttemptAt = 0;
		broadcastClockState.updatedAt = new Date().toISOString();
		persistBroadcastClockState();
		operatorLog('[BroadcastClock] DISABLED: periodic TDT/TOT observation is off');
		return;
	}
	if (broadcastClockState.status === 'disabled') {
		broadcastClockState.status = broadcastClockState.warningActive ? 'warning' : 'scheduled';
	}
	broadcastClockState.nextAttemptAt = getNextBroadcastClockAttempt(Date.now(), broadcastClockState);
	broadcastClockState.updatedAt = new Date().toISOString();
	persistBroadcastClockState();
	scheduleBroadcastClockObservation(broadcastClockState.nextAttemptAt);
	operatorLog('[BroadcastClock] CONFIG: interval=' + BROADCAST_CLOCK_INTERVAL_HOURS + 'h channel=' +
		(BROADCAST_CLOCK_GR_CHANNEL === null ? 'auto (GR)' : 'GR/' + BROADCAST_CLOCK_GR_CHANNEL));
	operatorLog('[BroadcastClock] NEXT: ' + formatBroadcastClockJst(broadcastClockState.nextAttemptAt));
}

function stopBroadcastClockMonitor() {
	if (broadcastClockTimer !== null) {
		clearTimeout(broadcastClockTimer);
		broadcastClockTimer = null;
	}
	if (broadcastClockProcess) {
		broadcastClockProcess._broadcastClockAbortReason = 'operator-shutdown';
		try { broadcastClockProcess.kill('SIGTERM'); } catch (_) {}
		broadcastClockProcess = null;
	}
	broadcastClockChecking = false;
}

function summarizeMirakurunStreamInfo(streamInfo) {
	const summary = {
		packetTotal: 0,
		dropTotal: 0,
		dropPids: {}
	};

	Object.keys(streamInfo || {}).forEach(pid => {
		const info = streamInfo[pid] || {};
		const packet = Number(info.packet || 0);
		const drop = Number(info.drop || 0);

		summary.packetTotal += packet;
		summary.dropTotal += drop;

		if (drop > 0) {
			summary.dropPids[pid] = drop;
		}
	});

	return summary;
}

function buildMirakurunUserMap(tuners) {
	const map = {};

	(tuners || []).forEach(tuner => {
		if (!tuner || !Array.isArray(tuner.users)) {
			return;
		}

		tuner.users.forEach(user => {
			if (!user || !user.url) {
				return;
			}
			map[user.url] = {
				tuner: tuner,
				user: user
			};
		});
	});

	return map;
}

function recordingTunerUserId(value) {
	if (typeof value === 'string') return value.trim() || null;
	return Number.isSafeInteger(value) ? String(value) : null;
}

function recordingStreamEndpoint(value) {
	if (typeof value !== 'string') return null;
	const url = URL.parse(value, 'http://mirakurun');
	const endpoint = url?.pathname.match(/\/programs\/\d+\/stream\/?$/)?.[0];
	if (!endpoint) return null;
	url.searchParams.sort();
	return endpoint.replace(/\/$/, '') + '?' + url.searchParams.toString();
}

function findRecordingTuner(tuners, streamPath, userId, agent) {
	const endpoint = userId === null ? null : recordingStreamEndpoint(streamPath);
	let matched = null;
	for (const tuner of tuners) {
		if (!Array.isArray(tuner?.users)) continue;
		for (const user of tuner.users) {
			if (!user) continue;
			if (userId !== null ? recordingTunerUserId(user.id) !== userId : user.agent !== agent) continue;
			if (user.url !== streamPath && (endpoint === null || recordingStreamEndpoint(user.url) !== endpoint)) continue;
			if (matched && (matched !== tuner || userId === null)) return null;
			matched = tuner;
		}
	}
	return matched;
}

let recordingTunerRequest = null;

function getRecordingTunerSnapshot() {
	if (!recordingTunerRequest) {
		recordingTunerRequest = getMirakurunJson('/tuners', 1000).catch(() => ({ ok: false })).finally(() => {
			recordingTunerRequest = null;
		});
	}
	return recordingTunerRequest;
}

function hasRecordingTuner(info) {
	return Boolean(typeof info?.tunerName === 'string' && info.tunerName.trim()) ||
		(Number.isInteger(info?.tunerIndex) && info.tunerIndex >= 0);
}

// Share only requests in flight. Resolve each stream independently of DROP
// sampling, and retry only while the recording still needs an assignment.
async function identifyRecordingTuner(program, stream, signal) {
	const streamPath = program.mirakurunStreamPath;
	const userId = recordingTunerUserId(stream.headers?.['x-mirakurun-tuner-user-id']);
	const agent = userId === null ? stream.req?.getHeader?.('user-agent') : null;
	if (typeof streamPath !== 'string' || !streamPath || (userId === null && !agent)) return 'unmatched';
	const sameRecording = () => recording.includes(program) && program.mirakurunStreamPath === streamPath &&
		(!program._stream || program._stream === stream);
	let outcome;
	for (const delay of [0, 1000, 3000]) {
		if (delay) await wait(delay, undefined, { signal, ref: false }).catch(() => {});
		if (signal.aborted || stream.destroyed || !sameRecording()) break;
		if (hasRecordingTuner(program.mirakurunDrop)) return 'matched';
		const result = await getRecordingTunerSnapshot();
		if (!sameRecording() || (userId === null && (signal.aborted || stream.destroyed))) break;
		if (!result.ok || !Array.isArray(result.data)) {
			outcome = 'api-failed';
			continue;
		}
		// A URL without a User-ID is only usable for a single local stream.
		const ambiguous = userId === null && recording.some(other => other !== program &&
			other?._stream && other.mirakurunStreamPath === streamPath);
		const tuner = ambiguous ? null : findRecordingTuner(result.data, streamPath, userId, agent);
		const tunerName = typeof tuner?.name === 'string' && tuner.name.trim() ? tuner.name : undefined;
		const tunerIndex = Number.isInteger(tuner?.index) && tuner.index >= 0 ? tuner.index : undefined;
		if (tunerName === undefined && tunerIndex === undefined) {
			outcome = 'unmatched';
			continue;
		}
		program.mirakurunDrop = { ...program.mirakurunDrop, tunerName, tunerIndex };
		return 'matched';
	}
	return outcome;
}

function buildMirakurunDropSnapshot(program, matched) {
	const summary = summarizeMirakurunStreamInfo(matched.user.streamInfo);

	return {
		checkedAt: new Date().toISOString(),
		programId: program.id,
		mirakurunProgramId: program.mirakurunProgramId,
		tunerIndex: matched.tuner.index,
		tunerName: matched.tuner.name,
		userId: matched.user.id,
		agent: matched.user.agent,
		url: matched.user.url,
		packetTotal: summary.packetTotal,
		dropTotal: summary.dropTotal,
		dropPids: summary.dropPids
	};
}

function cleanupMirakurunDropSnapshots() {
	const activeProgramIds = {};

	for (let i = 0, l = recording.length; i < l; i++) {
		if (recording[i] && recording[i].id) {
			activeProgramIds[recording[i].id] = true;
		}
	}

	Object.keys(mirakurunDropSnapshots).forEach(id => {
		if (!activeProgramIds[id]) {
			delete mirakurunDropSnapshots[id];
		}
	});
}

// 録画中のMirakurun drop情報を取得し、program.id別の最新スナップショットとして保持する
async function mirakurunDropChecker() {
	if (mirakurunDropChecking) {
		return;
	}

	if (recording.length === 0) {
		cleanupMirakurunDropSnapshots();
		return;
	}

	mirakurunDropChecking = true;

	try {
		const result = await getMirakurunJson('/tuners', 1000);

		if (!result.ok) {
			operatorLog('DROP WATCH: failed: ' + result.error + ' path=' + result.path);
			return;
		}

		const userMap = buildMirakurunUserMap(result.data);

		for (let i = 0, l = recording.length; i < l; i++) {
			const program = recording[i];

			if (!program || !program.id || !program.mirakurunStreamPath) {
				continue;
			}

			const matched = userMap[program.mirakurunStreamPath];

			if (!matched) {
				if (config.mirakurunDropVerbose === true) {
					operatorLog('DROP WATCH: user not found url=' + program.mirakurunStreamPath + ': ' + printProgram(program));
				}
				continue;
			}

			const prev = mirakurunDropSnapshots[program.id];
			const snapshot = buildMirakurunDropSnapshot(program, matched);

			mirakurunDropSnapshots[program.id] = snapshot;

			if (!prev) {
				operatorLog('DROP WATCH: start tuner=' + snapshot.tunerName + ' packet=' + snapshot.packetTotal + ' drop=' + snapshot.dropTotal + ' url=' + snapshot.url + ': ' + printProgram(program));
			} else if (snapshot.dropTotal !== prev.dropTotal) {
				operatorLog('DROP WATCH: drop changed ' + prev.dropTotal + ' -> ' + snapshot.dropTotal + ' tuner=' + snapshot.tunerName + ' url=' + snapshot.url + ': ' + printProgram(program));
			} else if (config.mirakurunDropVerbose === true) {
				operatorLog('DROP WATCH: update tuner=' + snapshot.tunerName + ' packet=' + snapshot.packetTotal + ' drop=' + snapshot.dropTotal + ' url=' + snapshot.url + ': ' + printProgram(program));
			}
		}

		cleanupMirakurunDropSnapshots();
	} catch (e) {
		operatorLog('DROP WATCH: failed: ' + (e && e.message ? e.message : e));
	} finally {
		mirakurunDropChecking = false;
	}
}

function applyMirakurunDropSnapshot(program) {
	if (!program || !program.id) {
		return;
	}

	const snapshot = mirakurunDropSnapshots[program.id];

	if (!snapshot) {
		if (config.mirakurunDropVerbose === true) {
			operatorLog('DROP WATCH: no snapshot: ' + printProgram(program));
		}
		return;
	}

	const confirmed = program.mirakurunDrop;
	program.mirakurunDrop = hasRecordingTuner(confirmed)
		? { ...snapshot, tunerName: confirmed.tunerName, tunerIndex: confirmed.tunerIndex }
		: snapshot;
	operatorLog('DROP WATCH: final tuner=' + snapshot.tunerName + ' packet=' + snapshot.packetTotal + ' drop=' + snapshot.dropTotal + ': ' + printProgram(program));
}


function markRecordingAborted(program, reason) {
	if (!program || program._operatorAbort) {
		return;
	}

	program._operatorAbort = true;
	program.operatorAbort = true;
	program.operatorAbortAt = Date.now();
	program.operatorAbortReason = reason || 'ABORT RECORDING';
}

function finishRecordingForEndLack(currentProgram, nextProgram) {
	const finishAt = Date.now();
	const earlySeconds = getEarlyFinishSeconds(currentProgram, finishAt);

	if (!currentProgram || currentProgram._operatorEndLack) {
		return false;
	}

	currentProgram._operatorEndLack = true;
	currentProgram.operatorEndLack = true;
	currentProgram.operatorEndLackAt = finishAt;
	currentProgram.operatorEndLackReason = 'HANDOFF_TUNER';
	currentProgram.operatorEndLackByProgramId = nextProgram && nextProgram.id || '';
	currentProgram.operatorEndLackEarlySeconds = earlySeconds;

	operatorLog('HANDOFF END LACK: tuner shortage, finish ' + formatSecondsForLog(earlySeconds) + ' early for tuner handoff: ' +
		printProgram(currentProgram) + (nextProgram ? ' -> ' + printProgram(nextProgram) : ''));

	if (typeof currentProgram._operatorFinalize === 'function') {
		currentProgram._operatorFinalize();
		return true;
	}

	if (currentProgram._stream) {
		safeAbortStream(currentProgram._stream, 'handoff end lack');
		return true;
	}

	return false;
}

// 録画中のまま固着した番組を掃除する。
// 延長や放送時間未定では台帳の終了時刻が古いまま放送が続くので、データが届いている間は切らない。
// 番組の終わりはMirakurunが判断してstreamを閉じる。
function recordingStaleChecker() {
	for (let i = recording.length - 1; i >= 0; i--) {
		const program = recording[i];

		if (!program || !program.end || program._operatorHistoryPending || program._operatorManualRemovalPending) {
			continue;
		}

		if (clock <= Math.max(program.end, program._operatorLastDataAt || 0) + recordingExpireGraceTime) {
			continue;
		}

		markRecordingNg(program, 'NG RECORDING');

		if (program._stream) {
			safeAbortStream(program._stream, 'NG recording abort');
		}

		removeRecording(program.id, 'NG RECORDING');
	}
}

// 録画準備
function prepRecord(program) {

	if (program._operatorNg || program._operatorAbort || clock > program.end) {
		return;
	}
	if (!ensureRecordingDestinationHealthy(program, true) || !hasStorageRoom(program)) {
		return;
	}

	const interrupted = getResumableInterruptedRecording(program);
	if (interrupted) {
		inheritInterruptedRecording(program, interrupted);
	}

	const attempt = recordingAttempt.start(program);

	function isCurrentAttempt() {
		return recordingAttempt.isCurrent(program, attempt) &&
			!shutdownStarted &&
			!program._operatorNg &&
			!program._operatorAbort &&
			isRecording(program) &&
			clock <= program.end;
	}

	if (!program.operatorPrepareStart) {
		program.operatorPrepareStart = Date.now();
	}

	operatorLog('PREPARE: ' + printProgram(program));

	// set priority
	// クライアント全体の mirakurun.priority は書き換えない。起動直後はAPI情報の取得を待つ間に
	// 別の録画が値を書き換えうるため、この録画の優先度を要求ごとに渡す。
	program.priority = getRecordingPriority(program);

	// LACKはここでは実行しない。
	// まず通常どおりstream取得を試し、チューナー不足等で失敗した場合だけ終了直前の録画を短縮する。

	logTunerReady(program).catch(error => operatorLog('WARNING: tuner wait was not measured: ' + error.message));

	// get stream
	mirakurun.getProgramStream(parseInt(program.id, 36), true, program.priority)
		.then(stream => {
			if (!isCurrentAttempt()) {
				operatorLog('DROP STREAM: ' + printProgram(program));
				safeAbortStream(stream, 'drop stream');
				recordingAttempt.clear(program, attempt);
				return;
			}

			recordingAttempt.clear(program, attempt);
			doRecord(program, stream);
		})
		.catch(async err => {

			if (!isCurrentAttempt()) {
				operatorLog('DROP STREAM ERROR: ' + printProgram(program));
				recordingAttempt.clear(program, attempt);
				return;
			}

			if (err.req) {
				operatorLog("ERROR: " + printProgram(program), err.req.path, err.statusCode, err.statusMessage);
			} else {
				operatorLog("ERROR: " + printProgram(program), err.address, err.code);
			}

			clock = Date.now();
			if (!isCurrentAttempt() || isRecordedForReserve(program)) {
				recordingAttempt.clear(program, attempt);
				return;
			}
			// 再試行や予約の再読込をまたいでも、同じ次番組のために複数録画を短縮しない。
			// 終了・取消済みの印はHANDOFF検討時だけ整理する。
			for (const id of handoffEndLackUsed) {
				if (!reserves.some(item => item.id === id && item.end >= clock) &&
					!recording.some(item => item.id === id && item.end >= clock)) {
					handoffEndLackUsed.delete(id);
				}
			}
			if (isTunerShortageError(err) && !handoffEndLackUsed.has(program.id)) {
				let handoffInfo = getHandoffEndLackCandidateInfo(program);
				if (!handoffInfo.candidate && handoffInfo.needsTunerInfo) {
					const result = await getMirakurunJson('/tuners', 1000);
					clock = Date.now();
					if (!isCurrentAttempt() || isRecordedForReserve(program)) {
						recordingAttempt.clear(program, attempt);
						return;
					}
					if (!result.ok) {
						operatorLog('HANDOFF END LACK SKIP: tuner compatibility unknown: ' + result.error);
					}
					// 待機中に録画状態や残り秒数が変わるため、候補も選び直す。
					handoffInfo = getHandoffEndLackCandidateInfo(program, result.ok ? result.data : null);
				}
				if (handoffInfo.candidate) {
					if (finishRecordingForEndLack(handoffInfo.candidate, program)) {
						handoffRequesting.add(program.id);
						handoffEndLackUsed.add(program.id);
						const recordingIndex = recording.indexOf(program);
						if (recordingIndex !== -1) {
							recording.splice(recordingIndex, 1);
							writeRecordingData();
							scheduleMatchAfterRecordingRemoval(program);
						}

						// 旧録画をLACKで閉じた直後だけ、次番組のstream取得を即再試行する。
						setTimeout(() => {
							handoffRequesting.delete(program.id);
							clock = Date.now();
							if (!recordingAttempt.isCurrent(program, attempt)) {
								return;
							}

							if (program._operatorNg ||
								program._operatorAbort ||
								clock > program.end ||
								isRecording(program) ||
								isRecordedForReserve(program)) {
								recordingAttempt.clear(program, attempt);
								return;
							}

							recordingAttempt.clear(program, attempt);
							prepRecord(program);
						}, 500);
						return;
					}
				} else {
					logHandoffEndLackSkip(handoffInfo, program);
				}
			}

			// リトライ。チューナー不足はMirakurunが約12秒空きを待ってから返すので、すぐ要求し直す。
			setTimeout(() => {
				if (!recordingAttempt.isCurrent(program, attempt)) {
					return;
				}

				if (program._operatorNg || program._operatorAbort) {
					recordingAttempt.clear(program, attempt);
					return;
				}

				if (recordingAttempt.remove(recording, program, attempt)) {
					writeRecordingData();
					scheduleMatchAfterRecordingRemoval(program);
				}
			}, isTunerShortageError(err) ? 500 : 5000);
		});

	recording.push(program);
	stopAutoIfRecordingLimitExceeded();
	writeRecordingData();
}

// 録画実行
function doRecord(program, stream) {

	if (shutdownStarted || program._operatorNg || !isRecording(program) || clock > program.end) {
		operatorLog('DROP RECORD: ' + printProgram(program));
		safeAbortStream(stream, 'drop record');
		return;
	}
	const isResumedRecording = typeof program._operatorResumeRecordedPath === 'string';
	// stream取得後、録画ファイルを作成する直前にfilesystem identityを必ず再確認する。
	// 直前のprepareやStorage snapshotを録画許可の根拠にはしない。
	if (!ensureRecordingDestinationHealthy(program, false, { force: true, recordingEvent: 'recording-start' })) {
		operatorLog('DROP RECORD: unsafe recording destination: ' + printProgram(program));
		safeAbortStream(stream, 'unsafe recording destination');
		removeRecording(program.id, 'STORAGE HEALTH BLOCK');
		return;
	}

	const series = !isResumedRecording && reservedSeriesName.usesSeriesFormat(config, program) ?
		reservedSeriesName.readSeries(reservedSeriesName.snapshotPath(__dirname), program) : null;
	let recPath = program._operatorResumeRecordedPath;
	let nameOptions;
	if (series) {
		const candidate = { format: config.recordedFormat.replaceAll('<fulltitle2>', '<fulltitle3>'),
			series, requireCompleteName: true };
		const candidatePath = getRecordedPath(program, true, candidate);
		if (candidatePath === null) {
			nameOptions = { format: config.recordedFormat.replace(/<fulltitle[23]>/g, '<fulltitle>') };
		} else {
			const finalPath = getRecordedPath(program, false, candidate);
			if (![candidatePath, finalPath].some(filename => fs.existsSync(filename) ||
				recording.some(other => other !== program && other.recorded === filename))) {
				nameOptions = candidate;
				recPath = candidatePath;
			}
		}
	}
	recPath ??= getRecordedPath(program, true, nameOptions);
	const prefixApplied = !isResumedRecording && config.recordingFilenamePrefixEnabled === true &&
		recPath !== getRecordedPath(program, false, nameOptions);

	lastRecordingTransitionAt = Date.now();
	stopAutoIfRecordingLimitExceeded();
	operatorLog('RECORD: ' + printProgram(program));

	if (!program.operatorRecordingStart) {
		program.operatorRecordingStart = Date.now();
	}

	// dummy
	program.tuner = {
		name: `Mirakurun (${mirakurun.host ? mirakurun.host : "UnixSocket"})`,
		command: "*",
		isScrambling: false
	};
	program.mirakurunProgramId = parseInt(program.id, 36);
	program.mirakurunStreamPath = stream.req.path;
	program.command = `mirakurun type=${program.channel.type} url=${stream.req.path} priority=${program.priority}`;// dummy
	program.pid = -1;// dummy

	if (isResumedRecording && !fs.existsSync(recPath)) {
		operatorLog('WARNING: RESUME RECORDING FILE NOT FOUND, recreate at same path: ' + recPath);
	}
	program.recorded = recPath;
	if (prefixApplied) {
		program._operatorFilenamePrefixApplied = true;
	}
	if (isResumedRecording) {
		program.operatorResumePending = false;
		program.operatorResumedAt = Date.now();
		delete program._operatorResumeRecordedPath;
		operatorLog('RESUME RECORD: ' + printProgram(program));
	}

	// 保存先ディレクトリ
	const recDirPath = path.dirname(recPath);
	if (!fs.existsSync(recDirPath)) {
		operatorLog('MKDIR: ' + recDirPath);
		fs.mkdirSync(recDirPath, { recursive: true });
	}

	// 保存ストリーム
	const recFile = fs.createWriteStream(recPath, { flags: 'a' });
	activeRecordingOutputs.add(recFile);
	operatorLog('STREAM: ' + recPath);

	const tunerLookup = new AbortController();
	let finalized = false;
	let input = null;
	let inputCut = null;
	let reconnectTimer = null;
	let reconnectRequest = null;
	let receivedBytes = 0;
	let probeDurationAfterClose = false;
	let generateThumbnailAfterClose = false;
	let finalizeFilenameAfterClose = false;
	let historySave = Promise.resolve(false);
	let outputFailed = false;
	let resolveOutputClosed;
	const outputClosed = new Promise(resolve => { resolveOutputClosed = resolve; });

	function finalizeNg(reason, error) {
		if (finalized) {
			return;
		}

		const errorDetail = error && (error.code || error.message);
		markRecordingNg(program, reason + (errorDetail ? ' (' + errorDetail + ')' : ''));
		finalize();
	}

	// 受信が切れても番組の終了前なら、録画とファイルは開いたままつなぎ直し、続きを書く。
	function attachInput(source) {
		input = source;
		Object.defineProperty(program, '_stream', { enumerable: false, configurable: true, value: source });
		let ended = false;
		source.once('end', () => { ended = true; onInputLost(source, true); });
		source.once('aborted', () => onInputLost(source, false, 'NG RECORDING: INPUT STREAM ABORTED'));
		// aborted後にもerrorが続くため、error listenerは外さない
		source.on('error', error => onInputLost(source, false, 'NG RECORDING: INPUT STREAM ERROR', error));
		source.once('close', () => {
			if (!ended) onInputLost(source, false, 'NG RECORDING: INPUT STREAM CLOSED PREMATURELY');
		});
		source.pipe(recFile, { end: false });
		source.on('data', chunk => {
			receivedBytes += chunk.length;
			program._operatorLastDataAt = Date.now();
			if (inputCut && source === input) onInputRecovered();
		});
	}

	function onInputLost(source, clean, reason, error) {
		if (finalized || source !== input) {
			return;
		}
		input = null;
		clearTimeout(reconnectTimer);
		safeAbortStream(source, 'lost input');
		if (!inputCut) {
			const left = program.end - Date.now();
			if (program._operatorNg || shutdownStarted || (clean && left <= INPUT_END_MARGIN_MS)) {
				if (clean) finalize();
				else finalizeNg(reason, error);
				return;
			}
			inputCut = { at: Date.now(), clean, reason, error, overrun: left <= 0 };
			// 途中で切れたパケットを埋め、続きが188バイトの区切りから始まるようにする。
			if (receivedBytes % 188) recFile.write(Buffer.alloc(188 - receivedBytes % 188, 0xff));
			receivedBytes = 0;
			operatorLog('WARNING: INPUT LOST: ' + (reason ? reason.replace('NG RECORDING: ', '') : 'closed by Mirakurun') + (error ? ' (' + (error.code || error.message) + ')' : '') +
				', ' + (left > 0 ? Math.ceil(left / 1000) + 's left' : 'past the listed end') + ', reconnecting: ' + printProgram(program));
		}
		waitToReconnect();
	}

	function waitToReconnect() {
		const until = inputCut.overrun ? Math.max(program.end, inputCut.at + INPUT_OVERRUN_RECONNECT_MS) : program.end;
		const left = until - Date.now();
		if (left <= 0) {
			finishWithoutInput(true);
			return;
		}
		reconnectTimer = setTimeout(reconnectInput, Math.min(INPUT_RECONNECT_INTERVAL_MS, left));
	}

	function reconnectInput() {
		const request = reconnectRequest = new AbortController();
		const isCurrent = () => !finalized && reconnectRequest === request;
		reconnectTimer = setTimeout(async () => {
			const silent = input;
			input = null;
			reconnectRequest = null;
			request.abort();
			if (silent) safeAbortStream(silent, 'reconnect without data');
			// 正常に閉じたあと、Mirakurunは動いているのに届かなければ、番組が予定より早く終わっている。
			const ended = inputCut.clean && (await getMirakurunJson('/status', 1000)).ok;
			if (finalized) return;
			if (ended) finishWithoutInput(false);
			else waitToReconnect();
		}, INPUT_RECONNECT_DATA_TIMEOUT_MS);
		mirakurun.getProgramStream({ id: program.mirakurunProgramId, decode: true, priority: program.priority, signal: request.signal }).then(source => {
			if (!isCurrent()) {
				source.on('error', () => {});
				safeAbortStream(source, 'drop reconnected stream');
				return;
			}
			attachInput(source);
		}, error => {
			if (!isCurrent()) return;
			reconnectRequest = null;
			clearTimeout(reconnectTimer);
			// 早く終わった番組は、Mirakurunの番組表からも消えることがある。
			if (inputCut.clean && /\(404 /.test(String(error?.message))) finishWithoutInput(false);
			else waitToReconnect();
		});
	}

	function onInputRecovered() {
		clearTimeout(reconnectTimer);
		reconnectRequest = null;
		markInputInterrupted();
		program.operatorResumedAt = Date.now();
		operatorLog('INPUT RECOVERED: ' + Math.round((program.operatorResumedAt - inputCut.at) / 1000) + 's lost: ' + printProgram(program));
		inputCut = null;
		// 別のチューナーになっていることがある。
		delete program.mirakurunDrop;
		setTunerInfo(input);
		writeRecordingData();
	}

	function markInputInterrupted() {
		program.operatorInterruptedAt = inputCut.at;
		program.operatorInterruptionCount = (Number(program.operatorInterruptionCount) || 0) + 1;
	}

	// 受信が戻らないまま終わった録画。それまでに録れた分は録画結果に残す。
	function finishWithoutInput(interrupted) {
		if (interrupted) markInputInterrupted();
		program.operatorRecordingEnd = inputCut.at;
		operatorLog((interrupted ? 'WARNING: INPUT NOT RECOVERED: ' : 'INPUT ENDED EARLY: ') + printProgram(program));
		if (recFile.bytesWritten === 0) finalizeNg(inputCut.reason || 'NG RECORDING: NO INPUT', inputCut.error);
		else finalize();
	}

	function setTunerInfo(source) {
		Object.defineProperty(program, '_operatorTunerInfoPromise', {
			enumerable: false, configurable: true,
			value: identifyRecordingTuner(program, source, tunerLookup.signal)
		});
	}

	function onOutputError(error) {
		outputFailed = true;
		finalizeNg('NG RECORDING: OUTPUT STREAM ERROR', error);
	}

	// 録画プロセス終了時処理
	recFile.once('error', onOutputError);
	recFile.once('close', () => {
		recFile.removeListener('error', onOutputError);
		activeRecordingOutputs.delete(recFile);
		resolveOutputClosed(!outputFailed && recFile.writableFinished);
		if (!shutdownStarted) {
			checkStorageAfterRecordingClose(program);
		}
		if (finalizeFilenameAfterClose && finalizeRecordingFilename(program)) {
			for (let i = 0, l = recorded.length; i < l; i++) {
				if (recorded[i].id === program.id) {
					if (recorded[i].recorded === program.recorded || recorded[i].recorded === recPath) {
						recorded.splice(i, 1);
					} else {
						recorded[i].id = getUniqueRecordedCollisionId(recorded[i], recorded);
					}
					break;
				}
			}
			recorded.push(program);
			recordedStamp = null;
			historySave = saveCompletedRecording(program, false, recPath, outputClosed);
		}
		const finalPath = program.recorded;
		historySave.then(saved => {
			if (saved && probeDurationAfterClose && !shutdownStarted) {
				probeRecordedDuration(finalPath, (duration, requestedAt, _reason, broadcastTime) => {
					if (duration !== null) {
						persistRecordedDuration(program.id, finalPath, duration, requestedAt, false, broadcastTime);
						updateBitrateStatsAfterClose(program, finalPath, duration);
					}
					if (generateThumbnailAfterClose && config.recordedThumbnailAutoEnabled !== false && !shutdownStarted) {
						recordedThumbnailGenerator.enqueue({
							id: program.id,
							inputPath: finalPath,
							requestedAt: requestedAt,
							durationSeconds: duration !== null ? duration : program.operatorActualSeconds
						});
					}
				});
			}
		});
		completeOperatorShutdown();
	});

	// 内部用
	Object.defineProperty(program, "_operatorFinalize", {
		enumerable: false,
		configurable: true,
		value: finalize
	});
	Object.defineProperty(program, '_operatorLastDataAt', {
		enumerable: false, configurable: true, writable: true, value: Date.now()
	});

	attachInput(stream);
	recFile.once('open', () => externalNotifier.notify('start', program, '録画出力を開始しました。'));
	setTunerInfo(stream);

	// 状態更新
	writeRecordingData();

	// お片付け
	function finalize() {

		if (finalized) {
			return;
		}
		finalized = true;
		lastRecordingTransitionAt = Date.now();

		clearTimeout(reconnectTimer);
		reconnectRequest?.abort();

		tunerLookup.abort();
		applyMirakurunDropSnapshot(program);

		if (input) safeAbortStream(input, 'recording finalize');

		delete program._stream;
		delete program._operatorFinalize;

		// 書き込みストリームを閉じる
		recFile.end();

		// 状態を更新
		delete program.pid;

		if (!program.operatorRecordingEnd) {
			program.operatorRecordingEnd = Date.now();
		}

		if (program.operatorRecordingStart && program.operatorRecordingEnd > program.operatorRecordingStart) {
			program.operatorActualSeconds = Math.floor((program.operatorRecordingEnd - program.operatorRecordingStart) / 1000);
		}

		const isNgRecording = !!program._operatorNg;
		const isResumePending = !isNgRecording &&
			program.operatorResumePending === true &&
			program.operatorAbort !== true &&
			program.operatorEndLack !== true;
		const finalName = !isNgRecording && !isResumePending ? completedRecordedPath(program) : null;
		if (finalName && !fs.existsSync(finalName)) {
			program._operatorHistoryPending = true;
			program._operatorFilenameFinalTarget = finalName;
			try {
				writeRecordingData();
				finalizeFilenameAfterClose = true;
			} catch (error) {
				delete program._operatorFilenameFinalTarget;
				operatorLog('WARNING: recording rename deferred (snapshot failed): ' + error.message);
			}
		} else if (finalName) {
			operatorLog('WARNING: recording rename target exists: ' + finalName);
		}
		probeDurationAfterClose = !isNgRecording && !isResumePending;
		// 録画開始後に確定した短縮録画も recorded.json の録画結果として扱う。
		// ファイルが残る限り、通常終了と同じ保存済みサムネイル生成経路を利用する。
		generateThumbnailAfterClose = probeDurationAfterClose;
		if (!finalizeFilenameAfterClose) {
			if (!isNgRecording) {
				for (let i = 0, l = recorded.length; i < l; i++) {
					if (recorded[i].id === program.id) {
						if (recorded[i].recorded === program.recorded) {
							recorded.splice(i, 1);
						} else {
							recorded[i].id = getUniqueRecordedCollisionId(recorded[i], recorded);
						}
						break;
					}
				}
				recorded.push(program);
				recordedStamp = null;
				historySave = saveCompletedRecording(program, false, program.recorded, outputClosed);
			} else {
				operatorLog(program._operatorNg + ': ' + printProgram(program));
				if (!isResumedRecording && program.isManualReserved) discardRecordingAfterManualRemoval(program);
				else finishPendingRecording(program);
			}
		}
	}

}

// 録画中止
// gamma系の挙動に寄せ、ストリーム開始後の中止は NG ではなく短縮録画済みとして確定する。
function stopRecording(programId, reason) {

	const program = recording.find(program => program.id === programId);
	const abortReason = reason || 'ABORT RECORDING';

	if (!program) {
		return;
	}
	if (program._operatorHistoryPending || program._operatorManualRemovalPending) {
		operatorLog('WARNING: finalization already pending: #' + program.id);
		return;
	}

	markRecordingAborted(program, abortReason);

	if (typeof program._operatorFinalize === 'function') {
		operatorLog('ABORT RECORDING: short recorded: ' + printProgram(program));
		program._operatorFinalize();
		return;
	}

	if (program._stream) {
		operatorLog('ABORT RECORDING: short recorded: ' + printProgram(program));
		safeAbortStream(program._stream, abortReason);
		return;
	}

	// ストリーム取得前は録画ファイルが存在しないため、従来どおり NG 側で落とす。
	markRecordingNg(program, abortReason);
	if (abortReason === 'ABORT RECORDING' && program.isManualReserved) discardRecordingAfterManualRemoval(program);
	else removeRecording(program.id, abortReason);
}


// 現在録画中の保存先パス一覧を取得する
function getRecordingPathSet() {
	const paths = new Set();
	const now = Date.now();

	for (let i = 0, l = recording.length; i < l; i++) {
		if (!recording[i] || !recording[i].recorded) {
			continue;
		}

		paths.add(path.resolve(recording[i].recorded));
	}

	// 番組終了前のshutdown中断ファイルは、再開待ちの間も自動削除から保護する。
	for (let i = 0, l = recorded.length; i < l; i++) {
		if (!recorded[i] ||
			recorded[i].operatorResumePending !== true ||
			now > recorded[i].end ||
			typeof recorded[i].recorded !== 'string' ||
			recorded[i].recorded.trim() === '') {
			continue;
		}

		paths.add(path.resolve(recorded[i].recorded));
	}

	return paths;
}

function getCleanupRoots(group) {
	const roots = new Set(group && group.destinations || []);
	if (!group || !group.filesystemId || process.platform !== 'linux') return Array.from(roots);
	const mountInfo = storageHealth.readMountInfo(fs);
	if (!mountInfo.available) return Array.from(roots);
	storageHealth.getDestinations(config).forEach(destination => {
		const mount = storageHealth.findMount(mountInfo.mounts, destination.path);
		if (mount && mount.filesystemId === group.filesystemId) {
			roots.add(destination.configuredPath || destination.path);
		}
	});
	return Array.from(roots);
}

function cleanupScanOptions(group, limit) {
	const protectedPaths = getRecordingPathSet();
	const splitting = new Set(recordedMaintenance.splitStatus().map(split => split.id));
	for (const row of recorded) if (splitting.has(String(row?.id)) && row.recorded) protectedPaths.add(path.resolve(row.recorded));
	let pending;
	try {
		const maintenance = require('./lib/recorded-folder-maintenance');
		pending = maintenance.readOptional(maintenance.locations(__dirname).pending);
		if (pending) {
			if (typeof pending.source !== 'string' || typeof pending.target !== 'string') throw new Error('invalid folder recovery paths');
			protectedPaths.add(path.resolve(pending.source)); protectedPaths.add(path.resolve(pending.target));
		}
	}
	catch (error) {
		operatorLog('WARNING: Storage cleanup deferred by unreadable folder recovery record: ' + error.message);
		return { fs, roots: [], filesystemKey: group && group.filesystemKey, protectedPaths, limit };
	}
	return {
		fs: fs,
		// /proc/self/mountinfo identifies every configured root on this filesystem
		// without stat'ing unrelated recording HDDs. Unknown roots are not probed.
		roots: getCleanupRoots(group),
		filesystemKey: group && group.filesystemKey,
		protectedPaths: protectedPaths,
		limit: limit,
		onError: function (operation, targetPath, error) {
			operatorLog('WARNING: Storage cleanup ' + operation + ' failed: ' + targetPath + ' (' + error.message + ')');
		}
	};
}

function findRecordedCleanupCandidates(group, limit) {
	return storageLow.findCleanupCandidates(cleanupScanOptions(group, limit));
}

// 実ファイル削除後、recorded.json 側に同一パスの記録が残っていれば整合更新する
// 削除対象の選定には recorded 台帳を使わない
async function markMatchRecordingDeleted(recordedEntries, filePath, deletedAt) {
	const changed = await reservationStore.withLockAsync(MATCH_DATA_FILE, () => {
		const items = reservationStore.readArray(MATCH_DATA_FILE);
		if (!storageLow.markMatchRecordingDeleted(items, recordedEntries, filePath, deletedAt, 'storage-low')) return false;
		reservationStore.writeArrayAtomic(MATCH_DATA_FILE, items);
		return true;
	}, { timeoutMs: 5 * 60 * 1000 + 2000 });
	if (changed) operatorLog('WRITE: ' + MATCH_DATA_FILE);
	return changed;
}

function removeRecordedLedgerEntriesByPath(filePath, deletedAt) {
	const resolvedFilePath = path.resolve(filePath);
	let removed = [];
	return queueRecordedLedgerUpdate('recorded cleanup', current => {
		removed = current.filter(entry => entry && entry.recorded && path.resolve(entry.recorded) === resolvedFilePath);
		if (!removed.length) return null;
		return current.filter(entry => !removed.includes(entry));
	}, async () => {
		const matchUpdated = await markMatchRecordingDeleted(removed, filePath, deletedAt);
		if (!matchUpdated) {
			operatorLog('ERROR: Storage cleanup partial completion: fileDeleted=true recordedUpdated=true matchUpdated=false path=' + filePath + ' (do not retry file deletion)');
		} else {
			removed.forEach(entry => {
				const id = entry && (entry.id || entry.recordedId || entry.origId || entry.programId);
				if (!id) return;
				try { recordedThumbnailGenerator.discard(String(id)); } catch (error) {
					operatorLog('WARNING: Storage cleanup thumbnail removal failed: ' + id + ' (' + error.message + ')');
				}
			});
		}
		scheduleMatchLedgerUpdate('recorded cleanup', deletedAt);
	});
}

// Low対象filesystemに属する録画先配下から、検証済みの最古候補を1件削除する。
function removeOldestRecordedFileOnFilesystem(group, candidate) {
	const target = storageLow.validateCleanupCandidate(candidate, cleanupScanOptions(group));
	let fileDeleted = false;

	if (!target) {
		operatorLog('WARNING: Storage cleanup target failed the final safety check.');
		return false;
	}

	try {
		fs.unlinkSync(target.path);
		fileDeleted = true;
		operatorLog('REMOVE: Storage cleanup -> ' + target.path + ' (' + target.size + ' bytes)');
		removeRecordedLedgerEntriesByPath(target.path, Date.now()).catch(error => {
			operatorLog('ERROR: Storage cleanup ledger reconciliation failed after file deletion: ' + target.path +
				' (' + error.message + '; do not retry file deletion)');
		});
		return true;
	} catch (e) {
		if (fileDeleted) {
			operatorLog('ERROR: Storage cleanup partial completion: fileDeleted=true recordedUpdated=false matchUpdated=false path=' + target.path + ' (' + e.message + '; do not retry file deletion)');
		} else {
			operatorLog('WARNING: Storage cleanup remove failed: ' + target.path + ' (' + e.message + ')');
		}
		return false;
	}
}

function getProgramStorageFilesystemId(program) {
	return program && program._storageFilesystemKey || null;
}

function stopRecordingsOnFilesystem(filesystemKey) {
	storageLow.stopCurrentRecordings(
		recording,
		stopRecording,
		program => {
			const programFilesystemKey = getProgramStorageFilesystemId(program);
			if (!programFilesystemKey) {
				return null;
			}
			return programFilesystemKey === filesystemKey;
		},
		program => operatorLog('WARNING: Low Storage stop skipped because recording destination is unknown: ' + printProgram(program))
	);
}

const storageNotificationPending = {};
const storageLoggedPhases = new Map();

function getStorageSnapshotCompatibility() {
	return {
		action: storageLowSpaceAction,
		warningEnabled: storageLowSpaceWarningEnabled,
		warningMB: storageLowSpaceWarningThresholdMB,
		cleanupMB: storageLowSpaceThresholdMB
	};
}

function createUnobservedStorageState(destination) {
	return {
		id: destination.id || null,
		name: destination.name,
		path: destination.path,
		configuredPath: destination.configuredPath,
		expectedMount: destination.expectedMount,
		rootProtectionEnabled: destination.rootProtectionEnabled === true,
		status: 'unobserved',
		detail: 'Capacity has not been checked by an Operator storage event.',
		filesystemKey: null,
		capacityReliable: false,
		capacityCheckedAt: null,
		total: null,
		used: null,
		available: null,
		lowSpacePhase: null,
		stopNewRecordings: false
	};
}

function loadStorageDisplaySnapshots() {
	const configured = storageHealth.getDestinations(config);
	const state = storageRuntimeState.readCompatibleSnapshot(
		fs,
		STORAGE_STATE_FILE,
		getStorageSnapshotCompatibility()
	);
	const snapshots = new Map();
	if (!state) return snapshots;
	configured.forEach(destination => {
		const saved = state.storages.find(storage => storageRuntimeState.matchesDestination(storage, destination));
		if (saved) snapshots.set(storageRuntimeState.destinationToken(destination), Object.assign({}, saved));
	});
	return snapshots;
}

function chooseStorageDisplayState(destination, observed) {
	const token = storageRuntimeState.destinationToken(destination);
	const cached = storageDisplaySnapshots.get(token);
	if (!observed) return cached || createUnobservedStorageState(destination);
	if (observed.safetyBlocked === true) return observed;
	if (!cached || !storageRuntimeState.matchesDestination(cached, destination)) return observed;
	if (Number(cached.capacityCheckedAt) > Number(observed.capacityCheckedAt)) return cached;
	return observed;
}

function persistStorageRuntimeState(force) {
	const revision = storageMonitor.getRevision();
	if (force !== true && revision === storageLastPersistedRevision) return;
	const configured = storageHealth.getDestinations(config);
	const observed = storageMonitor.getDestinationStates();
	const observedByToken = new Map();
	observed.forEach(storage => {
		observedByToken.set(storage.id ? 'id:' + storage.id : 'path:' + path.resolve(storage.path), storage);
	});
	const storages = configured.map(destination => {
		const token = destination.id ? 'id:' + destination.id : 'path:' + path.resolve(destination.path);
		const selected = chooseStorageDisplayState(destination, observedByToken.get(token));
		const result = Object.assign({}, selected, {
			id: destination.id || null,
			name: destination.name,
			path: destination.path,
			configuredPath: destination.configuredPath,
			expectedMount: destination.expectedMount,
			rootProtectionEnabled: destination.rootProtectionEnabled === true
		});
		storageDisplaySnapshots.set(storageRuntimeState.destinationToken(destination), result);
		return result;
	});
	const state = {
		schemaVersion: 3,
		updatedAt: Date.now(),
		action: storageLowSpaceAction,
		thresholds: {
			warningEnabled: storageLowSpaceWarningEnabled,
			warningMB: storageLowSpaceWarningThresholdMB,
			cleanupMB: storageLowSpaceThresholdMB
		},
		filesystems: storageMonitor.toJSON(),
		storages: storages
	};
	Object.keys(storageCleanupState).forEach(filesystemKey => {
		const cleanup = storageCleanupState[filesystemKey];
		const group = state.filesystems.find(item => item.filesystemKey === filesystemKey);
		if (group && cleanup && cleanup.mountFingerprint === group.mountFingerprint) Object.assign(group, cleanup);
		state.storages.forEach(storage => {
			if (storage.filesystemKey === filesystemKey && cleanup && cleanup.mountFingerprint === storage.mountFingerprint) Object.assign(storage, cleanup);
		});
	});

	try {
		storageRuntimeState.atomicWriteJson(fs, STORAGE_STATE_FILE, state);
		storageLastPersistedRevision = revision;
	} catch (error) {
		operatorLog('WARNING: Storage runtime state write failed: ' + error.message);
	}
}

function notifyStorageGroup(group) {
	if (!group || !group.phase || !notificationSettings.command || storageNotificationPending[group.filesystemKey]) return;
	const phase = group.phase;
	const intervalTime = phase === 'cleanup' ? storageLowSpaceCriticalNotifyIntervalTime : storageLowSpaceWarningIntervalTime;
	const notified = {
		warning: group.warningNotifiedAt || 0,
		cleanup: group.cleanupNotifiedAt || 0
	};
	if (!notification.shouldSendStorageLowPhaseNotification(notificationSettings.source, phase, clock, notified, intervalTime)) return;

	const thresholdMB = phase === 'cleanup' || group.shortage ? storageLowSpaceThresholdMB : storageLowSpaceWarningThresholdMB;
	let forecast = '';
	try { if (phase === 'warning') forecast = group.shortage || describeStorageForecast(group); }
	catch (error) { operatorLog('WARNING: Storage forecast failed: ' + error.message); }
	const payload = notification.createStorageLowNotification({
		availableBytes: group.availableBytes,
		availableMB: group.availableBytes / 1024 / 1024,
		thresholdMB: thresholdMB,
		recordedDir: group.destinations[0] || config.recordedDir,
		action: storageLowSpaceAction,
		severity: phase === 'cleanup' ? 'critical' : 'warning',
		phase: phase,
		filesystemKey: group.filesystemKey,
		recordedDirIds: group.recordedDirIds,
		destinations: group.destinations,
		forecast,
		shortage: group.shortage
	});
	storageNotificationPending[group.filesystemKey] = true;
	sendNotification(payload).then(result => {
		if (result && result.ok === true) {
			storageMonitor.setNotificationTime(group.filesystemKey, phase, Date.now());
			persistStorageRuntimeState(true);
		}
	}).finally(() => {
		delete storageNotificationPending[group.filesystemKey];
	});
}

function logStorageGroup(group, recordingEvent) {
	const previous = storageLoggedPhases.get(group.filesystemKey);
	const phase = group.phase || null;
	storageLoggedPhases.set(group.filesystemKey, phase);
	if (previous === phase && !recordingEvent) return;
	const free = storageLow.formatStorageGB(group.availableBytes / 1024 / 1024, 2);
	const context = ' filesystem=' + group.filesystemKey + (recordingEvent ? ' event=' + recordingEvent : '');
	if (phase === 'cleanup') {
		operatorLog(`ALERT: Storage Low Space! (${free} < ${storageLow.formatStorageGB(storageLowSpaceThresholdMB)})` + context);
	} else if (phase === 'warning') {
		operatorLog(`WARNING: Storage Low Space! (${free} < ${storageLow.formatStorageGB(storageLowSpaceWarningThresholdMB)})` + context);
	} else if (previous) {
		operatorLog(`INFO: Storage Capacity Recovered! (${free})` + context);
	}
}

// Whether a programme can be recorded to its end without the disk falling below the threshold.
// Of the programmes waiting to start, the protected ones take their share first, then the others in
// order as far as they fit. Not used where old files are deleted to make room.
function hasStorageRoom(program) {
	if (storageLowSpaceAction === 'remove' || getResumableInterruptedRecording(program)) return true;
	const destination = storageHealth.findDestination(config, program);
	const group = destination && storageMonitor.check(destination, { now: Date.now() });
	if (!group || !group.capacityCheckedAt) return true; // Left to ensureRecordingDestinationHealthy().
	const refused = storageRefused.get(program.id);
	const waitsForRoom = item => storageRefused.has(item.id) && storageRefused.get(item.id).freed < storageRefused.get(item.id).short;
	if (refused) {
		if (refused.checkedAt === group.capacityCheckedAt) return false;
		refused.freed += Math.max(0, group.availableBytes - refused.available);
		refused.checkedAt = group.capacityCheckedAt;
		refused.available = group.availableBytes;
		// Room that only appears because the others take less than estimated would start it half way through.
		if (waitsForRoom(program)) return false;
	}

	const waiting = reserves.filter(item => item && item.id !== program.id && !item.isSkip && !item._operatorNg && !item._operatorAbort &&
		item.start - clock < prepTime && clock <= item.end && !waitsForRoom(item) && !isRecording(item) && !isRecordedForReserve(item));
	const rank = item => boundaryOverride(item) ? 0 : item.isConflict ? 2 : 1;
	let room;
	try {
		room = storageForecast.planRoom({
			group, config, recording,
			programs: waiting.concat(program).sort((a, b) => rank(a) - rank(b) || a.start - b.start || (a.id < b.id ? -1 : 1)),
			refused: item => storageRefused.has(item.id),
			limitBytes: storageLowSpaceThresholdMB * 1024 * 1024,
			rateOf: readStorageRates(recorded, Date.now())
		}).get(program.id);
	} catch (error) {
		operatorLog('WARNING: Storage forecast failed: ' + error.message);
	}
	if (!room || !room.short) {
		if (refused) operatorLog('STORAGE ROOM: enough space now: ' + printProgram(program));
		storageRefused.delete(program.id);
		return true;
	}
	if (!refused) {
		storageRefused.set(program.id, { checkedAt: group.capacityCheckedAt, available: group.availableBytes, short: room.short, freed: 0 });
		operatorLog(`STORAGE ROOM: not started, needs up to ${storageLow.formatStorageGB(room.bytes / 1024 / 1024, 1)}, free ` +
			`${storageLow.formatStorageGB(group.availableBytes / 1024 / 1024, 1)}, keep ${storageLow.formatStorageGB(storageLowSpaceThresholdMB)}: ` + printProgram(program));
		for (const id of storageRefused.keys()) {
			if (id !== program.id && !reserves.some(item => item.id === id && clock <= item.end)) storageRefused.delete(id);
		}
		// Those refused together are told together.
		if (storageRefusals.push({ program, group, bytes: room.bytes }) === 1) setImmediate(notifyStorageRefusals);
	}
	return false;
}

function notifyStorageRefusals() {
	const refusals = storageRefusals;
	storageRefusals = [];
	for (const group of new Set(refusals.map(item => item.group))) {
		const details = { group, thresholdMB: storageLowSpaceThresholdMB, items: refusals.filter(item => item.group === group) };
		externalNotifier.storageRefused(details);
		if (notificationSettings.command && notificationSettings.source === 'notificationCommand') {
			sendNotification(notification.createStorageRefusedNotification(details));
		}
	}
}

function forecastStorage(group) {
	return storageForecast.forecastShortage({
		group, config, reserves, recording, recorded,
		rateOf: readStorageRates(recorded, Date.now()),
		limitBytes: storageLowSpaceThresholdMB * 1024 * 1024,
		now: Date.now()
	});
}

function describeStorageForecast(group) {
	return storageForecast.describeForecast(forecastStorage(group), Date.now());
}

// The outlook of a disk that is not low yet but is expected to be within the days to warn before.
// Capacity is checked every 20 seconds while recording, so the answer is kept for a while.
function getStorageShortage(group) {
	if (group.phase || !storageShortageWarningDays) return '';
	const now = Date.now();
	const last = storageShortages.get(group.filesystemKey);
	if (last && now - last.at < 10 * 60 * 1000) return last.text;
	let text = '';
	try {
		const forecast = forecastStorage(group);
		if (storageForecast.isSoon(forecast, storageShortageWarningDays, now)) text = storageForecast.describeForecast(forecast, now);
	} catch (error) {
		operatorLog('WARNING: Storage forecast failed: ' + error.message);
	}
	storageShortages.set(group.filesystemKey, { at: now, text });
	return text;
}

// The other disk with the most free space when last checked, to move recordings or rules to.
function describeRoomiestStorage(group) {
	const roomiest = storageHealth.getDestinations(config)
		.map(destination => storageDisplaySnapshots.get(storageRuntimeState.destinationToken(destination)))
		.filter(storage => storage && storage.capacityReliable === true && storage.filesystemId !== group.filesystemId &&
			storage.available > group.availableBytes)
		.sort((a, b) => b.available - a.available)[0];
	return roomiest ? `${roomiest.name}（空き ${storageLow.formatStorageGB(roomiest.available / 1024 / 1024, 0)}）` : '';
}

function handleStorageGroup(group, recordingEvent) {
	if (!group || !group.filesystemKey) return;
	logStorageGroup(group, recordingEvent);
	if (group._handledCapacityCheckedAt === group.capacityCheckedAt) {
		persistStorageRuntimeState();
		return;
	}
	Object.defineProperty(group, '_handledCapacityCheckedAt', {
		enumerable: false,
		configurable: true,
		writable: true,
		value: group.capacityCheckedAt
	});
	const shortage = getStorageShortage(group);
	const warned = shortage ? Object.assign({}, group, { phase: 'warning', shortage }) : group;
	externalNotifier.storage(warned, {
		warningIntervalMs: storageLowSpaceWarningIntervalTime,
		warningThresholdMB: storageLowSpaceWarningThresholdMB,
		cleanupThresholdMB: storageLowSpaceThresholdMB,
		shortageDays: storageShortageWarningDays,
		forecast: () => describeStorageForecast(group),
		roomiest: () => describeRoomiestStorage(group)
	});
	notifyStorageGroup(warned);
	if (group.phase !== 'cleanup') {
		const previous = storageCleanupState[group.filesystemKey];
		if (previous && previous.mountFingerprint === group.mountFingerprint) {
			delete storageCleanupState[group.filesystemKey];
		}
		persistStorageRuntimeState();
		return;
	}

	let cleanupFailed = false;
	if (storageLowSpaceAction === 'remove') {
		const previous = storageCleanupState[group.filesystemKey];
		if (!previous || previous.handledCapacityCheckedAt !== group.capacityCheckedAt) {
			const candidates = findRecordedCleanupCandidates(group, 5);
			storageCleanupState[group.filesystemKey] = {
				mountFingerprint: group.mountFingerprint,
				cleanupCandidateSource: true,
				cleanupCandidates: candidates.map(candidate => ({ name: candidate.name, size: candidate.size, mtimeMs: candidate.mtimeMs })),
				cleanupCandidatesCheckedAt: Date.now(),
				handledCapacityCheckedAt: group.capacityCheckedAt,
				awaitingCapacityRefresh: false,
				cleanupFallbackStopAll: false
			};
			if (candidates.length > 0 && removeOldestRecordedFileOnFilesystem(group, candidates[0])) {
				storageCleanupState[group.filesystemKey].awaitingCapacityRefresh = true;
				storageCleanupState[group.filesystemKey].cleanupCandidates = findRecordedCleanupCandidates(group, 5).map(candidate => ({
					name: candidate.name, size: candidate.size, mtimeMs: candidate.mtimeMs
				}));
			} else {
				operatorLog('WARNING: Storage cleanup cannot safely free space; stopping recordings on the low filesystem.');
				storageCleanupState[group.filesystemKey].cleanupFallbackStopAll = true;
				cleanupFailed = true;
			}
		}
	}

	group.stopNewRecordings = true;
	if (storageLow.shouldStopCurrentRecordings(storageLowSpaceAction, cleanupFailed)) {
		stopRecordingsOnFilesystem(group.filesystemKey);
	}
	persistStorageRuntimeState();
}

function checkActiveRecordingStorage() {
	const checked = new Set();
	recording.slice().forEach(program => {
		const filesystemKey = getProgramStorageFilesystemId(program);
		if (!filesystemKey || checked.has(filesystemKey)) return;
		checked.add(filesystemKey);
		const destination = storageHealth.findDestination(config, program);
		if (!destination) return;
		const cleanupState = storageCleanupState[filesystemKey];
		const group = storageMonitor.check(destination, {
			now: Date.now(),
			refreshAfterMs: cleanupState && cleanupState.awaitingCapacityRefresh === true ? 1000 : undefined
		});
		if (group && group.capacityCheckedAt) handleStorageGroup(group);
		else persistStorageRuntimeState();
	});
}

function checkStorageAfterRecordingClose(program) {
	if (!program || !program._storageFilesystemKey) return;
	const destination = storageHealth.findDestination(config, program);
	if (!destination) return;
	const group = storageMonitor.check(destination, { now: Date.now(), refreshAfterMs: 1000 });
	if (group && group.capacityCheckedAt) handleStorageGroup(group, 'recording-end');
	else persistStorageRuntimeState();
}

function storageStateFromGroup(group, destination) {
	return Object.assign({}, group, {
		id: destination.id || null,
		name: destination.name,
		path: destination.path,
		configuredPath: destination.configuredPath || destination.path,
		expectedMount: destination.expectedMount || null,
		rootProtectionEnabled: destination.rootProtectionEnabled === true,
		capacityReliable: Number(group.capacityCheckedAt) > 0,
		total: typeof group.totalBytes === 'number' ? group.totalBytes : group.total,
		used: typeof group.usedBytes === 'number' ? group.usedBytes : group.used,
		available: typeof group.availableBytes === 'number' ? group.availableBytes : group.available,
		lowSpacePhase: group.phase || null,
		// Manual observations are display-only. Never persist an operational stop decision from them.
		stopNewRecordings: false
	});
}

function sharesKnownFilesystem(destination, source) {
	function sameKnownIdentity(candidate) {
		if (!candidate || candidate.filesystemKey !== source.filesystemKey) return false;
		const sourceFingerprints = source.mountFingerprints || (source.mountFingerprint ? [ source.mountFingerprint ] : []);
		const candidateFingerprints = candidate.mountFingerprints || (candidate.mountFingerprint ? [ candidate.mountFingerprint ] : []);
		return sourceFingerprints.length > 0 && sourceFingerprints.some(value => candidateFingerprints.includes(value));
	}
	const operational = storageMonitor.getByDestination(destination);
	if (sameKnownIdentity(operational)) return true;
	const cached = storageDisplaySnapshots.get(storageRuntimeState.destinationToken(destination));
	return sameKnownIdentity(cached);
}

function applyManualStorageSnapshots(states, selected, allRequested) {
	const configured = storageHealth.getDestinations(config);
	const selectedTokens = new Set(selected.map(storageRuntimeState.destinationToken));
	states.forEach(state => {
		storageDisplaySnapshots.set(storageRuntimeState.destinationToken(state), Object.assign({}, state));
	});
	if (allRequested || states.length !== 1) return;
	const source = states[0];
	configured.forEach(destination => {
		const token = storageRuntimeState.destinationToken(destination);
		if (selectedTokens.has(token) || !sharesKnownFilesystem(destination, source)) return;
		storageDisplaySnapshots.set(token, storageStateFromGroup(source, destination));
	});
}

async function handleManualStorageRefresh(request) {
	if (!request || (request.all !== true && !Object.prototype.hasOwnProperty.call(request, 'storageId'))) {
		throw ipcRequestError('invalid_request', 400, '更新対象が不正です。');
	}
	const configured = storageHealth.getDestinations(config);
	let selected;
	if (request.all === true) {
		selected = configured.slice();
	} else {
		const requestedId = request.storageId === null ? null : String(request.storageId);
		selected = configured.filter(destination => (destination.id || null) === requestedId);
		if (selected.length !== 1) {
			throw ipcRequestError('storage_not_found', 404, '指定された録画先は設定されていません。');
		}
	}
	if (selected.length === 0) {
		throw ipcRequestError('storage_not_found', 404, '更新対象の録画先がありません。');
	}

	const refresh = storageManualRefresh.collect(selected, {
		inspect: storageHealth.inspectDestination,
		checkIntervalMs: 20000,
		inspectOptions: {
			warningEnabled: storageLowSpaceWarningEnabled,
			warningThresholdMB: storageLowSpaceWarningThresholdMB,
			cleanupThresholdMB: storageLowSpaceThresholdMB
		},
		now: Date.now
	});
	const failures = refresh.failures;
	const successfulStates = refresh.states;
	applyManualStorageSnapshots(successfulStates, selected, request.all === true);
	if (successfulStates.length > 0) persistStorageRuntimeState(true);

	return {
		total: selected.length,
		updated: selected.length - failures.length,
		failed: failures.length,
		failures: failures
	};
}

function startStorageRefreshServer() {
	storageRefreshServer = storageRefreshIpc.createServer({
		socketPath: STORAGE_REFRESH_SOCKET,
		handler: runManualStorageRefresh,
		log: operatorLog
	});
	storageRefreshServer.listen().then(() => {
		operatorLog('Storage refresh IPC listening.');
	}).catch(error => {
		operatorLog('WARNING: Storage refresh IPC startup failed: ' + error.message);
		storageRefreshServer = null;
	});
}

startStorageRefreshServer();

// Periodic check of every recording destination, with or without reservations. It must not wake a
// sleeping HDD, so it reads only mount information and /sys (lib/storage-presence.js); the full
// Storage Health check runs only when the confirmed state changes, to update the storage screen.
const STORAGE_PRESENCE_INTERVAL_MS = 60 * 1000;
let storagePresenceTimer = null;
// Where each destination was mounted when the last Operator saved its storage state. The mount does
// not depend on the low-space thresholds, so it is kept even when changed thresholds make the rest of
// that state unusable; otherwise a mount that failed at boot would be judged against its parent.
const storageSavedMounts = (() => {
	const saved = storageRuntimeState.readSnapshot(fs, STORAGE_STATE_FILE, getStorageSnapshotCompatibility());
	const mounts = new Map();
	storageHealth.getDestinations(config).forEach(destination => {
		const storage = saved && saved.state.storages.find(item => storageRuntimeState.matchesDestination(item, destination));
		if (storage && storage.mountPoint) mounts.set(storageRuntimeState.destinationToken(destination), storage.mountPoint);
	});
	return mounts;
})();
const storagePresence = require('./lib/storage-presence');
const storageAwayMounts = new Map(storagePresence.readAway(__dirname).map(row => [row.path, row.mountPoint]));
const storagePresenceWatch = storagePresence.createPresenceWatch({
	getDestinations: () => storageHealth.getDestinations(config),
	getObservedMount: destination => storageMonitor.getByDestination(destination)?.mountPoint ||
		storageDisplaySnapshots.get(storageRuntimeState.destinationToken(destination))?.mountPoint ||
		storageSavedMounts.get(storageRuntimeState.destinationToken(destination)) || storageAwayMounts.get(destination.path) || null,
	onConfirmed: (destination, result, previous) => {
		const now = Date.now();
		const upcoming = reserves.filter(program => program && !program.isSkip && program.end > now &&
			storageHealth.findDestination(config, program)?.path === destination.path);
		externalNotifier.destination(destination, result, {
			upcoming: { count: upcoming.length, firstStart: Math.min(...upcoming.map(program => program.start)) }
		});
		if (previous === result.status) return;
		try { storagePresence.noteAway(__dirname, destination, result); }
		catch (error) { operatorLog('WARNING: storage presence could not be saved: ' + error.message); }
		operatorLog((result.status === 'ok' ? 'STORAGE PRESENCE: ok ' : 'WARNING: STORAGE PRESENCE: ' + result.status + ' ') +
			destination.path + ' (mount ' + result.mountPoint + ')');
		// Nothing has changed for the screen when the first check after startup finds it ok.
		if (previous === null && result.status === 'ok') return;
		runManualStorageRefresh({ storageId: destination.id || null }).catch(error => {
			operatorLog('WARNING: storage refresh after presence change failed: ' + error.message);
		});
	}
});
function startStoragePresenceWatch() {
	if (process.platform !== 'linux') return;
	storagePresenceTimer = setInterval(() => storagePresenceWatch.check(), STORAGE_PRESENCE_INTERVAL_MS);
	storagePresenceWatch.check();
}

function ipcRequestError(code, statusCode, publicMessage) {
	const error = new Error(publicMessage);
	error.code = code;
	error.statusCode = statusCode;
	error.publicMessage = publicMessage;
	return error;
}

function getRecordedThumbnailDuration(entry) {
	const measured = Number(entry && entry.recordedDurationSeconds);
	if (Number.isFinite(measured) && measured > 0) return measured;
	const actual = Number(entry && entry.operatorActualSeconds);
	if (Number.isFinite(actual) && actual > 0) return actual;
	return null;
}

// Read-only snapshot. All queue data are already in Operator memory; do not stat TS files.
function postProcessingMonitorStatus(recordingJobsOnly = false) {
	const manual = recordedMaintenance.monitorState({ pendingLimit: Infinity, includeActiveStages: !recordingJobsOnly });
	const thumbnail = recordedThumbnailGenerator.getState();
	const thumbnailPending = recordedThumbnailGenerator.getPendingJobs(Infinity);
	if (recordingJobsOnly) {
		const waiting = manual.pendingJobs.map(({ id, type }) => ({ id, type }));
		const running = [];
		const add = (jobs, type, id) => { if (id !== null && id !== undefined) jobs.push({ type, id: String(id) }); };
		for (const job of durationProbeQueue) add(waiting, 'ffprobe', recordedForPath(job.filePath)?.id);
		for (const job of activeDurationProbeJobs.values()) add(running, 'ffprobe', recordedForPath(job.filePath)?.id);
		for (const job of thumbnailPending) add(waiting, 'thumbnail', job.id);
		add(running, 'thumbnail', thumbnail.active);
		if (!thumbnailPending.some(job => String(job.id) === manual.autoThumbnailId)) add(running, 'thumbnail', manual.autoThumbnailId);
		if (manual.activeTask && manual.activeTask.type !== 'thumbnail') {
			add(running, manual.activeTask.type, manual.activeTask.id);
		}
		add(running, 'ts', manual.autoTsId);
		if (autoTsAnalysisEnabled && !manual.autoTsPaused) add(waiting, 'ts', nextAutoTsCandidate()?.id);
		return { recordingJobsVersion: 1, waiting, running, autoTsEnabled: autoTsAnalysisEnabled,
			sourceMissing: recordedThumbnailGenerator.getSourceMissingIds() };
	}
	const remaining = { ffprobe: new Set(), thumbnail: new Set(), ts: new Set() };
	const auto = recordedMaintenance.autoStatus(remaining.ts);
	const autoThumbnail = recordedMaintenance.autoThumbnailStatus(remaining.thumbnail);
	const importTask = recordedMaintenance.folderImportStatus();
	const followUp = recordedMaintenance.importFollowUpStatus();
	const rename = recordedFolderApply.get();
	const recordingWait = importRecordingBlocked();
	const queued = [];
	const running = [];
	const grouped = [];
	const queue = item => { queued.push(item); return item; };
	const run = item => { running.push(item); return item; };
	const group = (type, title, state, note, time, extra = {}) => {
		const item = { type, title, state, note, ...extra };
		if (state === 'running') run({ ...item, startedAt: time });
		else grouped.push({ ...item, queuedAt: time });
	};
	const matchActive = Boolean(matchLedgerProcess || followUp.activeMatch || followUp.legacyMatch && importTask.active);
	const matchPending = Boolean(matchLedgerUpdateReason || followUp.matchAt !== null);
	const matchPaused = !matchLedgerUpdateReason && followUp.legacyMatch && importTask.paused && !followUp.activeMatch;
	const matchError = !matchLedgerUpdateReason && followUp.matchError;
	const matchState = matchActive ? 'running' : matchError || matchPaused ? 'held' : matchPending ? 'waiting' : 'idle';
	const matchNote = matchError || (matchPaused ? '停止中' :
		!matchActive && recordingWait && !matchLedgerUpdateReason && matchPending ? '録画優先' : '');
	if (matchActive || matchPending) {
		group('match', matchLedgerProcess ? 'match更新' : matchLedgerUpdateReason || '取り込んだ録画の反映',
			matchState, matchNote, followUp.activeMatch || (matchLedgerUpdateReason ? matchLedgerPendingAt : followUp.matchAt));
	}
	function durationTask(job) {
		const row = recordedForPath(job.filePath);
		return { type: 'ffprobe', title: row?.title || path.basename(job.filePath), file: job.filePath,
			id: job.importId || row?.id || null, queuedAt: job.queuedAt, startedAt: job.startedAt,
			note: job.importId && recordingWait ? '録画優先' : '' };
	}
	for (const job of durationProbeQueue) queue(durationTask(job));
	for (const job of activeDurationProbeJobs.values()) run(durationTask(job));
	const retryableProbes = followUp.probes.filter(target => target.probe === 'retryable');
	const automaticProbes = followUp.probes.length - retryableProbes.length;
	for (const target of followUp.probes) {
		queue({ type: 'ffprobe', id: target.id, title: path.basename(target.recorded), queuedAt: target.queuedAt,
			state: target.probe === 'retryable' ? 'held' : 'waiting',
			note: target.probe === 'retryable' ? '再試行待ち' : recordingWait ? '録画優先' : '' });
	}
	for (const job of thumbnailPending) queue({ type: 'thumbnail',
		title: recordedTitleForId(job.id), id: job.id, queuedAt: job.requestedAt || job.queuedAt });
	for (const job of manual.pendingJobs) queue({ ...job, title: recordedTitleForId(job.id) });
	if (thumbnail.active) run({ type: 'thumbnail', id: thumbnail.active, title: recordedTitleForId(thumbnail.active) });
	if (remaining[manual.active?.type]) run({ ...manual.active, title: recordedTitleForId(manual.active.id) });
	if (auto.current) run({ type: 'ts', id: auto.current.id, title: auto.current.title || recordedTitleForId(auto.current.id) });
	if (autoThumbnail.current) run({ type: 'thumbnail', ...autoThumbnail.current });

	const importStages = { scan: '候補収集', inspect: '番組特定', review: '重複判定', register: '台帳登録', library: 'ライブラリの確認', approval: '登録の承認待ち' };
	const importing = importStages[importTask?.phase];
	const importHeld = importTask?.held || 0;
	// Files an import left unregistered wait for nothing: nothing resumes them, so a finished
	// import is idle with nothing remaining. The line it left among the finished tasks lists them.
	const importRemaining = importing && importTask.phase === 'scan' ? null : importing ?
		Math.max(importHeld, importTask.total - importTask.registered) : 0;
	const importState = importTask?.error || importTask?.paused && importing ? 'held' :
		importing ? (importTask.active && !importTask.recordingWait ? 'running' : 'waiting') : 'idle';
	const importNote = importTask?.error || (importTask?.paused && importing ? '停止中' :
		importing ? [importTask.recordingWait ? '録画優先' : '', importing,
			importHeld ? `未登録 ${importHeld}件` : ''].filter(Boolean).join('・') : '');
	if (importing) group('folder-import', importTask.folder || '全録画先', importState, importNote, importTask.startedAt);

	// Renames and moves share one job; the kind shown follows the job.
	const renaming = Boolean(rename) && ['queued', 'running'].includes(rename.status);
	const renameRemaining = renaming && Number.isFinite(rename.progress.total) ?
		Math.max(0, rename.progress.total - rename.progress.processed) : renaming ? null : 0;
	const renameWaiting = renaming && (rename.status === 'queued' || rename.waiting);
	const renameNote = !renaming ? '' : renameWaiting ? fileOrganizeWaitReason() :
		Number.isFinite(rename.progress.total) ? `${rename.progress.processed} / ${rename.progress.total}件` +
			(rename.progress.totalBytes ? `・${Math.floor(rename.progress.bytes / rename.progress.totalBytes * 100)}%` : '') :
			rename.progress.phase || '';
	if (renaming) {
		group(fileOrganizeType(rename), fileOrganizeTitle(rename), renameWaiting ? 'waiting' : 'running',
			renameNote, rename.startedAt || rename.queuedAt, fileOrganizeCancel(rename));
	}
	const splitting = recordedMaintenance.splitStatus();
	const splitRunning = splitting.some(split => split.status === 'running' && !split.waitReason);
	const splitNote = split => [split.waitReason === 'recording' ? '録画優先' : '', `${split.done} / ${split.total}本`].filter(Boolean).join('・');
	for (const split of splitting) {
		group('split', split.title, split.waitReason ? 'waiting' : 'running', splitNote(split), split.waitReason ? split.queuedAt : split.startedAt, { id: split.id });
	}
	// Count the same target only once across planned, queued and running work.
	const key = item => item.type + ':' + (item.id ?? item.file);
	const seen = new Set();
	const unique = items => items.filter(item => {
		if (!remaining[item.type]) return true;
		const identity = key(item);
		if (seen.has(identity)) return false;
		seen.add(identity);
		remaining[item.type].add(String(item.id ?? item.file));
		return true;
	});
	const active = unique(running);
	queued.sort((a, b) => (a.queuedAt || 0) - (b.queuedAt || 0));
	const waiting = unique(queued);
	// A request for many recordings (from the ledger check) counts its items not yet run.
	const batch = recordedMaintenance.batchStatus?.() || null;
	const batchOpen = Boolean(batch) && ['queued', 'running'].includes(batch.status);
	if (batchOpen) for (const id of batch.pendingIds) remaining[batch.kind].add(String(id));
	const batchCancel = batchOpen && batch.status === 'queued' ? { batchId: batch.id, cancellable: true } : {};
	if (batchOpen) {
		group(batch.kind, 'まとめて依頼', 'waiting', [importRecordingBlocked() ? '録画優先' : '',
			`${batch.complete + batch.failed} / ${batch.total}件`].filter(Boolean).join('・'), batch.queuedAt, { ...batchCancel, batch: true });
	}
	const stateFor = (type, autoEnabled) => active.some(item => item.type === type) ? 'running' :
		waiting.some(item => item.type === type && item.state !== 'held') || remaining[type].size && autoEnabled ||
			batchOpen && batch.kind === type ?
			'waiting' : remaining[type].size ? 'held' : 'idle';
	const ffprobeState = stateFor('ffprobe', false);
	const thumbnailState = stateFor('thumbnail', !autoThumbnail.paused);
	const tsState = stateFor('ts', auto.enabled && !auto.paused);
	for (const [type, state, title, note] of [
		['thumbnail', thumbnailState, '未生成の録画・MP4', autoThumbnail.paused ? '自動補完を停止中' : ''],
		['ts', tsState, '未解析の録画', auto.paused ? '自動解析を停止中' : !auto.enabled ? '自動解析が無効' :
			auto.state === 'recording-transition' ? '録画優先' : auto.state === 'recording-limit' ? '録画本数の上限' : '']
	]) {
		if (state === 'waiting' && !waiting.some(item => item.type === type) && !(batchOpen && batch.kind === type)) {
			group(type, title, state, note);
		}
	}
	const visibleWaiting = grouped.concat(waiting.slice(0, 5));
	const taskStatus = [
		{ type: 'match', state: matchState, remaining: Number(matchPending || matchActive),
			note: matchNote, retry: Boolean(matchError) },
		{ type: 'ffprobe', state: ffprobeState, remaining: remaining.ffprobe.size,
			note: [recordingWait && automaticProbes ? '録画優先' : '',
				retryableProbes.length ? `再試行待ち ${retryableProbes.length}件` : ''].filter(Boolean).join('・') },
		{ type: 'thumbnail', state: thumbnailState,
			remaining: autoThumbnail.remaining === null ? null : remaining.thumbnail.size,
			note: autoThumbnail.paused ? '自動補完を停止中' : '', ...(batch?.kind === 'thumbnail' ? batchCancel : {}) },
		{ type: 'ts', state: tsState, remaining: remaining.ts.size,
			note: !auto.enabled ? '自動解析が無効' : auto.paused ? '自動解析を停止中' :
				auto.state === 'recording-transition' ? '録画優先' : auto.state === 'recording-limit' ? '録画本数の上限' : '',
			...(batch?.kind === 'ts' ? batchCancel : {}) },
		{ type: 'folder-import', state: importState, remaining: importRemaining, note: importNote, unregistered: importHeld },
		{ type: 'split', state: splitRunning ? 'running' : splitting.length ? 'waiting' : 'idle', remaining: splitting.length,
			note: splitting.length ? splitNote(splitting[0]) : '' },
		{ type: fileOrganizeType(rename), state: renaming ? renameWaiting ? 'waiting' : 'running' : 'idle',
			remaining: renameRemaining, note: renameNote, ...fileOrganizeCancel(rename) }
	];
	if (postProcessingHold.held()) {
		for (const row of taskStatus) {
			if (row.state === 'running') row.note = ['完了後に停止', row.note].filter(Boolean).join('・');
			else if (row.state === 'waiting') Object.assign(row, { state: 'held', note: '全体停止中' });
		}
	}
	const recentTs = [];
	for (const entry of recorded) {
		const analysis = entry?.savedTsAnalysis;
		const result = analysis?.result;
		const checkedAt = Number(analysis?.checkedAt);
		if (!result || !['NO_FINDINGS', 'SUSPECT', 'ERROR'].includes(result.status) ||
			!Number.isFinite(checkedAt) || checkedAt <= 0) continue;
		recentTs.push({ id: String(entry.id), title: entry.title || entry.fullTitle || String(entry.id),
			checkedAt, status: result.status, review: recordedAutoAnalysis.reviewState(entry), ccErrorEvents: Number(result.ccErrorEvents) || 0,
			pcrGapEvents: Number(result.pcrGapEvents) || 0, error: String(result.error || '') });
		recentTs.sort((a, b) => b.checkedAt - a.checkedAt);
		if (recentTs.length > 5) recentTs.pop();
	}
	const currentTs = auto.current ? { ...auto.current, mode: 'auto' } :
		manual.active?.type === 'ts' ? { ...manual.active, title: recordedTitleForId(manual.active.id), mode: 'manual' } : null;
	if (currentTs) {
		const row = recorded.find(entry => entry && String(entry.id) === String(currentTs.id));
		currentTs.recordedPath = row?.recorded || '';
	}
	// Use the already loaded ledger for HOVER; do not access TS files.
	const ids = new Set([...visibleWaiting, ...active, ...recentPostProcessing, ...recentTs, currentTs]
		.filter(item => item?.id !== null && item?.id !== undefined)
		.map(item => String(item.id)));
	const programs = {};
	for (const entry of recorded) {
		if (!entry || !ids.has(String(entry.id))) continue;
		const channel = entry.channel || {};
		programs[String(entry.id)] = {
			title: entry.title, fullTitle: entry.fullTitle, start: entry.start, end: entry.end,
			description: entry.description, detail: entry.detail, category: entry.category,
			channel: { id: channel.id, name: channel.name, type: channel.type, hasLogoData: channel.hasLogoData }
		};
	}
	return {
		monitorVersion: 1, updatedAt: Date.now(),
		hold: postProcessingHold.status(),
		queues: taskStatus,
		running: active,
		queuedTotal: grouped.length + waiting.length,
		waiting: visibleWaiting,
		completed: recentPostProcessing.slice(),
		recentTs,
		programs,
		auto,
		autoThumbnail,
		currentTs,
		// Counts let the WUI tell the user what an import added once it completes.
		folderImport: importTask ? { id: importTask.id, all: importTask.all, phase: importTask.phase,
			paused: importTask.paused, scanFailures: importTask.scanFailures, reasons: importTask.reasons,
			startedAt: importTask.startedAt || null,
			ended: importTask.ended === true, error: importTask.error || null, registered: importTask.registered || 0,
			libraryRegistered: importTask.libraryRegistered || 0, libraryRemoved: importTask.libraryRemoved || 0, held: importTask.held || 0 } : null,
		importProbeRetry: followUp.canRetryProbes === true
	};
}

// Why queued (or paused) file organizing is not moving. Shown to the user.
function fileOrganizeWaitReason() {
	if (postProcessingHold.held()) return '後処理の一時停止中';
	if (importRecordingBlocked()) return '録画優先';
	if (recordedCommandsInFlight || recordedCommandQueue.length) return '録画後コマンドの完了待ち';
	return '他の後処理の完了待ち';
}

// Kinds of post-processing: 'rename' (series file names) and 'move' (sorting into folders).
function fileOrganizeType(job) {
	return job?.action === 'rename' ? 'rename' : 'move';
}

// A job that has not started can be cancelled, and gathering, which may copy for long, can be stopped.
function fileOrganizeCancel(job) {
	if (job?.status === 'running' && job.action === 'gather') return job.aborted ? {} : { jobId: job.id, cancellable: true, running: true };
	return job?.status === 'queued' ? { jobId: job.id, cancellable: true } : {};
}

function fileOrganizeTitle(job) {
	return job?.action === 'rename' ? job.title || 'ファイル名整理' : job?.action === 'gather' ? `${job.title || '作品'}のフォルダ` : '録画ファイルの振り分け';
}

// One line of counts for the task panel, the history and notifications:
// only the kinds that happened, in a fixed order, e.g. "移動 30件・リネーム 12件".
function fileOrganizeCounts(job) {
	const rows = job?.result?.results || [];
	const done = action => rows.filter(row => row.status === 'complete' && row.action === action).length;
	const stopped = job?.aborted ? rows.filter(row => row.status === 'unapplied').length : 0;
	const counts = { move: done('move') + done('gather'), repair: done('repair'), rename: done('rename'),
		held: rows.filter(row => row.status === 'excluded').length,
		failed: rows.filter(row => ['failed', 'recovery', 'unapplied'].includes(row.status)).length - stopped };
	if (job?.error && job.action === 'rename') counts.failed = Math.max(counts.failed, (job.progress?.total || 0) - counts.rename);
	counts.text = [['移動', counts.move], ['パス修正', counts.repair], ['リネーム', counts.rename], ['保留', counts.held], ['中止', stopped], ['失敗', counts.failed]]
		.filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}件`).join('・') ||
		(job?.status === 'complete' ? '変更なし' : '');
	return counts;
}

function fileOrganizeJobView(job) {
	if (!job) return job;
	const view = { ...job, kind: fileOrganizeTitle(job) };
	if (job.status === 'queued' || job.status === 'running' && job.waiting) view.waitReason = fileOrganizeWaitReason();
	return view;
}

function handleRecordedThumbnailRequest(request) {
	// CLI/WUIは録画中止をファイル更新競合ではなくOperatorへ直接届ける。
	if (request && request.action === 'stop-recording') {
		const id = typeof request.recordingId === 'string' ? request.recordingId : '';
		if (!/^[a-z0-9]+$/i.test(id)) {
			throw ipcRequestError('invalid_recording_id', 400, '録画IDが不正です。');
		}
		const program = recording.find(item => item.id === id);
		if (!program) {
			throw ipcRequestError('recording_not_found', 404, '指定された番組は録画中ではありません。');
		}
		if (program._operatorHistoryPending || program._operatorManualRemovalPending) {
			return { accepted: true, status: 'finishing' };
		}
		stopRecording(id, 'ABORT RECORDING');
		return { accepted: true, status: 'stopping' };
	}
	if (request && request.folderOrganize === true) {
		if (request.action === 'state') return { version: 1, seriesRename: true, renameQueue: true, organizeQueue: true, gather: true, busy: isFolderOrganizing(),
			queued: recordedFolderApply.queued(), job: fileOrganizeJobView(recordedFolderApply.get()), pending: recordedFolderApply.pending() };
		if (request.action === 'rename-cancel') {
			const job = recordedFolderApply.cancel(String(request.jobId || ''));
			wakePostProcessing();
			return { version: 1, job };
		}
		if (!['run', 'rename', 'gather'].includes(request.action)) throw ipcRequestError('invalid_request', 400, '振り分け操作が不正です。');
		const input = { requestId: request.requestId,
			title: typeof request.title === 'string' ? request.title.slice(0, 200) : undefined,
			total: Number.isSafeInteger(request.total) && request.total >= 0 ? request.total : undefined };
		// Queued: runPostProcessing starts it before automatic full-file reads.
		const job = recordedFolderApply.enqueue(request.action, input);
		wakePostProcessing();
		return { version: 1, job: fileOrganizeJobView(job) };
	}
	// Allowed while a rename runs: holding is how the user stops the rest of the pipeline.
	if (request?.maintenance === true && ['postprocess-hold', 'postprocess-release'].includes(request.maintenanceAction)) {
		return setPostProcessingHold(request.maintenanceAction === 'postprocess-hold');
	}
	// Asked before a recording is deleted: without it, a split loses the parts already written too.
	if (request?.maintenance === true && request.maintenanceAction === 'split-active') {
		return { splitting: recordedMaintenance.splitStatus().some(split => split.id === String(request.id)) };
	}
	if (isFolderOrganizing() && !request?.organizerIndex && !(request?.maintenance === true ?
		['state', 'monitor-status', 'folder-import-destinations', 'folder-import-unregistered',
			'folder-import-pause'].includes(request.maintenanceAction) : request?.action === 'status')) {
		throw ipcRequestError('folder_organize_busy', 409, '振り分け適用中です。完了後に再操作してください。');
	}
	if (request?.id && !(request.maintenance ? ['state', 'monitor-status'].includes(request.maintenanceAction) : request.action === 'status')) {
		const pendingId = folderPendingId();
		if (pendingId === '*' || String(request.id) === pendingId) throw ipcRequestError('folder_recovery_required', 409, '未完了の振り分けを復旧してから操作してください。');
	}
	if (request && request.organizerIndex === true) return updateRecordedSeriesIndex(request);
	if (request?.maintenance === true && request.maintenanceAction === 'monitor-status') return postProcessingMonitorStatus(request.recordingJobsOnly === true);
	if (request && request.maintenance === true) return recordedMaintenance.request(Object.assign({}, request, { action: request.maintenanceAction }));
	const id = request && String(request.id || '');
	const outputPath = recordedThumbnail.resolveOutputPath(RECORDED_THUMBNAIL_DIR, id);
	if (!outputPath) {
		throw ipcRequestError('invalid_recorded_id', 400, '録画IDが不正です。');
	}
	if (request && request.action === 'status') {
		return recordedThumbnailGenerator.getStatus(id);
	}
	if (request && request.action === 'delete') {
		return recordedThumbnailGenerator.discard(id);
	}
	if (request && request.action === 'cancel') {
		return recordedThumbnailGenerator.cancel(id);
	}
	const fileResolver = require('./lib/match-detail-resolver');
	const matchItems = reservationStore.readArray(MATCH_DATA_FILE);
	const match = matchItems.filter(item => (fileResolver.normalizeMatchEntry(item).recording || fileResolver.normalizeMatchEntry(item).fileMissing || {}).recordedId === id);
	if (match.some(fileResolver.isExplicitDeletion)) throw ipcRequestError('recorded_deleted', 410, '削除済みの録画は生成できません。');
	if (match.some(item => fileResolver.normalizeMatchEntry(item).fileMissing)) throw ipcRequestError('recorded_file_missing', 410, '行方不明の録画です。状態確認から明示的に捜索してください。');
	if (fs.existsSync(outputPath)) {
		return recordedThumbnailGenerator.getStatus(id);
	}

	let entries;
	try {
		entries = heldRecorded() || reservationStore.readArray(RECORDED_DATA_FILE);
	} catch (error) {
		throw ipcRequestError('recorded_data_unavailable', 503, '録画管理データを読み取れません。');
	}
	const entry = entries.find(item => item && String(item.id) === id);
	if (!entry) {
		throw ipcRequestError('recorded_not_found', 404, '録画管理データが見つかりません。');
	}
	if (entry.operatorResumePending === true) {
		throw ipcRequestError('recording_incomplete', 409, '再開待ちの録画からはサムネイルを生成できません。');
	}
	if (typeof entry.recorded !== 'string' || entry.recorded.trim() === '' || !fs.existsSync(entry.recorded)) {
		recordedThumbnailGenerator.markSourceMissing(id);
		throw ipcRequestError('recorded_file_missing', 410, '録画ファイルが見つかりません。');
	}

	const result = recordedThumbnailGenerator.enqueue({
		id: id,
		inputPath: entry.recorded,
		durationSeconds: getRecordedThumbnailDuration(entry)
	});
	if (result.reason === 'queue-full') {
		throw ipcRequestError('thumbnail_queue_full', 429, 'サムネイル生成が混雑しています。時間をおいて再試行してください。');
	}
	if (result.reason === 'stopped') {
		throw ipcRequestError('operator_stopping', 503, 'Operator停止中のため生成を開始できません。');
	}
	if (result.reason === 'invalid') {
		throw ipcRequestError('invalid_recorded_data', 500, '録画管理データの保存先が不正です。');
	}

	return recordedThumbnailGenerator.getStatus(id);
}

function startRecordedThumbnailServer() {
	recordedThumbnailServer = storageRefreshIpc.createServer({
		socketPath: RECORDED_THUMBNAIL_SOCKET,
		handler: handleRecordedThumbnailRequest,
		log: operatorLog,
		label: 'Recorded thumbnail IPC'
	});
	recordedThumbnailServer.listen().then(() => {
		operatorLog('Recorded thumbnail IPC listening.');
	}).catch(error => {
		operatorLog('WARNING: Recorded thumbnail IPC startup failed: ' + error.message);
		recordedThumbnailServer = null;
	});
}

startRecordedThumbnailServer();

// Startup snapshots come from recoverRecordingHistory's synchronous reads.
// An asynchronous initial read could overwrite the recovered ledgers later.
// ファイル更新監視: ./data/reserves.json
chinachu.jsonWatcher(
	RESERVES_DATA_FILE,
	(err, data, mes) => {
		if (err) {
			console.error(err);
			return;
		}

		reserves = data;
		externalNotifier.conflicts(data);
		operatorLog(mes);
		wakePostProcessing();
		recordedThumbnailGenerator.resume();

		if (recording.length > 0) {
			// Rewrite the recovery rows only when a reservation change reached them.
			const before = JSON.stringify(recording);
			reserves.forEach(recordingUpdater);

			if (JSON.stringify(recording) !== before) writeRecordingData();
		}
	},
	{ create: [], now: false }
);

// ファイル更新監視: ./data/recorded.json
let watchedRecordedStamp = null;
chinachu.jsonWatcher(
	RECORDED_DATA_FILE,
	(err, data, mes) => {
		if (err) {
			console.error(err);
			return;
		}

		if (pendingRecordedLedgerWrites === 0) {
			recorded = data;
			recordedStamp = watchedRecordedStamp;
		} else recordedLedgerMissed = true;
		operatorLog(mes);
		wakePostProcessing();
	},
	{ create: [], now: false, isCurrent: () => {
		watchedRecordedStamp = ledgerStamp(RECORDED_DATA_FILE);
		return watchedRecordedStamp !== null &&
			watchedRecordedStamp === (pendingRecordedLedgerWrites === 0 ? recordedStamp : recordedLedgerLatestStamp);
	} }
);

// ファイル更新監視: ./data/recording.json
chinachu.jsonWatcher(
	RECORDING_DATA_FILE,
	(err, data, mes) => {
		if (err) {
			console.error(err);
			return;
		}

		// 録画中止処理
		// stopRecording() 側で、ストリーム開始後は短縮録画済みとして finalize する。
		// ここで先に recording から消すと recorded.json へ即時反映されないため、削除は finalize に任せる。
		data.filter(program => !!program.abort).forEach(program => {
			stopRecording(program.id, 'ABORT RECORDING');
		});
	},
	{ create: [], now: false }
);

const recordingRecovery = recoverRecordingHistory();
// The synchronous recovery setup has retained the rows still being recovered.
// Recheck persisted MISSED candidates now, even while history saves are pending.
externalNotifier.refreshOutcomes();
recordingRecovery.then(() => externalNotifier.conflicts(reserves));
scheduleMatchLedgerUpdate('operator startup');
reserveCheckLoop();
startBroadcastClockMonitor();
startStoragePresenceWatch();
scheduleAutoPostProcessingReview();
wakePostProcessing();
