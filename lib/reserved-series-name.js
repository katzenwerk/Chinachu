'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { makeCanonicalKey } = require('./match-detail-resolver');

const snapshotPath = root => path.join(root, 'data', 'reserved-series-names.json');

function reservationKey(program) {
	const event = makeCanonicalKey(program);
	if (!event || !program.id || program.isSkip === true) return null;
	return createHash('sha256').update(JSON.stringify([event, program.id, program.end, program.title,
		program.fullTitle, program.episode, program.subTitle, program.detail, program.description, program.category,
		program.channel?.nid, program.channel?.sid])).digest('hex');
}

function hasTitle(value) {
	return typeof value === 'string' && value.trim().length > 0;
}

function availableEpisode(episode) {
	return hasTitle(episode.subtitle) &&
		(Number.isSafeInteger(episode.number) && episode.number > 0 || hasTitle(episode.label));
}

function createSnapshot(eventLocations, captured, manualPath, isCurrentPlacement = () => true) {
	const entries = Object.create(null);
	for (const program of captured.inputs.reserves) {
		const key = reservationKey(program);
		if (!key) continue;
		const eventKey = makeCanonicalKey(program);
		if (!isCurrentPlacement(eventKey)) continue;
		const locations = eventLocations.get(eventKey);
		const series = locations?.[0]?.series;
		if (!hasTitle(series?.title) || locations.some(item =>
			item.series.id !== series.id || !item.event.reservation || !item.episode.confirmed)) continue;

		const episodes = locations.map(({ episode }) => ({
			number: episode.number,
			label: episode.label,
			subtitle: episode.dictionarySubtitle,
			first: episode.number != null && series.episodeBoundaries?.first === episode.number,
			last: episode.number != null && series.episodeBoundaries?.last === episode.number
		}));
		if (!episodes.every(availableEpisode)) continue;
		episodes.sort((a, b) => a.number != null && b.number != null ? a.number - b.number :
			a.number != null ? -1 : b.number != null ? 1 : a.label.localeCompare(b.label, 'ja', { numeric: true }));
		entries[key] = { title: series.title, episodes };
	}

	// The key of an entry holds what the programme says, so the names outlive changes of the ledgers and the
	// dictionaries (one is written every few minutes). Only a correction by hand made since then sets them aside.
	const sources = JSON.parse(captured.readSignature)[0].filter(([filename]) => filename === manualPath);
	return { version: 1, sources, entries };
}

function readSeries(filename, program) {
	const key = reservationKey(program);
	if (!key) return null;
	try {
		const snapshot = JSON.parse(fs.readFileSync(filename, 'utf8'));
		if (snapshot.version !== 1 || !Array.isArray(snapshot.sources) || !snapshot.sources.length) return null;
		const series = snapshot.entries?.[key];
		if (!hasTitle(series?.title) || !Array.isArray(series.episodes) || !series.episodes.length ||
			!series.episodes.every(availableEpisode)) return null;
		const { fileState } = require('./series-input-context');
		return snapshot.sources.every(source => JSON.stringify(fileState(source[0], true)) === JSON.stringify(source)) ? series : null;
	} catch {
		return null;
	}
}

function usesSeriesFormat(config, program) {
	return config.recordedSeriesTitleEnabled === true && !program.recordedFormat &&
		/<fulltitle[23]>/.test(config.recordedFormat || '');
}

module.exports = { snapshotPath, createSnapshot, readSeries, usesSeriesFormat };
