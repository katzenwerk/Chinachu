// The episodes of a work in the player of recordings and library MP4s: going on to the next one, choosing
// any other from a card, and the marks of the episodes and drops on the timeline. The card also comes up
// when playback ends. Built around the shared frame without changing it. Nothing starts on its own.

import { setControlLabel } from './player-control-icons.js';
import { formatPlaybackTime } from './player-shell.js';
import { markTimeline } from './player-timeline-marks.js';

// A part's picture is taken past its opening. The start is an estimate, so it is not a scene of its own.
const PART_PICTURE_SECONDS = 240;

const two = number => String(number).padStart(2, '0');

export function episodeNumbers(episodes) {
	const first = '#' + two(episodes[0]);
	return episodes.length > 1 ? first + '〜#' + two(episodes.at(-1)) : first;
}

function element(tag, className, text = '') {
	const node = document.createElement(tag);
	node.className = className;
	if (text) node.textContent = text;
	return node;
}

function button(className, text) {
	const node = element('button', className, text);
	node.type = 'button';
	return node;
}

const quoted = subtitle => !subtitle ? '' : /^「.*」$/u.test(subtitle) ? subtitle : '「' + subtitle + '」';

function smallPicture(file) {
	const picture = element('img', 'player-next-choice-image');
	picture.alt = '';
	picture.loading = 'lazy';
	picture.addEventListener('error', () => { picture.style.visibility = 'hidden'; });
	picture.src = file.thumbnailUrl;
	return picture;
}

function fileText(file, number) {
	const day = file.start ? new Date(file.start).toLocaleDateString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Tokyo' }) : '';
	const parts = [[file.channelName, day].filter(Boolean).join(' '), file.kind === 'mp4' ? 'MP4' : 'TS'];
	if (file.episodes.length > 1) parts.push(episodeNumbers(file.episodes) + ' の一挙放送');
	if (file.inside) parts.push(file.startSeconds > 0 ? '#' + two(number) + ' のあたりから' : '先頭から');
	if (file.drops) parts.push('ドロップ ' + file.drops);
	return parts.filter(Boolean).join('・');
}

function followingText({ last, number, reserved }) {
	if (last) return '最終話です';
	if (reserved) {
		const time = new Date(reserved.start).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' });
		return '#' + two(reserved.number) + ' は ' + time + (reserved.start <= Date.now() ? ' から録画中です' : ' に録画予定です');
	}
	return number == null ? '次の話の録画はありません' : '#' + two(number) + ' の録画はありません';
}

/**
 * source: { kind: 'ts' | 'mp4', id }. play(file, title, viewing) opens the chosen
 * file in place of this player, with its volume, speed and full screen.
 * Returns { ended(), dispose() }.
 */
