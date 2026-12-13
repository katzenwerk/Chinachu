// Library MP4 playback: the shared player frame with the browser's own decoder.
// MP4 needs no LoTSumi or mpeg2toh264. When the browser cannot play the file's
// format, the server transcode (the same as for recordings) takes over.
import { createPlayerOverlay, createPlayerShell } from './player-shell.js';
import { setControlLabel } from './player-control-icons.js';
import { VideoEngine } from './engines/video-engine.js';
import { TranscodeEngine } from './engines/transcode-engine.js';
import { ENGINE_DIRECT, ENGINE_TRANSCODE } from './player-device.js';
import { loadPlaybackPreferences } from './playback-preferences.js';

export { ENGINE_DIRECT };

export class DirectMp4Engine extends VideoEngine {
	constructor(video) {
		super(ENGINE_DIRECT, video, { seek: true, rate: true });
		this.listen(video, 'playing', () => this.emit('status', ''));
	}

	async load(url, { startSeconds = 0 } = {}) {
		const video = this.video;
		this.emit('status', '読み込み中…');
		if (startSeconds > 0) {
			video.addEventListener('loadedmetadata', () => {
				if (!this.destroyed && Number.isFinite(video.duration) && startSeconds < video.duration - 5) video.currentTime = startSeconds;
			}, { once: true });
		}
		video.src = new URL(url, document.baseURI).href;
		video.load();
		return true;
	}

	destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		this.releaseListeners();
		this.video.pause();
		this.video.removeAttribute('src');
		this.video.load();
	}
}

export function libraryChaptersUrl(id) {
	return '/api/library/' + encodeURIComponent(id) + '/chapters.json';
}

const CHAPTER_KINDS = { opening: 'OP', ending: 'ED' };

/** The chapter containing time, or -1. */
export function chapterAt(chapters, time) {
	return chapters.findIndex(chapter => time >= chapter.start && time < chapter.end);
}

/** Start of the next or previous chapter. Going back near a chapter's start goes to the one before. */
export function chapterJump(chapters, time, direction) {
	if (!chapters.length) return null;
	if (direction > 0) return chapters.find(chapter => chapter.start > time + 0.5)?.start ?? null;
	const current = chapterAt(chapters, time);
	if (current === -1) return chapters.filter(chapter => chapter.start < time).at(-1)?.start ?? 0;
	return time - chapters[current].start > 3 ? chapters[current].start : chapters[Math.max(0, current - 1)].start;
}

export const FALLBACK_SKIP_SECONDS = 90;

