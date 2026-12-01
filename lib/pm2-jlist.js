'use strict';

// PM2 can write its CLI/daemon version mismatch notice to jlist stdout.
function parsePm2List(output) {
	const input = String(output);
	let list;
	try {
		list = JSON.parse(input);
	} catch (_) {
		const json = input.split(/\r?\n/).filter(line =>
			!/^(>>>> In-memory PM2 is out-of-date, do:|>>>> \$ pm2 update|In memory PM2 version:|Local PM2 version:)/
				.test(line.replace(/\x1b\[[0-9;]*m/g, '').trimStart())).join('\n');
		list = JSON.parse(json);
	}
	if (!Array.isArray(list)) throw new TypeError('Invalid PM2 process list');
	return list;
}

module.exports = { parsePm2List };

if (require.main === module) {
	try {
		process.stdout.write(JSON.stringify(parsePm2List(require('node:fs').readFileSync(0, 'utf8'))));
	} catch (_) {
		console.error('PM2 jlist の JSON を読み取れません。');
		process.exitCode = 1;
	}
}
