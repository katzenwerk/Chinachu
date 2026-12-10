'use strict';

const controller = new AbortController();
const BURST_MS = 12;
const MAX_STEPS = 12;
const RECYCLE_LIMIT = 3;
const FRAME_RESERVATION = 8 * 1024 ** 2;
const RANGE_BYTES = 4 * 1024 ** 2;
const RANGE_PREFETCH_BYTES = RANGE_BYTES / 2;
const CAN_DEMUX = 1;
const CAN_AUDIO = 2;
const CAN_VIDEO = 4;
const AUDIO_EOF = 8;
const VIDEO_EOF = 16;
const VIDEO_PRESSURE = 32;
const DEMUX_EOF = 64;
const pool = [];
let stopped = false;
let running = false;
let decoder;
let chunk;
let offset = 0;
let liveReader;
let inputError;
let decoderError;
let frames = [];
let transfers = [];
let videoSlots = 0;
let videoBytes = 0;
let videoBufferSize = 0;
let videoDecodeMs = 4;
let lastAudioEnd;
let tsUrl;
let rangeOffset = 0;
let rangeTotal;
let rangeRequest;
let targetPts;
let referencePts;
const audioTracks = [];

function flush(pipeline) {
    if (!pipeline && !frames.length) return;
    self.postMessage({type: 'batch', frames, pipeline}, transfers);
    frames = [];
    transfers = [];
}

function readTs(destination, size) {
    if (!chunk) return -2; // No bytes at hand. Only this path needs Asyncify.
    const count = Math.min(size, chunk.length - offset);
    decoder.HEAPU8.set(chunk.subarray(offset, offset + count), destination);
    offset += count;
    if (!rangeRequest && offset >= RANGE_PREFETCH_BYTES && rangeOffset < rangeTotal) requestRange();
    if (offset === chunk.length) {
        chunk = undefined;
        offset = 0;
    }
    return count;
}

async function waitTs(destination, size) {
    try {
        // Release decoded output before waiting on HTTP, even inside a burst.
        if (!stopped) flush();
        if (liveReader) {
            // Keep only the chunk that AVIO is consuming. The next read waits for demand.
            do {
                const {done, value} = await liveReader.read();
                if (done) throw new Error('LIVEのTS配信が終了しました。');
                chunk = value;
            } while (!chunk.length);
        } else {
            const result = await requestRange();
            rangeRequest = undefined;
            if (result.error) throw result.error;
            chunk = result.data;
        }
        if (stopped) return -1;
        return chunk ? readTs(destination, size) : 0;
    } catch (error) {
        inputError = error;
        return -1;
    }
}

function planeLength(stride, width, height) {
    return (height - 1) * stride + width;
}

function copyPlane(target, offset, pointer, sourceStride, width, height) {
    const heap = decoder.HEAPU8;
    const stride = sourceStride >= width ? sourceStride : width;
    const length = planeLength(stride, width, height);
    if (sourceStride >= width) {
        target.set(heap.subarray(pointer, pointer + length), offset);
    } else {
        for (let row = 0; row < height; row++) {
            const start = pointer + sourceStride * row;
            target.set(heap.subarray(start, start + width), offset + row * stride);
        }
    }
    return {offset, length, width, height, stride};
}

function outputVideo(pts, duration, width, height, sarNum, sarDen, colorspace,
    full, interlaced, top, cw, ch, y, u, v, ys, us, vs) {
    if (!Number.isFinite(pts)) return;
    pts = nearestPts(pts, lastAudioEnd ?? referencePts);
    if (targetPts !== undefined && pts + duration <= targetPts) return;

    const yLength = planeLength(Math.max(ys, width), width, height);
    const uLength = planeLength(Math.max(us, cw), cw, ch);
    const bytes = yLength + uLength + planeLength(Math.max(vs, cw), cw, ch);
    if (!videoSlots || bytes > FRAME_RESERVATION || videoBytes < bytes) {
        throw new Error('デコード済み映像の予約容量を超えました。');
    }

    if (videoBufferSize !== bytes) {
        videoBufferSize = bytes;
        pool.length = 0;
    }
    const reuse = pool.findIndex((item) => item.byteLength === bytes);
    const buffer = reuse < 0 ? new ArrayBuffer(bytes) : pool.splice(reuse, 1)[0];
    const target = new Uint8Array(buffer);
    const planes = [
        copyPlane(target, 0, y, ys, width, height),
        copyPlane(target, yLength, u, us, cw, ch),
        copyPlane(target, yLength + uLength, v, vs, cw, ch),
    ];
    frames.push({type: 'video', pts, duration, width, height,
        sar: sarNum > 0 && sarDen > 0 ? sarNum / sarDen : 1,
        colorspace, full, interlaced, top, buffer, planes});
    transfers.push(buffer);
    videoSlots--;
    videoBytes -= bytes;
}

