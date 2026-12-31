'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const cleaner = require('../lib/ledger-cleaner');
const cleanerJobs = require('../lib/ledger-cleaner-jobs');
const reservationStore = require('../lib/reservation-store');
const matching = require('../app-matching');
const { createFiles } = require('../lib/recorded-maintenance-files');
const storageHealth = require('../lib/storage-health');
const { createMaintenance } = require('../lib/recorded-maintenance');
const recordedThumbnail = require('../lib/recorded-thumbnail');
const vm = require('vm');
const { EventEmitter } = require('events');

function program(id, recordedPath, overrides) {
	const start = Date.now() - 2 * 60 * 60 * 1000;
	return Object.assign({
		id,
		start,
		end: start + 30 * 60 * 1000,
		seconds: 1800,
		channel: { id: 'channel-' + id, name: 'Channel ' + id },
		title: 'Program ' + id,
		recorded: recordedPath
	}, overrides || {});
}

function match(programValue) {
	return {
		schemaVersion: 2,
		key: cleaner.canonicalKey(programValue),
		status: 'RECORDED',
		start: programValue.start,
		end: programValue.end,
		fullTitle: programValue.title,
		recording: { recordedId: programValue.id, path: programValue.recorded },
		deletion: null
	};
}

function writeJson(file, value) {
	fs.writeFileSync(file, JSON.stringify(value));
}

function createFixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-ledger-cleaner-'));
	const data = path.join(root, 'data');
	const recordings = path.join(root, 'recordings');
	fs.mkdirSync(data);
	fs.mkdirSync(recordings);
	const paths = {
		normal: path.join(recordings, 'normal.m2ts'),
		relocatedOld: path.join(recordings, 'old', 'relocated.m2ts'),
		relocatedNew: path.join(recordings, 'moved', 'relocated.m2ts'),
		ambiguousOld: path.join(recordings, 'old', 'ambiguous.m2ts'),
		ambiguousA: path.join(recordings, 'a', 'ambiguous.m2ts'),
		ambiguousB: path.join(recordings, 'b', 'ambiguous.m2ts'),
		missing: path.join(recordings, 'missing.m2ts'),
		active: path.join(recordings, 'active.m2ts')
	};
	[paths.normal, paths.relocatedNew, paths.ambiguousA, paths.ambiguousB].forEach(file => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, 'fixture');
	});
	const programs = [
		program('normal', paths.normal),
		program('relocated', paths.relocatedOld, { recordedDir: path.dirname(paths.relocatedOld), recordedDirId: 'old' }),
		program('ambiguous', paths.ambiguousOld),
		program('missing', paths.missing),
		program('active', paths.active)
	];
	const files = Object.fromEntries(['recorded', 'recording', 'reserves', 'reserves2', 'match'].map(name => [name, path.join(data, name + '.json')]));
	writeJson(files.recorded, programs);
	writeJson(files.recording, [programs[4]]);
	writeJson(files.reserves, []);
	writeJson(files.reserves2, programs);
	writeJson(files.match, programs.map(match));
	writeJson(path.join(root, 'config.json'), { recordedDir: recordings, recordedFormat: '<title>.m2ts' });
	fs.mkdirSync(path.join(data, 'csv'));
	fs.writeFileSync(path.join(data, 'csv', 'recording-history_2026-10.csv'), 'sentinel');
	return {
		root, data, recordings, paths, programs, files,
		close() { fs.rmSync(root, { recursive: true, force: true }); }
	};
}

function createPlan(fixture, options = {}) {
	return cleaner.buildPlan(Object.assign({}, cleaner.loadLedgers(fixture.root), {
		normalizeLocations: true,
		missingPolicy: 'remove-history',
		selectedIds: null
	}, options));
}

function waitForJob(jobs, timeoutMs) {
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		const timer = setInterval(() => {
			const state = jobs.get();
			if (state && state.status !== 'running' && (!jobs.isBusy || !jobs.isBusy())) {
				clearInterval(timer);
				resolve(state);
			} else if (Date.now() >= deadline) {
				clearInterval(timer);
				reject(new Error('cleaner job timed out'));
			}
		}, 10);
	});
}

