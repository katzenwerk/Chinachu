'use strict';

// Skips the reservations of episodes already recorded, for the rules that ask for it, and tells the user.
// The reservations are written by a child process: working them out again would hold up the WUI.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { planSkips } = require('./repeat-recording');

const SETTLE_MS = 3000;
const RETRY_MS = 60 * 1000;
// Nearer to its start a reservation is left to the Operator, which may be preparing it.
const LEAD_MS = 2 * 60 * 1000;
const SEPARATE_NOTICES = 3;

const DATE = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short',
	hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const titleOf = program => program.fullTitle || program.title || 'タイトル未取得';
const broadcast = program => `${DATE.format(Number(program.start))}（${Math.round(Number(program.seconds) / 60)}分）`;

// Applied under the lock of the ledger, to the reservations as they are then.
function applyChanges(reserves, { skip, release }, now) {
	const skipped = [];
	for (const { id, repeatSkip } of skip) {
		const reserve = reserves.find(item => String(item.id) === id);
		if (!reserve || reserve.isSkip || reserve.isManualReserved || reserve.recordRepeat || !(Number(reserve.start) > now + LEAD_MS / 2)) continue;
		Object.assign(reserve, { isSkip: true, repeatSkip });
		skipped.push(id);
	}
	for (const id of release) {
		const reserve = reserves.find(item => String(item.id) === id);
		if (!reserve?.isSkip || !reserve.repeatSkip) continue;
		delete reserve.isSkip;
		delete reserve.repeatSkip;
	}
	return skipped;
}

function applyInChild(root, changes) {
	return new Promise((resolve, reject) => {
		const child = execFile(process.execPath, [__filename, root], { cwd: root, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) return reject(new Error(String(stderr || error.message).trim()));
			try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
		});
		child.stdin.on('error', () => {});
		child.stdin.end(JSON.stringify(changes));
	});
}

// notices: [[program or null, detail]]
function notices(skipped) {
	const advice = '違う話なら、予約一覧で「スキップを取消（録画する）」を選んでください。';
	if (skipped.length <= SEPARATE_NOTICES) {
		return skipped.map(({ reserve, row }) => [reserve, `手元の録画: ${titleOf(row)}\n録画した放送: ${broadcast(row)}\n${advice}`]);
	}
	return [[null, `${skipped.length}件の予約をスキップします。\n` +
		skipped.map(({ reserve }) => `${titleOf(reserve)}　${reserve.channel?.name || ''} ${broadcast(reserve)}`).join('\n') + '\n' + advice]];
}

function createRepeatSkipper({ root, getPlacements, getLedgers, notify, log, apply = changes => applyInChild(root, changes), settleMs = SETTLE_MS }) {
	let timer = null;
	let running = false;
	let again = false;

	const exists = row => fs.promises.access(path.resolve(root, row.recorded)).then(() => true, () => false);

	async function run() {
		const ledgers = getLedgers();
		const uses = ledgers.rules.some(rule => rule?.skipRecorded === true);
		if (!uses && !ledgers.reserves.some(reserve => reserve?.repeatSkip)) return;
		const placements = await getPlacements();
		const { reserves, recorded, rules } = getLedgers();
		const plan = planSkips({ placements, reserves, recorded, rules, now: Date.now(), leadMs: LEAD_MS });
		const rows = new Map(recorded.map(row => [String(row?.id), row]));
		const present = await Promise.all(plan.skip.map(item => exists(rows.get(item.repeatSkip.recordedId))));
		plan.skip = plan.skip.filter((item, index) => present[index]);
		for (const reserve of reserves) {
			const row = reserve?.isSkip && reserve.repeatSkip && rows.get(String(reserve.repeatSkip.recordedId));
			if (row && !plan.release.includes(String(reserve.id)) && !await exists(row)) plan.release.push(String(reserve.id));
		}
		if (!plan.skip.length && !plan.release.length) return;
		const applied = new Set(await apply(plan));
		const skipped = plan.skip.filter(item => applied.has(item.id)).map(item => ({
			reserve: reserves.find(reserve => String(reserve?.id) === item.id), row: rows.get(item.repeatSkip.recordedId) }));
		log(`REPEAT SKIP: skipped=${skipped.length} released=${plan.release.length}`);
		for (const [program, detail] of notices(skipped)) notify(program, detail);
	}

	function schedule(delay = settleMs) {
		if (running) { again = true; return; }
		clearTimeout(timer);
		timer = setTimeout(async () => {
			running = true;
			let next = null;
			try { await run(); }
			catch (error) {
				// Also while the series is being made. The reservations stay as they are: recorded.
				if (error.statusCode !== 503) log('WARNING: REPEAT SKIP: ' + error.message);
				next = RETRY_MS;
			}
			running = false;
			if (again) next = settleMs;
			again = false;
			if (next !== null) schedule(next);
		}, delay);
		timer.unref();
	}
	return { schedule, run };
}

module.exports = { createRepeatSkipper, applyChanges, notices };

if (require.main === module) {
	(async () => {
		const changes = JSON.parse(fs.readFileSync(0, 'utf8'));
		const result = await require('./reservation-store').scheduleReservations(process.argv[2], {
			historyFirst: true, mutate: reserves => applyChanges(reserves, changes, Date.now())
		});
		process.stdout.write(JSON.stringify(result.operationResult), () => process.exit(0));
	})().catch(error => {
		fs.writeSync(2, error.message + '\n');
		process.exit(1);
	});
}
