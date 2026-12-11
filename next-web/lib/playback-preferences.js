// Playback engine per device class ({ pc, ios, android, tv }) and `resume`, saved in the WUI settings
// (data/wui-config.json). Cached so that opening a player does not wait on the network:
// a tap must reach the engine's play() quickly for browsers that require a user gesture.
import { readWuiConfig } from '../services/wui-config-client.js';

const MAX_AGE = 60 * 1000;
const TIMEOUT = 3000;
let cached = null;
let fetchedAt = -Infinity;
let pending = null;

function refresh() {
	if (pending) return pending;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT);
	pending = readWuiConfig(controller.signal).then(config => {
		cached = config && typeof config.playbackEngines === 'object'
			? { ...config.playbackEngines, resume: config.playbackResume === true } : null;
		fetchedAt = Date.now();
		return cached;
	}, () => cached).finally(() => {
		clearTimeout(timer);
		pending = null;
	});
	return pending;
}

/** Resolves to the saved preferences, or null for the built-in defaults. */
export function loadPlaybackPreferences() {
	if (fetchedAt === -Infinity) return refresh();
	if (Date.now() - fetchedAt > MAX_AGE) void refresh();
	return Promise.resolve(cached);
}

/** Fetch ahead of the first player (for example when the app starts). */
export function prefetchPlaybackPreferences() {
	void loadPlaybackPreferences();
}

/** Called after the settings page saves new preferences. */
export function setPlaybackPreferences(value) {
	cached = value || null;
	fetchedAt = Date.now();
}
