'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const table = require('../lib/dlna-table');

test('the DLNA table names the work, episode and thumbnail of each video, and follows a rename', t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dlna-table-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(root, 'data/thumbnails'), { recursive: true });
	fs.writeFileSync(path.join(root, 'data/thumbnails/a.jpg'), 'jpg');
	const now = Date.UTC(2026, 0, 2), start = Date.UTC(2026, 0, 1, 15);
	const file = (kind, id) => ({ kind, [kind === 'ts' ? 'recordedId' : 'id']: id, start, channelName: '架空局' });
	const episode = (number, subtitle, files) => [number, { number, subtitle, confirmed: true, label: '第' + number + '話', files }];
	const works = new Map([
		['w', { id: 'w', title: '架空の\t旅', lastEpisode: 2, episodes: new Map([episode(1, '出発', [file('ts', 'a'), file('ts', 'both')]), episode(2, '峠', [file('ts', 'both'), file('mp4', 'm')])]) }],
		['none', { id: 'none', title: '未分類', episodes: new Map([episode(null, null, [file('mp4', 'x')])]) }]
	]);
	const rows = table.placements(works, 'none');
	assert.equal(rows.length, 3);
	const recorded = [
		{ id: 'a', recorded: './rec/a.ts', end: now - 1000, savedTsAnalysis: { result: { ccErrorEvents: 12 } } }, { id: 'both', recorded: '/rec/一挙.ts', end: now - 1000 },
		{ id: 'c', recorded: '/other/a.ts', end: 0 }, { id: 'gone', recorded: '/rec/gone.ts', deleted: true }];
	const library = [{ id: 'm', path: '/mp4/m.mp4' }];
	const { text, waiting } = table.build(root, { recorded, library, rows, now, hasIssues: row => row.id === 'a' });
	const lines = text.trimEnd().split('\n').map(line => line.split('\t'));
	const key = '00001-' + String(start).padStart(14, '0');
	assert.deepEqual(lines[0], [path.join(root, 'rec/a.ts'), '', 'a', '1', '架空の 旅', key, '#01「出発」[DROP 12] 架空局 2026/01/02']);
	assert.deepEqual(lines[1], ['/rec/一挙.ts', '一挙.ts', 'both', '0', '架空の 旅', key, '#01-02[終] 架空局 2026/01/02']);
	assert.deepEqual(lines[2], ['/other/a.ts', '', 'c', '0']);
	assert.deepEqual([lines[3][0], lines[3][3], lines[3][6]], ['/mp4/m.mp4', '0', '#02「峠」[終] 架空局 2026/01/02']);
	assert.equal(lines.length, 4);
	assert.equal(waiting, true);

	assert.equal(table.write(root, text), true);
	assert.equal(table.write(root, text), false);
	assert.equal(fs.statSync(table.tableFile(root)).mode & 0o777, 0o644);
	assert.equal(table.willRename(root, '/rec/一挙.ts', '/rec/架空の旅 #1-2.ts'), true);
	assert.deepEqual(fs.readFileSync(table.tableFile(root), 'utf8').trimEnd().split('\n').at(-1).split('\t'),
		['/rec/架空の旅 #1-2.ts', '', ...lines[1].slice(2)]);
	assert.equal(table.willRename(root, '/mp4/m.mp4', '/mp4/n.mp4', 'new'), true);
	assert.equal(fs.readFileSync(table.tableFile(root), 'utf8').trimEnd().split('\n').at(-1).split('\t')[2], 'new');
	assert.equal(table.willRename(root, '/rec/unknown.ts', '/rec/x.ts'), false);
});

