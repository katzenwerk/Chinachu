import { Mpeg2TsPlayer } from './mpeg2toh264/index.js';
import { DirectPlayback } from './ffmpeg-direct/playback.js';
import { createDirectPlayButton, createDirectVolumeControls } from './direct-playback-controls.js';
import { loadCaptionPreference, saveCaptionPreference } from './player-caption-preference.js';
import { createPlayerCaptions } from './player-captions.js';
import { isDesktopNonSafariEnvironment, isIPhoneOrIPad } from './player-device.js';
import { MOBILE_QUERY } from '../components/mobile-layout.js';
import { setControlLabel } from './player-control-icons.js';
import { closeCompatHlsSession, isStageFullscreen, openCompatHlsSession, setCaptionsButtonState, setFullscreenButtonState, supportsNativeHls as canPlayNativeHls, toggleStageFullscreen } from './player-common.js';

/** Open the shared live overlay for a schedule channel and resolve its programme from the latest schedule. */
export function openChannelLiveOverlay(channel, { onClose, getSchedule, apiBaseUrl } = {}) {
	return openLiveOverlay(channel.id, {
		channelName: channel.name,
		onClose,
		apiBaseUrl,
		getCurrentProgram: now => {
			const schedule = typeof getSchedule === 'function' ? getSchedule() : [];
			const currentChannel = (schedule || []).find(item => item.id === channel.id);
			return currentChannel && (currentChannel.programs || []).find(program => program.start <= now && now < program.end) || null;
		}
	});
}

