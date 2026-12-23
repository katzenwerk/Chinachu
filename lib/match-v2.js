'use strict';

const fs = require('fs');
const path = require('path');
const matchDetailResolver = require('./match-detail-resolver');
const reservationStore = require('./reservation-store');

const SCHEMA_VERSION = 2;
const DEFAULT_RECORDED_MISSING_GRACE_MS = 10 * 60 * 1000;
const RECORDED_STATUSES = new Set(['RECORDED', 'RECORDED_UNTRACKED']);

function addId(ids, value) {
	if (typeof value === 'undefined' || value === null || String(value) === '') return;
	value = String(value);
	if (!ids.includes(value)) ids.push(value);
}

function getProgramIds(program) {
	const ids = [];
	addId(ids, program && program.id);
	addId(ids, program && program.recordedId);
	addId(ids, program && program.origId);
	addId(ids, program && program.programId);
	return ids;
}

function isV2Entry(entry) {
	return Number(entry && entry.schemaVersion) === SCHEMA_VERSION;
}

function isAllV2(entries) {
	return Array.isArray(entries) && entries.every(isV2Entry);
}

function inspectRuleUidCandidates(entry) {
	entry = entry && typeof entry === 'object' ? entry : {};
	const reservationMeta = entry.reservationMeta && typeof entry.reservationMeta === 'object' ?
		entry.reservationMeta : {};
	const program = entry.program && typeof entry.program === 'object' ? entry.program : {};
	const reserve = entry.reserve && typeof entry.reserve === 'object' ? entry.reserve : {};
	const recorded = entry.recorded && typeof entry.recorded === 'object' ? entry.recorded : {};
	const recordingResult = entry.recordingResult && typeof entry.recordingResult === 'object' ?
		entry.recordingResult : {};
	const recordingSnapshot = recordingResult.snapshot && typeof recordingResult.snapshot === 'object' ?
		recordingResult.snapshot : {};
	const recordedSnapshot = recorded.snapshot && typeof recorded.snapshot === 'object' ?
		recorded.snapshot : {};
	const inputs = [
		['ruleUid', entry.ruleUid],
		['reservationMeta.ruleUid', reservationMeta.ruleUid],
		['program.ruleUid', program.ruleUid],
		['reserve.ruleUid', reserve.ruleUid],
		['recorded.ruleUid', recorded.ruleUid],
		['recordingResult.ruleUid', recordingResult.ruleUid],
		['recordingResult.snapshot.ruleUid', recordingSnapshot.ruleUid],
		['recorded.snapshot.ruleUid', recordedSnapshot.ruleUid]
	];
	const candidates = [];
	const invalidSources = [];
	const normalizedSources = [];

	inputs.forEach(input => {
		const source = input[0];
		const value = input[1];
		if (typeof value === 'undefined' || value === null) return;
		if (typeof value !== 'string' || !value.trim()) {
			invalidSources.push(source);
			return;
		}

		const normalized = value.trim();
		if (normalized !== value) normalizedSources.push(source);
		candidates.push({ source, value: normalized });
	});

	const values = [];
	candidates.forEach(candidate => {
		if (!values.includes(candidate.value)) values.push(candidate.value);
	});

	return {
		ruleUid: values.length === 1 ? values[0] : null,
		conflict: values.length > 1,
		values,
		candidates,
		invalidSources,
		normalizedSources
	};
}

function requiresRuleUidCorrection(entry, inspection) {
	if (!isV2Entry(entry)) return true;
	if (!Object.prototype.hasOwnProperty.call(entry, 'ruleUid')) return true;
	if (entry.ruleUid === null) return inspection.ruleUid !== null;
	if (typeof entry.ruleUid !== 'string' || !entry.ruleUid.trim()) return true;
	return entry.ruleUid !== inspection.ruleUid;
}

function createMigrationDiagnostics(total) {
	return {
		total: Number.isFinite(Number(total)) ? Number(total) : 0,
		converted: 0,
		normalV2: 0,
		ruleUidConflicts: 0,
		ruleUidNulled: 0,
		otherCorrections: 0,
		fatalErrors: 0,
		warnings: []
	};
}

