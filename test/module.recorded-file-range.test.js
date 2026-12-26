'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Readable, Writable } = require('node:stream');
const { finished } = require('node:stream/promises');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const matchDetailResolver = require('../lib/match-detail-resolver');
const matchDeletionHistory = require('../lib/match-deletion-history');
const recordedThumbnail = require('../lib/recorded-thumbnail');
const reservationStore = require('../lib/reservation-store');

const script = fs.readFileSync(path.join(__dirname, '../api/script-recorded-program-file.vm.js'), 'utf8');
const recordedProgramScript = fs.readFileSync(path.join(__dirname, '../api/script-recorded-program.vm.js'), 'utf8');
const bytes = Buffer.alloc(1049600);
for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;

async function requestFile(range, options = {}) {
	const body = options.body || bytes;
	const chunks = [];
	const headers = {};
	let status;
	const response = new Writable({ write(chunk, _encoding, next) { chunks.push(chunk); next(); } });
	response.setHeader = (name, value) => { headers[name.toLowerCase()] = String(value); };
	response.head = value => { status = value; };
	response.error = value => { status = value; response.end(); };
	const program = { id: 'fixture', recorded: '/架空 番組(1).ts', start: 1760194800000, end: 1760196600000, seconds: 1800, channel: { id: 'channel-a' } };
	const matchItems = options.match || [{ key: 'channel-a|1760194800000|1800', recordingResult: program }];
	const context = {
		request: { method: 'GET', type: 'm2ts', param: { id: 'fixture' }, headers: { range, ...options.headers } },
		response,
		path,
		data: { recorded: options.fallback ? [] : [program], reserves: [], schedule: [], status: { feature: { filer: true } } },
		define: { MATCH_DATA_FILE: '/match.json', RESERVES2_DATA_FILE: '/reserves2.json' },
		chinachu: { getProgramById: () => options.fallback ? null : program },
		matchDetailResolver,
		fs: {
			existsSync: filename => filename === '/match.json' || options.exists !== false,
			readFileSync: filename => filename === '/reserves2.json' ? JSON.stringify(options.reserves2 || []) : JSON.stringify(matchItems),
			statSync: () => ({ size: body.length }),
			createReadStream: (_filename, { start, end }) => Readable.from([body.subarray(start, end + 1)])
		}
	};
	vm.runInNewContext(script, context);
	await finished(response);
	return { status, headers, body: Buffer.concat(chunks) };
}