test('cleanup reports without writing, then updates only the recording ledgers', async () => {
	// Dry-run indexes once and classifies normal, unique, ambiguous, missing, and active entries without writes.
	{
		const fixture = createFixture();
		try {
			const before = Object.fromEntries(Object.entries(fixture.files).map(([name, file]) => [name, fs.readFileSync(file, 'utf8')]));
			const plan = createPlan(fixture);
			assert.strictEqual(plan.index.complete, true);
			assert.strictEqual(plan.summary.ok, 1);
			assert.strictEqual(plan.summary.relocated, 1);
			assert.strictEqual(plan.summary.ambiguous, 1);
			assert.strictEqual(plan.summary.missing, 1);
			assert.strictEqual(plan.summary.recording, 1);
			assert.strictEqual(plan.results.find(item => item.id === 'relocated').newPath, fixture.paths.relocatedNew);
			assert.strictEqual(plan.results.find(item => item.id === 'ambiguous').automatic, false);
			Object.entries(fixture.files).forEach(([name, file]) => assert.strictEqual(fs.readFileSync(file, 'utf8'), before[name]));
		} finally {
			fixture.close();
		}
	}
	// Apply revalidates and updates only recorded, reserves2, and match while preserving files and CSV.
	{
		const fixture = createFixture();
		try {
			const found = program('recorded-missing-found', path.join(fixture.recordings, 'recorded-missing-found.m2ts'));
			const absent = program('recorded-missing-absent', path.join(fixture.recordings, 'recorded-missing-absent.m2ts'));
			fs.writeFileSync(found.recorded, 'fixture');
			writeJson(fixture.files.reserves2, fixture.programs.concat([found, absent]));
			writeJson(fixture.files.match, fixture.programs.map(match).concat([found, absent].map(value =>
				Object.assign(match(value), { deletion: { deletedAt: null, reason: 'recorded-missing' } }))));
			const plan = createPlan(fixture);
			assert.strictEqual(plan.summary.recordedMissingFound, 0);
			assert.strictEqual(plan.summary.recordedMissingHistory, 2);
			assert.strictEqual(plan.summary.recordedMissingHistoryHeld, 0);
			const outcome = await cleaner.applyPlan(fixture.root, plan);
				assert.deepStrictEqual(outcome.counts, {
					fileMissing: 0, fileRestored: 0, pathRepaired: 1, recordedRemoved: 1, matchRemoved: 3, reserves2Removed: 3,
					programsRemoved: 3, recordedHistoryRemoved: 1, deletedMatchHistoryRemoved: 0,
					recordedMissingHistoryRemoved: 2,
					skippedHistoryRemoved: 0, missedHistoryRemoved: 0,
					thumbnailDeleted: 0, thumbnailRetained: 0, thumbnailFailed: 0, held: 1
				});
			assert.deepStrictEqual(outcome.changedLedgers.sort(), ['match', 'recorded', 'reserves2']);
			const recorded = JSON.parse(fs.readFileSync(fixture.files.recorded, 'utf8'));
			const reserves2 = JSON.parse(fs.readFileSync(fixture.files.reserves2, 'utf8'));
			const matches = JSON.parse(fs.readFileSync(fixture.files.match, 'utf8'));
			assert.strictEqual(recorded.find(item => item.id === 'relocated').recorded, fixture.paths.relocatedNew);
			assert.strictEqual(recorded.find(item => item.id === 'relocated').recordedDir, fixture.recordings);
			assert.strictEqual(recorded.some(item => item.id === 'missing'), false);
			assert.strictEqual(reserves2.some(item => item.id === 'missing'), false);
			assert.strictEqual(matches.some(item => item.recording.recordedId === 'missing'), false);
			// Match-only history is removed regardless of a former path's existence.
			assert.strictEqual(matches.some(item => item.recording.recordedId === 'recorded-missing-found'), false);
			assert.strictEqual(matches.some(item => item.recording.recordedId === 'recorded-missing-absent'), false);
			assert.strictEqual(fs.existsSync(found.recorded), true);
			// A fresh missing recording is retained in both ledgers, then restored at the same path.
			const retainedProgram = program('retained-file', path.join(fixture.recordings, 'retained-file.m2ts'));
			const beforeRecorded = JSON.parse(fs.readFileSync(fixture.files.recorded, 'utf8'));
			const beforeMatch = JSON.parse(fs.readFileSync(fixture.files.match, 'utf8'));
			writeJson(fixture.files.recorded, beforeRecorded.concat([retainedProgram]));
			const retainedMatch = match(retainedProgram); // Keep the recorded ID for unambiguous file-state reconciliation.
			writeJson(fixture.files.match, beforeMatch.concat([retainedMatch]));
			await cleaner.applyPlan(fixture.root, createPlan(fixture, { missingPolicy: 'keep-history' }));
			assert.ok(JSON.parse(fs.readFileSync(fixture.files.recorded, 'utf8')).some(row => row.id === 'retained-file'));
			assert.ok(JSON.parse(fs.readFileSync(fixture.files.match, 'utf8')).find(row => row.key === retainedMatch.key).fileMissing);
			fs.writeFileSync(retainedProgram.recorded, 'restored fixture');
			await cleaner.applyPlan(fixture.root, createPlan(fixture, { missingPolicy: 'keep-history' }));
			assert.equal(JSON.parse(fs.readFileSync(fixture.files.match, 'utf8')).find(row => row.key === retainedMatch.key).fileMissing, undefined);

			// Automatic source checks retain history, including when a parent directory disappeared.
			const files = createFiles(fixture.root, { recordedDir: fixture.recordings });
			fs.symlinkSync(path.join(__dirname, '../lib'), path.join(fixture.root, 'lib'), 'dir');
			const outputDir = path.join(fixture.data, 'thumbnails'), logs = [];
			let maintenance, idle, spawns = 0;
			const thumbnail = recordedThumbnail.createGenerator({ outputDir, probe: async () => 30,
				onStatus: (id, value) => maintenance.thumbnailStatus(id, value),
				spawn: (_command, args) => {
					spawns++;
					const child = new EventEmitter();
					fs.writeFileSync(args.at(-1), 'fixture jpeg');
					setImmediate(() => child.emit('close', 0));
					return child;
				} });
			maintenance = createMaintenance({ root: fixture.root, config: { recordedDir: fixture.recordings }, thumbnail,
				autoEnabled: true, autoAllowed: () => true, onChanged() {}, canStart: () => true, thumbnailAllowed: () => true, wake: () => idle(), log: line => logs.push(line) });
			const runThumbnail = id => new Promise((resolve, reject) => {
				idle = resolve;
				if (!maintenance.startAutoThumbnail(files.target(id).program)) reject(new Error('thumbnail not started'));
			});
			await runThumbnail('normal');
			assert.equal(thumbnail.getTaskStatus('normal').status, 'complete');
			assert.equal(fs.readFileSync(path.join(outputDir, 'normal.jpg'), 'utf8'), 'fixture jpeg');
			assert.equal(spawns, 1);
			const beforeHistory = ['recorded', 'reserves2'].map(name => fs.readFileSync(fixture.files[name], 'utf8'));
			fs.unlinkSync(retainedProgram.recorded);
			// Automatic TS analysis notes the absence too, instead of saving a failed analysis.
			const matchBefore = fs.readFileSync(fixture.files.match, 'utf8');
			await new Promise(resolve => {
				idle = resolve;
				assert.equal(maintenance.startAuto(files.target('retained-file').program), true);
			});
			assert.deepStrictEqual(logs.splice(0), ['AUTO TS: source missing #retained-file']);
			assert.equal(files.target('retained-file').fileMissing.recordedId, 'retained-file');
			fs.writeFileSync(fixture.files.match, matchBefore);
			await runThumbnail('retained-file');
			await runThumbnail('ambiguous');
			assert.deepStrictEqual(logs, ['AUTO THUMBNAIL: source missing #retained-file', 'AUTO THUMBNAIL: source missing #ambiguous']);
			assert.equal(spawns, 1);
			const missingRows = JSON.parse(fs.readFileSync(fixture.files.match, 'utf8'));
			assert.deepStrictEqual(missingRows.find(row => row.key === retainedMatch.key).fileMissing.recordedId, 'retained-file');
			assert.ok(missingRows.find(row => row.key === retainedMatch.key).fileMissing.checkedAt > 0);
			assert.equal(missingRows.find(row => row.recording.recordedId === 'ambiguous').fileMissing.recordedId, 'ambiguous');
			['recorded', 'reserves2'].forEach((name, i) => assert.equal(fs.readFileSync(fixture.files[name], 'utf8'), beforeHistory[i]));
			// Use Operator's actual selector with no transient failure status: exclusion must be durable.
			const operator = fs.readFileSync(path.join(__dirname, '../app-operator.js'), 'utf8');
			const selection = vm.createContext({ ledgerStamp: () => null, folderPendingId: () => null, config: {}, recorded: [retainedProgram], recording: [], activeRecordingOutputs: new Set(),
				path, __dirname: fixture.root, MATCH_DATA_FILE: fixture.files.match, RECORDED_THUMBNAIL_DIR: outputDir,
				reservationStore, recordedThumbnail, libraryThumbnails: { missing: () => ({ remaining: 0, candidate: null }) }, recordedThumbnailGenerator: { getTaskStatus: () => null },
				require: () => require('../lib/match-detail-resolver') });
			vm.runInContext(operator.slice(operator.indexOf('function goneRecordings('),
				operator.indexOf('function stopAutoIfRecordingLimitExceeded()')), selection);
			assert.equal(selection.getAutoThumbnailSummary().candidate, null);
			assert.equal(selection.goneRecordings()(retainedProgram), true);
			maintenance.stop(); thumbnail.stop();
			// Rows held in memory only pick the target: a save must keep what others wrote meanwhile.
			const ledger = () => JSON.parse(fs.readFileSync(fixture.files.recorded, 'utf8'));
			const held = ledger(), heldFiles = createFiles(fixture.root, { recordedDir: fixture.recordings }, { readRecorded: () => held });
			const heldTarget = heldFiles.target('normal');
			reservationStore.writeArrayAtomic(fixture.files.recorded, held.concat({ ...held[0], id: 'written-meanwhile' }));
			await heldFiles.save(heldTarget, {});
			assert.ok(ledger().some(row => row.id === 'written-meanwhile'));
			reservationStore.writeArrayAtomic(fixture.files.recorded, held);
			fs.writeFileSync(retainedProgram.recorded, 'restored fixture');
			await cleaner.applyPlan(fixture.root, createPlan(fixture, { missingPolicy: 'keep-history' }));
			assert.equal(JSON.parse(fs.readFileSync(fixture.files.match, 'utf8')).find(row => row.key === retainedMatch.key).fileMissing, undefined);
			assert.equal(selection.getAutoThumbnailSummary().candidate.id, 'retained-file');

			assert.strictEqual(matches.find(item => item.recording.recordedId === 'relocated').recording.path, undefined);
			assert.strictEqual(JSON.parse(fs.readFileSync(fixture.files.reserves, 'utf8')).length, 0);
			assert.strictEqual(fs.readFileSync(path.join(fixture.data, 'csv', 'recording-history_2026-10.csv'), 'utf8'), 'sentinel');
			[fixture.paths.normal, fixture.paths.relocatedNew, fixture.paths.ambiguousA, fixture.paths.ambiguousB]
				.forEach(file => assert.strictEqual(fs.existsSync(file), true));
			assert.strictEqual(Object.prototype.hasOwnProperty.call(outcome, 'backupDirectory'), false);
			assert.strictEqual(fs.existsSync(path.join(fixture.data, 'ledger-cleaner-backups')), false);

			// Two recordings can share a canonical broadcast key but retain different recording IDs.
			// Removing A must not remove or update B in any ledger.
			const absentA = program('collision-a', path.join(fixture.recordings, 'collision-a.m2ts'), {
				channel: { id: 'collision-channel' }
			});
			const presentB = program('collision-b', path.join(fixture.recordings, 'collision-b.m2ts'), {
				channel: absentA.channel, start: absentA.start, end: absentA.end
			});
			assert.strictEqual(cleaner.canonicalKey(absentA), cleaner.canonicalKey(presentB));
			fs.writeFileSync(presentB.recorded, 'fixture');
			writeJson(fixture.files.recorded, [absentA, presentB]);
			writeJson(fixture.files.recording, []);
			writeJson(fixture.files.reserves, []);
			writeJson(fixture.files.reserves2, [absentA, presentB]);
			writeJson(fixture.files.match, [match(absentA), match(presentB)]);
			const collisionPlan = createPlan(fixture);
			assert.strictEqual(collisionPlan.results.find(item => item.id === 'collision-a').action, 'remove-history');
			assert.strictEqual(collisionPlan.results.find(item => item.id === 'collision-b').classification, 'ok');
			assert.strictEqual(collisionPlan.results.find(item => item.id === 'collision-a').impact.matchRemove, 1);
			await cleaner.applyPlan(fixture.root, collisionPlan);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(fixture.files.recorded, 'utf8')).map(row => row.id), ['collision-b']);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(fixture.files.reserves2, 'utf8')).map(row => row.id), ['collision-b']);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(fixture.files.match, 'utf8')).map(row => row.recording.recordedId), ['collision-b']);
			assert.strictEqual(fs.existsSync(presentB.recorded), true);
		} finally {
			fixture.close();
		}
	}
});

