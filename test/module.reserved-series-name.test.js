'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { Worker } = require('node:worker_threads');
const { sourceStateSync } = require('../lib/series-input-context');
const { makeCanonicalKey } = require('../lib/match-detail-resolver');
const { createSeriesManualStore } = require('../lib/series-manual-store');
const { readSeries, usesSeriesFormat } = require('../lib/reserved-series-name');
const { writeAtomic } = require('../lib/wui-config');

test('the series worker publishes current reservations with confirmed episode subtitles', { timeout: 5000 }, async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-reserved-series-'));
	const file = name => path.join(root, name);
	const dictionary = new DatabaseSync(file('dictionary.sqlite'));
	dictionary.exec(`
		CREATE TABLE titles(tid INTEGER PRIMARY KEY,title TEXT,lookup_key TEXT,short_title TEXT,first_year TEXT,first_month TEXT);
		CREATE TABLE aliases(tid INTEGER,lookup_key TEXT);
		CREATE TABLE episodes(tid INTEGER,episode INTEGER,subtitle TEXT,lookup_key TEXT);
		CREATE TABLE dictionary_meta(key TEXT PRIMARY KEY,value TEXT);
		INSERT INTO titles VALUES (1,'Series title','seriestitle',NULL,NULL,NULL);
		INSERT INTO episodes VALUES (1,7,'Episode subtitle','episodesubtitle');
		INSERT INTO dictionary_meta VALUES ('published','{"generation":"test","source":"syobocal-official-titlelookup"}');
	`);
	dictionary.close();

	const program = { id: 'a', title: 'EPG title', fullTitle: 'EPG title #7', start: Date.now() + 60_000,
		seconds: 1800, channel: { id: 'channel', type: 'GR' } };
	program.end = program.start + program.seconds * 1000;
	const withoutSubtitle = { ...program, id: 'b', episode: 8, start: program.end, end: program.end + 1800_000 };
	const recorded = { ...program, id: 'c', start: program.start - 3600_000, end: program.end - 3600_000,
		recorded: file('recorded.ts') };
	const manualStore = createSeriesManualStore({ path: file('manual.json') });
	manualStore.set(makeCanonicalKey(program), { tid: 1, episode: 7 });
	manualStore.set(makeCanonicalKey(withoutSubtitle), { tid: 1, episode: 8 });
	manualStore.set(makeCanonicalKey(recorded), { tid: 1, episode: 7 });
	manualStore.setHiddenTid(1, true);
	const ledgerPaths = Object.fromEntries(['reserves', 'recorded', 'match'].map(name => [name, file(name + '.json')]));
	writeAtomic(ledgerPaths.reserves, [program, withoutSubtitle]);
	writeAtomic(ledgerPaths.recorded, [recorded]);
	writeAtomic(ledgerPaths.match, []);

	const options = { recordedSeriesTitleEnabled: true, ledgerPaths, manualPath: file('manual.json'),
		dictionaryPath: file('dictionary.sqlite'), channelMapPath: file('channel-map.json') };
	const worker = new Worker(path.resolve(__dirname, '../lib/series-worker.js'), { workerData: {
		options, progLookupPath: file('prog.json')
	} });
	t.after(async () => {
		await worker.terminate();
		fs.rmSync(root, { recursive: true, force: true });
	});
	let message, progGeneration;
	do {
		[message] = await once(worker, 'message');
		assert.equal(message.failure, undefined, message.failure?.message);
		if (message.captured) [, progGeneration] = JSON.parse(message.signature);
	} while (!message.ready);
	const cache = file('reserved-series-names.json');
	writeAtomic(cache, message.reservedSeriesNames);

	assert.equal(readSeries(cache, program).title, 'Series title');
	assert.deepEqual(readSeries(cache, program).episodes.map(({ number, subtitle }) => [number, subtitle]), [[7, 'Episode subtitle']]);
	assert.equal(readSeries(cache, withoutSubtitle), null);
	assert.equal(readSeries(cache, { ...program, fullTitle: 'Changed programme' }), null);
	assert.equal(readSeries(cache, { ...program, isSkip: true }), null);
	worker.postMessage({ id: 1, command: 'renameCandidates' });
	const [renameResult] = await once(worker, 'message');
	assert.equal(renameResult.error, undefined, renameResult.error?.message);
	assert.deepEqual(JSON.parse(Buffer.from(renameResult.body)).entries.map(entry => [entry.id, entry.title]), [['c', 'Series title']]);
	const update = async id => {
		const signature = sourceStateSync(options, progGeneration);
		worker.postMessage({ id, command: 'updateLedgers', input: { signature } });
		const [result] = await once(worker, 'message');
		assert.equal(result.error, undefined, result.error?.message);
		assert.equal(result.update.signature, sourceStateSync(options, progGeneration));
		writeAtomic(cache, result.update.reservedSeriesNames);
		return result.update;
	};
	writeAtomic(ledgerPaths.reserves, [program, withoutSubtitle]);
	assert.equal((await update(2)).changed, false);
	assert.ok(readSeries(cache, program));
	writeAtomic(ledgerPaths.reserves, [withoutSubtitle]);
	writeAtomic(ledgerPaths.recorded, [recorded, { ...program, recorded: file('a.ts'), recordedDurationSeconds: 1730 }]);
	const handoff = await update(3);
	assert.equal(handoff.changed, true);
	assert.equal(handoff.metrics.resolvedEvents, 0);
	assert.equal(handoff.metrics.affectedSeries, 1);
	assert.equal(readSeries(cache, program), null);
	worker.postMessage({ id: 4, command: 'view', input: { mode: 'series', id: 'syobocal:1' } });
	const [seriesResult] = await once(worker, 'message');
	assert.equal(seriesResult.error, undefined, seriesResult.error?.message);
	const { series: [series] } = JSON.parse(Buffer.from(seriesResult.body));
	assert.equal(series.episodes.find(episode => episode.number === 7).recordings
		.find(item => item.recordedId === program.id).recordedDurationSeconds, 1730);
	writeAtomic(ledgerPaths.match, [{ key: makeCanonicalKey(program), status: 'RECORDED', recording: { recordedId: program.id } }]);
	const mirrored = await update(5);
	assert.equal(mirrored.changed, false);
	assert.equal(mirrored.metrics.affectedSeries, 0);

	writeAtomic(ledgerPaths.reserves, [program, withoutSubtitle]);
	writeAtomic(ledgerPaths.recorded, [recorded]);
	writeAtomic(ledgerPaths.match, []);
	await update(6);
	assert.ok(readSeries(cache, program));
	writeAtomic(ledgerPaths.recorded, []);
	const cleanup = await update(7);
	assert.deepEqual(cleanup.metadata.hiddenSeries, []);
	assert.deepEqual(createSeriesManualStore({ path: file('manual.json') }).getHiddenTids(), []);
	writeAtomic(ledgerPaths.recorded, [recorded]);
	assert.deepEqual((await update(8)).metadata.hiddenSeries, []);
	assert.ok(readSeries(cache, program));
	manualStore.remove(makeCanonicalKey(program));
	assert.equal(readSeries(cache, program), null);

	const format = { recordedFormat: '<fulltitle2>.ts' };
	assert.equal(usesSeriesFormat(format, program), false);
	const enabled = { ...format, recordedSeriesTitleEnabled: true };
	assert.equal(usesSeriesFormat(enabled, program), true);
	assert.equal(usesSeriesFormat(enabled, { ...program, recordedFormat: '<title>.ts' }), false);
	assert.equal(usesSeriesFormat({ ...enabled, recordedFormat: '<title>.ts' }, program), false);
});
