'use strict';

// The series only links works and episodes to recordings. What became of a recording (length, TS
// analysis, tuner, drops) stays in the ledgers and is added here to what the WUI sends out.
const crypto = require('node:crypto');

const RESULT_FIELDS = new Set(['savedTsAnalysis', 'recordedDurationSeconds', 'recordedBroadcastTime', 'tuner', 'command',
	'mirakurunDrop', 'tsDrop', 'mirakurunStreamPath', 'mirakurunProgramId', 'operatorPrepareStart', 'operatorRecordingStart',
	'operatorRecordingEnd', 'operatorActualSeconds', 'operatorInterruptionCount', 'operatorAbort', 'operatorAbortReason',
	'operatorEndLack', 'operatorResumePending', 'extra']);

// A ledger row without what the series does not use ("extra" repeats "detail").
function placementRow(row) {
	if (!row || typeof row !== 'object') return row;
	const result = {};
	for (const key of Object.keys(row)) if (!RESULT_FIELDS.has(key)) result[key] = row[key];
	return result;
}

// Only a digest is kept, not a second copy of the ledger.
function placementDigest(rows) {
	const hash = crypto.createHash('sha1');
	for (const row of rows) hash.update(JSON.stringify(placementRow(row)) + '\n');
	return hash.digest('base64');
}

// Remembers which states of the ledger files differ only in recording results, so that the
// series is not updated for them. fileState() identifies the file as it is now.
function createPlacementStates(fileState) {
	const files = new Map();
	return {
		// Returns whether the series has to be updated.
		read(filename, rows) {
			const previous = files.get(filename);
			const state = JSON.stringify(fileState(filename, true));
			const digest = placementDigest(rows);
			const same = previous?.digest === digest;
			files.set(filename, { digest, states: same ? previous.states.add(state) : new Set([state]) });
			return !same;
		},
		same(filename, left, right) {
			const states = files.get(filename)?.states;
			return !!states && states.has(JSON.stringify(left)) && states.has(JSON.stringify(right));
		}
	};
}

function recordingResult(program) {
	const value = program || {};
	return {
		recordedDurationSeconds: value.recordedDurationSeconds ?? null,
		recordedBroadcastTime: value.recordedBroadcastTime ?? null,
		operatorRecordingStart: value.operatorRecordingStart ?? null,
		operatorRecordingEnd: value.operatorRecordingEnd ?? null,
		operatorActualSeconds: value.operatorActualSeconds ?? null,
		operatorInterruptionCount: value.operatorInterruptionCount ?? null,
		operatorAbort: value.operatorAbort === true,
		operatorAbortReason: value.operatorAbortReason || null,
		operatorEndLack: value.operatorEndLack === true,
		operatorResumePending: value.operatorResumePending === true,
		mirakurunDrop: value.mirakurunDrop || null,
		tsDrop: value.tsDrop || null,
		savedTsAnalysis: value.savedTsAnalysis || null,
		recordingPathMissing: value.recordingPathMissing === true || !!program &&
			(typeof value.recorded !== 'string' || !value.recorded.trim()),
		detailSource: program ? 'recorded' : null
	};
}

// Weak, so that a ledger the WUI has replaced is freed with its index.
const indexes = new WeakMap();
function recordedById(recorded) {
	if (!indexes.has(recorded)) indexes.set(recorded, new Map(recorded.map(row => [String(row?.id), row])));
	return indexes.get(recorded);
}

// resultsRevision tells a page that the results shown changed although the series did not.
// isAway tells the files on a disk that is away (lib/storage-presence.js); null when there are none.
function attachRecordingResults(body, recorded, isAway = null) {
	const rows = recordedById(recorded);
	const hash = crypto.createHash('sha1');
	const visit = value => {
		if (Array.isArray(value)) return value.forEach(visit);
		if (!value || typeof value !== 'object') return;
		if (Object.hasOwn(value, 'recordedId') && Object.hasOwn(value, 'current')) {
			const row = value.current ? rows.get(String(value.recordedId)) : null;
			const result = recordingResult(row);
			if (isAway?.(row?.recorded)) result.storageAway = true;
			hash.update(JSON.stringify(result));
			Object.assign(value, result);
		} else if (value.kind === 'ts' && Object.hasOwn(value, 'durationSeconds')) {
			value.durationSeconds = rows.get(String(value.recordedId))?.recordedDurationSeconds ?? null;
		} else if (isAway && value.kind === 'mp4' && isAway(value.path)) {
			value.storageAway = true;
			hash.update('away:' + value.id);
		} else Object.values(value).forEach(visit);
	};
	const result = JSON.parse(Buffer.from(body).toString('utf8'));
	visit(result);
	result.resultsRevision = hash.digest('base64url');
	return Buffer.from(JSON.stringify(result));
}

module.exports = { placementRow, createPlacementStates, attachRecordingResults };