function outputAudio(pts, left, right, samples, channels, rate) {
    const duration = samples / rate;
    pts = Number.isFinite(pts) ? nearestPts(pts, lastAudioEnd ?? referencePts) : lastAudioEnd;
    lastAudioEnd = Number.isFinite(pts) ? pts + duration : undefined;
    if (!Number.isFinite(pts) || (targetPts !== undefined && lastAudioEnd <= targetPts)) return;

    const heap = decoder.HEAPF32;
    const pcm = new Float32Array(samples * channels);
    pcm.set(heap.subarray(left / 4, left / 4 + samples));
    if (channels === 2) pcm.set(heap.subarray(right / 4, right / 4 + samples), samples);
    frames.push({type: 'audio', pts, duration, samples, channels, rate, pcm});
    transfers.push(pcm.buffer);
}

function checked(result) {
    if (inputError) throw inputError;
    if (result < 0) throw new Error(decoderError || `FFmpeg エラー (${result})`);
    return result;
}

function pipelineState(includeStartup = false) {
    const state = decoder._player_state();
    const normalize = pts => nearestPts(pts, lastAudioEnd ?? referencePts);
    return {
        demux: Boolean(state & CAN_DEMUX),
        audio: Boolean(state & CAN_AUDIO),
        video: Boolean(state & CAN_VIDEO),
        audioEof: Boolean(state & AUDIO_EOF),
        videoEof: Boolean(state & VIDEO_EOF),
        demuxEof: Boolean(state & DEMUX_EOF),
        firstVideoPts: includeStartup ? normalize(decoder._player_first_video_pts()) : NaN,
        eof: (state & (AUDIO_EOF | VIDEO_EOF)) === (AUDIO_EOF | VIDEO_EOF),
        pressure: Boolean(state & VIDEO_PRESSURE),
        nextVideo: state & CAN_VIDEO ? normalize(decoder._player_next_video_time()) : NaN,
        videoLead: 0.17 + Math.min(0.13, videoDecodeMs * 0.003),
    };
}

async function pull({slots, bytes, recycled, wantAudio, audioUrgent, playbackPts, resetVideo}) {
    videoSlots = slots;
    videoBytes = bytes;
    for (const buffer of recycled) {
        if (buffer.byteLength !== videoBufferSize) continue;
        if (pool.length === RECYCLE_LIMIT) pool.shift();
        pool.push(buffer);
    }

    const start = performance.now();
    if (resetVideo) decoder._player_reset_video();
    for (let i = 0; i < MAX_STEPS && !stopped; i++) {
        const pipeline = pipelineState();
        const videoRoom = videoSlots > 0 && videoBytes >= FRAME_RESERVATION;
        const videoDue = !Number.isFinite(pipeline.nextVideo) ||
            pipeline.nextVideo <= playbackPts + pipeline.videoLead;
        decoderError = undefined;
        let result;
        if (wantAudio && pipeline.audio) {
            result = checked(decoder._player_audio());
        } else if (wantAudio && pipeline.demux) {
            result = checked(await decoder.ccall('player_demux', 'number', [], [], {async: true}));
        } else if (videoRoom && pipeline.video && (videoDue || (audioUrgent && pipeline.pressure))) {
            const before = performance.now();
            result = checked(decoder._player_video(1));
            videoDecodeMs += (performance.now() - before - videoDecodeMs) * 0.2;
        } else if (videoRoom && pipeline.demux && !pipeline.video) {
            result = checked(await decoder.ccall('player_demux', 'number', [], [], {async: true}));
        } else {
            break;
        }
        // Send PCM immediately, even if the next packet requires network input.
        if (result === 1 || performance.now() - start >= BURST_MS) break;
    }
    if (stopped) return;
    flush(pipelineState(true));
}

