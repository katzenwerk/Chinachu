// The one player frame shared by live, recorded and chase playback.
// It owns the controls and their layout; media comes from an engine (./engines),
// which the frame only reaches through the engine interface and its capabilities.
import { loadCaptionPreference, saveCaptionPreference } from './player-caption-preference.js';
import { createPlayerCaptions } from './player-captions.js';
import { setControlLabel } from './player-control-icons.js';
import { isStageFullscreen, setCaptionsButtonState, setFullscreenButtonState, toggleStageFullscreen } from './player-common.js';
import { isIPhoneOrIPad, ENGINE_TRANSCODE, PLAYBACK_ENGINE_LABELS } from './player-device.js';

const SEEK_SECONDS = 15;
const HIDE_DELAY = 2000;
const EXPANDED = 'is-expanded';
/** Portrait phones stack the header, picture and controls (styles/player.css); others overlay them. */
const STACKED_QUERY = '(orientation: portrait) and (max-width: 640px)';
const PLAYER_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' '];

let descriptionIds = 0;

export function formatPlaybackTime(seconds) {
	const whole = Math.max(0, Math.floor(seconds));
	const minutes = Math.floor(whole / 60);
	const rest = String(whole % 60).padStart(2, '0');
	return minutes < 60 ? `${minutes}:${rest}` :
		`${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${rest}`;
}

function element(tag, className) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	return node;
}

function iconButton(className, label, icon) {
	const button = element('button', className);
	button.type = 'button';
	setControlLabel(button, label, icon);
	return button;
}

function focusWithoutScroll(target) {
	try {
		target.focus({ preventScroll: true });
	} catch (_) {
		target.focus();
	}
}

// The bar has little room, so the long name is shortened there; its tooltip and the settings keep it whole.
const SHORT_ENGINE_LABELS = { [ENGINE_TRANSCODE]: 'トラスコ' };

/**
 * A dialog above the page that hosts one player. Escape, a click outside the
 * panel and leaving the page close it; arrow and space keys never reach the page.
 */
export function createPlayerOverlay({ ariaLabel, onClose }) {
	const overlay = element('div', 'player-overlay');
	overlay.tabIndex = -1;
	overlay.setAttribute('role', 'dialog');
	overlay.setAttribute('aria-modal', 'true');
	overlay.setAttribute('aria-label', ariaLabel);
	const panel = element('div', 'player-overlay-panel');
	overlay.append(panel);
	document.body.append(overlay);

	let closed = false;
	const keydown = event => {
		if (closed) return;
		if (event.key === 'Escape') {
			if (event.defaultPrevented || document.fullscreenElement || overlay.querySelector('.player-stage.' + EXPANDED)) return;
			event.preventDefault();
			event.stopPropagation();
			close();
			return;
		}
		// Keep schedule and list shortcuts on the page below from reacting.
		if (PLAYER_KEYS.includes(event.key) || event.key === 'Spacebar') event.stopPropagation();
	};
	const backdrop = event => {
		if (event.target === overlay) close();
	};
	function close() {
		if (closed) return;
		closed = true;
		overlay.removeEventListener('keydown', keydown);
		document.removeEventListener('keydown', keydown);
		overlay.removeEventListener('click', backdrop);
		window.removeEventListener('pagehide', close);
		overlay.remove();
		if (onClose) onClose();
	}
	overlay.addEventListener('keydown', keydown);
	document.addEventListener('keydown', keydown);
	overlay.addEventListener('click', backdrop);
	window.addEventListener('pagehide', close);
	focusWithoutScroll(overlay);
	return { overlay, panel, close, get closed() { return closed; } };
}

/**
 * Build the player frame into container.
 * kind: 'live' | 'recorded' | 'chase'. variant: 'overlay' (dialog) | 'inline' (inside a page).
 * viewing: what viewing() of the player before this one gave, to go on with the same settings.
 * Top: channel, badge, title and description, the live programme's mini gauge, and the close button.
 * Centre: 15 seconds back, play/pause, 15 seconds forward.
 * Bottom: status, the timeline (not for live, which cannot seek), then volume and
 * audio on the left and retry, captions, speed, playback engine and fullscreen on the right.
 */
