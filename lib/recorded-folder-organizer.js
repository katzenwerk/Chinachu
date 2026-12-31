"use strict";

const fs = require('node:fs');
const path = require('node:path');
const { stripFilename } = require('chinachu-common');
const { workIdentity } = require('./series-resolver');

const ORDERS = {
	filename: ['filename', 'title', 'history'],
	title: ['title', 'filename', 'history'],
	history: ['history', 'filename', 'title']
};
const RECORDING_PREFIX = '【録画中】';
// 60 characters always fit in the 255 bytes a file system allows for a name.
const MAX_FOLDER_LENGTH = 60;

function normalized(value) {
	return String(value || '').normalize('NFKC').toLowerCase();
}

function validFolderName(name) {
	return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' &&
		path.basename(name) === name && !name.includes('\\');
}

// A work's folder name. Dots at either end become full-width: a leading one hides the folder,
// and Windows cannot open a name ending in one.
function seriesFolderName(title) {
	const tidy = value => value.trim().replace(/^\.+|\.+$/gu, dots => '．'.repeat(dots.length));
	const name = tidy(stripFilename(String(title || '')).replace(/[\s\p{Cc}]+/gu, ' '));
	if (Array.from(name).length <= MAX_FOLDER_LENGTH) return name;
	const main = tidy(name.split(/[～〜]/u)[0]);
	return main && Array.from(main).length <= MAX_FOLDER_LENGTH ? main :
		tidy(Array.from(name).slice(0, MAX_FOLDER_LENGTH).join(''));
}
const folderKey = name => normalized(name).replace(/\s+/gu, '');

// Folders named after another work and holding only that work: a sequel or remake gets its own.
// A folder that already holds several works was grouped by the user and stays in use.
function otherWorkFolders(tid, root, folders, recorded, seriesByRecordedId, plannedFolders) {
	const works = new Map();
	const add = (folder, work) => {
		if (!works.has(folder)) works.set(folder, new Map());
		works.get(folder).set(positiveTid(work?.tid), work);
	};
	for (const entry of recorded || []) {
		if (typeof entry?.recorded !== 'string') continue;
		const directory = path.dirname(path.resolve(entry.recorded));
		if (path.dirname(directory) !== root) continue;
		const work = seriesByRecordedId instanceof Map ? seriesByRecordedId.get(String(entry.id)) :
			seriesByRecordedId?.[String(entry.id)];
		if (positiveTid(work?.tid) !== null) add(path.basename(directory), work);
	}
	for (const [folder, work] of plannedFolders || []) add(folder, work);
	return new Set(folders.filter(folder => {
		const held = works.get(folder);
		if (held?.size !== 1 || held.has(tid)) return false;
		return folderKey(seriesFolderName([...held.values()][0].title)) === folderKey(folder);
	}));
}

// 録画先直下のディレクトリ名だけを列挙する。再帰検索しない。
function listExistingFolders(root, filesystem = fs) {
	return filesystem.readdirSync(root, { withFileTypes: true })
		.filter(entry => entry.isDirectory() && validFolderName(entry.name))
		.map(entry => entry.name);
}

