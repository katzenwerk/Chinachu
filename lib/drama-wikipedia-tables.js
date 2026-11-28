'use strict';

const { Parser } = require('htmlparser2');

const DRAMA = /テレビドラマ|連続ドラマ|放送日程|放送リスト/u;
const DATE = /(?:(?<year>19\d{2}|20\d{2})\s*(?:年|[-/.])\s*)?(?<month>\d{1,2})\s*(?:月|[-/.])\s*(?<day>\d{1,2})(?:\s*日)?/u;
const SECTION_EPISODES = /放送日程|放送リスト|放送回|放映リスト|各話|エピソード|放送記録|放送作品/u;
const SPECIAL_SECTION = /特別編|特別番組|スペシャル版|総集編/u;
const SEASON_LABEL = /(?:seasons?\s*|シーズン\s*|シリーズ\s*|(?<![A-Za-z])s\s*)(\d{1,2})(?!\d)|第\s*([\d一二三四五六七八九十]+)\s*(?:シリーズ|シーズン|期|部)|(\d{1,2})(?:st|nd|rd|th)\s+season/iu;
const PART_LABEL = /秋冬|前期|後期|夏編|冬編|春編|秋編|ファイナル/u;
const DOMESTIC_VERSION = /テレビドラマ|実写(?:版|ドラマ|化)|日本(?:版|のドラマ|ドラマ版)/u;
const OTHER_VERSION = /アニメ(?:ーション|版|化|シリーズ)?|(?:韓国|中国|台湾|米国|アメリカ|英国|海外|タイ|フランス)(?:版|ドラマ)|映画版|劇場版/u;

const norm = text => (text || '').normalize('NFKC').trim();
const shortTitle = text => norm(text).replace(/\s*\([^)]*(?:テレビドラマ|漫画|小説|映画|曖昧さ回避|アルバム|テレビ番組)[^)]*\)$/u, '');
const withoutPartSuffix = part => part.replace(/編$/u, '');

function key(text) {
	// Use Unicode case folding so edition keys derived from titles keep their previous form.
	return norm(text).replace(/[\p{Cased_Letter}\u0345]/gu, letter => {
		if (letter === 'ı') return letter;
		if (/[\u13a0-\u13ff\uab70-\uabbf]/u.test(letter)) return letter.toUpperCase();
		return letter.toUpperCase().toLowerCase().replace('ß', 'ss');
	}).replace(/[^\p{L}\p{N}]/gu, '');
}

function lines(text) {
	if (!text) return [];
	const parts = text.split(/\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/u);
	if (parts.at(-1) === '') parts.pop();
	return parts;
}

function parseHtml(source) {
	const root = { tag: 'document', attrs: {}, children: [] };
	const stack = [root];
	new Parser({
		onopentag(tag, attrs) {
			const element = { tag, attrs, children: [] };
			stack.at(-1).children.push(element);
			stack.push(element);
		},
		onclosetag() { stack.pop(); },
		ontext(text) { stack.at(-1).children.push(text); }
	}, { recognizeSelfClosing: true }).end(source);
	return root;
}

function textContent(node) {
	return node.children.map(child => typeof child === 'string' ? child : textContent(child)).join('');
}

function childElements(node) {
	return node.children.filter(child => typeof child !== 'string');
}

function* descendants(node, wanted, stop = []) {
	for (const child of childElements(node)) {
		if (wanted.includes(child.tag)) yield child;
		if (!stop.includes(child.tag)) yield* descendants(child, wanted, stop);
	}
}

