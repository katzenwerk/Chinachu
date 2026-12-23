'use strict';

// How long background work waits to stay clear of recording starts and ends: 15 seconds
// on either side of each reservation and recording, chained through overlapping windows.
// The Operator's post-processing and the WUI's series work use the same rule.
const HANDOFF_MARGIN = 15000;

// windows: extra [start, end] pairs. isRecorded: a reservation it returns true for (already
// recorded) does not hold work back; it is asked only for windows that affect the result.
function handoffDelay(now, reserves, recording, { windows: extra = [], isRecorded = null } = {}) {
	const windows = extra.slice();
	const addWindows = (program, reserve) => {
		if (!program) return;
		[program.start, program.end].forEach(value => {
			const time = Number(value);
			if (Number.isFinite(time) && time > 0 && time + HANDOFF_MARGIN > now) {
				windows.push([time - HANDOFF_MARGIN, time + HANDOFF_MARGIN, reserve]);
			}
		});
	};
	(reserves || []).forEach(program => {
		if (program && !program.isSkip && !program.isConflict) addWindows(program, program);
	});
	(recording || []).forEach(program => addWindows(program));
	windows.sort((left, right) => left[0] - right[0]);
	// The recorded check scans the ledger, so it runs only for windows that reach readyAt.
	const recordedReserves = new Map();
	let readyAt = now;
	for (const [start, end, reserve] of windows) {
		if (start > readyAt) break;
		if (reserve && isRecorded) {
			if (!recordedReserves.has(reserve)) recordedReserves.set(reserve, isRecorded(reserve));
			if (recordedReserves.get(reserve)) continue;
		}
		if (end > readyAt) readyAt = end;
	}
	return readyAt - now;
}

module.exports = { handoffDelay, HANDOFF_MARGIN };
