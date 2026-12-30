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
		[9301, '架空の魔法作品', '架空の魔法作品', '1994', '10', 1, 49, n => n === 1 ? '旧作の第一話' : '旧' + n],
		[9302, '架空の魔法作品(2026)', '架空の魔法作品2026', '2026', '10', 1, 10, n => n === 1 ? '新作の第一話' : '新' + n],
		[9303, '架空の転生作品', '架空の転生作品', '2018', '10', 1, 24, n => '架空の転生作品副題' + n],
		[9304, '架空の転生作品 第4期', '架空の転生作品第4期', '2026', '4', 73, 96, n => '架空の転生作品副題' + n],
		[9305, '架空の学園作品！同好会', '架空の学園作品同好会', '2020', '10', 1, 13, n => n === 2 ? '第2話の旧副題' : '一期' + n],
		[9306, '架空の学園作品！同好会(第2期)', '架空の学園作品同好会第2期', '2022', '4', 1, 13, n => n === 2 ? '重なる副題' : n === 5 ? '開幕ドリームランド' : '二期' + n],
		[9307, '架空の冒険譚～長い副題の物語～', '架空の冒険譚長い副題の物語', '2023', '10', 1, 25, n => '冒険' + n],
		[9308, '架空の冒険譚～長い副題の物語～ 2nd season', '架空の冒険譚長い副題の物語2ndseason', '2024', '10', 26, 50, n => '冒険' + n],
		[9309, '架空の抗争作品', '架空の抗争作品', '2021', '4', 1, 24, n => '抗争' + n],
		[9310, '架空の抗争作品 決戦編', '架空の抗争作品決戦編', '2023', '1', 25, 37, n => '抗争' + n],
		[9311, '架空の抗争作品 終章編', '架空の抗争作品終章編', '2026', '10', 38, 50, n => '抗争' + n],
		[9312, '架空の科学作品', '架空の科学作品', '2019', '7', 1, 24, n => '科学' + n],
		[9313, '架空の科学作品 石の戦い', '架空の科学作品石の戦い', '2021', '1', 1, 11, n => '石' + n],
		[9314, '架空の科学作品 新しい海', '架空の科学作品新しい海', '2023', '4', 1, 11, n => '海' + n],
		[9315, '架空の科学作品 新しい海(第2クール)', '架空の科学作品新しい海第2クール', '2023', '10', 12, 22, n => '海' + n],
		[9316, '架空の航海作品', '架空の航海作品', '2024', '4', 1, 3, n => ['UNKNOWN SEA', 'LONG VOYAGE', '嵐の夜'][n - 1]],
		[9317, '架空の航海作品(第2期)', '架空の航海作品第2期', '2025', '4', 4, 6, n => ['星の港', '霧の島', '帰り道'][n - 4]]
	];
	for (const [tid, name, key, year, month, first, last, subtitle] of works) {
		title.run(tid, name, key, year, month);
		for (let n = first; n <= last; n++) episode.run(tid, n, subtitle(n), subtitle(n).toLowerCase().replaceAll(' ', ''));
	}
	db.prepare('UPDATE titles SET short_title = ? WHERE tid = ?').run('架空の抗争作品(2)', 9310);
	db.prepare('UPDATE titles SET short_title = ? WHERE tid = ?').run('架空の抗争作品(3)', 9311);
	for (const [number, tid] of [[2, 9313], [3, 9314], [4, 9315]]) {
		db.prepare('UPDATE titles SET short_title = ? WHERE tid = ?').run('架空の科学作品(' + number + ')', tid);
	}
	// Only the first season is listed under the short title.
	db.prepare('INSERT INTO aliases VALUES (?,?)').run(9307, '架空の冒険譚');
	db.prepare('INSERT INTO dictionary_meta VALUES (?,?)').run('published', JSON.stringify({ generation: 'remake', source: 'syobocal-official-titlelookup' }));
	db.close();
}

