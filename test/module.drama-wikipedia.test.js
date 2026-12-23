'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { gzipSync } = require('node:zlib');
const { extractArticle } = require('../lib/drama-wikipedia-article');
const { discoveryCandidates } = require('../lib/drama-wikipedia-discovery');
const { parseHtml, tableContext } = require('../lib/drama-wikipedia-tables');
const { WikipediaClient, StopFetch } = require('../lib/drama-wikipedia-client');

test('Wikipedia HTML retains catalogue links, edition identity, and episode table details', async () => {
	const listing = { html: `<h2>2026年</h2><table><tr><th rowspan="2">放送局</th><th colspan="2">放送予定</th></tr>
		<tr><th>放送日</th><th>作品名</th></tr>
		<tr><td rowspan="2">架空テレビ</td><td>10月1日</td><td><a href="./架空の作品">架空の作品</a></td></tr>
		<tr><td>10月2日</td><td>架空の単発</td></tr></table>` };
	assert.deepEqual(discoveryCandidates(listing, 2026), [
		['架空の作品', '架空の作品', '架空テレビ', true],
		['架空の単発', '架空の単発', '架空テレビ', true]
	]);

	const page = { id: 101, title: '架空の作品', latest: { id: 201 }, html: `<table class="infobox">
		<tr><th>国・地域</th><td>日本</td></tr>
		<tr><th>放送局</th><td>架空テレビ</td></tr>
		<tr><th>放送期間</th><td>2026年10月1日 - 1月3日</td></tr></table>
		<h2 id="放送日程">放送日程</h2><table>
		<tr><th>話数</th><th>放送日</th><th>サブタイトル<br>EPG</th></tr>
		<tr><th>第1話</th><td>10月1日</td><td>始まり &amp; 続き<sup class="mw-ref">[1]</sup><br>番組表の副題</td></tr>
		<tr><th>最終話</th><td>1月3日</td><td>おわり</td></tr></table>` };
	const seed = { year: 2026, season: null, title: page.title, name: page.title, listed: true, network: '架空テレビ' };
	const previous = [{ key: '2026:0:legacy', season: null, title: page.title, identity: [2026, null, '', ''],
		candidates: [[2026, page.title, null, page.title]] }];
	const [editions, candidates, removed] = await extractArticle(page, tableContext(parseHtml(page.html)),
		async () => [], [seed], previous);
	assert.deepEqual(removed, []);
	assert.deepEqual(candidates[0].editionKeys, ['2026:0:legacy']);
	const [edition] = editions;
	assert.equal(edition.key, '2026:0:legacy');
	assert.equal(edition.replaceEpisodes, true);
	assert.equal(edition.metadata.last_air_date, '2027-01-03');
	assert.deepEqual(edition.episodes.map(row =>
		[row.label, row.airdate, row.airdate_basis, row.listed_subtitle, row.epg_subtitle, row.source_section]), [
		['第1話', '2026-10-01', 'season-context', '始まり & 続き', '番組表の副題', '放送日程'],
		['最終話', '2027-01-03', 'year-rollover', null, null, '放送日程']
	]);
});

test('Wikipedia update carries server cooldown and caches gzip HTML under the returned revision', async t => {
	const cache = await fs.mkdtemp(path.join(os.tmpdir(), 'chinachu-wikipedia-test-'));
	t.after(() => fs.rm(cache, { recursive: true, force: true }));
	const signal = new AbortController().signal;
	const throttled = new WikipediaClient({ cache }, signal, async url => {
		assert.equal(new URL(url).searchParams.get('maxlag'), '5');
		return { status: 200, headers: { 'retry-after': '120' },
			payload: Buffer.from(JSON.stringify({ error: { code: 'maxlag' } })) };
	});
	throttled.nextRequest = 0;
	const start = Date.now();
	await assert.rejects(throttled.action({}), StopFetch);
	assert.equal(throttled.stats.requests, 1);
	assert.ok(throttled.retryAfter >= start + 120_000);

	const latest = { id: 101, title: '架空の作品', html: '<p>本文</p>', latest: { id: 202 } };
	const client = new WikipediaClient({ cache }, signal, async url => {
		assert.match(url, /\/with_html$/u);
		return { status: 200, headers: { 'content-encoding': 'gzip' }, payload: gzipSync(JSON.stringify(latest)) };
	});
	client.nextRequest = 0;
	const page = { pageid: 101, title: latest.title, revisions: [{ revid: 201 }] };
	assert.deepEqual(await client.html(page), latest);
	assert.deepEqual(await fs.readdir(cache), ['page-101-202.json']);
	assert.deepEqual(await client.html({ ...page, revisions: [{ revid: 202 }] }), latest);
	assert.equal(client.stats.requests, 1);
	assert.equal(client.stats.revision_races, 1);
	assert.equal(client.stats.revision_hits, 1);
});
