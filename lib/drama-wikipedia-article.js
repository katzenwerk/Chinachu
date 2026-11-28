'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const { sourceInfo } = require('./drama-wikipedia-client');
const { editionKey } = require('./drama-wikipedia-discovery');
const { DRAMA, DATE, SECTION_EPISODES, SPECIAL_SECTION, PART_LABEL, OTHER_VERSION,
	norm, key, shortTitle, withoutPartSuffix, lines, parseHtml, cellText, tableContext, sectionNames,
	tableRows, explicitSeason, yearIn, calendarDate, findDates, tableCaption, parseSchedule,
	domesticBranch, hasDomesticBranch, editionYear, scopeFor } = require('./drama-wikipedia-tables');

const PERIOD_LABEL = /^(?:放送期間|放送日|初回放送日)$/u;
const COUNTRY_LABEL = /^(?:(?:制作|製作)?国(?:・地域)?|(?:制作|製作)地域)$/u;
const CHANNEL_LABEL = /^(?:放送局|放送チャンネル|放送ネットワーク)$/u;
const STREAMING = /配信|オンデマンド|Netflix|TVer|FOD|Hulu|Lemino|U-NEXT|Disney\+|Prime Video|ABEMA/iu;
const STREAM_ONLY = /独占配信|配信限定|配信のみ|ウェブドラマ|Webドラマ|ネットドラマ/iu;
const TV_NETWORK = /テレビ|WOWOWプライム|NHK|BS[1-9T]|TBS|MBS|ABC|CBC|TOKYO MX/iu;
const EMPTY_COUNTRY = /^(?:不明|未公表|未定|不詳|なし|[-―—?]+)$/u;
const COLLECTIVE_COUNT = /^(?:放送回数|話数|全話数|話数・回数)$/u;
const COMMON_FIELDS = /^(?:番組名|作品名|タイトル|別名|別題|通称|英題|ジャンル|放送国・地域)$/u;
const editionLabelKey = text => key(text.replace(/\s*[（(](?:続編|スピンオフ|特別編)[）)]$/u, ''));
const scopeKey = (season, part) => JSON.stringify([season, part]);
const candidateIdentity = seed => [seed.year, seed.title, seed.season, seed.name];
const candidateKey = seed => JSON.stringify(candidateIdentity(seed));

function boxSections(table, headings) {
	if (!/infobox|基礎情報/u.test(table.attrs.class || '')) return [];
	const blocks = [];
	let label = '';
	let medium = null;
	let fields = new Map();
	for (const [row] of tableRows(table)) {
		if (!row[0] || !row[1]) continue;
		const name = norm(row[0][0]);
		const value = norm(row[1][0]);
		if (row[0][3] === row[1][3]) {
			if (row[0][1] !== 'th' || !name) continue;
			if (fields.size) {
				blocks.push([label, medium, fields]);
				fields = new Map();
			}
			label = name;
			const section = lines(name)[0];
			if (['放送', 'テレビ放送'].includes(section)) medium = 'television';
			else if (['配信', 'ネット配信', '動画配信'].includes(section)) medium = 'streaming';
			else if (['製作', '制作'].includes(name) || OTHER_VERSION.test(name)) medium = null;
		} else if (name && value) {
			fields.set(name, value);
		}
	}
	if (fields.size) blocks.push([label, medium, fields]);

	const caption = tableCaption(table);
	const context = [...sectionNames(headings), caption];
	const records = [];
	for (const [label, blockMedium, fields] of blocks) {
		if (OTHER_VERSION.test([...context, label].join(' > ')) || /再放送|刊行|小説|漫画/u.test(label)) continue;
		let medium = blockMedium;
		const entries = Array.from(fields);
		let period = entries.find(([name]) => PERIOD_LABEL.test(name))?.[1] || '';
		if (!period) {
			period = entries.find(([name]) => ['配信期間', '配信日', '配信開始日'].includes(name))?.[1] || '';
			if (period) medium = 'streaming';
		}
		if (/地上波|BS放送|衛星放送|テレビ放送/u.test(label) || medium === 'streaming' &&
			(fields.get('放送枠') || entries.some(([name, value]) => ['放送局', '放送チャンネル'].includes(name) &&
				TV_NETWORK.test(value) && !STREAMING.test(value)))) medium = 'television';
		const season = [...context, label].map(explicitSeason).findLast(value => value !== null) ?? null;
		records.push({ label, medium, fields, period, season, branch: domesticBranch(headings, caption), headings });
	}
	return records;
}

