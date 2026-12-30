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
const highest = values => values.length ? Math.max(...values) : null;
const channelId = program => program?.channel?.id;
const fileSize = program => Number(program.savedTsAnalysis?.file?.size || program.savedTsAnalysis?.result?.fileSizeBytes) || 0;

// Bytes per second a programme takes: the channel's latest recordings, else its bitrate statistics
// (TS analysis may be off), else the other recordings of the same broadcast type.
// Over days the median is closest; for whether the next one fits, the highest is used (planRoom).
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
	return (program, pick = median) => {
		const id = channelId(program);
		if (channels.has(id)) return pick(channels.get(id));
		const measured = (bitrateChannels?.[id]?.recordings || []).map(entry => Number(entry.mbps) * 1e6 / 8).filter(value => value > 0);
		return pick(measured) ?? pick(types.get(program.channel?.type) || []);
	};
}

// The rates, worked out again only when the ledger was read again or after a while: going through
// the recordings is most of the work.
function createRateReader(readBitrateChannels, maxAgeMs = 10 * 60 * 1000) {
	let last = null;
	return (recorded, now) => {
		if (last?.recorded.deref() !== recorded || now - last.at >= maxAgeMs) {
			// Weak, so that a ledger replaced since is freed before the next look.
			last = { recorded: new WeakRef(recorded), at: now, rateOf: createRates(recorded, readBitrateChannels()) };
		}
		return last.rateOf;
	};
}

// Disks are told apart by the mount table alone, so sleeping HDDs are not touched.
function createDisk(group, config, mountInfo) {
	const { mounts } = mountInfo || storageHealth.readMountInfo(require('fs'));
	const holds = filePath => Boolean(filePath) && storageHealth.findMount(mounts, filePath, group.filesystemId)?.filesystemId === group.filesystemId;
	const known = new Map();
	return { holds, targets: program => {
		const destination = storageHealth.findDestination(config, program);
		if (!destination) return false;
		if (!known.has(destination.path)) known.set(destination.path, (group.roots || []).includes(destination.path) || holds(destination.path));
		return known.get(destination.path);
	} };
}

// Which of the programmes, in the given order, can be recorded to their end without the free space
// falling below limitBytes. What the recordings in progress still take is set aside first.
// One refused before is measured whole: its remaining minutes would fit sooner or later.
// Some channels vary by a third from one programme to the next, so the highest recent rate counts.
function planRoom({ group, config, programs, recording, refused, limitBytes, rateOf, mountInfo }) {
	const disk = createDisk(group, config, mountInfo);
	const at = group.capacityCheckedAt;
	const need = (program, from) => (rateOf(program, highest) || 0) * Math.max(0, program.end - from) / 1000;
	let left = group.availableBytes - limitBytes;
	for (const program of recording) {
		if (disk.targets(program)) left -= need(program, Math.max(program.start, at));
	}
	const plan = new Map();
	for (const program of programs) {
		if (!disk.targets(program)) continue;
		const bytes = need(program, refused(program) ? program.start : Math.max(program.start, at));
		const short = Math.max(0, bytes - left);
		if (!short) left -= bytes;
		plan.set(program.id, { bytes, short });
	}
	return plan;
}

// When the free space of a filesystem falls below limitBytes: through the reservations first, then
// at the average pace of the last 28 days. Files moved or deleted later are not foreseen.
function forecastShortage({ group, config, reserves, recording = [], recorded, bitrateChannels, limitBytes, now, mountInfo, rateOf = createRates(recorded, bitrateChannels) }) {
	const disk = createDisk(group, config, mountInfo);

	let left = group.availableBytes;
	let end = now;
	const programs = new Map(recording.concat(reserves).filter(program => program.isSkip !== true && program.end > now).map(program => [program.id, program]));
	for (const program of [...programs.values()].sort((a, b) => a.end - b.end)) {
		// The pace takes over where the reservations of all disks end.
		end = Math.max(end, program.end);
		if (!disk.targets(program)) continue;
		const rate = rateOf(program);
		if (rate === null) return null;
		left -= rate * (program.end - Math.max(program.start, now)) / 1000;
		if (left < limitBytes) return { at: program.end, basis: 'reservations' };
	}

	const recent = recorded.filter(program => program.start > now - PACE_DAYS * DAY && fileSize(program));
	if (!recent.length) return null;
	const days = Math.max(1, (now - Math.min(...recent.map(program => program.start))) / DAY);
	const pace = recent.filter(program => disk.holds(program.recorded)).reduce((total, program) => total + fileSize(program), 0) / days;
	const at = pace > 0 ? end + (left - limitBytes) / pace * DAY : Infinity;
	return at > now + HORIZON_DAYS * DAY ? { at: null, basis: 'pace' } : { at, basis: 'pace' };
}

// Whether the shortage comes within the days to warn before (0: never warn).
const isSoon = (forecast, days, now) => days > 0 && Boolean(forecast) && forecast.at !== null && forecast.at <= now + days * DAY;

// The same outlook in two parts: how long the free space lasts, and when that is and what it is based on.
function summarizeForecast(forecast, now) {
	if (!forecast) return { left: '', basis: '' };
	if (forecast.at === null) return { left: `あと${HORIZON_DAYS}日以上`, basis: '今の予約と直近の録画ペースによる概算' };
	const reserved = forecast.basis === 'reservations';
	const time = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'long', day: 'numeric',
		...(reserved ? { hour: 'numeric', hourCycle: 'h23' } : {}) }).format(forecast.at);
	const hours = Math.max(1, Math.round((forecast.at - now) / 3600000));
	return { left: `あと約${hours < 24 ? `${hours}時間` : `${Math.round(hours / 24)}日`}`,
		basis: `${time}ごろ、${reserved ? '今の予約による概算' : '今の予約と直近の録画ペースによる概算'}` };
}

function describeForecast(forecast, now) {
	if (!forecast) return '';
	if (forecast.at === null) return `今の予約と録画のペースでは、${HORIZON_DAYS}日以内に容量不足になる見込みはありません。`;
	const { left, basis } = summarizeForecast(forecast, now);
	return `${left}で容量不足になる見込みです（${basis}）。`;
}

// Kept apart from the reader: written there, soon() would keep the previous result alive, and through it every older ledger.
function createOutlook(forecast, now) {
	return { ...summarizeForecast(forecast, now), text: describeForecast(forecast, now), soon: days => isSoon(forecast, days, now) };
}

// For the WUI: worked out again only when the free space or a ledger changed, or after a while.
function createForecastReader(maxAgeMs = 10 * 60 * 1000) {
	const cache = new Map();
	let bitrateChannels;
	const readRates = createRateReader(() => bitrateChannels, maxAgeMs);
	return input => {
		const { group, reserves, recording, recorded, limitBytes, now } = input;
		const ledgers = [reserves, recording, recorded];
		const cached = cache.get(group.filesystemId);
		if (cached && now - cached.at < maxAgeMs && cached.availableBytes === group.availableBytes && cached.limitBytes === limitBytes &&
			ledgers.every((rows, index) => rows === cached.ledgers[index].deref())) return cached.outlook;
		bitrateChannels = input.bitrateChannels;
		const forecast = forecastShortage({ ...input, rateOf: readRates(recorded, now) });
		const outlook = createOutlook(forecast, now);
		cache.set(group.filesystemId, { availableBytes: group.availableBytes, limitBytes,
			ledgers: ledgers.map(rows => new WeakRef(rows)), at: now, outlook });
		return outlook;
	};
}

module.exports = { createForecastReader, createRateReader, describeForecast, forecastShortage, isSoon, planRoom };
