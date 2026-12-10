// Engine-independent pieces shared by the live and recorded players.
import { setControlLabel } from './player-control-icons.js';

export function supportsNativeHls(video) {
	return typeof video.canPlayType === 'function' &&
		video.canPlayType('application/vnd.apple.mpegurl') !== '';
}

/** Start a server-side FFmpeg HLS session and return its playlist and close URLs. */
export async function openCompatHlsSession(createUrl) {
	const url = new URL(createUrl, document.baseURI);
	const result = await window.fetch(url.href, { credentials: 'same-origin' });
	if (!result.ok) throw new Error('HTTP ' + result.status);
	const session = await result.json();
	return {
		playlistUrl: new URL(session.playlist, url).href,
		closeUrl: new URL(session.close, url).href
	};
}

export function closeCompatHlsSession(closeUrl) {
	if (!closeUrl || typeof window.fetch !== 'function') return;
	window.fetch(closeUrl, { method: 'DELETE', keepalive: true }).catch(() => {});
}

/** Toggle element fullscreen on the stage, falling back to an in-page expanded class. */
export async function toggleStageFullscreen(stage, expandedClass, isActive = () => true) {
	if (document.fullscreenElement === stage) {
		await document.exitFullscreen().catch(() => {});
	} else if (stage.classList.contains(expandedClass)) {
		stage.classList.remove(expandedClass);
	} else if (typeof stage.requestFullscreen === 'function') {
		try {
			await stage.requestFullscreen();
		} catch (_) {
			// iPhone versions without element fullscreen: retain captions in-page.
			if (isActive()) stage.classList.add(expandedClass);
		}
	} else {
		stage.classList.add(expandedClass);
	}
}

export function isStageFullscreen(stage, expandedClass) {
	return document.fullscreenElement === stage || stage.classList.contains(expandedClass);
}

export function setFullscreenButtonState(button, fullscreen, label = setControlLabel) {
	label(button, fullscreen ? '全画面を終了' : '全画面', fullscreen ? 'minimize' : 'maximize');
}

export function setCaptionsButtonState(button, enabled, label = setControlLabel) {
	label(button, enabled ? '字幕を隠す' : '字幕を表示', enabled ? 'captions' : 'captions-off');
	button.setAttribute('aria-pressed', String(enabled));
}