/** Open a live stream above the schedule without navigating away from it. */
export function openLiveOverlay(channelId, { onClose, channelName, getCurrentProgram, apiBaseUrl, managedProgramInfo = false } = {}) {
	const apiBase = new URL(apiBaseUrl || './api/', document.baseURI);
	const apiUrl = path => new URL(path, apiBase);
	const overlay = document.createElement('div');
	overlay.className = 'program-live-overlay';
	overlay.tabIndex = -1;
	overlay.setAttribute('role', 'dialog');
	overlay.setAttribute('aria-modal', 'true');
	overlay.setAttribute('aria-label', 'ライブ視聴');
	const panel = document.createElement('div');
	panel.className = 'program-live-panel program-live-overlay-panel';
	const heading = document.createElement('div');
	heading.className = 'program-live-header';
	const headingContent = document.createElement('div');
	headingContent.className = 'program-live-header-content';
	const programMeta = document.createElement('div');
	programMeta.className = 'program-live-meta';
	headingContent.append(programMeta);
	heading.append(headingContent);
	const channelLine = document.createElement('div');
	channelLine.className = 'program-live-channel';
	const logo = document.createElement('img');
	logo.className = 'program-live-channel-logo';
	logo.alt = '';
	logo.onerror = () => { logo.hidden = true; };
	logo.src = apiUrl('channel/' + encodeURIComponent(channelId) + '/logo.png').href;
	const channelLabel = document.createElement('strong');
	channelLabel.className = 'program-live-channel-name';
	channelLabel.textContent = channelName || channelId;
	const liveLabel = document.createElement('span');
	liveLabel.className = 'program-live-label';
	liveLabel.textContent = 'LIVE';
	channelLine.append(logo, channelLabel, liveLabel);
	programMeta.append(channelLine);
	const programLabel = document.createElement('button');
	programLabel.type = 'button';
	programLabel.className = 'program-live-program';
	programLabel.setAttribute('aria-expanded', 'false');
	programLabel.setAttribute('aria-controls', 'program-live-description');
	programLabel.style.display = 'none';
	programMeta.append(programLabel);
	const description = document.createElement('div');
	description.className = 'program-live-description';
	description.id = 'program-live-description';
	description.style.display = 'none';
	programMeta.append(description);
	let activeProgram = null;
	let progress = null;
	let progressFill = null;
	let progressTimer = null;
	let progressFrame = null;
	const timeColumn = document.createElement('div');
	timeColumn.className = 'program-live-time';
	timeColumn.style.display = 'none';
	const startLabel = document.createElement('span');
	startLabel.className = 'program-live-time-start';
	const endLabel = document.createElement('span');
	endLabel.className = 'program-live-time-end';
	const formatTime = value => {
		const date = new Date(value);
		return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
	};
	progress = document.createElement('div');
	progress.className = 'program-live-progress';
	progress.setAttribute('role', 'progressbar');
	progress.setAttribute('aria-label', '番組の進行状況');
	progress.setAttribute('aria-valuemin', '0');
	progress.setAttribute('aria-valuemax', '100');
	progressFill = document.createElement('span');
	progressFill.className = 'program-live-progress-fill';
	progress.append(progressFill);
	timeColumn.append(startLabel, progress, endLabel);
	const stage = document.createElement('div');
	stage.className = 'program-live-stage';
	const picture = document.createElement('div');
	picture.className = 'program-live-picture';
	const video = document.createElement('video');
	video.controls = true;
	video.playsInline = true;
	video.preload = 'none';
	video.setAttribute('controlslist', 'nofullscreen');
	picture.append(video);
	const viewport = document.createElement('div');
	viewport.className = 'program-player-viewport';
	viewport.append(picture);
	stage.append(viewport);
	const controls = document.createElement('div');
	controls.className = 'program-live-controls';
	const captionsButton = document.createElement('button');
	captionsButton.type = 'button';
	setControlLabel(captionsButton, '字幕を隠す', 'captions');
	captionsButton.setAttribute('aria-pressed', 'true');
	const fullscreenButton = document.createElement('button');
	fullscreenButton.type = 'button';
	setControlLabel(fullscreenButton, '全画面', 'maximize');
	const compatButton = document.createElement('button');
	compatButton.type = 'button';
	setControlLabel(compatButton, 'FFmpeg互換再生', 'film');
	const preferDirect = isIPhoneOrIPad(window.navigator);
	const desktopNonSafari = !preferDirect && isDesktopNonSafariEnvironment(window.navigator);
	compatButton.hidden = desktopNonSafari;
	const closeButton = document.createElement('button');
	closeButton.type = 'button';
	setControlLabel(closeButton, '閉じる', 'close');
	const status = document.createElement('span');
	status.className = 'program-live-status';
	status.setAttribute('role', 'status');
	const buttonGroup = document.createElement('div');
	buttonGroup.className = 'program-live-button-group';
	buttonGroup.append(captionsButton, fullscreenButton, closeButton, compatButton);
	controls.append(buttonGroup);
	controls.append(timeColumn);
	controls.append(status);
	const chrome = document.createElement('div');
	chrome.className = 'program-live-chrome';
	chrome.append(heading, controls);
	panel.append(stage);
	overlay.append(panel);
	document.body.append(overlay);

	let player = null;
	let direct = null;
	let directClosing = null;
	let directControls = [];
	let destroyed = false;
	let playbackMode = 'mpeg2toh264';
	let hlsCloseUrl = null;
	let captionsEnabled = loadCaptionPreference();
	const mouseUi = window.matchMedia('(hover: hover) and (pointer: fine)');
	const desktopUi = window.matchMedia('(min-width:641px) and (hover: hover) and (pointer: fine)');
	const mobileUi = window.matchMedia(MOBILE_QUERY);
	const narrowUi = window.matchMedia('(max-width:640px)');
	const touchUi = window.matchMedia('(pointer: coarse)');
	const portraitUi = window.matchMedia('(orientation: portrait)');
	const isPhone = () => mobileUi.matches && touchUi.matches;
	const isCompactPortrait = () => portraitUi.matches && narrowUi.matches;
	let chromeTimer = null;
	let descriptionPinned = false, controlsHovered = false, controlsPressed = false;
	const showChrome = () => {
		window.clearTimeout(chromeTimer);
		stage.classList.add('is-ui-visible');
		if (isCompactPortrait() && !direct) return;
		chromeTimer = window.setTimeout(() => {
			chromeTimer = null;
			const focused = isPhone() ? controls.querySelector(':focus-visible') : mouseUi.matches ? chrome.querySelector(':focus-visible') : chrome.contains(document.activeElement);
			if (controlsPressed) return;
			const pinned = !isPhone() && !desktopUi.matches && descriptionPinned;
			if (!isCompactPortrait() && (pinned || controlsHovered || focused)) return;
			stage.classList.remove('is-ui-visible');
		}, 3000);
	};
	const updateDescription = () => {
		const expanded = !isPhone() && !isCompactPortrait() && (desktopUi.matches || descriptionPinned);
		chrome.classList.toggle('is-description-open', expanded);
		programLabel.disabled = desktopUi.matches || isCompactPortrait() || isPhone();
		if (desktopUi.matches || isCompactPortrait() || isPhone()) {
			programLabel.removeAttribute('aria-expanded');
			programLabel.removeAttribute('aria-controls');
		} else {
			programLabel.setAttribute('aria-expanded', String(expanded));
			programLabel.setAttribute('aria-controls', description.id);
		}
		showChrome();
	};
	const toggleDescription = event => {
		if (isPhone() || isCompactPortrait() || desktopUi.matches || event.pointerType === 'mouse') return;
		descriptionPinned = !descriptionPinned;
		updateDescription();
	};
	const syncLayout = () => {
		stage.classList.toggle('is-touch-live', isPhone());
		stage.classList.toggle('is-portrait-live', isCompactPortrait());
		if (isCompactPortrait()) stage.append(chrome); else picture.append(chrome);
		buttonGroup.replaceChildren(...(isPhone() ? [captionsButton, compatButton, fullscreenButton, closeButton] : [captionsButton, fullscreenButton, closeButton, compatButton]));
		controlsHovered = false;
		controlsPressed = false;
		updateDescription();
	};
	const pressControls = event => {
		if (!isPhone() && event.currentTarget === controls) return;
		controlsPressed = true;
		showChrome();
	};
	const releaseControls = () => {
		if (!controlsPressed) return;
		controlsPressed = false;
		showChrome();
	};
	const enterControls = event => {
		if (isPhone() || event.pointerType !== 'mouse') return;
		if (mouseUi.matches ? event.currentTarget === controls : event.currentTarget !== controls) return;
		controlsHovered = true;
		showChrome();
	};
	const leaveControls = event => {
		if (isPhone() || event.pointerType !== 'mouse') return;
		if (mouseUi.matches ? event.currentTarget === controls : event.currentTarget !== controls) return;
		controlsHovered = false;
		showChrome();
	};
	const captions = createPlayerCaptions(picture);
	const { feed } = captions;
	const failed = event => {
		if (!destroyed) status.textContent = 'ライブ映像を読み込めませんでした: ' + event.detail.error.message;
	};
	const nativeMediaFailed = () => {
		if (!destroyed && playbackMode === 'ffmpeg') {
			closeHlsSession();
			status.textContent = 'FFmpeg互換映像を再生できませんでした';
		}
	};
	const fullscreenChanged = () => {
		setFullscreenButtonState(fullscreenButton, isStageFullscreen(stage, 'program-live-expanded'));
		showChrome();
	};
	const keydown = event => {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			close();
			return;
		}
		if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' ', 'Space'].includes(event.key)) {
			// Let native video controls handle the key first, but keep it from
			// reaching schedule/table.js on the window.
			if (event.currentTarget === document || event.target === overlay) event.preventDefault();
			event.stopPropagation();
		}
	};
	const setCaptionEnabled = enabled => {
		captionsEnabled = enabled;
		captions.setEnabled(enabled);
		setCaptionsButtonState(captionsButton, enabled);
	};
	const closeHlsSession = () => {
		if (!hlsCloseUrl) return;
		const target = hlsCloseUrl;
		hlsCloseUrl = null;
		closeCompatHlsSession(target);
	};
	function releasePlayback() {
		captions.dispose();
		if (player) {
			player.removeEventListener('private_stream_1', feed);
			player.removeEventListener('private_stream_2', feed);
			player.removeEventListener('error', failed);
			player.destroy();
			player = null;
		}
		if (direct) {
			const previous = direct;
			direct = null;
			directClosing = previous.destroy();
			previous.canvas.remove();
			for (const control of directControls.splice(0)) control.remove();
			stage.classList.remove('program-live-direct', 'is-direct-paused');
			stage.style.removeProperty('--program-live-aspect');
			video.hidden = false;
			if (!destroyed) syncLayout();
		}
		return directClosing;
	}

	function close() {
		if (destroyed) return;
		destroyed = true;
		window.clearTimeout(chromeTimer);
		closeHlsSession();
		if (progressTimer !== null) {
			window.clearInterval(progressTimer);
			progressTimer = null;
		}
		if (progressFrame !== null) {
			window.cancelAnimationFrame(progressFrame);
			progressFrame = null;
		}
		video.removeEventListener('error', nativeMediaFailed);
		document.removeEventListener('fullscreenchange', fullscreenChanged);
		document.removeEventListener('keydown', keydown);
		overlay.removeEventListener('keydown', keydown);
		window.removeEventListener('pagehide', close);
		captionsButton.removeEventListener('click', toggleCaptions);
		fullscreenButton.removeEventListener('click', toggleFullscreen);
		compatButton.removeEventListener('click', startCompatPlayback);
		closeButton.removeEventListener('click', close);
		stage.removeEventListener('pointermove', showChrome);
		stage.removeEventListener('pointerdown', showChrome);
		stage.removeEventListener('keydown', showChrome);
		chrome.removeEventListener('focusin', showChrome);
		chrome.removeEventListener('focusout', showChrome);
		programLabel.removeEventListener('click', toggleDescription);
		desktopUi.removeEventListener('change', updateDescription);
		for (const media of [mobileUi, touchUi, portraitUi, narrowUi]) media.removeEventListener('change', syncLayout);
		controls.removeEventListener('pointerdown', pressControls);
		window.removeEventListener('pointerup', releaseControls);
		window.removeEventListener('pointercancel', releaseControls);
		for (const target of [controls, ...buttonGroup.children]) {
			target.removeEventListener('pointerenter', enterControls);
			target.removeEventListener('pointerleave', leaveControls);
		}
		releasePlayback();
		if (document.fullscreenElement === stage) document.exitFullscreen().catch(() => {});
		stage.classList.remove('program-live-expanded');
		overlay.remove();
		if (onClose) onClose();
	}
	async function startCompatPlayback() {
		if (destroyed || playbackMode === 'ffmpeg' || desktopNonSafari) return;
		playbackMode = 'ffmpeg';
		const closing = releasePlayback();
		video.addEventListener('error', nativeMediaFailed);
		compatButton.disabled = true;
		setControlLabel(compatButton, 'FFmpeg互換再生中', 'film');
		const supportsNativeHls = canPlayNativeHls(video);
		status.textContent = supportsNativeHls ?
			'FFmpeg互換HLSを準備中…（ARIB字幕・文字スーパーなし）' :
			'FFmpeg互換再生中（ARIB字幕・文字スーパーなし）';
		if (closing) await closing;
		if (destroyed) return;
		if (supportsNativeHls && typeof window.fetch === 'function') {
			try {
				const { playlistUrl, closeUrl } = await openCompatHlsSession(
					apiUrl('channel/' + encodeURIComponent(channelId) + '/watch-hls.json?profile=compat'));
				if (destroyed || playbackMode !== 'ffmpeg') {
					closeCompatHlsSession(closeUrl);
					return;
				}
				hlsCloseUrl = closeUrl;
				video.src = playlistUrl;
				status.textContent = 'FFmpeg互換HLS再生中（ARIB字幕・文字スーパーなし）';
			} catch (error) {
				if (!destroyed) status.textContent = 'FFmpeg互換HLSを開始できませんでした: ' + error.message;
				return;
			}
		} else {
			video.src = apiUrl('channel/' + encodeURIComponent(channelId) + '/watch.mp4?profile=compat').href;
		}
		video.play().catch(() => {
			if (!destroyed) status.textContent = 'FFmpeg互換映像の再生ボタンを押してください';
		});
	}
	function toggleCaptions() {
		setCaptionEnabled(!captionsEnabled);
		saveCaptionPreference(captionsEnabled);
	}
	async function toggleFullscreen() {
		await toggleStageFullscreen(stage, 'program-live-expanded', () => !destroyed);
		fullscreenChanged();
	}
	overlay.addEventListener('keydown', keydown);
	window.addEventListener('pagehide', close);
	document.addEventListener('keydown', keydown);
	document.addEventListener('fullscreenchange', fullscreenChanged);
	captionsButton.addEventListener('click', toggleCaptions);
	fullscreenButton.addEventListener('click', toggleFullscreen);
	compatButton.addEventListener('click', startCompatPlayback);
	closeButton.addEventListener('click', close);
	stage.addEventListener('pointermove', showChrome);
	stage.addEventListener('pointerdown', showChrome);
	stage.addEventListener('keydown', showChrome);
	chrome.addEventListener('focusin', showChrome);
	chrome.addEventListener('focusout', showChrome);
	programLabel.addEventListener('click', toggleDescription);
	desktopUi.addEventListener('change', updateDescription);
	for (const media of [mobileUi, touchUi, portraitUi, narrowUi]) media.addEventListener('change', syncLayout);
	controls.addEventListener('pointerdown', pressControls);
	window.addEventListener('pointerup', releaseControls);
	window.addEventListener('pointercancel', releaseControls);
	for (const target of [controls, ...buttonGroup.children]) {
		target.addEventListener('pointerenter', enterControls);
		target.addEventListener('pointerleave', leaveControls);
	}
	const hasValidTiming = program => Number.isFinite(program && program.start) &&
		Number.isFinite(program && program.end) && program.end > program.start &&
		Number.isFinite(new Date(program.start).getTime()) && Number.isFinite(new Date(program.end).getTime());
	const programValue = (program, key) => program && program[key] != null ? program[key] : null;
	const setDisplayed = (element, displayed) => {
		const value = displayed ? '' : 'none';
		if (element.style.display !== value) element.style.display = value;
	};
	const sameProgram = (left, right) => {
		if (!left || !right) return left === right;
		if (left.id != null && right.id != null) return left.id === right.id;
		if (left.key != null && right.key != null) return left.key === right.key;
		return left.start === right.start && left.end === right.end;
	};
	const updateProgress = now => {
		if (!hasValidTiming(activeProgram)) return;
		const percent = Math.max(0, Math.min(100, ((now - activeProgram.start) / (activeProgram.end - activeProgram.start)) * 100));
		progressFill.style.width = percent + '%';
		progress.setAttribute('aria-valuenow', String(Math.round(percent)));
	};
	const rebaseProgress = now => {
		if (progressFrame !== null) window.cancelAnimationFrame(progressFrame);
		progressFrame = null;
		progressFill.style.transition = 'none';
		if (!hasValidTiming(activeProgram)) {
			progressFill.style.width = '0%';
			progress.setAttribute('aria-valuenow', '0');
			return;
		}
		updateProgress(now);
		if (now >= activeProgram.end) return;
		// Force the current width to be committed before the linear remainder begins.
		progressFill.getBoundingClientRect();
		progressFrame = window.requestAnimationFrame(() => {
			progressFrame = null;
			if (destroyed || !hasValidTiming(activeProgram)) return;
			progressFill.style.transition = 'width ' + Math.max(0, activeProgram.end - now) + 'ms linear';
			progressFill.style.width = '100%';
		});
	};
	const setProgramInfo = (currentProgram, { now = Date.now(), rebaseProgress: shouldRebase = false } = {}) => {
		const previousProgram = activeProgram;
		activeProgram = currentProgram || null;
		const emptyTitle = managedProgramInfo ? '番組情報なし' : '';
		const previousTitle = previousProgram && (previousProgram.fullTitle || previousProgram.title) || emptyTitle;
		const title = activeProgram && (activeProgram.fullTitle || activeProgram.title) || emptyTitle;
		if (programLabel.textContent !== title || previousTitle !== title) programLabel.textContent = title;
		setDisplayed(programLabel, Boolean(title));
		const detailFor = program => program && (managedProgramInfo ?
			(program.detail || program.description) :
			(typeof program.detail === 'string' ? program.detail : '')) || '';
		const previousDetail = detailFor(previousProgram);
		const detail = detailFor(activeProgram);
		if (description.textContent !== detail || previousDetail !== detail) description.textContent = detail;
		setDisplayed(description, Boolean(detail));
		if (hasValidTiming(activeProgram)) {
			const start = formatTime(activeProgram.start);
			const end = formatTime(activeProgram.end);
			if (startLabel.textContent !== start || programValue(previousProgram, 'start') !== activeProgram.start) startLabel.textContent = start;
			if (endLabel.textContent !== end || programValue(previousProgram, 'end') !== activeProgram.end) endLabel.textContent = end;
			setDisplayed(timeColumn, true);
		} else {
			startLabel.textContent = '';
			endLabel.textContent = '';
			setDisplayed(timeColumn, false);
		}
		if (managedProgramInfo && shouldRebase) rebaseProgress(now);
		else updateProgress(now);
	};
	const refreshLegacyProgram = now => {
		let currentProgram = null;
		try {
			if (typeof getCurrentProgram === 'function') currentProgram = getCurrentProgram(now) || null;
		} catch (_) {
			// Schedule data may be briefly unavailable while it is being refreshed.
		}
		if (!sameProgram(activeProgram, currentProgram)) {
			activeProgram = currentProgram;
			const title = currentProgram && (currentProgram.fullTitle || currentProgram.title);
			programLabel.textContent = title || '';
			programLabel.style.display = title ? '' : 'none';
			const detail = currentProgram && typeof currentProgram.detail === 'string' ? currentProgram.detail : '';
			description.textContent = detail;
			description.style.display = detail ? '' : 'none';
			if (hasValidTiming(currentProgram)) {
				startLabel.textContent = formatTime(currentProgram.start);
				endLabel.textContent = formatTime(currentProgram.end);
				timeColumn.style.display = '';
			} else {
				timeColumn.style.display = 'none';
			}
		} else {
			activeProgram = currentProgram;
		}
		updateProgress(now);
	};
	if (managedProgramInfo) {
		setProgramInfo(null, { now: Date.now(), rebaseProgress: true });
	} else {
		refreshLegacyProgram(Date.now());
		progressTimer = window.setInterval(() => refreshLegacyProgram(Date.now()), 20000);
	}
	try {
		overlay.focus({ preventScroll: true });
	} catch (_) {
		overlay.focus();
	}

	const url = apiUrl('channel/' + encodeURIComponent(channelId) + '/watch.m2ts').href;
	function loadNative(loadingText = 'ライブ映像を接続しています…') {
		playbackMode = 'mpeg2toh264';
		player = new Mpeg2TsPlayer(video, {
			mediaSource: 'auto', oversample: 2, recoveryInterval: 24,
			splitFieldSamples: true
		});
		captions.attach(video);
		setCaptionEnabled(captionsEnabled);
		player.addEventListener('private_stream_1', feed);
		player.addEventListener('private_stream_2', feed);
		player.addEventListener('error', failed);
		status.textContent = loadingText;
		Promise.resolve(player.load(url)).then(() => {
			if (destroyed || playbackMode !== 'mpeg2toh264') return;
			status.textContent = '';
			return video.play().catch(() => {
				if (!destroyed && playbackMode === 'mpeg2toh264') status.textContent = '再生ボタンを押してください';
			});
		}).catch(error => {
			if (!destroyed && playbackMode === 'mpeg2toh264') status.textContent = 'ライブ映像を読み込めませんでした: ' + error.message;
		});
	}

	async function switchToNative(playback) {
		if (destroyed || direct !== playback) return;
		playbackMode = 'mpeg2toh264';
		const closing = releasePlayback();
		const loadingText = '従来のプレイヤーでライブ映像を接続しています…';
		status.textContent = loadingText;
		try {
			if (closing) await closing;
			if (!destroyed && playbackMode === 'mpeg2toh264') loadNative(loadingText);
		} catch (error) {
			releasePlayback();
			status.textContent = 'ライブ映像を読み込めませんでした: ' + error.message;
		}
	}

	function loadDirect() {
		const canvas = document.createElement('canvas');
		canvas.className = 'program-ts-canvas';
		canvas.setAttribute('aria-label', 'LIVE映像');
		const playback = new DirectPlayback(canvas);
		direct = playback;
		playbackMode = 'direct';
		picture.prepend(canvas);
		video.hidden = true;
		stage.classList.add('program-live-direct');
		captions.attachDirect(playback);
		setCaptionEnabled(captionsEnabled);
		const center = document.createElement('div');
		center.className = 'program-player-center';
		center.append(createDirectPlayButton(playback, paused => {
			if (direct !== playback) return;
			stage.classList.toggle('is-direct-paused', paused);
			showChrome();
		}));
		center.addEventListener('focusin', showChrome);
		center.addEventListener('focusout', showChrome);
		center.addEventListener('pointerdown', pressControls);
		picture.append(center);
		const sound = document.createElement('div');
		sound.className = 'program-ts-transport';
		sound.append(...createDirectVolumeControls(playback));
		buttonGroup.after(sound);
		directControls = [center, sound];
		playback.addEventListener('resize', () => {
			stage.style.setProperty('--program-live-aspect', String(playback.aspect));
		});
		playback.addEventListener('status', event => { status.textContent = event.detail; });
		playback.addEventListener('error', () => { void switchToNative(playback); });
		status.textContent = 'ライブ映像を接続しています…';
		playback.loadLive(url);
		playback.play().catch(() => {
			if (!destroyed && direct === playback) status.textContent = '再生ボタンを押してください';
		});
	}

	try {
		syncLayout();
		if (preferDirect) {
			try { loadDirect(); }
			catch (_) {
				releasePlayback();
				loadNative('従来のプレイヤーでライブ映像を接続しています…');
			}
		} else loadNative();
	} catch (error) {
		close();
		throw error;
	}
	return { close, get player() { return direct || player; }, overlay, stage, video, setCaptionEnabled, setProgramInfo };
}
