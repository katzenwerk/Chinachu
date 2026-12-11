import { PlaybackEngine } from './engine-base.js';

const VIDEO_EVENTS = ['play', 'pause', 'playing', 'timeupdate', 'durationchange', 'seeking', 'seeked', 'ended', 'resize'];

/** Seek to the target, or to the nearest seekable boundary. */
export function seekVideo(video, target) {
	if (!video.seekable.length) return false;
	let seekTime = NaN;
	let nearestDistance = Infinity;
	for (let index = 0; index < video.seekable.length; index++) {
		const start = video.seekable.start(index);
		const end = video.seekable.end(index);
		if (target >= start && target <= end) {
			seekTime = target;
			break;
		}
		for (const boundary of [start, end]) {
			const distance = Math.abs(target - boundary);
			if (distance < nearestDistance) {
				nearestDistance = distance;
				seekTime = boundary;
			}
		}
	}
	if (!Number.isFinite(seekTime)) return false;
	try {
		video.currentTime = seekTime;
		return true;
	} catch (_) {
		return false;
	}
}

function describeMediaError(video) {
	const mediaError = video.error;
	return [
		mediaError ? 'code=' + mediaError.code : 'code=unknown',
		mediaError && mediaError.message ? 'message=' + mediaError.message : null,
		'networkState=' + video.networkState,
		'readyState=' + video.readyState
	].filter(Boolean).join(' ');
}

/** Engines that render into a player-owned <video>; the element outlives the engine. */
export class VideoEngine extends PlaybackEngine {
	#rate = null;

	constructor(type, video, capabilities) {
		super(type, video, capabilities);
		this.video = video;
		this.forward(video, VIDEO_EVENTS);
		this.listen(video, 'error', () => this.mediaFailed());
		for (const name of ['loadedmetadata', 'ratechange']) this.listen(video, name, () => this.#applyRate());
	}

	get paused() { return this.video.paused; }
	get currentTime() { return this.video.currentTime; }
	get duration() { return this.video.duration; }
	get aspect() { return this.video.videoHeight ? this.video.videoWidth / this.video.videoHeight : 0; }
	get volume() { return this.video.volume; }
	get muted() { return this.video.muted; }

	play() { return this.video.play(); }
	pause() { this.video.pause(); }
	seek(seconds) { return seekVideo(this.video, seconds); }
	setVolume(volume, muted) {
		this.video.volume = volume;
		this.video.muted = muted;
	}

	setPlaybackRate(rate) {
		this.#rate = rate;
		this.#applyRate();
	}

	#applyRate() {
		if (this.#rate === null || this.destroyed) return;
		const video = this.video;
		video.preservesPitch = true;
		// load() restores playbackRate from defaultPlaybackRate during source changes.
		if (video.defaultPlaybackRate !== this.#rate) video.defaultPlaybackRate = this.#rate;
		if (video.playbackRate !== this.#rate) video.playbackRate = this.#rate;
	}

	mediaFailed() {
		if (this.destroyed) return;
		this.emit('error', { error: new Error(describeMediaError(this.video)), source: 'media' });
	}
}