function boxMetadata(records, anchor) {
	const result = { article_work_name: null, aliases: [], broadcast_channels: [], production_countries: [],
		broadcast_format: null, broadcast_status: null, first_air_year: null, first_air_date: null,
		last_air_date: null, declared_episode_count: null };
	for (const record of records) {
		for (const [label, value] of record.fields) {
			if (/^(?:番組名|作品名|タイトル)$/u.test(label) && !result.article_work_name) result.article_work_name = value;
			if (/^(?:別名|別題|通称|英題)$/u.test(label)) {
				for (const alias of lines(value)) {
					if (!result.aliases.includes(alias)) result.aliases.push(alias);
				}
			}
			if (CHANNEL_LABEL.test(label) && !result.broadcast_channels.length && record.medium !== 'streaming') {
				result.broadcast_channels = Array.from(new Set(lines(value)
					.filter(v => !STREAMING.test(v) || TV_NETWORK.test(v)).map(v => v.replace(/^放送[:：]\s*/u, ''))));
			}
			if (COUNTRY_LABEL.test(label)) {
				for (const country of lines(value)) {
					if (!result.production_countries.includes(country) && !EMPTY_COUNTRY.test(country)) result.production_countries.push(country);
				}
			}
			if (COLLECTIVE_COUNT.test(label) && result.declared_episode_count === null) {
				const match = /^(?:全)?\s*(\d{1,4})\s*(?:話|回)?$/u.exec(norm(value));
				if (match) result.declared_episode_count = Number(match[1]);
			}
		}
		const period = record.period;
		if (record.medium !== 'streaming') {
			if (/放送中|放映中/u.test(period)) result.broadcast_status = 'ongoing';
			else if (/放送予定|放映予定/u.test(period) && !DATE.test(period)) result.broadcast_status = 'upcoming';
		}
		if (!period || record.medium === 'streaming' || result.first_air_date) continue;
		const [start, end] = findDates(period);
		if (!start) continue;
		const [first, , previous] = calendarDate(start[0], anchor, null);
		result.first_air_date = first;
		result.first_air_year = first ? Number(first.slice(0, 4)) : yearIn(period);
		if (first && end && /[-〜～~－–—−]|から/u.test(period.slice(start.index + start[0].length, end.index))) {
			result.last_air_date = calendarDate(end[0], anchor, previous)[0];
		}
	}
	return result;
}

function broadcastEvidence(records) {
	let television = false;
	let streaming = false;
	for (const { fields, medium, period } of records) {
		const channels = lines(Array.from(fields).filter(([name]) => CHANNEL_LABEL.test(name)).map(([, value]) => value).join('\n'));
		const genre = fields.get('ジャンル') || '';
		const streamChannel = channels.some(value => STREAMING.test(value) && !TV_NETWORK.test(value));
		const streamOnly = medium === 'streaming' || STREAM_ONLY.test(channels.join('\n') + ' ' + genre);
		streaming ||= streamOnly;
		if (medium !== 'streaming') {
			television ||= channels.some(value => !STREAMING.test(value) || TV_NETWORK.test(value)) ||
				!streamOnly && !streamChannel && (['放送時間', '放送枠', '放送分'].some(name => fields.get(name)) ||
					medium === 'television' && Boolean(period));
		}
	}
	return [television, streaming];
}

