'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const test = require('node:test');

test('display titles use confirmed series, handle missing data, and retain the EPG heading', async function () {
	const { buildSeriesTitleIndex, detailTitlePresentation } = await import('../next-web/services/program-title.js');
	const episode = (key, number, dictionarySubtitle, confirmed = true) => ({
		confirmed, number, dictionarySubtitle, events: [{ key, episode: 99 }]
	});
	const snapshot = {
		series: [
			{ id: 'bangumi:123', title: '作品', episodes: [
				episode('all', 12, '最後の約束'), episode('number', 0.5, null), episode('subtitle', null, '特別編'),
				episode('work-only', 5, '未確定の副題', false), episode('multiple', 12, '前編'), episode('multiple', 13, '後編')
			] },
			{ id: 'syobocal:10', title: '作品 ＃12・13', episodes: [episode('same', 12, null), episode('same', 13, null)] }
		],
		attention: [{ events: [{ key: 'unconfirmed' }] }]
	};
	assert.deepStrictEqual(Object.fromEntries(buildSeriesTitleIndex(snapshot)), {
		all: '作品 #12 最後の約束', number: '作品 #0.5', subtitle: '作品 特別編',
		'work-only': '作品', multiple: '作品 #12・13 前編 / 後編', same: '作品 ＃12・13'
	});
	assert.strictEqual(buildSeriesTitleIndex({ ...snapshot, availability: { status: 'disabled' } }).size, 0);
	assert.strictEqual(buildSeriesTitleIndex({ ...snapshot, availability: { titleDisplayEnabled: false } }).size, 0);
	assert.deepStrictEqual(detailTitlePresentation('＜放送枠＞作品', '作品 #12'), { title: '作品 #12', epgTitle: '＜放送枠＞作品' });
	assert.deepStrictEqual(detailTitlePresentation('作品', '作品'), { title: '作品', epgTitle: null });
	assert.deepStrictEqual(detailTitlePresentation('作品', null), { title: '作品', epgTitle: null });
});

async function checkRecordedDeletion() {
	const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
	// A confirmation belongs to the initiating view. A submitted request does not.
	let preflight = deferred(), confirmations = 0;
	const firstRequestStarted = deferred();
	const inFlight = new Map();
	const results = [];
	const state = {
		window: { location: { hash: '#series' }, confirm() { confirmations++; return true; } },
		crypto: require('node:crypto').webcrypto,
		loadProgramDetail: () => preflight.promise,
		buildProgramDetailModel: value => value,
		deleteRecordedProgram(id, token) {
			const request = { token, ...deferred() };
			inFlight.set(id, request);
			if (id === 'recorded-a') firstRequestStarted.resolve();
			return request.promise;
		}
	};
	const source = fs.readFileSync(path.join(__dirname, '../next-web/services/recorded-delete-action.js'), 'utf8')
		.replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
	vm.runInNewContext(source, state);
	state.subscribeRecordedDeletionResults(result => results.push(result));
	let pendingPhases;
	state.subscribeRecordedDeletions(operations => { pendingPhases = Array.from(operations, operation => operation.phase); });
	const recording = { recordedId: 'recorded-a', title: '番組A' };
	const model = { title: recording.title, actions: { deleteRecording: recording } };
	const abandoned = state.deleteRecordedFromContext(recording);
	state.window.location.hash = '#recorded';
	preflight.resolve(model);
	assert.strictEqual(await abandoned, null);
	assert.strictEqual(confirmations, 0);
	assert.strictEqual(inFlight.size, 0);

	preflight = deferred();
	const controller = new AbortController();
	const deletion = state.deleteRecordedFromContext(recording, { signal: controller.signal });
	assert.strictEqual(await state.deleteRecordingFromDetail({ ...recording, confirmed: true }), null);
	preflight.resolve(model);
	await firstRequestStarted.promise;
	controller.abort();
	assert.strictEqual(state.isRecordedDeletionPending(recording.recordedId), true);
	assert.deepStrictEqual(pendingPhases, ['requesting']);
	state.receiveRecordedDeletionProgress({ token: 'another-tab', phase: 'deleting' });
	assert.deepStrictEqual(pendingPhases, ['requesting']);
	const token = inFlight.get('recorded-a').token;
	state.receiveRecordedDeletionProgress({ token, phase: 'lock-waiting' });
	assert.deepStrictEqual(pendingPhases, ['lock-waiting']);
	const secondDeletion = state.deleteRecordingFromDetail({ recordedId: 'recorded-b', title: '番組B', confirmed: true });
	assert.strictEqual(inFlight.size, 2);
	state.receiveRecordedDeletionProgress({ token, phase: 'deleting' });
	assert.deepStrictEqual(pendingPhases, ['deleting', 'requesting']);
	inFlight.get('recorded-a').resolve({ message: '削除しました。' });
	inFlight.get('recorded-b').reject(Object.assign(new Error('履歴を更新できませんでした。'), { details: { result: { fileDeleted: true } } }));
	await Promise.all([deletion, secondDeletion]);
	assert.deepStrictEqual(results.map(result => result.level), ['activity', 'warning']);
	assert.deepStrictEqual(pendingPhases, []);
	assert.strictEqual(state.isRecordedDeletionPending(recording.recordedId), false);
}

