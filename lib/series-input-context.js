'use strict';

const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const manual = require('./series-manual-store');
const channelMap = require('./syobocal-channel-map');
const { createProgLookupStore } = require('./proglookup-store');
const { placementRow } = require('./series-recording-results');

function stableJson(value) {
	return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ?
		Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

function fileState(filename, optional) {
	try {
		const s = fs.statSync(filename, { bigint: true });
		return [filename, String(s.dev), String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs)];
	} catch (error) {
		if (optional && error.code === 'ENOENT') return [filename, 'missing'];
		throw error;
	}
}
function ledgerEntries(options) {
	return ['reserves', 'recorded', 'match'].map(key => {
		const filename = options.ledgerPaths[key];
		if (typeof filename !== 'string' || !filename) throw new Error(key + ' ledger path is required');
		return [key, filename];
	});
}
function sourceFiles(options) {
	const files = ledgerEntries(options).map(([, filename]) => filename).concat(options.manualPath);
	if (options.libraryPath) files.push(options.libraryPath);
	if (options.useSyobocal !== false) {
		files.push(options.dictionaryPath, options.channelMapPath);
		if (options.schedulePath) files.push(options.schedulePath);
		if (options.progLookupPath) files.push(options.progLookupPath);
	}
	if (usesDrama(options)) files.push(options.dramaPath, options.dramaPath + '-wal');
	return files;
}
function optionalSource(options, filename) {
	return [options.manualPath, options.channelMapPath, options.dictionaryPath, options.schedulePath, options.progLookupPath, options.libraryPath].includes(filename);
}
function usesDrama(options) {
	return options.dramaPath && (options.dramaSources?.bangumi !== false || options.dramaSources?.wikipedia !== false);
}
function dramaFile(options, filename) {
	return options.dramaPath && (filename === options.dramaPath || filename === options.dramaPath + '-wal');
}
function dramaSourceState(options) {
	return usesDrama(options) ? [options.dramaPath, options.dramaPath + '-wal'].map(filename => {
		try { return fileState(filename, true); } catch { return [filename, 'unavailable']; }
	}) : [];
}
function sourceStateSync(options) {
	return JSON.stringify([sourceFiles(options).map(filename => {
		try { return fileState(filename, optionalSource(options, filename)); }
		catch (error) { if (dramaFile(options, filename)) return [filename, 'unavailable']; throw error; }
	})]);
}
function capturedInputs(signature, options, ignoreManual = false) {
	return JSON.parse(signature)[0].filter(([filename]) =>
		!dramaFile(options, filename) && (!ignoreManual || filename !== options.manualPath));
}
// The signature with the drama dictionary entries taken from base, so that a drama
// change can wait until the series service decides to read it.
function withDramaOf(signature, base, options) {
	const [files] = JSON.parse(signature);
	const [baseFiles] = JSON.parse(base);
	return JSON.stringify([files.map((entry, i) =>
		dramaFile(options, entry[0]) && baseFiles[i]?.[0] === entry[0] ? baseFiles[i] : entry)]);
}
// The signature with base's entries for the files that only got other recording results.
function withResultsOf(signature, base, samePlacement) {
	const [baseFiles] = JSON.parse(base);
	return JSON.stringify([JSON.parse(signature)[0].map((entry, i) =>
		baseFiles[i]?.[0] === entry[0] && samePlacement(entry[0], entry, baseFiles[i]) ? baseFiles[i] : entry)]);
}
function requiresFullCapture(previous, current, options) {
	const [oldFiles] = JSON.parse(previous);
	const [newFiles] = JSON.parse(current);
	return newFiles.some((entry, i) => (entry[0] === options.manualPath || dramaFile(options, entry[0])) &&
		!isDeepStrictEqual(entry, oldFiles[i]));
}

// True when the two states differ, but only in the drama dictionary files.
function onlyDramaChanged(previous, current, options) {
	if (previous === current) return false;
	const [oldFiles] = JSON.parse(previous);
	const [newFiles] = JSON.parse(current);
	return oldFiles.length === newFiles.length && newFiles.every((entry, i) =>
		dramaFile(options, entry[0]) || isDeepStrictEqual(entry, oldFiles[i]));
}

function channelEvidence(map) {
	const mappings = rows => (rows || []).map(row => [row.nid, row.sid, row.status, row.chId,
		row.chIds || [], row.candidateChIds || [], row.acquisitionCandidateChIds || []]);
	return map ? { channels: mappings(map.channels), unresolved: mappings(map.unresolved) } : null;
}

function progLookupEvidence(store) {
	const { programs, coverage } = store?.getSnapshot() || { programs: [], coverage: [] };
	// Preserve each boundary and kind: both overlap and complete containment
	// are used by the resolver. Acquisition timestamps and counts are metadata.
	const windows = coverage.map(row => stableJson([row.kind, row.startMs, row.endMs,
		[...new Set(row.chIds)].sort((a, b) => a - b)]));
	return { programs, coverage: [...new Set(windows)].sort() };
}