function buildMigrationDiagnostics(entries, inspections) {
	const diagnostics = createMigrationDiagnostics(entries.length);

	entries.forEach((entry, index) => {
		const inspection = inspections[index];
		if (isV2Entry(entry)) {
			if (!requiresRuleUidCorrection(entry, inspection)) diagnostics.normalV2++;
		} else {
			diagnostics.converted++;
		}

		if (inspection.conflict) {
			diagnostics.ruleUidConflicts++;
			diagnostics.ruleUidNulled++;
			diagnostics.warnings.push({
				code: 'ruleUid-conflict',
				index,
				key: matchDetailResolver.normalizeMatchEntry(entry).key,
				candidates: inspection.candidates.map(candidate => ({
					source: candidate.source,
					value: candidate.value
				}))
			});
			return;
		}

		if (inspection.ruleUid === null && inspection.invalidSources.length > 0) {
			diagnostics.ruleUidNulled++;
		}
		if (inspection.invalidSources.length > 0 || inspection.normalizedSources.length > 0) {
			diagnostics.otherCorrections++;
		}
	});

	return diagnostics;
}

function toV2Entry(entry) {
	const normalized = matchDetailResolver.normalizeMatchEntry(entry);
	const ruleUid = normalized.importSource === 'ts' ? null : inspectRuleUidCandidates(entry).ruleUid;
	return {
		schemaVersion: SCHEMA_VERSION,
		key: normalized.key,
		status: normalized.status,
		start: normalized.start,
		end: normalized.end,
		fullTitle: normalized.fullTitle,
		ruleUid,
		...(normalized.importSource === 'ts' ? { importSource: 'ts' } : {}),
		...(Object.prototype.hasOwnProperty.call(entry, 'savedTsAnalysis') ? { savedTsAnalysis: normalized.savedTsAnalysis } : {}),
		...(Object.prototype.hasOwnProperty.call(entry, 'recordedDurationSeconds') ? { recordedDurationSeconds: entry.recordedDurationSeconds } : {}),
		...(Object.prototype.hasOwnProperty.call(entry, 'recordedBroadcastTime') ? { recordedBroadcastTime: entry.recordedBroadcastTime } : {}),
		recording: normalized.recording,
		...(normalized.fileMissing ? { fileMissing: normalized.fileMissing } : {}),
		deletion: normalized.deletion
	};
}

function validateV2Entry(entry, index) {
	if (!isV2Entry(entry)) throw new Error('match v2 schema expected at index ' + index);
	if (!matchDetailResolver.parseCanonicalKey(entry.key)) {
		throw new Error('invalid canonical match key at index ' + index);
	}
	if (typeof entry.status !== 'string' || !entry.status) {
		throw new Error('match status is required at index ' + index);
	}
	if (!Number.isFinite(Number(entry.start)) || Number(entry.start) <= 0 ||
		!Number.isFinite(Number(entry.end)) || Number(entry.end) < Number(entry.start)) {
		throw new Error('invalid match time at index ' + index);
	}
	if (entry.recording !== null && (!entry.recording || typeof entry.recording !== 'object')) {
		throw new Error('invalid match recording at index ' + index);
	}
	if (entry.deletion !== null && (!entry.deletion || typeof entry.deletion !== 'object')) {
		throw new Error('invalid match deletion at index ' + index);
	}
	if (typeof entry.ruleUid !== 'undefined' && entry.ruleUid !== null &&
		(typeof entry.ruleUid !== 'string' || !entry.ruleUid.trim())) {
		throw new Error('invalid match ruleUid at index ' + index);
	}
	if (entry.fileMissing != null) {
		const missing = matchDetailResolver.normalizeFileMissing(entry.fileMissing);
		if (entry.recording && !matchDetailResolver.sameRecordingTarget(entry.recording, missing)) throw new Error('fileMissing target mismatch at index ' + index);
	}
	return true;
}

