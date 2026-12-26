'use strict';

const { hasOpenTsIssues } = require('../next-web/services/ts-analysis-review');
const { recordedResultWarnings } = require('../next-web/services/recorded-result-warnings');

function flawed(recording, shortIsFlawed) {
	return hasOpenTsIssues(recording) || recordedResultWarnings(recording).some(value =>
		value.key === 'head-shortage' || shortIsFlawed && value.key === 'duration-shortage');
}
const numbered = episode => episode.confirmed && Number.isFinite(episode.number);
const currentRecordings = episode => episode.recordings.filter(recording => recording.current && !recording.deleted && !recording.fileMissing);
const fileSize = recording => Number(recording.savedTsAnalysis?.file?.size) || 0;

// Which episodes have a sound copy. A recording not analysed yet and an MP4 (never analysed) count
// as sound; TS findings and a cut-off head (or, with shortIsFlawed, too short a file) do not.
function soundEpisodes(series, shortIsFlawed) {
	const sound = new Map();
	const held = [];
	for (const episode of series.episodes) {
		if (!numbered(episode)) continue;
		const recordings = currentRecordings(episode);
		const mp4 = (episode.libraryFiles || []).some(file => file.kind === 'mp4');
		if (recordings.length || mp4) held.push(episode.number);
		sound.set(episode.number, sound.get(episode.number) || mp4 || recordings.some(recording => !flawed(recording, shortIsFlawed)));
	}
	return { sound, held };
}

// Episodes without a sound copy, up to the latest one held. Later episodes are left out, because the
// dictionary also lists those not broadcast yet. inner starts at the first episode held.
function episodeGaps(series, shortIsFlawed = false) {
	const { sound, held } = soundEpisodes(series, shortIsFlawed);
	if (!held.length) return { all: [], inner: [] };
	const first = Math.min(...held);
	const last = Math.max(...held);
	// Without a dictionary the numbers in between are not listed as episodes.
	if (!series.counts.dictionaryEpisodes) {
		for (let number = 1; number < last; number++) if (!sound.has(number)) sound.set(number, false);
	}
	const all = [...sound].filter(([number, ok]) => !ok && number <= last).map(([number]) => number).sort((a, b) => a - b);
	return { all, inner: all.filter(number => number >= first) };
}

// Every episode the dictionary lists has a sound copy.
function isComplete(series, shortIsFlawed = false) {
	if (!series.counts.dictionaryEpisodes) return false;
	const { sound } = soundEpisodes(series, shortIsFlawed);
	return sound.size > 0 && [...sound.values()].every(Boolean);
}

// Whether the last episode is known to have been broadcast: marked final, or the dictionary says the
// title has ended. Otherwise the dictionary may simply not list the next episodes yet.
function hasEnded(series, title, now = Date.now()) {
	if (series.episodeBoundaries?.last) return true;
	const year = Number(title?.endYear), month = Number(title?.endMonth);
	const today = new Date(now + 9 * 3600_000);
	return year > 0 && month > 0 && year * 12 + month <= today.getUTCFullYear() * 12 + today.getUTCMonth() + 1;
}

// Recordings no episode needs. Each episode keeps its best copy: analysed and sound, then the one
// holding fewer episodes, then the larger file. Without such a copy it keeps everything. A recording
// of several episodes is spare only when none of them keeps it.
function spareRecordings(series) {
	const recordings = new Map();
	const kept = new Set();
	for (const episode of series.episodes) for (const recording of currentRecordings(episode)) {
		const id = recording.recordedId;
		if (!id) continue;
		if (!recordings.has(id)) recordings.set(id, { recording, episodes: 0 });
		recordings.get(id).episodes++;
		if (!numbered(episode)) kept.add(id);
	}
	for (const entry of recordings.values()) {
		entry.sound = entry.recording.savedTsAnalysis?.result?.completed === true && !flawed(entry.recording, true);
	}
	for (const episode of series.episodes) {
		if (!numbered(episode)) continue;
		const ids = [...new Set(currentRecordings(episode).map(recording => recording.recordedId).filter(Boolean))];
		const best = ids.filter(id => recordings.get(id).sound).sort((a, b) => {
			const left = recordings.get(a), right = recordings.get(b);
			return left.episodes - right.episodes || fileSize(right.recording) - fileSize(left.recording);
		})[0];
		if (best) kept.add(best);
		else ids.forEach(id => kept.add(id));
	}
	const spare = [...recordings].filter(([id]) => !kept.has(id));
	const ids = new Set(spare.map(([id]) => id));
	return { ids, bytes: spare.reduce((total, [, entry]) => total + fileSize(entry.recording), 0),
		episodes: series.episodes.filter(episode => currentRecordings(episode).some(recording => ids.has(recording.recordedId))).length };
}

// Marks for the detail of a series: the spare recordings, and the episodes they belong to.
function markSpare(series) {
	const { ids } = spareRecordings(series);
	const mark = recording => ids.has(recording.recordedId) ? { ...recording, spare: true } : recording;
	return { ...series, episodes: series.episodes.map(episode => currentRecordings(episode).some(recording => ids.has(recording.recordedId)) ?
		{ ...episode, hasSpare: true, recordings: episode.recordings.map(mark),
			events: episode.events.map(event => ({ ...event, recordings: event.recordings.map(mark) })) } : episode) };
}

module.exports = { episodeGaps, hasEnded, isComplete, markSpare, spareRecordings };
