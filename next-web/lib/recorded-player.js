// WUI adapter. Conversion, Range seeking and ManagedMediaSource are upstream's.
import { Mpeg2TsPlayer } from './mpeg2toh264/index.js';
import { loadCaptionPreference, saveCaptionPreference } from './player-caption-preference.js';
import { createPlayerCaptions } from './player-captions.js';
import { createDirectPlayButton, createDirectVolumeControls } from './direct-playback-controls.js';
import { setControlLabel } from './player-control-icons.js';
import { mountRecordedOverlayUi } from './recorded-overlay-ui.js';
import { DirectPlayback } from './ffmpeg-direct/playback.js';
import { isDesktopNonSafariEnvironment } from './player-device.js';
import { closeCompatHlsSession, isStageFullscreen, openCompatHlsSession, setCaptionsButtonState, setFullscreenButtonState, supportsNativeHls as canPlayNativeHls, toggleStageFullscreen } from './player-common.js';

const SEEK_SECONDS = 15;

function formatPlaybackTime(seconds) {
	const whole = Math.floor(seconds);
	const minutes = Math.floor(whole / 60);
	const rest = String(whole % 60).padStart(2, '0');
	return minutes < 60 ? `${minutes}:${rest}` :
		`${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${rest}`;
}

export function createRecordedPlayer(frame, { onEnded, onError, compatUrl, compatHlsUrl, chaseStatusUrl, startSeconds = 0, directRecordedId, onStatus = () => {}, programInfo = {}, onClose = () => {}, statusElement = null }) {
	const independent = frame.classList.contains('recorded-playback-frame');
	const labelControl = (button, label, icon) => {
		if (independent) setControlLabel(button, label, icon);
		else button.textContent = label;
	};
	const stage = document.createElement('div');
	stage.className = 'program-ts-stage';
	const picture = document.createElement('div');
	picture.className = 'program-ts-picture';
	picture.tabIndex = -1;
	const video = document.createElement('video');
	video.controls = true;
	video.playsInline = true;
	// This element is created only after the user's click. 'none' would leave
	// MSE waiting for sourceopen while load() waits before calling play().
	video.preload = 'auto';
	// Fullscreen belongs to the stage so that the ARIB overlay stays visible.
	video.setAttribute('controlslist', 'nofullscreen');
	const useNativePlayControls = typeof window.matchMedia === 'function' &&
		window.matchMedia('(hover: none) and (pointer: coarse)').matches;
	const playOverlay = document.createElement('button');
	playOverlay.className = 'program-ts-play-overlay';
	playOverlay.type = 'button';
	playOverlay.textContent = '▶';
	playOverlay.setAttribute('aria-label', '動画を再生');
	playOverlay.hidden = useNativePlayControls || !video.paused;
	const seekFeedback = document.createElement('div');
	seekFeedback.className = 'program-ts-seek-feedback';
	seekFeedback.setAttribute('role', 'status');
	seekFeedback.setAttribute('aria-live', 'polite');
	seekFeedback.hidden = true;
	picture.append(video, playOverlay, seekFeedback);
	if (independent) {
		const viewport = document.createElement('div');
		viewport.className = 'program-player-viewport';
		viewport.append(picture);
		stage.append(viewport);
	} else {
		stage.append(picture);
	}
	const controls = document.createElement('div');
	controls.className = 'program-ts-controls';
	const captionsButton = document.createElement('button');
	captionsButton.type = 'button';
	labelControl(captionsButton, '字幕を隠す', 'captions');
	captionsButton.setAttribute('aria-pressed', 'true');
	const speedSelect = chaseStatusUrl ? null : document.createElement('select');
	if (speedSelect) {
		speedSelect.setAttribute('aria-label', '再生速度');
		for (let step = 10; step <= 15; step++) {
			const option = document.createElement('option');
			option.value = (step / 10).toFixed(1);
			option.textContent = option.value + '×';
			speedSelect.append(option);
		}
		speedSelect.value = '1.0';
	}
	const fullscreenButton = document.createElement('button');
	fullscreenButton.type = 'button';
	labelControl(fullscreenButton, '全画面', 'maximize');
	const compatButton = document.createElement('button');
	compatButton.type = 'button';
	labelControl(compatButton, 'FFmpeg互換再生', 'film');
	const desktopNonSafari = !directRecordedId && isDesktopNonSafariEnvironment(
		typeof navigator === 'undefined' ? null : navigator
	);
	compatButton.hidden = desktopNonSafari || (!compatUrl && !compatHlsUrl);
	const status = statusElement || document.createElement('span');
	status.setAttribute('role', 'status');
	controls.append(captionsButton);
	if (speedSelect) controls.append(speedSelect);
	controls.append(fullscreenButton, compatButton, status);
	stage.append(controls);
	frame.append(stage);

	let player = null;
	let direct = null;
	let directControls = [];
	const directPositionKey = directRecordedId ? 'chinachu:recorded-position:' + directRecordedId : null;
	let savedAt = -Infinity;
	let nativeStartSeconds = startSeconds;
	let destroyed = false;
	let overlayUi = null;
	const applyPlaybackRate = () => {
		if (!speedSelect || destroyed || direct) return;
		const rate = Number(speedSelect.value);
		video.preservesPitch = true;
		// load() restores playbackRate from defaultPlaybackRate during source changes.
		if (video.defaultPlaybackRate !== rate) video.defaultPlaybackRate = rate;
		if (video.playbackRate !== rate) video.playbackRate = rate;
	};
	let playerDestroyed = false;
	let captionsEnabled = loadCaptionPreference();
	let seekFeedbackTimer = null;
	let hlsCloseUrl = null;
	let requestedUrl = null;
	let resumeTime = 0;
	let pendingRestore = null;
	let cancelInitialSeek = null;
	function seekInitialPosition() {
		if (chaseStatusUrl || !Number.isFinite(nativeStartSeconds) || nativeStartSeconds <= 0) return Promise.resolve();
		const target = nativeStartSeconds;
		return new Promise((resolve, reject) => {
			let applied = false;
			const finish = error => {
				window.clearTimeout(timer);
				player.removeEventListener('seekable', apply);
				for (const name of ['loadedmetadata', 'durationchange', 'canplay', 'seeked']) video.removeEventListener(name, apply);
				cancelInitialSeek = null;
				if (error) reject(error);
				else resolve();
			};
			const apply = () => {
				if (destroyed || playerDestroyed) return finish();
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
			cancelInitialSeek = finish;
			player.addEventListener('seekable', apply);
			for (const name of ['loadedmetadata', 'durationchange', 'canplay', 'seeked']) video.addEventListener(name, apply);
			apply();
		});
	}
	const retryButton = document.createElement('button');
	retryButton.type = 'button';
	retryButton.textContent = '再試行';
	retryButton.hidden = true;
	if (chaseStatusUrl) controls.append(retryButton);
	const rememberTime = () => { if (video.currentTime > 0) resumeTime = video.currentTime; };
	const chaseState = event => {
		const text = event.detail.phase === 'reconnecting' ? '再接続中…' : '';
		status.textContent = text;
		onStatus(text);
	};
	const captions = createPlayerCaptions(picture);
	const { feed } = captions;
	const fullscreenChanged = () => {
		setFullscreenButtonState(fullscreenButton, isStageFullscreen(stage, 'program-ts-expanded'), labelControl);
		overlayUi?.show();
	};
	const escape = event => {
		if (event.key === 'Escape' && stage.classList.contains('program-ts-expanded')) {
			stage.classList.remove('program-ts-expanded');
			fullscreenChanged();
		}
	};
	function closeHlsSession() {
		if (!hlsCloseUrl) return;
		const target = hlsCloseUrl;
		hlsCloseUrl = null;
		closeCompatHlsSession(target);
	}
	const ended = () => {
		closeHlsSession();
		onEnded();
	};
	const failed = event => {
		if (destroyed) return;
		cancelInitialSeek?.(event.detail.error);
		if (pendingRestore) {
			player.removeEventListener('seekable', pendingRestore);
			video.removeEventListener('loadedmetadata', pendingRestore);
		}
		pendingRestore = null;
		if (chaseStatusUrl) retryButton.hidden = false;
		onError(event.detail.error);
	};
	const mediaFailed = () => {
		// The chase watchdog owns the recovery deadline, including native stalls.
		if (chaseStatusUrl || destroyed || direct) return;
		const mediaError = video.error;
		const details = [
			mediaError ? 'code=' + mediaError.code : 'code=unknown',
			mediaError && mediaError.message ? 'message=' + mediaError.message : null,
			'networkState=' + video.networkState,
			'readyState=' + video.readyState
		].filter(Boolean).join(' ');
		closeHlsSession();
		onError(new Error('ブラウザが映像を再生できませんでした (' + details + ')'));
	};
	const disposeMpegPlayer = () => {
		if (playerDestroyed) return;
		playerDestroyed = true;
		cancelInitialSeek?.();
		if (player) {
			player.removeEventListener('private_stream_1', feed);
			player.removeEventListener('private_stream_2', feed);
			player.removeEventListener('error', failed);
			player.removeEventListener('chase', chaseState);
			if (pendingRestore) {
				player.removeEventListener('seekable', pendingRestore);
				video.removeEventListener('loadedmetadata', pendingRestore);
			}
			player.destroy();
		}
		pendingRestore = null;
		captions.dispose();
	};
	const startCompatPlayback = async (required = false) => {
		if (destroyed || playerDestroyed) return;
		if (desktopNonSafari || (!compatUrl && !compatHlsUrl)) {
			if (required) throw new Error('このブラウザではFFmpeg互換再生を利用できません');
			return;
		}
		const compatStart = direct ? direct.currentTime : 0;
		disposeDirect();
		disposeMpegPlayer();
		compatButton.disabled = true;
		labelControl(compatButton, 'FFmpeg互換再生中', 'film');
		const supportsNativeHls = canPlayNativeHls(video);
		status.textContent = supportsNativeHls && compatHlsUrl ?
			'FFmpeg互換HLSを準備中…（ARIB字幕・文字スーパーなし）' :
			'FFmpeg互換映像を読み込み中…（ARIB字幕・文字スーパーなし）';
		if (supportsNativeHls && compatHlsUrl && typeof window.fetch === 'function') {
			try {
				const { playlistUrl, closeUrl } = await openCompatHlsSession(compatHlsUrl);
				if (destroyed) {
					closeCompatHlsSession(closeUrl);
					return;
				}
				hlsCloseUrl = closeUrl;
				video.src = playlistUrl;
				status.textContent = 'FFmpeg互換HLS再生中（ARIB字幕・文字スーパーなし）';
			} catch (error) {
				if (!destroyed) onError(new Error('FFmpeg互換HLSを開始できませんでした: ' + error.message));
				return;
			}
		} else if (compatUrl) {
			video.src = compatUrl;
		} else {
			onError(new Error('このブラウザではFFmpeg互換再生を利用できません'));
			return;
		}
		if (compatStart > 0) {
			video.addEventListener('loadedmetadata', () => {
				if (!destroyed && Number.isFinite(video.duration) && compatStart < video.duration) {
					video.currentTime = compatStart;
				}
			}, { once: true });
		}
		video.load();
		Promise.resolve(video.play()).then(() => {
			if (!destroyed) status.textContent = 'FFmpeg互換再生中（ARIB字幕・文字スーパーなし）';
		}).catch(() => {
			if (!destroyed) status.textContent = '動画の再生ボタンを押してください';
		});
	};
	const startCompatFromControl = () => startCompatPlayback();
	const focusPicture = () => {
		try {
			picture.focus({ preventScroll: true });
		} catch (_) {
			picture.focus();
		}
	};
	const restoreSeekFocus = () => {
		// Leave the native timeline so arrows use the existing 15-second shortcut.
		if (!destroyed && document.activeElement === video) focusPicture();
	};
	const updatePlayOverlay = () => { playOverlay.hidden = Boolean(direct) || useNativePlayControls || !video.paused; };
	const playFromOverlay = () => {
		try {
			Promise.resolve((direct || video).play()).then(() => {
				if (!destroyed) focusPicture();
			}, () => {
				if (!destroyed) updatePlayOverlay();
			});
		} catch (_) {
			updatePlayOverlay();
		}
	};
	const showSeekFeedback = direction => {
		seekFeedback.textContent = direction === 'backward' ? '←15秒' : '15秒→';
		seekFeedback.hidden = false;
		if (seekFeedbackTimer !== null) window.clearTimeout(seekFeedbackTimer);
		seekFeedbackTimer = window.setTimeout(() => {
			seekFeedback.hidden = true;
			seekFeedbackTimer = null;
		}, 900);
	};
	const moveTo = target => {
		if (direct) return direct.seek(target);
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
	};
	const skip = direction => {
		const media = direct || video;
		const currentTime = media.currentTime;
		if (!Number.isFinite(currentTime)) return false;
		if (!moveTo(currentTime + (direction === 'backward' ? -SEEK_SECONDS : SEEK_SECONDS))) return false;
		if (media.currentTime !== currentTime) showSeekFeedback(direction);
		return true;
	};
	const seekByArrow = event => {
		if (controls.contains(event.target)) return;
		if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
		if (event.repeat || skip(event.key === 'ArrowLeft' ? 'backward' : 'forward')) {
			event.preventDefault();
			event.stopPropagation();
		}
	};
	const resize = () => {
		const aspect = direct ? direct.aspect : video.videoHeight && video.videoWidth / video.videoHeight;
		if (aspect > 0) {
			picture.style.setProperty('--program-ts-aspect', String(aspect));
			if (independent) stage.style.setProperty('--program-ts-aspect', String(aspect));
		}
	};

	function destroy() {
		if (destroyed) return;
		destroyed = true;
		overlayUi?.destroy();
		closeHlsSession();
		disposeDirect();
		disposeMpegPlayer();
		video.removeEventListener('ended', ended);
		video.removeEventListener('timeupdate', rememberTime);
		video.removeEventListener('error', mediaFailed);
		video.removeEventListener('resize', resize);
		video.removeEventListener('seeked', restoreSeekFocus);
		if (speedSelect) {
			speedSelect.removeEventListener('change', applyPlaybackRate);
			video.removeEventListener('loadedmetadata', applyPlaybackRate);
			video.removeEventListener('ratechange', applyPlaybackRate);
		}
		picture.removeEventListener('keydown', seekByArrow, { capture: true });
		video.removeEventListener('pause', updatePlayOverlay);
		video.removeEventListener('play', updatePlayOverlay);
		video.removeEventListener('playing', updatePlayOverlay);
		playOverlay.removeEventListener('click', playFromOverlay);
		compatButton.removeEventListener('click', startCompatFromControl);
		if (seekFeedbackTimer !== null) window.clearTimeout(seekFeedbackTimer);
		document.removeEventListener('fullscreenchange', fullscreenChanged);
		document.removeEventListener('keydown', escape);
		window.removeEventListener('pagehide', destroy);
		if (document.fullscreenElement === stage) document.exitFullscreen().catch(() => {});
		stage.remove();
	}

	function setCaptionEnabled(enabled) {
		captionsEnabled = enabled;
		captions.setEnabled(enabled);
		setCaptionsButtonState(captionsButton, enabled, labelControl);
	}

	function saveDirectPosition(force = false) {
		if (!direct || direct.ended || direct.positioning || !direct.hasPosition ||
			(!force && performance.now() - savedAt < 5000)) return;
		savedAt = performance.now();
		try {
			const time = direct.currentTime;
			if (time >= 1) localStorage.setItem(directPositionKey, String(time));
			else localStorage.removeItem(directPositionKey);
		} catch (_) { /* Playback is available with storage disabled. */ }
	}

	function disposeDirect() {
		if (!direct) return;
		saveDirectPosition(true);
		const previous = direct;
		direct = null;
		captions.dispose();
		previous.destroy();
		for (const control of directControls.splice(0)) control.remove();
		previous.canvas.remove();
		stage.classList.remove('program-ts-direct', 'is-direct-paused');
		video.hidden = false;
		if (speedSelect) speedSelect.hidden = false;
		if (!destroyed) overlayUi?.layout();
		updatePlayOverlay();
	}

	function mountDirect(url, start) {
		const canvas = document.createElement('canvas');
		canvas.className = 'program-ts-canvas';
		canvas.setAttribute('aria-label', '録画映像');
		const playback = new DirectPlayback(canvas);
		direct = playback;
		stage.classList.add('program-ts-direct');
		overlayUi?.layout();
		video.before(canvas);
		video.hidden = true;
		if (speedSelect) speedSelect.hidden = true;
		captions.attachDirect(playback);
		setCaptionEnabled(captionsEnabled);

		const transport = document.createElement('div');
		transport.className = 'program-ts-transport';
		const center = document.createElement('div');
		center.className = 'program-player-center';
		const progress = document.createElement('div');
		progress.className = 'program-ts-progress';
		const playbackButton = createDirectPlayButton(playback, paused => {
			if (direct !== playback) return;
			stage.classList.toggle('is-direct-paused', paused);
			updatePlayOverlay();
			overlayUi?.show();
		}, () => {
			if (direct === playback && !playback.paused) focusPicture();
		});
		const back = document.createElement('button');
		back.type = 'button';
		setControlLabel(back, '15秒戻る', 'skip-back');
		const forward = document.createElement('button');
		forward.type = 'button';
		setControlLabel(forward, '15秒進む', 'skip-forward');
		const timeline = document.createElement('input');
		timeline.type = 'range';
		timeline.min = '0';
		timeline.step = '0.1';
		timeline.setAttribute('aria-label', '再生位置');
		const time = document.createElement('span');
		time.className = 'program-ts-time';
		const audio = document.createElement('select');
		audio.setAttribute('aria-label', '音声トラック');
		const channels = document.createElement('select');
		channels.setAttribute('aria-label', '音声チャンネル');
		for (const [value, label] of [['both', '両音声'], ['left', '左（主）'], ['right', '右（副）']]) {
			channels.add(new Option(label, value));
		}
		center.append(back, playbackButton, forward);
		progress.append(timeline, time);
		transport.append(...createDirectVolumeControls(playback, labelControl), audio, channels);
		directControls = [center, progress, transport];
		picture.append(center);
		controls.prepend(progress, transport);

		const updateTransport = () => {
			const duration = playback.duration;
			const seekable = Number.isFinite(duration);
			timeline.disabled = back.disabled = forward.disabled = !seekable;
			audio.disabled = !seekable && playback.currentTime > 0;
			timeline.max = seekable ? String(duration) : '0';
			if (!previewing) {
				timeline.value = String(playback.currentTime);
				timeline.setAttribute('aria-valuetext', formatPlaybackTime(playback.currentTime));
				time.textContent = formatPlaybackTime(playback.currentTime) +
					(seekable ? ' / ' + formatPlaybackTime(duration) : '');
			}
		};
		let previewing = false;
		timeline.addEventListener('input', () => {
			previewing = true;
			const preview = formatPlaybackTime(timeline.valueAsNumber);
			timeline.setAttribute('aria-valuetext', preview);
			time.textContent = preview + ' / ' + formatPlaybackTime(playback.duration);
		});
		timeline.addEventListener('change', () => {
			previewing = false;
			if (!moveTo(timeline.valueAsNumber)) updateTransport();
		});
		const cancelPreview = () => { previewing = false; updateTransport(); };
		timeline.addEventListener('pointercancel', cancelPreview);
		timeline.addEventListener('blur', cancelPreview);
		back.addEventListener('click', () => skip('backward'));
		forward.addEventListener('click', () => skip('forward'));
		audio.addEventListener('change', () => {
			playback.seek(playback.currentTime, Number(audio.value));
		});
		channels.addEventListener('change', () => { playback.channelMode = channels.value; });
		audio.hidden = channels.hidden = true;
		playback.addEventListener('audiotracks', () => {
			audio.replaceChildren(...playback.audioTracks.map(({pid, language, selected}, index) =>
				new Option(`音声 ${index + 1}${language ? ' (' + language + ')' : ''}`, String(pid), selected, selected)));
			audio.hidden = playback.audioTracks.length < 2;
		});
		playback.addEventListener('audiochannels', () => { channels.hidden = playback.audioChannels !== 2; });
		playback.addEventListener('durationchange', updateTransport);
		playback.addEventListener('timeupdate', () => {
			if (direct !== playback) return;
			updateTransport();
			saveDirectPosition();
		});
		playback.addEventListener('seeked', () => saveDirectPosition(true));
		playback.addEventListener('pause', () => {
			if (direct === playback) saveDirectPosition(true);
		});
		playback.addEventListener('resize', resize);
		playback.addEventListener('status', event => { status.textContent = event.detail; });
		playback.addEventListener('ended', () => {
			try { localStorage.removeItem(directPositionKey); } catch (_) {}
			ended();
		});
		playback.addEventListener('error', async event => {
			if (destroyed || direct !== playback) return;
			nativeStartSeconds = playback.currentTime || start;
			disposeDirect();
			try {
				await loadNative(url, '従来のプレイヤーで読み込み中…');
			} catch (error) {
				if (!destroyed) onError(error?.message ? error : event.detail.error);
			}
		});
		updateTransport();
		playback.load(url, start);
		playback.play().then(() => {
			if (direct === playback && !playback.paused) focusPicture();
		}, () => {});
	}

	async function loadNative(url, loadingText = '読み込み中…') {
		player = new Mpeg2TsPlayer(video, {
			mediaSource: 'auto', oversample: 2, recoveryInterval: 24,
			splitFieldSamples: true, chaseStatusUrl
		});
		try {
			captions.attach(video);
			setCaptionEnabled(captionsEnabled);
		} catch (error) {
			disposeMpegPlayer();
			throw error;
		}
		player.addEventListener('private_stream_1', feed);
		player.addEventListener('private_stream_2', feed);
		player.addEventListener('error', failed);
		if (chaseStatusUrl) player.addEventListener('chase', chaseState);
		status.textContent = loadingText;
		try {
			await player.load(url);
		} catch (error) {
			if (playerDestroyed || destroyed) return;
			throw error;
		}
		if (destroyed || playerDestroyed) return;
		await seekInitialPosition();
		if (destroyed || playerDestroyed) return;
		status.textContent = '';
		try {
			await video.play();
			if (!destroyed) focusPicture();
		} catch (_) {
			if (!destroyed) status.textContent = '動画の再生ボタンを押してください';
		}
	}

	if (chaseStatusUrl) video.addEventListener('timeupdate', rememberTime);
	video.addEventListener('ended', ended);
	video.addEventListener('error', mediaFailed);
	video.addEventListener('resize', resize);
	video.addEventListener('seeked', restoreSeekFocus);
	if (speedSelect) {
		speedSelect.addEventListener('change', applyPlaybackRate);
		video.addEventListener('loadedmetadata', applyPlaybackRate);
		video.addEventListener('ratechange', applyPlaybackRate);
		applyPlaybackRate();
	}
	picture.addEventListener('keydown', seekByArrow, { capture: true });
	video.addEventListener('pause', updatePlayOverlay);
	video.addEventListener('play', updatePlayOverlay);
	video.addEventListener('playing', updatePlayOverlay);
	playOverlay.addEventListener('click', playFromOverlay);
	compatButton.addEventListener('click', startCompatFromControl);
	document.addEventListener('fullscreenchange', fullscreenChanged);
	document.addEventListener('keydown', escape);
	window.addEventListener('pagehide', destroy);
	captionsButton.addEventListener('click', () => {
		setCaptionEnabled(!captionsEnabled);
		saveCaptionPreference(captionsEnabled);
	});
	fullscreenButton.addEventListener('click', async () => {
		await toggleStageFullscreen(stage, 'program-ts-expanded', () => !destroyed);
		fullscreenChanged();
	});

	retryButton.addEventListener('click', async () => {
		if (!requestedUrl || destroyed) return;
		retryButton.hidden = true;
		const targetTime = resumeTime;
		const restore = () => {
			if (destroyed || player.duration === null || video.readyState < 1) return;
			player.removeEventListener('seekable', restore);
			video.removeEventListener('loadedmetadata', restore);
			pendingRestore = null;
			if (!destroyed && targetTime > 0 && player.duration !== null) video.currentTime = Math.min(targetTime, player.duration);
		};
		if (pendingRestore) {
			player.removeEventListener('seekable', pendingRestore);
			video.removeEventListener('loadedmetadata', pendingRestore);
		}
		pendingRestore = restore;
		player.addEventListener('seekable', restore);
		video.addEventListener('loadedmetadata', restore);
		try {
			onStatus('');
			await player.load(requestedUrl);
			await video.play().catch(() => {});
		} catch (error) { failed({ detail: { error } }); }
	});
	if (independent) {
		overlayUi = mountRecordedOverlayUi({ stage, picture, controls, captionsButton, speedSelect,
			compatButton, fullscreenButton, status, retryButton, programInfo, onClose });
	}
	return {
		destroy,
		async loadCompat() {
			await startCompatPlayback(true);
		},
		async load(url) {
			requestedUrl = url;
			if (directRecordedId && !chaseStatusUrl) {
				let start = startSeconds;
				if (!(start > 0)) {
					try { start = Number(localStorage.getItem(directPositionKey)) || 0; } catch (_) {}
				}
				try {
					mountDirect(url, start);
					return;
				} catch (_) {
					disposeDirect();
					nativeStartSeconds = start;
					await loadNative(url, '従来のプレイヤーで読み込み中…');
					return;
				}
			}
			await loadNative(url);
		}
	};
}
