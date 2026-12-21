'use strict';

const RELEASES_URL = 'https://api.github.com/repos/katzenwerk/Chinachu/releases?per_page=30';
const INTERVAL_MS = 6 * 60 * 60 * 1000;

// 0.10.7-thorn.52 -> [0, 10, 7, 52]; null for a tag that is not a thorn release.
function parseVersion(value) {
	const match = /^(\d+)\.(\d+)\.(\d+)-thorn\.(\d+)$/.exec(value);
	return match && match.slice(1).map(Number);
}

function compareVersions(left, right) {
	const index = left.findIndex((part, i) => part !== right[i]);
	return index === -1 ? 0 : left[index] - right[index];
}

function newerReleases(list, current, channel) {
	const installed = parseVersion(current);
	if (!installed) return [];
	return list
		.map(release => ({ release, parsed: parseVersion(release.tag_name) }))
		.filter(({ release, parsed }) => parsed && !release.draft &&
			(channel !== 'stable' || !release.prerelease) && compareVersions(parsed, installed) > 0)
		.sort((a, b) => compareVersions(b.parsed, a.parsed))
		.map(({ release }) => ({
			version: release.tag_name,
			prerelease: release.prerelease === true,
			publishedAt: release.published_at,
			url: release.html_url,
			notes: release.body || ''
		}));
}

// Asks GitHub only when a page asks here, at most every six hours; every page shares the answer.
function createReleaseCheck({ current, getConfig, fetch = globalThis.fetch, now = Date.now }) {
	let list = null;
	let checkedAt = 0;
	let pending = null;

	async function refresh() {
		const response = await fetch(RELEASES_URL, {
			headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Chinachu' },
			signal: AbortSignal.timeout(10000)
		});
		if (!response.ok) throw new Error('GitHub returned HTTP ' + response.status);
		list = await response.json();
		checkedAt = now();
	}

	return async function check() {
		if (list === null || now() - checkedAt >= INTERVAL_MS) {
			pending = pending || refresh().finally(() => { pending = null; });
			// Offline: keep the last answer, and fail only when there is none.
			try { await pending; } catch (error) { if (list === null) throw error; }
		}
		return { current, releases: newerReleases(list, current, getConfig().updateNotifyReleases) };
	};
}

module.exports = { createReleaseCheck, newerReleases };