test('history cleanup removes only the requested kinds', async () => {
	// Deleted and recorded-missing match-only history can be removed without a file location scan.
	{
		const fixture = createFixture();
		try {
			const thumbnailDir = path.join(fixture.data, 'thumbnails');
			fs.mkdirSync(thumbnailDir);
			const deleted = program('deleted-only', path.join(fixture.recordings, 'deleted-only.m2ts'), {
				channel: { id: 'deleted-channel', name: 'Deleted' }
			});
			const sharedDeleted = program('shared', path.join(fixture.recordings, 'shared-old.m2ts'), {
				channel: { id: 'shared-old-channel', name: 'Shared old' }
			});
			const sharedValid = program('shared-valid-source', path.join(fixture.recordings, 'shared-valid.m2ts'), {
				channel: { id: 'shared-valid-channel', name: 'Shared valid' }
			});
			const thumbnailFailure = program('thumbnail-failure', path.join(fixture.recordings, 'thumbnail-failure.m2ts'), {
				channel: { id: 'thumbnail-failure-channel', name: 'Thumbnail failure' }
			});
			const recordedMissing = program('recorded-missing-unchecked', path.join(fixture.recordings, 'recorded-missing-unchecked.m2ts'), {
				channel: { id: 'recorded-missing-unchecked-channel', name: 'Recorded missing unchecked' }
			});
			const deletedMatch = Object.assign(match(deleted), { deletion: { deletedAt: Date.now() - 1000, reason: 'manual' } });
			const sharedDeletedMatch = Object.assign(match(sharedDeleted), { deletion: { deletedAt: Date.now() - 1000, reason: 'manual' } });
			const thumbnailFailureMatch = Object.assign(match(thumbnailFailure), { deletion: { deletedAt: Date.now() - 1000, reason: 'manual' } });
			const recordedMissingMatch = Object.assign(match(recordedMissing), {
				deletion: { deletedAt: null, reason: 'recorded-missing' }
			});
			const sharedValidMatch = match(sharedValid);
			sharedValidMatch.recording.recordedId = 'shared';
			writeJson(fixture.files.match, [deletedMatch, sharedDeletedMatch, thumbnailFailureMatch, recordedMissingMatch, sharedValidMatch]);
			writeJson(fixture.files.reserves2, [deleted, sharedDeleted, thumbnailFailure, recordedMissing]);
			fs.writeFileSync(path.join(thumbnailDir, 'deleted-only.jpg'), 'thumbnail');
			fs.writeFileSync(path.join(thumbnailDir, 'shared.jpg'), 'thumbnail');
			fs.mkdirSync(path.join(thumbnailDir, 'thumbnail-failure.jpg'));
			writeJson(path.join(fixture.root, 'config.json'), { recordedDir: path.join(fixture.root, 'offline-root') });

			const beforeMatch = fs.readFileSync(fixture.files.match, 'utf8');
			const plan = cleaner.buildPlan(Object.assign({}, cleaner.loadLedgers(fixture.root), {
				checkLocations: false,
				normalizeLocations: true,
				missingPolicy: 'remove-history',
				selectedIds: null
			}));
			assert.strictEqual(plan.index.files, 0);
			assert.strictEqual(plan.summary.deletedMatch, 3);
			assert.strictEqual(plan.summary.recordedMissingHistory, 1);
			assert.strictEqual(plan.summary.recordedMissingHistoryHeld, 0);
			assert.match(plan.results.find(item => item.id === 'recorded-missing-unchecked').reason, /no file absence or location/);
			assert.strictEqual(fs.readFileSync(fixture.files.match, 'utf8'), beforeMatch);

			const outcome = await cleaner.applyPlan(fixture.root, plan);
			assert.strictEqual(outcome.counts.matchRemoved, 4);
			assert.strictEqual(outcome.counts.reserves2Removed, 4);
			assert.strictEqual(outcome.counts.recordedMissingHistoryRemoved, 1);
			assert.strictEqual(outcome.counts.thumbnailDeleted, 1);
			assert.strictEqual(outcome.counts.thumbnailRetained, 1);
			assert.strictEqual(outcome.counts.thumbnailFailed, 1);
			assert.strictEqual(outcome.errors, 1);
			assert.strictEqual(outcome.thumbnailErrors[0].id, 'thumbnail-failure');
			assert.strictEqual(fs.existsSync(path.join(thumbnailDir, 'deleted-only.jpg')), false);
			assert.strictEqual(fs.existsSync(path.join(thumbnailDir, 'shared.jpg')), true);
			assert.strictEqual(fs.existsSync(path.join(fixture.data, 'ledger-cleaner-backups')), false);

			const matchItems = JSON.parse(fs.readFileSync(fixture.files.match, 'utf8'));
			const reserves2Items = JSON.parse(fs.readFileSync(fixture.files.reserves2, 'utf8'));
			assert.deepStrictEqual(matchItems.map(row => row.key), [sharedValidMatch.key]);
			assert.deepStrictEqual(matchItems, [sharedValidMatch]);
			assert.deepStrictEqual(reserves2Items, []);
			const rebuilt = matching.writeMatchLedgerLocked({
				oldMatchPath: fixture.files.match,
				output: fixture.files.match,
				recordedPath: fixture.files.recorded,
				recordedList: [deleted],
				recordingList: [],
				reserves2Path: fixture.files.reserves2,
				reserves2List: [deleted, sharedDeleted, thumbnailFailure],
				nowMs: Date.now(),
				keepDays: 0,
				readDays: 0,
				schemaVersion: 2,
				config: {}
			});
			assert.strictEqual(rebuilt.results.some(item => [deletedMatch.key, sharedDeletedMatch.key, thumbnailFailureMatch.key]
				.includes(item.key)), false);
		} finally {
			fixture.close();
		}
	}
	// History cleanup removes ended skips by default and missed entries only when explicitly requested.
	{
		const fixture = createFixture();
		try {
			const now = Date.now();
			const pastSkip = program('past-skip', '', { start: now - 7200000, end: now - 5400000, isSkip: true });
			const futureSkip = program('future-skip', '', { start: now + 3600000, end: now + 5400000, isSkip: true });
			const missed = program('missed', '', { start: now - 7200000, end: now - 5400000 });
			const activeSkip = program('active-skip', '', { start: now - 7200000, end: now - 5400000, isSkip: true });
			const recordedSkip = program('recorded-skip', fixture.paths.normal, {
				start: now - 7200000, end: now - 5400000, isSkip: true
			});
			function history(value, status) {
				return {
					schemaVersion: 2,
					key: cleaner.canonicalKey(value),
					status,
					start: value.start,
					end: value.end,
					fullTitle: value.title,
					recording: null,
					deletion: null
				};
			}
			writeJson(fixture.files.recorded, [recordedSkip]);
			writeJson(fixture.files.recording, [activeSkip]);
			writeJson(fixture.files.reserves, [futureSkip]);
			writeJson(fixture.files.reserves2, [pastSkip, futureSkip, missed, activeSkip, recordedSkip]);
			writeJson(fixture.files.match, [
				history(pastSkip, 'SKIPPED_ONLY'),
				history(futureSkip, 'SKIPPED_ONLY'),
				history(missed, 'MISSED'),
				history(activeSkip, 'SKIPPED_ONLY'),
				history(recordedSkip, 'SKIPPED_ONLY')
			]);

			const before = Object.fromEntries(['recorded', 'reserves2', 'match']
				.map(name => [name, fs.readFileSync(fixture.files[name], 'utf8')]));
			const defaultPlan = cleaner.buildPlan(Object.assign({}, cleaner.loadLedgers(fixture.root), {
				checkLocations: false,
				missingPolicy: 'remove-history'
			}));
			assert.strictEqual(defaultPlan.options.cleanupMissed, false);
			assert.strictEqual(defaultPlan.summary.skippedHistory, 1);
			assert.strictEqual(defaultPlan.summary.skippedHistoryHeld, 0);
			assert.strictEqual(defaultPlan.summary.missedHistory, 0);
			assert.strictEqual(defaultPlan.results.filter(item => item.automatic).length, 1);
			assert.strictEqual(defaultPlan.results.find(item => item.key === cleaner.canonicalKey(futureSkip)).classification,
				'skipped-history-pending');
			assert.strictEqual(defaultPlan.results.find(item => item.key === cleaner.canonicalKey(activeSkip)).classification,
				'skipped-history-pending');
			assert.strictEqual(defaultPlan.results.find(item => item.ledger === 'match.json' &&
				item.key === cleaner.canonicalKey(recordedSkip)).classification,
				'skipped-history-retained');
			assert.strictEqual(defaultPlan.results.filter(item => item.classification.endsWith('-held')).length, 0);
			Object.entries(before).forEach(([name, text]) => assert.strictEqual(fs.readFileSync(fixture.files[name], 'utf8'), text));

			let outcome = await cleaner.applyPlan(fixture.root, defaultPlan);
			assert.strictEqual(outcome.counts.skippedHistoryRemoved, 1);
			assert.strictEqual(outcome.counts.missedHistoryRemoved, 0);
			assert.strictEqual(outcome.counts.programsRemoved, 1);
			assert.strictEqual(outcome.counts.held, 0);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(fixture.files.reserves2, 'utf8')).map(item => item.id).sort(),
				['active-skip', 'future-skip', 'missed', 'recorded-skip']);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(fixture.files.match, 'utf8')).map(item => item.status).sort(),
				['MISSED', 'SKIPPED_ONLY', 'SKIPPED_ONLY', 'SKIPPED_ONLY']);

			const missedPlan = cleaner.buildPlan(Object.assign({}, cleaner.loadLedgers(fixture.root), {
				checkLocations: false,
				missingPolicy: 'remove-history',
				cleanupMissed: true
			}));
			assert.strictEqual(missedPlan.summary.missedHistory, 1);
			outcome = await cleaner.applyPlan(fixture.root, missedPlan);
			assert.strictEqual(outcome.counts.missedHistoryRemoved, 1);
			assert.strictEqual(JSON.parse(fs.readFileSync(fixture.files.reserves2, 'utf8')).some(item => item.id === 'missed'), false);
			assert.strictEqual(JSON.parse(fs.readFileSync(fixture.files.match, 'utf8')).some(item => item.status === 'MISSED'), false);

			matching.writeMatchLedgerLocked({
				oldMatchPath: fixture.files.match,
				output: fixture.files.match,
				recordedPath: fixture.files.recorded,
				recordedList: [],
				recordingList: [],
				reserves2Path: fixture.files.reserves2,
				reserves2List: [pastSkip, missed],
				nowMs: now,
				keepDays: 0,
				readDays: 0,
				schemaVersion: 2,
				config: {}
			});
			const rebuiltKeys = JSON.parse(fs.readFileSync(fixture.files.match, 'utf8')).map(item => item.key);
			assert.strictEqual(rebuiltKeys.includes(cleaner.canonicalKey(pastSkip)), false);
			assert.strictEqual(rebuiltKeys.includes(cleaner.canonicalKey(missed)), false);
		} finally {
			fixture.close();
		}
	}
});