async function checkRecordingStates() {
	// Automatic TS selection and five-minute recording-limit calculation use
	// ledger metadata only; no actual recording files are opened.
	const auto = require('../lib/recorded-auto-analysis');
	const now = Date.UTC(2026, 10, 7);
	const available = [
		{ id: 'older', recorded: '/recordings/older.ts', end: now - 2000 },
		{ id: 'newer', recorded: '/recordings/newer.ts', end: now - 1000 },
		{ id: 'done', recorded: '/recordings/done.ts', end: now - 3000,
			savedTsAnalysis: { result: { status: 'NO_FINDINGS', completed: true } } }
	];
	const automatic = auto.summarize(available, now);
	assert.deepStrictEqual(automatic.counts, { completed: 1, remaining: 2, failed: 0, suspect: 0, openIssues: 0 });
	assert.strictEqual(automatic.candidate.id, 'newer');
	assert.strictEqual(auto.summarize(available, now, entry => entry.id === 'newer').candidate.id, 'older');
	const active = [{ id: 'active', end: now + 120000 }];
	assert.strictEqual(auto.peakRecordings(active,
		[{ id: 'next', start: now + 120000, end: now + 240000 }], () => false, now), 1);
	assert.strictEqual(auto.peakRecordings(active,
		[{ id: 'next', start: now + 60000, end: now + 240000 }], () => false, now), 2);

	// Distinguish a completed clean result, a quality finding, and processing progress.
	const warningSource = fs.readFileSync(path.join(__dirname, '../next-web/services/recorded-result-warnings.js'), 'utf8')
		.replace("from './ts-analysis-review.js'", `from '${require('url').pathToFileURL(path.join(__dirname, '../next-web/services/ts-analysis-review.js')).href}'`);
	const { savedTsResultInfo, recordedResultWarnings, recordingPostProcessingStates, seriesRecordingStatuses,
		seriesRecordingIndicator } = await import('data:text/javascript;base64,' + Buffer.from(warningSource).toString('base64'));
	const clean = { result: { status: 'NO_FINDINGS', completed: true, ccErrorEvents: 0, pcrGapEvents: 0 } };
	assert.strictEqual(savedTsResultInfo(clean).findings, false);
	assert.ok(!recordedResultWarnings({ savedTsAnalysis: clean }).some(item => item.key === 'saved-ts'));
	for (const field of ['ccErrorEvents', 'pcrGapEvents']) {
		const suspect = { result: { status: 'SUSPECT', completed: true, [field]: 1 } };
		assert.strictEqual(savedTsResultInfo(suspect).findings, true);
		assert.ok(recordedResultWarnings({ savedTsAnalysis: suspect }).some(item => item.key === 'saved-ts'));
	}
	const probe = { current: true, status: 'RECORDED', recordedId: 'probe' };
	const pending = { current: true, status: 'RECORDED', recordedId: 'pending' };
	const taskSnapshot = { waiting: [{ id: 'probe', type: 'ffprobe' }, { id: 'probe', type: 'thumbnail' },
		{ id: 'pending', type: 'ts' }], running: [{ id: 'probe', type: 'ffprobe' }] };
	const jobs = recordingPostProcessingStates(taskSnapshot);
	const grey = seriesRecordingStatuses(probe, jobs.get('probe'));
	assert.deepStrictEqual(grey.map(({ label, tone }) => [label, tone]), [['ffprobe実行中', 'muted'], ['サムネイル待ち', 'muted']]);
	assert.strictEqual(seriesRecordingIndicator(grey), 'pending');
	assert.strictEqual(seriesRecordingStatuses(pending, jobs.get('pending'))[0].label, 'TS解析待ち');
	// Automatic analysis will take a recording without a finished result: it waits, with the reason.
	assert.deepStrictEqual(seriesRecordingStatuses(pending, undefined, { enabled: true, state: 'recording-limit' })
		.map(({ label, description, pending: waits }) => [label, description, waits]), [['TS解析待ち', '録画本数・予約のため待機中', true]]);
	assert.strictEqual(seriesRecordingStatuses(pending, undefined, { enabled: true, state: 'running', current: { id: 'pending' } })[0].label, 'TS解析中');
	assert.strictEqual(seriesRecordingStatuses({ ...pending, savedTsAnalysis: { result: { status: 'CANCELLED', completed: false } } },
		undefined, true)[0].label, 'TS解析待ち');
	assert.deepStrictEqual(seriesRecordingStatuses(pending), []);
	assert.equal(seriesRecordingIndicator(seriesRecordingStatuses({ ...pending, savedTsAnalysis: clean }, undefined, true)), null);
	assert.equal(seriesRecordingIndicator([{ key: 'saved-ts', kind: 'confirmed', tone: 'muted' }]), null, 'TS findings marked OK');
	assert.equal(seriesRecordingIndicator([{ key: 'saved-ts', kind: 'confirmed', tone: 'warning' }]), 'warning');
	const interrupted = { ...pending, savedTsAnalysis: { result: { status: 'CANCELLED', completed: false } }, tsDrop: { completed: false } };
	assert.strictEqual(seriesRecordingIndicator(seriesRecordingStatuses(interrupted)), 'muted');
	assert.ok(seriesRecordingStatuses(interrupted).some(item => item.label === 'TS解析が途中で停止'));
	const processingError = seriesRecordingStatuses({ ...pending, savedTsAnalysis: { result: { status: 'ERROR', error: 'fixture' } } });
	assert.deepStrictEqual(processingError.map(({ label, kind }) => [label, kind]), [['TS解析失敗', 'processing-error']]);
	assert.ok(seriesRecordingStatuses({ ...pending, savedTsAnalysis: { result: { status: 'ERROR', error: 'fixture' } } }, undefined, true)
		.every(item => item.label !== 'TS解析待ち'), 'automatic analysis skips a failed recording');
	const mixed = seriesRecordingStatuses({ ...probe, mirakurunDrop: { dropTotal: 3 } }, jobs.get('probe'), true);
	assert.strictEqual(seriesRecordingIndicator(mixed), 'warning');
	for (const unavailable of [{ deleted: true }, { fileMissing: { recordedId: 'probe' } },
		{ current: false }, { recordingPathMissing: true }, { operatorResumePending: true }]) {
		assert.ok(!seriesRecordingStatuses({ ...probe, ...unavailable }, jobs.get('probe'), true)
			.some(item => item.kind === 'post-processing'));
	}
	assert.deepStrictEqual(seriesRecordingStatuses(probe, jobs.get('probe'), true, true), []);
	const project = require('../lib/series-projector');
	const event = { title: 'Fixture', channel: { id: 'fixture' }, start: now - 2000, end: now - 1000, seconds: 1 };
	const recorded = [
		{ ...event, id: 'clean', recorded: '/recordings/clean.ts', savedTsAnalysis: clean },
		{ ...event, id: 'other', recorded: '/recordings/other.ts', mirakurunDrop: { dropTotal: 3 } }
	];
	const projection = project.projectSeries({ resolver: { resolve: () => ({ classification: 'unknown', candidates: [] }) }, recorded });
	const { recordingResults } = projection.unassigned[0].event;
	const answer = JSON.parse(require('../lib/series-recording-results').attachRecordingResults(JSON.stringify(
		Object.keys(recordingResults).map(recordedId => ({ recordedId, current: true }))), recorded));
	const [first, other] = ['clean', 'other'].map(id => answer.find(row => row.recordedId === id));
	assert.deepStrictEqual(first.savedTsAnalysis, clean);
	assert.strictEqual(other.savedTsAnalysis, null);
	assert.strictEqual(other.mirakurunDrop.dropTotal, 3);
}

