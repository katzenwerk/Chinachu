'use strict';

const { sourceInfo } = require('./drama-wikipedia-client');
const { norm, key, shortTitle, withoutPartSuffix, parseHtml, textContent, tableContext, sectionNames, tableRows, childElements,
	descendants, cellText, explicitSeason, yearIn, SEASON_LABEL, PART_LABEL } = require('./drama-wikipedia-tables');

const DOMESTIC = /日本|NHK|テレビ|WOWOW|BS|MBS|ABC|TBS|CBC|TOKYO MX/iu;
const WORK_COLUMN = /^(?:作品名|番組名|ドラマ名|タイトル)$/u;
const STATION_COLUMN = /^(?:制作局|製作局|放送局|放送チャンネル)$/u;
const CATALOG_EXCLUDED = /映画版|劇場版|配信限定|再放送のみ|テレビアニメ/u;
const NOT_WORK = /^(?:\d{1,2}月(?:\d{1,2}日)?|\d{4}年|未定|TBA|なし)(?:$|[\s（(〜～-])|^(?:出演|主演|脚本|演出|監督|原作|原案|制作|放送|声の出演|職業)[:：]|^(?:会社員|公式サイト|テレビドラマ|連続ドラマ|単発ドラマ)$/u;
const PROGRAM_CREDIT = /\s+[-–—―]\s*(?=[^\n]*(?:制作|製作|企画|公式サイト)|$)|[-–—―]\s*(?=(?:制作|製作|企画)(?:協力|著作)?[:：])/u;
const PROGRAM_SEPARATOR = /\n|\s+[／/]\s+|(?<=」)\s*[、・]\s*(?=「)/u;
const trimQuotes = title => title.replace(/^[『』「」]+|[『』「」]+$/gu, '');
const withoutSeason = text => key(text.replace(new RegExp(SEASON_LABEL, 'giu'), ''));

function pageTitle(href) {
	if (!href?.startsWith('./') && !href?.startsWith('/wiki/')) return null;
	const pathname = href.split(/[?#]/u, 1)[0].replace(/^\.\/|^\/wiki\//u, '');
	const title = new URLSearchParams('title=' + pathname.replace(/[+&]/gu, mark => mark === '+' ? '%2B' : '%26'))
		.get('title').replaceAll('_', ' ');
	return title && !title.includes(':') ? title : null;
}

function editionKey(seed) {
	const part = PART_LABEL.exec(norm(seed.name))?.[0] || '';
	return seed.year + ':' + (seed.season || 0) + ':' + withoutPartSuffix(part);
}

function* catalogueNames(node, year) {
	// Nested lists contain credits and scheduling information.
	const lead = { ...node, children: [] };
	for (const child of node.children) {
		if (['ul', 'ol', 'dl'].includes(child.tag)) break;
		lead.children.push(child);
	}
	const text = cellText(lead, true).split(PROGRAM_CREDIT, 1)[0].replace(/\s*[（(]公式サイト[）)]\s*$/u, '');
	const links = Array.from(descendants(lead, ['a'], ['li', 'table', 'sup']));
	const labels = new Set(links.map(link => key(cellText(link))));
	const names = text.split(PROGRAM_SEPARATOR).flatMap(part => {
		const segments = part.split(/[／/]/u);
		return segments.length > 1 && segments.every(segment => labels.has(key(trimQuotes(segment)))) ? segments : [part];
	});
	for (const raw of names) {
		const name = trimQuotes(norm(raw));
		if (!name || name.includes('|') || NOT_WORK.test(name) || CATALOG_EXCLUDED.test(name)) continue;
		const statedYear = yearIn(name);
		if (statedYear && statedYear !== year) continue;
		const nameKey = key(name);
		const bareName = withoutSeason(name);
		const nameSeason = explicitSeason(name);
		const matches = new Map();
		for (const link of links) {
			const label = norm(cellText(link));
			const title = pageTitle(link.attrs.href);
			if (!title || !label || NOT_WORK.test(label) || NOT_WORK.test(title)) continue;
			const targetYear = yearIn(title);
			if (targetYear && targetYear !== year) continue;
			const targetSeason = explicitSeason(title);
			if (nameSeason !== null && targetSeason !== null && nameSeason !== targetSeason) {
				const range = /season\s*(\d+)\s*[-–]\s*(?:(?:season\s*)?(\d+))?\s*\)$/iu.exec(title);
				if (!range || !/エピソード一覧|各話一覧|放送リスト/u.test(title) ||
					Number(range[1]) > nameSeason || range[2] && nameSeason > Number(range[2])) continue;
			}
			const labelKey = key(label);
			const articleKey = key(shortTitle(title));
			if ((labelKey === nameKey || labelKey === bareName || nameKey.endsWith(labelKey) && Array.from(labelKey).length >= 3) &&
				(articleKey.startsWith(labelKey) || labelKey.startsWith(articleKey))) {
				matches.set(title, nameKey !== labelKey && !nameSeason && nameKey.endsWith(labelKey) ? label : name);
			}
		}
		yield matches.size === 1 ? matches.entries().next().value : [name, name];
	}
}

function discoveryCandidates(page, year) {
	const dateHeading = year + '年';
	const available = [];
	for (const [item, headings] of tableContext(parseHtml(page.html))) {
		const sections = sectionNames(headings);
		if (item.tag === 'table' && sections[0] === dateHeading) {
			let workIndex, stationIndex;
			for (const [row] of tableRows(item)) {
				row.forEach((field, index) => {
					if (field?.[1] !== 'th') return;
					if (WORK_COLUMN.test(norm(field[0]))) workIndex = index;
					if (STATION_COLUMN.test(norm(field[0]))) stationIndex = index;
				});
				const work = row[workIndex];
				const outlet = row[stationIndex];
				if (!work || !outlet || WORK_COLUMN.test(work[0]) || STATION_COLUMN.test(outlet[0])) continue;
				const network = outlet[0];
				if (DOMESTIC.test(network)) {
					for (const [title, name] of catalogueNames(work[3], year)) available.push([title, name, network, true]);
				}
			}
		} else if (item.tag === 'li' && sections[0] === dateHeading + 'のテレビドラマ' && sections.length > 1) {
			if (CATALOG_EXCLUDED.test(sections.join(' '))) continue;
			const supporting = childElements(item).filter(node => ['ul', 'ol', 'dl'].includes(node.tag))
				.some(sublist => childElements(sublist).some(row =>
					/^(?:\d{1,2}月|(?:放送|配信)[：:]|(?:脚本|主演|出演|演出|監督)[：:])/u.test(norm(cellText(row)))));
			const lead = cellText(item, true).split('\n', 1)[0];
			if (supporting || PROGRAM_CREDIT.test(lead)) {
				for (const [title, name] of catalogueNames(item, year)) available.push([title, name, sections[1], true]);
			}
		}
	}
	return available;
}

async function discover(client, year, bangumi) {
	const titles = [year + '年のテレビドラマ (日本)', '日本のテレビドラマ一覧 (' + Math.floor(year / 10) * 10 + '年代)'];
	const known = await client.revisions(titles);
	const found = new Map();
	const sources = [];
	const identity = item => JSON.stringify([item.title, editionKey(item)]);
	for (const page of known.values()) {
		if (!Object.hasOwn(page, 'pageid')) continue;
		const obj = await client.html(page);
		await client.retain(obj);
		const source = sourceInfo(obj);
		sources.push(source);
		for (const [title, name, network, listed] of discoveryCandidates(obj, year)) {
			const item = { title, name, year, season: explicitSeason(name), network, listed, discovery: source, routes: ['list'] };
			const id = identity(item);
			if (!found.has(id)) found.set(id, item);
		}
	}
	let continuation;
	do {
		const response = await client.action({ list: 'categorymembers', cmtitle: 'Category:' + year + '年のテレビドラマ',
			cmnamespace: 0, cmlimit: 500, ...continuation });
		for (const { title } of response.query.categorymembers) {
			const explicitYear = yearIn(title);
			if (CATALOG_EXCLUDED.test(title) || explicitYear && explicitYear !== year) continue;
			const item = { title, name: shortTitle(title), year, season: explicitSeason(title),
				network: null, listed: false, discovery: null, routes: ['category'] };
			const id = identity(item);
			if (found.has(id)) found.get(id).routes.push('category');
			else found.set(id, item);
		}
		continuation = response.continue;
	} while (continuation && Object.keys(continuation).length);
	for (const work of bangumi) {
		const title = work.title;
		if (CATALOG_EXCLUDED.test(title)) continue;
		const item = { title, name: title, year, season: work.season || explicitSeason(title),
			network: null, listed: false, discovery: null, routes: ['bangumi'] };
		const titleKey = withoutSeason(shortTitle(title));
		const matches = Array.from(found.values()).filter(entry => editionKey(entry) === editionKey(item) &&
			[entry.title, entry.name].some(name => withoutSeason(shortTitle(name)) === titleKey));
		const id = identity(item);
		if (matches.length !== 1 && !found.has(id)) found.set(id, item);
		const entry = matches.length === 1 ? matches[0] : found.get(id);
		(entry.bangumi ??= []).push(work);
		if (!entry.routes.includes('bangumi')) entry.routes.push('bangumi');
	}
	return [Array.from(found.values()), sources];
}

async function splitArticles(client, page, seeds, relatedByTitle, root) {
	const choices = new Set();
	const work = key(shortTitle(page.title));
	const wanted = new Set(seeds.map(seed => seed.season).filter(season => season !== null));
	for (const link of descendants(root, ['a'])) {
		const title = pageTitle(link.attrs.href);
		if (!title || title === page.title || !key(title).startsWith(work) ||
			!/エピソード一覧|各話一覧|放送リスト/u.test(title + textContent(link).trim())) continue;
		const seasons = Array.from(title.matchAll(/season\s*(\d+)/giu), match => Number(match[1]));
		if (wanted.size && seasons.length) {
			const compatible = Array.from(wanted).some(season => season >= seasons[0] &&
				(seasons.length === 1 || season <= seasons.at(-1)));
			if ((seasons.length > 1 || title.endsWith('-)')) && !compatible) continue;
		}
		choices.add(title);
		if (choices.size === 6) break;
	}
	for (const [title, metadata] of await client.revisions(Array.from(choices).filter(title => !relatedByTitle.has(title)))) {
		relatedByTitle.set(title, metadata);
	}
	const pages = [];
	const canonical = new Set();
	for (const title of choices) {
		const id = relatedByTitle.get(title)?.pageid;
		if (!id || id === page.id || canonical.has(id)) continue;
		canonical.add(id);
		const obj = await client.html(relatedByTitle.get(title));
		await client.retain(obj);
		pages.push(obj);
	}
	return pages;
}

module.exports = { CATALOG_EXCLUDED, NOT_WORK, editionKey, discoveryCandidates, discover, splitArticles };
