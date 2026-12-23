'use strict';

// 録画ファイルの先頭と末尾が、放送の時計で何時何分何秒のものかを TOT/TDT と PCR から出す。
// 番組の開始・終了（EIT）と同じ放送の時計なので、サーバーの時計やストリームの受け渡しの遅れに左右されない。
// TOT はおよそ5秒ごとにしか来ないので、TOT の時刻からファイルの端までは PCR の差で延ばす。
// 先頭と末尾はそれぞれ近くの TOT で合わせるため、途中で PCR が途切れていても（ドロップ・中断）影響しない。

const fs = require('fs');

const TS_PACKET_SIZE = 188;
const TIME_PID = 0x14;
const PCR_WRAP = 2 ** 33;
const PCR_HZ = 90000;
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
// TOT の間隔は手元の録画で 8〜10MB。2回分を少し超えるところまで探す。
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;

function bcd(byte) {
	const high = byte >> 4, low = byte & 0x0f;
	return high > 9 || low > 9 ? null : high * 10 + low;
}

// TDT/TOT の JST_time（MJD + BCD の時分秒）を UTC のミリ秒にする。読めなければ null。
function decodeJstTime(buf, offset) {
	if (buf.length < offset + 5) return null;
	const mjd = (buf[offset] << 8) | buf[offset + 1];
	const hour = bcd(buf[offset + 2]), minute = bcd(buf[offset + 3]), second = bcd(buf[offset + 4]);
	if (hour === null || minute === null || second === null || hour > 23 || minute > 59 || second > 59) return null;
	return ((mjd - 40587) * 86400 + hour * 3600 + minute * 60 + second) * 1000 - 9 * 3600 * 1000;
}

let crcTable = null;
function crc32(buf, start, end) {
	if (!crcTable) {
		crcTable = new Uint32Array(256);
		for (let i = 0; i < 256; i++) {
			let c = i << 24;
			for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
			crcTable[i] = c >>> 0;
		}
	}
	let crc = 0xffffffff;
	for (let i = start; i < end; i++) crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
	return crc;
}

// 1つの範囲の中の PCR と TOT/TDT を拾う。位置はファイル先頭からのバイト数。
function scanWindow(buf, base) {
	let offset = 0;
	while (offset + TS_PACKET_SIZE * 2 < buf.length &&
		!(buf[offset] === 0x47 && buf[offset + TS_PACKET_SIZE] === 0x47 && buf[offset + TS_PACKET_SIZE * 2] === 0x47)) offset++;
	const pcrs = [], times = [];
	let pcrPid = null;
	for (let o = offset; o + TS_PACKET_SIZE <= buf.length; o += TS_PACKET_SIZE) {
		if (buf[o] !== 0x47) continue;
		const pid = ((buf[o + 1] & 0x1f) << 8) | buf[o + 2];
		const control = (buf[o + 3] >> 4) & 3;
		let payload = o + 4;
		if (control & 2) {
			const length = buf[payload];
			if (length >= 7 && buf[payload + 1] & 0x10 && (pcrPid === null || pcrPid === pid)) {
				const p = payload + 2;
				pcrPid = pid;
				pcrs.push({ position: base + o,
					value: buf[p] * 2 ** 25 + buf[p + 1] * 2 ** 17 + buf[p + 2] * 2 ** 9 + buf[p + 3] * 2 + (buf[p + 4] >> 7) });
			}
			payload += 1 + length;
		}
		if (pid !== TIME_PID || !(buf[o + 1] & 0x40) || !(control & 1) || payload >= o + TS_PACKET_SIZE) continue;
		const section = payload + 1 + buf[payload];
		const end = o + TS_PACKET_SIZE;
		if (section + 8 > end || buf[section] !== 0x70 && buf[section] !== 0x73) continue;
		const total = 3 + (((buf[section + 1] & 0x0f) << 8) | buf[section + 2]);
		if (section + total > end) continue;
		if (buf[section] === 0x73 && crc32(buf, section, section + total) !== 0) continue;
		const time = decodeJstTime(buf, section + 3);
		if (time !== null) times.push({ position: base + o, time });
	}
	return { pcrs, times };
}

function pcrSeconds(from, to) {
	return ((to - from + PCR_WRAP) % PCR_WRAP) / PCR_HZ;
}

// TOT のパケット位置での PCR を、前後の PCR からバイト位置で割り出す。
function pcrAt(pcrs, position) {
	let before = null, after = null;
	for (const pcr of pcrs) {
		if (pcr.position <= position) before = pcr;
		else { after = pcr; break; }
	}
	if (!before) return null;
	if (!after || after.position === before.position) return before.value;
	const span = pcrSeconds(before.value, after.value);
	// 前後の PCR が1秒以上離れていれば、途切れているので補間しない。
	if (span > 1) return before.value;
	return (before.value + span * PCR_HZ * (position - before.position) / (after.position - before.position)) % PCR_WRAP;
}

async function readRange(handle, start, length) {
	const buf = Buffer.alloc(length);
	const { bytesRead } = await handle.read(buf, 0, length, start);
	return bytesRead === length ? buf : buf.subarray(0, bytesRead);
}

// ファイルの先頭・末尾の放送時刻（UTC のミリ秒）。TOT/TDT が見つからない側は null。
// shouldStop() が true を返したら読むのをやめて null を返す（録画が始まったときなど）。
async function readTsBroadcastTime(filePath, options = {}) {
	const chunkBytes = options.chunkBytes || DEFAULT_CHUNK_BYTES;
	const maxBytes = options.maxBytes || DEFAULT_MAX_BYTES;
	const shouldStop = options.shouldStop || (() => false);
	const handle = await fs.promises.open(filePath, 'r');
	try {
		const size = (await handle.stat()).size;
		let start = null, end = null;
		for (let length = chunkBytes; ; length = Math.min(length + chunkBytes, maxBytes, size)) {
			if (shouldStop()) return null;
			const { pcrs, times } = scanWindow(await readRange(handle, 0, Math.min(length, size)), 0);
			const tot = times.find(item => pcrs.length && pcrs[0].position <= item.position);
			const pcr = tot && pcrAt(pcrs, tot.position);
			if (pcr != null) {
				start = Math.round(tot.time - pcrSeconds(pcrs[0].value, pcr) * 1000);
				break;
			}
			if (length >= maxBytes || length >= size) break;
		}
		for (let length = chunkBytes; ; length = Math.min(length + chunkBytes, maxBytes, size)) {
			if (shouldStop()) return null;
			const from = Math.max(0, size - length);
			const { pcrs, times } = scanWindow(await readRange(handle, from, size - from), from);
			const last = pcrs[pcrs.length - 1];
			const tot = [...times].reverse().find(item => pcrs.length && pcrs[0].position <= item.position);
			const pcr = tot && pcrAt(pcrs, tot.position);
			if (pcr != null) {
				end = Math.round(tot.time + pcrSeconds(pcr, last.value) * 1000);
				break;
			}
			if (length >= maxBytes || length >= size) break;
		}
		return { start, end };
	} finally {
		await handle.close();
	}
}

// 台帳に残す形。片側だけ読めたときはその側だけ残す。
function ledgerValue(broadcastTime) {
	const start = Number.isFinite(broadcastTime?.start) ? broadcastTime.start : null;
	const end = Number.isFinite(broadcastTime?.end) ? broadcastTime.end : null;
	return start === null && end === null ? null : { start, end, source: 'TOT' };
}

module.exports = { readTsBroadcastTime, decodeJstTime, scanWindow, ledgerValue };
