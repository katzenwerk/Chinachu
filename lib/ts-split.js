'use strict';

// Cuts a recorded TS at given times without re-encoding. Times count from the first picture of
// the file; each part starts at the last picture that can be decoded on its own up to its time.
// `file` is a FileHandle, or anything with the same read(buffer, offset, length, position).

const PACKET = 188;
const CHUNK = PACKET * 4096;
const PROBE = PACKET * 512;
const LEAD = 4;
const PCR_CYCLE = 2 ** 33 / 90000;
const VIDEO_TYPES = new Set([0x02, 0x1b]);
const TIMED_TYPES = new Set([0x03, 0x04, 0x06, 0x0f, 0x11]);

const pidOf = (data, at) => (data[at + 1] & 0x1f) << 8 | data[at + 2];
const startsUnit = (data, at) => (data[at + 1] & 0x40) !== 0;

function payloadOf(data, at) {
	const control = data[at + 3] >> 4 & 3;
	const start = control & 1 ? at + 4 + (control & 2 ? data[at + 4] + 1 : 0) : at + PACKET;
	return data.subarray(Math.min(start, at + PACKET), at + PACKET);
}

function pcrOf(data, at) {
	if (!(data[at + 3] & 0x20) || data[at + 4] < 7 || !(data[at + 5] & 0x10)) return null;
	return (data.readUInt32BE(at + 6) * 2 + (data[at + 10] >> 7)) / 90000;
}

function ptsOf(payload) {
	if (payload.length < 14 || payload.readUIntBE(0, 3) !== 1 || !(payload[7] & 0x80)) return null;
	return ((payload[9] >> 1 & 7) * 2 ** 30 + (payload.readUInt16BE(10) >> 1) * 2 ** 15 + (payload.readUInt16BE(12) >> 1)) / 90000;
}

// Signed distance on the clock that starts over every 26.5 hours.
function clockDistance(from, to) {
	const difference = ((to - from) % PCR_CYCLE + PCR_CYCLE) % PCR_CYCLE;
	return difference > PCR_CYCLE / 2 ? difference - PCR_CYCLE : difference;
}

function startsPicture(payload, type) {
	for (let i = 0; i + 3 < payload.length; i++) {
		if (payload[i] !== 0 || payload[i + 1] !== 0 || payload[i + 2] !== 1) continue;
		if (type === 0x02 ? payload[i + 3] === 0xb3 : (payload[i + 3] & 0x1f) === 7) return true;
	}
	return false;
}

