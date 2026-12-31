'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { createSeriesService, refreshThumbnailView } = require('./series-service');
const { captureInputs, captureUpdate, assertCaptureCurrent, projectionIdentity, stableJson, fileState, busy } = require('./series-input-context');
const { createSeriesManualStore } = require('./series-manual-store');
const { buildEvents } = require('./series-projector');
const { createMatchCache } = require('./series-match-cache');
const { browseDictionary } = require('./series-dictionary-view');
const reservedSeriesName = require('./reserved-series-name');
const { candidates: renameCandidates } = require('./recorded-series-name');
const fs = require('node:fs');
const path = require('node:path');
const { buildLibrary, libraryPage, tsEvidence, episodeProgram, UNCLASSIFIED } = require('./library-view');
const { episodesAround } = require('./next-episode');
const { saveProgramMetadata } = require('./library-program');
const { readNameAgain } = require('./library-mp4-name');
const { duplicates, episodeGaps, hasEnded, isComplete } = require('./series-coverage');

const started = performance.now();
let service;
let snapshot;
let overview;
let backfill;
const seriesById = new Map();
const attentionById = new Map();
const eventLocations = new Map();
const identitiesBySeries = new Map();
const attentionLocations = new Map();
const listRows = new Map();

function summary(item) {
	const { episodes, description, ...rest } = item;
	return rest;
}
function batchRenameCandidates() {
	const byRecording = new Map();
	for (const series of snapshot.series) {
		for (const entry of renameCandidates(series)) {
			byRecording.set(entry.id, byRecording.has(entry.id) ? null : entry);
		}
	}
	return { entries: [...byRecording.values()].filter(Boolean) };
}
// MP4s placed on a confirmed episode of a work, the same rule as for TS recordings.
function mp4RenameCandidates(seriesId, options) {
	if (!options.libraryPath) return { entries: [] };
	const entries = [];
	for (const work of libraryProjection(options).works.values()) {
		if (work.id === UNCLASSIFIED) continue;
		const id = work.id.replace(/^tid:/u, 'syobocal:');
		if (seriesId !== null && seriesId !== id && seriesId !== work.id) continue;
		const series = seriesById.get(id) || seriesById.get(work.id);
		const byKey = new Map((series?.episodes || []).map(episode => [episode.key, episode]));
		for (const episode of work.episodes.values()) {
			if (!episode.confirmed || (episode.number == null && !episode.label)) continue;
			const original = byKey.get(episode.key);
			const number = episode.number ?? null;
			const info = { number, label: episode.label, subtitle: original ? original.dictionarySubtitle ?? null : episode.subtitle ?? null,
				first: number != null && series?.episodeBoundaries?.first === number,
				last: number != null && series?.episodeBoundaries?.last === number };
			for (const file of episode.files) if (file.kind === 'mp4') {
				entries.push({ id: file.id, kind: 'mp4', key: episode.key, title: series?.title || work.title, epgSubtitle: null, episodes: [info] });
			}
		}
	}
	return { entries };
}
function pageView(input, base, libraryRows, options) {
	const filter = input.mode === 'attention' ? 'attention' : input.filter || 'all';
	if (!['all', 'recordings', 'reservations', 'attention', ...COVERAGE_FILTERS].includes(filter)) throw Object.assign(new Error('一覧フィルターが不正です'), { statusCode: 400 });
	const size = input.view === 'card' && filter !== 'attention' ? 25 : 50;
	const page = input.page === undefined ? 1 : Number(input.page);
	if (!Number.isSafeInteger(page) || page < 1) throw Object.assign(new Error('ページ指定が不正です'), { statusCode: 400 });
	const query = String(input.q || '').normalize('NFKC').toLowerCase();
	if (query.length > 512) throw Object.assign(new Error('検索文字列が長すぎます'), { statusCode: 400 });
	const listed = libraryRows || listRows.get(filter);
	const rows = filter === 'attention' ? listed.filter(item => !query || String(item.title || '').normalize('NFKC').toLowerCase().includes(query)) :
		searchSeries(listed, query, options);
	const total = rows.length;
	let selected = rows.slice((page - 1) * size, page * size);
	// How many episodes are missing, counted from the first episode and from the first one held.
	if (filter === 'all') selected = selected.map(row => {
		const gaps = episodeGaps(fullSeries(row.id, options));
		return { ...row, gapCounts: { all: gaps.all.length, inner: gaps.inner.length } };
	});
	return { ...base, series: filter === 'attention' ? [] : selected, attention: filter === 'attention' ? selected : [],
		pagination: { filter, page, pageSize: size, total, totalPages: Math.ceil(total / size), hasMore: page * size < total } };
}
// Rebuilt when the projection or either ledger changes; MP4 links use the
// resolver of the published projection.
let libraryCache = null;
function readStamped(file) {
	try {
		const stat = fs.statSync(file);
		return { stamp: [stat.size, stat.mtimeMs, stat.ino].join(':'), read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
	} catch (error) {
		if (error.code === 'ENOENT') return { stamp: 'none', read: () => [] };
		throw error;
	}
}
// What the MP4 ledger should take over from the TS recordings and does not hold yet.
// The WUI saves it: this worker can be stopped at any time, and must not hold a ledger's lock.
function libraryEvidence(options) {
	if (!options.libraryPath) return [];
	const { works, rows, recorded, channels } = libraryProjection(options);
	const evidence = tsEvidence(works, [...rows.values()], recorded);
	const unsaved = [...rows.values()].filter(row => !row.program).map(({ id, path: filename, name }) => ({ id, path: filename, name }));
	const captured = options.getSchedule();
	if (unsaved.length) saveProgramMetadata(unsaved, recorded,
		captured ? captured.programs() : channels.filter(channel => Array.isArray(channel?.programs)), options.getMatches());
	for (const { id, program } of unsaved) {
		if (!program) continue;
		const fields = { ...evidence.get(id), program };
		if (program.detail || program.description) delete fields.episodeProgram;
		evidence.set(id, fields);
	}
	return [...evidence];
}
let librarySchedule = null;
let libraryScheduleRevision = 0;
let libraryRecorded = null;
let libraryRecordedRevision = 0;
function libraryProjection(options) {
	const recordedFile = options.ledgerPaths?.recorded;
	// The projection already holds the parsed ledger and schedule. Reading them here again would keep second copies.
	const ledger = options.getRecorded();
	if (ledger !== libraryRecorded) {
		libraryRecorded = ledger;
		libraryRecordedRevision++;
	}
	const mp4 = readStamped(options.libraryPath || (recordedFile ? path.join(path.dirname(recordedFile), 'library-mp4.json') : '/nonexistent'));
	const captured = options.getSchedule();
	if (captured !== librarySchedule) {
		librarySchedule = captured;
		libraryScheduleRevision++;
	}
	const schedule = captured || !options.schedulePath ?
		{ stamp: 'captured:' + libraryScheduleRevision, read: () => captured?.channels || [] } : readStamped(options.schedulePath);
	const stamp = [snapshot.generatedAt, snapshot.manualGeneration, libraryRecordedRevision, mp4.stamp, schedule.stamp].join('|');
	if (libraryCache?.stamp !== stamp) {
		const rows = libraryRecorded;
		const libraryRows = mp4.read();
		const mp4Rows = Array.isArray(libraryRows) ? libraryRows.filter(row => row && typeof row.path === 'string')
			.map(row => ({ ...row, name: readNameAgain(row.name) })) : [];
		const { resolver } = service.getResolverResources();
		let channels = [];
		try { channels = schedule.read(); } catch {}
		channels = [...(Array.isArray(channels) ? channels : []), ...rows.map(row => row?.channel)];
		libraryCache = { stamp, rows: new Map(mp4Rows.map(row => [row.id, row])), recorded: rows, channels, works: buildLibrary({
			series: snapshot.series,
			mp4Overrides: options.libraryManualState.mp4Overrides,
			recorded: rows,
			mp4Rows,
			recordedPaths: new Map(rows.filter(row => row?.id && typeof row.recorded === 'string')
				.map(row => [String(row.id), row.recorded])),
			channels,
			resolve: program => resolver.resolve(program),
			getTitle: tid => resolver.getDictionaryTitle(tid),
			getDictionaryEpisodes: tid => resolver.getDictionaryEpisodes(tid),
			getDramaWork: id => options.libraryManualState.localSeries[id] || resolver.getDramaWork(id)
		}) };
	}
	return libraryCache;
}
function libraryView(input, options) {
	if (input.around) {
		const projection = libraryProjection(options);
		return episodesAround(projection.works, input.around, input.id, projection.rows,
			work => seriesById.get(work.id) || seriesById.get('syobocal:' + work.tid));
	}
	if (input.fileId) {
		const projection = libraryProjection(options);
		if (!projection.byFile) {
			projection.byFile = new Map();
			for (const work of projection.works.values()) {
				const series = work.id === UNCLASSIFIED ? null : {
					id: work.id.replace(/^tid:/u, 'syobocal:'), title: work.title, tid: work.tid, firstYear: work.firstYear
				};
				for (const episode of work.episodes.values()) {
					for (const file of episode.files) {
						if (file.kind !== 'mp4') continue;
						projection.byFile.set(file.id, { series, episode: series ? episode.number : null, subtitle: series ? episode.subtitle : null, linkSource: file.linkSource,
							program: episodeProgram(projection.rows.get(file.id), work, episode) });
					}
				}
			}
		}
		const item = projection.byFile.get(input.fileId);
		if (!item) throw Object.assign(new Error('対象のMP4が見つかりません。'), { statusCode: 404 });
		return { schemaVersion: 1, manualGeneration: snapshot.manualGeneration, ...item };
	}
	return { schemaVersion: 1, generatedAt: snapshot.generatedAt, availability: snapshot.availability,
		...libraryPage(libraryProjection(options).works, input) };
}
function librarySeries(work, original) {
	const mp4 = new Set(), missingMp4 = new Set();
	let latestStart = 0;
	const byKey = new Map((original?.episodes || []).map(episode => [episode.key, episode]));
	for (const episode of work.episodes.values()) {
		const { files: sourceFiles, ...fields } = episode;
		const files = [...new Map(sourceFiles.map(file => [file.kind + ':' + (file.id || file.recordedId), file])).values()];
		for (const file of files) if (file.kind === 'mp4') {
			(file.fileMissing ? missingMp4 : mp4).add(file.id);
			latestStart = Math.max(latestStart, file.start || 0);
		}
		const existing = byKey.get(episode.key);
		const thumbnailUrl = existing?.thumbnailUrl || files.find(file => file.kind === 'mp4')?.thumbnailUrl || null;
		const base = existing || { ...fields, displaySubtitle: fields.subtitle, events: [], recordings: [], reservations: [], virtual: files.length === 0 };
		byKey.set(episode.key, { ...base, thumbnailUrl, libraryFiles: files, ...(fields.splitMp4 ? { splitMp4: true } : {}) });
	}
	if (!original && !mp4.size && !missingMp4.size) return null;
	const episodes = [...byKey.values()].sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity));
	const available = episodes.filter(episode => episode.confirmed && Number.isFinite(episode.number) &&
		(episode.splitMp4 || episode.libraryFiles?.some(file => !file.fileMissing)));
	const known = episodes.filter(episode => episode.confirmed && Number.isFinite(episode.number));
	const counts = original?.counts || { recordings: 0, currentRecordings: 0, reservations: 0, currentEpisodes: 0,
		episodes: 0, knownEpisodes: known.length, dictionaryEpisodes: known.length };
	return {
		...(original || { id: work.tid != null ? 'syobocal:' + work.tid : work.id, tid: work.tid, title: work.title, firstYear: work.firstYear, source: work.source, libraryOnly: true }),
		episodes,
		representativeThumbnailUrl: original?.representativeThumbnailUrl || episodes.find(episode => episode.thumbnailUrl)?.thumbnailUrl || null,
		counts: { ...counts, mp4: mp4.size, ...(missingMp4.size ? { missingMp4: missingMp4.size } : {}) },
		latestAvailableEpisode: available.length ? available.at(-1).number : original?.latestAvailableEpisode ?? null,
		libraryLatestAt: latestStart
	};
}
function libraryOverview(options) {
	const projection = libraryProjection(options);
	if (projection.overview) return projection.overview;
	const rows = new Map(listRows.get('all').map(item => [item.id, item]));
	const hidden = new Set(snapshot.hiddenSeries.map(item => item.tid));
	for (const work of projection.works.values()) {
		if (work.id === UNCLASSIFIED) continue;
		const original = seriesById.get(work.id);
		if (original?.hidden || hidden.has(work.tid)) continue;
		if (![...work.episodes.values()].some(episode => episode.files.some(file => file.kind === 'mp4'))) continue;
		const item = librarySeries(work, original);
		rows.set(item.id, summary(item));
	}
	const latest = item => Math.max(item.latestRecordingAt || 0, item.libraryLatestAt || 0);
	projection.overview = [...rows.values()].sort((a, b) => latest(b) - latest(a) ||
		a.title.localeCompare(b.title, 'ja') || a.id.localeCompare(b.id));
	return projection.overview;
}
// A work with everything known about it: its MP4s too, when the library is in use.
function fullSeries(id, options) {
	const works = options.libraryPath ? libraryProjection(options).works : new Map();
	const original = seriesById.get(id);
	const work = works.get(id) || works.get(id.replace(/^syobocal:/u, 'tid:'));
	return work && librarySeries(work, original) || original;
}
// 'gaps' counts from the first episode, 'gaps-inner' from the first one held.
// 'complete-open' has every known episode too, but not a known last one.
const COVERAGE_FILTERS = ['gaps', 'gaps-inner', 'complete', 'complete-open', 'duplicates'];
let coverageCache = null;
function coverageRows(input, source, options) {
	if (coverageCache?.source !== source) {
		const { resolver } = service.getResolverResources();
		coverageCache = { source, rows: source.map(row => {
			const series = fullSeries(row.id, options);
			return { row, gaps: episodeGaps(series), complete: isComplete(series), duplicates: duplicates(series),
				ended: hasEnded(series, series.tid != null ? resolver?.getDictionaryTitle(series.tid) : null) };
		}) };
	}
	const { rows } = coverageCache;
	if (input.filter === 'complete' || input.filter === 'complete-open') {
		return rows.filter(entry => entry.complete && entry.ended === (input.filter === 'complete')).map(entry => entry.row);
	}
	if (input.filter === 'duplicates') {
		return rows.filter(entry => entry.duplicates.episodes).sort((a, b) => b.duplicates.recordings - a.duplicates.recordings)
			.map(entry => ({ ...entry.row, duplicates: entry.duplicates }));
	}
	return rows.map(({ row, gaps }) => ({ ...row, gapEpisodes: input.filter === 'gaps' ? gaps.all : gaps.inner }))
		.filter(row => row.gapEpisodes.length);
}
const searchText = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
// Everything a work can be found by besides its title: year, channels, programme names, subtitles
// and programme details (cast, staff). Spaces are ignored, as names are spaced differently.
let searchCache = null;
function seriesSearchText(id, options) {
	const stamp = [snapshot.generatedAt, snapshot.manualGeneration, options.libraryPath ? libraryProjection(options).stamp : ''].join('|');
	if (searchCache?.stamp !== stamp) searchCache = { stamp, texts: new Map() };
	if (!searchCache.texts.has(id)) {
		const series = fullSeries(id, options);
		const parts = new Set([series.firstYear && series.firstYear + '年']);
		for (const episode of series.episodes) {
			parts.add(episode.displaySubtitle);
			for (const event of episode.events) for (const value of [event.fullTitle, event.subTitle, event.detail, event.channel?.name]) parts.add(value);
		}
		searchCache.texts.set(id, [...parts].filter(Boolean).map(searchText).join('\n'));
	}
	return searchCache.texts.get(id);
}
// Every word must be found; works found by their title come first.
function searchSeries(rows, query, options) {
	const words = query.split(/\s+/u).filter(Boolean);
	if (!words.length) return rows;
	const byTitle = [], byContent = [];
	for (const row of rows) {
		const title = searchText(row.title);
		if (words.every(word => title.includes(word))) byTitle.push(row);
		else if (words.every(word => title.includes(word) || seriesSearchText(row.id, options).includes(word))) byContent.push(row);
	}
	return [...byTitle, ...byContent];
}
function attachLibraryFiles(result, input, options) {
	if (!options.libraryPath || !['series', 'event'].includes(input.mode)) return result;
	const works = libraryProjection(options).works;
	if (result.series.length) return { ...result, series: result.series.map(item =>
		works.has(item.id) ? librarySeries(works.get(item.id), item) : item) };
	const work = input.mode === 'series' && typeof input.id === 'string' &&
		(works.get(input.id) || works.get(input.id.replace(/^syobocal:/u, 'tid:')));
	const item = work?.libraryOnly && librarySeries(work);
	return item ? { ...result, series: [item] } : result;
}
function view(input, generation, options) {
	const base = { manualGeneration: snapshot.manualGeneration, schemaVersion: 1, generatedAt: snapshot.generatedAt, availability: snapshot.availability,
		summary: snapshot.summary, hiddenSeries: snapshot.hiddenSeries, generation };
	if (input.mode === 'series') {
		if (seriesById.has(input.id)) {
			const item = seriesById.get(input.id);
			// Skipped reservations are listed only on request, apart from the episodes and counts.
			const skipped = input.skipped === '1' ? service.getSkippedReservations(input.id) : null;
			return { ...base, series: [skipped ? { ...item, skippedReservations: skipped } : item], attention: [] };
		}
		if (input.event) return view({ mode: 'event', event: input.event }, generation, options);
		return { ...base, series: [], attention: [] };
	}
	if (input.mode === 'attention' && !input.id) return pageView(input, base);
	if (input.mode === 'attention') return { ...base, series: [], attention: attentionById.has(input.id) ? [attentionById.get(input.id)] : [] };
	if (input.mode === 'event' || input.mode === 'events') {
		const keys = input.mode === 'event' ? [input.event] : input.eventKeys;
		if (!Array.isArray(keys) || keys.length > 10000 || keys.some(key => typeof key !== 'string' || key.length > 512)) {
			throw Object.assign(new Error('イベント指定が不正です'), { statusCode: 400 });
		}
		if (input.mode === 'event') {
			const location = eventLocations.get(keys[0]);
			if (location) return { ...base, series: [location[0].series], attention: [] };
			const group = attentionLocations.get(keys[0]);
			return group ? { ...base, series: [], attention: [group] } : { ...base, series: [], attention: [] };
		}
		const selected = new Map();
		const groups = new Map();
		for (const key of new Set(keys)) {
			for (const location of eventLocations.get(key) || []) {
				const { series, episode, event } = location;
				if (!selected.has(series.id)) selected.set(series.id, { ...summary(series), episodes: new Map() });
				const target = selected.get(series.id);
				if (!target.episodes.has(episode.key)) target.episodes.set(episode.key, { ...episode, events: [], recordings: [], reservations: [] });
				target.episodes.get(episode.key).events.push(event);
			}
			const group = attentionLocations.get(key);
			if (group) {
				if (!groups.has(group.id)) groups.set(group.id, { ...group, events: [] });
				groups.get(group.id).events.push(group.eventsByKey.get(key));
			}
		}
		return { ...base, series: Array.from(selected.values(), item => ({ ...item, episodes: Array.from(item.episodes.values()) })),
			attention: Array.from(groups.values(), ({ eventsByKey, ...group }) => group) };
	}
	if (input.mode === 'full') return { ...snapshot, series: snapshot.series.filter(item => item.counts.currentRecordings > 0), generation };
	const coverage = COVERAGE_FILTERS.includes(input.filter);
	const rows = options?.libraryPath && input.includeLibrary === true && input.mode === 'overview' &&
		(!input.filter || input.filter === 'all' || coverage) ? libraryOverview(options) : null;
	return pageView(input, base, coverage ? coverageRows(input, rows || listRows.get('all'), options) : rows, options);
}