function validateConversion(before, after) {
	if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) {
		throw new Error('match v2 conversion changed the entry count');
	}

	before.forEach((entry, index) => {
		validateV2Entry(after[index], index);
		const oldValue = matchDetailResolver.normalizeMatchEntry(entry);
		const newValue = matchDetailResolver.normalizeMatchEntry(after[index]);
		const expectedRuleUid = oldValue.importSource === 'ts' ? null : inspectRuleUidCandidates(entry).ruleUid;
		if (JSON.stringify(oldValue.fileMissing) !== JSON.stringify(newValue.fileMissing)) throw new Error('match fileMissing changed at index ' + index);
		if (oldValue.key !== newValue.key) throw new Error('match key changed at index ' + index);
		if (oldValue.status !== newValue.status) throw new Error('match status changed at index ' + index);
		if (oldValue.start !== newValue.start) throw new Error('match start changed at index ' + index);
		if (oldValue.end !== newValue.end) throw new Error('match end changed at index ' + index);
		if (oldValue.fullTitle !== newValue.fullTitle) throw new Error('match fullTitle changed at index ' + index);
		if (JSON.stringify(oldValue.recording) !== JSON.stringify(newValue.recording)) {
			throw new Error('match recording changed at index ' + index);
		}
		if (JSON.stringify(oldValue.deletion) !== JSON.stringify(newValue.deletion)) {
			throw new Error('match deletion changed at index ' + index);
		}
		if (expectedRuleUid !== newValue.ruleUid) {
			throw new Error('match ruleUid was not normalized at index ' + index);
		}
	});

	return true;
}

function programMatchesEntry(entry, program) {
	const normalized = matchDetailResolver.normalizeMatchEntry(entry, { includeAnalysis: false });
	const entryKey = normalized.key;
	const programKey = matchDetailResolver.makeCanonicalKey(program);
	if (entryKey && programKey && entryKey !== programKey) return false;
	const recordedId = normalized.recording?.recordedId;
	const programIds = getProgramIds(program);
	const sameId = programIds.includes(recordedId);
	if (recordedId && programIds.length > 0 && !sameId) return false;
	return Boolean(entryKey && entryKey === programKey || sameId);
}

// Presence is enough here. Keep key/ID pairs so conflicts and duplicate IDs
// never require scanning the candidate buckets used by the detail resolver.
function indexRecordingPresence(recorded, active) {
	const keysById = new Map();
	const keysWithoutIds = new Set();
	for (const list of [recorded, active]) {
		for (const program of list) {
			const key = matchDetailResolver.makeCanonicalKey(program);
			const ids = getProgramIds(program);
			if (key && ids.length === 0) keysWithoutIds.add(key);
			for (const id of ids) {
				if (!keysById.has(id)) keysById.set(id, new Set());
				keysById.get(id).add(key);
			}
		}
	}
	return { keysById, keysWithoutIds };
}

function hasRecording(index, key, recordedId) {
	const keys = index.keysById.get(recordedId);
	if (!key) return keys !== undefined;
	return index.keysWithoutIds.has(key) || Boolean(keys && (keys.has(key) || keys.has('')));
}

function markRecordedMissing(entries, recordedList, options) {
	options = options || {};
	if (options.recordedReadOk !== true) return entries;

	const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
	const graceMs = Number.isFinite(Number(options.graceMs)) && Number(options.graceMs) >= 0 ?
		Number(options.graceMs) : DEFAULT_RECORDED_MISSING_GRACE_MS;
	const active = Array.isArray(options.recordingList) ? options.recordingList : [];
	const recorded = Array.isArray(recordedList) ? recordedList : [];
	const index = indexRecordingPresence(recorded.filter(row => row?.importSource !== 'ts'), active);
	const importIdsByKey = new Map();
	for (const row of recorded) {
		if (row?.importSource !== 'ts') continue;
		const key = matchDetailResolver.makeCanonicalKey(row);
		if (!importIdsByKey.has(key)) importIdsByKey.set(key, new Set());
		importIdsByKey.get(key).add(String(row.id));
	}

	return (Array.isArray(entries) ? entries : []).map(entry => {
		const output = toV2Entry(entry);
		if (!RECORDED_STATUSES.has(output.status) || !output.recording || output.deletion !== null) return output;
		// Malformed legacy keys could survive conversion but were treated as absent
		// when the old comparison normalized the v2 row again.
		const key = matchDetailResolver.parseCanonicalKey(output.key) ? output.key : '';
		if (output.importSource === 'ts' ? importIdsByKey.get(key)?.has(output.recording.recordedId) :
			hasRecording(index, key, output.recording.recordedId)) return output;
		if (output.end > 0 && nowMs < output.end + graceMs) return output;
		output.deletion = { deletedAt: null, reason: 'recorded-missing' };
		return output;
	});
}