test('cleanup survives concurrent changes, locks and write failures', async t => {
	// Apply retains concurrent changes, releases contended locks, and protects uninspected targets.
	{
		const fixture = createFixture();
		try {
			const plan = createPlan(fixture);
			const read = name => reservationStore.readArray(fixture.files[name]);
			// Publishing even a byte-for-byte replacement must not invalidate the preview.
			for (const name of Object.keys(fixture.files)) reservationStore.writeArrayAtomic(fixture.files[name], read(name));
			const resaved = await cleaner.applyPlan(fixture.root, plan);
			assert.equal(resaved.counts.pathRepaired, 1);
			assert.equal(resaved.counts.recordedRemoved, 1);
			writeJson(fixture.files.recorded, fixture.programs);
			writeJson(fixture.files.reserves2, fixture.programs);
			writeJson(fixture.files.match, fixture.programs.map(match));

			const normal = { ...fixture.programs[0], title: 'Updated after preview' };
			const added = program('new-missing', path.join(fixture.recordings, 'new-missing.m2ts'));
			const protectedRow = fixture.programs.find(row => row.id === 'missing');
			const secondMissing = program('second-missing', path.join(fixture.recordings, 'second-missing.m2ts'));
			const thirdMissing = program('third-missing', path.join(fixture.recordings, 'third-missing.m2ts'));
			const removable = program('removable', path.join(fixture.recordings, 'removable.m2ts'));
			for (const name of ['recorded', 'reserves2', 'match']) {
				const newRows = [secondMissing, thirdMissing, removable].map(value => name === 'match' ? match(value) : value);
				reservationStore.writeArrayAtomic(fixture.files[name], read(name).concat(newRows));
			}
			const concurrentPlan = createPlan(fixture);
			const readdir = fs.readdirSync;
			const scanLocks = t.mock.method(fs, 'readdirSync', (...args) => {
				if (args[0].startsWith(fixture.recordings)) {
					for (const name of ['recorded', 'reserves', 'reserves2', 'recording']) {
						assert.equal(fs.existsSync(fixture.files[name] + '.lock'), false);
					}
					assert.equal(fs.existsSync(path.join(fixture.data, 'recorded-file-maintenance.lock')), false);
				}
				return readdir(...args);
			});
			const matchLock = reservationStore.acquire(fixture.files.match);
			let applying;
			try {
				applying = cleaner.applyPlan(fixture.root, concurrentPlan);
				// All other locks are already free while Cleaner waits on match.
				for (const name of ['recorded', 'reserves', 'reserves2', 'recording']) {
					reservationStore.withLock(fixture.files[name], () => {}, { timeoutMs: 0 });
				}
				reservationStore.withLock(path.join(fixture.data, 'recorded-file-maintenance'), () => {}, { timeoutMs: 0 });
				reservationStore.withLock(fixture.files.recorded, () => {
					const rows = read('recorded').filter(row => row.id !== 'ambiguous' && row.id !== 'normal').reverse();
					reservationStore.writeArrayAtomic(fixture.files.recorded, [added, normal, ...rows]);
				}, { timeoutMs: 0 });
				reservationStore.withLock(fixture.files.recording, () => {
					reservationStore.writeArrayAtomic(fixture.files.recording, [fixture.programs[4], protectedRow]);
				}, { timeoutMs: 0 });
				reservationStore.withLock(fixture.files.reserves, () => {
					reservationStore.writeArrayAtomic(fixture.files.reserves, [{ ...secondMissing, end: Date.now() + 60000 }]);
				}, { timeoutMs: 0 });
				reservationStore.withLock(fixture.files.reserves2, () => {
					reservationStore.writeArrayAtomic(fixture.files.reserves2, [added, ...read('reserves2').filter(row => row.id !== 'ambiguous')]);
				}, { timeoutMs: 0 });
				reservationStore.writeArrayAtomic(fixture.files.match,
					[match(added), ...read('match').filter(row => row.recording.recordedId !== 'ambiguous')].reverse());
				fs.writeFileSync(path.join(fixture.recordings, 'moved', path.basename(thirdMissing.recorded)), 'discovered during lock wait');
			} finally {
				matchLock.release();
			}
			const outcome = await applying;
			scanLocks.mock.restore();
			assert.equal(outcome.counts.pathRepaired, 1);
			assert.equal(outcome.counts.recordedRemoved, 1);
			assert.equal(outcome.counts.held, 4); // One preview hold, two protected rows, one rediscovered file.
			assert.deepStrictEqual(read('recorded').slice(0, 2), [added, normal]);
			assert.equal(read('recorded').find(row => row.id === 'relocated').recorded, fixture.paths.relocatedNew);
			assert.ok(read('recorded').some(row => row.id === protectedRow.id));
			assert.ok(read('recorded').some(row => row.id === secondMissing.id));
			assert.ok(read('recorded').some(row => row.id === thirdMissing.id));
			assert.ok(read('recorded').every(row => row.id !== removable.id));
			assert.ok(read('reserves2').every(row => row.id !== removable.id));
			assert.ok(read('match').every(row => row.recording.recordedId !== removable.id));
			assert.ok(read('recorded').every(row => row.id !== 'ambiguous'));
			assert.ok(read('reserves2').every(row => row.id !== 'ambiguous'));
			assert.ok(read('match').every(row => row.recording.recordedId !== 'ambiguous'));
			assert.ok(read('reserves2').some(row => row.id === added.id));
			assert.deepStrictEqual(read('match').find(row => row.key === cleaner.canonicalKey(added)), match(added));

			// The first preview's valid repair has already been completed.
			const repeated = await cleaner.applyPlan(fixture.root, plan);
			assert.equal(repeated.counts.pathRepaired, 0);
			assert.equal(repeated.counts.held, 2);

			// A new related row would expand a confirmed removal. Hold the
			// entire action, leaving both the recording and its history intact.
			const expanded = program('expanded', path.join(fixture.recordings, 'expanded.m2ts'));
			writeJson(fixture.files.recorded, read('recorded').concat(expanded));
			const narrowPlan = createPlan(fixture);
			writeJson(fixture.files.reserves2, read('reserves2').concat(expanded));
			const narrow = await cleaner.applyPlan(fixture.root, narrowPlan);
			assert.ok(narrow.counts.held >= 1);
			assert.ok(read('recorded').some(row => row.id === expanded.id));
			assert.ok(read('reserves2').some(row => row.id === expanded.id));

			const reviewedBeforeMountChange = createPlan(fixture);
			assert.ok(reviewedBeforeMountChange.results.find(row => row.id === expanded.id).automatic);
			writeJson(path.join(fixture.root, 'config.json'), {
				recordedDir: fixture.recordings,
				recordedDirs: [{ id: 'missing-root', path: path.join(fixture.root, 'not-mounted') }]
			});
			const mountChanged = await cleaner.applyPlan(fixture.root, reviewedBeforeMountChange);
			assert.deepStrictEqual(mountChanged.changedLedgers, []);
			assert.ok(mountChanged.counts.held >= 1);
			const uninspected = program('recorded-missing-uninspected', path.join(fixture.recordings, 'not-found.m2ts'));
			writeJson(fixture.files.match, [Object.assign(match(uninspected), {
				deletion: { deletedAt: null, reason: 'recorded-missing' }
			})]);
			const incomplete = createPlan(fixture);
			assert.strictEqual(incomplete.index.complete, false);
			// History eligibility needs no match path. Only the recordings of the folder that cannot be read are left alone.
			assert.strictEqual(incomplete.summary.recordedMissingHistory, 1);
			assert.strictEqual(incomplete.summary.recordedMissingHistoryHeld, 0);
			assert.strictEqual(incomplete.results.find(item => item.id === 'recorded-missing-uninspected').automatic, true);
			const ledgers = cleaner.loadLedgers(fixture.root);
			const away = program('away', path.join(fixture.root, 'not-mounted', 'away.m2ts'));
			const partial = cleaner.buildPlan({ ...ledgers, recorded: [...ledgers.recorded, away], missingPolicy: 'remove-history' });
			const found = id => partial.results.find(item => item.id === id);
			assert.deepStrictEqual([found('away').classification, found('away').automatic, found('expanded').automatic], ['unreadable', false, true]);

			const files = createFiles(fixture.root, { recordedDir: fixture.recordings });
			const absent = fixture.programs.find(row => row.id === 'missing');
			writeJson(fixture.files.recording, [fixture.programs[4]]);
			writeJson(fixture.files.match, [match(absent)]);
			const originalMatch = fs.readFileSync(fixture.files.match, 'utf8');
			const inspect = (beforeCommit) => files.inspect(files.target(absent.id), { saveMissing: true, beforeCommit });
			const health = storageHealth.inspectDestination;
			const mountMock = t.mock.method(storageHealth, 'inspectDestination', (...args) => ({ ...health(...args), status: 'not-mounted' }));
			assert.equal((await inspect()).state, 'failed');
			mountMock.mock.restore();
			let checks = 0;
			const changedMount = t.mock.method(storageHealth, 'inspectDestination', (...args) => {
				const result = health(...args);
				return { ...result, mountFingerprint: ++checks < 3 ? 'before' : 'after' };
			});
			assert.equal((await inspect()).state, 'failed');
			changedMount.mock.restore();
			for (const code of ['EIO', 'EACCES']) {
				const failure = t.mock.method(fs.promises, 'lstat', async () => { throw Object.assign(new Error(code), { code }); });
				assert.equal((await inspect()).state, 'failed');
				failure.mock.restore();
			}
			assert.equal(fs.readFileSync(fixture.files.match, 'utf8'), originalMatch);
			assert.equal((await inspect(() => {
				const rows = JSON.parse(fs.readFileSync(fixture.files.recorded, 'utf8'));
				rows.find(row => row.id === absent.id).recorded += '.changed';
				writeJson(fixture.files.recorded, rows);
			})).state, 'failed');
			assert.equal(fs.readFileSync(fixture.files.match, 'utf8'), originalMatch);
			writeJson(fixture.files.recorded, fixture.programs);
			assert.equal((await inspect(() => writeJson(fixture.files.recording, [absent]))).state, 'failed');
			writeJson(fixture.files.recording, [fixture.programs[4]]);
			assert.equal((await inspect(() => writeJson(fixture.files.match, []))).state, 'failed');
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(fixture.files.match, 'utf8')), []);
			writeJson(fixture.files.match, [match(absent), match(absent)]);
			assert.equal((await inspect()).state, 'failed');
			assert.ok(JSON.parse(fs.readFileSync(fixture.files.match, 'utf8')).every(row => !row.fileMissing));
			writeJson(fixture.files.match, [match(absent)]);
			const writeFailure = t.mock.method(reservationStore, 'writeArrayAtomic', () => { throw new Error('write failed'); });
			assert.equal((await inspect()).state, 'failed');
			writeFailure.mock.restore();
			assert.equal(fs.readFileSync(fixture.files.match, 'utf8'), originalMatch);
		} finally {
			fixture.close();
		}
	}
	// Write and sync failures leave cleanup and file maintenance recoverable by the next run.
	{
		const fixture = createFixture();
		const originalWrite = reservationStore.writeArrayAtomic;
		try {
			const plan = createPlan(fixture);
			const before = Object.fromEntries(['recorded', 'reserves2', 'match']
				.map(name => [name, fs.readFileSync(fixture.files[name], 'utf8')]));
			let writes = 0;
			reservationStore.writeArrayAtomic = function (file, value) {
				writes++;
				for (const name of ['recording', 'reserves']) {
					assert.throws(() => reservationStore.withLock(fixture.files[name], () => {}, { timeoutMs: 0 }),
						{ code: 'RESERVATION_LOCK_TIMEOUT' });
				}
				if (writes === 2) throw new Error('fixture write failure');
				return originalWrite(file, value);
			};
			await assert.rejects(cleaner.applyPlan(fixture.root, plan), /fixture write failure/);
			Object.entries(before).forEach(([name, value]) => {
				assert.deepStrictEqual(JSON.parse(fs.readFileSync(fixture.files[name], 'utf8')), JSON.parse(value));
			});
			assert.strictEqual(fs.existsSync(path.join(fixture.data, 'ledger-cleaner-backups')), false);
			const folders = require('../lib/recorded-folder-maintenance');
			fs.mkdirSync(path.join(fixture.recordings, 'normal'));
			reservationStore.writeArrayAtomic = function (file, value) {
				if (file === fixture.files.recorded) throw new Error('fixture folder write failure');
				return originalWrite(file, value);
			};
			const interrupted = await folders.run(fixture.root, { entries: [] });
			assert.strictEqual(interrupted.results.find(row => row.id === 'normal').status, 'recovery');
			assert.strictEqual(folders.pendingId(fixture.root), 'normal');
			assert.strictEqual(JSON.parse(fs.readFileSync(fixture.files.recorded, 'utf8'))[0].recorded, fixture.paths.normal);
			assert.strictEqual(fs.existsSync(fixture.paths.normal), true);
			reservationStore.writeArrayAtomic = originalWrite;
			const resumed = await folders.run(fixture.root, { entries: [] });
			assert.strictEqual(resumed.results.find(row => row.id === 'normal').status, 'complete');
			assert.strictEqual(resumed.results.find(row => row.id === 'normal').action, 'move');
			assert.strictEqual(folders.pendingId(fixture.root), null);
			assert.strictEqual(fs.existsSync(fixture.paths.normal), false);
			assert.strictEqual(JSON.parse(fs.readFileSync(fixture.files.recorded, 'utf8'))[0].recorded, path.join(fixture.recordings, 'normal', 'normal.m2ts'));

			const moved = reservationStore.readArray(fixture.files.recorded)[0];
			const source = moved.recorded, directory = path.dirname(source);
			const destination = path.join(directory, 'renamed.m2ts');
			const legacy = { recordingResult: { id: moved.id }, reserve: { channel: moved.channel, start: moved.start, seconds: moved.seconds } };
			writeJson(fixture.files.match, [legacy]);
			writeJson(path.join(fixture.root, 'config.json'), { recordedDir: fixture.recordings, seriesRenameFormat: 'renamed' });
			const entries = [{ id: moved.id, key: cleaner.canonicalKey(moved), episodes: [{ number: 1 }] }];
			const preview = await folders.evaluateRename(fixture.root, entries);
			assert.strictEqual(preview.results[0].status, 'ready');
			const matchWrites = t.mock.method(reservationStore, 'writeArrayAtomic');
			const { dev, ino } = fs.statSync(directory);
			const sync = fs.fsyncSync;
			let failAfterLink = true;
			const failSync = t.mock.method(fs, 'fsyncSync', fd => {
				const stat = fs.fstatSync(fd);
				if (stat.dev === dev && stat.ino === ino && fs.existsSync(destination) &&
				    (failAfterLink || !fs.existsSync(source))) throw new Error('fixture directory sync failure');
				return sync(fd);
			});
			try {
				assert.strictEqual((await folders.applyRename(fixture.root, preview)).results[0].status, 'recovery');
				await assert.rejects(folders.run(fixture.root, null), /directory sync failure/);
				assert.strictEqual(fs.existsSync(source), true);
				failAfterLink = false;
				await assert.rejects(folders.run(fixture.root, null), /directory sync failure/);
				assert.strictEqual(fs.existsSync(source), false);
				await assert.rejects(folders.run(fixture.root, null), /directory sync failure/);
				assert.strictEqual(folders.pendingId(fixture.root), moved.id);
			} finally { failSync.mock.restore(); }
			assert.strictEqual((await folders.run(fixture.root, null)).results[0].status, 'complete');
			assert.strictEqual(folders.pendingId(fixture.root), null);
			assert.strictEqual(reservationStore.readArray(fixture.files.recorded)[0].recorded, destination);
			assert.strictEqual(fs.readFileSync(destination, 'utf8'), 'fixture');
			assert.deepStrictEqual(reservationStore.readArray(fixture.files.match), [legacy]);
			assert.ok(matchWrites.mock.calls.every(call => call.arguments[0] !== fixture.files.match));
			matchWrites.mock.restore();

			const oldMatch = { recorded: destination, recording: { recordedId: moved.id },
				reserve: { ...legacy.reserve, channel: { id: 'other-channel' } } };
			writeJson(fixture.files.match, [oldMatch]);
			writeJson(path.join(fixture.root, 'config.json'), { recordedDir: fixture.recordings, seriesRenameFormat: '<id>' });
			const legacyPreview = await folders.evaluateRename(fixture.root, entries);
			assert.strictEqual(legacyPreview.results[0].status, 'ready');
			const unlink = fs.unlinkSync;
			const failUnlink = t.mock.method(fs, 'unlinkSync', filename => {
				if (filename === destination) throw new Error('fixture unlink failure');
				return unlink(filename);
			});
			try {
				assert.strictEqual((await folders.applyRename(fixture.root, legacyPreview)).results[0].status, 'recovery');
			} finally { failUnlink.mock.restore(); }
			const [saved] = reservationStore.readArray(fixture.files.match);
			assert.strictEqual(saved.recorded, undefined);
			writeJson(fixture.files.match, [saved, saved]);
			await assert.rejects(folders.run(fixture.root, null), /一意/);
			assert.strictEqual(fs.existsSync(destination), true);
			writeJson(fixture.files.match, [saved]);
			assert.strictEqual((await folders.run(fixture.root, null)).results[0].status, 'complete');
			assert.strictEqual(folders.pendingId(fixture.root), null);
			assert.strictEqual(fs.readFileSync(source, 'utf8'), 'fixture');
		} finally {
			reservationStore.writeArrayAtomic = originalWrite;
			fixture.close();
		}
	}
});