function editionBlocks(origins, requireBranch, seed, pageTitle) {
	const workName = key(shortTitle(pageTitle));
	const seedName = key(shortTitle(seed.name));
	const namesEdition = record => [record.label, ...sectionNames(record.headings)]
		.some(label => editionLabelKey(label) === seedName);
	const named = seedName !== workName && origins.some(records => {
		const periods = new Set(records.filter(record => record.period && record.medium !== 'streaming').map(record => record.period));
		return records.some(record => record.period && namesEdition(record) &&
			(periods.size > 1 || record.branch === null && record.headings.length));
	});
	const options = new Map();
	const datedSeasons = new Map();
	const wantedPart = PART_LABEL.exec(norm(seed.name))?.[0] || '';
	function addOption(season, part, record, context) {
		const id = scopeKey(season, part);
		if (!options.has(id)) options.set(id, { season, part, sections: [] });
		options.get(id).sections.push([record, context]);
	}
	for (const records of origins) {
		const dates = records.filter(record => record.period);
		const variants = new Set(dates.filter(record => record.medium !== 'streaming')
			.map(record => scopeKey(record.season, key(record.label)))).size > 1;
		for (const record of dates) {
			const recordYear = yearIn(record.period) || sectionNames(record.headings).map(editionYear).findLast(Boolean);
			if (record.season && recordYear && record.medium !== 'streaming') datedSeasons.set(record.season, recordYear);
			if (requireBranch && !record.branch || recordYear && recordYear !== seed.year || named && !namesEdition(record)) continue;
			const part = PART_LABEL.exec(record.label + ' ' + sectionNames(record.headings).join(' '))?.[0];
			if (part && wantedPart && withoutPartSuffix(part) !== withoutPartSuffix(wantedPart)) continue;
			if (seed.season && record.season && seed.season !== record.season) continue;
			const season = record.season || seed.season;
			const context = [record];
			for (const common of records) {
				if (common === record || common.period || common.season !== null && common.season !== season ||
					common.medium === 'streaming' && record.medium !== 'streaming') continue;
				let fields = common.fields;
				if (record.medium === 'streaming') {
					fields = new Map(Array.from(fields).filter(([name]) => COUNTRY_LABEL.test(name) || COMMON_FIELDS.test(name)));
				} else if (variants && common.season === null) {
					fields = new Map(Array.from(fields).filter(([name]) =>
						COUNTRY_LABEL.test(name) || CHANNEL_LABEL.test(name) || COMMON_FIELDS.test(name)));
				}
				context.push({ ...common, fields });
			}
			addOption(season, part || wantedPart, record, context);
		}

		// Some boxes supply just the broadcaster or timeslot, with dates in a separate table.
		if (!dates.length && !named) {
			const scoped = records.filter(record => !requireBranch || record.branch);
			const record = scoped.find(record => broadcastEvidence([record]).some(Boolean) ||
				seed.listed && Array.from(record.fields.keys()).some(label => COUNTRY_LABEL.test(label)));
			if (record) addOption(seed.season, wantedPart, record, scoped);
		}
	}

	// Confirm the name and full period before using supplemental fields from a franchise summary.
	if (requireBranch) {
		for (const { sections } of options.values()) {
			for (const [primary, context] of sections) {
				if (!primary.period || primary.medium === 'streaming') continue;
				for (const summary of origins.flat()) {
					if (summary.branch || !/^ドラマ[:：]/u.test(summary.label) || summary.period !== primary.period) continue;
					const label = summary.label.replace(/^ドラマ[:：]\s*/u, '');
					if (!lines(label).some(line => [seedName, workName].includes(key(line)))) continue;
					const fields = new Map(Array.from(summary.fields).filter(([name]) => COLLECTIVE_COUNT.test(name)));
					if (fields.size) context.push({ ...summary, fields, period: '' });
				}
			}
		}
	}

	// A generic summary does not create an additional edition beside a scoped record.
	for (const [id, { season, part }] of options) {
		if (seed.season === null && season === null && Array.from(options.values()).some(other =>
			other.season !== null && other.part === part)) options.delete(id);
	}
	for (const [id, { season, part }] of options) {
		if (!wantedPart && !part && Array.from(options.values()).some(other =>
			other.season === season && other.part)) options.delete(id);
	}
	return [options, named, datedSeasons];
}

