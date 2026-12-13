export function isIPhoneOrIPad(nav) {
	return Boolean(nav && (/\b(?:iPhone|iPad)\b/i.test(nav.userAgent || '') ||
		((nav.platform === 'MacIntel' || /\bMacintosh\b/i.test(nav.userAgent || '')) && nav.maxTouchPoints > 1)));
}

export const ENGINE_LOTSUMI = 'lotsumi';
export const ENGINE_MPEG2TOH264 = 'mpeg2toh264';
export const ENGINE_TRANSCODE = 'transcode';
/** Library MP4 played by the browser's own decoder (not a choice for broadcasts). */
export const ENGINE_DIRECT = 'direct';
/** Fixed fallback order after the configured engine. */
export const PLAYBACK_ENGINES = Object.freeze([ENGINE_LOTSUMI, ENGINE_MPEG2TOH264, ENGINE_TRANSCODE]);
export const PLAYBACK_ENGINE_LABELS = Object.freeze({
	[ENGINE_LOTSUMI]: 'LoTSumi',
	[ENGINE_MPEG2TOH264]: 'mpeg2toh264',
	[ENGINE_TRANSCODE]: 'トランスコード',
	[ENGINE_DIRECT]: 'ブラウザ'
});

export const DEVICE_PC = 'pc';
export const DEVICE_IOS = 'ios';
export const DEVICE_ANDROID = 'android';
export const DEVICE_TV = 'tv';
export const DEVICE_CLASSES = Object.freeze([DEVICE_PC, DEVICE_IOS, DEVICE_ANDROID, DEVICE_TV]);
export const DEVICE_CLASS_LABELS = Object.freeze({
	[DEVICE_PC]: 'PC',
	[DEVICE_IOS]: 'iPhone・iPad',
	[DEVICE_ANDROID]: 'Android',
	[DEVICE_TV]: 'TV（Fire TV など）'
});
/** Must match DEFAULTS.playbackEngines in lib/wui-config.js. */
export const DEFAULT_PLAYBACK_ENGINES = Object.freeze({
	[DEVICE_PC]: ENGINE_LOTSUMI,
	[DEVICE_IOS]: ENGINE_LOTSUMI,
	[DEVICE_ANDROID]: ENGINE_LOTSUMI,
	[DEVICE_TV]: ENGINE_TRANSCODE
});

const TV_PATTERN = /(?:\bAFT[A-Z0-9]*\b|Smart-?TV|SMART-TV|HbbTV|Tizen|Web0S|WebOS|NetCast|BRAVIA|AndroidTV|Android TV|GoogleTV|Google TV|\bCrKey\b|\bTV Safari\b|AppleTV|Apple TV|\bAQUOS\b|\bVIERA\b|Hisense|VIDAA)/i;

/** Classify the browsing device: 'pc', 'ios' (iPhone・iPad), 'android' or 'tv'. */
export function detectDeviceClass(nav = typeof navigator === 'undefined' ? null : navigator) {
	if (!nav) return DEVICE_PC;
	const userAgent = String(nav.userAgent || '');
	if (TV_PATTERN.test(userAgent)) return DEVICE_TV;
	if (isIPhoneOrIPad(nav) || /\biPod\b/i.test(userAgent)) return DEVICE_IOS;
	if (/Android|\bKF[A-Z0-9]+\b|\bSilk\//i.test(userAgent) || nav.userAgentData?.platform === 'Android') return DEVICE_ANDROID;
	return DEVICE_PC;
}

/** The configured engine for a device class, falling back to the built-in default. */
export function preferredPlaybackEngine(preferences, deviceClass) {
	const value = preferences && preferences[deviceClass];
	return PLAYBACK_ENGINES.includes(value) ? value : DEFAULT_PLAYBACK_ENGINES[deviceClass] || ENGINE_LOTSUMI;
}

/**
 * Engines to try in order for a playback kind ('live', 'recorded' or 'chase'):
 * the configured engine first, then the others in PLAYBACK_ENGINES order.
 * Chase playback follows a file still being recorded; every engine handles it (LoTSumi from the
 * version with `chasing`; an older one fails at once and the next engine is used).
 */
export function choosePlaybackEngines({ kind, nav = typeof navigator === 'undefined' ? null : navigator, preferences = null, transcode = true } = {}) {
	const preferred = preferredPlaybackEngine(preferences, detectDeviceClass(nav));
	return [preferred, ...PLAYBACK_ENGINES.filter(type => type !== preferred)]
		.filter(type => type !== ENGINE_TRANSCODE || transcode);
}

/** Whether the server-side FFmpeg transcode engine is offered on this device. */
export function isTranscodeAvailable(nav = typeof navigator === 'undefined' ? null : navigator) {
	return Boolean(nav);
}

/**
 * HLS segment format for this browser's native HLS: Apple WebKit plays fMP4, while
 * Chromium's built-in HLS (Android Chrome, Fire TV Silk, desktop Chrome) parses only MPEG-TS.
 */
export function transcodeHlsSegment(nav = typeof navigator === 'undefined' ? null : navigator) {
	return nav && /Apple/i.test(String(nav.vendor || '')) ? 'fmp4' : 'ts';
}

/**
 * Genres whose programmes are often film material with 2:3 pulldown burned into 29.97i
 * (Chinachu categories from the EPG: anime covers tokusatsu, cinema covers films).
 * LoTSumi's inverse telecine runs for every programme with its standard rules; for these
 * genres it is told that film is likely, so that it may lock with less evidence.
 */
const FILM_CATEGORIES = new Set(['anime', 'cinema']);

/** LoTSumi's telecine hint for a programme of this category: 'film', or null for the standard rules. */
export function telecineHintForCategory(category) {
	return FILM_CATEGORIES.has(String(category || '')) ? 'film' : null;
}
