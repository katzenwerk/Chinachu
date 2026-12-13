'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const JST = 9 * 3600_000;
const at = (y, m, d, h, min) => Date.UTC(y, m - 1, d, h, min) - JST;

function writeDictionary(file) {
	const db = new DatabaseSync(file);
	db.exec('CREATE TABLE titles(tid INTEGER PRIMARY KEY,title TEXT,lookup_key TEXT,short_title TEXT,first_year TEXT,first_month TEXT); CREATE TABLE aliases(tid INTEGER,lookup_key TEXT); CREATE TABLE episodes(tid INTEGER,episode INTEGER,subtitle TEXT,lookup_key TEXT); CREATE TABLE dictionary_meta(key TEXT PRIMARY KEY,value TEXT)');
	const title = db.prepare('INSERT INTO titles VALUES (?,?,?,NULL,?,?)');
	const episode = db.prepare('INSERT INTO episodes VALUES (?,?,?,?)');
	const works = [
		[1040, '魔法騎士レイアース', '魔法騎士レイアース', '1994', '10', 1, 49, n => n === 1 ? '伝説のマジックナイト始動' : '旧' + n],
		[8019, '魔法騎士レイアース(2026)', '魔法騎士レイアース2026', '2026', '10', 1, 10, n => n === 1 ? '異世界より' : '新' + n],
		[5048, '転生したらスライムだった件', '転生したらスライムだった件', '2018', '10', 1, 24, n => 'スライム' + n],
		[7787, '転生したらスライムだった件 第4期', '転生したらスライムだった件第4期', '2026', '4', 73, 96, n => 'スライム' + n],
		[5780, 'ラブライブ！虹ヶ咲学園スクールアイドル同好会', 'ラブライブ虹ヶ咲学園スクールアイドル同好会', '2020', '10', 1, 13, n => n === 2 ? '第2話の旧副題' : '一期' + n],
		[6282, 'ラブライブ！虹ヶ咲学園スクールアイドル同好会(第2期)', 'ラブライブ虹ヶ咲学園スクールアイドル同好会第2期', '2022', '4', 1, 13, n => n === 2 ? '重なる色' : n === 5 ? '開幕ドリームランド' : '二期' + n]
	];
	for (const [tid, name, key, year, month, first, last, subtitle] of works) {
		title.run(tid, name, key, year, month);
		for (let n = first; n <= last; n++) episode.run(tid, n, subtitle(n), subtitle(n));
	}
	db.prepare('INSERT INTO dictionary_meta VALUES (?,?)').run('published', JSON.stringify({ generation: 'remake', source: 'syobocal-official-titlelookup' }));
	db.close();
}

const atx = { id: 'CS333', name: 'AT-X', type: 'CS', nid: 7, sid: 333 };
const animax = { id: 'BS236', name: 'BSアニマックス', type: 'BS', nid: 4, sid: 236 };
function program(fields) {
	const start = fields.start;
	return { id: 'p' + start.toString(36), category: 'anime', seconds: 1800, end: start + 1800_000, ...fields };
}

