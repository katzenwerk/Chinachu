'use strict';

const { heldByMp4 } = require('../next-web/services/series-multi-episode');

const numbered = episode => episode.confirmed && Number.isFinite(episode.number);
const currentRecordings = episode => episode.recordings.filter(recording => recording.current && !recording.deleted && !recording.fileMissing);
const isHeld = episode => currentRecordings(episode).length > 0 || heldByMp4(episode);

// Which episodes have a recording or an MP4. How sound the recording is belongs to the recording, not here.
function heldEpisodes(series) {
	const held = new Map();
	for (const episode of series.episodes) if (numbered(episode)) held.set(episode.number, held.get(episode.number) || isHeld(episode));
	return held;
}

// Episodes without a recording, up to the latest one held. Later episodes are left out, because the
// dictionary also lists those not broadcast yet. inner starts at the first episode held.
function episodeGaps(series) {
	const episodes = heldEpisodes(series);
	const held = [...episodes].filter(([, value]) => value).map(([number]) => number);
	if (!held.length) return { all: [], inner: [] };
	const first = Math.min(...held);
	const last = Math.max(...held);
	// Without a dictionary the numbers in between are not listed as episodes.
	if (!series.counts.dictionaryEpisodes) {
		for (let number = 1; number < last; number++) if (!episodes.has(number)) episodes.set(number, false);
	}
	const all = [...episodes].filter(([number, value]) => !value && number <= last).map(([number]) => number).sort((a, b) => a - b);
	return { all, inner: all.filter(number => number >= first) };
}

// Every episode the dictionary lists has a recording or an MP4.
function isComplete(series) {
	if (!series.counts.dictionaryEpisodes) return false;
	const episodes = heldEpisodes(series);
	return episodes.size > 0 && [...episodes.values()].every(Boolean);
}

// Whether the last episode is known to have been broadcast: marked final, or the dictionary says the
// title has ended. Otherwise the dictionary may simply not list the next episodes yet.
function hasEnded(series, title, now = Date.now()) {
	if (series.episodeBoundaries?.last) return true;
	const year = Number(title?.endYear), month = Number(title?.endMonth);
	const today = new Date(now + 9 * 3600_000);
	return year > 0 && month > 0 && year * 12 + month <= today.getUTCFullYear() * 12 + today.getUTCMonth() + 1;
}

// Episodes with more than one recording. Which one to keep is left to the user.
function duplicates(series) {
	const recordings = new Set();
	let episodes = 0;
	for (const episode of series.episodes) {
		if (!numbered(episode)) continue;
		const ids = new Set(currentRecordings(episode).map(recording => recording.recordedId).filter(Boolean));
		if (ids.size < 2) continue;
		episodes++;
		ids.forEach(id => recordings.add(id));
	}
	return { episodes, recordings: recordings.size };
}

module.exports = { episodeGaps, hasEnded, isComplete, duplicates };
