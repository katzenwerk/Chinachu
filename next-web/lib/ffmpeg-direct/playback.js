import { VideoRenderer } from './video.js';

const START_BUFFER = 0.27;
const TARGET_BUFFER = 0.46;
const AUDIO_RESERVE = START_BUFFER;
const START_LEAD = 0.08;
const AUDIO_TICK_MS = 20;
const AUDIO_GROUP = 4;
const LATE = 0.12;
const VIDEO_LIMIT = 15;
const VIDEO_BYTES = 46 * 1024 ** 2;
const RECYCLE_LIMIT = 3;
const LIVE_MAX_LAG_SECONDS = 3;
const LIVE_RECONNECT_INTERVAL_MS = 30000;

function secondFieldPts(frame, next) {
    const delta = next ? next.pts - frame.pts : 0;
    // Use adjacent PTS for ordinary cadence variation, not for a gap left
    // by dropped input or a discontinuity.
    const duration = delta >= frame.duration * 0.5 && delta <= frame.duration * 1.5
        ? delta : frame.duration;
    return frame.pts + duration / 2;
}

export class DirectPlayback extends EventTarget {
    constructor(canvas) {
        super();
        const Audio = window.AudioContext || window.webkitAudioContext;
        if (!Audio || typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
            throw new Error('FFmpeg 直接再生を利用できません。');
        }
        this.renderer = new VideoRenderer(canvas);
        try {
            this.context = new Audio();
            this.gain = this.context.createGain();
            this.gain.connect(this.context.destination);
        } catch (error) {
            this.context?.close().catch(() => {});
            this.renderer.close();
            throw error;
        }
        this.canvas = canvas;
        this.paused = true;
        this.volume = 1;
        this.muted = false;
        this.channelMode = 'both';
        this.nodes = new Set();
        this.audioTracks = [];
        this.generation = this.playAttempt = 0;
        this.lastTimeUpdate = -Infinity;
        canvas.addEventListener('webglcontextlost', this.#contextLost);
        this.context.addEventListener('statechange', this.#audioStateChanged);
        document.addEventListener('visibilitychange', this.#visibilityChanged);
    }

    get duration() { return this.timeline?.duration ?? NaN; }
    get hasPosition() { return Boolean(this.anchor) || this.lastPts !== undefined; }
    get captionTime() { return this.positioning ? this.captionStart : this.clockPts; }

    get clockPts() {
        if (this.anchor && !this.paused) return this.#videoPosition(this.outputTime);
        return this.lastPts ?? 0;
    }

    get currentTime() {
        if (this.positioning) return this.targetTime;
        const origin = this.timeline?.origin ?? this.firstPts;
        if (!Number.isFinite(origin) || !this.hasPosition) return 0;
        const pts = this.clockPts;
        // The initial demuxer can report wrapped or already corrected PTS.
        const period = 2 ** 33 / 90000;
        const time = pts - origin - Math.round((pts - origin) / period) * period;
        return Math.max(0, Math.min(time, this.timeline?.duration ?? Infinity));
    }

    load(url, startSeconds) {
        this.url = new URL(url, document.baseURI).href;
        this.live = false;
        this.pendingStart = Number.isFinite(startSeconds) && startSeconds > 0 ? startSeconds : 0;
        this.#startSegment(0);
    }

    loadLive(url) {
        this.url = new URL(url, document.baseURI).href;
        this.live = true;
    }

    async play() {
        if (this.destroyed || this.failed || !this.paused) return;
        const attempt = ++this.playAttempt;
        await this.context.resume();
        if (attempt !== this.playAttempt || this.destroyed || this.failed) return;
        if (this.ended) this.seek(0);
        this.paused = false;
        this.dispatchEvent(new Event('play'));
        this.audioTimer = setInterval(this.#audioTick, AUDIO_TICK_MS);
        this.animation = requestAnimationFrame(this.#videoTick);
        if (this.live) {
            this.liveReconnectedAt = -Infinity;
            this.#startSegment(0);
        } else if (!this.anchor) {
            this.#setStatus('読み込み中…');
        }
        this.#audioTick();
    }

    pause() {
        this.playAttempt++;
        if (this.paused) {
            if (this.context.state === 'running') this.context.suspend().catch(() => {});
            return;
        }
        this.lastPts = this.anchor ? this.#videoPosition(this.#outputPosition()) : this.lastPts;
        this.paused = true;
        clearInterval(this.audioTimer);
        cancelAnimationFrame(this.animation);
        this.context.suspend().catch(() => {});
        if (this.live) {
            // Resuming opens a fresh LIVE connection, without playing queued data.
            this.generation++;
            this.#releaseWorker();
            this.#stopNodes();
            this.audio = this.video = this.recycled = [];
            this.#setStatus('');
        }
        this.dispatchEvent(new Event('pause'));
        this.#notifyTime();
    }

    seek(seconds, audioPid = this.audioPid) {
        if (this.live || !Number.isFinite(seconds) || this.destroyed || this.failed ||
            (seconds > 0 && !this.timeline)) return false;
        this.targetTime = Math.max(0, Math.min(seconds, this.timeline ? Math.max(0, this.duration - 0.25) : 0));
        this.captionStart = (this.timeline?.origin ?? 0) + Math.max(0, this.targetTime - 30) - 0.25;
        this.positioning = true;
        this.ended = false;
        this.audioPid = audioPid;
        this.dispatchEvent(new Event('seeking'));
        this.#notifyTime();
        this.#startSegment(this.targetTime);
        return true;
    }

    setVolume(volume, muted) {
        this.volume = volume;
        this.muted = muted;
        this.gain.gain.setTargetAtTime(muted ? 0 : volume, this.context.currentTime, 0.01);
    }

    #stopNodes() {
        for (const node of this.nodes) {
            node.onended = null;
            try { node.stop(); } catch { /* node.start() can fail. */ }
            node.disconnect();
        }
        this.nodes.clear();
    }

    #releaseWorker() {
        if (this.worker) this.workerClosing = stopWorker(this.worker);
        this.worker = undefined;
        clearTimeout(this.startTimer);
        return this.workerClosing;
    }

    async #startSegment(time) {
        const generation = ++this.generation;
        const closing = this.#releaseWorker();
        this.#stopNodes();
        this.ready = this.waiting = this.startedAudio = this.resumeQuickly = false;
        this.resetVideo = this.recoveredBackpressure = false;
        this.anchor = this.drain = this.nextEpoch = this.pipeline = this.lastPts = this.display = undefined;
        this.video = [];
        this.audio = [];
        this.recycled = [];
        this.videoBytes = this.audioSeconds = this.outputTime = 0;
        this.seekPts = time > 0 ? this.timeline.origin + time : undefined;
        if (this.live) {
            this.liveClock = undefined;
            this.dispatchEvent(new Event('seeking'));
        }
        this.#setStatus(this.positioning ? '指定位置を読み込み中…' : '読み込み中…');
        if (closing) await closing;
        if (generation !== this.generation || this.destroyed) return;
        try {
            const worker = new Worker(new URL('./decode-worker.js', import.meta.url));
            this.worker = worker;
            this.startTimer = setTimeout(() => this.#fail(new Error('TS の読み込みがタイムアウトしました。')), 30000);
            worker.onmessage = ({data}) => {
                if (this.worker !== worker) return;
                try { this.#handleWorker(data); } catch (error) { this.#fail(error); }
            };
            worker.onerror = event => this.#fail(new Error(event.message || 'デコード Worker を実行できませんでした。'));
            worker.onmessageerror = () => this.#fail(new Error('デコード Worker の応答を読み取れませんでした。'));
            worker.postMessage({type: 'start', source: this.url, timeline: this.timeline, time,
                audioPid: this.live ? undefined : this.audioPid, live: this.live});
        } catch (error) {
            this.#fail(error);
        }
    }

    #handleWorker(data) {
        switch (data.type) {
        case 'error':
            throw new Error(data.message);
        case 'timeline': {
            this.timelineKnown = true;
            this.timeline = data.timeline;
            const start = this.pendingStart;
            this.pendingStart = 0;
            this.dispatchEvent(new Event('durationchange'));
            if (start > 0 && this.timeline && start < this.duration) {
                this.seek(start);
                return;
            }
            if (start > 0 && !this.timeline) throw new Error('録画の再生位置を取得できませんでした。');
            break;
        }
        case 'ready':
            if (!this.live && !this.positioning && !this.pendingStart) clearTimeout(this.startTimer);
            this.ready = true;
            this.pipeline = data.pipeline;
            this.frameReservation = data.frameReservation;
            this.audioTracks = data.audioTracks;
            this.audioPid = this.audioTracks.find(track => track.selected)?.pid;
            this.dispatchEvent(new Event('audiotracks'));
            if (this.paused && !this.positioning && !this.pendingStart) this.#setStatus('');
            break;
        case 'batch':
            if (data.pipeline) {
                this.pipeline = data.pipeline;
                this.waiting = false;
            }
            if (this.anchor && !this.paused) this.#checkDeadline(this.context.currentTime);
            for (const frame of data.frames) {
                if (frame.type === 'audio') {
                    if (this.audioChannels !== frame.channels) {
                        this.audioChannels = frame.channels;
                        this.dispatchEvent(new Event('audiochannels'));
                    }
                    this.audio.push(frame);
                    this.audioSeconds += frame.duration;
                    this.recoveredBackpressure = false;
                } else if (frame.type === 'video') {
                    this.#queueVideo(frame);
                } else {
                    this.dispatchEvent(new CustomEvent('private_stream_1', {detail: frame}));
                }
            }
            break;
        default:
            return;
        }
        if (!this.paused || this.positioning) this.#serviceAudio();
    }

    #notifyTime() {
        this.lastTimeUpdate = performance.now();
        this.dispatchEvent(new Event('timeupdate'));
    }

    #setStatus(text) {
        if (this.status === text) return;
        this.status = text;
        this.dispatchEvent(new CustomEvent('status', {detail: text}));
    }

    #end() {
        this.ended = true;
        this.pause();
        this.#releaseWorker();
        this.dispatchEvent(new Event('ended'));
    }

