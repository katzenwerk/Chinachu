'use strict';

// The episodes before and after the one being played, with the files to play them from.
const { UNCLASSIFIED } = require('./library-view');
const { episodeStartSeconds } = require('../next-web/services/episode-start');
const { hasOpenTsIssues } = require('../next-web/services/ts-analysis-review');

// Enough to reach every episode of a usual season from any of them.
const NEARBY = 12;
const fileKey = file => file.kind + ':' + (file.kind === 'ts' ? file.recordedId : file.id);

// The work of a file and, nearest first, the confirmed episodes on both sides that have files.
// mp4Rows: the rows of the MP4 ledger by ID. getSeries(work): the series, for its reservations.
function episodesAround(works, kind, id, mp4Rows, getSeries = () => null) {
	const wanted = kind + ':' + id;
	for (const work of works.values()) {
		if (work.id === UNCLASSIFIED) continue;
		const numbers = new Map(), files = new Map(), entries = new Map();
		for (const episode of work.episodes.values()) {
			if (!episode.confirmed || !Number.isFinite(episode.number)) continue;
			if (!entries.has(episode.number)) entries.set(episode.number, episode);
			for (const file of episode.files) {
				if (file.fileMissing) continue;
				const key = fileKey(file);
				files.set(key, file);
				if (!numbers.has(key)) numbers.set(key, new Set());
				numbers.get(key).add(episode.number);
				// An MP4 of several episodes ("#01-#04") that was not cut is listed with one of them.
				const name = file.kind === 'mp4' ? mp4Rows.get(file.id)?.name : null;
				const range = name && !name.splitTail && /^(\d+)-(\d+)$/u.exec(name.episode ?? '');
				if (range) for (let number = +range[1]; number <= +range[2]; number++) numbers.get(key).add(number);
			}
		}
		if (!numbers.has(wanted)) continue;
		const sorted = key => [...numbers.get(key)].sort((a, b) => a - b);
		const current = sorted(wanted);
		const held = new Map();
		for (const key of numbers.keys()) for (const number of numbers.get(key)) {
			if (!held.has(number)) held.set(number, []);
			held.get(number).push(key);
		}
		const group = number => ({ number, subtitle: entries.get(number)?.subtitle || null, files: held.get(number).map(key => {
			const file = files.get(key);
			return { kind: file.kind, id: String(file.kind === 'ts' ? file.recordedId : file.id), episodes: sorted(key), start: file.start ?? null,
				channelName: file.channelName || file.channel || '', channelId: file.channelId || null, durationSeconds: file.durationSeconds };
		}) });
		const all = [...held.keys()].sort((a, b) => a - b);
		const playing = files.get(wanted);
		return { title: work.title, current, durationSeconds: playing.durationSeconds,
			names: current.map(number => entries.get(number)?.subtitle || null), following: following(work, current.at(-1), getSeries(work)),
			next: all.filter(number => number > current.at(-1)).slice(0, NEARBY).map(group),
			previous: all.filter(number => number < current[0]).slice(-NEARBY).reverse().map(group) };
	}
	return { title: '', current: [], next: [], previous: [] };
}

// What is known of the episode after this one, for when there is no file of a later one.
function following(work, number, series) {
	if (work.lastEpisode != null && number >= work.lastEpisode) return { last: true };
	const known = [...work.episodes.values()].filter(episode => episode.confirmed && episode.number > number)
		.map(episode => episode.number).sort((a, b) => a - b)[0] ?? null;
	const reserved = (series?.episodes || []).filter(episode => episode.confirmed && episode.number > number)
		.flatMap(episode => (episode.reservations || []).filter(event => event.end > Date.now())
			.map(event => ({ number: episode.number, start: event.start })))
		.sort((a, b) => a.number - b.number || a.start - b.start)[0];
	return { number: known, ...(reserved ? { reserved } : {}) };
}

function programText(row) {
	const program = row?.program || row?.episodeProgram || row;
	return String(program?.detail || program?.description || '').replace(/\s+/gu, ' ').trim();
}

// Where an episode starts in a file of several: an estimate, 0 when there is none.
function startIn(file, number, row) {
	if (file.kind === 'ts') return row ? episodeStartSeconds(file.episodes, number, row) : 0;
	return file.durationSeconds > 0 ? Math.floor(file.durationSeconds / file.episodes.length * file.episodes.indexOf(number)) : 0;
}

