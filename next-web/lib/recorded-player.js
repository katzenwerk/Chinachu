// Recorded and chase playback: the shared player frame (player-shell.js) plus recorded engines.
import { choosePlaybackEngines, ENGINE_LOTSUMI, ENGINE_TRANSCODE, isTranscodeAvailable, telecineHintForCategory } from './player-device.js';
import { createPlaybackEngine, preparePlaybackEngine } from './engines/index.js';
import { loadPlaybackPreferences } from './playback-preferences.js';
import { attachEpisodes } from './player-episodes.js';
import { createPlayerShell, formatPlaybackTime } from './player-shell.js';

export { createPlayerOverlay } from './player-shell.js';

/**
 * variant 'overlay' fills a player dialog (programInfo and onClose fill its header);
 * 'inline' sits inside a page without a header.
 * resume: false starts at startSeconds even when that is 0, not where the viewer left off.
 */
export function createRecordedPlayer(container, { variant = 'inline', onEnded, onError, compatUrl, compatHlsUrl, chaseStatusUrl, startSeconds = 0, resume = true, recordedId, category = null, onStatus = () => {}, programInfo = {}, onClose = null, onEpisode = null, viewing = null, statusElement = null }) {
	const chase = Boolean(chaseStatusUrl);
	// The chase status URL names the recording take; its start bounds how far the transcode can seek.
	const chaseRecordingStart = chase ? Number(new URL(chaseStatusUrl, document.baseURI).searchParams.get('recordingStart')) || 0 : 0;
	const kind = chase ? 'chase' : 'recorded';
	const shell = createPlayerShell(container, {
		kind,
		variant,
		programInfo: variant === 'overlay' ? programInfo : {},
		statusElement,
		viewing,
		onClose: variant === 'overlay' ? onClose : null
	});
	const { retryButton, captions, video } = shell;
	const nav = typeof navigator === 'undefined' ? null : navigator;
	const transcodeAvailable = isTranscodeAvailable(nav) && Boolean(compatUrl || compatHlsUrl);

	// onEpisode(file, title, viewing) opens the next episode in place of this player.
	const episodes = onEpisode && recordedId && !chase ? attachEpisodes(shell, { kind: 'ts', id: recordedId, play: onEpisode }) : null;
	if (recordedId && !chase) shell.setTimelineFrames(at => '/api/library/frame.jpg?' + new URLSearchParams({ kind: 'ts', id: recordedId, at }));
	let engine = null;
	let engineClosing = null;
	let engineOrder = [];
	let tried = new Set();
	let destroyed = false;
	let generation = 0;
	// Set while the engine was opened again by the viewer: it then never falls back on its own.
	let reopened = false;
	let requestedUrl = null;
	let savedAt = -Infinity;
	const positionKey = recordedId && !chase ? 'chinachu:recorded-position:' + recordedId : null;
	// Set from the playback settings in load(): without resume, positions are neither kept nor used.
	let resumeEnabled = false;
	// The programme's genre (passed by the caller) gives LoTSumi a telecine hint.
	const telecineHint = telecineHintForCategory(category);
	// A notice (damaged data LoTSumi skipped) stays in the status line for a while,
	// instead of being cleared by the engine's own empty status as playback resumes.
	const NOTICE_MS = 10000;
	let notice = '';
	let noticeTimer = null;
	const setStatus = text => { if (!destroyed) shell.setStatus(text || notice); };
	function showNotice(text) {
		notice = text;
		setStatus(text);
		window.clearTimeout(noticeTimer);
		noticeTimer = window.setTimeout(() => {
			notice = '';
			if (!destroyed && shell.status.textContent === text) shell.setStatus('');
		}, NOTICE_MS);
	}
	/** LoTSumi went on past damaged data: say where, how far it skipped, and why. */
	function skippedText({ message, from, to }) {
		const at = formatPlaybackTime(from);
		if (!Number.isFinite(to)) return `${at} で破損箇所がありました（${message}）`;
		return `${at} から ${Math.max(0, to - from).toFixed(1)} 秒を飛ばしました（${message}）`;
	}

	function savePosition(current, force = false) {
		if (!resumeEnabled || !positionKey || !current || !current.capabilities.seek || video.ended ||
			(current.type === ENGINE_LOTSUMI && !current.canSavePosition) ||
			(!force && performance.now() - savedAt < 5000)) return;
		savedAt = performance.now();
		try {
			const time = current.currentTime;
			if (time >= 1) localStorage.setItem(positionKey, String(time));
			else localStorage.removeItem(positionKey);
		} catch (_) { /* Playback is available with storage disabled. */ }
	}

	function savedPosition() {
		if (!resume || !resumeEnabled || !positionKey) return 0;
		try { return Number(localStorage.getItem(positionKey)) || 0; } catch (_) { return 0; }
	}

	function positionOf(current) {
		if (!current || !current.capabilities.seek) return 0;
		const time = current.currentTime;
		return Number.isFinite(time) && time > 0 ? time : 0;
	}

	/** The next engine in the configured order that has not been tried for this request. */
	const nextEngine = () => engineOrder.find(type => !tried.has(type)) || null;

	/** Errors from the engine itself or from the media element it plays through. */
	function engineFailed(current, error, source, started) {
		if (destroyed || engine !== current) return;
		const fallback = nextEngine();
		// Only an engine that cannot start falls back to the next one. Once playing, the engine
		// stays as chosen: a stop at a damaged spot is shown where it happened, so its extent
		// can be seen, and the viewer retries there or picks another engine.
		if (fallback && !started && !reopened) {
			void startEngine(fallback, { startSeconds: positionOf(current), fallback: true }).catch(reportError);
			return;
		}
		if (current.type === ENGINE_LOTSUMI) {
			retryButton.hidden = false;
			onError(error);
			return;
		}
		if (chase) retryButton.hidden = false;
		onError(error);
	}
	const reportError = error => { if (!destroyed) onError(error); };

	function watchEngine(current) {
		let started = false;
		current.addEventListener('playing', () => { started = true; if (engine === current) episodes?.playing(); });
		current.addEventListener('error', event => engineFailed(current, event.detail.error, event.detail.source, started));
		current.addEventListener('ended', () => {
			if (engine !== current) return;
			if (positionKey) {
				try { localStorage.removeItem(positionKey); } catch (_) {}
			}
			onEnded();
			episodes?.ended();
		});
		current.addEventListener('status', event => { if (engine === current) setStatus(event.detail); });
		current.addEventListener('warning', event => {
			if (engine !== current) return;
			console.warn('LoTSumi skipped damaged data:', event.detail);
			showNotice(skippedText(event.detail));
		});
		current.addEventListener('reopen', event => { if (engine === current && !destroyed) void reopenLotsumi(event.detail); });
		if (chase) {
			current.addEventListener('chase', event => {
				const text = event.detail.phase === 'reconnecting' ? '再接続中…' : '';
				setStatus(text);
				onStatus(text);
			});
		}
		if (current.capabilities.seek && !chase) {
			current.addEventListener('timeupdate', () => { if (engine === current) savePosition(current); });
			current.addEventListener('seeked', () => savePosition(current, true));
			current.addEventListener('pause', () => { if (engine === current) savePosition(current, true); });
		}
		return () => started;
	}

	function releaseEngine() {
		const previous = engine;
		if (!previous) return engineClosing;
		savePosition(previous, true);
		engine = null;
		shell.attachEngine(null);
		engineClosing = previous.destroy() || null;
		return engineClosing;
	}

	function createEngine(type) {
		switch (type) {
		case ENGINE_LOTSUMI: return createPlaybackEngine(type, { picture: shell.picture, captions, label: '録画映像', chaseStatusUrl, telecineHint });
		default: return createPlaybackEngine(type, { video, recordingStart: chaseRecordingStart });
		}
	}

	function loadEngine(current, start) {
		if (current.type === ENGINE_TRANSCODE) return current.load({ hlsUrl: compatHlsUrl, mp4Url: compatUrl }, { startSeconds: start });
		return current.load(requestedUrl, { startSeconds: start });
	}

	/** Stop the running engine and play the same recording with another one. */
	async function startEngine(type, { startSeconds: start = 0, fallback = false, reopen = false } = {}) {
		if (destroyed) return;
		const request = ++generation;
		reopened = reopen;
		tried.add(type);
		shell.setEngineChoices(engineOrder, type);
		retryButton.hidden = true;
		const closing = releaseEngine();
		setStatus(fallback ? shell.engineLabel(type) + 'で読み込み中…' : '読み込み中…');
		await Promise.all([Promise.resolve(closing).catch(() => {}), preparePlaybackEngine(type)]);
		if (destroyed || request !== generation) return;
		let current;
		try {
			current = createEngine(type);
		} catch (error) {
			// Unsupported here (LoTSumi needs WebAssembly, workers, WebGL2 and Web Audio).
			const next = nextEngine();
			if (next) return startEngine(next, { startSeconds: start, fallback: true });
			throw error;
		}
		engine = current;
		shell.attachEngine(current);
		const started = watchEngine(current);
		try {
			const loaded = await loadEngine(current, start);
			if (!loaded || destroyed || engine !== current) return;
		} catch (error) {
			engineFailed(current, error, 'engine', started());
			return;
		}
		try {
			await current.play();
			if (!destroyed && engine === current) shell.focusPicture();
		} catch (_) {
			if (engine === current) setStatus('動画の再生ボタンを押してください');
		}
	}

	const switchFromControl = type => {
		if (!requestedUrl || destroyed || type === engine?.type) return;
		tried = new Set();
		void startEngine(type, { startSeconds: positionOf(engine) }).catch(reportError);
	};

	/** LoTSumi cannot resume after it stopped: open it again, where it was or where the viewer asked. */
	function reopenLotsumi(start) {
		retryButton.hidden = true;
		onStatus('');
		tried = new Set();
		return startEngine(ENGINE_LOTSUMI, { startSeconds: start, reopen: true }).catch(reportError);
	}

	const retry = async () => {
		if (!requestedUrl || destroyed) return;
		if (engine?.type === ENGINE_LOTSUMI) {
			await reopenLotsumi(positionOf(engine));
			return;
		}
		if (!engine) return;
		retryButton.hidden = true;
		onStatus('');
		tried = new Set();
		await startEngine(engine.type, { startSeconds: positionOf(engine) }).catch(reportError);
	};

	function destroy() {
		if (destroyed) return;
		destroyed = true;
		window.clearTimeout(noticeTimer);
		retryButton.removeEventListener('click', retry);
		window.removeEventListener('pagehide', destroy);
		episodes?.dispose();
		releaseEngine();
		shell.destroy();
	}

	shell.onEngineChange(switchFromControl);
	retryButton.addEventListener('click', retry);
	window.addEventListener('pagehide', destroy);

	async function prepare(url) {
		requestedUrl = url;
		const preferences = await loadPlaybackPreferences();
		engineOrder = choosePlaybackEngines({ kind, nav, preferences, transcode: transcodeAvailable });
		resumeEnabled = preferences?.resume === true;
		tried = new Set();
	}

	return {
		destroy,
		get engine() { return engine; },
		/** Start with the server transcode regardless of the configured engine. */
		async loadCompat(url) {
			if (!transcodeAvailable) throw new Error('このブラウザではトランスコード再生を利用できません');
			await prepare(url);
			await startEngine(ENGINE_TRANSCODE, { startSeconds: startSeconds > 0 ? startSeconds : savedPosition() });
		},
		async load(url) {
			await prepare(url);
			const type = engineOrder[0];
			const start = startSeconds > 0 ? startSeconds : savedPosition();
			await startEngine(type, { startSeconds: start });
		}
	};
}
