'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const storageLow = require('../lib/storage-low');
const storageHealth = require('../lib/storage-health');
const { StorageMonitor } = require('../lib/storage-monitor');
const storageManualRefresh = require('../lib/storage-manual-refresh');
const storageRefreshIpc = require('../lib/storage-refresh-ipc');
const storageRuntimeState = require('../lib/storage-runtime-state');

// Exercise the existing Operator functions without starting services or opening streams.
async function assertHandoffBehavior(source) {
	const now = Date.now(), timers = [], finished = [];
	let started = 0, tunerRequests = 0, settle;
	const current = (id, seconds, protectedValue) => ({ id, title: id, end: now + seconds * 1000,
		channel: { type: 'GR', channel: id, sid: id }, _stream: {}, mirakurunStreamPath: '/' + id,
		recordingHandoffProtected: protectedValue,
		_operatorFinalize() { finished.push(id); delete this._stream; this.operatorRecordingEnd = Date.now(); } });
	const rows = [current('A', 5, true), current('B', 12, false), current('C', 18, true), current('D', 18000, false)];
	const next = { id: 'E', end: now + 60000, channel: { type: 'GR', channel: 'E', sid: 'E' }, recordingHandoffProtected: true };
	const tuners = rows.map(row => ({ types: ['GR', 'BS'], users: [{ url: row.mirakurunStreamPath }] }));
	const context = vm.createContext({ config: { recordingBoundaryPolicy: 'start' }, clock: now,
		prepTime: 20000, recording: rows, reservationStore: require('../lib/reservation-store'),
		shutdownStarted: false, handoffEndLackUsed: new Set(), reserves: [next],
		recordingAttempt: require('../lib/recording-attempt'), recordingPriority: 2,
		ensureRecordingDestinationHealthy: () => true, hasStorageRoom: () => true, getResumableInterruptedRecording: () => null,
		isRecordedForReserve: () => false, isRecording: row => context.recording.includes(row),
		operatorLog() {}, printProgram: row => row.id, writeRecordingData() {}, stopAutoIfRecordingLimitExceeded() {},
		scheduleMatchLedgerUpdate() { assert.fail('A future handoff reservation must not request a MATCH rebuild'); },
		safeAbortStream() { throw new Error('Expected the formal recording finalizer'); },
		getMirakurunJson: async () => { tunerRequests++; return { ok: true, data: tuners }; },
		doRecord: () => { started++; settle(); },
		setTimeout: (callback, delay) => { timers.push({ callback, delay }); settle(); },
		mirakurun: { getProgramStream: async () => ({}) }
	});
	vm.runInContext(source.slice(source.indexOf('function boundaryOverride('), source.indexOf('function getMirakurunJson(')) +
		source.slice(source.indexOf('function scheduleMatchAfterRecordingRemoval('), source.indexOf('function compactMatchOutput(')) +
		source.slice(source.indexOf('function finishRecordingForEndLack('), source.indexOf('// 録画中のまま固着した番組を掃除する')) +
		source.slice(source.indexOf('function prepRecord('), source.indexOf('// 録画実行')), context);
	for (const legacy of [{ allowEndLack: true }, { recordingBoundaryPolicy: 'start' }, { recordingBoundaryPolicy: 'end' }]) {
		assert.strictEqual(context.boundaryOverride(legacy), false);
	}
	for (const policy of ['start', 'end']) {
		context.config.recordingBoundaryPolicy = policy;
		for (const a of [false, true]) for (const b of [false, true]) {
			assert.strictEqual(context.mayHandoffEndEarly({ recordingHandoffProtected: a }, { recordingHandoffProtected: b }),
				a === b ? policy === 'start' : b);
		}
	}
	context.config.recordingBoundaryPolicy = 'start';
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next).needsTunerInfo, true);
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next).candidate, null);
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next, tuners).candidate.id, 'B');
	rows[2].recordingHandoffProtected = false;
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next, tuners).candidate.id, 'B');
	rows[2].recordingHandoffProtected = true;
	tuners[1].users.push({ url: '/another-service' });
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next, tuners).candidate.id, 'A');
	tuners[1].users.pop();
	context.recording = [rows[0]];
	for (const patch of [{ _stream: null }, { _operatorAbort: true }, { _operatorNg: true },
		{ _operatorEndLack: true }, { operatorRecordingEnd: now }, { _operatorHistoryPending: true }, { operatorResumePending: true },
		{ end: now }, { end: now + 21000 }, { channel: { ...next.channel, sid: 'different-service' } }]) {
		context.recording = [{ ...rows[0], ...patch }];
		assert.strictEqual(context.getHandoffEndLackCandidateInfo(next, tuners).candidate, null);
	}
	context.recording = [{ ...rows[0], end: now + 20000 }];
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next, tuners).candidate.id, 'A');
	context.recording = [rows[0]];
	const bsNext = { ...next, channel: { ...next.channel, type: 'BS' } };
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(bsNext, tuners).candidate.id, 'A');
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(bsNext, [{ ...tuners[0], types: ['GR'] }]).candidate, null);
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next, [tuners[0], tuners[0]]).candidate, null);
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next, [{ ...tuners[0], users: [...tuners[0].users, { url: '/external' }] }]).candidate, null);
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next, []).candidate, null);
	assert.strictEqual(context.getHandoffEndLackCandidateInfo({ ...next, recordingHandoffProtected: false }, tuners).candidate, null);
	context.config.recordingBoundaryPolicy = 'end';
	assert.strictEqual(context.getHandoffEndLackCandidateInfo(next, tuners).candidate, null);
	context.config.recordingBoundaryPolicy = 'start';
	context.recording = rows.slice();
	await new Promise(resolve => { settle = resolve; context.prepRecord({ ...next }); });
	assert.strictEqual(started, 1); assert.strictEqual(finished.length, 0); assert.strictEqual(tunerRequests, 0);
	context.recording = rows.slice();
	context.mirakurun.getProgramStream = async () => { throw { statusCode: 503, statusMessage: 'Tuner Resource Unavailable' }; };
	await new Promise(resolve => { settle = resolve; context.prepRecord(next); });
	assert.deepStrictEqual(finished, ['B']); assert.strictEqual(tunerRequests, 1);
	assert.strictEqual(rows[1].operatorEndLackByProgramId, next.id);
	assert.strictEqual(rows[1].operatorEndLackReason, 'HANDOFF_TUNER');
	assert.strictEqual(timers[0].delay, 500);
	await new Promise(resolve => { settle = resolve; timers.shift().callback(); });
	assert.deepStrictEqual(finished, ['B']); assert.strictEqual(tunerRequests, 1);
	assert.strictEqual(timers[0].delay, 500); // Same incoming recording cannot shorten a second recording.
	timers.length = 0;
	context.config.recordingBoundaryPolicy = 'end';
	await new Promise(resolve => { settle = resolve; context.prepRecord({ ...next, id: 'no-candidate' }); });
	assert.deepStrictEqual(finished, ['B']); assert.strictEqual(tunerRequests, 1);
	assert.strictEqual(timers[0].delay, 500);
	timers.length = 0;
	context.mirakurun.getProgramStream = async () => { throw { statusCode: 500 }; };
	await new Promise(resolve => { settle = resolve; context.prepRecord({ ...next, id: 'non-shortage' }); });
	assert.deepStrictEqual(finished, ['B']); assert.strictEqual(tunerRequests, 1);
	assert.strictEqual(timers[0].delay, 5000);
}