function detail(overrides = {}) {
	const start = Date.now() + 3600000;
	return {
		program: {
			id: 'program-a', title: '番組A', start, end: start + 1800000, seconds: 1800,
			channel: { id: 'GR_1', name: '放送局', type: 'GR' },
			...overrides.program
		},
		match: overrides.match || null,
		resolution: overrides.resolution || null,
		currentSource: overrides.currentSource || 'schedule',
		rules: overrides.rules || [],
		historyAmbiguous: false
	};
}

test('common programme detail maps reservation, rule and recorded actions without merging phase/file/history state', async function (t) {
	const { buildProgramDetailModel, seriesCorrectionActions } = await import('../next-web/services/program-detail-model.js');
	const localActions = seriesCorrectionActions({ event: { key: 'local-fixture' }, seriesId: 'local:' + 'a'.repeat(24), manual: true, tidConfirmed: false });
	assert.deepStrictEqual(localActions.map(item => item.action), ['series-change', 'series-remove']);
	// The correction dialog holds both the series and the episode, so there is one item.
	assert.deepStrictEqual(seriesCorrectionActions({ event: { key: 'tid-fixture' }, seriesId: 'syobocal:1', tidConfirmed: true })
		.map(item => [item.action, item.label]), [['series-change', 'シリーズ・話数を修正']]);
	assert.deepStrictEqual(seriesCorrectionActions({ event: { key: 'unlinked-fixture' }, seriesId: null })
		.map(item => [item.action, item.label]), [['series-change', 'シリーズに紐づけ']]);
	// A conflicting live candidate must not override resolved history.
	const { loadProgramDetail } = await import('../next-web/services/program-detail-client.js');
	const { invalidateResources } = await import('../next-web/services/api-client.js');
	const candidate = { id: 'current-id', channel: { id: 'channel' }, start: 1000, seconds: 60 };
	const history = { match: { status: 'RECORDED' }, program: { id: 'history' }, resolution: { source: 'match' } };
	invalidateResources(['recording', 'reserves', 'rules']);
	const fetch = t.mock.method(globalThis, 'fetch', async url => {
		const route = new URL(url, 'http://fixture.invalid').pathname;
		if (route === '/api/match.json') return Response.json(history);
		if (route === '/api/recording.json') return Response.json([candidate]);
		if (route === '/api/reserves.json' || route === '/api/rules.json') return Response.json([]);
		if (route.startsWith('/api/program/')) return new Response(null, { status: 404 });
		assert.fail(`Unexpected request: ${url}`);
	});
	try {
		for (const [id, key, expected] of [
			['old-id', 'channel|1000|60', history.program],
			['current-id', 'different|1000|60', history.program],
			['current-id', 'channel|1000|60', candidate]
		]) {
			const result = await loadProgramDetail({ id, key });
			assert.deepStrictEqual(result.program, expected);
		}
	} finally {
		fetch.mock.restore();
		invalidateResources(['recording', 'reserves', 'rules']);
	}
	const future = buildProgramDetailModel(detail());
	assert.strictEqual(future.phase.key, 'program');
	assert.strictEqual(future.actions.reservation, 'reserve');
	assert.strictEqual(future.actions.rule.mode, 'create');

	const manual = buildProgramDetailModel(detail({
		currentSource: 'reserves',
		program: { isManualReserved: true }
	}));
	assert.strictEqual(manual.actions.reservation, 'unreserve');

	const ruled = buildProgramDetailModel(detail({
		currentSource: 'reserves',
		program: { ruleUid: 'stable-rule' },
		rules: [{ ruleUid: 'stable-rule' }]
	}));
	assert.strictEqual(ruled.actions.reservation, 'skip');
	assert.strictEqual(ruled.actions.rule.mode, 'edit');
	assert.strictEqual(ruled.actions.rule.ruleUid, 'stable-rule');
	assert.strictEqual(ruled.actions.rule.index, 0);
	assert.strictEqual(ruled.actions.rule.rule.ruleUid, 'stable-rule');
	assert.strictEqual(ruled.actions.rule.pending, false);
	const legacyRuled = buildProgramDetailModel(detail({ currentSource: 'reserves', program: { ruleId: 0 } }));
	assert.strictEqual(legacyRuled.actions.rule.mode, 'unavailable');

	const skipped = buildProgramDetailModel(detail({
		currentSource: 'reserves',
		program: { isSkip: true, ruleUid: 'stable-rule' },
		rules: [{ ruleUid: 'stable-rule' }]
	}));
	assert.strictEqual(skipped.phase.key, 'skipped');
	assert.strictEqual(skipped.actions.reservation, 'unskip');

	const skippedHistory = buildProgramDetailModel(detail({
		currentSource: null,
		program: { isSkip: false },
		match: { status: 'SKIPPED_ONLY' }
	}));
	assert.strictEqual(skippedHistory.phase.key, 'missed');
	assert.strictEqual(skippedHistory.phase.reason.key, 'skipped');

	const recorded = buildProgramDetailModel(detail({
		currentSource: 'recorded',
		program: { id: 'recorded-a', recorded: '/recordings/a.m2ts' },
		match: { status: 'RECORDED', recording: { recordedId: 'recorded-a', path: '/recordings/a.m2ts' } },
		resolution: { source: 'recorded' }
	}));
	assert.strictEqual(recorded.phase.key, 'recorded');
	assert.strictEqual(recorded.fileState.key, 'unknown');
	assert.strictEqual(recorded.matchStatus, 'RECORDED');
	assert.strictEqual(recorded.media.playable, true);
	assert.strictEqual(recorded.actions.deleteRecording.recordedId, 'recorded-a');
	assert.strictEqual(recorded.operatorRecording.tunerLabel, '割当不明');
	assert.strictEqual(recorded.operatorRecording.startLabel, '未取得');
	assert.strictEqual(recorded.operatorRecording.endLabel, '未取得');
	const actualStart = new Date(2026, 10, 11, 19, 59, 45, 280).getTime();
	const actualEnd = new Date(2026, 10, 11, 20, 29, 59, 830).getTime();
	const actual = buildProgramDetailModel(detail({ currentSource: 'recorded',
		program: { id: 'recorded-a', operatorRecordingStart: actualStart, operatorRecordingEnd: actualEnd,
			tuner: { name: 'dummy' }, mirakurunDrop: { tunerName: 'PT3 GR 1', tunerIndex: 0 } },
		match: { status: 'RECORDED' } }));
	assert.strictEqual(actual.operatorRecording.tunerLabel, 'PT3 GR 1');
	assert.match(actual.operatorRecording.startLabel, /19:59:45\.280$/);
	assert.match(actual.operatorRecording.endLabel, /20:29:59\.830$/);

	const lowStorageAbort = buildProgramDetailModel(detail({
		currentSource: 'recorded',
		program: {
			id: 'recorded-a', recorded: '/recordings/a.m2ts',
			operatorAbort: true, operatorAbortReason: 'LOW STORAGE'
		},
		match: { status: 'RECORDED', recording: { recordedId: 'recorded-a', path: '/recordings/a.m2ts' } },
		resolution: { source: 'recorded' }
	}));
	assert.strictEqual(lowStorageAbort.phase.key, 'aborted');
	assert.strictEqual(lowStorageAbort.phase.reason.key, 'storage-low');
	assert.strictEqual(lowStorageAbort.media.playable, true);
	assert.strictEqual(lowStorageAbort.actions.deleteRecording.recordedId, 'recorded-a');

	const deleted = buildProgramDetailModel(detail({
		currentSource: null,
		program: { id: 'recorded-a', recorded: '/recordings/a.m2ts' },
		match: { status: 'RECORDED', recording: { recordedId: 'recorded-a', path: '/recordings/a.m2ts' }, deletion: { reason: 'manual' } },
		resolution: { source: 'reserves2' }
	}));
	assert.strictEqual(deleted.phase.key, 'deleted');
	assert.strictEqual(deleted.phase.reason.key, 'manual-delete');
	assert.strictEqual(deleted.fileState.key, 'deleted');
	assert.strictEqual(deleted.matchStatus, 'RECORDED');
	assert.strictEqual(deleted.media.playable, false);
	assert.strictEqual(deleted.media.thumbnailUrl, '/api/recorded/recorded-a/thumbnail.jpg');
	assert.strictEqual(deleted.actions.deleteRecording, null);
	assert.strictEqual(deleted.actions.recordedMaintenance, null);
	assert.strictEqual(deleted.recordingPath?.copyValue ?? null, null);
	const lostDetail = detail({ program: { id: 'recorded-a', recorded: '/recordings/a.m2ts' },
		match: { status: 'RECORDED', recording: { recordedId: 'recorded-a', path: '/recordings/a.m2ts' },
			deletion: { reason: 'recorded-missing' }, fileMissing: { recordedId: 'recorded-a', path: '/recordings/a.m2ts', checkedAt: Date.now() } },
		currentSource: 'recorded' });
	const lost = buildProgramDetailModel(lostDetail);
	assert.strictEqual(lost.phase.key, 'file-missing');
	assert.strictEqual(lost.media.playable, false);
	assert.strictEqual(lost.media.downloadUrl, null);
	assert.strictEqual(lost.media.canCreateThumbnail, false);
	assert.strictEqual(lost.fileState.key, 'file-missing');
	assert.ok(lost.recordingWarnings.some(warning => warning.key === 'file-missing'));
	assert.ok(lost.recordingWarnings.some(warning => warning.key === 'recorded-unknown'));


	const start = Date.now() + 60000;
	const liveDetail = detail({ program: { start, end: start + 60000 } });
	assert.strictEqual(buildProgramDetailModel(liveDetail, start - 1).media.liveModel, null);
	assert.strictEqual(buildProgramDetailModel(liveDetail, start).media.liveModel.liveChannel.id, 'GR_1');
	assert.strictEqual(buildProgramDetailModel(liveDetail, start + 30000).media.liveModel.liveChannel.id, 'GR_1');
	assert.strictEqual(buildProgramDetailModel(liveDetail, start + 60000).media.liveModel, null);
	const liveReserved = buildProgramDetailModel(detail({
		currentSource: 'reserves',
		program: { start, end: start + 60000, isManualReserved: true }
	}), start + 1);
	assert.strictEqual(liveReserved.media.liveModel.liveChannel.id, 'GR_1');
	const liveRecording = buildProgramDetailModel(detail({
		currentSource: 'recording',
		program: { start, end: start + 60000, recorded: '/recordings/live.m2ts', pid: 1 }
	}), start + 1);
	assert.strictEqual(liveRecording.media.liveModel.liveChannel.id, 'GR_1');

	const pendingRule = buildProgramDetailModel({ ...detail(), preferredRuleUid: 'created-rule', rules: [{ ruleUid: 'created-rule' }] });
	assert.strictEqual(pendingRule.phase.key, 'program');
	assert.strictEqual(pendingRule.actions.rule.mode, 'edit');
	assert.strictEqual(pendingRule.actions.rule.pending, true);
	await checkRecordedDeletion();
	await checkRecordingStates();
});