function positiveTid(value) {
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function newestHistoricalFolder(program, root, folders, recorded, series, seriesByRecordedId) {
	const tid = positiveTid(series?.tid);
	const identity = tid === null ? workIdentity(program) : '';
	if (tid === null && !identity) return null;
	const available = new Set(folders);
	const matches = [];

	for (const entry of recorded || []) {
		if (!entry || entry.id === program.id || typeof entry.recorded !== 'string') continue;
		const absolutePath = path.resolve(entry.recorded);
		const directory = path.dirname(absolutePath);
		if (directory === root || path.dirname(directory) !== root) continue;
		const folder = path.basename(directory);
		if (!available.has(folder)) continue;

		const past = seriesByRecordedId instanceof Map ? seriesByRecordedId.get(String(entry.id)) :
			seriesByRecordedId?.[String(entry.id)];
		const pastTid = positiveTid(past?.tid);
		if (tid !== null) {
			if (pastTid !== tid) continue;
		} else if (workIdentity(entry) !== identity) {
			// TID未確定の場合は既存の作品名正規化が完全一致した履歴だけを使う。
			continue;
		}
		matches.push({ folder, start: Number(entry.start) || 0 });
	}

	matches.sort((a, b) => b.start - a.start || a.folder.localeCompare(b.folder, 'ja'));
	return matches[0]?.folder || null;
}

function longestFolder(folders) {
	const sorted = folders.slice().sort((a, b) =>
		Array.from(normalized(b)).length - Array.from(normalized(a)).length ||
		a.localeCompare(b, 'ja'));
	if (sorted.length > 1 && Array.from(normalized(sorted[0])).length === Array.from(normalized(sorted[1])).length) return null;
	return sorted[0] || null;
}

// 判定だけを行い、ファイルシステムは変更しない。
// series / seriesByRecordedId は既存シリーズ管理の確定結果を呼び出し側から渡す。
function chooseRecordedFolder({ program, sourcePath, root, folderNames, recorded = [], series = null,
	seriesByRecordedId = null, order = 'filename', createFolders = false, plannedFolders = null } = {}) {
	if (!program || !root || !sourcePath) return null;
	const rootPath = path.resolve(root);
	const originalPath = path.resolve(sourcePath);
	if (path.dirname(originalPath) !== rootPath) return null;

	const allFolders = [...new Set((folderNames || []).filter(validFolderName))];
	const tid = positiveTid(series?.tid);
	const creates = createFolders === true && tid !== null;
	if (!allFolders.length && !creates) return null;
	const others = creates ? otherWorkFolders(tid, rootPath, allFolders, recorded, seriesByRecordedId, plannedFolders) : new Set();
	const folders = allFolders.filter(name => !others.has(name));
	const newestFolder = newestHistoricalFolder(program, rootPath, folders, recorded, series, seriesByRecordedId);
	const filename = path.basename(originalPath);
	const finalName = filename.startsWith(RECORDING_PREFIX) ? filename.slice(RECORDING_PREFIX.length) : filename;
	const fileText = normalized(path.parse(finalName).name);
	const titleText = positiveTid(series?.tid) === null ? '' : normalized(series?.title);
	const substringFolders = folders.filter(name => Array.from(name).length >= 2);
	const matches = {
		filename: substringFolders.filter(name => fileText.includes(normalized(name))),
		title: titleText ? substringFolders.filter(name => titleText.includes(normalized(name))) : [],
		history: newestFolder ? [newestFolder] : []
	};

	for (const method of ORDERS[order] || ORDERS.filename) {
		let candidates = matches[method];
		let narrowedBy = '';
		if (!candidates.length) continue;
		if (candidates.length > 1) {
			if (newestFolder && candidates.includes(newestFolder)) { candidates = [newestFolder]; narrowedBy = '過去実績で絞り込み'; }
			else if (method !== 'title') {
				const byTitle = candidates.filter(name => matches.title.includes(name));
				if (byTitle.length) { candidates = byTitle; narrowedBy = '確定作品名で絞り込み'; }
			}
		}
		const folderName = longestFolder(candidates);
		if (!folderName) return null;
		const label = { filename: 'ファイル名', title: '確定作品名', history: '過去実績' }[method];
		return { method, folderName, directoryPath: path.join(rootPath, folderName),
			reason: [label, narrowedBy, candidates.length > 1 ? '最長一致' : '候補を一意に決定'].filter(Boolean).join(' / ') };
	}
	if (!creates) return null;
	const folderName = seriesFolderName(series.title);
	if (!validFolderName(folderName)) return null;
	const same = allFolders.filter(name => folderKey(name) === folderKey(folderName));
	if (same.length) {
		// Another work's folder, or several that differ only in spacing: leave the file where it is.
		if (same.length > 1 || others.has(same[0])) return null;
		return { method: 'title', folderName: same[0], directoryPath: path.join(rootPath, same[0]), reason: '確定作品名 / 表記の違いを除いて一致' };
	}
	return { method: 'create', create: true, folderName, directoryPath: path.join(rootPath, folderName), reason: '確定作品名のフォルダを新規作成' };
}

// The folder of a work below one recording folder, found by its title as when sorting, or the name for a new one.
function workFolder({ program, root, folderNames, recorded, series, seriesByRecordedId }) {
	const chosen = chooseRecordedFolder({ program, sourcePath: path.join(root, '-'), root, folderNames, recorded, series,
		seriesByRecordedId, order: 'title', createFolders: true });
	if (chosen || positiveTid(series.tid) !== null) return chosen;
	// A work the user made has no ID to tell it from another by.
	const folderName = seriesFolderName(series.title);
	if (!validFolderName(folderName)) return null;
	const same = folderNames.filter(name => folderKey(name) === folderKey(folderName));
	return same.length > 1 ? null : { folderName: same[0] || folderName, create: !same.length };
}

module.exports = { ORDERS, listExistingFolders, chooseRecordedFolder, workFolder };
