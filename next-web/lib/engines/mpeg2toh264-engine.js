// WUI adapter. Conversion, Range seeking and ManagedMediaSource are upstream's.
import { Mpeg2TsPlayer } from '../mpeg2toh264/index.js';
import { ENGINE_MPEG2TOH264 } from '../player-device.js';
import { VideoEngine } from './video-engine.js';

/** MPEG-2 TS converted to H.264 in the browser and played through MSE. */
export class Mpeg2TsEngine extends VideoEngine {
	#player = null;
	#captions = null;
	#chase = false;
	#cancelInitialSeek = null;
	#pendingRestore = null;

	constructor({ video, captions = null, chaseStatusUrl, live = false }) {
		super(ENGINE_MPEG2TOH264, video, { seek: !live, rate: !live, captions: Boolean(captions), live });
		this.#chase = Boolean(chaseStatusUrl);
		const player = new Mpeg2TsPlayer(video, {
			mediaSource: 'auto', oversample: 2, recoveryInterval: 24,
			splitFieldSamples: true, chaseStatusUrl
		});
		this.#player = player;
		this.#captions = captions;
		try {
			captions?.attach(video);
		} catch (error) {
			this.destroy();
			throw error;
		}
		if (captions) {
			this.listen(player, 'private_stream_1', captions.feed);
			this.listen(player, 'private_stream_2', captions.feed);
		}
		this.listen(player, 'error', event => this.#fail(event.detail.error));
		if (this.#chase) this.forward(player, ['chase']);
	}

	get duration() {
		const duration = this.#player?.duration;
		return duration === null || duration === undefined ? super.duration : duration;
	}

	async load(url, { startSeconds = 0 } = {}) {
		try {
			await this.#player.load(url);
		} catch (error) {
			if (this.destroyed) return false;
			throw error;
		}
		if (this.destroyed) return false;
		await this.#seekInitialPosition(startSeconds);
		return !this.destroyed;
	}

	/** Reload the same source after a failure and return to the given position. */
	async reload(url, resumeTime = 0) {
		const player = this.#player;
		const video = this.video;
		const restore = () => {
			if (this.destroyed || player.duration === null || video.readyState < 1) return;
			this.#clearRestore();
			if (resumeTime > 0 && player.duration !== null) video.currentTime = Math.min(resumeTime, player.duration);
		};
		this.#clearRestore();
		this.#pendingRestore = restore;
		player.addEventListener('seekable', restore);
		video.addEventListener('loadedmetadata', restore);
		try {
			await player.load(url);
			await video.play().catch(() => {});
		} catch (error) {
			this.#fail(error);
		}
	}

	destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		this.#cancelInitialSeek?.();
		this.#clearRestore();
		this.releaseListeners();
		this.#player?.destroy();
		this.#captions?.dispose();
	}

	#fail(error) {
		if (this.destroyed) return;
		this.#cancelInitialSeek?.(error);
		this.#clearRestore();
		this.emit('error', { error, source: 'engine' });
	}

	#clearRestore() {
		const restore = this.#pendingRestore;
		if (!restore) return;
		this.#pendingRestore = null;
		this.#player.removeEventListener('seekable', restore);
		this.video.removeEventListener('loadedmetadata', restore);
	}

	#seekInitialPosition(target) {
		if (this.#chase || !Number.isFinite(target) || target <= 0) return Promise.resolve();
		const player = this.#player;
		const video = this.video;
		return new Promise((resolve, reject) => {
			let applied = false;
			const finish = error => {
				window.clearTimeout(timer);
				player.removeEventListener('seekable', apply);
				for (const name of ['loadedmetadata', 'durationchange', 'canplay', 'seeked']) video.removeEventListener(name, apply);
				this.#cancelInitialSeek = null;
				if (error) reject(error);
				else resolve();
			};
			const apply = () => {
				if (this.destroyed) return finish();
				if (applied) {
					if (!video.seeking && video.readyState >= 2 && video.currentTime >= target) finish();
					return;
				}
				if (player.duration === null || video.readyState < 1) return;
				// A shortened recording cannot contain the requested episode.
				if (target >= player.duration) return finish();
				for (let index = 0; index < video.seekable.length; index++) {
					if (target < video.seekable.start(index) || target > video.seekable.end(index)) continue;
					applied = true;
					try { video.currentTime = target; }
					catch (error) { finish(error); }
					return;
				}
			};
			// Missing Range/timestamp support falls back to ordinary playback;
			// once a seek started, a stalled load is reported instead of played at an unknown position.
			const timer = window.setTimeout(() => finish(applied ? new Error('指定した再生位置を読み込めませんでした') : null), 15000);
			this.#cancelInitialSeek = finish;
			player.addEventListener('seekable', apply);
			for (const name of ['loadedmetadata', 'durationchange', 'canplay', 'seeked']) video.addEventListener(name, apply);
			apply();
		});
	}
}
