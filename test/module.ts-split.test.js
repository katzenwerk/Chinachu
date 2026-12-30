'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { openTsSplitter } = require('../lib/ts-split');
const { createMaintenance } = require('../lib/recorded-maintenance');

const PACKET = 188, CYCLE = 2 ** 33, VIDEO = 0x100, AUDIO = 0x110;

function packet(pid, payload, { start = false, pcr = null } = {}) {
	const data = Buffer.alloc(PACKET, 0xff);
	const room = PACKET - 4 - payload.length;
	data.writeUInt32BE((0x47000010 | (start ? 0x400000 : 0) | pid << 8 | (room ? 0x20 : 0)) >>> 0, 0);
	if (room) {
		data[4] = room - 1;
		if (room > 1) data[5] = pcr === null ? 0 : 0x10;
		if (pcr !== null) { data.writeUInt32BE(Math.floor(pcr / 2), 6); data[10] = pcr % 2 << 7; }
	}
	payload.copy(data, PACKET - payload.length);
	return data;
}

function pes(id, pts, body) {
	const head = Buffer.from([0, 0, 1, id, 0, 0, 0x80, 0x80, 5, 0x21 | Math.floor(pts / 2 ** 30) << 1, 0, 0, 0, 0]);
	head.writeUInt16BE(Math.floor(pts / 2 ** 15) % 2 ** 15 * 2 + 1, 10);
	head.writeUInt16BE(pts % 2 ** 15 * 2 + 1, 12);
	return Buffer.concat([head, Buffer.from(body)]);
}

const PAT = packet(0, Buffer.from([0, 0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe2, 0, 0, 0, 0, 0]), { start: true });
const PMT = packet(0x200, Buffer.from([0, 2, 0xb0, 23, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0,
	0x02, 0xe1, 0, 0xf0, 0, 0x0f, 0xe1, 0x10, 0xf0, 0, 0, 0, 0, 0]), { start: true });

// Ten pictures a second, one in five decodable on its own. The sound is sent 0.3 seconds after its picture.
function broadcast(from, to, base) {
	const packets = [], stamp = tenths => (base + tenths * 9000 + CYCLE) % CYCLE;
	for (let tenth = from; tenth < to; tenth++) {
		if (tenth % 5 === 0) packets.push(PAT, PMT);
		packets.push(packet(VIDEO, pes(0xe0, stamp(tenth), tenth % 5 ? [0, 0, 1, 0] : [0, 0, 1, 0xb3]), { start: true, pcr: stamp(tenth - 5) }));
		packets.push(packet(AUDIO, pes(0xc0, stamp(tenth - 3), [1]), { start: true }));
	}
	return Buffer.concat(packets);
}

const fileOf = data => ({ async read(buffer, offset, length, position) {
	return { bytesRead: data.copy(buffer, offset, position, position + length) };
} });

function times(part, pid, base) {
	const found = [];
	for (let at = 0; at < part.length; at += PACKET) {
		assert.equal(part[at], 0x47);
		if (part.readUInt16BE(at + 1) % 0x2000 !== pid) continue;
		const pts = part.subarray(at + 5 + part[at + 4] + 9);
		const value = (pts[0] >> 1 & 7) * 2 ** 30 + (pts.readUInt16BE(1) >> 1) * 2 ** 15 + (pts.readUInt16BE(3) >> 1);
		found.push(((value - base + CYCLE + 90000) % CYCLE - 90000) / 9000);
	}
	return found;
}

test('a recording is cut by time across an interruption and a clock that wraps', async () => {
	// The clock wraps after 20 seconds. The recording stops at 60 seconds, inside a packet, and goes on at 90.
	const base = CYCLE - 20 * 90000;
	const recorded = Buffer.concat([broadcast(0, 600, base), PAT.subarray(0, 112), broadcast(900, 1500, base)]);
	const splitter = await openTsSplitter(fileOf(recorded), recorded.length);
	const cuts = [];
	for (const seconds of [0, 30.2, 75, 120]) cuts.push(await splitter.findCut(seconds));
	assert.deepEqual(cuts.map(cut => cut.at), [0, 30, 90, 120]);

	const parts = [];
	for (let i = 0; i < cuts.length; i++) {
		const written = [];
		await splitter.writePart(cuts[i], cuts[i + 1] || null, async data => { written.push(Buffer.from(data)); });
		parts.push(Buffer.concat(written));
	}
	// Every picture and every sound is in one part only, and in the part of its own time.
	const pictures = parts.map(part => times(part, VIDEO, base)), sounds = parts.map(part => times(part, AUDIO, base));
	assert.deepEqual(pictures.map(list => [list[0], list.at(-1)]), [[0, 299], [300, 599], [900, 1199], [1200, 1499]]);
	assert.deepEqual(sounds.map(list => [list[0], list.at(-1)]), [[-3, 299], [300, 899], [900, 1199], [1200, 1496]]);
	assert.equal(sounds.flat().length, 1200);

	await assert.rejects(splitter.findCut(200), /録画の長さを超えています/);
});

