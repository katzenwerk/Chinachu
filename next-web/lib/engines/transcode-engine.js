import { closeCompatHlsSession, openCompatHlsSession, supportsNativeHls } from '../player-common.js';
import { ENGINE_TRANSCODE, transcodeHlsSegment } from '../player-device.js';
import { VideoEngine } from './video-engine.js';

const NO_CAPTIONS = '（ARIB字幕・文字スーパーなし）';

/** Server-side FFmpeg transcode played natively: HLS where supported, otherwise MP4. */
export class TranscodeEngine extends VideoEngine {
	#closeUrl = null;
	#recordingStart = 0;
	#captionNote = NO_CAPTIONS;
	#source = null;
	/** At the end the server's session is closed, so playing or seeking from there opens a new one. */
	#finished = false;
	#reopening = null;

	/**
	 * recordingStart (ms since epoch): chase playback, whose playlist runs to the programme's end.
	 * captionNote: appended to the status; a source without broadcast captions (library MP4) passes ''.
	 */
	constructor({ video, live = false, recordingStart = 0, captionNote = NO_CAPTIONS }) {
		super(ENGINE_TRANSCODE, video, { seek: !live, rate: !live, live });
		this.#recordingStart = recordingStart > 0 ? recordingStart : 0;
		this.#captionNote = captionNote;
		this.listen(video, 'ended', () => {
			this.#finished = Boolean(this.#closeUrl);
			this.#closeSession();
		});
		// The status line keeps the controls on screen while it has text, so clear it once playing.
		// (The captions control is hidden for this engine, which tells the viewer captions are unavailable.)
		this.listen(video, 'playing', () => this.emit('status', ''));
	}

	/** source: { hlsUrl, mp4Url } */
	async load({ hlsUrl, mp4Url } = {}, { startSeconds = 0 } = {}) {
		const video = this.video;
		this.#source = { hlsUrl, mp4Url };
		const hls = Boolean(hlsUrl) && supportsNativeHls(video) && typeof window.fetch === 'function';
		this.emit('status', (hls ? 'トランスコードを準備中…' : 'トランスコードした映像を読み込み中…') + this.#captionNote);
		if (hls) {
			let session;
			try {
				const url = new URL(hlsUrl, document.baseURI);
				if (transcodeHlsSegment(window.navigator) === 'ts') url.searchParams.set('segment', 'ts');
				session = await openCompatHlsSession(url.href);
			} catch (error) {
				throw new Error('トランスコードを開始できませんでした: ' + error.message);
			}
			if (this.destroyed) {
				closeCompatHlsSession(session.closeUrl);
				return false;
			}
			this.#closeUrl = session.closeUrl;
			video.src = session.playlistUrl;
			this.emit('status', 'トランスコードで再生中' + this.#captionNote);
		} else if (mp4Url) {
			// Recorded MP4 is served from a cache that the server fills with the whole recording first.
			if (!this.capabilities.live) this.emit('status', 'サーバーで録画全体を変換しています。完了後に再生を始めます…' + this.#captionNote);
			video.src = new URL(mp4Url, document.baseURI).href;
		} else {
			throw new Error('このブラウザではトランスコード再生を利用できません');
		}
		if (startSeconds > 0) {
			video.addEventListener('loadedmetadata', () => {
				if (!this.destroyed && Number.isFinite(video.duration) && startSeconds < video.duration) {
					video.currentTime = startSeconds;
				}
			}, { once: true });
		}
		video.load();
		return true;
	}

	/**
	 * In chase playback the part not recorded yet cannot be played: a seek there would leave the
	 * browser waiting on a segment for minutes (and block later seeks), so it stops short of the edge.
	 */
	seek(seconds) {
		if (this.#recordingStart) {
			const recorded = (Date.now() - this.#recordingStart) / 1000 - 15;
			seconds = Math.max(0, Math.min(seconds, recorded));
		}
		if (this.#finished) {
			void this.#reopen(Math.max(0, Math.min(seconds, this.duration || 0))).catch(() => {});
			return true;
		}
		return super.seek(seconds);
	}

	play() {
		if (this.#finished) this.#reopen(0);
		return this.#reopening ? this.#reopening.then(() => super.play()) : super.play();
	}

	#reopen(startSeconds) {
		this.#finished = false;
		const reopening = this.load(this.#source, { startSeconds });
		this.#reopening = reopening;
		const done = () => { if (this.#reopening === reopening) this.#reopening = null; };
		reopening.then(done, error => { done(); if (!this.destroyed) this.emit('status', error.message); });
		return reopening;
	}

	mediaFailed() {
		this.#closeSession();
		super.mediaFailed();
	}

	destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		this.releaseListeners();
		this.#closeSession();
		this.video.pause();
		this.video.removeAttribute('src');
		this.video.load();
	}

	#closeSession() {
		const target = this.#closeUrl;
		this.#closeUrl = null;
		closeCompatHlsSession(target);
	}
}
