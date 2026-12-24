'use strict';

const storageHealth = require('./storage-health');

const DAY = 24 * 60 * 60 * 1000;
const PACE_DAYS = 28;
const RATE_SAMPLES = 20;
const HORIZON_DAYS = 60;

function median(values) {
	const sorted = values.slice().sort((a, b) => a - b);
	return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
}
const channelId = program => program?.channel?.id;
const fileSize = program => Number(program.savedTsAnalysis?.file?.size || program.savedTsAnalysis?.result?.fileSizeBytes) || 0;

// Bytes per second a programme takes: the channel's latest recordings, else its bitrate statistics
// (TS analysis may be off), else the other recordings of the same broadcast type.
function createRates(recorded, bitrateChannels) {
	const channels = new Map();
	const types = new Map();
	const add = (map, key, value) => {
		if (!key) return;
		if (!map.has(key)) map.set(key, []);
		if (map.get(key).length < RATE_SAMPLES) map.get(key).push(value);
	};
	for (const program of recorded.slice().sort((a, b) => b.start - a.start)) {
		const rate = fileSize(program) / Number(program.recordedDurationSeconds);
		if (!Number.isFinite(rate) || rate <= 0) continue;
		add(channels, channelId(program), rate);
		add(types, program.channel?.type, rate);
	}
	return program => {
		const id = channelId(program);
		if (channels.has(id)) return median(channels.get(id));
		const measured = (bitrateChannels?.[id]?.recordings || []).map(entry => Number(entry.mbps) * 1e6 / 8).filter(value => value > 0);
		return median(measured) ?? median(types.get(program.channel?.type) || []);
	};
}

// When the free space of a filesystem falls below limitBytes: through the reservations first, then
// at the average pace of the last 28 days. Files moved or deleted later are not foreseen.
// Disks are told apart by the mount table alone, so sleeping HDDs are not touched.
function forecastShortage({ group, config, reserves, recording = [], recorded, bitrateChannels, limitBytes, now, mountInfo }) {
	const { mounts } = mountInfo || storageHealth.readMountInfo(require('fs'));
	const onDisk = filePath => Boolean(filePath) && storageHealth.findMount(mounts, filePath, group.filesystemId)?.filesystemId === group.filesystemId;
	const rateOf = createRates(recorded, bitrateChannels);
	const disks = new Map();
	const targets = program => {
		const destination = storageHealth.findDestination(config, program);
		if (!destination) return false;
		if (!disks.has(destination.path)) disks.set(destination.path, (group.roots || []).includes(destination.path) || onDisk(destination.path));
		return disks.get(destination.path);
	};

	let left = group.availableBytes;
	let end = now;
	const programs = new Map(recording.concat(reserves).filter(program => program.isSkip !== true && program.end > now).map(program => [program.id, program]));
	for (const program of [...programs.values()].sort((a, b) => a.end - b.end)) {
		// The pace takes over where the reservations of all disks end.
		end = Math.max(end, program.end);
		if (!targets(program)) continue;
		const rate = rateOf(program);
		if (rate === null) return null;
		left -= rate * (program.end - Math.max(program.start, now)) / 1000;
		if (left < limitBytes) return { at: program.end, basis: 'reservations' };
	}

	const recent = recorded.filter(program => program.start > now - PACE_DAYS * DAY && fileSize(program));
	if (!recent.length) return null;
	const days = Math.max(1, (now - Math.min(...recent.map(program => program.start))) / DAY);
	const pace = recent.filter(program => onDisk(program.recorded)).reduce((total, program) => total + fileSize(program), 0) / days;
	const at = pace > 0 ? end + (left - limitBytes) / pace * DAY : Infinity;
	return at > now + HORIZON_DAYS * DAY ? { at: null, basis: 'pace' } : { at, basis: 'pace' };
}

function describeForecast(forecast) {
	if (!forecast) return '';
	if (forecast.at === null) return `今の予約と録画のペースでは、${HORIZON_DAYS}日以内に容量不足になる見込みはありません。`;
	const reserved = forecast.basis === 'reservations';
	const time = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'long', day: 'numeric',
		...(reserved ? { hour: 'numeric', hourCycle: 'h23' } : {}) }).format(forecast.at);
	return `${time}ごろに容量不足になる見込みです（${reserved ? '今の予約から計算' : '今の予約と直近の録画ペースからの目安'}）。`;
}

// For the WUI: worked out again only when the free space or a ledger changed, or after a while.
function createForecastReader(maxAgeMs = 10 * 60 * 1000) {
	const cache = new Map();
	return input => {
		const { group, reserves, recording, recorded, limitBytes, now } = input;
		const inputs = [group.availableBytes, reserves, recording, recorded, limitBytes];
		const cached = cache.get(group.filesystemId);
		if (cached && now - cached.at < maxAgeMs && inputs.every((value, index) => value === cached.inputs[index])) return cached.text;
		const text = describeForecast(forecastShortage(input));
		cache.set(group.filesystemId, { inputs, at: now, text });
		return text;
	};
}

module.exports = { createForecastReader, describeForecast, forecastShortage };