importScripts('./ts-range.js');

function requestRange() {
    rangeRequest ??= readRange().then(data => ({data}), error => {
        controller.abort();
        return {error};
    });
    return rangeRequest;
}

async function readRange() {
    if (rangeOffset === rangeTotal) return undefined;
    const start = rangeOffset;
    const end = Math.min(start + RANGE_BYTES - 1, (rangeTotal ?? Infinity) - 1);
    const {data, total} = await fetchRange(tsUrl, controller.signal, start, end, rangeTotal);
    rangeOffset += data.length;
    rangeTotal = total;
    return data;
}

function outputCaption(pointer, size, pts) {
    if (!Number.isFinite(pts)) return;
    const data = decoder.HEAPU8.slice(pointer, pointer + size).buffer;
    frames.push({type: 'caption', pts: nearestPts(pts, lastAudioEnd ?? referencePts), data});
    transfers.push(data);
}

async function open({source, timeline, time, audioPid, live}) {
    tsUrl = new URL(source);
    if (tsUrl.origin !== self.location.origin || tsUrl.username || tsUrl.password ||
        !['http:', 'https:'].includes(tsUrl.protocol)) {
        throw new Error('この WUI と同じオリジンの TS URL を指定してください。');
    }
    if (timeline) {
        rangeTotal = timeline.total;
        targetPts = time > 0 ? timeline.origin + time : undefined;
        referencePts = timeline.origin + time;
        rangeOffset = await locateSeek(tsUrl, controller.signal, timeline, time);
    }
    const response = await fetch('./decoder.wasm', {signal: controller.signal, mode: 'same-origin', redirect: 'error'});
    if (!response.ok) throw new Error(`decoder.wasm を取得できません (HTTP ${response.status})。`);
    // Passing bytes also works when the WUI serves WASM as text/plain.
    const wasmBinary = new Uint8Array(await response.arrayBuffer());
    importScripts('./decoder-module.js');
    decoder = await createMpeg2Decoder({
        wasmBinary, readTs, waitTs, outputVideo, outputAudio, outputCaption,
        announceAudio(pid, language, selected) { audioTracks.push({pid, language, selected}); },
        reportError(operation, message) { decoderError = `${operation}: ${message}`; },
        printErr() {},
    });
    if (live) {
        const stream = await fetch(tsUrl, {signal: controller.signal, mode: 'same-origin',
            redirect: 'error', cache: 'no-store'});
        if (!stream.ok || !stream.body) throw new Error(`LIVEのTSを取得できません (HTTP ${stream.status})。`);
        liveReader = stream.body.getReader();
    }
    checked(await decoder.ccall('player_open', 'number', Array(5).fill('number'),
        [1, 0, 0, timeline?.pid ?? -1, audioPid ?? -1], {async: true}));
    if (stopped) return;
    self.postMessage({type: 'ready', pipeline: pipelineState(true), audioTracks, frameReservation: FRAME_RESERVATION});
    if (!live && !timeline) {
        const pid = decoder._player_video_pid();
        measureTimeline(tsUrl, controller.signal, rangeTotal, pid).catch(() => null).then(result => {
            if (!stopped) self.postMessage({type: 'timeline', timeline: result});
        });
    }
}

function closeDecoder() {
    try {
        decoder?._player_close();
    } finally {
        self.postMessage({type: 'closed'});
        self.close();
    }
}

self.onmessage = async ({data}) => {
    if (data.type === 'stop') {
        stopped = true;
        controller.abort();
        if (!running) closeDecoder();
        return;
    }
    if (running || stopped) return;
    running = true;
    try {
        if (data.type === 'start') await open(data);
        if (data.type === 'pull') await pull(data);
    } catch (error) {
        if (!stopped) self.postMessage({type: 'error', message: error.message || String(error)});
        stopped = true;
        controller.abort();
    } finally {
        running = false;
        if (stopped) closeDecoder();
    }
};