async function requestChase(range, options = {}) {
	const body = options.body || bytes;
	const chunks = [], headers = {};
	let status, closed = 0;
	const program = { id: 'fixture', start: 1760194800000, operatorRecordingStart: 1760194790000,
		recorded: '/growing.ts', channel: { id: 'channel-a' } };
	const saved = { ...program, recorded: '/series/final.ts', operatorRecordingEnd: 1760196600000 };
	const response = new Writable({ write(chunk, _encoding, next) { chunks.push(chunk); next(); } });
	response.setHeader = (name, value) => { headers[name.toLowerCase()] = String(value); };
	response.head = value => { status = value; };
	response.error = value => { status = value; response.end(); };
	const recording = options.complete ? [] : [{ ...program, _operatorFilenameFinalTarget: '/series/final.ts' }];
	const context = {
		request: { method: 'GET', type: options.type || 'm2ts', param: { id: 'fixture' }, headers: { range }, query: options.query || {} },
		response, Buffer, Date,
		data: { status: { feature: { filer: true, streamer: true } } },
		define: { RECORDING_DATA_FILE: '/recording.json', RECORDED_DATA_FILE: '/recorded.json' },
		fs: {
			readFileSync(filename) {
				if (options.invalidLedger) return '{';
				return JSON.stringify(filename === '/recording.json' ? recording : options.complete ? [saved] : []);
			},
			openSync(filename) {
				if (filename !== (options.moved || options.complete ? '/series/final.ts' : '/growing.ts'))
					throw Object.assign(new Error('moved'), { code: 'ENOENT' });
				return 7;
			},
			fstatSync: () => ({ size: body.length, dev: 1, ino: options.replaced ? 22 : 11, birthtimeMs: 10, isFile: () => true }),
			closeSync() { closed++; },
			createReadStream(_filename, { fd, start, end }) {
				assert.equal(fd, 7);
				return Readable.from([body.subarray(start, end + 1)]);
			}
		}
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../api/script-recording-program-chase.vm.js'), 'utf8'), context);
	await finished(response);
	return { status, headers, body: Buffer.concat(chunks), closed };
}

async function deleteRecorded(targetScript, fileExists, options = {}) {
	const recordedPath = '/fixture.m2ts';
	const matchPath = '/match.json';
	const recordedPathJson = '/recorded.json';
	const recordingPathJson = '/recording.json';
	const thumbnailDir = '/thumbnails';
	const thumbnailPath = '/thumbnails/fixture.jpg';
	const program = { id: 'fixture', recorded: recordedPath, start: 1760194800000, end: 1760196600000, seconds: 1800, channel: { id: 'channel-a' } };
	const match = options.match || [{
		key: 'channel-a|1760194800000|1800',
		program: { id: 'fixture', recorded: recordedPath },
		recordingResult: { id: 'fixture', recorded: recordedPath, snapshot: { id: 'fixture', recorded: recordedPath } }
	}];
	const writes = options.trace && options.trace.writes || {};
	const unlinked = options.trace && options.trace.unlinked || [];
	const thumbnailRequests = options.trace && options.trace.thumbnailRequests || [];
	let currentMatch = JSON.parse(JSON.stringify(match));
	let status;
	let responseBody = null;
	const response = {
		setHeader() {},
		head(value) { status = value; },
		end(value) { responseBody = value ? JSON.parse(value) : null; },
		error(value) { status = value; }
	};
	const context = {
		request: { method: 'DELETE', type: 'json', param: { id: 'fixture' }, headers: {} },
		response,
		data: { recorded: [program], recording: options.recording || [], reserves: [], schedule: [], status: { feature: { filer: true } } },
		define: {
			MATCH_DATA_FILE: matchPath,
			RECORDED_DATA_FILE: recordedPathJson,
			RECORDING_DATA_FILE: recordingPathJson,
			RESERVES2_DATA_FILE: '/reserves2.json',
			RECORDED_THUMBNAIL_DIR: thumbnailDir,
			RECORDED_THUMBNAIL_SOCKET: '/recorded-thumbnail.sock'
		},
		chinachu: { getProgramById: () => program },
		config: {},
		storageHealth: {
			findDestination: () => ({ id: null }),
			getDestinations: () => [{ id: null, path: '/' }]
		},
		path,
		matchDetailResolver,
		matchDeletionHistory,
		recordedThumbnail,
		notifyRecordedDeletion(phase) { options.trace?.phases?.push(phase); },
		recordedFolderJobs: { pendingId: () => null },
		storageRefreshIpc: { request(_connection, payload) { thumbnailRequests.push(payload); return Promise.resolve({}); } },
		reservationStore: {
			async withRecordedDeletionLocks(recorded, match, callback, onWait) {
				assert.equal(recorded, recordedPathJson);
				assert.equal(match, matchPath);
				if (options.lockTimeout) throw Object.assign(new Error('fixture lock timeout'), { code: 'RESERVATION_LOCK_TIMEOUT' });
				if (options.lockDirectory) {
					return reservationStore.withRecordedDeletionLocks(
						path.join(options.lockDirectory, path.basename(recorded)),
						path.join(options.lockDirectory, path.basename(match)), callback, onWait);
				}
				callback();
			},
			readArray(filename) {
				if (filename === recordingPathJson) return options.recording || [];
				return filename === recordedPathJson ? [JSON.parse(JSON.stringify(program))] : JSON.parse(JSON.stringify(currentMatch));
			},
			writeArrayAtomic(filename, value) {
				if (filename === matchPath && (options.saveFailure || options.matchSaveFailure)) throw new Error('fixture match save failed');
				if (filename === recordedPathJson && options.recordedSaveFailure) throw new Error('fixture recorded save failed');
				const saved = JSON.parse(JSON.stringify(value));
				if (filename === matchPath) currentMatch = saved;
				writes[filename] = saved;
			}
		},
		util: { log() {} },
		fs: {
			existsSync(filename) {
				return filename === matchPath || filename === recordedPathJson ||
					(filename === recordedPath && fileExists) || (filename === thumbnailPath && options.thumbnail === true);
			},
			readFileSync(filename) {
				if (filename === matchPath) return JSON.stringify(match);
				if (filename === '/reserves2.json') return '[]';
				throw new Error('unexpected read: ' + filename);
			},
			statSync() { return { isFile() { return true; } }; },
			unlinkSync(filename) {
				if (filename === thumbnailPath && options.thumbnail !== true) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
				unlinked.push(filename);
				if (filename === recordedPath && options.unlinkFailure) throw new Error('fixture unlink failed');
				if (filename === thumbnailPath && options.thumbnailFailure) throw Object.assign(new Error('fixture thumbnail unlink failed'), { code: 'EACCES' });
			}
		}
	};
	await vm.runInNewContext(targetScript, context);
	return { status, body: responseBody, writes, unlinked, thumbnailRequests };
}

function requestRecordedDetail(options = {}) {
	const recordedPath = '/fixture.m2ts';
	const start = 1760194800000;
	const matchPath = '/match.json';
	const reserves2Path = '/reserves2.json';
	const direct = { id: 'fixture', fullTitle: 'Recorded detail', recorded: recordedPath };
	const match = options.match || [{
		schemaVersion: 2,
		key: `channel-a|${start}|1800`,
		status: 'RECORDED',
		start,
		end: start + 1800000,
		fullTitle: 'Minimal match title',
		recording: { recordedId: 'fixture', path: recordedPath },
		deletion: null
	}];
	let status;
	let body;
	const context = {
		request: { method: 'GET', param: { id: 'fixture' } },
		response: {
			head(value) { status = value; },
			end(value) { body = value; },
			error(value) { status = value; }
		},
		data: { recorded: options.direct === false ? [] : [direct], reserves: [], schedule: [], status: { feature: {} } },
		define: { MATCH_DATA_FILE: matchPath, RESERVES2_DATA_FILE: reserves2Path },
		matchDetailResolver,
		matchDeletionHistory,
		reservationStore: {},
		util: { log() {} },
		fs: {
			existsSync(filename) { return filename === matchPath || filename === reserves2Path || filename === recordedPath && options.fileExists !== false; },
			readFileSync(filename) {
				if (filename === matchPath) return JSON.stringify(match);
				if (filename === reserves2Path) return JSON.stringify(options.reserves2 || []);
				throw new Error('unexpected read: ' + filename);
			}
		}
	};
	vm.runInNewContext(recordedProgramScript, context);
	return { status, body: body ? JSON.parse(body) : null };
}

it('serves whole files and single byte ranges', async () => {
	// Raw recorded download returns exact single-range bytes including suffix and clamped bounds.
	{
		const pinned = { identity: '1:11:10', recordingStart: '1760194790000' };
		const initial = await requestChase('bytes=0-999', { query: pinned });
		assert.equal(initial.status, 206);
		assert.deepEqual(initial.body, bytes.subarray(0, 1000));
		const grown = await requestChase('bytes=1000-', { query: pinned });
		assert.deepEqual(grown.body, bytes.subarray(1000));
		const moved = await requestChase('bytes=1000-', { query: pinned, moved: true });
		assert.deepEqual(moved.body, grown.body);
		const final = await requestChase('bytes=1000-', { query: pinned, complete: true });
		assert.deepEqual(final.body, grown.body);
		const suffix = await requestChase('bytes=-1000', { query: pinned });
		assert.deepEqual(suffix.body, bytes.subarray(bytes.length - 1000));
		const bounded = await requestChase('bytes=0-', { body: Buffer.alloc(5 * 1024 * 1024) });
		assert.equal(bounded.body.length, 4 * 1024 * 1024);

		for (const [range, start, end] of [
			['bytes=0-999', 0, 999], ['bytes=1000-', 1000, bytes.length - 1],
			['bytes=-1048576', 1024, bytes.length - 1], ['bytes=0-0', 0, 0],
			['bytes=1049599-', bytes.length - 1, bytes.length - 1],
			['bytes=1000-9999999', 1000, bytes.length - 1],
			['bytes=-9999999', 0, bytes.length - 1]
		]) {
			const result = await requestFile(range);
			assert.equal(result.status, 206, range);
			assert.equal(result.headers['accept-ranges'], 'bytes');
			assert.equal(result.headers['content-range'], `bytes ${start}-${end}/${bytes.length}`);
			assert.equal(result.headers['content-length'], String(end - start + 1));
			assert.deepEqual(result.body, bytes.subarray(start, end + 1));
		}
	}
	// Unsatisfiable byte ranges return 416 with file size and no body.
	{
		const tail = await requestChase(`bytes=${bytes.length}-`);
		assert.equal(tail.status, 416);
		assert.equal(tail.headers['content-range'], `bytes */${bytes.length}`);
		for (const complete of [false, true]) {
			const metadata = await requestChase(undefined, { type: 'json', complete });
			assert.equal(metadata.status, 200);
			assert.equal(metadata.closed, 1);
			const state = JSON.parse(metadata.body);
			assert.equal(state.complete, complete);
			assert.equal(state.size, bytes.length);
			assert.equal(state.identity, '1:11:10');
			assert.equal(metadata.body.includes('/growing'), false);
			assert.equal(metadata.body.includes('/series'), false);
		}
		assert.equal((await requestChase('bytes=0-', { body: Buffer.alloc(0) })).status, 416);

		for (const range of ['bytes=1049600-', 'bytes=20-10', 'bytes=-0', 'bytes=999999999999999999999-']) {
			const result = await requestFile(range);
			assert.equal(result.status, 416, range);
			assert.equal(result.headers['content-range'], `bytes */${bytes.length}`);
			assert.equal(result.headers['content-length'], '0');
			assert.equal(result.body.length, 0);
		}
		const empty = await requestFile('bytes=0-', { body: Buffer.alloc(0) });
		assert.equal(empty.status, 416);
		assert.equal(empty.headers['content-range'], 'bytes */0');
	}
	// Normal downloads and ignored Range forms preserve attachment and file contents.
	{
		assert.equal((await requestChase('bytes=0-', { invalidLedger: true })).status, 503);
		assert.equal((await requestChase('bytes=0-', { query: { recordingStart: '999' } })).status, 409);
		assert.equal((await requestChase('bytes=0-', { query: { programStart: '999' } })).status, 409);
		assert.equal((await requestChase('bytes=0-', { query: { identity: '1:11:10' }, replaced: true })).status, 409);
		assert.equal((await requestChase('bytes=0-1,4-5')).status, 400);

		for (const range of [undefined, 'bytes=0-1,4-5', 'bytes=oops', 'items=0-1', 'bytes=-']) {
			const result = await requestFile(range);
			assert.equal(result.status, 200);
			assert.equal(result.headers['content-range'], undefined);
			// The file's own name for saving, with the ID name for clients that read only filename.
			assert.equal(result.headers['content-disposition'],
				"attachment; filename=\"fixture.m2ts\"; filename*=UTF-8''%E6%9E%B6%E7%A9%BA%20%E7%95%AA%E7%B5%84%281%29.ts");
			assert.deepEqual(result.body, bytes);
		}
		assert.equal((await requestFile('bytes=0-1', { headers: { 'if-range': '"unknown"' } })).status, 200);
		assert.equal((await requestFile('bytes=0-999', { fallback: true })).status, 404);
		const empty = await requestFile(undefined, { body: Buffer.alloc(0) });
		assert.equal(empty.status, 200);
		assert.equal(empty.headers['content-length'], '0');
		assert.equal((await requestFile('bytes=0-999', { exists: false })).status, 410);
	}
});

it('resolves recorded detail from recorded but does not recover file paths from match', async () => {
	const direct = requestRecordedDetail();
	assert.equal(direct.status, 200);
	assert.equal(direct.body.fullTitle, 'Recorded detail');
	assert.equal(direct.body._recordedSource, 'recorded');

	const start = 1760194800000;
	const reserve = {
		id: 'reserve-fixture',
		start,
		end: start + 1800000,
		seconds: 1800,
		fullTitle: 'Reserve detail',
		channel: { id: 'channel-a', name: 'Channel A', type: 'GR' }
	};
	const fallback = requestRecordedDetail({ direct: false, reserves2: [reserve] });
	assert.equal(fallback.status, 404);

	const minimal = requestRecordedDetail({ direct: false });
	assert.equal(minimal.status, 404);

	const v2File = await requestFile('bytes=0-999', {
		fallback: true,
		match: [{
			schemaVersion: 2, key: `channel-a|${start}|1800`, status: 'RECORDED',
			start, end: start + 1800000, recording: { recordedId: 'fixture', path: '/fixture.m2ts' }, deletion: null
		}]
	});
	assert.equal(v2File.status, 404);
});

it('manual DELETE updates only the matching history', async t => {
	// Manual DELETE records its reason only when it actually removes the recording file.
	{
		const lockDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'recorded-delete-locks-'));
		t.after(() => fs.rmdirSync(lockDirectory));
		for (const targetScript of [script, recordedProgramScript]) {
			const trace = { writes: {}, unlinked: [], phases: [] };
			const matchLock = reservationStore.acquire(path.join(lockDirectory, 'match.json'));
			const deletion = deleteRecorded(targetScript, true, { lockDirectory, trace });
			let deleted;
			try {
				await new Promise(resolve => setImmediate(resolve));
				assert.deepEqual(trace.unlinked, []);
				assert.deepEqual(trace.writes, {});
				if (targetScript === recordedProgramScript) assert.deepEqual(trace.phases, ['lock-waiting']);
				// A recording can finish while deletion waits for Matching.
				reservationStore.acquire(path.join(lockDirectory, 'recorded.json'), { timeoutMs: 0 }).release();
			} finally {
				matchLock.release();
				deleted = await deletion;
			}
			assert.equal(deleted.status, 200);
			if (targetScript === recordedProgramScript) assert.deepEqual(trace.phases, ['lock-waiting', 'deleting']);
			assert.deepEqual(deleted.unlinked, ['/fixture.m2ts']);
			const item = deleted.writes['/match.json'][0];
			for (const value of [item.recordingResult, item.recordingResult.snapshot, item.program]) {
				assert.equal(value.fileExists, false);
				assert.equal(value.cleanupState, 'deleted');
				assert.equal(value.cleanupReason, 'manual');
				assert.ok(value.deletedAt > 0);
			}

			const historyOnly = await deleteRecorded(targetScript, false);
			assert.equal(historyOnly.status, 410);
			assert.deepEqual(historyOnly.unlinked, []);
			assert.equal(historyOnly.writes['/match.json'], undefined);
			assert.equal(historyOnly.body.code, 'recorded-file-missing');
		}
	}
	// Manual DELETE updates only the matching v2 entry and preserves recorded history fields.
	{
		const start = 1760194800000;
		const target = {
			schemaVersion: 2,
			key: `channel-a|${start}|1800`,
			status: 'RECORDED',
			start,
			end: start + 1800000,
			fullTitle: 'Target',
			recording: { recordedId: 'fixture', path: '/fixture.m2ts' },
			deletion: null
		};
		const other = {
			schemaVersion: 2,
			key: `channel-b|${start}|1800`,
			status: 'RECORDED',
			start,
			end: start + 1800000,
			fullTitle: 'Other',
			recording: { recordedId: 'fixture', path: '/other.m2ts' },
			deletion: null
		};

		for (const targetScript of [script, recordedProgramScript]) {
			const deleted = await deleteRecorded(targetScript, true, { match: [target, other] });
			assert.equal(deleted.status, 200);
			const items = deleted.writes['/match.json'];
			assert.equal(items[0].status, 'RECORDED');
			assert.deepEqual(items[0].recording, { recordedId: 'fixture' });
			assert.equal(items[0].deletion.reason, 'manual');
			assert.ok(items[0].deletion.deletedAt > 0);
				assert.equal(items[0].program, undefined);
				assert.equal(items[0].recordingResult, undefined);
				assert.equal(items[1].deletion, null);
				if (targetScript === recordedProgramScript) {
					assert.deepEqual(deleted.body.storageRefresh, { targetKnown: true, storageId: null });
				}
			}
	}
});