// Chapter marks on the timeline, chapter buttons in the bar and a skip button
// over the picture while an opening or ending plays. Without an identified
// opening or ending, a 90 second skip stands in for it. Built around the shared
// frame without changing it.
function attachChapters(shell, engine, chapters) {
	const disposers = [];
	const named = chapters.some(chapter => chapter.kind);
	const barButton = (label, icon) => {
		const element = document.createElement('button');
		element.type = 'button';
		element.className = 'player-chapter-button';
		setControlLabel(element, label, icon);
		shell.retryButton.before(element);
		disposers.push(() => element.remove());
		return element;
	};
	const seek = target => { if (target !== null) engine.seek(target); };

	if (chapters.length > 1) {
		const progress = shell.liveProgress.root;
		const timeline = progress.querySelector('.player-timeline');
		const marks = document.createElement('div');
		marks.className = 'player-chapter-marks';
		marks.setAttribute('aria-hidden', 'true');
		const duration = Math.max(...chapters.map(chapter => chapter.end));
		for (const chapter of chapters.slice(1)) {
			const mark = document.createElement('span');
			mark.className = 'player-chapter-mark';
			mark.style.left = (chapter.start / duration * 100) + '%';
			marks.append(mark);
		}
		for (const chapter of chapters.filter(item => item.kind)) {
			const span = document.createElement('span');
			span.className = 'player-chapter-span is-' + chapter.kind;
			span.style.left = (chapter.start / duration * 100) + '%';
			span.style.width = ((chapter.end - chapter.start) / duration * 100) + '%';
			marks.append(span);
		}
		// The marks sit on the timeline itself, so it moves into a wrapper with them.
		const track = document.createElement('div');
		track.className = 'player-chapter-track';
		timeline.before(track);
		track.append(timeline, marks);
		progress.classList.add('has-chapters');
		disposers.push(() => {
			track.before(timeline);
			track.remove();
			progress.classList.remove('has-chapters');
		});
		const previous = barButton('前のチャプター', 'chapter-previous');
		const next = barButton('次のチャプター', 'chapter-next');
		previous.addEventListener('click', () => seek(chapterJump(chapters, engine.currentTime, -1)));
		next.addEventListener('click', () => seek(chapterJump(chapters, engine.currentTime, 1)));
	}

	if (!named) {
		const forward = barButton(FALLBACK_SKIP_SECONDS + '秒進む（OP・EDを飛ばす目安）', 'skip-90');
		forward.addEventListener('click', () => seek(engine.currentTime + FALLBACK_SKIP_SECONDS));
		return () => { for (const dispose of disposers) dispose(); };
	}

	const skip = document.createElement('button');
	skip.type = 'button';
	skip.className = 'player-chapter-skip';
	skip.hidden = true;
	shell.picture.append(skip);
	disposers.push(() => skip.remove());
	let skipTarget = null;
	skip.addEventListener('click', event => {
		event.stopPropagation();
		if (skipTarget !== null) engine.seek(skipTarget);
	});
	const update = () => {
		const chapter = chapters[chapterAt(chapters, engine.currentTime)];
		const kind = chapter?.kind;
		// Only the part that is left: near its end there is nothing to skip.
		skipTarget = kind && chapter.end - engine.currentTime > 3 ? chapter.end : null;
		skip.hidden = skipTarget === null;
		if (skipTarget !== null) skip.textContent = CHAPTER_KINDS[kind] + 'を飛ばす';
	};
	engine.addEventListener('timeupdate', update);
	engine.addEventListener('seeked', update);
	disposers.push(() => {
		engine.removeEventListener('timeupdate', update);
		engine.removeEventListener('seeked', update);
	});
	return () => { for (const dispose of disposers) dispose(); };
}

async function loadChapters(id, signal) {
	try {
		const response = await fetch(libraryChaptersUrl(id), { cache: 'no-store', signal });
		if (!response.ok) return [];
		const body = await response.json();
		return Array.isArray(body?.chapters) ? body.chapters : [];
	} catch (_) {
		return [];
	}
}

export function libraryMp4Url(id) {
	return '/api/library/' + encodeURIComponent(id) + '/file.mp4';
}

/** Server transcode sources of a library MP4. */
export function libraryTranscodeSource(id) {
	const base = '/api/library/' + encodeURIComponent(id);
	return { hlsUrl: base + '/watch-hls.json?profile=compat', mp4Url: base + '/watch.mp4?profile=compat' };
}