// Extend the existing Operator safety case without a server or new test cases.
async function assertRecordedCommandBehavior(source, serialSetting) {
	const serial = serialSetting !== false;
	const { EventEmitter } = require('events');
	const timers = [], children = [], launches = [], logs = [], queued = [];
	let now = 100000, syncFailure = false, failSave = false;
	let written = [];
	const context = vm.createContext({ dlnaThumbnailLink() {}, scheduleDlnaThumbnailSync() {}, syncDlnaThumbnailLinks() {},
		Promise, Date: { now: () => now },
		config: { recordedCommand: '/fixture/hook', ...(serialSetting === undefined ? {} : { recordedCommandSerial: serialSetting }) }, shutdownStarted: false,
		recordedCommandQueue: queued, recordedCommandRunning: false, recordedCommandsInFlight: 0, recordedCommandTimer: null,
		isSeriesRenaming: () => false, recordedFolderApply: { queued: () => false },
		lastRecordingTransitionAt: now, reserves: [], recording: [], isRecordedForReserve: () => false,
		handoffDelay: require('../lib/handoff-delay').handoffDelay,
		setTimeout(callback, delay) { const timer = { callback, delay }; timers.push(timer); return timer; },
		operatorLog: line => logs.push(line), printProgram: row => row.id,
		child_process: { spawn(command, args, options) {
			if (syncFailure) { syncFailure = false; throw Object.assign(new Error('private'), { code: 'EINVAL' }); }
			assert.strictEqual(options.stdio, 'ignore');
			const child = new EventEmitter(); child.pid = children.length + 1;
			children.push(child); launches.push({ command, args: Array.from(args) }); return child;
		} },
		recordedLedgerWrites: Promise.resolve(), pendingRecordedLedgerWrites: 0, recordedLedgerLatest: null, recordedLedgerMissed: false,
		RECORDED_DATA_FILE: '/fixture/recorded.json',
		reservationStore: {
			withLockAsync: async (file, callback) => { if (failSave) throw new Error('write failed'); return callback(); },
			readArray: () => written,
			writeArrayAtomic: (file, rows) => { written = JSON.parse(JSON.stringify(rows)); }
		},
		writeRecordingData() {}, removeManualReserve: async () => {}, finishPendingRecording() {},
		scheduleMatchLedgerUpdate() {}, wakePostProcessing() {}, completeOperatorShutdown() {},
		requestCompletedRecordingCsv() {},
		externalNotifier: { notify() {}, finish() {}, recordingResult() {} }, reportRecordingSaveFailure() {}
	});
	vm.runInContext(source.slice(source.indexOf('function postProcessingDelay()'), source.indexOf('// The automatic queue')) +
		source.slice(source.indexOf('function wakeRecordedCommandQueue()'), source.indexOf('async function requestCompletedRecordingCsv(')) +
		source.slice(source.indexOf('function saveCompletedRecording('), source.indexOf('function discardRecordingAfterManualRemoval(')) +
		source.slice(source.indexOf('function queueRecordedLedgerUpdate('), source.indexOf('function finishPendingRecording(')), context);
	const tick = () => { assert.ok(timers.length); timers.shift().callback(); };
	const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
	const row = id => ({ id, recorded: '/fixture/' + id + '.ts', title: 'private title', operatorRecordingEnd: now });
	let closeOutput;
	const closed = new Promise(resolve => { closeOutput = resolve; });
	const first = row('normal');
	const historySave = context.saveCompletedRecording(first, false, first.recorded, closed);
	await context.recordedLedgerWrites;
	assert.strictEqual(written.length, 1); // History committed while the file is still open.
	assert.strictEqual(queued.length, 0);
	// Use the actual close handler: closing the output releases the hook gate.
	const output = new EventEmitter(); output.writableFinished = true;
	Object.assign(context, { recFile: output, activeRecordingOutputs: new Set([output]),
		resolveOutputClosed: closeOutput, outputFailed: false, onOutputError() {},
		checkStorageAfterRecordingClose() {}, finalizeFilenameAfterClose: false,
		program: first, historySave, probeDurationAfterClose: false });
	vm.runInContext(source.slice(source.indexOf("\trecFile.once('close', () => {"), source.indexOf('\n\t// 内部用', source.indexOf("\trecFile.once('close', () => {"))), context);
	output.emit('close');
	assert.strictEqual(await historySave, true);
	await flush();
	assert.strictEqual(context.activeRecordingOutputs.size, 0);
	assert.strictEqual(queued.length, 1);
	// Ten simultaneous completions include both forms of successful short recording.
	for (let index = 1; index < 10; index++) {
		const program = row(String(index));
		if (index === 1) program.operatorAbort = true;
		if (index === 2) program.operatorEndLack = true;
		assert.strictEqual(await context.saveCompletedRecording(program, false), true);
	}
	await flush();
	assert.strictEqual(queued.length, 10);
	tick(); assert.strictEqual(launches.length, 0); assert.strictEqual(timers[0].delay, 15000);
	// Recheck the real guard on wake: a newly added reservation extends it.
	now += 15000; context.reserves = [{ start: now + 5000, end: now + 60000 }];
	tick(); assert.strictEqual(launches.length, 0); assert.strictEqual(timers[0].delay, 20000);
	now += 20000;
	context.recording = [{ start: now - 60000, end: now + 600000 }];
	tick(); // An ongoing recording alone does not block the queue.
	assert.strictEqual(launches.length, 1);
	assert.strictEqual(timers.length, serial ? 0 : 1);
	if (!serial) {
		// All ten children can start before any child closes.
		for (let index = 1; index < 10; index++) tick();
		assert.strictEqual(launches.length, 10);
	}
	assert.strictEqual(launches[0].command, '/fixture/hook');
	assert.deepStrictEqual(launches[0].args, [first.recorded, JSON.stringify(written[0])]);
	for (let index = 0; index < 10; index++) {
		assert.strictEqual(launches.length, serial ? index + 1 : 10);
		const child = children[index];
		if (index === 0) {
			child.pid = undefined;
			child.emit('error', Object.assign(new Error('private'), { code: 'ENOENT' }));
			assert.strictEqual(timers.length, 0); // Wait for close even after error.
		} else child.emit('spawn');
		child.emit('close', index === 0 || index === 1 ? 1 : index === 2 ? null : 0, index === 2 ? 'SIGTERM' : null);
		child.emit('close', 0, null); // Cannot advance twice.
		if (serial && index < 9) { assert.strictEqual(timers.length, 1); tick(); }
	}
	assert.deepStrictEqual(launches.map(item => JSON.parse(item.args[1]).id), ['normal', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
	assert.strictEqual(timers.length, 0);
	assert.ok(logs.some(line => line.includes('ENOENT')));
	assert.ok(logs.some(line => line.includes('code=1')));
	assert.ok(logs.some(line => line.includes('signal=SIGTERM')));
	assert.ok(logs.every(line => !line.includes('private')));
	context.enqueueRecordedCommand('/fixture/bad.ts', row('sync-failure'));
	context.enqueueRecordedCommand('/fixture/next.ts', row('after-failure'));
	syncFailure = true; tick(); assert.strictEqual(launches.length, 10);
	tick(); assert.strictEqual(launches.length, 11); children[10].emit('close', 0, null);
	// Failure, resume pending and failed output closure must never enqueue.
	const before = launches.length;
	assert.strictEqual(await context.saveCompletedRecording({ ...row('resume'), operatorResumePending: true }, false), true);
	assert.strictEqual(await context.saveCompletedRecording(row('output-error'), false, '/fixture/output-error.ts', Promise.resolve(false)), true);
	failSave = true;
	assert.strictEqual(await context.saveCompletedRecording(row('save-error'), false), false);
	failSave = false; await flush();
	assert.strictEqual(queued.length, 0); assert.strictEqual(launches.length, before);
	// Conversely, an already closed file must still wait for the ledger commit.
	let allowSave;
	const metadataReady = new Promise(resolve => { allowSave = resolve; });
	const waitingSave = context.saveCompletedRecording({ ...row('closed-first'), _operatorTunerInfoPromise: metadataReady }, false);
	await flush(); assert.strictEqual(queued.length, 0);
	allowSave(); assert.strictEqual(await waitingSave, true); await flush();
	assert.strictEqual(queued.length, 1); tick(); children[11].emit('close', 0, null);
	// Recovery keeps the prior eligibility and uses the existing saved JSON.
	assert.strictEqual(await context.saveCompletedRecording(row('recovered'), true), true);
	await flush(); tick(); assert.strictEqual(launches.length, before + 2);
	context.enqueueRecordedCommand('/fixture/waiting.ts', row('waiting'));
	context.shutdownStarted = true;
	children[12].emit('close', 0, null);
	if (timers.length) tick();
	context.runRecordedCommandQueue(); assert.strictEqual(launches.length, before + 2);
	context.shutdownStarted = false; context.config.recordedCommand = '';
	const waiting = queued.length;
	context.enqueueRecordedCommand('/fixture/unset.ts', row('unset')); assert.strictEqual(queued.length, waiting);
	// The live finalizer still excludes NG, and both filename branches pass the
	// same close promise. Output errors after finalize also invalidate the hook.
	assert.ok(source.includes('if (!isNgRecording) {'));
	assert.ok(source.includes('historySave = saveCompletedRecording(program, false, recPath, outputClosed);'));
	assert.ok(source.includes('historySave = saveCompletedRecording(program, false, program.recorded, outputClosed);'));
	assert.ok(source.includes('resolveOutputClosed(!outputFailed && recFile.writableFinished);'));
	assert.ok(source.includes('function onOutputError(error) {\n\t\toutputFailed = true;'));
}

function linuxDev(major, minor) {
	major = BigInt(major);
	minor = BigInt(minor);
	return ((major & 0xfffn) << 8n) |
		((major & ~0xfffn) << 32n) |
		(minor & 0xffn) |
		((minor & ~0xffn) << 12n);
}

function createStorageFs(dev, resolvedPath, calls) {
	return {
		statSync: function () {
			calls.stat += 1;
			return { dev: dev, ino: 10n, isDirectory: function () { return true; } };
		},
		realpathSync: function () { return resolvedPath; },
		accessSync: function () { calls.access += 1; },
		statfsSync: function () {
			calls.statfs += 1;
			return { bsize: 4096, blocks: 1000, bfree: 500, bavail: 400 };
		}
	};
}

function createMountFixtureFs(entries, realpaths) {
	entries = entries || {};
	realpaths = realpaths || {};
	function missing(targetPath) {
		const error = new Error('ENOENT: ' + targetPath);
		error.code = 'ENOENT';
		throw error;
	}
	return {
		statSync: function (targetPath) {
			const entry = entries[path.resolve(targetPath)];
			if (!entry) return missing(targetPath);
			return {
				dev: entry.dev,
				ino: entry.ino || 10n,
				isDirectory: function () { return entry.directory !== false; }
			};
		},
		lstatSync: function (targetPath) {
			const normalized = path.resolve(targetPath);
			const entry = entries[normalized];
			if (!entry) return missing(targetPath);
			return { isSymbolicLink: function () { return entry.symlink === true; } };
		},
		realpathSync: function (targetPath) {
			const normalized = path.resolve(targetPath);
			if (!entries[normalized] && !realpaths[normalized]) return missing(targetPath);
			return realpaths[normalized] || normalized;
		},
		accessSync: function () {},
		statfsSync: function () {
			return { bsize: 4096, blocks: 1000, bfree: 500, bavail: 400 };
		}
	};
}

describe('Operator low-storage handling', function() {
	it('blocks root filesystem fallbacks and permits a verified separate filesystem', function() {
		const rootDev = linuxDev(8, 1);
		const archiveDev = linuxDev(8, 2);
		const mountInfo = {
			available: true,
			mounts: storageHealth.parseMountInfo([
				'1 0 8:1 / / rw - ext4 /dev/root rw',
				'2 1 8:2 / /mnt/archive rw - ext4 /dev/archive rw'
			].join('\n'))
		};
		const configured = storageHealth.getDestinations({
			recordedDir: '/recorded',
			recordedStorage: { protectRootFilesystem: true },
			recordedDirs: [{ id: 'archive', name: 'Archive', path: '/mnt/archive/recorded', storage: {} }]
		});
		assert.strictEqual(configured[0].rootProtectionEnabled, true);
		assert.strictEqual(configured[0].protected, true);
		assert.strictEqual(configured[1].rootProtectionEnabled, false);
		function inspect(destinationPath, entries, realpaths, enabled) {
			return storageHealth.inspectDestination({
				id: 'target', name: 'Target', path: destinationPath, configuredPath: destinationPath,
				expectedMount: null, rootProtectionEnabled: enabled !== false, aliasIds: []
			}, {
				fs: createMountFixtureFs(entries, realpaths), mountInfo: mountInfo,
				platform: 'linux', checkCapacity: false
			});
		}

		const separate = inspect('/mnt/archive/recorded', {
			'/': { dev: rootDev }, '/mnt': { dev: rootDev }, '/mnt/archive': { dev: archiveDev },
			'/mnt/archive/recorded': { dev: archiveDev }
		});
		assert.strictEqual(separate.status, 'ok');
		assert.strictEqual(separate.rootFilesystemSame, false);
		assert.strictEqual(separate.canWrite, true);

		const rootFallback = inspect('/recorded/missing', {
			'/': { dev: rootDev }, '/recorded': { dev: rootDev }
		});
		assert.strictEqual(rootFallback.status, 'system-filesystem');
		assert.strictEqual(rootFallback.rootFilesystemSame, true);
		assert.strictEqual(rootFallback.canCreate, false);

		const separateMissing = inspect('/mnt/archive/missing', {
			'/': { dev: rootDev }, '/mnt': { dev: rootDev }, '/mnt/archive': { dev: archiveDev }
		});
		assert.strictEqual(separateMissing.status, 'missing');
		assert.strictEqual(separateMissing.rootFilesystemSame, false);
		assert.strictEqual(separateMissing.canCreate, true);

		const symlinkToRoot = inspect('/recorded-link', {
			'/': { dev: rootDev }, '/recorded-link': { dev: rootDev, symlink: true },
			'/var': { dev: rootDev }, '/var/recordings': { dev: rootDev }
		}, { '/recorded-link': '/var/recordings' });
		assert.strictEqual(symlinkToRoot.status, 'system-filesystem');

		const compatibilityOff = inspect('/recorded', {
			'/': { dev: rootDev }, '/recorded': { dev: rootDev }
		}, {}, false);
		assert.strictEqual(compatibilityOff.status, 'ok');
		assert.strictEqual(compatibilityOff.canWrite, true);
	});

	it('fails closed when root filesystem identity cannot be verified', function() {
		const destination = {
			id: 'archive', name: 'Archive', path: '/mnt/archive/recorded', configuredPath: '/mnt/archive/recorded',
			expectedMount: null, rootProtectionEnabled: true, aliasIds: []
		};
		const calls = { stat: 0, access: 0, statfs: 0 };
		const health = storageHealth.inspectDestination(destination, {
			fs: createStorageFs(linuxDev(8, 2), destination.path, calls),
			mountInfo: { available: false, mounts: [], error: new Error('unavailable') },
			platform: 'linux', checkCapacity: false
		});
		assert.strictEqual(health.status, 'unknown');
		assert.strictEqual(health.canWrite, false);
		assert.match(health.detail, /root filesystem protection/);
	});

	it('keeps recording-start safety, tuner identification, and capacity transition handling', { timeout: 5000 }, async function() {
		const source = fs.readFileSync(path.join(__dirname, '..', 'app-operator.js'), 'utf8');
		await assertHandoffBehavior(source);
		for (const serial of [undefined, true, false]) await assertRecordedCommandBehavior(source, serial);
		// Disabled automatic thumbnails must not even inspect the backfill candidates.
		let candidateChecks = 0, queuedThumbnails = 0;
		const candidate = { id: 'old-recording' };
		const thumbnailContext = vm.createContext({ dlnaThumbnailLink() {}, scheduleDlnaThumbnailSync() {}, syncDlnaThumbnailLinks() {},
			config: {}, recorded: [], recording: [], activeRecordingOutputs: new Set(), folderPendingId: () => null,
			generateThumbnailAfterClose: true, shutdownStarted: false, program: { id: 'finished' },
			finalPath: '/fixture/finished.ts', duration: 120, requestedAt: 1,
			recordedThumbnailGenerator: { enqueue: () => { queuedThumbnails++; } },
			MATCH_DATA_FILE: '/fixture/match.json', RECORDED_THUMBNAIL_DIR: '/fixture/thumbnails',
			reservationStore: { readArray: () => [] },
			require: name => { assert.strictEqual(name, './lib/match-detail-resolver'); return {}; },
			recordedThumbnail: { summarizeMissing: () => { candidateChecks++; return { remaining: 1, candidate }; } }
		});
		vm.runInContext(source.slice(source.indexOf('function getAutoThumbnailSummary('),
			source.indexOf('function stopAutoIfRecordingLimitExceeded()')), thumbnailContext);
		const enqueueStart = source.indexOf('\t\t\t\t\tif (generateThumbnailAfterClose');
		assert.ok(enqueueStart !== -1);
		const enqueueSource = source.slice(enqueueStart, source.indexOf('\n\t\t\t\t});', enqueueStart));
		for (const enabled of [undefined, true, false]) {
			thumbnailContext.config.recordedThumbnailAutoEnabled = enabled;
			const before = candidateChecks;
			const summary = thumbnailContext.getAutoThumbnailSummary();
			assert.strictEqual(summary.candidate, enabled === false ? null : candidate);
			assert.strictEqual(candidateChecks - before, enabled === false ? 0 : 1);
			const queuedBefore = queuedThumbnails;
			vm.runInContext(enqueueSource, thumbnailContext);
			assert.strictEqual(queuedThumbnails - queuedBefore, enabled === false ? 0 : 1);
		}
		const pending = { id: 'blocked', end: 100 };
		const stream = {};
		const actions = [];
		const recording = vm.createContext({ dlnaThumbnailLink() {}, scheduleDlnaThumbnailSync() {}, syncDlnaThumbnailLinks() {},
			shutdownStarted: false, isRecording: () => true, clock: 50,
			getRecordedPath: () => '/fixture/blocked.ts',
			ensureRecordingDestinationHealthy(program, wakeup, options) {
				assert.strictEqual(program, pending);
				assert.strictEqual(wakeup, false);
				assert.strictEqual(options.force, true);
				assert.strictEqual(options.recordingEvent, 'recording-start');
				actions.push('check');
				return false;
			},
			operatorLog() {}, printProgram: program => program.id,
			safeAbortStream(input) { assert.strictEqual(input, stream); actions.push('abort'); },
			removeRecording(id) { assert.strictEqual(id, pending.id); actions.push('remove'); },
			fs: { createWriteStream() { assert.fail('Unsafe recording opened an output file'); } }
		});
		const doRecordSource = source.slice(source.indexOf('function doRecord('),
			source.indexOf('function stopRecording('));
		vm.runInContext(doRecordSource, recording);
		recording.doRecord(pending, stream);
		assert.deepStrictEqual(actions, ['check', 'abort', 'remove']);

		const logs = [];
		let notifications = 0;
		let stops = 0;
		const context = {
			storageLoggedPhases: new Map(), storageCleanupState: {}, storageLow,
			storageLowSpaceThresholdMB: 3000, storageLowSpaceWarningThresholdMB: 10000,
			storageLowSpaceWarningIntervalTime: 180 * 60 * 1000, storageShortageWarningDays: 0,
			storageLowSpaceAction: 'stop', operatorLog: line => logs.push(line),
			externalNotifier: { storage() {} },
			notifyStorageGroup: () => { notifications += 1; }, persistStorageRuntimeState() {},
			stopRecordingsOnFilesystem: () => { stops += 1; }
		};
		vm.runInNewContext(source.slice(source.indexOf('function logStorageGroup('),
			source.indexOf('function checkActiveRecordingStorage(')), context);
		const group = (phase, time, filesystemKey = 'disk-a') => ({
			phase, capacityCheckedAt: time, filesystemKey, availableBytes: 2000 * 1024 * 1024
		});
		context.handleStorageGroup(group(null, 1));
		assert.strictEqual(logs.length, 0);
		context.handleStorageGroup(group('warning', 2));
		context.handleStorageGroup(group('warning', 3));
		assert.strictEqual(logs.length, 1);
		assert.match(logs[0], /WARNING: Storage Low Space! \(1\.95 GB < 9\.765625 GB\)/);
		const cached = group('warning', 4);
		context.handleStorageGroup(cached);
		const notifiedBeforeEvents = notifications;
		context.handleStorageGroup(cached, 'recording-start');
		context.handleStorageGroup(cached, 'recording-end');
		assert.strictEqual(notifications, notifiedBeforeEvents);
		assert.strictEqual(logs.length, 3);
		assert.match(logs[1], /event=recording-start/);
		assert.match(logs[2], /event=recording-end/);
		context.handleStorageGroup(group('warning', 4, 'disk-b'));
		assert.match(logs[3], /WARNING: Storage Low Space!.*filesystem=disk-b/);
		context.handleStorageGroup(group('cleanup', 5));
		context.handleStorageGroup(group('cleanup', 6));
		assert.strictEqual(logs.length, 5);
		assert.match(logs[4], /ALERT: Storage Low Space! \(1\.95 GB < 2\.9296875 GB\)/);
		assert.strictEqual(stops, 2); // Repeated Low checks still enforce recording protection.
		context.handleStorageGroup(group(null, 7));
		context.handleStorageGroup(group(null, 8));
		context.handleStorageGroup(group('warning', 8, 'disk-b'));
		assert.strictEqual(logs.length, 6);
		assert.match(logs[5], /INFO: Storage Capacity Recovered!/);

		// Exercise tuner identification and the recorded save in file mode.
		const streamPath = '/proxy/api/programs/123/stream?decode=1';
		const manual = { id: 'manual', isManualReserved: true, recorded: '/fixture/manual.ts', mirakurunStreamPath: streamPath,
			mirakurunDrop: { dropTotal: 12, packetTotal: 100 } };
		const ruled = { id: 'rule', ruleUid: 'rule-a', mirakurunStreamPath: streamPath };
		const requests = [], retryDelays = [];
		let written = [], lockCalls = 0, pipeCalls = 0;
		const metadata = vm.createContext({ dlnaThumbnailLink() {}, scheduleDlnaThumbnailSync() {}, syncDlnaThumbnailLinks() {},
			URL, mirakurunDropSnapshots: {},
			dropDetectionMode: 'file', mirakurunDropDetectionEnabled: false, recording: [manual, ruled],
			async wait(delay) { retryDelays.push(delay); },
			getMirakurunJson(endpoint, timeout) {
				assert.strictEqual(endpoint, '/tuners'); assert.strictEqual(timeout, 1000);
				return new Promise(resolve => requests.push(resolve));
			},
			recordedLedgerWrites: Promise.resolve(), pendingRecordedLedgerWrites: 0, recordedLedgerLatest: null, recordedLedgerMissed: false, shutdownStarted: false,
			RECORDED_DATA_FILE: '/fixture/recorded.json',
			reservationStore: {
				withLockAsync: async (file, callback) => { lockCalls++; return callback(); },
				readArray: () => written,
				writeArrayAtomic: (file, rows) => { written = JSON.parse(JSON.stringify(rows)); }
			},
			writeRecordingData() {}, operatorLog() {}, printProgram: program => program.id,
			removeManualReserve: async () => {}, finishPendingRecording() {}, scheduleMatchLedgerUpdate() {},
			requestCompletedRecordingCsv() {},
			externalNotifier: { notify() {}, finish() {}, recordingResult() {} },
			config: {}, wakePostProcessing() {}, completeOperatorShutdown() {},
			recordedThumbnailGenerator: { resume() {} },
			reportRecordingSaveFailure(program, error) { throw error; }
		});
		vm.runInContext(source.slice(source.indexOf('function buildMirakurunUserMap('),
			source.indexOf('function buildMirakurunDropSnapshot(')) +
			source.slice(source.indexOf('function applyMirakurunDropSnapshot('), source.indexOf('function markRecordingAborted(')) +
			source.slice(source.indexOf('function queueRecordedLedgerUpdate('), source.indexOf('function finishPendingRecording(')) +
			source.slice(source.indexOf('function saveCompletedRecording('), source.indexOf('function discardRecordingAfterManualRemoval(')), metadata);
		const pipeStart = doRecordSource.indexOf('\tstream.pipe(recFile);');
		const dropAnalysisStart = doRecordSource.indexOf('\tif (tsDropAnalyzer) {', pipeStart);
		assert.ok(pipeStart >= 0 && dropAnalysisStart > pipeStart);
		const startHook = doRecordSource.slice(pipeStart, dropAnalysisStart);
		for (const program of [manual, ruled]) {
			metadata.program = program;
			metadata.stream = {
				headers: { 'x-mirakurun-tuner-user-id': program === manual ? ' 42 ' : 'unix:123456' },
				pipe() { pipeCalls++; }
			};
			metadata.tunerLookup = new AbortController();
			metadata.recFile = { once() {} };
			vm.runInContext(startHook, metadata);
			assert.strictEqual(Object.keys(program).includes('_operatorTunerInfoPromise'), false);
		}
		assert.strictEqual(pipeCalls, 2);
		assert.strictEqual(requests.length, 1);
		// A completion may race the metadata response. Wait before locking/saving,
		// while leaving stream closure and Operator start/end timestamps alone.
		const saved = metadata.saveCompletedRecording(manual, false);
		await Promise.resolve();
		assert.strictEqual(lockCalls, 0);
		const tuners = [
			{ index: 9, name: 'Other tuner', users: [{ id: 'other', url: streamPath, agent: 'Chinachu' }] },
			{ index: 0, name: 'PT3 GR 1', users: [{ id: 42, url: '/api/programs/123/stream?decode=1', agent: 'Chinachu' }] }
		];
		requests[0]({ ok: true, data: tuners });
		assert.strictEqual(await manual._operatorTunerInfoPromise, 'matched');
		assert.strictEqual(await saved, true);
		assert.deepStrictEqual(written[0].mirakurunDrop, { dropTotal: 12, packetTotal: 100, tunerName: 'PT3 GR 1', tunerIndex: 0 });
		assert.strictEqual(requests.length, 2);
		requests[1]({ ok: false, error: 'timeout' });
		await new Promise(resolve => setImmediate(resolve));
		assert.strictEqual(requests.length, 3);
		assert.deepStrictEqual(retryDelays, [1000, 3000]);
		const lateTuner = { index: 3, name: 'PT3 GR 2', users: [{ id: 'unix:123456', url: streamPath, agent: 'Chinachu' }] };
		requests[2]({ ok: true, data: [...tuners, lateTuner] });
		assert.strictEqual(await ruled._operatorTunerInfoPromise, 'matched');
		assert.deepStrictEqual(Object.keys(ruled.mirakurunDrop).sort(), ['tunerIndex', 'tunerName']);
		assert.strictEqual(ruled.mirakurunDrop.tunerIndex, 3);
		assert.strictEqual('_operatorTunerInfoPromise' in written[0], false);
		assert.strictEqual(metadata.buildMirakurunUserMap([...tuners, lateTuner])[streamPath].tuner.index, 3);

		metadata.mirakurunDropSnapshots.manual = { dropTotal: 17, packetTotal: 1000, tunerName: 'Other tuner', tunerIndex: 9 };
		metadata.applyMirakurunDropSnapshot(manual);
		assert.strictEqual(manual.mirakurunDrop.tunerIndex, 0);
		assert.strictEqual(manual.mirakurunDrop.dropTotal, 17);

		const unknown = { id: 'unknown', mirakurunStreamPath: streamPath };
		metadata.recording.push(unknown);
		const signal = new AbortController().signal;
		const legacyStream = { req: { getHeader: () => 'Chinachu' } };
		assert.strictEqual(metadata.findRecordingTuner([lateTuner], streamPath, null, 'Chinachu'), lateTuner);
		assert.strictEqual(metadata.findRecordingTuner([lateTuner], streamPath, null, 'another client'), null);
		assert.strictEqual(metadata.findRecordingTuner([lateTuner], '/api/programs/456/stream?decode=1', 'unix:123456', null), null);
		assert.strictEqual(metadata.findRecordingTuner([lateTuner, { ...lateTuner, index: 7 }], streamPath, 'unix:123456', null), null);
		metadata.getMirakurunJson = async () => ({ ok: true, data: [...tuners, lateTuner] });
		assert.strictEqual(await metadata.identifyRecordingTuner(unknown, legacyStream, signal), 'unmatched');
		assert.strictEqual(await metadata.identifyRecordingTuner(unknown,
			{ headers: { 'x-mirakurun-tuner-user-id': 'absent' } }, signal), 'unmatched');
		retryDelays.length = 0;
		metadata.getMirakurunJson = async () => ({ ok: false, error: 'timeout' });
		assert.strictEqual(await metadata.identifyRecordingTuner(unknown, legacyStream, signal), 'api-failed');
		assert.deepStrictEqual(retryDelays, [1000, 3000]);
		assert.strictEqual(unknown.mirakurunDrop, undefined);

		let waiting;
		const retryScheduled = new Promise(resolve => { waiting = resolve; });
		metadata.wait = (delay, value, { signal }) => new Promise((resolve, reject) => {
			signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			waiting();
		});
		const ending = new AbortController();
		const lookup = metadata.identifyRecordingTuner(unknown, legacyStream, ending.signal);
		await retryScheduled;
		metadata.getMirakurunJson = () => assert.fail('a finished recording must not request a retry');
		ending.abort();
		assert.strictEqual(await lookup, 'api-failed');
	});

	it('keeps expectedMount active independently of root protection', function() {
		const rootDev = linuxDev(8, 1);
		const destination = {
			id: 'archive', name: 'Archive', path: '/mnt/archive/recorded', configuredPath: '/mnt/archive/recorded',
			expectedMount: '/mnt/archive', rootProtectionEnabled: false, aliasIds: []
		};
		const health = storageHealth.inspectDestination(destination, {
			fs: createMountFixtureFs({ '/': { dev: rootDev }, '/mnt': { dev: rootDev }, '/mnt/archive/recorded': { dev: rootDev } }),
			mountInfo: { available: true, mounts: storageHealth.parseMountInfo('1 0 8:1 / / rw - ext4 /dev/root rw') },
			platform: 'linux', checkCapacity: false
		});
		assert.strictEqual(health.status, 'not-mounted');
		assert.strictEqual(health.canWrite, false);
	});
	it('requires stat.dev to match the longest mountinfo entry', function() {
		const calls = { stat: 0, access: 0, statfs: 0 };
		const destination = {
			id: 'archive',
			name: 'Archive',
			path: '/mnt/archive/recorded',
			configuredPath: '/mnt/archive/recorded',
			expectedMount: null,
			aliasIds: []
		};
		const mountInfo = {
			available: true,
			mounts: storageHealth.parseMountInfo([
				'20 1 8:1 / /mnt rw - ext4 /dev/root rw',
				'21 20 8:2 / /mnt/archive rw - ext4 /dev/archive rw'
			].join('\n'))
		};
		const health = storageHealth.inspectDestination(destination, {
			fs: createStorageFs(linuxDev(8, 1), destination.path, calls),
			mountInfo: mountInfo,
			platform: 'linux'
		});

		assert.strictEqual(health.status, 'unknown');
		assert.match(health.detail, /stat\.dev/);
		assert.strictEqual(health.filesystemKey, null);
		assert.strictEqual(health.canWrite, false);
		assert.strictEqual(calls.statfs, 0);
	});

	it('groups aliases on one stat.dev runtime filesystem without treating it as a persistent disk ID', function() {
		const mountInfo = {
			available: true,
			mounts: storageHealth.parseMountInfo([
				'21 1 8:2 / /mnt/archive rw - ext4 /dev/archive rw',
				'22 1 8:2 /recorded /srv/recorded rw - ext4 /dev/archive rw'
			].join('\n'))
		};
		function inspect(id, configuredPath, resolvedPath) {
			const calls = { stat: 0, access: 0, statfs: 0 };
			return storageHealth.inspectDestination({
				id: id,
				name: id,
				path: configuredPath,
				configuredPath: configuredPath,
				expectedMount: null,
				aliasIds: []
			}, {
				fs: createStorageFs(linuxDev(8, 2), resolvedPath, calls),
				mountInfo: mountInfo,
				platform: 'linux',
				checkCapacity: false
			});
		}

		const groups = storageHealth.groupInspections([
			inspect('primary', '/mnt/archive/recorded', '/mnt/archive/recorded'),
			inspect('bind', '/srv/recorded', '/srv/recorded')
		]);

		assert.strictEqual(groups.length, 1);
		assert.strictEqual(groups[0].filesystemKey, 'linux-dev:8:2');
		assert.deepStrictEqual(groups[0].recordedDirIds, [ 'primary', 'bind' ]);
		assert.strictEqual(groups[0].mountFingerprints.length, 2);
	});

	it('uses stat.dev only as a runtime fallback when mountinfo is unavailable and no expectedMount is configured', function() {
		const calls = { stat: 0, access: 0, statfs: 0 };
		const base = {
			id: 'legacy',
			name: 'Legacy',
			path: '/recorded',
			configuredPath: '/recorded',
			expectedMount: null,
			aliasIds: []
		};
		const unavailable = { available: false, mounts: [], error: new Error('unavailable') };
		const runtimeFallback = storageHealth.inspectDestination(base, {
			fs: createStorageFs(linuxDev(253, 7), base.path, calls),
			mountInfo: unavailable,
			platform: 'linux',
			checkCapacity: false
		});
		const protectedResult = storageHealth.inspectDestination(Object.assign({}, base, {
			expectedMount: '/recorded'
		}), {
			fs: createStorageFs(linuxDev(253, 7), base.path, calls),
			mountInfo: unavailable,
			platform: 'linux',
			checkCapacity: false
		});

		assert.strictEqual(runtimeFallback.status, 'ok');
		assert.strictEqual(runtimeFallback.filesystemKey, 'linux-dev:253:7');
		assert.strictEqual(runtimeFallback.identitySource, 'stat.dev');
		assert.strictEqual(protectedResult.status, 'unknown');
		assert.strictEqual(protectedResult.canWrite, false);
	});

	it('deduplicates capacity checks per filesystem and discards state after identity change', function() {
		let now = 1000;
		let device = 'linux-dev:8:2';
		let fingerprint = 'mount-a';
		let capacityChecks = 0;
		const monitor = new StorageMonitor({
			now: function () { return now; },
			checkIntervalMs: 20000,
			inspect: function (destination, options) {
				const base = {
					id: destination.id,
					configuredPath: destination.path,
					resolvedPath: destination.path,
					status: 'ok',
					canWrite: true,
					capacityReliable: options.checkCapacity !== false,
					filesystemKey: device,
					filesystemId: device.replace('linux-dev:', ''),
					mountFingerprint: fingerprint,
					available: 400,
					total: 1000,
					used: 600,
					lowSpacePhase: null,
					capacityCheckedAt: options.now || null
				};
				if (options.checkCapacity !== false) capacityChecks += 1;
				return base;
			}
		});
		const primary = { id: 'primary', path: '/mnt/a', aliasIds: [] };
		const alias = { id: 'alias', path: '/mnt/b', aliasIds: [] };

		const first = monitor.check(primary);
		const shared = monitor.check(alias);
		assert.strictEqual(first, shared);
		assert.strictEqual(capacityChecks, 1);
		assert.deepStrictEqual(shared.recordedDirIds, [ 'primary', 'alias' ]);

		now += 20000;
		device = 'linux-dev:8:3';
		fingerprint = 'mount-b';
		const replaced = monitor.check(primary);
		assert.strictEqual(capacityChecks, 2);
		assert.strictEqual(replaced.filesystemKey, 'linux-dev:8:3');
		assert.strictEqual(monitor.get('linux-dev:8:2'), null);
	});

	it('keeps a safety error unresolved until a forced check verifies recovery', function() {
		let recovered = false;
		const destination = {
			id: 'archive', name: 'Archive', path: '/mnt/archive', configuredPath: '/mnt/archive',
			expectedMount: null, rootProtectionEnabled: true, aliasIds: []
		};
		const monitor = new StorageMonitor({
			now: function () { return 1000; },
			inspect: function (item, options) {
				if (!recovered) return {
					status: 'system-filesystem', detail: 'root', canWrite: false,
					filesystemKey: null, rootFilesystemSame: true
				};
				return {
					status: 'ok', detail: null, canWrite: true, capacityReliable: options.checkCapacity !== false,
					filesystemKey: 'linux-dev:8:2', filesystemId: '8:2', mountFingerprint: 'archive',
					resolvedPath: item.path, available: 400, total: 1000, used: 600,
					lowSpacePhase: null, capacityCheckedAt: options.now || null
				};
			}
		});
		const blocked = monitor.check(destination);
		assert.strictEqual(blocked.status, 'system-filesystem');
		assert.strictEqual(blocked.safetyBlocked, true);
		recovered = true;
		assert.strictEqual(monitor.check(destination), blocked);
		const healthy = monitor.check(destination, { force: true });
		assert.strictEqual(healthy.status, 'ok');
		assert.strictEqual(monitor.getDestinationStates()[0].safetyBlocked, false);
	});

	it('serves Storage API snapshots without filesystem or recorded-file probes', function() {
		const script = fs.readFileSync(path.join(__dirname, '..', 'api', 'script-storage.vm.js'), 'utf8');
		const checkedAt = Date.now() - 5000;
		const state = {
			schemaVersion: 3,
			action: 'stop',
			thresholds: { warningEnabled: true, warningMB: 10000, cleanupMB: 3000 },
			storages: [ {
				id: null,
				name: 'Default',
				path: '/recorded',
				configuredPath: '/recorded',
				status: 'ok',
				capacityReliable: true,
				capacityCheckedAt: checkedAt,
				total: 1000,
				used: 600,
				available: 400,
				lowSpacePhase: null
			} ]
		};
		let body = '';
		let reads = 0;
		let serializedState = JSON.stringify(state);
		const context = {
			request: { method: 'GET' },
			response: {
				head: function (status) { assert.strictEqual(status, 200); },
				end: function (value) { body = value; }
			},
			config: {
				recordedDir: '/recorded',
				storageLowSpaceAction: 'stop',
				storageLowSpaceThresholdMB: 3000,
				storageLowSpaceWarningThresholdMB: 10000
			},
			storageHealth: storageHealth,
			storageLow: storageLow,
			storageRuntimeState: storageRuntimeState,
			path: path,
			define: { STORAGE_STATE_FILE: '/runtime/storage-state.json' },
			fs: {
				readFileSync: function (file) {
					reads += 1;
					assert.strictEqual(file, '/runtime/storage-state.json');
					return serializedState;
				}
			}
		};

		vm.runInNewContext(script, context);
		const first = JSON.parse(body);
		vm.runInNewContext(script, context);
		const second = JSON.parse(body);
		assert.strictEqual(reads, 2);
		assert.strictEqual(first.storages[0].capacityCheckedAt, checkedAt);
		assert.strictEqual(second.storages[0].capacityCheckedAt, checkedAt);
		assert.strictEqual(first.recorded, null);
		assert.strictEqual(first.thresholds.warningMB, 10000);
		assert.strictEqual(first.thresholds.cleanupMB, 3000);
		context.config.storageLowSpaceThresholdGB = 3;
		context.config.storageLowSpaceWarningThresholdGB = 9.8;
		vm.runInNewContext(script, context);
		const mixed = JSON.parse(body);
		// Thresholds saved but Operator not restarted: keep its capacity and judge it with the current thresholds.
		assert.strictEqual(mixed.storages[0].capacityCheckedAt, checkedAt);
		assert.strictEqual(mixed.storages[0].status, 'low-space');
		assert.strictEqual(mixed.storages[0].lowSpacePhase, 'cleanup');
		assert.strictEqual(mixed.thresholds.operatorOutdated, true);
		assert.strictEqual(mixed.thresholds.operatorThresholds.cleanupMB, 3000);
		assert.strictEqual(first.thresholds.operatorOutdated, false);
		assert.strictEqual(mixed.thresholds.cleanupMB, 3072);
		assert.strictEqual(mixed.thresholds.warningMB, 9.8 * 1024);
		delete context.config.storageLowSpaceThresholdGB;
		delete context.config.storageLowSpaceWarningThresholdGB;

		state.storages[0].capacityCheckedAt = 1;
		serializedState = JSON.stringify(state);
		vm.runInNewContext(script, context);
		assert.strictEqual(JSON.parse(body).storages[0].status, 'stale');

		state.storages[0].configuredPath = '/different-recorded';
		state.storages[0].path = '/different-recorded';
		serializedState = JSON.stringify(state);
		vm.runInNewContext(script, context);
		assert.strictEqual(JSON.parse(body).storages[0].status, 'unobserved');

		state.storages[0] = {
			id: null, name: 'Default', path: '/recorded', configuredPath: '/recorded',
			rootProtectionEnabled: true, status: 'system-filesystem', safetyBlocked: true,
			identityCheckedAt: 1, capacityCheckedAt: null, stopNewRecordings: true
		};
		context.config.recordedStorage = { protectRootFilesystem: true };
		serializedState = JSON.stringify(state);
		vm.runInNewContext(script, context);
		const safety = JSON.parse(body).storages[0];
		assert.strictEqual(safety.status, 'system-filesystem');
		assert.strictEqual(safety.capacityStale, false);
		assert.strictEqual(safety.stopNewRecordings, true);

		serializedState = '{broken';
		vm.runInNewContext(script, context);
		assert.strictEqual(JSON.parse(body).storages[0].status, 'unobserved');
		assert.strictEqual(reads, 7);
	});

	it('atomically replaces Storage snapshots and preserves the old file on failure', function() {
		const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-storage-state-'));
		const target = path.join(temporaryDir, 'storage-state.json');
		try {
			fs.writeFileSync(target, JSON.stringify({ value: 'old' }));
			const failingFs = Object.create(fs);
			failingFs.renameSync = function () { throw new Error('rename failed'); };
			assert.throws(() => storageRuntimeState.atomicWriteJson(failingFs, target, { value: 'new' }), /rename failed/);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { value: 'old' });
			assert.deepStrictEqual(fs.readdirSync(temporaryDir), [ 'storage-state.json' ]);

			storageRuntimeState.atomicWriteJson(fs, target, { value: 'new' });
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { value: 'new' });
		} finally {
			fs.rmSync(temporaryDir, { recursive: true, force: true });
		}
	});

	it('deduplicates manual capacity checks, continues after failure, and stays display-only', function() {
		const capacityOrder = [];
		const destinations = [
			{ id: 'a', name: 'A', path: '/a', aliasIds: [] },
			{ id: 'b', name: 'B', path: '/b', aliasIds: [] },
			{ id: 'c', name: 'C', path: '/c', aliasIds: [] },
			{ id: 'd', name: 'D', path: '/d', aliasIds: [] }
		];
		const result = storageManualRefresh.collect(destinations, {
			now: function () { return 1000; },
			inspect: function (destination, options) {
				if (destination.id === 'd') return {
					status: 'not-mounted', canWrite: false, filesystemKey: null, detail: 'not mounted'
				};
				const filesystemKey = destination.id === 'c' ? 'linux-dev:8:3' : 'linux-dev:8:2';
				if (options.checkCapacity !== false) capacityOrder.push(destination.id);
				return {
					status: 'ok', canWrite: true, capacityReliable: options.checkCapacity !== false,
					filesystemKey: filesystemKey, filesystemId: filesystemKey.slice(10),
					mountFingerprint: filesystemKey + ':mount', resolvedPath: destination.path,
					available: destination.id === 'c' ? 100 : 400, total: 1000, used: destination.id === 'c' ? 900 : 600,
					lowSpacePhase: destination.id === 'c' ? 'cleanup' : null,
					capacityCheckedAt: options.checkCapacity === false ? null : options.now
				};
			}
		});

		assert.deepStrictEqual(capacityOrder, [ 'a', 'c' ]);
		assert.deepStrictEqual(result.states.map(state => state.id), [ 'a', 'b', 'c' ]);
		assert.deepStrictEqual(result.failures.map(item => item.id), [ 'd' ]);
		assert.strictEqual(result.states.every(state => state.stopNewRecordings === false), true);
	});

	it('suppresses concurrent manual refresh operations', async function() {
		let release;
		let calls = 0;
		const run = storageManualRefresh.createSingleFlight(function () {
			calls += 1;
			return new Promise(resolve => { release = resolve; });
		});
		const first = run({ all: true });
		await new Promise(resolve => setImmediate(resolve));
		await assert.rejects(run({ all: true }), error => {
			assert.strictEqual(error.code, 'refresh_busy');
			assert.strictEqual(error.statusCode, 409);
			return true;
		});
		assert.strictEqual(calls, 1);
		release({ ok: true });
		await first;
	});

	it('reports an unavailable Operator when manual refresh cannot reach its socket', async function(t) {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-storage-unavailable-'));
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));
		const source = fs.readFileSync(path.join(__dirname, '..', 'api', 'script-storage.vm.js'), 'utf8');
		const result = await new Promise(resolve => {
			let status;
			vm.runInNewContext(source, {
				request: { method: 'POST', query: { all: true } },
				response: {
					head(value) { status = value; },
					end(value) { resolve({ status, body: JSON.parse(value) }); }
				},
				storageRefreshIpc,
				define: { STORAGE_REFRESH_SOCKET: path.join(root, 'missing.sock') }
			});
		});
		assert.strictEqual(result.status, 503);
		assert.strictEqual(result.body.error, 'operator_unavailable');
	});

	it('enables Warning only above the effective Low threshold while preserving Low handling', function() {
		[
			{ config: {}, enabled: false, warning: null, cleanup: 10240 },
			{ config: { storageLowSpaceAction: 'remove' }, enabled: false, warning: null, cleanup: 3072 },
			{ config: { storageLowSpaceThresholdGB: 3, storageLowSpaceWarningThresholdGB: 9.8 }, enabled: true, warning: 9.8 * 1024, cleanup: 3072 },
			{ config: { storageLowSpaceThresholdMB: 3000, storageLowSpaceWarningThresholdMB: 10000,
				storageLowSpaceThresholdGB: 3, storageLowSpaceWarningThresholdGB: 0 }, enabled: false, warning: null, cleanup: 3072 },
			{ config: { storageLowSpaceThresholdGB: 2.95, storageLowSpaceThresholdMB: 1000 }, enabled: false, warning: null, cleanup: 10240 },
			{ config: { storageLowSpaceWarningThresholdMB: 0 }, enabled: false, warning: null },
			{ config: { storageLowSpaceThresholdMB: 3000, storageLowSpaceWarningThresholdMB: 3000 }, enabled: false, warning: 3000 },
			{ config: { storageLowSpaceThresholdMB: 4000, storageLowSpaceWarningThresholdMB: 3000 }, enabled: false, warning: 3000 },
			{ config: { storageLowSpaceThresholdMB: 3000, storageLowSpaceWarningThresholdMB: 50000 }, enabled: true, warning: 50000 },
			{ config: { storageLowSpaceThresholdMB: 3000, storageLowSpaceWarningThresholdMB: 50000, storageLowSpaceWarningEnabled: false }, enabled: false, warning: 50000 }
		].forEach(function (fixture) {
			const thresholds = storageLow.resolveStorageThresholds(fixture.config);
			assert.strictEqual(thresholds.warningEnabled, fixture.enabled);
			assert.strictEqual(thresholds.warningThresholdMB, fixture.warning);
			assert.strictEqual(thresholds.cleanupThresholdMB, fixture.cleanup ?? fixture.config.storageLowSpaceThresholdMB ?? 10240);
			assert.strictEqual(storageLow.getPhase(2000, thresholds.cleanupThresholdMB, thresholds.warningThresholdMB, thresholds.warningEnabled), 'cleanup');
		});

		const enabled = storageLow.resolveStorageThresholds({
			storageLowSpaceThresholdMB: 3000.25,
			storageLowSpaceWarningThresholdMB: 10000.5
		});
		const phase = freeMB => storageLow.getPhase(freeMB, enabled.cleanupThresholdMB, enabled.warningThresholdMB, enabled.warningEnabled);
		assert.strictEqual(phase(3000.24), 'cleanup');
		assert.strictEqual(phase(3000.25), 'warning');
		assert.strictEqual(phase(10000.49), 'warning');
		assert.strictEqual(phase(10000.5), null);
	});

	it('stops every initial recording on the low filesystem without touching other or unknown destinations', function() {
		const recording = [
			{ id: 'low-a', filesystemKey: 'fs-low' },
			{ id: 'low-b', filesystemKey: 'fs-low' },
			{ id: 'healthy', filesystemKey: 'fs-healthy' },
			{ id: 'unknown', filesystemKey: null }
		];
		const stopped = [];
		const unknown = [];
		storageLow.stopCurrentRecordings(recording, function (id, reason) {
			stopped.push({ id, reason });
			const index = recording.findIndex(program => program.id === id);
			if (index !== -1) recording.splice(index, 1);
		}, function (program) {
			return program.filesystemKey ? program.filesystemKey === 'fs-low' : null;
		}, function (program) {
			unknown.push(program.id);
		});

		assert.deepStrictEqual(stopped, [
			{ id: 'low-a', reason: 'LOW STORAGE' },
			{ id: 'low-b', reason: 'LOW STORAGE' }
		]);
		assert.deepStrictEqual(unknown, [ 'unknown' ]);
		assert.deepStrictEqual(recording.map(program => program.id), [ 'healthy', 'unknown' ]);
	});

	it('normalizes the three Low Storage modes and stops active recordings only for STOP-ALL or failed REMOVE', function() {
		assert.strictEqual(storageLow.normalizeAction('stop-new'), 'stop-new');
		assert.strictEqual(storageLow.normalizeAction('stop'), 'stop');
		assert.strictEqual(storageLow.normalizeAction('remove'), 'remove');
		assert.strictEqual(storageLow.normalizeAction('none'), 'stop');
		assert.strictEqual(storageLow.normalizeAction('invalid'), 'stop');
		assert.strictEqual(storageLow.shouldStopCurrentRecordings('stop-new', false), false);
		assert.strictEqual(storageLow.shouldStopCurrentRecordings('stop', false), true);
		assert.strictEqual(storageLow.shouldStopCurrentRecordings('remove', false), false);
		assert.strictEqual(storageLow.shouldStopCurrentRecordings('remove', true), true);

	});

	it('finds recursive cleanup candidates without crossing symlinks, mounts, active files, or duplicate roots', function() {
		const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-storage-cleanup-'));
		const root = path.join(temporaryDir, 'recorded');
		const nested = path.join(root, 'series');
		const otherMount = path.join(root, 'other-mount');
		const outside = path.join(temporaryDir, 'outside');
		const rootLink = path.join(temporaryDir, 'recorded-link');
		const active = path.join(nested, 'active.m2ts');
		const oldest = path.join(nested, 'oldest.m2ts');
		const newer = path.join(root, 'newer.ts');
		try {
			fs.mkdirSync(nested, { recursive: true });
			fs.mkdirSync(otherMount);
			fs.mkdirSync(outside);
			fs.writeFileSync(active, 'ACTIVE');
			fs.writeFileSync(oldest, 'OLDEST');
			fs.writeFileSync(newer, 'NEWER');
			fs.writeFileSync(path.join(nested, 'ignore.mp4'), 'IGNORE');
			fs.writeFileSync(path.join(otherMount, 'mounted.m2ts'), 'MOUNTED');
			fs.writeFileSync(path.join(outside, 'linked.m2ts'), 'LINKED');
			fs.symlinkSync(path.join(outside, 'linked.m2ts'), path.join(root, 'file-link.m2ts'));
			fs.symlinkSync(outside, path.join(root, 'dir-link'));
			fs.symlinkSync(root, rootLink, 'dir');
			fs.utimesSync(active, new Date(1000), new Date(1000));
			fs.utimesSync(oldest, new Date(2000), new Date(2000));
			fs.utimesSync(newer, new Date(3000), new Date(3000));

			const rootStats = fs.lstatSync(root, { bigint: true });
			const filesystemKey = 'linux-dev:' + storageHealth.linuxDeviceId(rootStats.dev);
			const fixtureFs = Object.create(fs);
			fixtureFs.lstatSync = function(targetPath, options) {
				const stats = fs.lstatSync(targetPath, options);
				if (path.resolve(targetPath) === otherMount || path.resolve(targetPath).startsWith(otherMount + path.sep)) {
					return new Proxy(stats, {
						get(value, key) {
							return key === 'dev' ? value.dev + 1n : Reflect.get(value, key, value);
						}
					});
				}
				return stats;
			};

			const candidates = storageLow.findCleanupCandidates({
				fs: fixtureFs,
				roots: [ root, nested ],
				filesystemKey: filesystemKey,
				protectedPaths: new Set([ active ])
			});
			assert.deepStrictEqual(candidates.map(item => item.path), [ oldest, newer ]);
			assert.deepStrictEqual(storageLow.findCleanupCandidates({
				fs: fixtureFs,
				roots: [ rootLink ],
				filesystemKey: filesystemKey
			}), []);
			assert.ok(storageLow.validateCleanupCandidate(candidates[0], {
				fs: fixtureFs,
				roots: [ root ],
				filesystemKey: filesystemKey,
				protectedPaths: new Set([ active ])
			}));

			fs.unlinkSync(oldest);
			fs.symlinkSync(path.join(outside, 'linked.m2ts'), oldest);
			assert.strictEqual(storageLow.validateCleanupCandidate(candidates[0], {
				fs: fixtureFs,
				roots: [ root ],
				filesystemKey: filesystemKey,
				protectedPaths: new Set([ active ])
			}), null);
		} finally {
			fs.rmSync(temporaryDir, { recursive: true, force: true });
		}
	});

	it('updates low-storage deletion history only for a unique recorded target', function() {
		const deletedAt = 1760281200000;
		const target = {
			schemaVersion: 2,
			key: 'channel-a|1760194800000|1800',
			status: 'RECORDED',
			start: 1760194800000,
			end: 1760196600000,
			fullTitle: 'Target',
			recording: { recordedId: 'recorded-a', path: '/recorded/target.m2ts' },
			deletion: null
		};
		const other = {
			schemaVersion: 2,
			key: 'channel-b|1760194800000|1800',
			status: 'RECORDED',
			start: 1760194800000,
			end: 1760196600000,
			fullTitle: 'Other',
			recording: { recordedId: 'recorded-a', path: '/recorded/other.m2ts' },
			deletion: null
		};

		const recorded = { id: 'recorded-a', recorded: '/recorded/target.m2ts', start: 1760194800000,
			seconds: 1800, channel: { id: 'channel-a' } };
		const legacy = { status: 'RECORDED', program: { id: recorded.id, recorded: recorded.recorded },
			recordingResult: { id: recorded.id, recorded: recorded.recorded } };
		for (const [items, ledger] of [
			[[target], []],
			[[legacy], []],
			[[target, { ...target, fullTitle: 'Duplicate' }], [recorded]]
		]) {
			const original = structuredClone(items);
			assert.strictEqual(storageLow.markMatchRecordingDeleted(items, ledger, recorded.recorded, deletedAt, 'storage-low'), false);
			assert.deepStrictEqual(items, original);
		}
		assert.strictEqual(storageLow.markMatchRecordingDeleted(
			[target, other], [recorded], recorded.recorded, deletedAt, 'storage-low'
		), true);
		assert.strictEqual(target.status, 'RECORDED');
		assert.deepStrictEqual(target.recording, {
			recordedId: 'recorded-a',
			path: '/recorded/target.m2ts'
		});
		assert.deepStrictEqual(target.deletion, { deletedAt, reason: 'storage-low' });
		assert.strictEqual(target.program, undefined);
		assert.strictEqual(target.recordingResult, undefined);
		assert.strictEqual(other.deletion, null);
	});
});