function readProgLookup(filename) {
	const store = createProgLookupStore({ path: filename });
	const state = store.getStateSnapshot();
	if (state.loadError) throw new Error('ProgLookup cache: ' + state.loadError);
	const snapshot = store.getSnapshot();
	store.getSnapshot = () => snapshot;
	return store;
}

function readChannelMap(filename) {
	const map = channelMap.readIndependentChannelMap(filename);
	if (!map && fs.existsSync(filename)) throw new Error('invalid independent channel map');
	return map;
}

function openDictionary(filename) {
	const db = new DatabaseSync(filename, { readOnly: true });
	try {
		db.exec('PRAGMA query_only=ON');
		const row = db.prepare("SELECT value FROM dictionary_meta WHERE key='published'").get();
		const publication = row && JSON.parse(row.value);
		if (!publication?.generation || publication.source !== 'syobocal-official-titlelookup') throw new Error('invalid dictionary publication');
		return { db, publication };
	} catch (error) {
		db.close();
		throw error;
	}
}

function sameDictionary(left, right) {
	// The resolver and dictionary browser read these three tables. Publication
	// metadata can change independently of the titles, aliases and episodes.
	for (const query of ['SELECT * FROM titles ORDER BY tid',
		'SELECT * FROM aliases ORDER BY tid, lookup_key',
		'SELECT * FROM episodes ORDER BY tid, episode, subtitle, lookup_key']) {
		const a = left.prepare(query).iterate(), b = right.prepare(query).iterate();
		try {
			for (const row of a) {
				const candidate = b.next();
				if (candidate.done || !isDeepStrictEqual(row, candidate.value)) return false;
			}
			if (!b.next().done) return false;
		} finally { b.return(); }
	}
	return true;
}

// The series does not use "extra", and each programme repeats the channel it is listed under.
function scheduleChannel(channel) {
	if (!channel || !Array.isArray(channel.programs)) return channel;
	const { programs, ...own } = channel;
	const shared = new Map();
	return { ...own, programs: programs.map(program => {
		if (!program || typeof program !== 'object') return program;
		const row = {};
		for (const field of Object.keys(program)) if (field !== 'extra') row[field] = program[field];
		if (row.channel) {
			const text = JSON.stringify(row.channel);
			if (!shared.has(text)) shared.set(text, row.channel);
			row.channel = shared.get(text);
		}
		return row;
	}) };
}

// The programmes are needed only while broadcasts are matched, so they are read again for that.
// Otherwise the list of channels is enough (station names of MP4 files).
function scheduleSource(filename) {
	const { createHash } = require('node:crypto');
	const { onDemand } = require('./series-resolver');
	const read = () => filename ? readLedger('schedule', filename) : [];
	const programs = onDemand(read);
	const rows = programs.get();
	const hash = createHash('sha1');
	for (const row of rows) hash.update(JSON.stringify(row) + '\n');
	return {
		digest: hash.digest('base64'),
		channels: rows.map(row => { const { programs: _programs, ...channel } = row || {}; return channel; }),
		programs: programs.get,
		releaseUnused: programs.releaseUnused,
		[Symbol.iterator]: () => programs.get()[Symbol.iterator]()
	};
}

function readLedger(key, filename) {
	const rows = JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/u, ''));
	if (!Array.isArray(rows)) throw new Error(key + ' ledger must contain an array');
	if (key === 'schedule') return rows.map(scheduleChannel);
	return key === 'recorded' || key === 'match' ? rows.map(placementRow) : rows;
}

// Unchanged rows stay the objects that the projection already holds, so that an update does
// not leave a second copy of the ledger in memory.
function keepUnchanged(rows, previous) {
	const identity = row => row?.id ?? row?.key;
	const former = new Map(previous.map(row => [identity(row), row]));
	return rows.map(row => {
		const old = former.get(identity(row));
		return old && isDeepStrictEqual(old, row) ? old : row;
	});
}