// The browser reports only a media error code; the server says why a file is unavailable.
// A file the server cannot serve is not worth transcoding; a format the browser cannot decode is.
async function explainFailure(url, video) {
	try {
		const response = await fetch(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
		if (!response.ok) {
			const body = await response.json().catch(() => null);
			return { message: body?.error?.message || 'MP4を読み込めませんでした（HTTP ' + response.status + '）。', transcode: false };
		}
		response.body?.cancel();
	} catch (_) { /* Report the media error below. */ }
	return video.error?.code === 4
		? { message: 'このブラウザでは、このMP4の映像・音声形式を再生できません（HEVCなど）。', transcode: true }
		: { message: 'MP4を再生できませんでした。', transcode: true };
}

/** Open a player dialog for one library MP4. info: { title, detail, badge } */
export function openLibraryPlayer({ id, title = '', detail = '', badge = 'MP4', onClose = null }) {
	let player = null;
	const host = createPlayerOverlay({ ariaLabel: (title || 'MP4') + 'の再生', onClose: () => { player?.destroy(); onClose?.(); } });
	player = createLibraryPlayer(host.panel, { id, programInfo: { title, detail, badge }, onClose: () => host.close() });
	void player.load();
	return { close: () => host.close() };
}

export function createLibraryPlayer(container, { id, programInfo = {}, onClose = null }) {
	const shell = createPlayerShell(container, { kind: 'recorded', variant: 'overlay', programInfo, onClose });
	const url = libraryMp4Url(id);
	const positionKey = 'chinachu:library-position:' + id;
	let engine = null;
	let destroyed = false;
	let resumeEnabled = false;
	let savedAt = -Infinity;
	let detachChapters = null;
	const chapterRequest = new AbortController();

	function savePosition(force = false) {
		if (!resumeEnabled || !engine || (!force && performance.now() - savedAt < 5000)) return;
		savedAt = performance.now();
		try {
			const time = engine.currentTime;
			if (time >= 1) localStorage.setItem(positionKey, String(time));
			else localStorage.removeItem(positionKey);
		} catch (_) { /* Playback is available with storage disabled. */ }
	}

	function savedPosition() {
		if (!resumeEnabled) return 0;
		try { return Number(localStorage.getItem(positionKey)) || 0; } catch (_) { return 0; }
	}

	function destroy() {
		if (destroyed) return;
		destroyed = true;
		window.removeEventListener('pagehide', destroy);
		savePosition(true);
		chapterRequest.abort();
		releaseEngine();
		shell.destroy();
	}
	window.addEventListener('pagehide', destroy);

	let chapters = null;
	let generation = 0;

	function releaseEngine() {
		detachChapters?.();
		detachChapters = null;
		shell.attachEngine(null);
		engine?.destroy();
		engine = null;
	}

	async function startEngine(type, { startSeconds = 0, reason = '' } = {}) {
		const run = ++generation;
		releaseEngine();
		const current = type === ENGINE_TRANSCODE ? new TranscodeEngine({ video: shell.video, captionNote: '' }) : new DirectMp4Engine(shell.video);
		engine = current;
		shell.attachEngine(current);
		shell.setEngineChoices([ENGINE_DIRECT, ENGINE_TRANSCODE], type);
		current.addEventListener('status', event => {
			if (!destroyed && engine === current) shell.setStatus(reason && event.detail ? reason + event.detail : event.detail);
		});
		// The element resets its time when it fails, so the last time it reported is where to resume.
		let reached = startSeconds;
		current.addEventListener('timeupdate', () => {
			if (current.currentTime > 0) reached = current.currentTime;
			savePosition();
		});
		current.addEventListener('pause', () => savePosition(true));
		current.addEventListener('seeked', () => savePosition(true));
		current.addEventListener('ended', () => {
			try { localStorage.removeItem(positionKey); } catch (_) {}
		});
		current.addEventListener('error', async () => {
			if (type === ENGINE_TRANSCODE) {
				if (!destroyed && engine === current) shell.setStatus('トランスコードで再生できませんでした。');
				return;
			}
			const failure = await explainFailure(url, shell.video);
			if (destroyed || engine !== current) return;
			// The browser cannot decode this format: let the server convert it.
			if (failure.transcode) {
				void startEngine(ENGINE_TRANSCODE, { startSeconds: reached, reason: failure.message + 'トランスコードに切り替えます。' });
			} else {
				shell.setStatus(failure.message);
			}
		});
		// Chapters arrive alongside playback; without them the player works the same.
		chapters ??= loadChapters(id, chapterRequest.signal);
		void chapters.then(list => {
			if (!destroyed && engine === current) detachChapters = attachChapters(shell, current, list);
		});
		try {
			if (type === ENGINE_TRANSCODE) await current.load(libraryTranscodeSource(id), { startSeconds });
			else await current.load(url, { startSeconds });
		} catch (error) {
			if (!destroyed && engine === current) shell.setStatus(error.message);
			return;
		}
		if (destroyed || run !== generation) return;
		try {
			await current.play();
			if (!destroyed && engine === current) shell.focusPicture();
		} catch (_) {
			if (!destroyed && engine === current && !shell.video.error) shell.setStatus('動画の再生ボタンを押してください');
		}
	}

	shell.onEngineChange(type => {
		if (destroyed || type === engine?.type) return;
		void startEngine(type, { startSeconds: engine?.currentTime || 0 });
	});

	async function load() {
		const preferences = await loadPlaybackPreferences().catch(() => null);
		if (destroyed) return;
		resumeEnabled = preferences?.resume === true;
		await startEngine(ENGINE_DIRECT, { startSeconds: savedPosition() });
	}

	return { load, destroy, get engine() { return engine; } };
}