export function createPlayerShell(container, { kind = 'recorded', variant = 'overlay', programInfo = {}, statusElement = null, onClose = null, viewing = null } = {}) {
	const live = kind === 'live';
	const stage = element('div', 'player-stage');
	stage.dataset.kind = kind;
	stage.dataset.variant = variant;
	const viewport = element('div', 'player-viewport');
	const picture = element('div', 'player-picture');
	picture.tabIndex = -1;
	const video = element('video');
	video.playsInline = true;
	video.controls = false;
	// Recorded players are created after a click: 'none' would leave MSE waiting
	// for sourceopen while the engine waits before calling play().
	video.preload = live ? 'none' : 'auto';
	// Fullscreen belongs to the stage so that the ARIB overlay stays visible.
	video.setAttribute('controlslist', 'nofullscreen');
	video.disablePictureInPicture = true;
	picture.append(video);

	const center = element('div', 'player-center');
	const backButton = iconButton('player-skip', '15秒戻る', 'skip-back');
	const playButton = iconButton('player-play', '再生', 'play');
	const forwardButton = iconButton('player-skip', '15秒進む', 'skip-forward');
	center.append(backButton, playButton, forwardButton);
	const seekFeedback = element('div', 'player-seek-feedback');
	seekFeedback.setAttribute('role', 'status');
	seekFeedback.setAttribute('aria-live', 'polite');
	seekFeedback.hidden = true;
	picture.append(center, seekFeedback);
	viewport.append(picture);

	// Top
	const header = element('div', 'player-header');
	const info = element('div', 'player-info');
	const channel = element('div', 'player-channel');
	const logo = element('img', 'player-channel-logo');
	logo.alt = '';
	logo.hidden = true;
	logo.addEventListener('error', () => { logo.hidden = true; });
	const channelName = element('strong', 'player-channel-name');
	const badge = element('span', 'player-badge');
	channel.append(logo, channelName, badge);
	const title = element('button', 'player-title');
	title.type = 'button';
	const description = element('div', 'player-description');
	description.id = 'player-description-' + (++descriptionIds);
	title.setAttribute('aria-controls', description.id);
	title.setAttribute('aria-expanded', 'false');
	info.append(channel, title);
	header.append(info);
	const closeButton = onClose ? iconButton('player-close', '閉じる', 'close') : null;
	if (closeButton) header.append(closeButton);

	// Bottom
	const bottom = element('div', 'player-bottom');
	const status = statusElement || element('span');
	status.classList.add('player-status');
	status.setAttribute('role', 'status');
	const progress = element('div', 'player-progress');
	const timeline = element('input', 'player-timeline');
	const time = element('span', 'player-time');
	const timelineHint = element('span', 'player-timeline-hint');
	timelineHint.setAttribute('aria-hidden', 'true');
	timelineHint.hidden = true;
	const hintImage = element('img', 'player-timeline-frame');
	hintImage.alt = '';
	hintImage.hidden = true;
	const hintLabel = element('span', 'player-timeline-label');
	const hintTime = element('span');
	timelineHint.append(hintImage, hintLabel, hintTime);
	const liveProgress = { root: progress, start: element('span', 'player-live-start'), end: element('span', 'player-live-end'),
		bar: element('div', 'player-live-bar'), fill: element('span', 'player-live-fill') };
	if (live) {
		liveProgress.bar.setAttribute('role', 'progressbar');
		liveProgress.bar.setAttribute('aria-label', '番組の進行状況');
		liveProgress.bar.setAttribute('aria-valuemin', '0');
		liveProgress.bar.setAttribute('aria-valuemax', '100');
		liveProgress.bar.append(liveProgress.fill);
		progress.append(liveProgress.start, liveProgress.bar, liveProgress.end);
		progress.hidden = true;
	} else {
		timeline.type = 'range';
		timeline.min = '0';
		timeline.step = '0.1';
		timeline.setAttribute('aria-label', '再生位置');
		progress.append(timeline, time, timelineHint);
	}
	// Live: a TV-style mini gauge (start ━━── end) in the header, so the bottom shows a bar only when it seeks.
	if (live) {
		progress.classList.add('player-live-progress');
		header.insertBefore(progress, closeButton);
	}
	// The description takes a row of its own under the title row, across the whole width.
	header.append(description);
	const bar = element('div', 'player-bar');
	const leftGroup = element('div', 'player-bar-group');
	const muteButton = iconButton('player-mute', 'ミュート', 'volume');
	muteButton.setAttribute('aria-pressed', 'false');
	const volume = element('input', 'player-volume');
	volume.type = 'range';
	volume.min = '0';
	volume.max = '1';
	volume.step = '0.01';
	volume.value = '1';
	// iPhone/iPad: volume belongs to the hardware buttons, as in other apps, so only mute is shown
	// (even with LoTSumi, whose Web Audio gain would work). Elsewhere a <video> volume that reads back
	// a value it never applies is treated as unsupported.
	const appleTouchDevice = isIPhoneOrIPad(navigator);
	const videoVolumeWorks = !appleTouchDevice && (() => {
		const probe = document.createElement('video');
		probe.volume = 0.5;
		return probe.volume === 0.5;
	})();
	volume.setAttribute('aria-label', '音量');
	const audioSelect = element('select', 'player-audio');
	audioSelect.setAttribute('aria-label', '音声トラック');
	audioSelect.hidden = true;
	const channelSelect = element('select', 'player-audio-channel');
	channelSelect.setAttribute('aria-label', '音声チャンネル');
	for (const [value, label] of [['both', '両音声'], ['left', '左（主）'], ['right', '右（副）']]) {
		channelSelect.add(new Option(label, value));
	}
	channelSelect.hidden = true;
	leftGroup.append(muteButton, volume, audioSelect, channelSelect);
	const rightGroup = element('div', 'player-bar-group');
	const retryButton = element('button', 'player-text-button');
	retryButton.type = 'button';
	retryButton.textContent = '再試行';
	retryButton.hidden = true;
	const captionsButton = iconButton('player-captions', '字幕を隠す', 'captions');
	const speedSelect = element('select', 'player-speed');
	speedSelect.setAttribute('aria-label', '再生速度');
	for (let step = 10; step <= 15; step++) {
		const value = (step / 10).toFixed(1);
		speedSelect.add(new Option(value + '×', value));
	}
	speedSelect.value = viewing?.speed || '1.0';
	speedSelect.hidden = true;
	// Lists the engines the player may use here (configured one first); the player switches on change.
	const engineSelect = element('select', 'player-engine');
	engineSelect.setAttribute('aria-label', '再生方式');
	engineSelect.hidden = true;
	const fullscreenButton = iconButton('player-fullscreen', '全画面', 'maximize');
	rightGroup.append(retryButton, captionsButton, speedSelect, engineSelect, fullscreenButton);
	bar.append(leftGroup, rightGroup);
	bottom.append(status, ...(live ? [] : [progress]), bar);

	const chrome = element('div', 'player-chrome');
	chrome.append(header, bottom);
	stage.append(viewport, chrome);
	container.append(stage);

	const captions = createPlayerCaptions(picture);
	const stacked = window.matchMedia(STACKED_QUERY);
	let engine = null;
	let engineListeners = [];
	let destroyed = false;
	let captionsEnabled = loadCaptionPreference();
	let volumeLevel = viewing?.volume ?? 1;
	let muted = viewing?.muted === true;
	let hideTimer = null;
	let feedbackTimer = null;
	let hovered = false;
	let pressed = false;
	let previewing = false;
	const disposers = [];
	const listen = (target, type, handler, options) => {
		target.addEventListener(type, handler, options);
		disposers.push(() => target.removeEventListener(type, handler, options));
	};

	// Visibility of the controls
	function show() {
		if (destroyed) return;
		window.clearTimeout(hideTimer);
		stage.classList.add('is-ui-visible');
		// Stacked layouts keep the header and bar on screen; only the centre buttons hide.
		hideTimer = window.setTimeout(() => {
			hideTimer = null;
			if (pressed || hovered || chrome.querySelector(':focus-visible') || center.querySelector(':focus-visible')) return;
			if (!engine || engine.paused) return;
			stage.classList.remove('is-ui-visible');
		}, HIDE_DELAY);
	}

	// Programme information
	const shownInfo = { channelName: '', logoUrl: '', badge: '', title: '', detail: '' };
	function setProgramInfo(next = {}) {
		Object.assign(shownInfo, next);
		if (logo.dataset.src !== (shownInfo.logoUrl || '')) {
			logo.dataset.src = shownInfo.logoUrl || '';
			logo.hidden = !shownInfo.logoUrl;
			if (shownInfo.logoUrl) logo.src = shownInfo.logoUrl;
			else logo.removeAttribute('src');
		}
		if (channelName.textContent !== shownInfo.channelName) channelName.textContent = shownInfo.channelName || '';
		if (badge.textContent !== shownInfo.badge) badge.textContent = shownInfo.badge || '';
		badge.dataset.badge = shownInfo.badge || '';
		if (title.textContent !== shownInfo.title) title.textContent = shownInfo.title || '';
		title.hidden = !shownInfo.title;
		if (description.textContent !== shownInfo.detail) description.textContent = shownInfo.detail || '';
		description.hidden = !shownInfo.detail;
	}
	setProgramInfo(programInfo);
	const toggleDescription = () => {
		const open = !header.classList.contains('is-description-open');
		header.classList.toggle('is-description-open', open);
		title.setAttribute('aria-expanded', String(open));
		show();
	};

	// Engine state
	function updatePlayState() {
		const paused = engine ? engine.paused : true;
		stage.classList.toggle('is-paused', paused);
		setControlLabel(playButton, paused ? '再生' : '一時停止', paused ? 'play' : 'pause');
	}
	// The thin slider style (styles/player.css) paints the played or set part from --fill.
	function paintRange(input) {
		const max = Number(input.max) || 0;
		input.style.setProperty('--fill', (max > 0 ? Math.min(100, (input.valueAsNumber / max) * 100) : 0) + '%');
	}
	function updateTime() {
		if (live || !engine) return;
		const duration = engine.duration;
		const seekable = engine.capabilities.seek && Number.isFinite(duration) && duration > 0;
		timeline.disabled = backButton.disabled = forwardButton.disabled = !seekable;
		timeline.max = seekable ? String(duration) : '0';
		// Room for the longest text from the start, so the timeline keeps its length as digits are added.
		const longest = seekable ? formatPlaybackTime(duration) : '';
		time.style.minWidth = longest ? `${longest.length * 2 + 3}ch` : '';
		if (previewing) return;
		const current = engine.currentTime || 0;
		timeline.value = String(current);
		timeline.setAttribute('aria-valuetext', formatPlaybackTime(current));
		time.textContent = formatPlaybackTime(current) + (seekable ? ' / ' + formatPlaybackTime(duration) : '');
		paintRange(timeline);
	}
	function updateAspect() {
		const aspect = engine?.aspect;
		if (aspect > 0) stage.style.setProperty('--player-aspect', String(aspect));
	}
	function updateVolume() {
		setControlLabel(muteButton, muted ? 'ミュート解除' : 'ミュート', muted ? 'muted' : 'volume');
		muteButton.setAttribute('aria-pressed', String(muted));
		volume.value = String(muted ? 0 : volumeLevel);
		paintRange(volume);
	}
	function updateAudio() {
		const tracks = engine && engine.capabilities.audioTracks ? engine.audioTracks : [];
		audioSelect.replaceChildren(...tracks.map(({ pid, language, selected }, index) =>
			new Option(`音声 ${index + 1}${language ? ' (' + language + ')' : ''}`, String(pid), selected, selected)));
		audioSelect.hidden = tracks.length < 2;
		audioSelect.disabled = Boolean(engine) && !Number.isFinite(engine.duration) && engine.currentTime > 0;
		channelSelect.hidden = !(engine && engine.capabilities.dualMono && engine.audioChannels === 2);
		if (engine && !channelSelect.hidden) channelSelect.value = engine.channelMode;
	}
	function setCaptionEnabled(enabled) {
		captionsEnabled = enabled;
		captions.setEnabled(enabled);
		setCaptionsButtonState(captionsButton, enabled);
	}

	/** Bind the controls to a new engine (or to none while switching). */
	function attachEngine(next) {
		for (const [type, handler] of engineListeners) engine?.removeEventListener(type, handler);
		engineListeners = [];
		engine = next;
		if (next) {
			const on = (type, handler) => {
				next.addEventListener(type, handler);
				engineListeners.push([type, handler]);
			};
			for (const type of ['play', 'pause', 'playing']) on(type, () => { updatePlayState(); show(); });
			for (const type of ['timeupdate', 'durationchange', 'seeked']) on(type, updateTime);
			on('resize', updateAspect);
			on('audiotracks', updateAudio);
			on('audiochannels', updateAudio);
			video.hidden = next.element !== video;
			next.setVolume(volumeLevel, muted);
			if (next.capabilities.rate) next.setPlaybackRate(Number(speedSelect.value));
		} else {
			video.hidden = false;
		}
		const capabilities = next?.capabilities || {};
		stage.dataset.engine = next ? next.type : '';
		backButton.hidden = forwardButton.hidden = !capabilities.seek;
		progress.hidden = live ? progress.hidden : !capabilities.seek;
		speedSelect.hidden = !capabilities.rate || kind === 'chase';
		captionsButton.hidden = Boolean(next) && !capabilities.captions;
		volume.hidden = appleTouchDevice || (Boolean(next) && next.element === video && !videoVolumeWorks);
		setCaptionEnabled(captionsEnabled);
		updatePlayState();
		updateTime();
		updateAspect();
		updateAudio();
		show();
	}

	// Actions
	// One click reaches both the centre button and the picture under it. Acting on it
	// twice would pause and at once play again, so each event toggles only once.
	let toggledBy = null;
	const togglePlay = event => {
		if (!engine) return;
		if (event) {
			if (event === toggledBy) return;
			toggledBy = event;
		}
		if (engine.paused) {
			Promise.resolve(engine.play()).then(() => {
				if (!destroyed && !engine?.paused) focusWithoutScroll(picture);
			}, () => {});
		} else {
			engine.pause();
		}
	};
	const showSeekFeedback = direction => {
		seekFeedback.textContent = direction === 'backward' ? '←15秒' : '15秒→';
		seekFeedback.hidden = false;
		window.clearTimeout(feedbackTimer);
		feedbackTimer = window.setTimeout(() => { seekFeedback.hidden = true; }, 900);
	};
	const skip = direction => {
		if (!engine?.capabilities.seek) return false;
		const before = engine.currentTime;
		if (!Number.isFinite(before)) return false;
		if (!engine.seek(before + (direction === 'backward' ? -SEEK_SECONDS : SEEK_SECONDS))) return false;
		if (engine.currentTime !== before) showSeekFeedback(direction);
		updateTime();
		return true;
	};
	const fullscreenChanged = () => {
		setFullscreenButtonState(fullscreenButton, isStageFullscreen(stage, EXPANDED));
		show();
	};
	const toggleFullscreen = async () => {
		await toggleStageFullscreen(stage, EXPANDED, () => !destroyed);
		fullscreenChanged();
	};
	const keydown = event => {
		if (event.key === 'Escape') {
			if (stage.classList.contains(EXPANDED) && !event.defaultPrevented) {
				event.preventDefault();
				event.stopPropagation();
				stage.classList.remove(EXPANDED);
				fullscreenChanged();
			}
			return;
		}
		// The timeline is a range input, but its own one-step arrows and ignored space are
		// of no use here: the player's skip and play/pause keys apply on it as elsewhere.
		// On the player's own selects left and right skip too, and never change the choice:
		// a right arrow on the engine select would otherwise switch engines.
		const barSelect = event.target.matches?.('select') && chrome.contains(event.target);
		const formControl = event.target !== timeline && !barSelect && event.target.closest?.('input, select, textarea');
		if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !formControl) {
			const skipped = !event.repeat && skip(event.key === 'ArrowLeft' ? 'backward' : 'forward');
			if (event.repeat || skipped || barSelect) event.preventDefault();
		} else if (event.key === ' ' && !formControl && !event.target.closest?.('button')) {
			event.preventDefault();
			togglePlay();
		}
		show();
	};
	const documentEscape = event => {
		if (event.key === 'Escape' && stage.classList.contains(EXPANDED) && !event.defaultPrevented) {
			event.preventDefault();
			stage.classList.remove(EXPANDED);
			fullscreenChanged();
		}
	};

	listen(playButton, 'click', togglePlay);
	listen(backButton, 'click', () => skip('backward'));
	listen(forwardButton, 'click', () => skip('forward'));
	listen(picture, 'click', event => {
		// A mouse click on the picture plays or pauses; a tap only shows the controls.
		// The path is taken at dispatch, so a button whose icon was just redrawn still counts.
		const onButton = event.composedPath().some(node => node instanceof HTMLButtonElement);
		if (onButton || event.pointerType === 'touch' || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
		togglePlay(event);
	});
	listen(picture, 'dblclick', event => {
		if (!event.target.closest('button')) void toggleFullscreen();
	});
	// The time under the pointer, or under the thumb while it is dragged.
	const TIMELINE_THUMB = 12;
	let timelineLabel = () => '';
	const showTimelineHint = seconds => {
		const max = Number(timeline.max);
		timelineHint.hidden = !(max > 0) || timeline.disabled;
		if (timelineHint.hidden) return;
		hintLabel.textContent = timelineLabel(seconds);
		hintTime.textContent = formatPlaybackTime(seconds);
		const track = timeline.getBoundingClientRect();
		const box = progress.getBoundingClientRect();
		const half = timelineHint.offsetWidth / 2;
		const at = track.left - box.left + TIMELINE_THUMB / 2 + seconds / max * (track.width - TIMELINE_THUMB);
		timelineHint.style.left = Math.max(half, Math.min(box.width - half, at)) + 'px';
	};
	// A picture of the scene, once the mouse rests: made by the server one at a time, and kept here while the player is open.
	const FRAME_STEP = 2;
	const FRAME_REST_MS = 200;
	const frames = new Map();
	let frameUrl = null;
	let frameTimer = null;
	let frameRequest = null;
	const stopFrame = () => {
		window.clearTimeout(frameTimer);
		frameRequest?.abort();
		frameRequest = null;
	};
	disposers.push(() => {
		stopFrame();
		for (const url of frames.values()) URL.revokeObjectURL(url);
		frames.clear();
	});
	const showTimelineFrame = seconds => {
		const at = Math.floor(seconds / FRAME_STEP) * FRAME_STEP;
		stopFrame();
		const show = url => {
			// Placed once the picture has its width, or it would stick out at the ends.
			hintImage.onload = () => showTimelineHint(seconds);
			hintImage.src = url;
			hintImage.hidden = false;
			showTimelineHint(seconds);
		};
		if (frames.has(at)) return show(frames.get(at));
		hintImage.onload = null;
		hintImage.hidden = true;
		showTimelineHint(seconds);
		frameTimer = window.setTimeout(async () => {
			const request = frameRequest = new AbortController();
			try {
				const response = await fetch(frameUrl(at), { cache: 'no-store', signal: request.signal });
				if (!response.ok) return;
				const url = URL.createObjectURL(await response.blob());
				if (destroyed) return URL.revokeObjectURL(url);
				frames.set(at, url);
				if (frameRequest === request) show(url);
			} catch (_) { /* The time alone is shown. */ }
		}, FRAME_REST_MS);
	};
	const hideTimelineHint = () => {
		stopFrame();
		hintImage.onload = null;
		hintImage.hidden = true;
		timelineHint.hidden = true;
	};
	listen(timeline, 'pointermove', event => {
		if (previewing || event.pointerType !== 'mouse') return;
		const track = timeline.getBoundingClientRect();
		const ratio = (event.clientX - track.left - TIMELINE_THUMB / 2) / (track.width - TIMELINE_THUMB);
		const seconds = Math.max(0, Math.min(1, ratio)) * Number(timeline.max);
		if (frameUrl && !timeline.disabled) showTimelineFrame(seconds);
		else showTimelineHint(seconds);
	});
	for (const type of ['pointerleave', 'pointerup', 'pointercancel', 'change', 'blur']) listen(timeline, type, hideTimelineHint);
	listen(timeline, 'input', () => {
		previewing = true;
		stopFrame();
		hintImage.onload = null;
		hintImage.hidden = true;
		showTimelineHint(timeline.valueAsNumber);
		const preview = formatPlaybackTime(timeline.valueAsNumber);
		timeline.setAttribute('aria-valuetext', preview);
		time.textContent = preview + ' / ' + formatPlaybackTime(engine?.duration || 0);
	});
	// After a drag the focus leaves the timeline, so no thumb or focus ring stays behind.
	let timelineDragged = false;
	listen(timeline, 'pointerdown', () => { timelineDragged = true; });
	listen(timeline, 'change', () => {
		previewing = false;
		if (!engine?.seek(timeline.valueAsNumber)) updateTime();
		if (timelineDragged) focusWithoutScroll(picture);
		timelineDragged = false;
	});
	for (const type of ['pointercancel', 'blur']) listen(timeline, type, () => { previewing = false; updateTime(); });
	listen(muteButton, 'click', () => {
		muted = !muted;
		engine?.setVolume(volumeLevel, muted);
		updateVolume();
	});
	listen(volume, 'input', () => {
		volumeLevel = volume.valueAsNumber;
		muted = false;
		engine?.setVolume(volumeLevel, muted);
		updateVolume();
	});
	for (const range of [timeline, volume]) listen(range, 'input', () => paintRange(range));
	listen(audioSelect, 'change', () => { engine?.selectAudioTrack(Number(audioSelect.value)); });
	listen(channelSelect, 'change', () => { if (engine) engine.channelMode = channelSelect.value; });
	listen(speedSelect, 'change', () => { if (engine?.capabilities.rate) engine.setPlaybackRate(Number(speedSelect.value)); });
	listen(captionsButton, 'click', () => {
		setCaptionEnabled(!captionsEnabled);
		saveCaptionPreference(captionsEnabled);
	});
	listen(fullscreenButton, 'click', toggleFullscreen);
	listen(title, 'click', toggleDescription);
	if (closeButton) listen(closeButton, 'click', () => onClose());
	listen(document, 'fullscreenchange', fullscreenChanged);
	listen(document, 'keydown', documentEscape);
	listen(stage, 'keydown', keydown);
	// A control used with the mouse or a tap hands the focus back to the picture. Left on a
	// select or slider, the arrow keys would change it instead of skipping, and a focused
	// select would keep the controls from hiding. A control reached with the keyboard keeps it.
	let pointerControl = null;
	const returnFocus = control => {
		if (!control || control !== pointerControl) return;
		pointerControl = null;
		if (!destroyed && document.activeElement === control) focusWithoutScroll(picture);
	};
	listen(stage, 'pointerdown', event => { pointerControl = event.target.closest?.('button, select, input') || null; });
	listen(stage, 'keydown', () => { pointerControl = null; }, true);
	// The path is taken at dispatch, so a button whose icon was just redrawn is still found.
	// Sliders count on click too, which comes even when the value did not change. A select
	// does not: its click opens the list, so it waits for the change.
	listen(stage, 'click', event => returnFocus(event.composedPath().find(node => node instanceof HTMLButtonElement || node instanceof HTMLInputElement)));
	listen(stage, 'change', event => returnFocus(event.target));
	for (const type of ['pointermove', 'pointerdown', 'focusin']) listen(stage, type, show);
	for (const part of [header, bottom, center]) {
		listen(part, 'pointerenter', event => { if (event.pointerType === 'mouse') { hovered = true; show(); } });
		listen(part, 'pointerleave', event => { if (event.pointerType === 'mouse') { hovered = false; show(); } });
		listen(part, 'pointerdown', () => { pressed = true; show(); });
	}
	const release = () => {
		if (!pressed) return;
		pressed = false;
		show();
	};
	listen(window, 'pointerup', release);
	listen(window, 'pointercancel', release);
	listen(stacked, 'change', show);

	updateVolume();
	attachEngine(null);
	if (viewing?.fullscreen) void toggleFullscreen();

	return {
		stage, picture, video, captions, status, retryButton, liveProgress,
		get engine() { return engine; },
		attachEngine,
		close: () => onClose?.(),
		setProgramInfo,
		setCaptionEnabled,
		/** url(seconds) gives a picture of that position, shown when the mouse rests on the timeline. */
		setTimelineFrames(url) { frameUrl = url; },
		/** label(seconds) names that position above the time, or gives ''. */
		setTimelineLabel(label) { timelineLabel = label; },
		setStatus(text) { status.textContent = text || ''; },
		/** Offer engines (in order) in the playback engine control and mark the selected one. */
		setEngineChoices(types, selected) {
			engineSelect.replaceChildren(...types.map(type => new Option(SHORT_ENGINE_LABELS[type] || PLAYBACK_ENGINE_LABELS[type] || type, type)));
			engineSelect.value = selected;
			engineSelect.title = '再生方式：' + (PLAYBACK_ENGINE_LABELS[selected] || selected);
			engineSelect.hidden = types.length < 2;
		},
		engineLabel: type => PLAYBACK_ENGINE_LABELS[type] || type,
		/** handler(type) runs when the viewer picks another engine. */
		onEngineChange(handler) { listen(engineSelect, 'change', () => handler(engineSelect.value)); },
		viewing: () => ({ volume: volumeLevel, muted, speed: speedSelect.value, fullscreen: isStageFullscreen(stage, EXPANDED) }),
		focusPicture() { focusWithoutScroll(picture); },
		show,
		destroy() {
			if (destroyed) return;
			destroyed = true;
			attachEngine(null);
			window.clearTimeout(hideTimer);
			window.clearTimeout(feedbackTimer);
			for (const dispose of disposers.splice(0)) dispose();
			captions.dispose();
			if (document.fullscreenElement === stage) document.exitFullscreen().catch(() => {});
			stage.remove();
		}
	};
}