it('reports what failed after a DELETE, whether or not the file is gone', async () => {
	// Reports unlink and match-save failures according to whether the file was removed.
	{
		for (const targetScript of [script, recordedProgramScript]) {
			for (const [failure, fileDeleted] of [['unlinkFailure', false], ['saveFailure', true]]) {
				const failed = await deleteRecorded(targetScript, true, { [failure]: true });
				assert.equal(failed.status, 500, failure);
				assert.equal(failed.body.fileDeleted, fileDeleted, failure);
				assert.deepEqual(failed.unlinked, ['/fixture.m2ts']);
				assert.equal(failed.writes['/match.json'], undefined, failure);
				if (fileDeleted) {
					assert.equal(failed.body.status, 'partial');
					assert.equal(failed.body.matchUpdated, false);
					assert.equal(failed.body.recordedUpdated, false);
				} else {
					assert.equal(failed.body.code, 'file-delete-failed');
				}
			}
		}
	}
	// Reports recorded ledger failure independently and retains thumbnails after file deletion.
	{
		for (const targetScript of [script, recordedProgramScript]) {
			const ledgerFailed = await deleteRecorded(targetScript, true, { recordedSaveFailure: true });
			assert.equal(ledgerFailed.status, 500);
			assert.equal(ledgerFailed.body.status, 'partial');
			assert.equal(ledgerFailed.body.fileDeleted, true);
			assert.equal(ledgerFailed.body.matchUpdated, true);
			assert.equal(ledgerFailed.body.recordedUpdated, false);

				const thumbnailRetained = await deleteRecorded(targetScript, true, { thumbnail: true, thumbnailFailure: true });
				assert.equal(thumbnailRetained.status, 200);
				assert.equal(thumbnailRetained.body.status, 'complete');
				assert.equal(thumbnailRetained.body.thumbnail.status, 'retained');
				assert.deepEqual(thumbnailRetained.unlinked, ['/fixture.m2ts']);
				assert.equal(thumbnailRetained.thumbnailRequests.length, 1);
				assert.equal(thumbnailRetained.thumbnailRequests[0].id, 'fixture');
				assert.equal(thumbnailRetained.thumbnailRequests[0].action, 'cancel');
		}
	}
});

