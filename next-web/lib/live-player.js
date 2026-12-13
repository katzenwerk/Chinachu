// Live playback: the shared player frame (player-shell.js) plus live engines and programme info.
import { choosePlaybackEngines, ENGINE_LOTSUMI, ENGINE_MPEG2TOH264, ENGINE_TRANSCODE, isTranscodeAvailable, telecineHintForCategory } from './player-device.js';
import { createPlaybackEngine, preparePlaybackEngine } from './engines/index.js';
import { loadPlaybackPreferences } from './playback-preferences.js';
import { createPlayerOverlay, createPlayerShell } from './player-shell.js';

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

const formatClock = value => {
	const date = new Date(value);
	return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
};
const hasValidTiming = program => Number.isFinite(program && program.start) &&
	Number.isFinite(program && program.end) && program.end > program.start &&
	Number.isFinite(new Date(program.start).getTime()) && Number.isFinite(new Date(program.end).getTime());
const sameProgram = (left, right) => {
	if (!left || !right) return left === right;
	if (left.id != null && right.id != null) return left.id === right.id;
	if (left.key != null && right.key != null) return left.key === right.key;
	return left.start === right.start && left.end === right.end;
};

/** Open a live stream above the page without navigating away from it. */
export function openLiveOverlay(channelId, { onClose, channelName, getCurrentProgram, apiBaseUrl, managedProgramInfo = false } = {}) {
	const apiBase = new URL(apiBaseUrl || './api/', document.baseURI);
	const apiUrl = path => new URL(path, apiBase);
	const url = apiUrl('channel/' + encodeURIComponent(channelId) + '/watch.m2ts').href;

	let destroyed = false;
	let engine = null;
	let engineClosing = null;
	let engineOrder = [];
	let tried = new Set();
	let generation = 0;
	let activeProgram = null;
	let progressTimer = null;
	let progressFrame = null;

	const host = createPlayerOverlay({ ariaLabel: 'ライブ視聴', onClose: () => close() });
	const shell = createPlayerShell(host.panel, {
		kind: 'live',
		programInfo: {
			channelName: channelName || channelId,
			logoUrl: apiUrl('channel/' + encodeURIComponent(channelId) + '/logo.png').href,
			badge: 'LIVE'
		},
		onClose: () => close()
	});
	const { captions, video } = shell;
	const { root: progress, start: startLabel, end: endLabel, bar: progressBar, fill: progressFill } = shell.liveProgress;
	const transcodeAvailable = isTranscodeAvailable(window.navigator);
	const setStatus = text => { if (!destroyed) shell.setStatus(text); };
	const failedText = error => 'ライブ映像を読み込めませんでした: ' + (error?.message || error);

	function releasePlayback() {
		const previous = engine;
		if (!previous) return engineClosing;
		engine = null;
		shell.attachEngine(null);
		engineClosing = previous.destroy() || null;
		return engineClosing;
	}

	function close() {
		if (destroyed) return;
		destroyed = true;
		if (progressTimer !== null) window.clearInterval(progressTimer);
		if (progressFrame !== null) window.cancelAnimationFrame(progressFrame);
		releasePlayback();
		shell.destroy();
		host.close();
		if (onClose) onClose();
	}

	const nextEngine = () => engineOrder.find(type => !tried.has(type)) || null;

	function createEngine(type) {
		switch (type) {
		case ENGINE_LOTSUMI: return createPlaybackEngine(type, { picture: shell.picture, captions, label: 'LIVE映像', live: true, telecineHint: telecineHintForCategory(activeProgram?.category) });
		case ENGINE_MPEG2TOH264: return createPlaybackEngine(type, { video, captions, live: true });
		default: return createPlaybackEngine(type, { video, live: true });
		}
	}

	function loadEngine(current) {
		if (current.type !== ENGINE_TRANSCODE) return current.load(url);
		const channel = 'channel/' + encodeURIComponent(channelId);
		return current.load({
			hlsUrl: apiUrl(channel + '/watch-hls.json?profile=compat').href,
			mp4Url: apiUrl(channel + '/watch.mp4?profile=compat').href
		});
	}

	/** LoTSumi falls back at any time; the others only before they have played. */
	function engineFailed(current, error, started) {
		if (destroyed || engine !== current) return;
		const fallback = nextEngine();
		if (fallback && (current.type === ENGINE_LOTSUMI || !started)) {
			void startEngine(fallback, true);
			return;
		}
		setStatus(failedText(error));
	}

	async function startEngine(type, fallback = false) {
		if (destroyed) return;
		const request = ++generation;
		tried.add(type);
		shell.setEngineChoices(engineOrder, type);
		const closing = releasePlayback();
		setStatus(fallback ? shell.engineLabel(type) + 'でライブ映像を接続しています…' : 'ライブ映像を接続しています…');
		await Promise.all([Promise.resolve(closing).catch(() => {}), preparePlaybackEngine(type)]);
		if (destroyed || request !== generation) return;
		let current;
		try {
			current = createEngine(type);
		} catch (error) {
			// Unsupported here (LoTSumi needs WebAssembly, workers, WebGL2 and Web Audio).
			if (nextEngine()) return startEngine(nextEngine(), true);
			setStatus(failedText(error));
			return;
		}
		engine = current;
		shell.attachEngine(current);
		let started = false;
		current.addEventListener('playing', () => { started = true; });
		current.addEventListener('status', event => { if (engine === current) setStatus(event.detail); });
		current.addEventListener('error', event => engineFailed(current, event.detail.error, started));
		try {
			const loaded = await loadEngine(current);
			if (!loaded || destroyed || engine !== current) return;
		} catch (error) {
			engineFailed(current, error, started);
			return;
		}
		if (current.type === ENGINE_MPEG2TOH264) setStatus('');
		try {
			await current.play();
		} catch (_) {
			if (engine === current) setStatus('再生ボタンを押してください');
		}
	}

	shell.onEngineChange(type => {
		if (destroyed || type === engine?.type) return;
		tried = new Set();
		void startEngine(type);
	});

	// Programme information and its progress bar.
	const updateProgress = now => {
		if (!hasValidTiming(activeProgram)) return;
		const percent = Math.max(0, Math.min(100, ((now - activeProgram.start) / (activeProgram.end - activeProgram.start)) * 100));
		progressFill.style.width = percent + '%';
		progressBar.setAttribute('aria-valuenow', String(Math.round(percent)));
	};
	const rebaseProgress = now => {
		if (progressFrame !== null) window.cancelAnimationFrame(progressFrame);
		progressFrame = null;
		progressFill.style.transition = 'none';
		if (!hasValidTiming(activeProgram)) {
			progressFill.style.width = '0%';
			progressBar.setAttribute('aria-valuenow', '0');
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
	const showProgram = program => {
		const emptyTitle = managedProgramInfo ? '番組情報なし' : '';
		const detail = program && (managedProgramInfo ?
			(program.detail || program.description) :
			(typeof program.detail === 'string' ? program.detail : '')) || '';
		shell.setProgramInfo({ title: program && (program.fullTitle || program.title) || emptyTitle, detail });
		if (hasValidTiming(program)) {
			startLabel.textContent = formatClock(program.start);
			endLabel.textContent = formatClock(program.end);
			progress.hidden = false;
		} else {
			startLabel.textContent = endLabel.textContent = '';
			progress.hidden = true;
		}
	};
	// The telecine hint follows the genre of the programme on air.
	const followProgramGenre = () => {
		if (engine?.type === ENGINE_LOTSUMI) engine.setTelecineHint(telecineHintForCategory(activeProgram?.category));
	};
	const setProgramInfo = (currentProgram, { now = Date.now(), rebaseProgress: shouldRebase = false } = {}) => {
		if (destroyed) return;
		activeProgram = currentProgram || null;
		followProgramGenre();
		showProgram(activeProgram);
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
		const changed = !sameProgram(activeProgram, currentProgram);
		if (changed) showProgram(currentProgram);
		activeProgram = currentProgram;
		if (changed) followProgramGenre();
		updateProgress(now);
	};
	if (managedProgramInfo) {
		setProgramInfo(null, { now: Date.now(), rebaseProgress: true });
	} else {
		refreshLegacyProgram(Date.now());
		progressTimer = window.setInterval(() => refreshLegacyProgram(Date.now()), 20000);
	}

	loadPlaybackPreferences().then(preferences => {
		engineOrder = choosePlaybackEngines({ kind: 'live', nav: window.navigator, preferences, transcode: transcodeAvailable });
		return startEngine(engineOrder[0]);
	}).catch(error => setStatus(failedText(error)));
	return {
		close,
		get player() { return engine; },
		overlay: host.overlay,
		stage: shell.stage,
		video,
		setCaptionEnabled: shell.setCaptionEnabled,
		setProgramInfo
	};
}
