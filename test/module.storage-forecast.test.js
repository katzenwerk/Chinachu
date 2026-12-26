'use strict';

const test = require('node:test');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('node:assert/strict');
const { createRateReader, describeForecast, forecastShortage, isSoon, planRoom } = require('../lib/storage-forecast');
const { parseMountInfo } = require('../lib/storage-health');

const HOUR = 3600 * 1000, GB = 1e9;
const now = Date.UTC(2027, 0, 1, 0, 0);
const config = { recordedDir: '/mnt/a/tv', recordedDirs: [{ id: 'same', path: '/mnt/a/other' }, { id: 'b', path: '/mnt/b/tv' }] };
const mountInfo = { mounts: parseMountInfo('1 0 8:1 / /mnt/a rw - ext4 /dev/sda rw\n2 0 8:2 / /mnt/b rw - ext4 /dev/sdb rw') };
const channel = { id: 'c1', type: 'BS' };
// 10 GB an hour, one hour a day for 28 days.
const recorded = Array.from({ length: 28 }, (_, index) => ({ id: 'r' + index, channel, start: now - (index + 1) * 24 * HOUR + 1,
	recorded: '/mnt/a/tv/' + index + '.ts', recordedDurationSeconds: 3600, savedTsAnalysis: { file: { size: 10 * GB } } }));
const reserve = (id, hours, extra) => ({ id, channel, start: now + hours * HOUR, end: now + (hours + 1) * HOUR, ...extra });
const run = (availableBytes, reserves) => forecastShortage({ group: { filesystemId: '8:1', roots: ['/mnt/a/tv'], availableBytes },
	config, reserves, recorded, limitBytes: 5 * GB, now, mountInfo });

test('the shortage date comes from reservations, then from the recent pace', () => {
	// The shortage is found in the reservations of the same disk.
	{
		const reserves = [reserve('1', 1), reserve('2', 2, { recordedDirId: 'b' }), reserve('3', 3, { isSkip: true }), reserve('4', 4, { recordedDirId: 'same' })];
		assert.deepEqual(run(24 * GB, reserves), { at: now + 5 * HOUR, basis: 'reservations' });
		assert.match(describeForecast(run(24 * GB, reserves), now), /^あと約5時間で容量不足になる見込みです（1月1日.*14時ごろ、/);
	}
	// Beyond the reservations the recent pace is used, and a distant shortage has no date.
	{
		const soon = run(45 * GB, [reserve('1', 1)]);
		assert.equal(soon.basis, 'pace');
		assert.ok(Math.abs(soon.at - (now + 2 * HOUR + 3 * 24 * HOUR)) < HOUR);
		assert.match(describeForecast(soon, now), /^あと約3日で.*（1月4日ごろ、/);
		assert.deepEqual([4, 3, 0].map(days => isSoon(soon, days, now)), [true, false, false]);
		assert.equal(run(5000 * GB, []).at, null);
		assert.equal(isSoon(run(5000 * GB, []), 60, now), false);
	}
});

// Usually 8 GB each but 10 GB at most, which is what counts; 5 GB are to be kept free.
const varied = recorded.map((program, index) => index === 3 ? program : { ...program, savedTsAnalysis: { file: { size: 8 * GB } } });
test('recordings that would not fit to their end are not started, the protected ones first', () => {
	const source = fs.readFileSync(path.join(__dirname, '../app-operator.js'), 'utf8');
	const group = { filesystemId: '8:1', roots: ['/mnt/a/tv'], availableBytes: 0, capacityCheckedAt: 0 };
	const told = [];
	let flush = () => {};
	const starting = id => reserve(id, 0);
	const context = vm.createContext({
		config, storageLowSpaceAction: 'stop-new', storageLowSpaceThresholdMB: 5 * GB / 1024 / 1024, prepTime: 15000, clock: now,
		Date: { now: () => context.clock }, reserves: [], recording: [], recorded, storageRefused: new Map(), storageRefusals: [],
		storageHealth: require('../lib/storage-health'), storageLow: require('../lib/storage-low'),
		storageForecast: { planRoom: input => planRoom({ ...input, mountInfo }) }, readStorageRates: () => createRateReader(() => ({}))(varied, now),
		storageMonitor: { check: () => ({ ...group }) }, getResumableInterruptedRecording: () => null, isRecordedForReserve: () => false,
		isRecording: program => context.recording.some(item => item.id === program.id),
		boundaryOverride: program => program.recordingHandoffProtected === true,
		operatorLog() {}, printProgram: program => program.id, setImmediate: callback => { flush = callback; },
		externalNotifier: { storageRefused: details => told.push(details.items.map(item => item.program.id).join()) }, notificationSettings: {}
	});
	vm.runInContext(source.slice(source.indexOf('function hasStorageRoom('), source.indexOf('function forecastStorage(')), context);
	// As the operator does each second: whatever fits starts recording.
	const check = (minutes, availableBytes) => {
		context.clock = group.capacityCheckedAt = now + minutes * 60000;
		group.availableBytes = availableBytes;
		context.reserves.forEach(program => { if (!context.isRecording(program) && context.hasStorageRoom(program)) context.recording.push(program); });
		flush(); flush = () => {};
		return context.recording.map(program => program.id).join();
	};

	// One recording is half way (5 GB to go), so of 31 GB two more fit.
	context.recording = [{ ...reserve('now', -0.5) }];
	context.reserves = [starting('a'), starting('b'), { ...starting('c'), recordingHandoffProtected: true }];
	assert.equal(check(0, 31 * GB), 'now,a,c');
	assert.deepEqual(told, ['b']);
	// Not started later because the others took less than estimated, which leaves room for the next programme.
	context.reserves.push(reserve('d', 0.5));
	assert.equal(check(30, 28 * GB), 'now,a,c,d');
	context.recording.pop(); context.reserves.pop();
	// Told once, and not started for its last minutes only.
	assert.equal(check(55, 9 * GB), 'now,a,c');
	assert.deepEqual(told, ['b']);
	// Room made by the user while it is on air.
	assert.equal(check(56, 60 * GB), 'now,a,c,b');
	// Where old files are deleted to make room, nothing is held back.
	context.storageLowSpaceAction = 'remove';
	context.recording = [];
	assert.equal(check(0, 6 * GB), 'a,b,c');
});
