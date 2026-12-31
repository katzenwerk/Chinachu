'use strict';

// Finds reservations of an episode that is already held as a sound TS recording of the same channel.
// When in doubt a reservation is left out: recording twice can be undone, a missed broadcast cannot.
const { splitProgramTitleAndEpisode } = require('./program-episode');
const { makeCanonicalKey } = require('./match-detail-resolver');

// Reruns of one episode differ by a minute or two; another cut differs by five or more.
const LENGTH_TOLERANCE_SECONDS = 180;
const MISSING_TAIL_SECONDS = 10;
// Contents the episode numbers do not tell, such as the Ex of "#1-13,Ex".
const EXTRA_RE = /(?<![A-Za-z])(?:EX|OVA|OAD|SP)(?![A-Za-z])|劇場版|映画版|番外|総集編|特別編|特別版|スペシャル|完全版|拡大/iu;

const text = value => String(value ?? '').normalize('NFKC');
const compact = value => text(value).toLowerCase().replace(/\[[^\]]{1,2}\]/gu, '').replace(/[^\p{L}\p{N}]/gu, '');

// The episodes as written: "1-12" and "1-6,7-12" stay apart, "#01-#12" and "1-12" do not.
function episodeSpec(program) {
	const { episode } = splitProgramTitleAndEpisode(program.fullTitle || program.title || '', '');
	return text(episode ?? program.episode).replace(/[#\s]/gu, '').replace(/[~〜]/gu, '-').replace(/(?<![\d.])0+(?=\d)/gu, '');
}

// [event key, series, episodes] of every event whose work and episodes are all confirmed.
function placements(eventLocations, isCurrentPlacement = () => true) {
	const rows = [];
	for (const [key, locations] of eventLocations) {
		const { series, event } = locations[0];
		if (!event.reservation && !event.recordings.some(recording => recording.current)) continue;
		if (!isCurrentPlacement(key) || locations.some(item => item.series.id !== series.id || !item.episode.confirmed)) continue;
		rows.push([key, series.id, [...new Set(locations.map(item => item.episode.key))].sort()]);
	}
	return rows;
}

function isSound(row) {
	const result = row.savedTsAnalysis?.result;
	return typeof row.recorded === 'string' && /\.(?:ts|m2ts)$/iu.test(row.recorded) && !row.fileMissing && row.deleted !== true &&
		row.operatorAbort !== true && row.operatorEndLack !== true && row.operatorResumePending !== true &&
		!(Number(row.operatorInterruptionCount) > 0) && result?.completed === true && result.status === 'NO_FINDINGS' &&
		Number(row.recordedDurationSeconds) >= Number(row.seconds) - MISSING_TAIL_SECONDS;
}

function isSameBroadcast(reserve, row, several) {
	if (!reserve.channel?.id || reserve.channel.id !== row.channel?.id) return false;
	if (!(Math.abs(Number(reserve.seconds) - Number(row.seconds)) <= LENGTH_TOLERANCE_SECONDS)) return false;
	if ([reserve, row].some(program => EXTRA_RE.test(text([program.fullTitle || program.title, program.subTitle].join(' '))))) return false;
	const specs = [episodeSpec(reserve), episodeSpec(row)];
	if (several ? !specs[0] || specs[0] !== specs[1] : specs.some(spec => /[-,]/u.test(spec))) return false;
	const subtitles = [compact(reserve.subTitle), compact(row.subTitle)];
	return !subtitles[0] || !subtitles[1] || subtitles[0] === subtitles[1];
}

const placeKey = (series, episodes) => JSON.stringify([series, episodes]);
const holds = (reserve, row, place) => isSound(row) && isSameBroadcast(reserve, row, JSON.parse(place)[1].length > 1);

function placedEvents(rows) {
	return new Map(rows.map(([key, series, episodes]) => [key, placeKey(series, episodes)]));
}

// [{ id, recordedId, start, place }]: each rule reservation with the recording that already holds it.
function findRepeats({ placements: rows, reserves, recorded }) {
	const placed = placedEvents(rows);
	const held = new Map();
	for (const row of recorded) {
		const place = row && placed.get(makeCanonicalKey(row));
		if (!place || !isSound(row)) continue;
		if (!held.has(place)) held.set(place, []);
		held.get(place).push(row);
	}
	const repeats = [];
	for (const reserve of reserves) {
		if (!reserve || reserve.isManualReserved === true || reserve.isSkip === true) continue;
		const place = placed.get(makeCanonicalKey(reserve));
		const row = place && held.get(place)?.find(item => String(item.id) !== String(reserve.id) && holds(reserve, item, place));
		if (row) repeats.push({ id: String(reserve.id), recordedId: String(row.id), start: Number(row.start) || null, place });
	}
	return repeats;
}

// A reservation skipped automatically carries repeatSkip: { recordedId, start, place, at }.
const isAutoSkipped = reserve => reserve?.isSkip === true && !!reserve.repeatSkip;

// Whether the recording an automatic skip rests on is still in the ledger and still the same episode.
// placements may be left out: the Operator checks once more before the start without the series.
function stillHeld(reserve, recorded, rows = null) {
	const { recordedId, place } = reserve.repeatSkip;
	const row = recorded.find(item => String(item?.id) === String(recordedId));
	if (!row || typeof place !== 'string' || !holds(reserve, row, place)) return null;
	const current = rows && placedEvents(rows).get(makeCanonicalKey(row));
	return current && current !== place ? null : row;
}

// What to change in the reservations: { skip: [{ id, repeatSkip }], release: [id] }.
// leadMs: a reservation about to start is left as it is.
function planSkips({ placements: rows, reserves, recorded, rules, now, leadMs }) {
	const wanted = new Set(rules.filter(rule => rule?.skipRecorded === true && rule.isDisabled !== true).map(rule => rule.ruleUid));
	const byId = new Map(reserves.map(reserve => [String(reserve?.id), reserve]));
	return {
		skip: findRepeats({ placements: rows, reserves, recorded }).filter(({ id }) => {
			const reserve = byId.get(id);
			return wanted.has(reserve.ruleUid) && reserve.recordRepeat !== true && Number(reserve.start) > now + leadMs;
		}).map(({ id, recordedId, start, place }) => ({ id, repeatSkip: { recordedId, start, place, at: now } })),
		release: reserves.filter(reserve => isAutoSkipped(reserve) && Number(reserve.end) > now &&
			(!wanted.has(reserve.ruleUid) || !stillHeld(reserve, recorded, rows))).map(reserve => String(reserve.id))
	};
}

// The choices made for a reservation, kept when the Scheduler makes it anew from the programme table.
function carryChoices(program, reserve) {
	if (reserve.isSkip) {
		program.isSkip = true;
		if (reserve.repeatSkip) program.repeatSkip = reserve.repeatSkip;
	}
	if (reserve.recordRepeat === true) program.recordRepeat = true;
}

module.exports = { placements, findRepeats, planSkips, stillHeld, isAutoSkipped, carryChoices };