function captureUpdate(context, options, expected) {
	if (requiresFullCapture(context.signature, expected, options)) return null;
	// The service may hold back a drama change; it is not read in a delta update.
	const readSignature = withDramaOf(sourceStateSync(options), expected, options);
	if (readSignature !== expected) throw busy();
	const [files] = JSON.parse(readSignature);
	const [previous] = JSON.parse(context.readSignature);
	const changed = filename => filename && files.some((entry, i) =>
		entry[0] === filename && !isDeepStrictEqual(entry, previous[i]));
	const present = filename => files.some(entry => entry[0] === filename && entry[1] !== 'missing');
	const next = { ...context, inputs: { ...context.inputs }, readSignature, signature: expected };
	if (changed(options.dictionaryPath)) {
		if (!context.db || !present(options.dictionaryPath)) return null;
		const { db } = openDictionary(options.dictionaryPath);
		try {
			if (!sameDictionary(context.db, db)) return null;
		} finally { db.close(); }
		// Retain the pinned handle and its publication identity for correction tokens.
	}
	if (changed(options.schedulePath)) {
		const schedule = scheduleSource(present(options.schedulePath) ? options.schedulePath : null);
		if (context.schedule.digest !== schedule.digest) next.schedule = schedule;
	}
	if (changed(options.channelMapPath)) {
		const map = readChannelMap(options.channelMapPath);
		if (!isDeepStrictEqual(channelEvidence(context.independentMap), channelEvidence(map))) next.independentMap = map;
	}
	if (changed(options.progLookupPath)) {
		next.progLookupStore = readProgLookup(options.progLookupPath);
		const evidence = progLookupEvidence(next.progLookupStore);
		if (!isDeepStrictEqual(context.progEvidence, evidence)) next.progEvidence = evidence;
	}
	for (const [key, filename] of ledgerEntries(options)) {
		if (changed(filename)) next.inputs[key] = keepUnchanged(readLedger(key, filename), context.inputs[key]);
	}
	assertCaptureCurrent(next, options);
	return next;
}

async function sourceState(options) {
	const files = sourceFiles(options);
	const stats = await Promise.all(files.map(async filename => {
		try {
			const s = await fs.promises.stat(filename, { bigint: true });
			return [filename, String(s.dev), String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs)];
		} catch (error) {
			if (dramaFile(options, filename)) return [filename, 'unavailable'];
			if (error.code === 'ENOENT' && optionalSource(options, filename)) return [filename, 'missing'];
			throw error;
		}
	}));
	return JSON.stringify([stats]);
}
function busy() {
	return Object.assign(new Error('入力情報を確認中です。更新完了後に再操作してください。'), { code: 'inputs-busy', statusCode: 503 });
}
// Only the short read/open interval must be stable. The database handle pins
// the published inode; dictionary indexing and projection happen after this.
function captureInputs(options) {
	for (let attempt = 0; attempt < 3; attempt++) {
		let db;
		try {
			const before = sourceStateSync(options);
			const useSyobocal = options.useSyobocal !== false;
			const inputs = {};
			for (const [key, filename] of ledgerEntries(options)) {
				inputs[key] = readLedger(key, filename);
			}
			const scheduleState = JSON.parse(before)[0].find(([filename]) => filename === options.schedulePath);
			const schedule = scheduleSource(scheduleState && scheduleState[1] !== 'missing' ? options.schedulePath : null);
			const manualState = manual.createSeriesManualStore({ path: options.manualPath }).exportState();
			const progLookupStore = useSyobocal && options.progLookupPath ? readProgLookup(options.progLookupPath) : null;
			const independentMap = useSyobocal ? readChannelMap(options.channelMapPath) : null;
			let publication = { generation: useSyobocal ? 'missing' : 'disabled' };
			if (useSyobocal && fs.existsSync(options.dictionaryPath)) {
				({ db, publication } = openDictionary(options.dictionaryPath));
			}
			const context = { inputs, schedule, manualState, progLookupStore, progEvidence: progLookupEvidence(progLookupStore),
				independentMap, db, publication,
				signature: before, readSignature: before };
			assertCaptureCurrent(context, options);
			return context;
		} catch (error) {
			db?.close();
			if (attempt === 2) { error.statusCode = error.statusCode || 503; throw error; }
		}
	}
}
function assertCaptureCurrent(context, options, ignoreManual = false) {
	const previous = capturedInputs(context.readSignature, options, ignoreManual);
	const current = capturedInputs(sourceStateSync(options), options, ignoreManual);
	if (!isDeepStrictEqual(previous, current)) throw busy();
}

// Keep bulk freshness aligned with the evidence used by matching. The schedule
// stamp is sufficient here: it has already been read into each captured context.
function projectionIdentity(context, options) {
	const { createHash } = require('node:crypto');
	const schedule = JSON.parse(context.readSignature)[0].find(([filename]) => filename === options.schedulePath);
	return createHash('sha256').update(stableJson({ inputs: context.inputs, schedule,
		overrides: context.manualState.overrides, workRules: context.manualState.workRules, localSeries: context.manualState.localSeries,
		dictionary: context.publication.generation, channels: channelEvidence(context.independentMap),
		progLookup: context.progEvidence })).digest('hex');
}

module.exports = { sourceState, sourceStateSync, captureInputs, captureUpdate, requiresFullCapture, onlyDramaChanged, withDramaOf, withResultsOf, assertCaptureCurrent,
	busy, dramaSourceState, fileState, channelEvidence, progLookupEvidence, projectionIdentity, stableJson };
