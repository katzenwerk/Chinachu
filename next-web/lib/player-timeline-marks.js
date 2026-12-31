// Marks on the player's timeline: chapters of an MP4, the episodes of one recording of several, and drops.

/**
 * marks: [{ start, end, kind }] in seconds. Every one but the first gets a line at its start (not with
 * lines: false), and one with a kind ('opening', 'ending', 'drop') is painted over its length. Returns a function that removes them.
 */
export function markTimeline(shell, marks, duration, { lines = true } = {}) {
	const progress = shell.liveProgress.root;
	const timeline = progress.querySelector('.player-timeline');
	const at = seconds => (seconds / duration * 100) + '%';
	const layer = document.createElement('div');
	layer.className = 'player-chapter-marks';
	layer.setAttribute('aria-hidden', 'true');
	for (const { start } of lines ? marks.slice(1) : []) {
		const mark = document.createElement('span');
		mark.className = 'player-chapter-mark';
		mark.style.left = at(start);
		layer.append(mark);
	}
	for (const { start, end, kind } of marks.filter(item => item.kind)) {
		const span = document.createElement('span');
		span.className = 'player-chapter-span is-' + kind;
		span.style.left = at(start);
		span.style.width = at(end - start);
		layer.append(span);
	}
	// The marks sit on the timeline itself, so it moves into a wrapper with them.
	let track = timeline.closest('.player-chapter-track');
	if (!track) {
		track = document.createElement('div');
		track.className = 'player-chapter-track';
		timeline.before(track);
		track.append(timeline);
		progress.classList.add('has-chapters');
	}
	track.append(layer);
	return () => {
		layer.remove();
		if (track.querySelector('.player-chapter-marks')) return;
		track.before(timeline);
		track.remove();
		progress.classList.remove('has-chapters');
	};
}