it('rejects missing, ambiguous, active and locked targets before deleting the file', async () => {
	const entry = {
		key: 'channel-a|1760194800000|1800', program: { id: 'fixture', recorded: '/fixture.m2ts' },
		recordingResult: { id: 'fixture', recorded: '/fixture.m2ts' }
	};
	const unrelated = { schemaVersion: 2, key: 'channel-other|1760194800000|1800', status: 'RECORDED',
		start: 1760194800000, end: 1760196600000,
		recording: { recordedId: 'other' }, deletion: null };
	const cases = [
		[{ match: [unrelated] }, 409, 'target-not-found'],
		[{ match: [entry, { ...entry }] }, 409, 'ambiguous-target'],
		[{ recording: [{ id: 'fixture', recorded: '/fixture.m2ts' }] }, 409, 'recording-active'],
		[{ lockTimeout: true }, 503, 'RESERVATION_LOCK_TIMEOUT']
	];
	for (const targetScript of [script, recordedProgramScript]) {
		for (const [options, status, code] of cases) {
			const result = await deleteRecorded(targetScript, true, options);
			assert.equal(result.status, status, code);
			assert.equal(result.body.code, code);
			assert.deepEqual(result.unlinked, [], code);
			assert.deepEqual(result.writes, {}, code);
			if (options.lockTimeout) assert.equal(result.body.status, 'failed');
		}
	}
});