const csA = { id: 'CS999', name: '局A', type: 'CS', nid: 7, sid: 999 };
const animax = { id: 'BS236', name: '局B', type: 'BS', nid: 4, sid: 236 };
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
		const result = resolver.resolve(program({ title: '架空の魔法作品 #02', fullTitle: '架空の魔法作品 #02', episode: 2,
			subTitle: 'スタッフ', channel: csA, start: at(2026, 10, 18, 21, 30) }));
		assert.equal(result.classification, 'multiple');
		assert.deepEqual(result.competitiveTids.sort(), [9301, 9302]);
		assert.equal(result.heldForSafety, true);
		assert.equal(result.metaTitle, null);
	});

	await t.test('the production year in the description chooses the remake', () => {
		const result = resolver.resolve(program({ title: '架空の魔法作品 #1', fullTitle: '🈟🈑架空の魔法作品 #1', episode: 1,
			detail: '#1\nあらすじ…\n原作:作者A/制作:2026年', channel: animax, start: at(2026, 11, 7, 22, 0) }));
		assert.equal(result.classification, 'confirmed');
		assert.equal(result.selectedTid, 9302);
		assert.equal(result.metaTitle, '架空の魔法作品(2026) #1「新作の第一話」');
	});

	await t.test('the production year keeps an original rerun on the original', () => {
		const result = resolver.resolve(program({ title: '架空の魔法作品 一挙放送(1) 第1～10話', fullTitle: '架空の魔法作品 一挙放送(1) 第1～10話',
			episode: '1-10', detail: '#1～10\n原作:作者A/制作:1994年/全49話', channel: animax, start: at(2026, 10, 17, 11, 0), seconds: 18000 }));
		assert.equal(result.classification, 'confirmed');
		assert.equal(result.selectedTid, 9301);
	});

	await t.test('episodes beyond the remake and broadcasts before it stay on the original', () => {
		const late = resolver.resolve(program({ title: '架空の魔法作品 #11', fullTitle: '架空の魔法作品 #11', episode: 11,
			channel: csA, start: at(2026, 12, 20, 5, 0) }));
		assert.equal(late.selectedTid, 9301);
		const before = resolver.resolve(program({ title: '架空の魔法作品 #02', fullTitle: '架空の魔法作品 #02', episode: 2,
			channel: csA, start: at(2025, 3, 2, 5, 0) }));
		assert.equal(before.selectedTid, 9301);
	});

	await t.test('a continuously numbered episode moves to the season that has the number', () => {
		const stated = resolver.resolve(program({ title: '架空の転生作品 #83', fullTitle: '架空の転生作品 #83', episode: 83,
			detail: '第83話\n制作:2026年', channel: animax, start: at(2026, 7, 18, 20, 0) }));
		assert.equal(stated.selectedTid, 9304);
		assert.equal(stated.classification, 'confirmed');
		const unstated = resolver.resolve(program({ title: '架空の転生作品 #83', fullTitle: '架空の転生作品 #83', episode: 83,
			channel: csA, start: at(2026, 7, 18, 20, 0) }));
		// Only the fourth season has #83, so the number alone names it.
		assert.equal(unstated.selectedTid, 9304);
		assert.equal(unstated.classification, 'confirmed');
		const early = resolver.resolve(program({ title: '架空の転生作品 #05', fullTitle: '架空の転生作品 #05', episode: 5,
			channel: csA, start: at(2026, 7, 18, 20, 0) }));
		assert.equal(early.selectedTid, 9303);
		// A short title that only the first season is listed under still leads to the others.
		const short = (numbers, episode) => resolver.resolve(program({ title: '架空の冒険譚', fullTitle: '架空の冒険譚 ' + numbers, episode,
			channel: csA, start: at(2026, 12, 1, 13, 0) })).selectedTid;
		assert.deepEqual([short('#45・#46', '45,46'), short('#45', 45), short('#5・#6', '5,6')], [9308, 9308, 9307]);
		// Works with names of their own are told by the numbers in their short titles; a mark or a slot name may come first.
		const named = (title, episode) => resolver.resolve(program({ title, fullTitle: title + ' #' + episode, episode,
			channel: csA, start: at(2026, 12, 1, 13, 0) })).selectedTid;
		assert.deepEqual([named('架空の抗争作品', 26), named('🅊架空の抗争作品', 40), named('空想アワー 架空の抗争作品', 40), named('架空の抗争作品', 3)],
			[9310, 9311, 9311, 9309]);
		// "第N期" of works listed under names of their own: by the subtitle, or by where the numbering starts over.
		const season = (number, episode, subTitle = '') => resolver.resolve(program({ title: `架空の科学作品第${number}期`,
			fullTitle: `架空の科学作品第${number}期 #${episode}`, episode, subTitle, channel: csA, start: at(2026, 12, 1, 13, 0) })).selectedTid;
		assert.deepEqual([season(2, 5, '石5'), season(3, '13,14', '海13／海14'), season(3, 3), season(3, 15)], [9313, 9315, 9314, 9315]);
		assert.deepEqual([season(3, 3, '別の副題'), season(3, '11,12'), season(4, 1)], [null, null, null], 'undecided ones stay undecided');
		// Without an episode number, a whole subtitle in the title or on a line of the description gives it.
		const unnumbered = (title, detail = '') => {
			const result = resolver.resolve(program({ title, fullTitle: title, episode: null, subTitle: '', detail, channel: csA, start: at(2026, 12, 1, 13, 0) }));
			return [result.selectedTid, result.episodeConfirmed && result.episodeIdentity.canonicalHint];
		};
		assert.deepEqual(unnumbered('架空の航海作品', 'ＣＨＡＰＴＥＲ：２　ＬＯＮＧ　ＶＯＹＡＧＥ\n◇出演者'), [9316, 'dict:2']);
		assert.deepEqual(unnumbered('架空の航海作品「霧の島」'), [9317, 'dict:5'], 'the subtitle also tells the season');
		assert.deepEqual(unnumbered('架空の航海作品', '嵐の夜を越えた一行は港を目指す。'), [9316, false], 'words inside a synopsis are not a subtitle');
	});

	await t.test('a quoted subtitle of the broadcast episode names the season', () => {
		const fields = { title: 'アニメ　架空の学園作品！同好会　２期', channel: csA, start: at(2026, 10, 7, 23, 30) };
		const quoted = resolver.resolve(program({ ...fields, fullTitle: fields.title + '　第２話', episode: 2,
			detail: '第２話「重なる副題」\n◇番組内容\n舞台の「学園C」。' }));
		assert.equal(quoted.classification, 'confirmed');
		assert.equal(quoted.selectedTid, 9306);
		// A synopsis naming another episode's subtitle is not evidence.
		const other = resolver.resolve(program({ ...fields, fullTitle: fields.title + '　第３話', episode: 3,
			detail: '第３話\n前回の「重なる副題」に続き…' }));
		assert.notEqual(other.selectedTid, 9306);
	});
});

test('series projection gives a rerun the work of its recent first broadcast', async t => {
	const { createSeriesService } = require('../lib/series-service');
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-rerun-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const file = path.join(root, 'dictionary.sqlite');
	writeDictionary(file);
	const first = program({ title: '架空の魔法作品 #05', fullTitle: '架空の魔法作品 #05', episode: 5,
		detail: '原作:作者A/制作:2026年', channel: csA, start: at(2026, 11, 8, 21, 30), recorded: '/fixture/first.ts' });
	const rerun = program({ title: '架空の魔法作品 #05', fullTitle: '架空の魔法作品 #05', episode: 5,
		channel: csA, start: at(2026, 11, 12, 5, 0), recorded: '/fixture/rerun.ts' });
	const stale = program({ title: '架空の魔法作品 #05', fullTitle: '架空の魔法作品 #05', episode: 5,
		channel: csA, start: at(2026, 12, 20, 5, 0), recorded: '/fixture/stale.ts' });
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
	assert.equal(placed.get(first.start), 'syobocal:9302');
	assert.equal(placed.get(rerun.start), 'syobocal:9302');
	// More than two weeks later the first broadcast is no longer evidence.
	assert.equal(placed.has(stale.start), false);
});
