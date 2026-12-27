import { ENGINE_LOTSUMI } from '../player-device.js';
import { PlaybackEngine } from './engine-base.js';

// LoTSumi is an npm dependency (package.json); app-wui.js serves its engine/ directory as
// vendor/lotsumi/. It is loaded on demand so that a missing copy only disables this engine.
const LOTSUMI_URL = new URL('../../vendor/lotsumi/playback.js', import.meta.url).href;
let DirectPlayback = null;
let loading = null;

/** Resolves to true once LoTSumi can be constructed, false when it cannot be loaded. */
export function loadLotsumi() {
	loading ??= import(LOTSUMI_URL).then(module => {
		DirectPlayback = module.DirectPlayback;
		return true;
	}, error => {
		console.warn('LoTSumi could not be loaded:', error);
		return false;
	});
	return loading;
}

const FORWARDED = ['play', 'pause', 'playing', 'timeupdate', 'durationchange', 'seeking', 'seeked',
	'ended', 'resize', 'audiotracks', 'audiochannels', 'status', 'warning'];

/** LoTSumi: FFmpeg (WebAssembly) decoding to a WebGL2 canvas with Web Audio output. */
export class LotsumiEngine extends PlaybackEngine {
	#playback;
	#captions;
	#closing = null;
	#chaseStatusUrl;

	constructor({ picture, captions = null, label, live = false, chaseStatusUrl, telecineHint = null }) {
		const canvas = document.createElement('canvas');
		canvas.className = 'player-canvas';
		canvas.setAttribute('aria-label', label);
		if (!DirectPlayback) throw new Error('LoTSumi を読み込めませんでした');
		// Chase playback needs a LoTSumi that follows a growing file (it has `chasing`); an older
		// one would stop where the file ended when it was opened, so the next engine is used instead.
		if (chaseStatusUrl && !('chasing' in DirectPlayback.prototype)) throw new Error('この LoTSumi は追っかけ再生に対応していません');
		// Throws where WebAssembly, workers, WebGL2 or Web Audio are unavailable.
		// Inverse telecine runs for every programme; the hint ('film' for anime and films) lets a
		// LoTSumi that knows it lock with less evidence, and is ignored by one that does not.
		// 'adaptive' keeps still parts (captions, thin lines) at full detail, where bob makes them
		// shimmer. LoTSumi returns to bob by itself on a device that cannot keep up.
		const playback = new DirectPlayback(canvas, { inverseTelecine: true, telecineHint, deinterlace: 'adaptive' });
		// Speed changes need LoTSumi 0.5.0 or later (setPlaybackRate); an older one keeps the speed menu hidden.
		const rate = !live && typeof playback.setPlaybackRate === 'function';
		super(ENGINE_LOTSUMI, canvas, { seek: !live, rate, captions: Boolean(captions), audioTracks: !live, dualMono: true, live });
		this.#playback = playback;
		this.#captions = captions;
		picture.prepend(canvas);
		captions?.attachDirect(playback);
		this.#chaseStatusUrl = chaseStatusUrl;
		this.forward(playback, chaseStatusUrl ? [...FORWARDED, 'chase'] : FORWARDED);
		this.listen(playback, 'error', event => this.emit('error', { error: event.detail.error, source: 'engine' }));
	}

	get paused() { return this.#playback.paused; }
	get currentTime() { return this.#playback.currentTime; }
	get duration() { return this.#playback.duration; }
	get aspect() { return this.#playback.aspect; }
	get volume() { return this.#playback.volume; }
	get muted() { return this.#playback.muted; }
	get audioTracks() { return this.#playback.audioTracks; }
	get audioChannels() { return this.#playback.audioChannels; }
	get channelMode() { return this.#playback.channelMode; }
	set channelMode(value) { this.#playback.channelMode = value; }
	/** True when the current position is settled enough to be remembered. */
	get canSavePosition() {
		const playback = this.#playback;
		return !playback.ended && !playback.positioning && playback.hasPosition;
	}

	/** Not async: a synchronous failure lets the caller fall back immediately. */
	load(url, { startSeconds = 0 } = {}) {
		if (this.capabilities.live) this.#playback.loadLive(url);
		else if (this.#chaseStatusUrl) this.#playback.load(url, startSeconds, { chaseStatusUrl: this.#chaseStatusUrl });
		else this.#playback.load(url, startSeconds);
		return Promise.resolve(true);
	}

	/**
	 * After LoTSumi stopped with an error it neither plays nor seeks. The viewer's play, skip
	 * or timeline asks the player to open it again at that point ('reopen', detail: seconds).
	 */
	#reopen(seconds) {
		if (!this.#playback.failed || this.capabilities.live) return false;
		this.emit('reopen', Math.max(0, Number.isFinite(seconds) ? seconds : this.currentTime));
		return true;
	}

	play() {
		if (this.#reopen(this.currentTime)) return Promise.resolve();
		// iOS mutes Web Audio with the ring/silent switch unless the page asks for media playback
		// (Safari 16.4+/iOS 17); <video> playback is not affected, so only LoTSumi needs this.
		try {
			if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback';
		} catch (_) { /* Older Safari and other browsers: nothing to change. */ }
		return this.#playback.play();
	}
	pause() { this.#playback.pause(); }
	seek(seconds) { return this.#reopen(seconds) || this.#playback.seek(seconds); }
	selectAudioTrack(pid) { return this.#playback.seek(this.#playback.currentTime, pid); }
	setVolume(volume, muted) { this.#playback.setVolume(volume, muted); }
	setPlaybackRate(rate) { if (this.capabilities.rate) this.#playback.setPlaybackRate(rate); }
	/** Change the telecine hint, for example when a live programme changes. */
	setTelecineHint(hint) { this.#playback.setTelecineHint?.(hint); }

	destroy() {
		if (this.destroyed) return this.#closing;
		this.destroyed = true;
		this.releaseListeners();
		this.#captions?.dispose();
		this.#closing = this.#playback.destroy();
		try {
			if (navigator.audioSession?.type === 'playback') navigator.audioSession.type = 'auto';
		} catch (_) {}
		this.element.remove();
		return this.#closing;
	}
}
