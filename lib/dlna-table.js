'use strict';

// Tells a DLNA server (Gerbera) which work and episode each video is, when dlnaThumbnailLinkEnabled is on.
// One table with a line for each video, separated by tabs:
//   path, file name (empty when another video has the same), thumbnail name, 1 when nothing is left to
//   come or 0, then title of the work, sort key and title of the episode for each work it belongs to.
const fs = require('node:fs');
const path = require('node:path');
const { thumbnailKey } = require('./library-mp4-import');

const enabled = config => config?.dlnaThumbnailLinkEnabled === true;
const DAY = 24 * 60 * 60 * 1000;
const tableFile = root => path.join(root, 'data', 'dlna-table.tsv');
const clean = value => String(value ?? '').replace(/[\t\r\n]+/gu, ' ').trim();
const two = value => String(value).padStart(2, '0');

function day(ms) {
	if (!Number.isFinite(ms)) return '';
	const date = new Date(ms + 9 * 60 * 60 * 1000);
	return date.getUTCFullYear() + '/' + two(date.getUTCMonth() + 1) + '/' + two(date.getUTCDate());
}

// [kind, id, title, sort key, episode title, station and day] for every video placed on a work.
function placements(works, unclassified) {
	const rows = [];
	for (const work of works.values()) {
		if (work.id === unclassified) continue;
		const videos = new Map();
		for (const episode of work.episodes.values()) for (const file of episode.files) {
			const id = file.kind + ':' + (file.kind === 'ts' ? file.recordedId : file.id);
			if (!videos.has(id)) videos.set(id, { file, episodes: [] });
			videos.get(id).episodes.push(episode);
		}
		for (const { file, episodes } of videos.values()) {
			const numbers = episodes.filter(episode => episode.confirmed && episode.number != null).map(episode => episode.number).sort((a, b) => a - b);
			const only = episodes.length === 1 ? episodes[0] : null;
			const last = numbers.at(-1);
			const name = numbers.length ? '#' + two(numbers[0]) + (last !== numbers[0] ? '-' + two(last) : '') : only?.confirmed ? only.label : '';
			const start = file.start == null ? NaN : Number(file.start);
			const subtitle = clean(only?.subtitle);
			const quoted = !subtitle || /^「[^「」]*」$/u.test(subtitle) ? subtitle : '「' + subtitle + '」';
			const aired = [file.channelName, day(start)].filter(Boolean).join(' ');
			rows.push([file.kind, String(file.kind === 'ts' ? file.recordedId : file.id), clean(work.title),
				String(numbers[0] ?? 99999).padStart(5, '0') + '-' + String(Number.isFinite(start) ? start : 0).padStart(14, '0'),
				name + quoted + (last != null && last === work.lastEpisode ? '[終]' : ''), clean(aired)]);
		}
	}
	return rows;
}

function names(folder) {
	try { return new Set(fs.readdirSync(folder)); }
	catch (error) { if (error.code === 'ENOENT') return new Set(); throw error; }
}

// The mark of a recording with drops, judged as on the screens: not at the very end, and not when checked by a person.
function drops(row, hasIssues) {
	const count = Number(row.savedTsAnalysis?.result?.ccErrorEvents);
	return count > 0 && hasIssues(row) ? '[DROP ' + count + ']' : '';
}

// The number comes first, for players that sort by title.
function episodeTitle(episode, aired) {
	return clean(episode + (episode.endsWith('」') ? '' : ' ') + aired);
}

