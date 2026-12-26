'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const runtimePrivileges = require('../lib/runtime-privileges');

function createProcessFixture(options) {
	const calls = [];
	const fixture = {
		platform: options.platform || 'linux',
		getuid: () => options.uid,
		initgroups: (uid, gid) => calls.push([ 'initgroups', uid, gid ]),
		setgid: gid => calls.push([ 'setgid', gid ]),
		setuid: uid => calls.push([ 'setuid', uid ])
	};
	return { calls, fixture };
}

describe('Runtime privilege drop', function() {
	it('drops root privileges in a safe order, or refuses', () => {
		// Initializes supplementary groups before setgid and setuid for root.
		{
			const { calls, fixture } = createProcessFixture({ uid: 0 });

			assert.strictEqual(runtimePrivileges.dropPrivileges(fixture, { uid: 'chinachu', gid: 'video' }), true);
			assert.deepStrictEqual(calls, [
				[ 'initgroups', 'chinachu', 'video' ],
				[ 'setgid', 'video' ],
				[ 'setuid', 'chinachu' ]
			]);
		}
		// Rejects a root privilege drop without config uid.
		{
			const { fixture } = createProcessFixture({ uid: 0 });
			assert.throws(() => runtimePrivileges.dropPrivileges(fixture, { gid: 'video' }), /uid.*required/);
		}
	});
});