    #fail(error) {
        if (this.failed || this.destroyed) return;
        this.failed = true;
        this.pause();
        this.#releaseWorker();
        this.dispatchEvent(new CustomEvent('error', {detail: {error}}));
    }

    #visibilityChanged = () => { if (document.hidden) this.pause(); };
    #audioStateChanged = () => { if (this.context.state === 'interrupted') this.pause(); };
    #contextLost = event => {
        event.preventDefault();
        this.#fail(new Error('WebGL2 コンテキストが失われました。'));
    };

    destroy() {
        if (this.destroyed) return this.workerClosing;
        this.destroyed = true;
        this.generation++;
        this.pause();
        this.#releaseWorker();
        this.#stopNodes();
        this.audio = this.video = this.recycled = [];
        this.context.removeEventListener('statechange', this.#audioStateChanged);
        this.canvas.removeEventListener('webglcontextlost', this.#contextLost);
        document.removeEventListener('visibilitychange', this.#visibilityChanged);
        this.gain.disconnect();
        this.context.close().catch(() => {});
        this.renderer.close();
        return this.workerClosing;
    }

    #queueVideo(frame) {
        const queue = this.video;
        let i = queue.length;
        while (i && frame.pts < queue[i - 1].pts) i--;
        if (frame.pts === this.display?.pts || frame.pts === queue[i - 1]?.pts) {
            this.#recycle(frame);
            return;
        }
        queue.splice(i, 0, frame);
        this.videoBytes += frame.buffer.byteLength;
    }

    #recycle(frame) {
        if (this.recycled.length < RECYCLE_LIMIT) this.recycled.push(frame.buffer);
    }

    #releaseVideo(frame) {
        this.videoBytes -= frame.buffer.byteLength;
        this.#recycle(frame);
    }

    #request() {
        if (!this.ready || this.pipeline.eof || this.waiting) return;
        const scheduled = this.#scheduledLead(this.context.currentTime);
        const wantAudio = !this.pipeline.audioEof && scheduled + this.audioSeconds < TARGET_BUFFER;

        const slots = VIDEO_LIMIT - this.video.length;
        const bytes = VIDEO_BYTES - this.videoBytes;
        const audioUrgent = scheduled < AUDIO_RESERVE;
        const videoRoom = slots > 0 && bytes >= this.frameReservation;
        const {demux, audio, video, pressure, nextVideo, videoLead} = this.pipeline;
        const playbackPts = this.anchor
            ? this.#videoPosition(this.outputTime)
            : Infinity;
        const videoDue = !Number.isFinite(nextVideo) || nextVideo <= playbackPts + videoLead;
        if (!(wantAudio && (audio || demux)) &&
            !(videoRoom && ((video && (videoDue || (audioUrgent && pressure))) || (!video && demux)))) {
            if (wantAudio && pressure && !videoRoom && !this.audio.length && this.video.length) {
                const audibleEnd = this.anchor
                    ? this.anchor.pts + Math.max(0, this.scheduledEnd - this.anchor.time)
                    : -Infinity;
                if (this.video[0].pts > audibleEnd + LATE) {
                    if (this.recoveredBackpressure) {
                        throw new Error('映像の待機 PTS に音声時計が届かず、TS の読み取りも再開できませんでした。');
                    }
                    // No path can advance: this queue cannot present until
                    // audio advances, but the packet cap prevents more audio.
                    this.recoveredBackpressure = this.resetVideo = true;
                    for (const frame of this.video) this.#releaseVideo(frame);
                    this.video = [];
                    this.display = undefined;
                    this.#request();
                }
            }
            return;
        }
        const recycled = this.recycled;
        this.recycled = [];
        this.waiting = true;
        this.worker.postMessage({type: 'pull', slots, bytes, recycled, wantAudio, audioUrgent, playbackPts,
            resetVideo: this.resetVideo}, recycled);
        this.resetVideo = false;
    }

    #videoPosition(output) {
        const end = this.drain === 'end' ? output : Math.min(output, this.scheduledEnd);
        return this.anchor.pts + (Math.max(end, this.anchor.time) - this.anchor.time);
    }

    #scheduledLead(now) {
        if (!this.anchor) return 0;
        return Math.max(0, this.scheduledEnd - Math.max(now, this.anchor.time));
    }

    #outputPosition() {
        const {context} = this;
        const timestamp = context.getOutputTimestamp?.();
        const latency = context.outputLatency ?? context.baseLatency ?? 0;
        const estimated = timestamp?.performanceTime > 0
            ? timestamp.contextTime + (performance.now() - timestamp.performanceTime) / 1000
            : context.currentTime - latency;
        this.outputTime = Math.max(this.outputTime, Math.min(estimated, context.currentTime));
        return this.outputTime;
    }

    #startAudio(now) {
        this.startedAudio = true;
        this.firstPts ??= this.audio[0].pts;
        const lead = this.resumeQuickly ? 0.02 : START_LEAD;
        const time = now + lead;
        this.anchor = {pts: this.audio[0].pts, time};
        if (this.live) {
            clearTimeout(this.startTimer);
            this.liveClock ??= {pts: this.anchor.pts, at: performance.now()};
        }
        this.resumeQuickly = false;
        this.scheduledEnd = time;
        this.audioRun = undefined;
        this.#setStatus('');
        this.dispatchEvent(new Event('playing'));
    }

    #checkDeadline(now) {
        if (this.drain || now < this.scheduledEnd) return;
        if (this.nextEpoch !== undefined) {
            this.drain = 'pts';
        } else if (this.pipeline.audioEof && !this.audio.length) {
            this.drain = 'end';
        } else {
            this.drain = this.audio.length ? 'late' : 'starved';
        }
    }

    #scheduleAudio() {
        const {context} = this;
        while (this.audio.length && this.nextEpoch === undefined) {
            const lead = this.scheduledEnd - context.currentTime;
            if (lead <= 0 || lead >= TARGET_BUFFER) return;
            // Collect small AAC frames into one node while there is time.
            if (!this.pipeline.audioEof && lead >= 0.09 && this.audio.length < AUDIO_GROUP) return;

            const {rate, channels} = this.audio[0];
            const blocks = [];
            let length = 0;
            let consumedSeconds = 0;
            let epoch;
            for (const block of this.audio) {
                if (blocks.length === AUDIO_GROUP || block.rate !== rate || block.channels !== channels) break;
                const expected = this.anchor.pts + (this.scheduledEnd - this.anchor.time) + length / rate;
                let difference = block.pts - expected;
                if (Math.abs(difference) > 0.16) {
                    const following = this.audio[blocks.length + 1];
                    if (!following && !this.pipeline.audioEof && lead > 0.045) break;
                    if (following && Math.abs(following.pts - (expected + block.duration)) < 0.045) {
                        difference = 0; // One outlying timestamp followed by the old timeline.
                    } else {
                        epoch = block.pts;
                        break;
                    }
                }
                const correction = Math.abs(difference) > 0.024 ? Math.round(difference * rate) : 0;
                const skip = Math.min(block.samples, Math.max(0, -correction));
                const silence = Math.max(0, correction);
                const added = silence + block.samples - skip;
                if (blocks.length && added && lead + (length + added) / rate > TARGET_BUFFER) break;
                blocks.push({block, skip, offset: length + silence});
                consumedSeconds += block.duration;
                length += added;
            }
            if (!blocks.length) {
                this.nextEpoch = epoch;
                return;
            }

            if (length) {
                const channelMode = channels === 2 ? this.channelMode : 'both';
                const outputChannels = channelMode === 'both' ? channels : 1;
                const buffer = context.createBuffer(outputChannels, length, rate);
                for (let channel = 0; channel < outputChannels; channel++) {
                    const target = buffer.getChannelData(channel);
                    for (const {block, skip, offset} of blocks) {
                        const at = (channelMode === 'right' ? 1 : channel) * block.samples;
                        target.set(block.pcm.subarray(at + skip, at + block.samples), offset);
                    }
                }
                // Preserve delivered PCM if this task missed the render deadline.
                const remaining = this.scheduledEnd - context.currentTime;
                if (remaining <= 0) return;
                const node = context.createBufferSource();
                node.buffer = buffer;
                node.connect(this.gain);
                this.nodes.add(node);
                node.onended = () => {
                    node.disconnect();
                    this.nodes.delete(node);
                };
                node.start(this.scheduledEnd);
                if (this.audioRun?.rate !== rate) {
                    this.audioRun = {base: this.scheduledEnd, rate, samples: 0};
                }
                this.audioRun.samples += length;
                this.scheduledEnd = this.audioRun.base + this.audioRun.samples / rate;
            }
            this.audio.splice(0, blocks.length);
            this.audioSeconds = Math.max(0, this.audioSeconds - consumedSeconds);
            this.nextEpoch = epoch;
        }
    }

    #serviceAudio() {
        if (this.pendingStart > 0 && !this.timelineKnown) return;
        if (!this.anchor && !this.startedAudio && this.pipeline && !this.#alignInitialAudio()) return;
        if (this.positioning) {
            if (!this.video.length || !this.audio.length) {
                if ((this.pipeline?.videoEof && !this.video.length) || (this.pipeline?.audioEof && !this.audio.length)) {
                    throw new Error('指定した位置の映像と音声を読み込めませんでした。');
                }
                this.#request();
                return;
            }
            this.lastPts = this.audio[0].pts;
            if (!this.#present(Math.max(this.lastPts, this.video[0].pts))) {
                this.#request();
                return;
            }
            clearTimeout(this.startTimer);
            this.positioning = false;
            this.dispatchEvent(new Event('seeked'));
            this.#notifyTime();
            if (this.paused) this.#setStatus('');
        }
        if (this.paused) return;
        const now = this.context.currentTime;
        if (this.anchor) {
            this.#checkDeadline(now);
            if (this.drain && this.#outputPosition() >= this.scheduledEnd) {
                if (this.pipeline.audioEof && !this.audio.length) {
                    this.drain = 'end';
                }
                if (this.drain === 'end' && this.pipeline.eof &&
                    !this.video.length && this.display?.second === undefined) {
                    this.#end();
                    return;
                }
                if (this.drain !== 'end') this.#resumeAudio();
            }
        }

        if (!this.anchor && this.audio.length &&
            (this.pipeline?.audioEof || this.pipeline?.pressure ||
             this.resumeQuickly || this.audioSeconds >= START_BUFFER)) {
            this.#startAudio(now);
        }
        if (this.anchor && !this.drain) this.#scheduleAudio();
        if (!this.anchor && this.pipeline?.audioEof && !this.audio.length) {
            throw new Error('同期に使える AAC 音声 PTS がありません。');
        }
        this.#request();
    }

    #alignInitialAudio() {
        const {firstVideoPts, videoEof, video} = this.pipeline;
        if (!Number.isFinite(firstVideoPts)) {
            if (videoEof) {
                throw new Error('時刻のある正常な MPEG-2 キーフレームが見つかりませんでした。');
            }
            // Let demux continue if the initial PCM is full but more video
            // is needed to find a usable keyframe.
            if (!video && this.audioSeconds >= TARGET_BUFFER && this.audio.length) {
                this.audioSeconds = Math.max(0, this.audioSeconds - this.audio.shift().duration);
            }
            this.#request();
            return false;
        }

        const start = Math.max(firstVideoPts, this.seekPts ?? -Infinity);
        while (this.audio.length) {
            const block = this.audio[0];
            const skip = Math.min(block.samples, Math.max(0, Math.ceil((start - block.pts) * block.rate)));
            if (!skip) break;
            this.audioSeconds = Math.max(0, this.audioSeconds - skip / block.rate);
            if (skip === block.samples) {
                this.audio.shift();
                continue;
            }
            const samples = block.samples - skip;
            const pcm = new Float32Array(samples * block.channels);
            for (let ch = 0; ch < block.channels; ch++) {
                const start = ch * block.samples;
                pcm.set(block.pcm.subarray(start + skip, start + block.samples), ch * samples);
            }
            this.audio[0] = {...block, pcm, samples, pts: block.pts + skip / block.rate, duration: samples / block.rate};
            break;
        }
        return true;
    }

    #resumeAudio() {
        this.resumeQuickly = this.drain !== 'starved';
        if (this.drain === 'pts') {
            if (this.live) this.liveClock = undefined;
            this.display = undefined;
            const next = this.nextEpoch;
            this.video = this.video.filter((frame) => {
                if (frame.pts >= next - LATE && frame.pts <= next + 1.3) return true;
                this.#releaseVideo(frame);
                return false;
            });
        }
        this.lastPts = this.#videoPosition(this.outputTime);
        this.drain = this.nextEpoch = this.anchor = undefined;
        this.#setStatus('再蓄積中…');
    }

    #audioTick = () => {
        if (this.paused || this.destroyed) return;
        try {
            this.#serviceAudio();
            if (this.liveClock && !this.paused) {
                const now = performance.now();
                const lag = (now - this.liveClock.at) / 1000 - (this.clockPts - this.liveClock.pts);
                if (lag > LIVE_MAX_LAG_SECONDS) {
                    if (now - this.liveReconnectedAt < LIVE_RECONNECT_INTERVAL_MS) {
                        throw new Error('LIVEの再生遅延が継続しています。');
                    }
                    this.liveReconnectedAt = now;
                    this.#startSegment(0);
                    return;
                }
            }
            if (performance.now() - this.lastTimeUpdate >= 250) this.#notifyTime();
        } catch (error) {
            this.#fail(error);
        }
    };

    #videoTick = (now) => {
        if (this.paused || this.destroyed) return;
        try {
            if (this.previousRaf !== undefined) {
                const interval = now - this.previousRaf;
                if (interval >= 4 && interval <= 35) {
                    const previous = this.refreshMs ?? interval;
                    // Limit the influence of a single missed refresh.
                    const sample = Math.min(interval, previous * 1.25);
                    this.refreshMs = previous + (sample - previous) * 0.2;
                }
            }
            this.previousRaf = now;
            if (this.anchor) {
                const output = this.#outputPosition();
                if (output >= this.anchor.time) {
                    this.#present(this.#videoPosition(output));
                }
            }
            this.animation = requestAnimationFrame(this.#videoTick);
        } catch (error) {
            this.#fail(error);
        }
    };

    #present(pts) {
        const queue = this.video;
        const display = this.display;
        const deadline = pts + (this.refreshMs ?? 1000 / 60) / 2000;
        const oldest = pts - LATE;
        const previous = display?.presented ?? -Infinity;

        // Expired pictures and pictures older than the current presentation
        // cannot re-enter the display sequence.
        let removed = false;
        while (queue.length) {
            const frame = queue[0];
            const last = frame.interlaced ? secondFieldPts(frame, queue[1]) : frame.pts;
            if (last >= oldest && last > previous && (display === undefined || frame.pts > display.pts)) break;
            this.#releaseVideo(queue.shift());
            removed = true;
        }

        // Evaluate the active second field and new pictures on the same
        // timeline before changing the uploaded textures.
        let index = -1;
        let presentation = display?.second;
        let distance = presentation >= oldest && presentation <= deadline
            ? Math.abs(presentation - pts) : Infinity;
        let second = distance < Infinity;
        for (let i = 0; i < queue.length; i++) {
            const frame = queue[i];
            if (frame.pts > deadline) break;
            const next = frame.interlaced ? secondFieldPts(frame, queue[i + 1]) : undefined;
            if (frame.pts >= oldest && frame.pts > previous && Math.abs(frame.pts - pts) < distance) {
                index = i;
                presentation = frame.pts;
                distance = Math.abs(frame.pts - pts);
                second = false;
            }
            if (next >= oldest && next > previous && next <= deadline && Math.abs(next - pts) < distance) {
                index = i;
                presentation = next;
                distance = Math.abs(next - pts);
                second = true;
            }
        }

        if (display?.second !== undefined && (index >= 0 || display.second < oldest)) {
            display.second = undefined;
        }
        if (distance === Infinity) {
            if (removed) this.#request();
            return false;
        }

        if (index >= 0) {
            const frame = queue[index];
            const next = frame.interlaced ? secondFieldPts(frame, queue[index + 1]) : undefined;
            for (let i = 0; i < index; i++) this.#releaseVideo(queue.shift());
            queue.shift();
            const aspect = frame.width * frame.sar / frame.height;
            const resize = this.videoWidth !== frame.width || this.videoHeight !== frame.height || this.aspect !== aspect;
            this.renderer.upload(frame);
            this.videoWidth = frame.width;
            this.videoHeight = frame.height;
            this.aspect = aspect;
            if (resize) this.dispatchEvent(new Event('resize'));
            this.#releaseVideo(frame);
            this.display = {
                pts: frame.pts, presented: presentation,
                first: frame.interlaced ? (frame.top ? 0 : 1) : -1,
                second: second ? undefined : next,
            };
        } else {
            display.second = undefined;
            display.presented = presentation;
        }

        const {first} = this.display;
        // A callback submits at most one field or progressive picture.
        this.renderer.draw(second ? 1 - first : first);
        this.#request();
        return true;
    }

}

function stopWorker(worker) {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timeout);
            worker.onmessage = worker.onerror = worker.onmessageerror = null;
            worker.terminate();
            resolve();
        };
        const timeout = setTimeout(done, 150);
        worker.onmessage = ({data}) => {
            if (data.type === 'closed') done();
        };
        worker.onerror = worker.onmessageerror = () => done();
        try {
            worker.postMessage({type: 'stop'});
        } catch {
            done();
        }
    });
}