function selectEditionRecords(sections, year) {
	const television = sections.filter(([record, context]) => record.medium !== 'streaming' && broadcastEvidence(context)[0]);
	const nonStreaming = sections.filter(([record]) => record.medium !== 'streaming');
	const selected = television.length ? television : nonStreaming.length ? nonStreaming : sections;
	const metadata = selected.map(([, context]) => boxMetadata(context, year));
	if (new Set(metadata.map(meta => meta.first_air_date).filter(Boolean)).size > 1) return null;
	if (!metadata.length) metadata.push(boxMetadata([], year));
	const meta = {};
	for (const [field, value] of Object.entries(metadata[0])) {
		const values = metadata.map(record => record[field]);
		const unique = new Set(Array.isArray(value) ? values.flat() : values.filter(value => value !== null));
		meta[field] = Array.isArray(value) ? Array.from(unique) : unique.size === 1 ? unique.values().next().value : null;
	}
	const [isTelevision, isStreaming] = broadcastEvidence(sections.flatMap(([, context]) => context));
	meta.broadcast_format = isTelevision ? 'television' : isStreaming ? 'streaming' : null;
	return meta;
}

function expandPage(base, pageEntries, target, multi) {
	let episodes = [];
	const profiles = [];
	const structural = {};
	const fallbackTables = [];
	const rootHasBranch = hasDomesticBranch(pageEntries[0][1]);
	const count = name => { structural[name] = (structural[name] || 0) + 1; };
	for (const [page, entries] of pageEntries) {
		const isRelated = page.id !== base.id;
		const requireBranch = hasDomesticBranch(entries) || isRelated && rootHasBranch;
		let anchorFound = false;
		const branches = new Set();
		const pageEpisodes = [];
		const source = sourceInfo(page);
		for (const [table, headings] of entries) {
			const names = sectionNames(headings);
			const context = names.join(' > ');
			if (table.tag !== 'table') {
				if (table.tag === 'li' && DRAMA.test(context)) count('section_list_items');
				if (['li', 'p'].includes(table.tag) && SECTION_EPISODES.test(context) &&
					/第[0-9０-９一二三四五六七八九十]+話|(?:最終話|特別編).{0,25}放送/u.test(cellText(table))) count('episode_text_items');
				continue;
			}
			const caption = tableCaption(table);
			const [allowed, season, year] = scopeFor(target, headings, caption);
			if (!allowed) continue;
			const branch = domesticBranch(headings, caption);
			if (requireBranch && !branch || !isRelated && target.branches.size && !target.branches.has(branch)) continue;
			if (target.named && ![...names, caption].some(text => editionLabelKey(text) === target.named)) continue;
			const tableScope = context + ' > ' + caption;
			if (/再放送|映画版|劇場版|配信版|配信限定|配信日程|スピンオフ|オリジナルストーリー/u.test(tableScope) &&
				!SPECIAL_SECTION.test(tableScope)) continue;
			const parsed = parseSchedule(table, headings, year || target.year, target.startMonth, target.season);
			if (!parsed) continue;
			const [profile, rows] = parsed;
			if (profile.reason) count('unsupported_episode_tables');
			const explicitYear = profile.first_explicit_year;
			if (explicitYear && explicitYear !== target.year && !SPECIAL_SECTION.test(profile.context)) {
				count('different_year_tables');
				continue;
			}
			const seasonScoped = target.season !== null && season === target.season;
			const yearScoped = year === target.year || explicitYear === target.year;
			const rowScoped = target.season !== null && rows.some(row => row.row_season === target.season);
			const unnamedSeason = target.season === null && (year === target.year || season !== null && yearScoped);
			if (multi && !(seasonScoped || rowScoped || unnamedSeason || target.named)) {
				if (rows.length || !profile.reason) {
					count('unscoped_episode_tables');
					fallbackTables.push(rows);
				}
				continue;
			}
			anchorFound ||= seasonScoped || yearScoped;
			if (rows.length && branch) branches.add(branch);
			if (rows.length || profile.headers.week || profile.headers.episode ||
				SECTION_EPISODES.test(profile.context) && profile.headers.airdate) {
				profiles.push({ page_id: page.id, ...profile });
				for (const episode of rows) {
					if (rowScoped && !seasonScoped && episode.row_season !== target.season) continue;
					pageEpisodes.push({ ...episode, source, source_section: profile.anchor, source_headers: profile.headers,
						season: episode.row_season || season || target.season });
				}
			}
		}
		if (branches.size <= 1) episodes = episodes.concat(pageEpisodes);
		if (isRelated) count('related_pages_scanned');
		if (anchorFound) count('explicit_season_pages');
	}
	if (fallbackTables.length) structural.unscoped_rows = fallbackTables.reduce((sum, rows) => sum + rows.length, 0);
	if (multi && target.season === null) {
		const seasons = new Set(episodes.map(episode => episode.season).filter(season => season !== null));
		if (seasons.size) episodes = episodes.filter(episode => seasons.size === 1 && seasons.has(episode.season));
	}
	const unique = new Map();
	const conflicts = new Set();
	for (const episode of episodes) {
		const id = JSON.stringify([episode.kind, episode.number ?? episode.label]);
		const prior = unique.get(id);
		if (!prior) {
			unique.set(id, episode);
			continue;
		}
		const fields = ['airdate', 'broadcast_range', 'formal_subtitle', 'listed_subtitle', 'epg_subtitle', 'streaming_titles'];
		if (fields.some(field => !equal(prior[field], episode[field]))) conflicts.add(id);
		else if (episode.source.page_id < prior.source.page_id || episode.source.page_id === prior.source.page_id &&
			(episode.source_section || '') < (prior.source_section || '')) unique.set(id, episode);
		count('duplicate_rows_held');
	}
	return [Array.from(unique).filter(([id]) => !conflicts.has(id)).map(([, episode]) => episode), profiles, structural, conflicts];
}