export function attachEpisodes(shell, { kind, id, play }) {
	const request = new AbortController();
	let next = null;
	let following = null;
	let current = [];
	let before = [];
	let after = [];
	let title = '';
	let ended = false;
	let resume = false;
	// What this file holds, { number, subtitle, startSeconds }: its episodes when their places are
	// known, else one entry for the whole file.
	let parts = [];
	// Whether the card was opened to choose an episode, rather than to go on to the next.
	let picking = false;
	let removeMarks = () => {};

	const barButton = button('player-text-button player-next-button player-next-go', '次の話');
	barButton.hidden = true;
	const partsButton = button('player-next-button', '');
	setControlLabel(partsButton, '話を選ぶ', 'episodes');
	partsButton.hidden = true;
	shell.retryButton.before(barButton, partsButton);

	const card = element('div', 'player-next');
	card.hidden = true;
	card.setAttribute('role', 'group');
	card.tabIndex = -1;
	shell.stage.append(card);

	// The card covers the player's own close button.
	const exitButton = button('player-close player-next-exit', '');
	setControlLabel(exitButton, 'プレーヤーを閉じる', 'close');
	exitButton.addEventListener('click', () => shell.close());

	function close() {
		card.hidden = true;
		if (resume) void shell.engine?.play()?.catch?.(() => {});
		resume = false;
		shell.focusPicture();
	}

	/** The upper part when nothing follows: say why. */
	function endPart() {
		const text = element('div', 'player-next-text');
		text.append(element('strong', 'player-next-title', followingText(following)));
		const again = button('player-text-button player-next-play', 'もう一度見る');
		again.addEventListener('click', () => goTo({ startSeconds: 0 }));
		const actions = element('div', 'player-next-actions');
		actions.append(again, closeButton());
		text.append(actions);
		const main = element('div', 'player-next-main');
		main.append(text);
		return [main];
	}

	function closeButton() {
		const cancel = button('player-text-button', '閉じる');
		cancel.addEventListener('click', close);
		return cancel;
	}

	function playFile(episode, file) {
		play(file, title + ' ' + (file.episodes.length > 1 ? episodeNumbers(file.episodes) : '#' + two(episode.number) + quoted(episode.subtitle)), shell.viewing());
	}

	/** The upper part for one episode, and its recordings when there are several. */
	function episodePart(episode) {
		const following = episode === next;
		const name = '#' + two(episode.number) + quoted(episode.subtitle);
		let file = episode.files[0];
		const image = element('img', 'player-next-image');
		image.alt = '';
		image.addEventListener('error', () => { image.hidden = true; });
		const about = element('span', 'player-next-note');
		about.setAttribute('aria-live', 'polite');
		const synopsis = element('span', 'player-next-synopsis');
		const choices = episode.files.map(item => {
			const choice = button('player-next-choice', '');
			choice.append(smallPicture(item), element('span', 'player-next-choice-text', fileText(item, episode.number)));
			choice.addEventListener('click', () => select(item));
			return choice;
		});
		function select(item) {
			file = item;
			image.hidden = false;
			image.src = item.thumbnailUrl;
			about.textContent = fileText(item, episode.number);
			synopsis.textContent = item.detail || '';
			choices.forEach((choice, index) => choice.setAttribute('aria-pressed', String(episode.files[index] === item)));
		}
		select(file);
		const text = element('div', 'player-next-text');
		text.append(element('span', 'player-next-note', following ? '次の話' : '選んだ話'), element('strong', 'player-next-title', name), about, synopsis);
		if (following && episode.skipped) text.append(element('span', 'player-next-note', episodeNumbers([...new Set(episode.skipped)]) + ' の録画はありません'));
		const start = button('player-text-button player-next-play', following ? '次の話を再生' : 'この話を再生');
		start.addEventListener('click', () => playFile(episode, file));
		const actions = element('div', 'player-next-actions');
		actions.append(start, closeButton());
		text.append(actions);
		const main = element('div', 'player-next-main');
		main.append(image, text);
		if (choices.length < 2) return [main];
		const list = element('div', 'player-next-choices');
		list.setAttribute('role', 'group');
		list.setAttribute('aria-label', '#' + two(episode.number) + ' の録画');
		list.append(...choices);
		// Small screens show the list on request (styles/player.css).
		const more = button('player-text-button player-next-more', 'ほかの録画（' + (choices.length - 1) + '）');
		more.setAttribute('aria-expanded', 'false');
		more.addEventListener('click', () => {
			more.setAttribute('aria-expanded', String(list.classList.toggle('is-open')));
		});
		actions.append(more);
		return [main, element('span', 'player-next-note player-next-count', '#' + two(episode.number) + ' の録画は' + choices.length + 'つあります'), list];
	}

	/** The upper part for one of the episodes inside this file. */
	function partPart(part) {
		const now = partAt(shell.engine?.currentTime || 0);
		const playing = !ended && part === parts[now];
		const follows = part === parts[now + 1];
		const image = element('img', 'player-next-image');
		image.alt = '';
		partPicture(image, part);
		const start = button('player-text-button player-next-play', playing ? 'この話を最初から再生' : follows ? '次の話を再生' : 'この話を再生');
		start.addEventListener('click', () => goTo(part));
		const actions = element('div', 'player-next-actions');
		actions.append(start, closeButton());
		const text = element('div', 'player-next-text');
		text.append(element('span', 'player-next-note', playing ? '再生中の話' : follows ? '次の話' : '選んだ話'), element('strong', 'player-next-title', partName(part)),
			...(current.length > 1 ? [element('span', 'player-next-note', (part.startSeconds ? formatPlaybackTime(Math.round(part.startSeconds)) + ' ごろから' : '先頭から') +
				'・' + episodeNumbers(current) + ' の一挙放送')] : []),
			...(!next && following && part === parts.at(-1) ? [element('span', 'player-next-note', followingText(following))] : []), actions);
		const main = element('div', 'player-next-main');
		main.append(image, text);
		return [main];
	}

	/** The episodes inside and around this file, in one row. Choosing one shows it above. */
	function rowPart(shown) {
		const list = element('div', 'player-next-around' + (picking || parts.length > 1 ? ' is-picker' : ''));
		list.setAttribute('role', 'group');
		list.setAttribute('aria-label', '前後の話');
		const now = parts[partAt(shell.engine?.currentTime || 0)];
		const tile = (item, picture, name, playing) => {
			const node = button('player-next-episode', '');
			node.append(picture, element('span', 'player-next-episode-text', name));
			if (playing) {
				node.classList.add('is-current');
				node.append(element('span', 'player-next-state', ended ? '視聴済み' : '再生中'));
			}
			node.setAttribute('aria-pressed', String(item === shown));
			node.addEventListener('click', () => {
				show(item);
				card.querySelector('.player-next-play').focus({ preventScroll: true });
			});
			return node;
		};
		const label = (number, subtitle) => '#' + two(number) + ' ' + (subtitle || '');
		const around = episode => tile(episode, smallPicture(episode.files[0]), label(episode.number, episode.subtitle), false);
		const inside = parts.map(part => {
			const picture = element('img', 'player-next-choice-image');
			picture.alt = '';
			partPicture(picture, part);
			return tile(part, picture, parts.length < 2 && current.length > 1 ? episodeNumbers(current) : label(part.number, part.subtitle), part === now);
		});
		list.append(...before.map(around), ...inside, ...after.map(around));
		return list;
	}

	function show(shown) {
		const scrolled = card.querySelector('.player-next-around')?.scrollLeft;
		card.setAttribute('aria-label', picking ? '話を選ぶ' : '次の話');
		card.replaceChildren(exitButton, ...(!shown ? endPart() : parts.includes(shown) ? partPart(shown) : episodePart(shown)));
		if (!picking && !before.length && after.length < 2 && parts.length < 2) return;
		const list = rowPart(shown);
		card.append(list);
		const playing = list.querySelector('.is-current');
		list.scrollLeft = scrolled ?? playing.offsetLeft - (list.clientWidth - playing.offsetWidth) / 2;
	}

	function open() {
		if (!card.hidden || !next && !((ended || parts.length > 1) && following)) return;
		pause();
		picking = false;
		card.hidden = false;
		show(next);
		(next ? card.querySelector('.player-next-play') : card).focus({ preventScroll: true });
	}

	// Escape closes the card, not the player under it.
	card.addEventListener('keydown', event => {
		// The player's keys would move the video behind the card.
		if (event.key.startsWith('Arrow') || event.key === ' ') event.stopPropagation();
		if (event.key !== 'Escape') return;
		event.preventDefault();
		event.stopPropagation();
		close();
	});
	barButton.addEventListener('click', () => {
		const part = parts[partAt(shell.engine?.currentTime || 0) + 1];
		if (part) goTo(part);
		// Nothing to choose or to tell: straight on, as inside a file.
		else if (next && next.files.length === 1 && !next.skipped) playFile(next, next.files[0]);
		else open();
	});
	partsButton.addEventListener('click', openParts);

	// A jump can land a little before the place asked for; that is still the episode it went to.
	const partAt = seconds => parts.findLastIndex(part => seconds + 1 >= part.startSeconds);
	const partName = part => parts.length > 1 || current.length < 2 ? '#' + two(part.number) + quoted(part.subtitle) : episodeNumbers(current);

	function goTo(part) {
		const { engine } = shell;
		const picked = !card.hidden;
		card.hidden = true;
		shell.focusPicture();
		if (!engine) return;
		const start = () => void Promise.resolve(engine.play()).catch(() => {});
		// Chromium's own HLS player stalls when it is told to play during a seek made while paused,
		// so playback goes on first. After the end, the seek itself opens the video again.
		if (picked && !ended) start();
		engine.seek(part.startSeconds);
		if (picked && ended) start();
	}

	// The pictures of the parts are made one after another, once each while the player is open.
	const partPictures = new Map();
	let pictureQueue = Promise.resolve();
	function partPicture(image, part) {
		if (parts.length < 2) {
			image.addEventListener('error', () => { image.style.visibility = 'hidden'; }, { once: true });
			image.src = (kind === 'mp4' ? '/api/library/' : '/api/recorded/') + encodeURIComponent(id) + '/thumbnail.jpg';
			return;
		}
		image.style.visibility = 'hidden';
		if (!partPictures.has(part)) {
			const made = pictureQueue.then(async () => {
				const response = await fetch('/api/library/frame.jpg?' + new URLSearchParams({ kind, id, at: part.startSeconds + PART_PICTURE_SECONDS }),
					{ cache: 'no-store', signal: request.signal });
				return response.ok ? URL.createObjectURL(await response.blob()) : null;
			}).catch(() => null);
			pictureQueue = made;
			partPictures.set(part, made);
		}
		void partPictures.get(part).then(url => {
			if (!url) return;
			image.src = url;
			image.style.visibility = '';
		});
	}

	function openParts() {
		if (!card.hidden) return;
		pause();
		picking = true;
		card.hidden = false;
		// The next one: pressing the button right away must not start the present one over.
		const now = partAt(shell.engine?.currentTime || 0);
		show(parts[now + 1] || next || parts[now]);
		card.querySelector('.player-next-play').focus({ preventScroll: true });
	}

	function pause() {
		resume = !ended && Boolean(shell.engine) && !shell.engine.paused;
		if (resume) shell.engine.pause();
	}

	fetch('/api/library/episodes.json?' + new URLSearchParams({ kind, id }), { cache: 'no-store', signal: request.signal })
		.then(response => response.ok ? response.json() : null).then(body => {
			next = body?.next || null;
			following = body?.following || null;
			title = body?.title || '';
			current = body?.current || [];
			before = body?.before || [];
			after = next ? [next, ...body.after.slice(1)] : [];
			parts = body?.parts || (current.length ? [{ number: current[0], subtitle: body.names?.[0], startSeconds: 0 }] : []);
			barButton.hidden = !next && parts.length < 2;
			partsButton.hidden = !next && !before.length && parts.length < 2;
			const duration = body?.durationSeconds;
			const drops = duration > 0 && body.drops || [];
			const marks = [];
			if (parts.length > 1) marks.push(markTimeline(shell, parts.map(part => ({ start: part.startSeconds })), duration));
			if (drops.length) marks.push(markTimeline(shell, drops.map(drop => ({ ...drop, kind: 'drop' })), duration, { lines: false }));
			removeMarks = () => { for (const remove of marks) remove(); };
			// Near enough to point at with the mouse, whatever the length of the video.
			const near = duration * 0.005;
			if (marks.length) shell.setTimelineLabel(seconds => [parts.length > 1 ? partName(parts[partAt(seconds)]) : '',
				drops.some(drop => seconds > drop.start - near && seconds < drop.end + near) ? 'ドロップあり' : ''].filter(Boolean).join('・'));
			if (ended) open();
		}).catch(() => { /* Without it the player works the same. */ });

	return {
		ended() { ended = true; open(); },
		// Playing again after the end, by the play button or the timeline.
		playing() { if (ended) card.hidden = true; ended = false; },
		dispose() { request.abort(); barButton.remove(); partsButton.remove(); removeMarks(); card.remove();
			for (const picture of partPictures.values()) void picture.then(url => { if (url) URL.revokeObjectURL(url); });
		}
	};
}
