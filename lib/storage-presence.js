'use strict';

// Periodic check of the recording destinations that must not wake a sleeping HDD.
// It reads only /proc/self/mountinfo and /sys, both answered from kernel memory, and
// never touches the destination itself (no stat, realpath, access, statfs or writes).
// Failures that need real I/O to show are left to the checks around each recording.

const fs = require('fs');
const path = require('path');
const storageHealth = require('./storage-health');

const ABNORMAL = Object.freeze({
	'not-mounted': 'マウントされていません。ディスクが外れたか、マウントに失敗した可能性があります。',
	'read-only': '読み取り専用になっています。ディスクのエラーで切り替わった可能性があります。',
	'device-missing': 'ディスクが見つかりません。取り外されたか、接続が切れた可能性があります。',
	'device-offline': 'ディスクが応答していません。'
});

function isWithin(parent, child) {
	const relative = path.relative(parent, child);
	return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

// The mount the destination should be on: the configured expectedMount, else the most specific
// mount a full check has seen. A later full check may run while the disk is unmounted and see the
// parent filesystem instead; a mount that only contains the known one never replaces it.
function chooseReferenceMount(known, candidate) {
	if (!candidate) return known || null;
	if (!known) return candidate;
	if (candidate !== known && isWithin(candidate, known)) return known;
	return candidate;
}

function inspectPresence(mountPoint, options = {}) {
	const fsImpl = options.fs || fs;
	const sysRoot = options.sysRoot || '/sys';
	const mounts = options.mounts;
	const mount = mounts.find(item => item.mountPoint === mountPoint);
	if (!mount) return { status: 'not-mounted', mountPoint };
	if (mount.mountOptions.includes('ro') || mount.superOptions.includes('ro')) return { status: 'read-only', mountPoint };
	// Only filesystems on a block device have one to look for (major 0 is NFS, tmpfs, FUSE, btrfs...).
	if (String(mount.source).startsWith('/dev/') && !String(mount.filesystemId).startsWith('0:')) {
		const device = path.join(sysRoot, 'dev', 'block', mount.filesystemId);
		if (!fsImpl.existsSync(device)) return { status: 'device-missing', mountPoint };
		// A partition keeps its disk's state one level up. The '..' must stay in the string: the kernel
		// resolves it after following the /sys/dev/block symlink, path.join would drop the link.
		for (const file of [device + '/device/state', device + '/../device/state']) {
			let state;
			try { state = fsImpl.readFileSync(file, 'utf8').trim(); } catch (_) { continue; }
			// A working SCSI/SATA disk reads "running"; an NVMe controller reads "live".
			if (state !== 'running' && state !== 'live') return { status: 'device-offline', mountPoint, detail: state };
			break;
		}
	}
	return { status: 'ok', mountPoint };
}

// Confirms a status only after it is seen `confirmCount` times in a row, so a moment during a
// remount does not notify. onConfirmed(destination, result, previous) runs for every check while a
// destination is abnormal (the notifier decides when to repeat) and once when it becomes ok.
function createPresenceWatch(options) {
	const confirmCount = options.confirmCount || 2;
	const states = new Map();

	function check() {
		let mounts;
		try {
			mounts = storageHealth.parseMountInfo((options.fs || fs).readFileSync('/proc/self/mountinfo', 'utf8'));
		} catch (_) {
			return;
		}
		for (const destination of options.getDestinations()) {
			const state = states.get(destination.path) || { reference: null, candidate: null, seen: 0, confirmed: null };
			states.set(destination.path, state);
			state.reference = destination.expectedMount ||
				chooseReferenceMount(state.reference, options.getObservedMount(destination));
			// Nothing to compare against until a full check has seen where the destination lives.
			if (!state.reference) continue;
			const result = inspectPresence(state.reference, { mounts, fs: options.fs, sysRoot: options.sysRoot });
			if (result.status === state.candidate) state.seen++;
			else { state.candidate = result.status; state.seen = 1; }
			if (state.seen < confirmCount) continue;
			const previous = state.confirmed;
			state.confirmed = result.status;
			if (previous !== result.status || result.status !== 'ok') options.onConfirmed(destination, result, previous);
		}
	}

	return { check };
}

// The destinations whose disk the Operator confirmed to be away, as [{ path, mountPoint }]. The WUI reads
// it to show their recordings as missing and to leave them alone in the ledgers. Rewritten on a change only.
const AWAY = new Set(['not-mounted', 'device-missing', 'device-offline']);
const awayFile = root => path.join(root, 'data', 'storage-away.json');

function readAway(root) {
	try {
		const rows = JSON.parse(fs.readFileSync(awayFile(root), 'utf8'));
		return Array.isArray(rows) ? rows.filter(row => row && typeof row.path === 'string') : [];
	} catch (_) { return []; }
}

function noteAway(root, destination, result) {
	const rows = readAway(root);
	const known = rows.some(row => row.path === destination.path);
	const away = AWAY.has(result.status);
	if (known === away) return;
	const next = rows.filter(row => row.path !== destination.path);
	if (away) next.push({ path: destination.path, mountPoint: result.mountPoint });
	require('./reservation-store').writeArrayAtomic(awayFile(root), next);
}

// Returns a function that gives, for now, the test "is this file on a disk that is away?", or null when
// every disk is there. The file is read again only when it changed.
function createAwayLookup(root, getDestinations) {
	let stamp, away = new Set();
	return () => {
		let next = null;
		try { const stat = fs.statSync(awayFile(root)); next = stat.ino + ':' + stat.mtimeMs; } catch (_) { /* never written */ }
		if (next !== stamp) { stamp = next; away = new Set(readAway(root).map(row => row.path)); }
		if (!away.size) return null;
		const destinations = getDestinations().map(item => item.path).sort((a, b) => b.length - a.length);
		if (!destinations.some(item => away.has(item))) return null;
		return file => {
			if (typeof file !== 'string' || !file) return false;
			const absolute = path.resolve(root, file);
			return away.has(destinations.find(item => isWithin(item, absolute)));
		};
	};
}

module.exports = { ABNORMAL, chooseReferenceMount, inspectPresence, createPresenceWatch, readAway, noteAway, createAwayLookup };
