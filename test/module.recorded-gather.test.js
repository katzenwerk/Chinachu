'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { plan } = require('../lib/recorded-gather');
const maintenance = require('../lib/recorded-folder-maintenance');
const { thumbnailKey } = require('../lib/library-mp4-import');

test('gathers recordings and MP4s, also on another disk, and a stopped copy leaves the file where it was', async t => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-gather-'));
	// Another file system where there is one; elsewhere the files are linked instead of copied.
	const other = fs.mkdtempSync(path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'chinachu-gather-'));
	t.after(() => { for (const directory of [base, other]) fs.rmSync(directory, { recursive: true, force: true }); });
	const root = path.join(base, 'app'), first = path.join(base, 'first');
	fs.mkdirSync(path.join(root, 'data'), { recursive: true });
	fs.mkdirSync(first);
	const write = (name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value));
	const read = name => JSON.parse(fs.readFileSync(path.join(root, 'data', name), 'utf8'));
	const file = (name, size) => {
		const filename = path.join(first, name);
		fs.writeFileSync(filename, Buffer.alloc(size, name));
		const { dev, ino, mtimeMs } = fs.statSync(filename);
		return { path: filename, dev, ino, size, mtimeMs };
	};
	const recorded = ['a', 'b'].map((id, index) => {
		const saved = file(id + '.ts', 1000);
		return { id, title: 'Work', fullTitle: 'Work #' + index, start: 1e12 + index, end: 1e12 + 1e6, seconds: 1000,
			channel: { id: 'c' }, recorded: saved.path, savedTsAnalysis: { file: saved } };
	});
	const mp4 = file('c.mp4', 1000);
	write('config.json', { recordedDir: first, recordedDirs: [{ id: 'other', path: other }], storageLowSpaceThresholdMB: 1 });
	write('data/recorded.json', recorded);
	write('data/match.json', []);
	write('data/recording.json', []);
	const library = [{ id: 'mp4', path: mp4.path, fingerprint: mp4 }];
	write('data/library-mp4.json', library);
	const thumbnails = path.join(root, 'data', 'library-thumbnails');
	fs.mkdirSync(thumbnails);
	fs.writeFileSync(path.join(thumbnails, thumbnailKey(library[0]) + '.jpg'), 'jpg');
	const input = { series: { tid: null, title: 'Work', episodes: recorded.map(({ id }) => ({ events: [{ recordings: [{ recordedId: id, current: true }] }] })) },
		mp4Entries: [{ id: 'mp4' }], getSeriesIndex: () => new Map(), storageStateFile: path.join(root, 'none'),
		// The last matching rule decides, as for a reservation.
		rules: [{ reserve_titles: ['Work'] }, { reserve_titles: ['Work'], recordedDirId: 'other' }] };
	const gather = async proceed => {
		const targetKey = (await plan(root, input)).view.targets.find(target => target.rule).key;
		const chosen = await plan(root, { ...input, targetKey });
		return (await maintenance.applyRename(root, chosen.plan, () => {}, proceed)).results.map(row => row.status);
	};

	let turns = 0;
	assert.deepEqual(await gather(async () => ++turns < 2), ['complete', 'unapplied', 'unapplied']);
	assert.deepEqual(fs.readdirSync(first).sort(), ['b.ts', 'c.mp4']);
	assert.deepEqual(await gather(async () => true), ['complete', 'complete']);
	assert.deepEqual(fs.readdirSync(first), []);
	assert.deepEqual(fs.readdirSync(path.join(other, 'Work')).sort(), ['a.ts', 'b.ts', 'c.mp4']);
	for (const { path: filename, fingerprint } of [
		...read('recorded.json').map(row => ({ path: row.recorded, fingerprint: row.savedTsAnalysis.file })), ...read('library-mp4.json')]) {
		const { dev, ino, size, mtimeMs } = fs.statSync(filename);
		assert.deepEqual(fingerprint, { path: filename, dev, ino, size, mtimeMs });
	}
	// The thumbnail of an MP4 is named after its path and follows it.
	assert.deepEqual(fs.readdirSync(thumbnails), [thumbnailKey(read('library-mp4.json')[0]) + '.jpg']);
	assert.equal(maintenance.pendingId(root), null);
});
