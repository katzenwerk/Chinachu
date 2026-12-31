const SKIP_ARROW = 'M3.7 5.75A10.4 10.4 0 1 0 8.45 2.23M10.85 1.15 8.45 2.23 11.35 3.7';
const SKIP_NUMBER = '<path d="M7.3 9.75 9.2 8.25v7.5M7.7 15.75h2.6M16.7 8.25h-3.8v3.7h1.8a1.9 1.9 0 0 1 0 3.8h-1.8"/>';

const CONTROL_ICONS = {
	// Official Lucide SVG geometry: https://lucide.dev/icons/captions and captions-off.
	captions: '<rect width="18" height="14" x="3" y="5" rx="2" ry="2"/><path d="M7 15h4M15 15h2M7 11h2M13 11h4"/>',
	'captions-off': '<path d="M10.5 5H19a2 2 0 0 1 2 2v8.5"/><path d="M17 11h-.5"/><path d="M19 19H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2"/><path d="m2 2 20 20"/><path d="M7 11h4"/><path d="M7 15h2.5"/>',
	film: '<use href="#icon-film"/>',
	maximize: '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>',
	minimize: '<path d="M3 8h5V3m8 0v5h5M8 21v-5H3m13 5v-5h5"/>',
	play: '<path d="m8 5 12 7-12 7z"/>',
	pause: '<path d="M9 5H6v14h3zM18 5h-3v14h3z"/>',
	'skip-back': `<path d="${SKIP_ARROW}"/>${SKIP_NUMBER}`,
	'skip-forward': `<path d="${SKIP_ARROW}" transform="translate(24 0) scale(-1 1)"/>${SKIP_NUMBER}`,
	volume: '<path d="M3 9h4l5-4v14l-5-4H3zm13-1a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/>',
	muted: '<path d="M3 9h4l5-4v14l-5-4H3zm13 1 5 5m0-5-5 5"/>',
	close: '<path d="m6 6 12 12M6 18 18 6"/>',
	'chapter-previous': '<path d="M6 5v14"/><path d="M19 5 9 12l10 7z"/>',
	'chapter-next': '<path d="M18 5v14"/><path d="m5 5 10 7-10 7z"/>',
	// "EP" in a frame, like the captions sign: choose an episode.
	episodes: '<rect width="20" height="14" x="2" y="5" rx="2" ry="2"/><path d="M10.5 9H7v6h3.5M7 12h3M14 15V9h1.8a1.8 1.8 0 0 1 0 3.6H14"/>',
	// The skip-forward arrow with "90" for a 90 second jump over an opening.
	'skip-90': `<path d="${SKIP_ARROW}" transform="translate(24 0) scale(-1 1)"/><text x="12" y="15.4" text-anchor="middle" font-size="7.4" font-weight="700" fill="currentColor" stroke="none">90</text>`
};
export function setControlLabel(button, label, icon) {
	button.title = label;
	button.setAttribute('aria-label', label);
	button.innerHTML = `<svg class="player-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${CONTROL_ICONS[icon]}</svg>`;
}
