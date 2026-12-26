'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { episodeGaps, hasEnded, isComplete, spareRecordings } = require('../lib/series-coverage');

const recording = (status, extra = {}) => ({ current: true, ...extra,
	savedTsAnalysis: status ? { result: { completed: true, status, ccErrorEvents: status === 'SUSPECT' ? 3 : 0 } } : null });
const episode = (number, recordings = [], extra = {}) => ({ confirmed: true, number, recordings, ...extra });

const headCut = recording('NO_FINDINGS', { status: 'RECORDED', start: 1_800_000_000_000, end: 1_800_001_800_000,
	recordedBroadcastTime: { start: 1_800_000_003_000, end: 1_800_001_800_000 } });

test('gaps and spare recordings follow the sound copies of each episode', () => {
	// Episodes without a sound copy are gaps up to the latest one held.
	{
		const episodes = [
			episode(1), episode(2, [recording('SUSPECT')]), episode(3, [recording('SUSPECT'), recording('NO_FINDINGS')]),
			episode(4, [recording('NO_FINDINGS', { fileMissing: {} })]), episode(5, [], { libraryFiles: [{ kind: 'mp4' }] }),
			episode(6), episode(7, [recording(null)]), episode(8)
		];
		assert.deepEqual(episodeGaps({ counts: { dictionaryEpisodes: 8 }, episodes }), { all: [1, 2, 4, 6], inner: [2, 4, 6] });
		assert.deepEqual(episodeGaps({ counts: { dictionaryEpisodes: 0 }, episodes: [episodes[2], episodes[6]] }),
			{ all: [1, 2, 4, 5, 6], inner: [4, 5, 6] });
		assert.deepEqual(episodeGaps({ counts: { dictionaryEpisodes: 2 }, episodes: [
			episode(1, [headCut]), episode(2, [headCut, recording('NO_FINDINGS')])
		] }), { all: [1], inner: [1] });
		const short = { counts: { dictionaryEpisodes: 1 }, episodes: [episode(1, [
			recording('NO_FINDINGS', { status: 'RECORDED', seconds: 1800, recordedDurationSeconds: 1500 })])] };
		assert.deepEqual(episodeGaps(short).all, []);
		assert.deepEqual(episodeGaps(short, true).all, [1]);
		assert.deepEqual(episodeGaps({ counts: { dictionaryEpisodes: 1 }, episodes: [episodes[0]] }), { all: [], inner: [] });
	}
	// A recording is spare only when no episode needs it.
	{
		const copy = (recordedId, status, size) => ({ ...recording(status, { recordedId }),
			savedTsAnalysis: { ...recording(status).savedTsAnalysis, file: { size } } });
		const marathon = copy('marathon', 'NO_FINDINGS', 90);
		const spare = episodes => [...spareRecordings({ episodes }).ids];

		// The sound, larger copy stays; a flawed one goes however large.
		assert.deepEqual(spare([episode(1, [copy('a', 'NO_FINDINGS', 5), copy('b', 'NO_FINDINGS', 6), copy('c', 'SUSPECT', 9)])]), ['a', 'c']);
		// Nothing known to be sound: keep everything.
		assert.deepEqual(spare([episode(1, [copy('a', 'SUSPECT', 5), { ...recording(null), recordedId: 'b' }])]), []);
		// Episode 2 has only the marathon, so it stays.
		assert.deepEqual(spare([episode(1, [marathon, copy('a', 'NO_FINDINGS', 5)]), episode(2, [marathon])]), []);
		assert.deepEqual(spare([episode(1, [marathon, copy('a', 'NO_FINDINGS', 5)]), episode(2, [marathon, copy('b', 'NO_FINDINGS', 5)])]), ['marathon']);
		// It also holds something not identified.
		assert.deepEqual(spare([episode(1, [marathon, copy('a', 'NO_FINDINGS', 5)]), { confirmed: false, number: null, recordings: [marathon] }]), []);
	}
});

test('a work is complete only once it has ended', () => {
	// A work is complete when every dictionary episode has a sound copy.
	{
		const series = (dictionaryEpisodes, episodes) => ({ counts: { dictionaryEpisodes }, episodes });
		assert.equal(isComplete(series(1, [episode(1, [recording('NO_FINDINGS')])])), true);
		assert.equal(isComplete(series(2, [episode(1, [recording('NO_FINDINGS')]), episode(2)])), false);
		assert.equal(isComplete(series(0, [episode(1, [recording('NO_FINDINGS')])])), false);
	}
	// A work has ended when its last episode is marked or its end month has come.
	{
		const now = Date.parse('2026-12-26T00:00:00+09:00');
		const ends = (endYear, endMonth) => hasEnded({}, { endYear, endMonth }, now);
		assert.equal(hasEnded({ episodeBoundaries: { last: 12 } }, null, now), true);
		assert.equal(hasEnded({ episodeBoundaries: { first: 1 } }, null, now), false);
		assert.deepEqual([ends('2026', '12'), ends('2025', '3'), ends('2027', '1'), ends('', '')], [true, true, false, false]);
	}
});