function cellText(node, multiline = false) {
	const output = [];
	function visit(item) {
		if (typeof item === 'string') {
			output.push(item);
			return;
		}
		const marker = ['class', 'typeof', 'role'].map(field => item.attrs[field] || '').join(' ');
		if (['rt', 'rp', 'style', 'script', 'math', 'table'].includes(item.tag) ||
			/mw-ref\b|mw:Extension\/ref|reference\b|mw-editsection|sortkey|noprint/u.test(marker)) return;
		if (item.tag === 'br') {
			output.push('\n');
			return;
		}
		for (const child of item.children) visit(child);
		if (['li', 'p', 'div'].includes(item.tag)) output.push('\n');
	}
	for (const child of node.children) visit(child);
	return lines(output.join('').replaceAll('\u00a0', ' ')).map(line => line.trim().replace(/\s+/gu, ' '))
		.filter(Boolean).join(multiline ? '\n' : ' ');
}

function tableContext(root) {
	const headings = [];
	const content = [];
	for (const item of descendants(root, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'li', 'p'],
		['table', 'p', 'head', 'style', 'script'])) {
		if (/^h[1-6]$/u.test(item.tag)) {
			const level = Number(item.tag[1]);
			while (headings.length && headings.at(-1)[0] >= level) headings.pop();
			headings.push([level, cellText(item), item.attrs.id ?? null]);
		} else {
			content.push([item, [...headings]]);
		}
	}
	return content;
}

const sectionNames = headings => headings.map(([, title]) => title).filter(Boolean);

function spanNumber(cell, attribute) {
	const raw = cell.attrs[attribute];
	return /^\d+$/u.test(raw) && Number(raw) > 0 ? Math.min(Number(raw), 200) : 1;
}

function tableRows(table) {
	const rows = [];
	const pending = new Map();
	for (const row of descendants(table, ['tr'], ['table'])) {
		const cells = childElements(row).filter(cell => cell.tag === 'td' || cell.tag === 'th');
		if (!cells.length) continue;
		const grid = [];
		for (const [index, entry] of pending) {
			grid[index] = entry.cell;
			if (--entry.remaining === 0) pending.delete(index);
		}
		let index = 0;
		for (const cell of cells) {
			while (grid[index]) index++;
			const rowSpan = spanNumber(cell, 'rowspan');
			const colSpan = spanNumber(cell, 'colspan');
			const value = [cellText(cell, true), cell.tag, cell.attrs.scope, cell];
			for (let slot = index; slot < index + colSpan; slot++) {
				if (grid[slot]) continue;
				grid[slot] = value;
				if (rowSpan > 1) pending.set(slot, { remaining: rowSpan - 1, cell: value });
			}
			index += colSpan;
		}
		rows.push([grid, cells]);
	}
	return rows;
}

function numbered(raw) {
	if (/^\d+$/u.test(raw)) return Number(raw);
	const digits = '〇一二三四五六七八九';
	const digit = value => value.length === 1 && digits.includes(value) ? digits.indexOf(value) : null;
	if (raw.includes('十')) {
		const [left, right] = raw.split(/十(.*)/u);
		return (digit(left) ?? 1) * 10 + (digit(right) ?? 0);
	}
	return digit(raw);
}

function explicitSeason(text) {
	const match = SEASON_LABEL.exec(norm(text));
	return match ? numbered(match[1] || match[2] || match[3]) : null;
}

function yearIn(text) {
	const match = /(?<!\d)(19\d{2}|20\d{2})年/u.exec(norm(text));
	return match ? Number(match[1]) : null;
}

