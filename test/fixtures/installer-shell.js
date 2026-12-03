'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const tools = [
	'awk', 'basename', 'bash', 'cat', 'chmod', 'cmp', 'cp', 'cut', 'dirname', 'env', 'flock', 'grep', 'gzip',
	'ln', 'mkdir', 'mktemp', 'mv', 'nice', 'ps', 'readlink', 'realpath', 'rm', 'rmdir', 'sed', 'sha256sum', 'sleep', 'stat',
	'tar', 'touch', 'tr', 'wc'
];

function runShell(root, args) {
	const bin = path.join(root, 'fixture-bin');
	const home = path.join(root, 'fixture-home');
	if (!fs.existsSync(bin)) {
		fs.mkdirSync(bin);
		for (const name of tools) {
			const target = ['/usr/bin', '/bin'].map(dir => path.join(dir, name)).find(file => fs.existsSync(file));
			if (target) fs.symlinkSync(target, path.join(bin, name));
		}
		fs.symlinkSync(process.execPath, path.join(bin, 'node'));
		fs.mkdirSync(home);
	}

	// Keep host PATH, shell startup files, credentials and PM2 state out of child shells.
	return spawnSync('/bin/bash', args, {
		cwd: root,
		env: { PATH: bin, HOME: home, TMPDIR: root, LC_ALL: 'C' },
		encoding: 'utf8',
		timeout: 10000
	});
}

module.exports = { runShell };