// Where the saved analysis found damage, in seconds from the start: [{ start, end }]. It keeps only
// the first places of a badly damaged recording, and its times start over where the clock was reset.
const DROP_JOIN_SECONDS = 3;
function dropsOf(row) {
	const result = row && hasOpenTsIssues(row) ? row.savedTsAnalysis?.result : null;
	if (!result || result.pcrResets > 0) return [];
	const seconds = text => {
		const parts = /^(\d+):(\d\d):(\d\d(?:\.\d+)?)$/u.exec(text ?? '');
		return parts ? parts[1] * 3600 + parts[2] * 60 + Number(parts[3]) : NaN;
	};
	const places = [...(result.ccSamples || []).map(sample => ({ start: seconds(sample.pcr), end: seconds(sample.pcr) })),
		...(result.pcrGapSamples || []).map(sample => ({ start: seconds(sample.fromPcr), end: seconds(sample.toPcr) }))]
		.filter(place => place.start <= place.end).sort((a, b) => a.start - b.start);
	const joined = [];
	for (const place of places) {
		const last = joined.at(-1);
		if (last && place.start - last.end <= DROP_JOIN_SECONDS) last.end = Math.max(last.end, place.end);
		else joined.push(place);
	}
	return joined;
}

// The episodes of the file being played, when it holds several and their places can be estimated.
function partsOf(found, file, row, duration) {
	const parts = found.current.map((number, index) => ({ number, subtitle: found.names[index], startSeconds: index ? startIn(file, number, row) : 0 }));
	return parts.length > 1 && duration > 0 && parts.slice(1).every(part => part.startSeconds > 0) ? { parts } : {};
}

function describe(file, number, rowOf) {
	const ledger = rowOf(file);
	const row = file.kind === 'ts' ? ledger : null;
	const inside = file.episodes[0] !== number;
	const drops = row && hasOpenTsIssues(row) ? Number(row.savedTsAnalysis?.result?.ccErrorEvents) || 0 : 0;
	const startSeconds = inside ? startIn(file, number, ledger) : 0;
	const channelId = row?.channel?.id || file.channelId;
	return { kind: file.kind, id: file.id, episodes: file.episodes, start: file.start == null ? null : Number(file.start), channelId,
		channelName: file.channelName, inside, startSeconds, drops, issues: Boolean(row && hasOpenTsIssues(row)), category: row?.category || null, detail: programText(ledger),
		logoUrl: row?.channel?.hasLogoData === true ? '/api/channel/' + encodeURIComponent(row.channel.id) + '/logo.png' : '',
		thumbnailUrl: (file.kind === 'ts' ? '/api/recorded/' : '/api/library/') + encodeURIComponent(file.id) + '/thumbnail.jpg' };
}

// The best file first: one that starts with the episode, without drops, of the same kind and station
// as the one being played, then the broadcast that follows it soonest.
function rank(files, current, direction) {
	const distance = file => {
		const gap = (file.start - current.start) * direction;
		return file.start == null || current.start == null ? Infinity : gap >= 0 ? gap : 1e15 - gap;
	};
	const order = file => [file.inside, file.issues, file.kind !== current.kind, file.channelId !== current.channelId, distance(file)].map(Number);
	return files.map(file => ({ file, order: order(file) })).sort((a, b) => {
		const at = a.order.findIndex((value, index) => value !== b.order[index]);
		return at < 0 ? 0 : a.order[at] - b.order[at];
	}).map(item => item.file);
}

// found: what episodesAround gave. rowOf(file): its ledger row. exists(file): whether the file is there now.
async function chooseEpisodes(found, current, rowOf, exists) {
	const pick = async (groups, direction) => {
		const chosen = [];
		for (const group of groups) {
			const there = await Promise.all(group.files.map(exists));
			const present = group.files.filter((file, index) => there[index]);
			if (!present.length) continue;
			const edge = direction > 0 ? found.current.at(-1) : found.current[0];
			const skipped = [];
			const [from, to] = [Math.min(edge, group.number), Math.max(edge, group.number)];
			for (let number = Math.floor(from) + 1; number < to; number++) skipped.push(number);
			chosen.push({ number: group.number, subtitle: group.subtitle, ...(skipped.length ? { skipped: [skipped[0], skipped.at(-1)] } : {}),
				files: rank(present.map(file => describe(file, group.number, rowOf)), current, direction) });
		}
		return chosen;
	};
	const after = await pick(found.next, 1);
	const before = await pick(found.previous, -1);
	const next = after[0] || null;
	const playing = { kind: current.kind, id: current.id, episodes: found.current, durationSeconds: found.durationSeconds };
	const row = rowOf(playing);
	const durationSeconds = Number(row?.recordedDurationSeconds) || Number(found.durationSeconds) || (row?.end - row?.start) / 1000 || 0;
	return { title: found.title, current: found.current, names: found.names, durationSeconds,
		drops: current.kind === 'ts' ? dropsOf(row) : [], ...partsOf(found, playing, row, durationSeconds), next, ...(!next && found.following ? { following: found.following } : {}),
		// In order, for the list of episodes around this one.
		before: before.reverse(), after };
}

module.exports = { episodesAround, chooseEpisodes };