function pruneHiddenTids(context, series, options) {
	if (!context.db || !context.manualState.hiddenTids.length) return null;
	const active = new Set(series.filter(item => item.tid > 0 && item.counts.currentRecordings > 0).map(item => item.tid));
	if (context.manualState.hiddenTids.every(tid => active.has(tid))) return null;
	const writer = createSeriesManualStore({ path: options.manualPath, beforeWrite() { assertCaptureCurrent(context, options); } });
	return writer.pruneHiddenTids(active) ? writer.exportState() : null;
}

function pruneCapturedHiddenTids(context, series, options) {
	const manualState = pruneHiddenTids(context, series, options);
	if (!manualState) return;
	const stamp = fileState(options.manualPath, false);
	const actual = createSeriesManualStore({ path: options.manualPath }).exportState();
	if (stableJson(manualState) !== stableJson(actual) ||
		JSON.stringify(stamp) !== JSON.stringify(fileState(options.manualPath, false))) throw busy();
	const restamp = signature => {
		const [files] = JSON.parse(signature);
		return JSON.stringify([files.map(file => file[0] === options.manualPath ? stamp : file)]);
	};
	Object.assign(context, { manualState, signature: restamp(context.signature), readSignature: restamp(context.readSignature) });
}

async function start(attempt = 0) {
	const options = { ...workerData.options, progLookupPath: workerData.progLookupPath };
	const captured = captureInputs(options);
	options.libraryManualState = captured.manualState;
	options.getRecorded = () => captured.inputs.recorded || [];
	options.getMatches = () => captured.inputs.match || [];
	// Without Syobocal the projection does not read the schedule.
	options.getSchedule = () => options.useSyobocal !== false && options.schedulePath ? captured.schedule : null;
	captured.builtEvents = buildEvents(captured.inputs);
	let identity;
	parentPort.postMessage({ captured: true, signature: captured.signature });
	const matchCache = options.matchCachePath ? createMatchCache(options, captured) : null;
	service = createSeriesService({ ...options, matchCache, inputContext: captured, progLookupStore: captured.progLookupStore,
		manualStore: createSeriesManualStore({ path: options.manualPath, initialState: captured.manualState, readOnly: true }), throwOnFailure: true });
	snapshot = service.getSnapshot();
	if (snapshot.availability.status === 'unavailable' && !service.getMetrics()) throw new Error(snapshot.availability.message);
	if (pruneHiddenTids(captured, snapshot.series, options)) {
		service.close();
		if (attempt >= 2) throw Object.assign(new Error('投影入力が更新されました。再生成します。'), { statusCode: 503 });
		return start(attempt + 1);
	}
	snapshot.manualGeneration = captured.manualState.generation;

	function indexSnapshot() {
		const projectedAt = performance.now();
		const nextSeries = new Map(snapshot.series.map(item => [item.id, item]));
		for (const [id, series] of seriesById) {
			if (nextSeries.get(id) === series) continue;
			seriesById.delete(id);
			identitiesBySeries.delete(id);
			for (const episode of series.episodes) for (const event of episode.events) eventLocations.delete(event.key);
		}
		for (const series of snapshot.series) {
			if (seriesById.get(series.id) === series) continue;
			seriesById.set(series.id, series);
			const tid = Number(series.tid);
			const identities = new Set();
			if (Number.isSafeInteger(tid) && tid > 0) identitiesBySeries.set(series.id, identities);
			for (const episode of series.episodes) for (const event of episode.events) {
				if (!eventLocations.has(event.key)) eventLocations.set(event.key, []);
				eventLocations.get(event.key).push({ series, episode, event });
				if (!identitiesBySeries.has(series.id)) continue;
				const source = captured.builtEvents.events.get(event.key);
				for (const id of [...source.ids, ...source.recordingIds]) if (id) identities.add(id);
			}
		}
		// A recording ID shared by different TIDs cannot be used by the organizer.
		const recordingIdentities = new Map();
		for (const { id, tid, title } of snapshot.series) for (const recordingId of identitiesBySeries.get(id) || []) {
			const previous = recordingIdentities.get(recordingId);
			if (previous && previous[1] !== Number(tid)) recordingIdentities.set(recordingId, null);
			else if (!recordingIdentities.has(recordingId)) recordingIdentities.set(recordingId, [recordingId, Number(tid), title || '']);
		}
		const nextAttention = new Map(snapshot.attention.map(group => [group.id, group]));
		for (const [id, group] of attentionById) {
			if (nextAttention.get(id) === group) continue;
			attentionById.delete(id);
			for (const event of group.events) attentionLocations.delete(event.key);
		}
		for (const group of snapshot.attention) {
			if (attentionById.get(group.id) === group) continue;
			attentionById.set(group.id, group);
			// A private index; never serialized into a public response.
			Object.defineProperty(group, 'eventsByKey', { value: new Map(group.events.map(event => [event.key, event])) });
			for (const event of group.events) attentionLocations.set(event.key, group);
		}
		overview = { series: snapshot.series.filter(item => item.counts.currentRecordings > 0).map(summary), attention: snapshot.attention.map(group => ({
			id: group.id, kind: group.kind, label: group.label, title: group.title,
			candidateTids: group.candidateTids, candidateSeriesIds: group.candidateSeriesIds,
			progLookupLabel: group.progLookupLabel, eventCount: group.events.length,
			selectionEvents: group.events.map(event => ({
				key: event.key, title: event.title, fullTitle: event.fullTitle, start: event.start,
				channelName: event.channel?.name || ''
			})),
			firstEventKey: group.events[0]?.key || null
		})) };
		const tie = (a, b) => a.title.localeCompare(b.title, 'ja') || a.id.localeCompare(b.id);
		const visible = overview.series.filter(item => item.hidden !== true);
		const recordingOrder = (a, b) => Number(b.latestRecordingAt || 0) - Number(a.latestRecordingAt || 0) || tie(a, b);
		listRows.set('all', visible.filter(item => item.counts.currentRecordings > 0).sort(recordingOrder));
		listRows.set('recordings', visible.filter(item => item.counts.currentRecordings > 0).sort(recordingOrder));
		listRows.set('reservations', visible.filter(item => item.counts.reservations > 0).sort((a, b) =>
			Number(a.nextReservationAt || Number.MAX_SAFE_INTEGER) - Number(b.nextReservationAt || Number.MAX_SAFE_INTEGER) || tie(a, b)));
		listRows.set('attention', overview.attention.slice().sort(tie));
		const apiIndexMs = performance.now() - projectedAt;
		backfill = service.getBackfillRequests({ background: true });
		return { identities: [...recordingIdentities.values()].filter(Boolean), apiIndexMs };
	}

	function publication() {
		return {
			reservedSeriesNames: options.recordedSeriesTitleEnabled ? reservedSeriesName.createSnapshot(eventLocations, captured, options.manualPath, service.isCurrentPlacement) : null,
			metadata: { schemaVersion: 1, generatedAt: snapshot.generatedAt,
			availability: snapshot.availability, summary: snapshot.summary, hiddenSeries: snapshot.hiddenSeries, manualGeneration: snapshot.manualGeneration },
			backfill
		};
	}

	const { identities, apiIndexMs } = indexSnapshot();
	const cacheMetrics = matchCache ? matchCache.save() : {};
	matchCache?.release();
	const initial = publication();
	const workerTotalMs = performance.now() - started;
	parentPort.postMessage({ ready: true, ...initial, identities,
		metrics: { ...service.getMetrics(), ...cacheMetrics, apiIndexMs, generationMs: workerTotalMs - (cacheMetrics.cleanupMs || 0), workerTotalMs }, completedAt: Date.now() });
	// Titles are matched while the series is made or updated. Give the indexes back some time after that.
	setInterval(() => { service.releaseUnusedIndexes(); captured.schedule.releaseUnused(); }, workerData.releaseMs || 30000).unref();
	const writes = new Set(['setMp4Override', 'setManualOverride', 'setManualOverrides', 'removeManualOverride', 'removeWorkRule', 'setSeriesHidden']);
	let validation = null;
	let validationService = null;
	// The token of a correction takes matching the programme again, so only the event asked for gets one.
	function decorate(result, correctionKey) {
		const attach = event => {
			const decorated = { ...event };
			if (event.key === correctionKey) decorated.correctionToken = service.getCorrectionRevision({ eventKey: event.key });
			const id = event.resolution?.workRule?.id;
			if (id && captured.manualState.workRules[id]) decorated.ruleToken = require('node:crypto').createHash('sha256').update(stableJson(captured.manualState.workRules[id])).digest('hex');
			return decorated;
		};
		const decorateEpisode = episode => {
			const events = episode.events.map(attach);
			const byKey = new Map(events.map(event => [event.key, event]));
			return { ...episode, events, reservations: episode.reservations.map(event => byKey.get(event.key) || event) };
		};
		return { ...result,
			series: result.series?.map(item => item.episodes ? { ...item, episodes: item.episodes.map(decorateEpisode) } : item),
			attention: result.attention?.map(group => ({ ...group, dictionaryGeneration: captured.publication.generation,
				...(group.events ? { events: group.events.map(attach) } : {}) }))
		};
	}

	function conflict(message, contextToken, currentContext) {
		return Object.assign(new Error(message), { code: 'correction-changed', statusCode: 409, contextToken, currentContext });
	}
	function getValidation() {
		if (validation) {
			try { assertCaptureCurrent(validation, options); return validationService; } catch (_) { /* recapture below */ }
		}
		let next, resolverResources;
		try {
			assertCaptureCurrent(captured, options);
			next = { ...captured };
			resolverResources = service.getResolverResources;
		} catch (_) {
			next = captureInputs(options);
			next.builtEvents = buildEvents(next.inputs);
		}
		if (validationService) validationService.close();
		validation = next;
		const writer = createSeriesManualStore({ path: options.manualPath, initialState: next.manualState,
			beforeWrite(state, name, args) {
				assertCaptureCurrent(next, options, true);
				if (name === 'setMany') {
					if (args[0].some(key => state.overrides[key])) throw Object.assign(new Error('対象に個別の手動補正が追加されました'), { code: 'manual-overrides-conflict', statusCode: 409 });
					if (stableJson([state.overrides, state.workRules]) !== stableJson([next.manualState.overrides, next.manualState.workRules])) {
						throw Object.assign(new Error('最新の要確認一覧を確認中です'), { code: 'projection-pending', statusCode: 503 });
					}
				} else if (pendingCheck) pendingCheck(state);
			} });
		validationService = createSeriesService({ ...options, inputContext: next, progLookupStore: next.progLookupStore,
			manualStore: writer, resolverResources, validationOnly: true, completedSnapshot: snapshot, throwOnFailure: true });
		return validationService;
	}
	let pendingCheck = null;
	function operate(command, input) {
		if (command === 'setMp4Override') {
			const { id, seriesId, episode, manualGeneration, remove } = input;
			if (!options.libraryPath || !readStamped(options.libraryPath).read().some(row => row?.id === id && /\.mp4$/iu.test(row.path))) {
				throw Object.assign(new Error('対象のMP4が見つかりません。'), { statusCode: 404 });
			}
			const writer = createSeriesManualStore({ path: options.manualPath });
			if (remove === true) return writer.setMp4Override(id, null, manualGeneration);
			const { resolver } = service.getResolverResources();
			const work = typeof seriesId === 'string' && (seriesId.startsWith('syobocal:') ?
				resolver.getDictionaryTitle(Number(seriesId.slice(9))) : seriesId.startsWith('local:') ?
				writer.getLocalSeries(seriesId) : resolver.getDramaWork(seriesId));
			if (!work) throw Object.assign(new Error('指定した作品が見つかりません。'), { statusCode: 400 });
			return writer.setMp4Override(id, { seriesId, episode }, manualGeneration);
		}
		if (command === 'setSeriesHidden') {
			const writer = createSeriesManualStore({ path: options.manualPath });
			const result = writer.setHiddenTid(input.tid, input.hidden);
			return { ...result, manualGeneration: writer.getGeneration() };
		}
		const current = getValidation();
		if (command === 'setManualOverrides') {
			if (Array.isArray(input.eventKeys) && input.eventKeys.some(key => validation.manualState.overrides[key])) throw Object.assign(new Error('対象に個別の手動補正が追加されました'), { code: 'manual-overrides-conflict', statusCode: 409 });
			if (projectionIdentity(validation, options) !== (identity ??= projectionIdentity(captured, options))) throw Object.assign(new Error('最新の要確認一覧を生成中です。生成完了後に再操作してください。'), { code: 'projection-pending', statusCode: 503 });
			if (input.dictionaryGeneration !== validation.publication.generation) throw conflict('作品辞書が更新されました。対象を再確認してください。');
			pendingCheck = null;
			const result = current.setManualOverrides(input);
			return { ...result, manualGeneration: current.getManualGeneration() };
		}
		if (command === 'dictionary') return current.getDictionaryView(input);
		if (command === 'searchTitles') return current.searchTitles(input.q, 20, input.kind);
		let contextToken;
		try { contextToken = current.getCorrectionRevision({ eventKey: input.eventKey }); }
		catch (error) { if (error.statusCode === 404) throw conflict('対象イベントが変更・消滅しました'); throw error; }
		const selection = { eventKey: input.eventKey, tid: input.tid, seriesId: input.seriesId, episode: input.episode ?? null, episodeKeys: input.episodeKeys };
		const check = state => {
			const base = current.getCorrectionRevision({ eventKey: input.eventKey }, state);
			if (command === 'removeWorkRule') {
				const context = current.getCorrectionContext(input.eventKey, state);
				const rule = context.rules.find(rule => rule.id === input.id);
				if (!rule || rule.token !== input.ruleToken) throw conflict('解除対象の作品ルールが変わりました。最新情報を確認してください。', base, context);
			}
			if (command === 'setManualOverride') {
				if (!input.validationToken || input.validationToken !== current.getCorrectionRevision(selection, state)) throw conflict('補正条件が変わりました。最新情報を再確認してください。', base, current.getCorrectionContext(input.eventKey, state));
			} else if (!input.contextToken || input.contextToken !== base) throw conflict('対象情報が変わりました。最新情報を再確認してください。', base, current.getCorrectionContext(input.eventKey, state));
		};
		check(validation.manualState);
		if (command === 'previewManualSelection') {
			const result = current.previewManualSelection(input);
			return { ...result, contextToken, validationToken: current.getCorrectionRevision(selection) };
		}
		pendingCheck = check;
		try {
			const result = command === 'removeManualOverride' ? current.removeManualOverride(input.eventKey) : current[command](input);
			return { ...result, manualGeneration: current.getManualGeneration() };
		} finally { pendingCheck = null; }
	}

	// Keep commands serialized even across the asynchronous freshness check.
	let commands = Promise.resolve();
	parentPort.on('message', message => {
		commands = commands.then(async () => {
			let rebuildRequired = false;
			try {
				const { id, command, input, generation } = message;
				let result;
				if (command === 'updateLedgers') {
					const began = performance.now();
					const next = captureUpdate(captured, options, input.signature);
					if (!next) {
						parentPort.postMessage({ id, update: { fullRequired: true } });
						return;
					}
					// Projection or publication can mutate this worker before replying.
					// A failed capture above leaves the published worker usable.
					rebuildRequired = true;
					const libraryState = signature => options.libraryPath && JSON.parse(signature)[0].find(([file]) => file === options.libraryPath);
					const libraryChanged = !isDeepStrictEqual(libraryState(captured.readSignature), libraryState(next.readSignature));
					const update = service.updateLedgers(next, (context, series) => pruneCapturedHiddenTids(context, series, options));
					snapshot = update.snapshot;
					identity = undefined;
					if (validationService) validationService.close();
					validation = validationService = null;
					const changed = update.changed || libraryChanged;
					const indexed = changed ? indexSnapshot() : {};
					parentPort.postMessage({ id, update: { ...publication(), ...indexed, signature: next.signature,
						changed,
						metrics: { ...update.metrics, apiIndexMs: indexed.apiIndexMs || 0, workerTotalMs: performance.now() - began } } });
					return;
				}
				if (command === 'view') {
					result = decorate(refreshThumbnailView(view(input, generation, options), seriesById, options.thumbnailDir),
						input.mode === 'event' ? input.event : null);
					if (input.includeLibrary === true) result = attachLibraryFiles(result, input, options);
				}
				else if (command === 'renameCandidates') result = batchRenameCandidates();
				else if (command === 'mp4RenameCandidates') result = mp4RenameCandidates(typeof input.seriesId === 'string' ? input.seriesId : null, options);
				else if (command === 'library') result = libraryView(input, options);
				else if (command === 'libraryEvidence') result = libraryEvidence(options);
				else if (command === 'repeatPlacements') result = require('./repeat-recording').placements(eventLocations, service.isCurrentPlacement);
				else if (command === 'dlnaRows') result = require('./dlna-table').placements(libraryProjection(options).works, UNCLASSIFIED);
				else if (command === 'browseDictionary') result = { schemaVersion: 1, ...browseDictionary(options, input, service.getDictionaryView) };
				else if (command === 'dictionary') result = { schemaVersion: 1, ...operate(command, input) };
				else if (command === 'searchTitles') result = { schemaVersion: 1, results: operate(command, input) };
				else if (writes.has(command) || command === 'previewManualSelection') result = { schemaVersion: 1, result: operate(command, input) };
				else throw Object.assign(new Error('Unknown series command'), { statusCode: 400 });
				// JSON construction stays off the WUI thread. Transfer bytes without a
				// structured clone of the full projection or another JSON parse.
				const bytes = new TextEncoder().encode(JSON.stringify(result));
				parentPort.postMessage({ id, body: bytes.buffer, manualGeneration: result.result?.manualGeneration }, [bytes.buffer]);
			} catch (error) {
				parentPort.postMessage({ id: message.id, error: { message: error.message, code: error.code, contextToken: error.contextToken, currentContext: error.currentContext, statusCode: error.statusCode || 500, ...(rebuildRequired ? { rebuildRequired: true } : {}) } });
				if (rebuildRequired) parentPort.close();
			}
		});
	});
}
if (workerData.dictionaryBrowse) {
	try {
		const result = browseDictionary(workerData.options, workerData.dictionaryBrowse);
		const bytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, ...result }));
		parentPort.postMessage({ body: bytes.buffer }, [bytes.buffer]);
	} catch (error) {
		parentPort.postMessage({ error: { message: error.message, statusCode: error.statusCode || 500 } });
	}
} else start().catch(error => parentPort.postMessage({ failure: { code: error.code, message: error.message } }));
