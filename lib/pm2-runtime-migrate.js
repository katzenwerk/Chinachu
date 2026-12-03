'use strict';

// thorn.44 may still invoke these entry points after a fast-forward. Resume
// any services it stopped, then hand off to the external PM2 configuration.
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {account, existingCli, resume} = require('./pm2-runtime-client');

try {
	const [root, binary, key, action] = process.argv.slice(2);
	if (action === 'prune') {
		// Older launchers request cleanup of every Node 24 installation.
		// Leave those runtimes for the administrator to review.
		process.exit(0);
	}
	if (!['check', 'references', 'repair-prune'].includes(action)) throw new Error('Unknown legacy PM2 action');
	const {uid, home} = account(key);
	if (action === 'repair-prune' && !process.stdin.isTTY) {
		const input = fs.readFileSync(0, 'utf8').trim();
		if (input) {
			const snapshot = JSON.parse(input);
			const names = snapshot.filter(item => item.pm2_env?.status === 'online' &&
				['chinachu-operator', 'chinachu-wui'].includes(item.name)).map(item => item.name);
			if (names.length) resume(existingCli(binary, path.join(home, '.pm2'), uid, root), root, snapshot, names);
		}
	}
	const command = action === 'references' ? 'migration-check' : 'runtime-repair';
	// repair-prune consumes its snapshot from a pipe. Use the controlling
	// terminal for the actual migration confirmation, never for a probe.
	const tty = action === 'repair-prune' && process.stdout.isTTY && !process.stdin.isTTY
		? fs.openSync('/dev/tty', 'r') : null;
	let result;
	try {
		result = spawnSync(path.join(root, 'chinachu'), ['service', command, uid === 0 ? 'root' : 'local'],
			{stdio: [tty ?? (action === 'repair-prune' && process.stdin.isTTY ? 'inherit' : 'ignore'), 'inherit', 'inherit']});
	} finally {
		if (tty !== null) fs.closeSync(tty);
	}
	if (result.error || result.signal) throw new Error('Could not check the external PM2 configuration');
	process.exitCode = result.status === 0 ? 0 : (action === 'check' ? 2 : 1);
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