test('a split gives way to a recording, and enters every episode or leaves nothing behind', { timeout: 30000 }, async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-split-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const recordings = path.join(root, 'recorded'), source = path.join(recordings, 'whole.ts');
	fs.mkdirSync(recordings); fs.mkdirSync(path.join(root, 'data'));
	fs.symlinkSync(path.join(__dirname, '../lib'), path.join(root, 'lib'), 'dir');
	fs.writeFileSync(source, broadcast(0, 600, 0));
	const program = { id: 'whole', title: '架空の作品', fullTitle: '架空の作品 #01-#02[字]', start: 1700000000000, end: 1700000060000, seconds: 60,
		channel: { id: 'c1', type: 'CS', channel: 'CS1', sid: 1, name: '架空チャンネル' }, category: 'anime', flags: ['字'], episode: 1,
		subTitle: '', detail: '', description: '', extra: {}, recorded: source };
	const ledger = path.join(root, 'data/recorded.json'), read = () => JSON.parse(fs.readFileSync(ledger, 'utf8'));
	for (const name of ['recorded', 'reserves', 'reserves2', 'recording', 'match', 'schedule']) {
		fs.writeFileSync(path.join(root, 'data', name + '.json'), JSON.stringify(name === 'recorded' ? [program] : []));
	}
	const config = { recordedDir: recordings, recordedFormat: '<title>.ts' };
	fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
	const maintenance = createMaintenance({ root, config, thumbnail: { getStatus: () => ({}) }, canStart: () => true, wake() {}, onChanged() {},
		delay: () => 0, importCanCommit: () => true, importBlocked: () => false });
	t.after(() => maintenance.stop());
	const settle = async () => { while (maintenance.isBusy()) await new Promise(resolve => setTimeout(resolve, 10)); };
	const status = async () => (await maintenance.request({ action: 'state', id: 'whole' })).split;
	async function start(second) {
		const check = at => maintenance.request({ action: 'split-check', id: 'whole', split: { title: '架空の作品', parts: [
			{ start: 0, kind: 'episode', number: 1, subtitle: 'はじまり' }, { start: at, ...second }] } });
		// It starts without a turn in the queue, and one asked for later takes the place of the first.
		await check(20); await check(30);
		let job;
		do {
			await new Promise(resolve => setTimeout(resolve, 10));
			({ job } = await maintenance.request({ action: 'state', id: 'whole' }));
		} while (job.status === 'running');
		assert.equal(job.status, 'complete', job.message);
		assert.equal(job.split.parts[1].at, 30);
		await maintenance.request({ action: 'split', id: 'whole', token: job.split.token });
		return job.split.parts.map(part => part.name);
	}

	// A file of the same name turns up after the check: nothing is registered, and only that file is there.
	const taken = await start({ kind: 'named', label: 'Ex.01' });
	fs.writeFileSync(path.join(recordings, taken[1]), 'other');
	while (maintenance.runNextSplit()) await settle();
	assert.equal((await status()).status, 'failed');
	assert.deepEqual(fs.readdirSync(recordings).sort(), [taken[1], 'whole.ts'].sort());
	assert.equal(read().length, 1);

	// The recording is gone after the first part: it is said so, and the part does not stay as a hidden file.
	await start({ kind: 'episode', number: 2, subtitle: 'おわり' });
	assert.equal(maintenance.runNextSplit(), true); await settle();
	fs.writeFileSync(ledger, '[]');
	while (maintenance.runNextSplit()) await settle();
	fs.writeFileSync(ledger, JSON.stringify([program]));
	assert.match((await status()).message, /元の録画を確認できない.*1 \/ 2本まで書いた分は片付けました/);
	assert.deepEqual(fs.readdirSync(recordings).sort(), [taken[1], 'whole.ts'].sort());

	const names = await start({ kind: 'episode', number: 2, subtitle: 'おわり' });
	assert.equal(maintenance.runNextSplit(), true);
	maintenance.interruptImportForRecording(); await settle();
	assert.deepEqual([(await status()).status, (await status()).done], ['running', 0]);
	while (maintenance.runNextSplit()) await settle();
	assert.equal((await status()).status, 'complete');
	assert.deepEqual(fs.readdirSync(recordings).sort(), [...names, taken[1], 'whole.ts'].sort());
	const [whole, ...episodes] = read();
	assert.equal(whole.id, 'whole');
	assert.deepEqual(episodes.map(row => [row.episode, row.subTitle, row.start, row.seconds, path.basename(row.recorded)]),
		[[1, 'はじまり', 1700000000000, 30, names[0]], [2, 'おわり', 1700000030000, 30, names[1]]]);
	assert.equal(fs.statSync(source).size, broadcast(0, 600, 0).length);
});

test('a recording being split is not deleted', async () => {
	for (const name of ['recorded-program', 'recorded-program-file']) {
		const answer = {}, program = { id: 'whole', recorded: '/fixture/whole.ts' };
		await new Promise(resolve => vm.runInNewContext(fs.readFileSync(path.join(__dirname, `../api/script-${name}.vm.js`), 'utf8'), {
			request: { method: 'DELETE', type: 'json', param: { id: 'whole' }, headers: {} }, define: {}, data: {}, util: { log() {} },
			response: { setHeader() {}, head(code) { answer.code = code; }, error: assert.fail, end(body) { answer.body = JSON.parse(body); resolve(); } },
			matchCache: { getItems: () => [] }, matchDetailResolver: { resolveRecordedProgram: () => ({ program }) },
			reservationStore: { withRecordedDeletionLocks: () => assert.fail('must not touch the ledgers') },
			isRecordingSplitting: async id => id === 'whole'
		}));
		assert.deepEqual([answer.code, answer.body.code, answer.body.fileDeleted], [409, 'recording-splitting', false]);
	}
});