test('bulk series rename previews the whole library and applies only current eligible names', async function (t) {
	const fixture = createFixture();
	t.after(() => fixture.close());
	const { createJobs } = require('../lib/recorded-folder-jobs');
	const { createService } = require('../lib/recorded-folder-service');
	const oversized = fixture.programs[0];
	const eligible = program('short', path.join(fixture.recordings, 'short.m2ts'));
	const changed = program('changed', path.join(fixture.recordings, 'changed.m2ts'));
	const unchanged = program('same', path.join(fixture.recordings, '作品 #02「副題」 same.m2ts'));
	const missingUnchanged = program('absent', path.join(fixture.recordings, '作品 #02「副題」 absent.m2ts'));
	fs.writeFileSync(eligible.recorded, 'short fixture');
	fs.writeFileSync(changed.recorded, 'changed fixture');
	fs.writeFileSync(unchanged.recorded, 'unchanged fixture');
	const { dev, ino, size, mtimeMs } = fs.statSync(eligible.recorded);
	const savedTsAnalysis = { file: { path: eligible.recorded, dev, ino, size, mtimeMs }, result: { status: 'OK' } };
	eligible.savedTsAnalysis = savedTsAnalysis;
	const recordings = [oversized, eligible, changed, unchanged, missingUnchanged];
	writeJson(fixture.files.recorded, recordings);
	const matches = recordings.map(match);
	matches[1].savedTsAnalysis = savedTsAnalysis;
	writeJson(fixture.files.match, matches);
	writeJson(path.join(fixture.root, 'config.json'), {
		recordedDir: fixture.recordings, seriesRenameFormat: '<fulltitle3> <id>'
	});

	const entry = (value, subtitle) => ({
		id: value.id, key: cleaner.canonicalKey(value), title: '作品', episodes: [{ number: 2, subtitle }]
	});
	const candidates = [entry(oversized, '長'.repeat(100)), entry(eligible, '副題'), entry(changed, '旧副題'),
		entry(unchanged, '副題'), entry(missingUnchanged, '副題')];
	// Linked MP4s: one shares its name with a TS and follows it; one is named on its own.
	const mp4Path = name => path.join(fixture.recordings, name);
	fs.writeFileSync(mp4Path('short.mp4'), 'sibling mp4');
	fs.writeFileSync(mp4Path('other.mp4'), 'own mp4');
	// The TS it was named after is gone, so it is named on its own as well.
	fs.writeFileSync(mp4Path('absent.mp4'), 'mp4 of a removed TS');
	const libraryRow = (id, name, extra) => {
		const real = fs.realpathSync(mp4Path(name)), stat = fs.statSync(real);
		return { id, path: mp4Path(name), fingerprint: { path: real, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs },
			name: { base: path.basename(name, '.mp4') }, ...extra };
	};
	writeJson(path.join(fixture.data, 'library-mp4.json'), [libraryRow('mp4-a', 'short.mp4'),
		libraryRow('mp4-b', 'other.mp4', { program: { id: 'own' } }),
		libraryRow('mp4-c', 'absent.mp4', { program: { id: 'left' } })]);
	const mp4Candidates = [{ id: 'mp4-a', kind: 'mp4', key: 'ep:2', title: '作品', epgSubtitle: null, episodes: [{ number: 2, subtitle: '副題' }] },
		{ id: 'mp4-b', kind: 'mp4', key: 'ep:3', title: '作品', epgSubtitle: null, episodes: [{ number: 3, subtitle: '三' }] },
		{ id: 'mp4-c', kind: 'mp4', key: 'ep:4', title: '作品', epgSubtitle: null, episodes: [{ number: 4, subtitle: '四' }] }];
	let cleanerBusy = true;
	const operator = createJobs({ root: fixture.root, compact: true });
	const service = createService({
		root: fixture.root, getRenameCandidates: () => candidates, getMp4RenameCandidates: async id => id === null ? mp4Candidates : [],
		getSeriesDetail: id => ({ id, title: '作品', episodes: [{ key: 'ep:2', confirmed: true, number: 2,
			dictionarySubtitle: '副題', events: [{ key: cleaner.canonicalKey(eligible),
				recordings: [{ recordedId: eligible.id, current: true }] }] }] }),
		cleanerBusy: () => cleanerBusy, onChanged() {},
		operatorRequest: async input => input.action === 'state' ?
			{ version: 1, seriesRename: true, renameQueue: true, job: operator.get(), busy: operator.isBusy(),
				queued: operator.queued(), pending: operator.pending() } :
			input.action === 'rename-cancel' ? { version: 1, job: operator.cancel(input.jobId) } :
			{ version: 1, job: operator.enqueue(input.action, { requestId: input.requestId }) }
	});
	const blocked = await service.request({ action: 'rename-preview', scope: 'all' });
	assert.match(blocked.blocked, /台帳整理の処理中/);
	await assert.rejects(service.request({ action: 'rename-run', scope: 'all', token: blocked.token }), /台帳整理の処理中/);
	const missingMark = () => reservationStore.readArray(fixture.files.match)[4].fileMissing?.recordedId;
	assert.strictEqual(missingMark(), undefined, 'the ledger is left alone while the cleaner uses it');
	cleanerBusy = false;
	const single = await service.request({ action: 'rename-preview', seriesId: 'syobocal:1' });
	assert.deepStrictEqual(single.rows.map(row => row.before), ['short.m2ts']);
	const preview = await service.request({ action: 'rename-preview', scope: 'all' });
	assert.strictEqual(preview.count, 5);
	assert.deepStrictEqual(preview.rows.slice(5).map(row => [row.kind, row.after]),
		[['mp4', '作品 #02「副題」 short.mp4'], ['mp4', '作品 #03「三」 own.mp4'], ['mp4', '作品 #04「四」 left.mp4']]);
	assert.strictEqual(preview.rows[0].status, 'excluded');
	assert.match(preview.rows[0].reason, /255バイト/);
	assert.strictEqual(preview.rows[0].after, undefined);
	const expected = path.join(fixture.recordings, '作品 #02「副題」 short.m2ts');
	assert.strictEqual(preview.rows[1].status, 'ready');
	assert.strictEqual(preview.rows[1].after, path.basename(expected));
	assert.strictEqual(preview.rows[3].status, 'unchanged');
	assert.deepStrictEqual(preview.rows[4], {
		before: path.basename(missingUnchanged.recorded), after: undefined, status: 'missing', reason: '録画ファイルが見つからないため、行方不明にしました。'
	});
	assert.strictEqual(missingMark(), missingUnchanged.id);
	assert.strictEqual(fs.existsSync(expected), false);

	candidates[2] = entry(changed, '新副題');
	const started = await service.request({ action: 'rename-run', scope: 'all', token: preview.token });
	// Registered, not started: the Operator's post-processing starts it in turn.
	assert.strictEqual(started.job.status, 'queued');
	assert.strictEqual(fs.existsSync(expected), false);
	const registered = await service.request({ action: 'rename-preview', scope: 'all' });
	assert.strictEqual(registered.job.id, started.job.id);
	assert.match(registered.blocked, /登録済み/);
	await assert.rejects(service.request({ action: 'run' }), error => error.statusCode === 409);
	assert.strictEqual((await service.request({ action: 'rename-state', jobId: started.job.id })).busy, true);
	operator.startQueued();
	const completed = await waitForJob(operator, 5000);
	assert.strictEqual(completed.status, 'complete', completed.error?.message);
	const state = await service.request({ action: 'rename-state', jobId: started.job.id });
	assert.deepStrictEqual(state.result.map(row => row.status), ['excluded', 'complete', 'failed', 'unchanged', 'missing', 'complete', 'complete', 'complete']);
	assert.deepStrictEqual(reservationStore.readArray(path.join(fixture.data, 'library-mp4.json')).map(row => [row.id, path.basename(row.path), path.basename(row.fingerprint.path)]),
		[['mp4-a', '作品 #02「副題」 short.mp4', '作品 #02「副題」 short.mp4'], ['mp4-b', '作品 #03「三」 own.mp4', '作品 #03「三」 own.mp4'],
			['mp4-c', '作品 #04「四」 left.mp4', '作品 #04「四」 left.mp4']]);
	assert.strictEqual(fs.readFileSync(mp4Path('作品 #02「副題」 short.mp4'), 'utf8'), 'sibling mp4');
	assert.strictEqual(fs.existsSync(mp4Path('short.mp4')), false);
	assert.strictEqual(fs.readFileSync(oversized.recorded, 'utf8'), 'fixture');
	assert.strictEqual(fs.readFileSync(changed.recorded, 'utf8'), 'changed fixture');
	assert.strictEqual(fs.readFileSync(unchanged.recorded, 'utf8'), 'unchanged fixture');
	assert.strictEqual(fs.existsSync(eligible.recorded), false);
	assert.strictEqual(fs.readFileSync(expected, 'utf8'), 'short fixture');
	const recorded = reservationStore.readArray(fixture.files.recorded);
	assert.deepStrictEqual(recorded.map(row => row.recorded), [oversized.recorded, expected, changed.recorded,
		unchanged.recorded, missingUnchanged.recorded]);
	const updatedMatch = reservationStore.readArray(fixture.files.match)[1];
	assert.deepStrictEqual(recorded[1].savedTsAnalysis.file, { ...savedTsAnalysis.file, path: expected });
	assert.deepStrictEqual(updatedMatch.savedTsAnalysis, recorded[1].savedTsAnalysis);
	assert.deepStrictEqual(updatedMatch.recording, { recordedId: eligible.id });

	// The job keeps the ledgers it has read. A recording saved by the Operator between two renames must survive.
	const folders = require('../lib/recorded-folder-maintenance');
	const plan = await folders.evaluateRename(fixture.root, [entry(eligible, '改'), entry(changed, '改')]);
	const added = program('added', path.join(fixture.recordings, 'added.m2ts'));
	let turn = 0;
	const renamed = await folders.applyRename(fixture.root, plan, () => {}, () => {
		if (++turn === 2) reservationStore.updateArrayAtomic(fixture.files.recorded, rows => { rows.push(added); });
		return true;
	});
	assert.deepStrictEqual(renamed.results.map(row => row.status), ['complete', 'complete']);
	const after = reservationStore.readArray(fixture.files.recorded);
	assert.deepStrictEqual([after[1].recorded, after[2].recorded], renamed.results.map(row => row.newPath));
	assert.strictEqual(after.at(-1).id, added.id);

	// The cleanup registers the same renames without showing them.
	assert.deepStrictEqual(await service.renameAll(), { count: 2 });
	assert.strictEqual(operator.get().status, 'queued');
	await assert.rejects(service.renameAll(), /登録済み/);
});