function formatBackupTimestamp(nowMs) {
	return new Date(nowMs).toISOString().replace(/[-:.TZ]/g, '');
}

function writeBackup(sourceFile, backupFile, fileSystem, reuseMatchingBackup) {
	fileSystem = fileSystem || fs;
	try {
		fileSystem.copyFileSync(sourceFile, backupFile, fs.constants.COPYFILE_EXCL);
	} catch (error) {
		if (!reuseMatchingBackup || !error || error.code !== 'EEXIST') throw error;
		const source = fileSystem.readFileSync(sourceFile);
		const backup = fileSystem.readFileSync(backupFile);
		if (!Buffer.from(source).equals(Buffer.from(backup))) {
			throw new Error('existing match v1 backup differs from the current source: ' + backupFile);
		}
	}
	return backupFile;
}

// Caller owns the match lock; shared by startup and the update transaction.
function runV2FixLocked(options) {
	options = options || {};
	const matchFile = options.matchFile;
	const store = options.reservationStore || reservationStore;
	const fileSystem = options.fs || fs;
	const legacyOnly = options.legacyOnly === true;
	const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();

	if (!matchFile) throw new Error('matchFile is required');

	let diagnostics = createMigrationDiagnostics(0);
	try {
		const original = store.readArray(matchFile);
		if (options.initialBuild && original.length > 0) {
			throw new Error("match v2 initial-build cannot replace existing history");
		}
		const inspections = original.map(inspectRuleUidCandidates);
		diagnostics = buildMigrationDiagnostics(original, inspections);
		const needsRuleUidCorrection = original.some((entry, index) =>
			requiresRuleUidCorrection(entry, inspections[index]));
		if (isAllV2(original) && (legacyOnly || !needsRuleUidCorrection)) {
			original.forEach(validateV2Entry);
			return Object.assign({ changed: false, skipped: true, backupFile: null, entries: original }, diagnostics);
		}

		const converted = original.map(toV2Entry);
		validateConversion(original, converted);
		converted.forEach(validateV2Entry);

		const backupFile = options.backupFile || matchFile + '.v1-backup-' + formatBackupTimestamp(nowMs);
		writeBackup(matchFile, backupFile, fileSystem, options.reuseMatchingBackup === true);
		if (options.save !== false) store.writeArrayAtomic(matchFile, converted);

		return Object.assign({
			changed: true,
			skipped: false,
			backupFile,
			entries: converted
		}, diagnostics);
	} catch (error) {
		diagnostics.fatalErrors++;
		error.matchV2Diagnostics = diagnostics;
		throw error;
	}
}

function runV2Fix(options) {
	options = options || {};
	if (!options.matchFile) throw new Error('matchFile is required');
	const store = options.reservationStore || reservationStore;
	return store.withLock(options.matchFile, () => runV2FixLocked(options));
}

module.exports = {
	SCHEMA_VERSION,
	DEFAULT_RECORDED_MISSING_GRACE_MS,
	getProgramIds,
	inspectRuleUidCandidates,
	isAllV2,
	isV2Entry,
	markRecordedMissing,
	programMatchesEntry,
	runV2Fix,
	runV2FixLocked,
	toV2Entry,
	validateConversion,
	validateV2Entry
};