test('series resolver separates a remake from the original work of the same title', async t => {
	const { createSeriesResolver } = require('../lib/series-resolver');
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-remake-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const file = path.join(root, 'dictionary.sqlite');
	writeDictionary(file);
	const resolver = createSeriesResolver({ dictionaryPath: file });
	t.after(() => resolver.close());

	await t.test('without evidence the original is held instead of confirmed', () => {
		const result = resolver.resolve(program({ title: '魔法騎士レイアース #02', fullTitle: '魔法騎士レイアース #02', episode: 2,
			subTitle: 'スタッフ', channel: atx, start: at(2026, 10, 18, 21, 30) }));
		assert.equal(result.classification, 'multiple');
		assert.deepEqual(result.competitiveTids.sort(), [1040, 8019]);
		assert.equal(result.heldForSafety, true);
		assert.equal(result.metaTitle, null);
	});

	await t.test('the production year in the description chooses the remake', () => {
		const result = resolver.resolve(program({ title: '魔法騎士レイアース #1', fullTitle: '🈟🈑魔法騎士レイアース #1', episode: 1,
			detail: '#1\n中学2年生の獅堂光…\n原作:CLAMP/制作:2026年', channel: animax, start: at(2026, 11, 7, 22, 0) }));
		assert.equal(result.classification, 'confirmed');
		assert.equal(result.selectedTid, 8019);
		assert.equal(result.metaTitle, '魔法騎士レイアース(2026) #1「異世界より」');
	});

	await t.test('the production year keeps an original rerun on the original', () => {
		const result = resolver.resolve(program({ title: '魔法騎士レイアース 一挙放送(1) 第1～10話', fullTitle: '魔法騎士レイアース 一挙放送(1) 第1～10話',
			episode: '1-10', detail: '#1～10\n原作:CLAMP/制作:1994年/全49話', channel: animax, start: at(2026, 10, 17, 11, 0), seconds: 18000 }));
		assert.equal(result.classification, 'confirmed');
		assert.equal(result.selectedTid, 1040);
	});

	await t.test('episodes beyond the remake and broadcasts before it stay on the original', () => {
		const late = resolver.resolve(program({ title: '魔法騎士レイアース #11', fullTitle: '魔法騎士レイアース #11', episode: 11,
			channel: atx, start: at(2026, 12, 20, 5, 0) }));
		assert.equal(late.selectedTid, 1040);
		const before = resolver.resolve(program({ title: '魔法騎士レイアース #02', fullTitle: '魔法騎士レイアース #02', episode: 2,
			channel: atx, start: at(2025, 3, 2, 5, 0) }));
		assert.equal(before.selectedTid, 1040);
	});

	await t.test('a continuously numbered episode moves to the season that has the number', () => {
		const stated = resolver.resolve(program({ title: '転生したらスライムだった件 #83', fullTitle: '転生したらスライムだった件 #83', episode: 83,
			detail: '第83話\n制作:2026年', channel: animax, start: at(2026, 7, 18, 20, 0) }));
		assert.equal(stated.selectedTid, 7787);
		assert.equal(stated.classification, 'confirmed');
		const unstated = resolver.resolve(program({ title: '転生したらスライムだった件 #83', fullTitle: '転生したらスライムだった件 #83', episode: 83,
			channel: atx, start: at(2026, 7, 18, 20, 0) }));
		// Only the fourth season has #83, so the number alone names it.
		assert.equal(unstated.selectedTid, 7787);
		assert.equal(unstated.classification, 'confirmed');
		const early = resolver.resolve(program({ title: '転生したらスライムだった件 #05', fullTitle: '転生したらスライムだった件 #05', episode: 5,
			channel: atx, start: at(2026, 7, 18, 20, 0) }));
		assert.equal(early.selectedTid, 5048);
	});

	await t.test('a quoted subtitle of the broadcast episode names the season', () => {
		const fields = { title: 'アニメ　ラブライブ！虹ヶ咲学園スクールアイドル同好会　２期', channel: atx, start: at(2026, 10, 7, 23, 30) };
		const quoted = resolver.resolve(program({ ...fields, fullTitle: fields.title + '　第２話', episode: 2,
			detail: '第２話「重なる色」\n◇番組内容\n東京・お台場にある「虹ヶ咲学園」。' }));
		assert.equal(quoted.classification, 'confirmed');
		assert.equal(quoted.selectedTid, 6282);
		// A synopsis naming another episode's subtitle is not evidence.
		const other = resolver.resolve(program({ ...fields, fullTitle: fields.title + '　第３話', episode: 3,
			detail: '第３話\n前回の「重なる色」に続き…' }));
		assert.notEqual(other.selectedTid, 6282);
	});
});

test('series projection gives a rerun the work of its recent first broadcast', async t => {
	const { createSeriesService } = require('../lib/series-service');
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-rerun-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const file = path.join(root, 'dictionary.sqlite');
	writeDictionary(file);
	const first = program({ title: '魔法騎士レイアース #05', fullTitle: '魔法騎士レイアース #05', episode: 5,
		detail: '原作:CLAMP/制作:2026年', channel: atx, start: at(2026, 11, 8, 21, 30), recorded: '/fixture/first.ts' });
	const rerun = program({ title: '魔法騎士レイアース #05', fullTitle: '魔法騎士レイアース #05', episode: 5,
		channel: atx, start: at(2026, 11, 12, 5, 0), recorded: '/fixture/rerun.ts' });
	const stale = program({ title: '魔法騎士レイアース #05', fullTitle: '魔法騎士レイアース #05', episode: 5,
		channel: atx, start: at(2026, 12, 20, 5, 0), recorded: '/fixture/stale.ts' });
	const ledgerPaths = {};
	for (const name of ['recorded', 'reserves', 'match']) {
		ledgerPaths[name] = path.join(root, name + '.json');
		fs.writeFileSync(ledgerPaths[name], JSON.stringify(name === 'recorded' ? [first, rerun, stale] : []));
	}
	const service = createSeriesService({ manualPath: path.join(root, 'manual.json'), ledgerPaths, dictionaryPath: file,
		channelMapPath: path.join(root, 'map.json'), throwOnFailure: true });
	t.after(() => service.close());
	const snapshot = service.getSnapshot();
	const placed = new Map();
	for (const series of snapshot.series) for (const episode of series.episodes) for (const event of episode.events) placed.set(event.start, series.id);
	assert.equal(placed.get(first.start), 'syobocal:8019');
	assert.equal(placed.get(rerun.start), 'syobocal:8019');
	// More than two weeks later the first broadcast is no longer evidence.
	assert.equal(placed.has(stale.start), false);
});
