'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const reservationStore = require('./reservation-store');

const SERIES_TITLE_DEFAULTS = Object.freeze({ detail: true, reserves: false, recorded: false });
// Playback engine per device class; must match DEFAULT_PLAYBACK_ENGINES in next-web/lib/player-device.js.
// A stored engine that is no longer offered (mpeg2toh264) reads as the device default.
const PLAYBACK_ENGINES = Object.freeze(['lotsumi', 'transcode']);
const PLAYBACK_ENGINE_DEFAULTS = Object.freeze({ pc: 'lotsumi', ios: 'lotsumi', android: 'lotsumi', tv: 'transcode' });
const DEFAULTS = Object.freeze({
	version: 1,
	timetable: { channelWidth: 170, hourHeight: 180 },
	seriesTitleDisplay: SERIES_TITLE_DEFAULTS,
	playbackEngines: PLAYBACK_ENGINE_DEFAULTS,
	// Recorded playback continues from where it was stopped (positions are kept in each browser).
	playbackResume: false
});

function integerInRange(value, minimum, maximum, step) {
	return Number.isInteger(value) && value >= minimum && value <= maximum && (value - minimum) % step === 0;
}

function normalize(value) {
	value = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
	const timetable = value.timetable && typeof value.timetable === 'object' ? value.timetable : {};
	const channelWidth = integerInRange(timetable.channelWidth, 100, 260, 10)
		? timetable.channelWidth : DEFAULTS.timetable.channelWidth;
	const hourHeight = integerInRange(timetable.hourHeight, 80, 300, 10)
		? timetable.hourHeight : DEFAULTS.timetable.hourHeight;
	const seriesTitleDisplay = Object.fromEntries(Object.entries(SERIES_TITLE_DEFAULTS).map(([key, defaultValue]) => {
		const saved = value.seriesTitleDisplay?.[key];
		return [key, typeof saved === 'boolean' ? saved : defaultValue];
	}));
	const playbackEngines = Object.fromEntries(Object.entries(PLAYBACK_ENGINE_DEFAULTS).map(([key, defaultValue]) => {
		const saved = value.playbackEngines?.[key];
		return [key, PLAYBACK_ENGINES.includes(saved) ? saved : defaultValue];
	}));
	return Object.assign({}, value, {
		version: 1,
		timetable: Object.assign({}, timetable, { channelWidth, hourHeight }),
		seriesTitleDisplay,
		playbackEngines,
		playbackResume: typeof value.playbackResume === 'boolean' ? value.playbackResume : DEFAULTS.playbackResume
	});
}

function validateTimetable(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('timetable config must be an object');
	if (!integerInRange(value.channelWidth, 100, 260, 10)) throw new Error('channelWidth must be 100..260 in steps of 10');
	if (!integerInRange(value.hourHeight, 80, 300, 10)) throw new Error('hourHeight must be 80..300 in steps of 10');
}

function read(file) {
	try {
		return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
	} catch (error) {
		if (error && error.code === 'ENOENT') return normalize(DEFAULTS);
		throw error;
	}
}

function writeAtomic(file, value) {
	const directory = path.dirname(file);
	const temporary = path.join(directory, '.' + path.basename(file) + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp');
	let descriptor;
	try {
		descriptor = fs.openSync(temporary, 'wx', 0o600);
		fs.writeFileSync(descriptor, JSON.stringify(value, null, 2) + '\n');
		fs.fsyncSync(descriptor);
		fs.closeSync(descriptor);
		descriptor = undefined;
		fs.renameSync(temporary, file);
	} finally {
		if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch (_) {}
		try { fs.unlinkSync(temporary); } catch (_) {}
	}
}

function update(file, patch) {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('config patch must be an object');
	if (Object.prototype.hasOwnProperty.call(patch, 'timetable')) validateTimetable(patch.timetable);
	if (Object.prototype.hasOwnProperty.call(patch, 'seriesTitleDisplay')) {
		const settings = patch.seriesTitleDisplay;
		if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
			Object.entries(settings).some(([key, value]) => !Object.hasOwn(SERIES_TITLE_DEFAULTS, key) || typeof value !== 'boolean')) {
			throw new Error('seriesTitleDisplay must be an object with boolean detail, reserves, or recorded values');
		}
	}
	if (Object.prototype.hasOwnProperty.call(patch, 'playbackEngines')) {
		const settings = patch.playbackEngines;
		if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
			Object.entries(settings).some(([key, value]) => !Object.hasOwn(PLAYBACK_ENGINE_DEFAULTS, key) || !PLAYBACK_ENGINES.includes(value))) {
			throw new Error('playbackEngines must be an object mapping pc, ios, android, or tv to lotsumi or transcode');
		}
	}
	if (Object.prototype.hasOwnProperty.call(patch, 'playbackResume') && typeof patch.playbackResume !== 'boolean') {
		throw new Error('playbackResume must be a boolean');
	}
	const lock = reservationStore.acquire(file);
	try {
		const current = read(file);
		const next = normalize(Object.assign({}, current, patch, {
			timetable: Object.assign({}, current.timetable, patch.timetable),
			seriesTitleDisplay: Object.assign({}, current.seriesTitleDisplay, patch.seriesTitleDisplay),
			playbackEngines: Object.assign({}, current.playbackEngines, patch.playbackEngines)
		}));
		writeAtomic(file, next);
		return next;
	} finally {
		lock.release();
	}
}

module.exports = { DEFAULTS, PLAYBACK_ENGINES, PLAYBACK_ENGINE_DEFAULTS, normalize, read, update, validateTimetable, writeAtomic };