// The text of the table, and whether a new recording still waits for its thumbnail.
function build(root, { recorded, library, rows, hasIssues = () => false, now = Date.now() }) {
	const works = new Map();
	for (const [kind, id, ...work] of rows) {
		const key = kind + ':' + id;
		if (!works.has(key)) works.set(key, []);
		works.get(key).push(work);
	}
	const thumbnails = names(path.join(root, 'data', 'thumbnails'));
	const libraryThumbnails = names(path.join(root, 'data', 'library-thumbnails'));
	const videos = [];
	for (const row of recorded) {
		if (typeof row?.recorded !== 'string' || !row.recorded || row.deleted === true || row.cleanupState === 'deleted') continue;
		videos.push({ path: path.resolve(root, row.recorded), key: String(row.id),
			works: (works.get('ts:' + row.id) || []).map(([work, key, episode, aired]) => [work, key, episodeTitle(episode + drops(row, hasIssues), aired)]),
			thumbnail: thumbnails.has(row.id + '.jpg'), recent: now - Number(row.end) < DAY, analysed: !!row.savedTsAnalysis?.result });
	}
	for (const row of library) {
		if (typeof row?.path !== 'string' || row.fileMissing) continue;
		const key = thumbnailKey(row);
		videos.push({ path: row.path, key, works: (works.get('mp4:' + row.id) || []).map(([work, key, episode, aired]) => [work, key, episodeTitle(episode, aired)]),
			thumbnail: libraryThumbnails.has(key + '.jpg'), recent: false, analysed: true });
	}
	const usable = videos.filter(video => !/[\t\r\n]/u.test(video.path));
	const count = new Map();
	for (const video of usable) count.set(path.basename(video.path), (count.get(path.basename(video.path)) || 0) + 1);
	return {
		text: usable.map(video => [video.path, count.get(path.basename(video.path)) === 1 ? path.basename(video.path) : '', video.key,
			video.thumbnail && video.works.length && (video.analysed || !video.recent) ? 1 : 0, ...video.works.flat()].join('\t') + '\n').join(''),
		waiting: usable.some(video => video.recent && !video.thumbnail)
	};
}

// The server runs as another user, so the table is readable by all. An unchanged one is left alone.
function write(root, text) {
	const file = tableFile(root);
	try { if (fs.readFileSync(file, 'utf8') === text) return false; }
	catch (error) { if (error.code !== 'ENOENT') throw error; }
	const temporary = file + '.' + process.pid + '.tmp';
	try {
		fs.writeFileSync(temporary, text, { mode: 0o644 });
		fs.chmodSync(temporary, 0o644);
		fs.renameSync(temporary, file);
	} finally { fs.rmSync(temporary, { force: true }); }
	return true;
}

// The server can find the new name before the table is written again, and would not read an old recording
// twice. So the new name is added before the file is renamed.
function willRename(root, source, target, key) {
	const file = tableFile(root);
	let text;
	try { text = fs.readFileSync(file, 'utf8'); }
	catch (error) { if (error.code === 'ENOENT') return false; throw error; }
	const line = text.split('\n').find(row => row.startsWith(source + '\t'));
	if (!line || /[\t\r\n]/u.test(target)) return false;
	const fields = line.split('\t');
	fields[0] = target;
	fields[1] = '';
	if (key) fields[2] = key;
	fs.appendFileSync(file, fields.join('\t') + '\n');
	return true;
}

// Writes the table a little after changes, so that several of them make one write.
function createWriter({ root, getRecorded, getLibrary, getRows, log, delayMs = 3000, thumbnailMs = 60 * 1000 }) {
	let timer = null;
	let running = false;
	let again = false;
	let lastError = '';
	function schedule(delay = delayMs) {
		if (running) { again = true; return; }
		clearTimeout(timer);
		timer = setTimeout(update, delay);
		timer.unref();
	}
	async function update() {
		running = true;
		let waiting = false;
		try {
			const { hasOpenTsIssues } = await import('../next-web/services/ts-analysis-review.js');
			const result = build(root, { recorded: getRecorded(), library: getLibrary(), rows: await getRows(), hasIssues: hasOpenTsIssues });
			waiting = result.waiting;
			write(root, result.text);
			lastError = '';
		} catch (error) {
			// The table written before stays in use, and the next change tries again.
			if (lastError !== error.message) log('WARNING: DLNA table: ' + error.message);
			lastError = error.message;
		} finally { running = false; }
		if (again) { again = false; schedule(); }
		else if (waiting) schedule(thumbnailMs);
	}
	return { schedule };
}

module.exports = { enabled, tableFile, placements, build, write, willRename, createWriter };
