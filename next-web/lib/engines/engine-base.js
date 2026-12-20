/**
 * Playback engine boundary. The player UI talks to every engine through this
 * shape only, so an engine can be swapped without changing the controls.
 *
 * Properties: type, element (the <video> or <canvas> showing the picture),
 *   capabilities { seek, rate, captions, audioTracks, dualMono, live },
 *   paused, currentTime, duration, aspect, volume, muted,
 *   audioTracks [{ pid, language, selected }], audioChannels, channelMode.
 * Methods: load(source, { startSeconds }) -> Promise<boolean> (false when destroyed meanwhile),
 *   play() -> Promise, pause(), seek(seconds) -> boolean, setVolume(volume, muted),
 *   setPlaybackRate(rate), selectAudioTrack(pid) -> boolean, destroy() -> Promise|undefined.
 * Events: play, pause, playing, timeupdate, durationchange, seeking, seeked, ended,
 *   resize, audiotracks, audiochannels, status (detail: text),
 *   error (detail: { error, source: 'engine' | 'media' }), chase (detail from LoTSumi chase playback).
 */
export class PlaybackEngine extends EventTarget {
	#disposers = [];

	constructor(type, element, capabilities = {}) {
		super();
		this.type = type;
		this.element = element;
		this.capabilities = Object.freeze({
			seek: false, rate: false, captions: false, audioTracks: false, dualMono: false, live: false,
			...capabilities
		});
		this.destroyed = false;
	}

	get audioTracks() { return []; }
	get audioChannels() { return 0; }
	get channelMode() { return 'both'; }
	set channelMode(_) {}
	setPlaybackRate(_) {}
	selectAudioTrack(_) { return false; }

	emit(type, detail) {
		this.dispatchEvent(detail === undefined ? new Event(type) : new CustomEvent(type, { detail }));
	}

	listen(target, type, handler, options) {
		target.addEventListener(type, handler, options);
		this.#disposers.push(() => target.removeEventListener(type, handler, options));
	}

	forward(target, types) {
		for (const type of types) {
			this.listen(target, type, event => this.emit(type, event instanceof CustomEvent ? event.detail : undefined));
		}
	}

	releaseListeners() {
		for (const dispose of this.#disposers.splice(0)) dispose();
	}
}