function episodeSectionSeasons(entries) {
	const seasons = new Set();
	for (const [table, headings] of entries) {
		if (table.tag !== 'table') continue;
		const texts = [...sectionNames(headings), tableCaption(table)];
		const context = texts.join(' > ');
		if (!SECTION_EPISODES.test(context) || OTHER_VERSION.test(context)) continue;
		for (const text of texts) {
			const season = explicitSeason(text);
			if (season !== null) seasons.add(season);
		}
	}
	return seasons;
}

function priorCandidates(seeds, previous, unconfirmed) {
	const states = new Map(unconfirmed.map(item => [JSON.stringify(item.key), item.state]));
	return seeds.map(seed => {
		const identity = candidateIdentity(seed);
		const state = states.get(candidateKey(seed));
		const editions = state ? [] : previous.filter(old => old.candidates?.some(candidate => equal(identity, candidate)));
		return { seed, editionKeys: editions.map(old => old.key), state: state || 'unresolved' };
	});
}

async function extractArticle(obj, entries, loadRelated, seeds, previous, diagnostics = null) {
	let children;
	const availableSeasons = episodeSectionSeasons(entries);
	const origins = entries.filter(([table]) => table.tag === 'table')
		.map(([table, headings]) => boxSections(table, headings)).filter(records => records.length);
	const requireBranch = hasDomesticBranch(entries);
	const declaredSeasons = new Set(origins.flat().filter(record => record.season !== null &&
		(!requireBranch || record.branch)).map(record => record.season));
	const emitted = new Map();
	const remove = new Set();
	const candidates = [];
	const titleKeys = new Set(previous.map(old => key(old.title)));
	const sortedSeeds = seeds.toSorted((a, b) => Number(titleKeys.has(key(b.name))) - Number(titleKeys.has(key(a.name))) ||
		Number(Boolean(b.listed)) - Number(Boolean(a.listed)));
	for (const original of sortedSeeds) {
		const [options, named, datedSeasons] = editionBlocks(origins, requireBranch, original, obj.title);
		const originalKey = editionKey(original);
		const originalName = key(original.name);
		const prior = previous.filter(old => old.candidates?.some(candidate => equal(candidateIdentity(original), candidate)) ||
			old.key === originalKey && (!named || key(old.title) === originalName));
		if (!options.size && original.listed && !named && !datedSeasons.size) {
			const part = PART_LABEL.exec(norm(original.name))?.[0] || '';
			options.set(scopeKey(original.season, part), { season: original.season, part, sections: [] });
		}

		const accepted = [];
		const excluded = new Set();
		const identified = new Set();
		const versions = Array.from(options.values(), option => ({ ...option, meta: selectEditionRecords(option.sections, original.year) }));
		const televisionCount = versions.filter(({ meta }) => meta && meta.broadcast_format !== 'streaming').length;
		for (const { season, part, sections, meta } of versions) {
			if (!meta) continue;
			const namedWork = named ? key(shortTitle(original.name)) : '';
			let name = original.name;
			if (part && !PART_LABEL.test(norm(name))) name += ' ' + part;
			if (season !== null && original.season === null && televisionCount > 1 && !explicitSeason(name)) name += ' Season ' + season;
			let seed = { ...original, name, season };
			const branches = new Set(sections.map(([record]) => record.branch).filter(Boolean));
			if (branches.size > 1) continue;
			const countries = meta.production_countries.flatMap(field => field.split(/[、,・/／\n]+/u).map(norm))
				.filter(country => country && !EMPTY_COUNTRY.test(country));
			const foreign = countries.length && !countries.some(country => /日本(?!語)|(?<![\p{L}\p{N}_])Japan(?![\p{L}\p{N}_])/iu.test(country));
			if (foreign || meta.broadcast_format === 'streaming') {
				excluded.add(scopeKey(season, withoutPartSuffix(part)));
				continue;
			}
			if (!sections.length && !seed.listed) continue;
			const hasNetwork = seed.network && !STREAMING.test(seed.network);
			if (!meta.broadcast_format && hasNetwork) meta.broadcast_format = 'television';

			const target = { ...seed, startMonth: meta.first_air_date ? Number(meta.first_air_date.slice(5, 7)) : null,
				branches, named: namedWork };
			const multi = new Set([...availableSeasons, ...datedSeasons.keys()]).size > 1 || options.size > 1;
			if (!children) children = (await loadRelated()).map(page => [page, tableContext(parseHtml(page.html))]);
			const [episodes, profiles, structural, conflicts] = expandPage(obj, [[obj, entries], ...children], target, multi);
			if (diagnostics) {
				diagnostics('extract_unscoped_tables', structural.unscoped_episode_tables || 0);
				diagnostics('extract_conflicting_rows', conflicts.size);
				diagnostics('extract_unsupported_tables', (structural.unsupported_episode_tables || 0) +
					profiles.filter(profile => profile.unparsed_episode_rows).length);
			}
			if (!episodes.length && !meta.first_air_year && !meta.declared_episode_count) continue;
			if (!meta.first_air_date) {
				const starts = new Set(episodes.filter(episode => episode.kind === 'normal' && episode.number === 1 &&
					episode.airdate?.slice(0, 4) === String(seed.year)).map(episode => episode.airdate));
				if (starts.size === 1) {
					meta.first_air_date = starts.values().next().value;
					meta.first_air_year = seed.year;
				}
			}
			if (!meta.broadcast_channels.length && hasNetwork) meta.broadcast_channels = [seed.network];

			const pageSeason = explicitSeason(obj.title);
			const statedSeason = pageSeason === season || sections.some(([record]) => record.season === season) ||
				episodes.some(episode => episode.row_season === season) || profiles.some(profile => explicitSeason(profile.context) === season);
			if (original.lookupTitle && (meta.first_air_year !== seed.year || pageSeason && season && pageSeason !== season)) continue;
			// The Bangumi season is search input. Confirm it against Wikipedia before accepting it.
			if (seed.season && original.bangumi?.length && !statedSeason) continue;

			let identity = [seed.year, season, withoutPartSuffix(part), namedWork];
			let id = editionKey(seed);
			if (named) id += '~' + createHash('sha256').update(namedWork).digest('hex').slice(0, 24);
			let stable = prior.find(old => equal(old.identity, identity) || !old.identity && old.key.split(':')[2] === identity[2] &&
				old.season === season && (!named || key(old.title) === identity[3])) ||
				previous.find(old => equal(old.identity, identity));
			if (!stable && namedWork && season !== null && statedSeason) {
				const sameNamed = previous.filter(old => equal(old.identity, [seed.year, null, identity[2], namedWork]) &&
					old.firstAirDate && old.firstAirDate === meta.first_air_date);
				if (sameNamed.length === 1) {
					[stable] = sameNamed;
					identity = stable.identity;
					seed = { ...seed, season: null };
				}
			}
			if (stable) {
				id = stable.key;
			} else if (season !== null && televisionCount === 1 && !part) {
				// Preserve a legacy unnumbered edition when its identity is corroborated.
				const legacy = prior.find(old => !old.identity && old.season === null && key(old.title) === originalName &&
					old.firstAirDate && old.firstAirDate === meta.first_air_date);
				if (legacy) id = legacy.key;
			}
			const existing = previous.find(old => old.key === id);
			if (existing && (existing.identity ? !equal(existing.identity, identity) : !prior.includes(existing))) continue;
			identified.add(scopeKey(season, identity[2]));
			accepted.push(id);
			if (!emitted.has(id)) {
				meta.broadcast_identity = identity;
				meta.candidate_keys = [];
				const parsed = profiles.filter(profile => !profile.reason);
				const replaceEpisodes = Boolean(parsed.length && !structural.unscoped_rows && !conflicts.size &&
					!parsed.some(profile => profile.unparsed_episode_rows) &&
					(episodes.length || !parsed.some(profile => profile.content_rows)));
				emitted.set(id, { key: id, seed, metadata: meta, episodes, replaceEpisodes });
			}
			emitted.get(id).metadata.candidate_keys.push(candidateIdentity(original));
		}

		const state = excluded.size && !accepted.length && excluded.size === options.size ? 'excluded' : 'unresolved';
		candidates.push({ seed: original, editionKeys: accepted, state });
		for (const old of prior) {
			if (accepted.includes(old.key)) continue;
			const oldPart = old.identity?.[2] ?? old.key.split(':')[2];
			const scopedRejection = excluded.has(scopeKey(old.season, oldPart)) ||
				state === 'excluded' && old.season === null && !oldPart;
			const knownScope = !oldPart && !old.identity?.[3];
			const split = old.season === null && knownScope && (identified.size > 1 || identified.size && excluded.size);
			const absent = knownScope && old.season !== null && identified.size && !declaredSeasons.has(old.season) &&
				!availableSeasons.has(old.season) && Array.from(datedSeasons.values()).includes(original.year);
			if (scopedRejection || split || absent) remove.add(old.key);
		}
	}
	return [Array.from(emitted.values()), candidates, Array.from(remove).filter(id => !emitted.has(id)).sort()];
}

module.exports = { extractArticle, candidateIdentity, candidateKey, priorCandidates };
