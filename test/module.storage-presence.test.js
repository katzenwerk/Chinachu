'use strict';

const assert = require('assert');
const { describe, it } = require('node:test');
const presence = require('../lib/storage-presence');

function mountLine(id, mountPoint, source, options = 'rw,relatime') {
	return `40 1 ${id} / ${mountPoint} ${options} shared:1 - ext4 ${source} rw`;
}

describe('storage presence', function() {
	it('judges destinations from mount information and /sys alone, and confirms before telling', function() {
		const files = new Map();
		let mountinfo = [mountLine('8:2', '/', '/dev/sda2'), mountLine('8:17', '/media/tv', '/dev/sdb1')].join('\n');
		const touched = [];
		const fakeFs = {
			readFileSync(file) {
				touched.push(file);
				if (file === '/proc/self/mountinfo') return mountinfo;
				if (files.has(file)) return files.get(file);
				throw Object.assign(new Error('missing'), { code: 'ENOENT' });
			},
			existsSync(file) { touched.push(file); return file === '/sys/dev/block/8:17'; }
		};
		files.set('/sys/dev/block/8:17/../device/state', 'running\n');

		const seen = [];
		const watch = presence.createPresenceWatch({
			fs: fakeFs,
			getDestinations: () => [{ path: '/media/tv/recorded', expectedMount: null }],
			// A full check that ran while the disk was unmounted saw the root filesystem instead.
			getObservedMount: () => seen.length >= 2 ? '/' : '/media/tv',
			onConfirmed: (destination, result, previous) => seen.push([result.status, previous])
		});
		watch.check(); watch.check();
		assert.deepStrictEqual(seen, [['ok', null]]);

		// Unplugged with the mount left behind: the block device is gone from /sys.
		mountinfo = mountinfo.replace('8:17', '8:33');
		watch.check();
		assert.strictEqual(seen.length, 1);
		watch.check(); watch.check();
		assert.deepStrictEqual(seen.slice(1), [['device-missing', 'ok'], ['device-missing', 'device-missing']]);

		// Unmounted: the reference stays /media/tv although the observed mount fell back to /.
		mountinfo = mountLine('8:2', '/', '/dev/sda2');
		watch.check(); watch.check();
		assert.deepStrictEqual(seen.at(-1), ['not-mounted', 'device-missing']);

		mountinfo = [mountLine('8:2', '/', '/dev/sda2'), mountLine('8:17', '/media/tv', '/dev/sdb1', 'ro,relatime')].join('\n');
		watch.check(); watch.check();
		assert.deepStrictEqual(seen.at(-1), ['read-only', 'not-mounted']);

		mountinfo = [mountLine('8:2', '/', '/dev/sda2'), mountLine('8:17', '/media/tv', '/dev/sdb1')].join('\n');
		files.set('/sys/dev/block/8:17/../device/state', 'offline\n');
		watch.check(); watch.check();
		assert.deepStrictEqual(seen.at(-1), ['device-offline', 'read-only']);
		files.set('/sys/dev/block/8:17/../device/state', 'running\n');
		watch.check(); watch.check();
		assert.deepStrictEqual(seen.at(-1), ['ok', 'device-offline']);
		// An NVMe controller reads "live" when working.
		files.set('/sys/dev/block/8:17/../device/state', 'live\n');
		const notified = seen.length;
		watch.check(); watch.check();
		assert.strictEqual(seen.length, notified);

		// Nothing under the destination itself was read.
		assert.ok(touched.every(file => file === '/proc/self/mountinfo' || file.startsWith('/sys/')));
	});
});
