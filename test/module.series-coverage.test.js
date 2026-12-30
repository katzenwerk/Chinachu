'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { duplicates, episodeGaps, hasEnded, isComplete } = require('../lib/series-coverage');
const { attachRecordingResults, createPlacementStates } = require('../lib/series-recording-results');

const recording = (recordedId, extra = {}) => ({ recordedId, current: true, ...extra });
const episode = (number, recordings = [], extra = {}) => ({ confirmed: true, number, recordings, ...extra });

test('gaps and duplicates follow which episodes have recordings', () => {
	const episodes = [
		episode(1), episode(2, [recording('a')]), episode(3, [recording('b'), recording('c')]),
		episode(4, [recording('d', { fileMissing: {} })]), episode(5, [], { libraryFiles: [{ kind: 'mp4' }] }),
		episode(6), episode(7, [recording('e'), recording('e')]), episode(8)
	];
	// Episodes held by nothing are gaps up to the latest one held.
	assert.deepEqual(episodeGaps({ counts: { dictionaryEpisodes: 8 }, episodes }), { all: [1, 4, 6], inner: [4, 6] });
	assert.deepEqual(episodeGaps({ counts: { dictionaryEpisodes: 0 }, episodes: [episodes[2], episodes[6]] }),
		{ all: [1, 2, 4, 5, 6], inner: [4, 5, 6] });
	assert.deepEqual(episodeGaps({ counts: { dictionaryEpisodes: 1 }, episodes: [episodes[0]] }), { all: [], inner: [] });
	assert.deepEqual(duplicates({ episodes }), { episodes: 1, recordings: 2 });
	// An MP4 whose file is gone holds nothing; a broadcast cut into a file per episode holds them all.
	assert.deepEqual(episodeGaps({ counts: { dictionaryEpisodes: 3 }, episodes: [episode(1, [], { splitMp4: true }),
		episode(2, [], { libraryFiles: [{ kind: 'mp4', fileMissing: true }] }), episode(3, [recording('a')])] }), { all: [2], inner: [2] });
});

test('an episode held only by a recording of several episodes is told apart', async () => {
	const { duplicateEpisodes, episodeRanges, episodesLostWith, markMultiEpisodes } = await import('../next-web/services/series-multi-episode.js');
	const long = recording('long');
	const series = { episodes: [episode(8, [recording('a'), long]), episode(9, [long]), episode(10, [long, recording('gone', { deleted: true })]),
		episode(11, [long], { libraryFiles: [{ kind: 'mp4' }] }), episode(12, [recording('b')])] };
	const marked = markMultiEpisodes(series);
	assert.deepEqual(marked.map(item => item.multiOnly === true), [false, true, true, false, false]);
	assert.deepEqual(marked[0].multiEpisodes, { long: '8〜11' });
	// They are listed with the duplicates the long recording is part of.
	assert.deepEqual(duplicateEpisodes(marked).map(item => item.number), [8, 9, 10]);
	assert.equal(episodeRanges(episodesLostWith(series, 'long')), '9〜10');
	assert.deepEqual(episodesLostWith(series, 'a'), []);
	assert.deepEqual(episodesLostWith(series, 'b'), []);
});

test('a title that names several episodes wins over a ledger row holding only the first', () => {
	const { completeProgramEpisode, parseEpisodeNumbers } = require('../lib/series-resolver');
	const numbers = (tail, episode) => parseEpisodeNumbers(completeProgramEpisode({ title: '空想の作品', fullTitle: '空想の作品 ' + tail, episode }).episode).join();
	assert.equal(numbers('#1-2', 1), '1,2');
	assert.equal(numbers('#27,28', 27), '27,28');
	assert.equal(numbers('#01-#04・Ex.01', 1), '1,2,3,4');
	assert.equal(numbers('#01-04,OVA', 1), '1,2,3,4');
	assert.equal(numbers('第１話～第４話', 1), '1,2,3,4');
	assert.equal(numbers('１０話～１２話', 10), '10,11,12');
	assert.equal(numbers('#00-#03', '00-03'), '1,2,3');
	// A number outside the title's range was not cut from it.
	assert.equal(numbers('#1-2', 5), '5');
	assert.equal(numbers('#3', 3), '3');
});

test('recording results stay out of the series and are added to its answers', () => {
	const analysis = checkedAt => ({ checkedAt, result: { completed: true, status: 'SUSPECT' } });
	const row = (checkedAt, extra = {}) => ({ id: 'a', title: '作品', recordedDurationSeconds: checkedAt, savedTsAnalysis: analysis(checkedAt), ...extra });
	let state = 'first';
	const states = createPlacementStates(() => [state]);
	assert.equal(states.read('recorded', [row(1)]), true);
	state = 'analysed';
	assert.equal(states.read('recorded', [row(2)]), false);
	assert.equal(states.same('recorded', ['first'], ['analysed']), true);
	assert.equal(states.same('recorded', ['first'], ['not read yet']), false);
	state = 'renamed';
	assert.equal(states.read('recorded', [row(2, { title: '別の作品' })]), true);
	assert.equal(states.same('recorded', ['analysed'], ['renamed']), false);

	const body = JSON.stringify({ series: [{ episodes: [{ recordings: [{ recordedId: 'a', current: true }] }] }] });
	const answer = recorded => JSON.parse(attachRecordingResults(body, recorded));
	const first = answer([row(1)]);
	assert.equal(first.series[0].episodes[0].recordings[0].savedTsAnalysis.checkedAt, 1);
	assert.notEqual(first.resultsRevision, answer([row(2)]).resultsRevision);
});

test('a work is complete only once it has ended', () => {
	// A work is complete when every dictionary episode has a recording.
	{
		const series = (dictionaryEpisodes, episodes) => ({ counts: { dictionaryEpisodes }, episodes });
		assert.equal(isComplete(series(1, [episode(1, [recording('a')])])), true);
		assert.equal(isComplete(series(2, [episode(1, [recording('a')]), episode(2)])), false);
		assert.equal(isComplete(series(0, [episode(1, [recording('a')])])), false);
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

test('a correction goes on after other programmes updated the series, but not after its own event changed', async () => {
	const { loadSeriesCorrectionToken } = await import('../next-web/services/series-client.js');
	const event = manual => ({ key: 'event-a', title: '架空の番組', fullTitle: '架空の番組 #1', resolution: { manual, workRule: null } });
	const shown = { ...event(null), generation: 'g1' };
	let generation = 'g2', current = event(null);
	const realFetch = globalThis.fetch;
	globalThis.fetch = async url => {
		const asked = new URL(url, 'http://localhost').searchParams.get('generation');
		if (asked && asked !== generation) return new Response('{}', { status: 409 });
		return new Response(JSON.stringify({ schemaVersion: 1, generation, series: [],
			attention: [{ events: [{ ...current, correctionToken: 'token-' + generation }] }] }));
	};
	try {
		assert.equal(await loadSeriesCorrectionToken(shown), 'token-g2');
		generation = 'g3';
		current = event({ active: true, tid: 1, episode: 1 });
		assert.equal(await loadSeriesCorrectionToken(shown), null);
	} finally { globalThis.fetch = realFetch; }
});