it('finalizes and recovers recording names without claiming a different file', async function(t) {
	const source = fs.readFileSync(path.join(__dirname, '..', 'app-operator.js'), 'utf8');
	const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
	const code = section('// ファイル名確定は', 'function recordingFinalName(') +
		section('function recoverRecordingHistory(', 'function persistRecordedDuration(') +
		section('function saveCompletedRecording(', 'function discardRecordingAfterManualRemoval(') +
		section('function getResumableInterruptedRecording(', '// 同一番組を異なる保存先へ録画した場合');
	const store = require('../lib/reservation-store');

	for (const scenario of ['new name', 'existing name', 'unsupported link', 'interrupted after linking',
		'interrupted after unlinking', 'replaced target', 'unverified legacy target', 'directory alias',
		'resume reservation']) {
		await t.test(scenario, async t => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-recording-name-'));
			t.after(() => fs.rmSync(root, { recursive: true, force: true }));
			const recordingFile = path.join(root, 'recording.json');
			const recordedFile = path.join(root, 'recorded.json');
			const reservesFile = path.join(root, 'reserves.json');
			for (const file of [recordedFile, reservesFile]) store.writeArrayAtomic(file, []);

			const original = path.join(root, 'prefix.ts');
			const target = path.join(root, 'final.ts');
			fs.writeFileSync(original, 'original TS');
			const now = Date.now();
			const program = { id: 'fixture', start: now - 3600000, end: now - 1, channel: { id: 'fixture' },
				recorded: original, operatorRecordingStart: now - 3600000, operatorRecordingEnd: now - 1,
				_operatorHistoryPending: true, _operatorFilenameFinalTarget: target };
			if (scenario === 'existing name') {
				fs.writeFileSync(target, 'other recording');
				program.operatorEndLack = true;
			}
			if (scenario === 'unverified legacy target') {
				fs.unlinkSync(original);
				fs.writeFileSync(target, 'other recording');
			}
			if (scenario === 'directory alias') {
				const alias = path.join(root, 'alias');
				fs.symlinkSync(root, alias);
				program._operatorFilenameFinalTarget = path.join(alias, path.basename(original));
			}
			if (scenario === 'resume reservation') {
				delete program.operatorRecordingEnd;
				delete program._operatorHistoryPending;
				delete program._operatorFilenameFinalTarget;
				program.end = now + 60000;
				program.isManualReserved = true;
				store.writeArrayAtomic(reservesFile, [program]);
			}
			store.writeArrayAtomic(recordingFile, [program]);
			const csv = [];
			const context = vm.createContext({ dlnaThumbnailLink() {}, scheduleDlnaThumbnailSync() {}, syncDlnaThumbnailLinks() {},
				fs: { ...fs }, path, clock: now, config: {}, operatorLog() {}, printProgram: row => row.id,
				recording: [program], reservationStore: store, RESERVES_DATA_FILE: reservesFile, RECORDED_DATA_FILE: recordedFile,
				writeRecordingData() { store.writeArrayAtomic(recordingFile, context.recording); },
				async queueRecordedLedgerUpdate(_purpose, update, afterSave) {
					store.writeArrayAtomic(recordedFile, update(store.readArray(recordedFile)));
					await afterSave();
					return true;
				},
				removeManualReserve: async () => assert.notEqual(scenario, 'resume reservation'),
				finishPendingRecording() { context.recording = []; context.writeRecordingData(); },
				scheduleMatchLedgerUpdate() {}, externalNotifier: { notify() {}, recordingResult() {} },
				requestCompletedRecordingCsv: row => csv.push(row.recorded),
				reportRecordingSaveFailure(_row, error) { assert.fail(error.message); }
			});
			vm.runInContext(code, context);
			context.fs.linkSync = (from, to) => {
				const replay = store.readArray(recordingFile)[0];
				assert.equal(typeof replay._operatorFilenameFinalIdentity, 'string');
				assert.equal(replay.recorded, original);
				if (scenario === 'unsupported link') throw Object.assign(new Error('no hard links'), { code: 'EOPNOTSUPP' });
				fs.linkSync(from, to);
				if (scenario === 'interrupted after linking') throw new Error('interrupted after link');
			};

			const interrupted = scenario.startsWith('interrupted') || scenario === 'replaced target';
			if (scenario === 'unverified legacy target' || scenario === 'resume reservation') {
				await context.recoverRecordingHistory();
			} else {
				assert.equal(context.finalizeRecordingFilename(program), true);
				if (interrupted) {
					// The process did not save its in-memory result after the name operation.
					context.recording = store.readArray(recordingFile);
					context.fs.linkSync = fs.linkSync;
					assert.equal(context.recording[0].recorded, original);
					assert.equal(typeof context.recording[0]._operatorFilenameFinalIdentity, 'string');
					if (scenario === 'interrupted after linking') assert.equal(fs.statSync(original).ino, fs.statSync(target).ino);
					if (scenario === 'replaced target') {
						fs.writeFileSync(target + '.new', 'other recording');
						fs.renameSync(target + '.new', target);
					}
					await context.recoverRecordingHistory();
				} else {
					assert.equal(await context.saveCompletedRecording(program, false, original), true);
				}
			}

			const saved = store.readArray(recordedFile);
			if (scenario === 'resume reservation') {
				assert.equal(saved.length, 1);
				assert.equal(saved[0].operatorResumePending, true);
				assert.deepEqual(store.readArray(reservesFile).map(row => row.id), [program.id]);
				assert.deepEqual(csv, []);
				context.recorded = saved;
				const reservation = store.readArray(reservesFile)[0];
				context.inheritInterruptedRecording(reservation, context.getResumableInterruptedRecording(reservation));
				assert.equal(reservation._operatorResumeRecordedPath, original);
				assert.equal(fs.readFileSync(original, 'utf8'), 'original TS');
				assert.equal(fs.existsSync(target), false);
				return;
			}
			if (scenario === 'unverified legacy target' || scenario === 'replaced target') {
				assert.deepEqual(saved, []);
				assert.deepEqual(csv, []);
				assert.equal(store.readArray(recordingFile)[0]._operatorFilenameFinalTarget, target);
				assert.equal(fs.readFileSync(target, 'utf8'), 'other recording');
				return;
			}
			const keepOriginal = ['existing name', 'unsupported link', 'directory alias'].includes(scenario);
			const actual = keepOriginal ? original : target;
			assert.equal(saved.length, 1);
			assert.equal(saved[0].recorded, actual);
			assert.equal(fs.readFileSync(actual, 'utf8'), 'original TS');
			assert.equal(fs.existsSync(original), keepOriginal);
			assert.equal(saved[0]._operatorFilenameFinalTarget, undefined);
			assert.equal(saved[0]._operatorFilenameFinalIdentity, undefined);
			assert.deepEqual(csv, [actual]);
			assert.deepEqual(store.readArray(recordingFile), []);
			if (scenario === 'existing name') {
				assert.equal(fs.readFileSync(target, 'utf8'), 'other recording');
				assert.equal(saved[0].operatorEndLack, true);
			}
		});
	}
});
