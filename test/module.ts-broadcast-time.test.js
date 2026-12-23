'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { readTsBroadcastTime } = require('../lib/ts-broadcast-time');

const PACKETS_PER_SECOND = 500;

function crc32(buf) {
	let crc = 0xffffffff;
	for (const byte of buf) {
		crc ^= byte << 24;
		for (let k = 0; k < 8; k++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
		crc >>>= 0;
	}
	return crc;
}

function pcrPacket(seconds) {
	const packet = Buffer.alloc(188, 0xff);
	const base = Math.round(seconds * 90000) % 2 ** 33;
	packet.set([0x47, 0x01, 0x00, 0x20, 183, 0x10]);
	packet.set([Math.floor(base / 2 ** 25) & 0xff, Math.floor(base / 2 ** 17) & 0xff, Math.floor(base / 2 ** 9) & 0xff,
		Math.floor(base / 2) & 0xff, (base & 1) << 7, 0], 6);
	return packet;
}

// TOT carrying a JST wall-clock time given as UTC milliseconds.
function totPacket(utcMs) {
	const jst = new Date(utcMs + 9 * 3600 * 1000);
	const bcd = value => ((Math.floor(value / 10) << 4) | value % 10);
	const mjd = Math.floor(utcMs / 86400000 + 9 / 24) + 40587;
	const body = Buffer.from([0x73, 0x70, 0x0b, mjd >> 8, mjd & 0xff,
		bcd(jst.getUTCHours()), bcd(jst.getUTCMinutes()), bcd(jst.getUTCSeconds()), 0xf0, 0x00]);
	const section = Buffer.concat([body, Buffer.alloc(4)]);
	section.writeUInt32BE(crc32(body), body.length);
	const packet = Buffer.alloc(188, 0xff);
	packet.set([0x47, 0x40, 0x14, 0x10, 0x00]);
	section.copy(packet, 5);
	return packet;
}

test('the file ends on the broadcast clock come from the nearest TOT and the PCR distance to each end', async () => {
	// 20 s of stream, PCR starting at 1000 s; the broadcast clock reads 12:00:00 JST at PCR 1002.51 s.
	const clock = Date.UTC(2026, 11, 1, 3, 0, 0);
	const packets = [];
	for (let i = 0; i < 20 * PACKETS_PER_SECOND; i++) {
		const seconds = 1000 + i / PACKETS_PER_SECOND;
		if (i % 10 === 0) packets.push(pcrPacket(seconds));
		else if (i % PACKETS_PER_SECOND === 255) packets.push(totPacket(clock + (seconds - 1002.51) * 1000));
		else packets.push(Buffer.from([0x47, 0x1f, 0xff, 0x10, ...Buffer.alloc(184, 0xff)]));
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-broadcast-time-'));
	const file = path.join(dir, 'a.ts');
	// A partial packet first: reading must find the packet boundary.
	fs.writeFileSync(file, Buffer.concat([Buffer.alloc(50, 0x00), ...packets]));
	try {
		const result = await readTsBroadcastTime(file, { chunkBytes: 188 * 400, maxBytes: 188 * 4000 });
		assert.ok(Math.abs(result.start - (clock - 2510)) <= 20, `start ${result.start - clock}`);
		assert.ok(Math.abs(result.end - (clock + 17490)) <= 20, `end ${result.end - clock}`);

		const missing = await readTsBroadcastTime(file, { chunkBytes: 188 * 100, maxBytes: 188 * 200 });
		assert.deepStrictEqual(missing, { start: null, end: null });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