function headerType(value) {
	const text = norm(value);
	const segments = lines(text);
	if (segments.length === 2 && /サブタイトル|副題/u.test(segments[0])) {
		if (/ラテ欄|EPG/iu.test(segments[1])) return 'combined_subtitles';
		if (/TVer|配信|Hulu|FOD|U-NEXT/iu.test(segments[1])) return 'combined_streaming_subtitles';
	}
	if (/ラテ欄|新聞|番組表|EPG/iu.test(text) && !/放送日/u.test(text)) return 'epg_subtitle';
	if (/TVer|配信|U-NEXT|FOD|Hulu|Netflix|Lemino|Prime Video/iu.test(text) &&
		/タイトル|副題|題名|TVer|U-NEXT|FOD|Hulu|Netflix|Lemino|Prime Video|^配信$/iu.test(text) &&
		!/日|期間/u.test(text)) return 'streaming_subtitle';
	if (/放送日|放映日|初回放送|放送期間|放送日時|放送月日/u.test(text) &&
		!/再放送|遅れ|地域|放送局|チャンネル|曜日|放送時間|配信/u.test(text)) return 'airdate';
	if (/サブタイトル|副題|題名|タイトル/u.test(text) && !/シーズン|シリーズ|作品名|主題歌|原作/u.test(text)) {
		return /正式|公式(?:サブタイトル|副題)/u.test(text) ? 'formal_subtitle' : 'listed_subtitle';
	}
	if (/^(?:[＃#]|(?:放送|放映|各)?回|第?話|各話|話数|回数|回次|エピソード|エピソード番号|話No\.?)$/iu.test(text)) return 'episode';
	if (/^(?:シリーズ|シーズン|season)$/iu.test(text)) return 'season_column';
	if (/^(?:放送週|週|週数|放送週[・/]話数)$/u.test(text)) return 'week';
	return null;
}

function rowHeader(rows) {
	let headerCount = 0;
	for (const [grid, cells] of rows.slice(0, 5)) {
		const values = grid.filter(Boolean).map(value => value[0]);
		const recognized = values.some(headerType);
		if (headerCount && values.length && episodeLabel(values[0]) && cells.some(cell => cell.tag === 'td')) break;
		if (!recognized && (!cells.every(cell => cell.tag === 'th') || values.some(episodeLabel))) break;
		if (!recognized && (cells.some(cell => cell.attrs.scope === 'row') || headerCount && cells.length < 2)) break;
		headerCount++;
	}
	const headers = rows.slice(0, headerCount);
	const width = Math.max(0, ...headers.map(([grid]) => grid.length));
	const fields = {};
	for (let index = 0; index < width; index++) {
		const levels = [...new Set(headers.filter(([grid]) => grid[index]).map(([grid]) => grid[index][0]))];
		const label = levels.findLast(headerType);
		const column = label === undefined ? headerType(levels.join(' ')) : headerType(label);
		if (!column) continue;
		const slot = label !== undefined && column === 'streaming_subtitle' && fields[column] ? column + '.' + index : column;
		const current = fields[slot];
		if (!current || slot === 'episode' && current[1].includes('エピソード') && /話数|各話|放送回/u.test(label)) {
			fields[slot] = [index, levels.join(' / ')];
		}
	}
	return [headerCount, fields];
}

function episodeLabel(raw) {
	const label = norm(raw);
	if (!label || /休止|延期|放送なし/u.test(label)) return null;
	if (/\d+\s*(?:[-〜～~]|から)\s*(?:第\s*)?\d+(?:\s*話)?/u.test(label)) return { number: null, label, kind: 'range' };
	if (/^\d{1,4}$/u.test(label)) return Number(label) ? { number: Number(label), label, kind: 'normal' } : null;
	const match = /(?:第\s*)?([\d〇一二三四五六七八九十]{1,4})\s*(?:[話回夜幕章号]|限目)|(?:#|ep(?:isode)?\s*\.?\s*)\s*(\d{1,4})/iu.exec(label);
	const ordinal = /^[A-Za-z][A-Za-z ._:-]{0,33}\s*(\d{1,3})$/u.exec(label);
	const special = /特別|SP(?![\p{L}\p{N}_])|スペシャル|総集編|プロローグ/iu.test(label);
	if (!match && !ordinal && !special &&
		!/最終[話回]|前編|後編|中編|(?:final|last)\s+episode|episode\s*final|最後の/iu.test(label)) return null;
	return { number: match ? numbered(match[1] || match[2]) : ordinal ? Number(ordinal[1]) : null,
		label, kind: special ? 'special' : 'normal' };
}

function calendarDate(raw, anchor, previous, startMonth = null) {
	if (!raw) return [null, null, previous];
	const match = DATE.exec(norm(raw));
	if (!match) return [null, 'unparsed', previous];
	const month = Number(match.groups.month);
	const day = Number(match.groups.day);
	let year = Number(match.groups.year);
	let method = 'explicit';
	if (!year) {
		if (previous) {
			const rollover = previous.month >= 10 && month <= 3;
			year = previous.year + Number(rollover);
			method = rollover ? 'year-rollover' : 'previous-row';
		} else if (anchor) {
			const rollover = startMonth >= 10 && month <= 3;
			year = anchor + Number(rollover);
			method = rollover ? 'season-rollover' : 'season-context';
		} else {
			return [null, 'year-unresolved', previous];
		}
	}
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	if (year < 1 || year > 9999 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
		return [null, 'invalid', previous];
	}
	return [date.toISOString().slice(0, 10), method, { year, month }];
}

const findDates = text => [...text.matchAll(new RegExp(DATE, 'gu'))];
const tableCaption = table => {
	const caption = childElements(table).find(child => child.tag === 'caption');
	return caption ? cellText(caption) : '';
};

function subtitleClean(raw) {
	const title = [];
	for (const line of lines(raw)) {
		if (/^[→⇒]/u.test(line.trim())) break;
		title.push(line);
	}
	const text = title.join('\n').trim();
	return text && Array.from(text).length <= 220 ? text : null;
}

function parseSchedule(table, headings, anchor, startMonth, expectedSeason) {
	const title = [...sectionNames(headings), tableCaption(table)].join(' > ').replace(/^[ >]+|[ >]+$/gu, '');
	const grid = tableRows(table);
	const [count, fields] = rowHeader(grid);
	if (!SECTION_EPISODES.test(title) && !fields.episode) return null;
	const hasTitles = Object.keys(fields).some(name => /subtitles?$/u.test(name));
	const spans = {};
	for (const [, cells] of grid) {
		for (const cell of cells) {
			for (const attribute of ['rowspan', 'colspan']) {
				if (spanNumber(cell, attribute) > 1) spans[attribute] = (spans[attribute] || 0) + 1;
			}
		}
	}
	const profile = { context: title, headers: Object.fromEntries(Object.entries(fields).map(([field, [, label]]) => [field, label])),
		header_rows: count, span_cells: spans, content_rows: grid.length - count,
		anchor: headings.findLast(([, , id]) => id)?.[2] ?? null };
	if ((!fields.episode || !(hasTitles || fields.airdate)) && !(fields.week && fields.airdate)) {
		profile.reason = 'missing-semantic-columns';
		return [profile, []];
	}
	let previous = null;
	let sectionYear = anchor;
	const results = [];
	for (const [row] of grid.slice(count)) {
		const value = field => row[fields[field]?.[0]]?.[0] || null;
		const rawLabel = value('episode') || value('week');
		const rawDate = value('airdate');
		if (rawLabel && rawLabel === rawDate) {
			if (/^(?:19|20)\d{2}年$/u.test(norm(rawLabel))) {
				sectionYear = yearIn(rawLabel);
				previous = null;
			}
			continue;
		}
		const seasonLabel = norm(value('season_column'));
		const rowSeason = explicitSeason(seasonLabel) || (/^\d+$/u.test(seasonLabel) ? Number(seasonLabel) : null);
		if (expectedSeason && rowSeason !== null && rowSeason !== expectedSeason) continue;
		const episode = episodeLabel(rawLabel);
		if (!episode) {
			if (rawLabel && !/休止|延期|放送なし/u.test(norm(rawLabel))) profile.unparsed_episode_rows = true;
			continue;
		}
		if (!value('episode') && value('week') && episode.kind !== 'range') {
			episode.kind = 'range';
			episode.number = null;
		}
		const explicitYear = DATE.exec(norm(rawDate))?.groups.year;
		if (explicitYear) profile.first_explicit_year ??= Number(explicitYear);
		let date, method;
		[date, method, previous] = calendarDate(rawDate, sectionYear, previous, startMonth);
		let period = null;
		if (episode.kind === 'range') {
			const otherDates = findDates(norm(rawDate));
			const end = otherDates.length > 1 ? calendarDate(otherDates.at(-1)[0], sectionYear, previous, startMonth)[0] : null;
			period = [date, end];
			date = method = null;
		}
		if (SPECIAL_SECTION.test(title) && episode.kind === 'normal') episode.kind = 'special';
		const subtitles = Object.fromEntries(['formal_subtitle', 'listed_subtitle', 'epg_subtitle', 'streaming_subtitle']
			.map(field => [field, subtitleClean(value(field))]));
		const streams = Object.create(null);
		for (const field of Object.keys(fields)) {
			if (!field.startsWith('streaming_subtitle')) continue;
			const subtitle = subtitleClean(value(field));
			if (subtitle) streams[fields[field][1]] = subtitle;
		}
		for (const [field, secondary] of [['combined_subtitles', 'epg_subtitle'], ['combined_streaming_subtitles', 'streaming_subtitle']]) {
			const combined = lines(value(field));
			if (combined.length === 2) {
				subtitles.listed_subtitle ||= subtitleClean(combined[0]);
				subtitles[secondary] ||= subtitleClean(combined[1]);
				if (secondary === 'streaming_subtitle' && subtitles[secondary]) {
					streams[lines(fields[field][1]).at(-1)] ??= subtitles[secondary];
				}
			} else if (combined.length) {
				profile.combined_subtitle_unparsed = (profile.combined_subtitle_unparsed || 0) + 1;
			}
		}
		results.push({ ...episode, streaming_titles: streams, airdate: date, airdate_raw: rawDate, airdate_basis: method,
			broadcast_range: period, week_label: value('week'), row_season: rowSeason, ...subtitles });
	}
	return [profile, results];
}

function domesticBranch(headings, caption) {
	const sections = sectionNames(headings).map(norm);
	const index = sections.findIndex(name => DOMESTIC_VERSION.test(name));
	if (index !== -1) return JSON.stringify(sections.slice(0, index + 1));
	return DOMESTIC_VERSION.test(norm(caption)) ? JSON.stringify([...sections, norm(caption)]) : null;
}

const hasDomesticBranch = entries => entries.some(([table, headings]) => table.tag === 'table' && domesticBranch(headings, tableCaption(table)));
const editionYear = text => /版|テレビドラマ|シリーズ/u.test(text) ? yearIn(text) : null;

function scopeFor(target, headings, caption) {
	const texts = [...sectionNames(headings), caption];
	const section = texts.join(' > ');
	if (OTHER_VERSION.test(section) ||
		/^(?:キャスト|登場人物|出演者|主題歌|スタッフ|受賞|評価|関連商品|映像ソフト|放送局一覧)$/u.test(caption)) return [false, null, null];
	const expectedPart = PART_LABEL.exec(norm(target.name))?.[0];
	const pagePart = PART_LABEL.exec(norm(section))?.[0];
	if (pagePart && (!expectedPart || withoutPartSuffix(pagePart) !== withoutPartSuffix(expectedPart))) return [false, null, null];
	const season = texts.map(explicitSeason).findLast(value => value !== null) ?? null;
	const year = texts.map(yearIn).findLast(value => value !== null) ?? null;
	if (target.season !== null) {
		if (season !== null && target.season !== season || year !== null && year !== target.year) return [false, season, year];
	} else if (year !== null && year !== target.year && /版|テレビドラマ|シリーズ/u.test(section)) {
		return [false, season, year];
	}
	return [true, season, year];
}

module.exports = { DRAMA, DATE, SECTION_EPISODES, SPECIAL_SECTION, SEASON_LABEL, PART_LABEL, OTHER_VERSION,
	norm, key, shortTitle, withoutPartSuffix, lines, parseHtml, textContent, childElements, descendants, cellText,
	tableContext, sectionNames, tableRows, explicitSeason, yearIn, calendarDate, findDates,
	tableCaption, parseSchedule, domesticBranch, hasDomesticBranch, editionYear, scopeFor };