async function openTsSplitter(file, size) {
	// Whole packets that start in [from, until). A recording that was interrupted holds a piece of a
	// packet where it went on, and everything after it is shifted: such pieces are left out.
	async function read(from, until) {
		until = Math.min(until, size);
		const raw = Buffer.allocUnsafe(Math.max(0, Math.min(until + PACKET * 4, size) - from));
		for (let done = 0; done < raw.length;) {
			const { bytesRead } = await file.read(raw, done, raw.length - done, from + done);
			if (!bytesRead) throw new Error('TSファイルを最後まで読めませんでした。');
			done += bytesRead;
		}
		const inStep = (at, count) => {
			for (let i = 0; i <= count && at + i * PACKET < raw.length; i++) if (raw[at + i * PACKET] !== 0x47) return false;
			return true;
		};
		const runs = [];
		let at = 0;
		while (from + at < until && at + PACKET <= raw.length) {
			if (!inStep(at, 1)) {
				do at++; while (from + at < until && !inStep(at, 3));
				continue;
			}
			const start = at;
			while (from + at < until && at + PACKET <= raw.length && inStep(at, 1)) at += PACKET;
			runs.push({ start, end: at });
		}
		const data = runs.length === 1 ? raw.subarray(runs[0].start, runs[0].end) :
			Buffer.concat(runs.map(run => raw.subarray(run.start, run.end)));
		return {
			data,
			next: Math.max(from + at, until),
			offsetOf(index) {
				for (const run of runs) {
					if (index < run.end - run.start) return from + run.start + index;
					index -= run.end - run.start;
				}
				return null;
			}
		};
	}

	// The packets of the last complete section on a PID in the data, or null.
	function lastSection(data, pid) {
		let packets = null, parts = null, last = null;
		for (let at = 0; at < data.length; at += PACKET) {
			if (pidOf(data, at) !== pid) continue;
			const payload = payloadOf(data, at);
			if (startsUnit(data, at)) { packets = []; parts = [payload.subarray(1 + payload[0])]; }
			else if (packets) parts.push(payload);
			else continue;
			packets.push(data.subarray(at, at + PACKET));
			const section = Buffer.concat(parts);
			if (section.length < 3 || section.length < 3 + (section.readUInt16BE(1) & 0xfff)) continue;
			last = { packets, section };
			packets = null;
		}
		return last;
	}

	function programPid(section) {
		for (let at = 8; at + 4 <= 3 + (section.readUInt16BE(1) & 0xfff) - 4; at += 4) {
			if (section.readUInt16BE(at)) return section.readUInt16BE(at + 2) & 0x1fff;
		}
		return null;
	}

	function programStreams(section) {
		const end = 3 + (section.readUInt16BE(1) & 0xfff) - 4, streams = new Map();
		for (let at = 12 + (section.readUInt16BE(10) & 0xfff); at + 5 <= end; at += 5 + (section.readUInt16BE(at + 3) & 0xfff)) {
			streams.set(section.readUInt16BE(at + 1) & 0x1fff, section[at]);
		}
		return { clock: section.readUInt16BE(8) & 0x1fff, streams };
	}

	// The tables in force at a position, searched backwards from it (forwards at the start of the file).
	async function tablesAt(position) {
		for (let back = CHUNK; back <= CHUNK * 16; back *= 2) {
			const from = Math.max(0, position - back);
			const { data } = await read(from, from === 0 ? Math.max(position, back) : position);
			const pat = lastSection(data, 0);
			// The PMT changes with the sound mode, so it is the last one that counts.
			const pmt = pat && lastSection(data, programPid(pat.section));
			if (pmt) return { packets: [...pat.packets, ...pmt.packets], ...programStreams(pmt.section) };
		}
		throw new Error('TSファイルから番組の構成情報を読めませんでした。');
	}

	const head = await tablesAt(0);
	const video = [...head.streams].find(([, type]) => VIDEO_TYPES.has(type));
	if (!video) throw new Error('分割できる映像が見つかりません。');

	async function clockFrom(position) {
		for (let from = position; from < size;) {
			const { data, next } = await read(from, from + PROBE);
			for (let at = 0; at < data.length; at += PACKET) {
				const pcr = pidOf(data, at) === head.clock ? pcrOf(data, at) : null;
				if (pcr !== null) return pcr;
			}
			from = next;
		}
		return null;
	}

	// Pictures that can be decoded on their own, in file order.
	async function* pictures(position) {
		for (let from = position; from < size;) {
			const { data, next, offsetOf } = await read(from, from + CHUNK);
			for (let at = 0; at < data.length; at += PACKET) {
				if (pidOf(data, at) !== video[0] || !startsUnit(data, at)) continue;
				const payload = payloadOf(data, at), pts = ptsOf(payload);
				if (pts !== null && startsPicture(payload, video[1])) yield { offset: offsetOf(at), pts };
			}
			from = next;
		}
	}

	const origin = await clockFrom(0);
	const first = (await pictures(0).next()).value;
	if (origin === null || !first) throw new Error('TSファイルの時刻を読めませんでした。');

	async function findCut(seconds) {
		if (seconds <= 0) return { seconds, at: 0, offset: 0, pts: null };
		// The clock runs ahead of the pictures by up to about a second; start well before the time.
		let low = 0, high = size;
		while (high - low > PROBE) {
			const middle = Math.floor((low + high) / 2), pcr = await clockFrom(middle);
			if (pcr !== null && clockDistance(origin, pcr) < seconds - LEAD) low = middle; else high = middle;
		}
		// Far enough back to meet a picture before a gap that starts here.
		low = Math.max(0, low - CHUNK * 4);
		let cut = null, lost = false;
		for await (const picture of pictures(low)) {
			const at = clockDistance(first.pts, picture.pts);
			if (at <= seconds) {
				// Still far off after this much data: the clock started over inside the recording.
				lost = seconds - at > LEAD * 3 && picture.offset - low > CHUNK * 16;
				if (lost) break;
				cut = { seconds, at, ...picture };
				continue;
			}
			if (!cut && at - seconds > LEAD * 3) break;
			// A time inside a gap means the first picture after it.
			return cut && at - cut.at <= LEAD ? cut : { seconds, at, ...picture };
		}
		if (lost || !cut) throw new Error('指定した時刻の位置を見つけられませんでした。');
		throw new Error('指定した時刻は録画の長さを超えています。');
	}

	// Writes [cut, next) with the tables first. Sound and captions travel apart from the picture they
	// belong to, so around a cut they are shared out by their own time, whole units at a time.
	async function writePart(cut, next, write) {
		const tables = await tablesAt(cut.offset);
		if (cut.offset > 0) await write(Buffer.concat(tables.packets));
		const others = [...tables.streams.keys()].filter(pid => pid !== video[0]);
		const timed = new Set([...tables.streams].filter(([pid, type]) => pid !== video[0] && TIMED_TYPES.has(type)).map(([pid]) => pid));

		const waiting = new Set(cut.offset > 0 ? others : []);
		const end = next ? next.offset : size;
		for (let from = cut.offset; from < end;) {
			const { data, next: following } = await read(from, Math.min(from + CHUNK, end));
			from = following;
			if (!waiting.size) { await write(data); continue; }
			const kept = [];
			for (let at = 0; at < data.length; at += PACKET) {
				const pid = pidOf(data, at);
				if (waiting.has(pid) && startsUnit(data, at)) {
					const pts = timed.has(pid) ? ptsOf(payloadOf(data, at)) : null;
					if (pts === null || clockDistance(cut.pts, pts) >= 0) waiting.delete(pid);
				}
				if (!waiting.has(pid) || pcrOf(data, at) !== null) kept.push(data.subarray(at, at + PACKET));
			}
			if (kept.length) await write(Buffer.concat(kept));
		}
		if (!next) return;

		// The sound that belongs before the next part but was sent after its first picture.
		const open = new Set(timed);
		for (let from = end; from < Math.min(size, end + CHUNK * 8) && open.size;) {
			const { data, next: following } = await read(from, from + CHUNK), kept = [];
			from = following;
			for (let at = 0; at < data.length; at += PACKET) {
				const pid = pidOf(data, at);
				if (!open.has(pid)) continue;
				if (startsUnit(data, at)) {
					const pts = ptsOf(payloadOf(data, at));
					if (pts === null || clockDistance(next.pts, pts) >= 0) { open.delete(pid); continue; }
				}
				kept.push(data.subarray(at, at + PACKET));
			}
			if (kept.length) await write(Buffer.concat(kept));
		}
	}

	return { findCut, writePart, streams: head.streams };
}

module.exports = { openTsSplitter };
