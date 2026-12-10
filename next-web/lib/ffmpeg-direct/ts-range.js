'use strict';

const PROBE_BYTES = 256 * 1024;
const SEEK_PREROLL = 5;
const PTS_PERIOD = 2 ** 33 / 90000;
const MAX_TS_PACKET = 204;

function nearestPts(pts, reference) {
    return Number.isFinite(reference) ? pts + Math.round((reference - pts) / PTS_PERIOD) * PTS_PERIOD : pts;
}

async function fetchRange(url, signal, start, end, expectedTotal) {
    const response = await fetch(url, {signal, mode: 'same-origin', redirect: 'error',
        cache: 'no-store', headers: {Range: `bytes=${start}-${end}`}});
    if (response.status !== 206 || !response.body) {
        response.body?.cancel().catch(() => {});
        throw new Error(`TS を Range で取得できません (HTTP ${response.status})。`);
    }
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') ?? '');
    const first = Number(match?.[1]);
    const last = Number(match?.[2]);
    const total = Number(match?.[3]);
    const length = last - first + 1;
    const contentLength = response.headers.get('Content-Length');
    const encoding = response.headers.get('Content-Encoding');
    if (![first, last, total].every(Number.isSafeInteger) || first !== start ||
        last < first || last !== Math.min(end, total - 1) ||
        (expectedTotal !== undefined && total !== expectedTotal) ||
        (contentLength !== null && Number(contentLength) !== length) ||
        (encoding && encoding.toLowerCase() !== 'identity')) {
        response.body.cancel().catch(() => {});
        throw new Error('TS の Range 応答が要求範囲または録画サイズと一致しません。');
    }
    const data = new Uint8Array(length);
    let written = 0;
    const reader = response.body.getReader();
    try {
        for (;;) {
            const {value, done} = await reader.read();
            if (done) break;
            if (value.byteLength > length - written) {
                await reader.cancel();
                throw new Error('TS の Range 応答が指定サイズを超えました。');
            }
            data.set(value, written);
            written += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }
    if (written !== length) throw new Error('TS の Range 応答が途中で終了しました。');
    return {data, total};
}

function packetLayout(data) {
    // Include 192-byte M2TS and 204-byte packets. The sync byte of an M2TS
    // record follows its four-byte arrival timestamp.
    for (let offset = 0; offset < MAX_TS_PACKET; offset++) {
        if (data[offset] !== 0x47) continue;
        for (const size of [188, 192, 204]) {
            if ([1, 2, 3, 4].every(n => data[offset + size * n] === 0x47)) return {offset, size};
        }
    }
    return null;
}

function videoTimes(data, byte, pid, reference) {
    const layout = packetLayout(data);
    const times = [];
    if (!layout) return times;
    for (let i = layout.offset; i + 188 <= data.length; i += layout.size) {
        if (data[i] !== 0x47 || (data[i + 1] & 0xc0) !== 0x40 ||
            ((data[i + 1] & 31) << 8 | data[i + 2]) !== pid || !(data[i + 3] & 0x10)) continue;
        const at = i + 4 + (data[i + 3] & 0x20 ? 1 + data[i + 4] : 0);
        if (at + 14 > i + 188 || data[at] !== 0 || data[at + 1] !== 0 || data[at + 2] !== 1 ||
            !(data[at + 7] & 0x80) || data[at + 8] < 5) continue;
        const a = data[at + 9], b = data[at + 10], c = data[at + 11], d = data[at + 12], e = data[at + 13];
        if (!(a & c & e & 1)) continue;
        const ticks = (a & 14) * 2 ** 29 + b * 2 ** 22 + (c & 254) * 2 ** 14 + d * 2 ** 7 + (e >> 1);
        const pts = nearestPts(ticks / 90000, reference);
        times.push({byte: Math.max(0, byte + i - (layout.size === 192 ? 4 : 0)), pts});
    }
    return times;
}

async function probe(url, signal, total, byte, pid, reference) {
    const end = Math.min(total - 1, byte + PROBE_BYTES - 1);
    const {data} = await fetchRange(url, signal, byte, end, total);
    return videoTimes(data, byte, pid, reference);
}

async function measureTimeline(url, signal, total, pid) {
    // Keep probes bounded independently from the two steady-state Range blocks.
    let head = [];
    for (let byte = 0; byte < Math.min(total, 4 * PROBE_BYTES) && !head.length; byte += PROBE_BYTES) {
        head = await probe(url, signal, total, byte, pid);
    }
    if (!head.length) return null;
    const origin = Math.min(...head.map(sample => nearestPts(sample.pts, head[0].pts)));
    let tail = [];
    for (let fromEnd = PROBE_BYTES; fromEnd <= 4 * PROBE_BYTES && !tail.length; fromEnd += PROBE_BYTES) {
        const byte = Math.max(0, total - fromEnd);
        tail = await probe(url, signal, total, byte, pid, origin);
        if (byte === 0) break;
    }
    if (!tail.length) return null;
    const last = tail.reduce((latest, sample) => sample.pts > latest.pts ? sample : latest);
    const duration = last.pts - origin + 0.04;
    return duration > 0.04 ? {origin, last, total, pid, duration} : null;
}

async function locateSeek(url, signal, timeline, time) {
    const {origin, total, pid} = timeline;
    const target = origin + Math.max(0, time - SEEK_PREROLL);
    if (target <= origin) return 0;
    let lower = {byte: 0, pts: origin};
    let upper = timeline.last;
    const tried = new Set();
    for (let attempt = 0; attempt < 8 && upper.pts > lower.pts; attempt++) {
        const estimate = lower.byte + (upper.byte - lower.byte) * (target - lower.pts) / (upper.pts - lower.pts);
        const byte = Math.max(0, Math.min(total - PROBE_BYTES, Math.round(estimate) - PROBE_BYTES / 2));
        if (tried.has(byte)) break;
        tried.add(byte);
        const samples = await probe(url, signal, total, byte, pid, target);
        if (!samples.length) break;
        const previous = lower;
        for (const sample of samples) {
            if (sample.pts <= target && sample.byte > lower.byte) lower = sample;
            if (sample.pts > target && sample.byte < upper.byte) upper = sample;
        }
        if (target - lower.pts <= 1 || (lower === previous && upper.byte - lower.byte <= PROBE_BYTES)) break;
    }
    if (target - lower.pts > 20) throw new Error('指定した再生位置の TS タイムスタンプを特定できませんでした。');
    return lower.byte;
}