test('the settings for Gerbera follow the recording destinations, and old thumbnail links are removed', t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dlna-gerbera-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const gerbera = require('../lib/dlna-gerbera');
	const old = path.join(root, 'data/.dlna-art');
	fs.mkdirSync(old, { recursive: true });
	fs.symlinkSync('../thumbnails/a.jpg', path.join(old, 'a.jpg'));
	fs.writeFileSync(path.join(old, 'own.jpg'), 'user file');
	gerbera.removeOldLinks(root);
	assert.deepEqual(fs.readdirSync(old), ['own.jpg']);

	gerbera.write(root, { recordedDir: '/rec', recordedDirs: [{ id: 'b', name: '予備 "2"', path: '/hdd & 2/' }, { id: 'c', name: '内側', path: '/hdd & 2/in' }] });
	const read = name => fs.readFileSync(path.join(root, 'data/gerbera', name), 'utf8');
	const roots = JSON.parse(/CHINACHU_ROOTS = (.*);/u.exec(read('js/chinachu.js'))[1]);
	assert.deepEqual(roots, [['/hdd & 2/in/', '内側'], ['/hdd & 2/', '予備 "2"'], ['/rec/', 'Default']]);
	// A folder added to config.xml by hand is shown under its own name, and marks a PS3 cannot show are replaced.
	const shown = [];
	const context = vm.createContext({ OBJECT_TYPE_CONTAINER: 1, UPNP_CLASS_CONTAINER: '', M_COMPOSER: '',
		addContainerTree: list => list.map(item => item.title).join('/'), addCdsObject: (obj, tree) => shown.push(tree + '/' + obj.title) });
	vm.runInContext(read('js/chinachu.js'), context);
	const add = (location, top) => context.importChinachu({ location, res: {}, metaData: {} }, null, top);
	add('/hdd & 2/in/旅.ts', '/hdd & 2');
	add('/other/動画/旅🈟/架空ㇼ🈑♥.ts', '/other/動画/');
	assert.deepEqual(shown.filter(name => !name.includes('[トランスコード]')), ['フォルダ/内側/[TS] 旅.ts', 'フォルダ/動画/旅[新]/[TS] 架空リ[字]♥.ts']);
	// Live TV: a file for each channel, kept as long as the channel stays, and listed as it is and transcoded.
	const live = require('../lib/dlna-live');
	const folder = path.join(root, 'data/gerbera/live');
	const program = (start, end, fullTitle) => ({ start: Date.UTC(2026, 0, 1, start), end: Date.UTC(2026, 0, 1, end), fullTitle });
	const schedule = [{ id: '2s', type: 'GR', name: '架空/局', programs: [program(1, 2, '🈟旅'), program(2, 3, '次')] }, { id: '2t', type: 'BS', name: '架空BS', programs: [] }];
	live.syncChannels(root, schedule);
	assert.deepEqual(fs.readdirSync(folder), ['001 100 GR 架空 局.chlive', '002 101 BS 架空BS.chlive']);
	const kept = fs.statSync(path.join(folder, '001 100 GR 架空 局.chlive')).ino;
	live.syncChannels(root, []);
	live.syncChannels(root, schedule.slice(0, 1));
	assert.deepEqual(fs.readdirSync(folder), ['001 100 GR 架空 局.chlive']);
	assert.equal(fs.statSync(path.join(folder, '001 100 GR 架空 局.chlive')).ino, kept);
	const now = live.titles(schedule, Date.UTC(2026, 0, 1, 1, 30));
	assert.deepEqual([...now.titles], [['100', '架空/局 10:00〜11:00 [新]旅'], ['101', '架空BS']]);
	assert.equal(now.next, Date.UTC(2026, 0, 1, 2));
	shown.length = 0;
	add(path.join(folder, '001 100 GR 架空 局.chlive'), folder);
	assert.deepEqual(shown, ['ライブ/地デジ/架空 局', 'ライブ/地デジ/[トランスコード]/架空 局']);
	const config = read('config.xml');
	assert.deepEqual([...config.matchAll(/<directory location="([^"]*)"/gu)].map(match => match[1]), ['/rec', '/hdd &amp; 2', root + '/data/gerbera/live']);
	assert.ok(config.includes(root + '/data/dlna-table.tsv') && !/__[A-Z]+__/u.test(config));
	assert.equal(fs.statSync(path.join(root, 'data/gerbera/transcode.sh')).mode & 0o777, 0o755);
});