test('organizing makes a folder per work only when turned on, and leaves the file when it cannot', async function () {
	const fixture = createFixture();
	try {
		const folders = require('../lib/recorded-folder-maintenance');
		const titles = { one: [1, '架空の旅'], again: [1, '架空の旅'], sequel: [2, '架空の旅 第2期'], blocked: [3, 'ふさがり'], unknown: null };
		const rows = Object.keys(titles).map(id => program(id, path.join(fixture.recordings, (titles[id]?.[1] || '未確定') + ' ' + id + '.m2ts')));
		rows.forEach(row => fs.writeFileSync(row.recorded, row.id));
		fs.writeFileSync(path.join(fixture.recordings, 'ふさがり'), 'a file, not a folder');
		writeJson(fixture.files.recorded, rows);
		writeJson(fixture.files.match, rows.map(match));
		const run = () => folders.run(fixture.root, { entries: Object.entries(titles).filter(([, work]) => work).map(([id, work]) => [id, ...work]) });
		const places = () => Object.fromEntries(JSON.parse(fs.readFileSync(fixture.files.recorded, 'utf8')).map(row => {
			assert.strictEqual(fs.readFileSync(row.recorded, 'utf8'), row.id);
			return [row.id, path.relative(fixture.recordings, path.dirname(row.recorded))];
		}));
		writeJson(path.join(fixture.root, 'config.json'), { recordedDir: fixture.recordings });
		await run();
		assert.deepStrictEqual(places(), { one: '', again: '', sequel: '', blocked: '', unknown: '' });
		writeJson(path.join(fixture.root, 'config.json'), { recordedDir: fixture.recordings, recordedFolderCreateEnabled: true });
		await run();
		assert.deepStrictEqual(places(), { one: '架空の旅', again: '架空の旅', sequel: '架空の旅 第2期', blocked: '', unknown: '' });
		assert.strictEqual(folders.pendingId(fixture.root), null);
	} finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('worker jobs keep cleanup and one-click folder organization single-flight across a closed modal', async function () {
	const fixture = createFixture();
	try {
		let renames = 0;
		const jobs = cleanerJobs.createLedgerCleanerJobs({ rootDir: fixture.root, rename: async () => ({ count: ++renames }) });
		const scan = jobs.start({ normalizeLocations: true, missingPolicy: 'remove-history', selectedIds: null });
		assert.strictEqual(scan.type, 'scan');
		assert.throws(() => jobs.start({}), error => error.statusCode === 409);
		const preview = await waitForJob(jobs, 5000);
		assert.strictEqual(preview.status, 'complete');
		const apply = jobs.apply(preview.id);
		assert.strictEqual(apply.type, 'apply');
		assert.strictEqual(apply.previewId, preview.id);
		assert.throws(() => jobs.apply(preview.id), error => error.statusCode === 409);
		const completed = await waitForJob(jobs, 5000);
		assert.strictEqual(completed.status, 'complete');
		assert.strictEqual(completed.result.counts.recordedRemoved, 1);
		// One request does the whole cleanup: history is removed, and files renamed, only when asked for.
		const reset = () => {
			const skipped = Object.assign(match(program('skipped', null)), { status: 'SKIPPED_ONLY', recording: null });
			writeJson(fixture.files.recorded, fixture.programs);
			writeJson(fixture.files.match, [...fixture.programs.map(match), skipped]);
		};
		const tidy = async options => {
			reset();
			jobs.tidy(options);
			const job = await waitForJob(jobs, 5000);
			assert.strictEqual(job.status, 'complete', job.error?.message);
			assert.strictEqual(job.tidy.done, true);
			const rows = reservationStore.readArray(fixture.files.recorded);
			assert.strictEqual(rows.find(row => row.id === 'relocated').recorded, fixture.paths.relocatedNew);
			return { marked: job.tidy.counts.fileMissing, missing: rows.some(row => row.id === 'missing'), skipped: job.tidy.counts.skippedHistoryRemoved };
		};
		assert.deepStrictEqual(await tidy({}), { marked: 1, missing: true, skipped: 0 });
		assert.deepStrictEqual(await tidy({ removeSkipped: true }), { marked: 1, missing: true, skipped: 1 });
		assert.strictEqual(renames, 0);
		assert.deepStrictEqual(await tidy({ removeMissing: true, rename: true }), { marked: 0, missing: false, skipped: 0 });
		await new Promise(setImmediate);
		assert.deepStrictEqual(jobs.get().tidy.rename, { status: 'registered', count: 1 });

		const folders = createFixture();
		try {
			const { createJobs } = require('../lib/recorded-folder-jobs');
			const { createService } = require('../lib/recorded-folder-service');
			const folderMaintenance = require('../lib/recorded-folder-maintenance');
			const stablePath = path.join(folders.recordings, 'moved', 'normal-keep.m2ts');
			fs.writeFileSync(stablePath, 'stable fixture');
			const stable = program('stable', stablePath);
			const collision = program('collision', path.join(folders.recordings, 'collision.m2ts'));
			fs.writeFileSync(collision.recorded, 'source fixture');
			fs.mkdirSync(path.join(folders.recordings, 'collision'));
			fs.writeFileSync(path.join(folders.recordings, 'collision', 'collision.m2ts'), 'existing fixture');
			const rows = folders.programs.concat(stable, collision);
			writeJson(folders.files.recorded, rows);
			writeJson(folders.files.match, rows.map(match));
			const beforeHistory = fs.readFileSync(folders.files.reserves2, 'utf8');
			writeJson(path.join(folders.root, 'config.json'), { recordedDir: folders.recordings,
				recordedDirs: [{ id: 'unrelated', path: path.join(folders.root, 'unrelated-not-mounted') }] });
			const operator = createJobs({ root: folders.root, compact: true });
			const service = createService({ root: folders.root, getSeries: () => ({ generation: 'fixture', entries: [] }),
				cleanerBusy: () => false, onChanged() {},
				operatorRequest: async input => input.action === 'state' ?
					{ version: 1, organizeQueue: true, job: operator.get(), busy: operator.isBusy(), queued: operator.queued(), pending: operator.pending() } :
					{ version: 1, job: operator.enqueue(input.action, { requestId: input.requestId }) }
			});
			// A folder created after the dialog/service opens must be used by the single action.
			fs.mkdirSync(path.join(folders.recordings, 'normal'));
			// Organizing waits in the post-processing queue; a second request is refused while it waits.
			const queued = await service.request({ action: 'run' });
			assert.strictEqual(queued.job.action, 'run');
			assert.strictEqual(queued.job.status, 'queued');
			await assert.rejects(service.request({ action: 'run' }), error => error.statusCode === 409);
			operator.startQueued();
			const organized = await waitForJob(operator, 5000);
			assert.strictEqual(organized.status, 'complete', organized.error?.message);
			const state = await service.request({ action: 'state' });
			assert.strictEqual(state.busy, false);
			assert.strictEqual(state.result.results.filter(row => row.status === 'complete' && row.action === 'move').length, 1);
			assert.strictEqual(state.result.results.filter(row => row.status === 'complete' && row.action === 'repair').length, 1);
			assert.strictEqual(state.result.results.filter(row => ['failed', 'unapplied', 'recovery', 'unmatched'].includes(row.status)).length, 3);
			assert.strictEqual(state.result.results.find(row => row.id === 'stable').status, 'unchanged');
			assert.strictEqual(state.result.results.find(row => row.id === 'active').status, 'excluded');
			const updated = JSON.parse(fs.readFileSync(folders.files.recorded, 'utf8'));
			assert.strictEqual(updated.length, rows.length);
			assert.strictEqual(updated.find(row => row.id === 'normal').recorded, path.join(folders.recordings, 'normal', 'normal.m2ts'));
			assert.strictEqual(updated.find(row => row.id === 'relocated').recorded, folders.paths.relocatedNew);
			assert.strictEqual(updated.find(row => row.id === 'stable').recorded, stablePath);
			assert.strictEqual(fs.existsSync(folders.paths.normal), false);
			assert.strictEqual(fs.readFileSync(stablePath, 'utf8'), 'stable fixture');
			assert.strictEqual(fs.readFileSync(path.join(folders.recordings, 'collision', 'collision.m2ts'), 'utf8'), 'existing fixture');
			assert.strictEqual(fs.readFileSync(folders.files.reserves2, 'utf8'), beforeHistory);
			assert.strictEqual(fs.readFileSync(path.join(folders.data, 'csv', 'recording-history_2026-10.csv'), 'utf8'), 'sentinel');
			const progress = [];
			const again = await folderMaintenance.run(folders.root, { generation: 'fixture', entries: [] }, value => progress.push(value));
			assert.strictEqual(again.results.filter(row => row.status === 'complete').length, 0);
			assert.strictEqual(progress.filter(value => value.phase === '所在確認').length, 6);
		} finally { folders.close(); }

	} finally {
		fixture.close();
	}
});

test('one record is removed with its history, but never while its file is there', async () => {
	const fixture = createFixture();
	try {
		const ids = name => JSON.parse(fs.readFileSync(fixture.files[name], 'utf8'))
			.map(item => item.recording ? item.recording.recordedId : item.id);
		const refused = (target, code) => assert.rejects(cleaner.removeRecord(fixture.root, target), error => error.code === code);
		assert.strictEqual(cleaner.inspectRecord(fixture.root, { id: 'missing' }).file, 'absent');
		await refused({ id: 'normal', file: 'absent' }, 'recorded-file-present');
		await refused({ id: 'active', file: 'absent' }, 'record-in-use');
		await refused({ id: 'missing', file: 'unknown' }, 'record-changed');
		await cleaner.removeRecord(fixture.root, { id: 'missing', file: 'absent' });
		for (const name of ['recorded', 'reserves2', 'match']) {
			assert.deepStrictEqual(ids(name), ['normal', 'relocated', 'ambiguous', 'active'], name);
		}
		// History left after the file was deleted.
		writeJson(fixture.files.recorded, fixture.programs.filter(item => item.id !== 'normal'));
		writeJson(fixture.files.match, fixture.programs.map(match).map(item => item.recording.recordedId === 'normal'
			? { ...item, deletion: { deletedAt: 1, reason: 'manual' } } : item));
		await cleaner.removeRecord(fixture.root, { id: 'normal', file: 'none' });
		assert.ok(!ids('match').includes('normal') && !ids('reserves2').includes('normal'));
		// A destination that cannot be read is told apart from a missing file, and can still be confirmed.
		writeJson(path.join(fixture.root, 'config.json'), { recordedDir: path.join(fixture.root, 'unplugged') });
		assert.strictEqual(cleaner.inspectRecord(fixture.root, { id: 'relocated' }).file, 'unknown');
		await cleaner.removeRecord(fixture.root, { id: 'relocated', file: 'unknown' });
		assert.ok(!ids('recorded').includes('relocated'));
		assert.ok(fs.existsSync(fixture.paths.normal) && fs.existsSync(fixture.paths.relocatedNew));
	} finally {
		fixture.close();
	}
});
