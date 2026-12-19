'use strict';

const path = require('path');

function destinationToken(destination) {
	return destination && (destination.id ? 'id:' + destination.id : 'path:' + path.resolve(destination.path));
}

function matchesDestination(storage, destination) {
	if (!storage || !destination) return false;
	if ((storage.id || null) !== (destination.id || null)) return false;
	const storedPath = storage.configuredPath || storage.path;
	const configuredPath = destination.configuredPath || destination.path;
	if (!storedPath || !configuredPath || path.resolve(storedPath) !== path.resolve(configuredPath)) return false;
	return (storage.expectedMount || null) === (destination.expectedMount || null) &&
		(storage.rootProtectionEnabled === true) === (destination.rootProtectionEnabled === true);
}

function isCompatible(state, options) {
	options = options || {};
	return !!state && state.schemaVersion === 3 && state.action === options.action &&
		!!state.thresholds && state.thresholds.cleanupMB === options.cleanupMB &&
		state.thresholds.warningMB === options.warningMB &&
		state.thresholds.warningEnabled === options.warningEnabled &&
		Array.isArray(state.storages);
}

// The WUI may run with newer thresholds than the Operator (settings saved, Operator not restarted yet).
// Capacity itself does not depend on thresholds, so keep it and report which thresholds wrote it.
function readSnapshot(fsImpl, filename, options) {
	try {
		const state = JSON.parse(fsImpl.readFileSync(filename, 'utf8'));
		if (!state || state.schemaVersion !== 3 || !Array.isArray(state.storages)) return null;
		return { state: state, outdated: !isCompatible(state, options) };
	} catch (_) {
		return null;
	}
}

// Same rule as storage-health's inspection, applied to a stored capacity with the current thresholds.
function reclassify(storage, options) {
	if (!storage || (storage.status !== 'ok' && storage.status !== 'low-space') ||
		storage.capacityReliable !== true || !Number.isFinite(storage.available)) return storage;
	const cleanupMB = Number(options.cleanupMB);
	const warningMB = Number(options.warningMB);
	const availableMB = storage.available / 1024 / 1024;
	let phase = null;
	if (Number.isFinite(cleanupMB) && cleanupMB > 0 && availableMB < cleanupMB) phase = 'cleanup';
	else if (options.warningEnabled === true && Number.isFinite(warningMB) && warningMB > cleanupMB && availableMB < warningMB) phase = 'warning';
	storage.lowSpacePhase = phase;
	storage.status = phase ? 'low-space' : 'ok';
	return storage;
}

function readCompatibleSnapshot(fsImpl, filename, options) {
	try {
		const state = JSON.parse(fsImpl.readFileSync(filename, 'utf8'));
		return isCompatible(state, options) ? state : null;
	} catch (_) {
		return null;
	}
}

function atomicWriteJson(fsImpl, filename, value) {
	const temporary = path.join(path.dirname(filename), '.' + path.basename(filename) + '.tmp');
	let fd = null;
	try {
		const json = JSON.stringify(value);
		fd = fsImpl.openSync(temporary, 'w', 0o600);
		fsImpl.writeFileSync(fd, json, 'utf8');
		if (typeof fsImpl.fsyncSync === 'function') fsImpl.fsyncSync(fd);
		fsImpl.closeSync(fd);
		fd = null;
		fsImpl.renameSync(temporary, filename);
	} catch (error) {
		if (fd !== null) {
			try { fsImpl.closeSync(fd); } catch (_) {}
		}
		try { fsImpl.unlinkSync(temporary); } catch (_) {}
		throw error;
	}
}

module.exports = {
	atomicWriteJson: atomicWriteJson,
	destinationToken: destinationToken,
	isCompatible: isCompatible,
	matchesDestination: matchesDestination,
	readCompatibleSnapshot: readCompatibleSnapshot,
	readSnapshot: readSnapshot,
	reclassify: reclassify
};
