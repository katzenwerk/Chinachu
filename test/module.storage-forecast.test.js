'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeForecast, forecastShortage } = require('../lib/storage-forecast');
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

test('the shortage is found in the reservations of the same disk', () => {
	const reserves = [reserve('1', 1), reserve('2', 2, { recordedDirId: 'b' }), reserve('3', 3, { isSkip: true }), reserve('4', 4, { recordedDirId: 'same' })];
	assert.deepEqual(run(24 * GB, reserves), { at: now + 5 * HOUR, basis: 'reservations' });
	assert.match(describeForecast(run(24 * GB, reserves)), /^1月1日.*14時ごろに容量不足になる見込みです/);
});

test('beyond the reservations the recent pace is used, and a distant shortage has no date', () => {
	const soon = run(45 * GB, [reserve('1', 1)]);
	assert.equal(soon.basis, 'pace');
	assert.ok(Math.abs(soon.at - (now + 2 * HOUR + 3 * 24 * HOUR)) < HOUR);
	assert.match(describeForecast(soon), /^1月4日ごろに/);
	assert.equal(run(5000 * GB, []).at, null);
});
