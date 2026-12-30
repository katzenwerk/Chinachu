'use strict';

// Splits one recording into a file per episode. Runs in Operator's file worker, one part at a time;
// recorded-maintenance.js keeps the order and gives way to recordings between (and during) parts.
const fs = require('node:fs');
const path = require('node:path');
const chinachu = require('chinachu-common');
const { fail, sameFile } = require('./recorded-maintenance-files');
const { captureConfig } = require('./recorded-series-name');
const { openTsSplitter } = require('./ts-split');

const PREFIX = '.chinachu-split-';
const MAX_PARTS = 100;
const SYNC_BYTES = 64 * 1024 * 1024;
const temporaryName = (token, index) => PREFIX + token + '-' + index + '.part';

const text = (value, limit) => typeof value === 'string' ?
	value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, limit) : '';

// The request as the screen sends it: the work's title, and where each part starts and what it holds.
function readPlan(input) {
	const title = text(input?.title, 200);
	if (!title) fail('作品名を確認できません。', 'invalid_request');
	if (!Array.isArray(input.parts) || !input.parts.length || input.parts.length > MAX_PARTS) {
		fail('分割する位置を指定してください。', 'invalid_request');
	}
	const parts = input.parts.map((part, index) => {
		const start = part?.start;
		if (typeof start !== 'number' || !Number.isFinite(start) || start < 0 || index > 0 && !(start > input.parts[index - 1].start)) {
			fail('開始位置は、上から早い順に指定してください。', 'invalid_request');
		}
		if (part.kind === 'skip') return { start, kind: 'skip' };
		if (part.kind === 'episode' && Number.isSafeInteger(part.number) && part.number > 0) {
			return { start, kind: 'episode', number: part.number, subtitle: text(part.subtitle, 200) };
		}
		const label = text(part.label, 100);
		if (part.kind !== 'named' || !label) fail('話か名前を指定してください。', 'invalid_request');
		return { start, kind: 'named', label };
	});
	if (parts.every(part => part.kind === 'skip')) fail('書き出す話がありません。', 'invalid_request');
	return { title, parts };
}

// The recording as the ledger will hold it for one part. Its time is its own share of the broadcast,
// so it never stands for the same programme as the whole recording.
function partProgram(original, title, part, index) {
	const start = Number(original.start) + Math.round(part.start) * 1000;
	const seconds = Math.max(1, Math.round(part.seconds));
	const episode = part.kind === 'episode';
	const name = episode ? '#' + String(part.number).padStart(2, '0') + (part.subtitle ? '「' + part.subtitle + '」' : '') : part.label;
	// The notes of the whole broadcast name every episode, which would place an unnumbered part on one of them.
	return { id: String(original.programId || original.id).replace(/[^a-z0-9]/gu, '') + 'x' + (index + 1),
		channel: original.channel, start, end: start + seconds * 1000, seconds, category: original.category,
		flags: Array.isArray(original.flags) ? original.flags : [], title, fullTitle: title + ' ' + name,
		episode: episode ? part.number : null, subTitle: episode ? part.subtitle : '',
		detail: episode ? original.detail || '' : '', description: episode ? original.description || '' : '', extra: original.extra };
}

function partName(program, title, part, filename, config) {
	const { format, ...options } = captureConfig(config);
	// The work's own marks ([字] and the like) come from the original title.
	const named = { ...program, fullTitle: part.originalTitle };
	const series = part.kind === 'episode' ? { title, epgSubtitle: null, episodes: [{ number: part.number, label: null,
		subtitle: part.subtitle }] } : null;
	const extension = path.extname(filename);
	const name = chinachu.formatRecordedName(series ? named : program, format, { ...options, series, originalExtension: extension,
		requireCompleteName: true });
	if (name === null) fail('ファイル名が拡張子込みで255バイトを超えます: ' + program.fullTitle);
	if (!name || name === extension || path.basename(name) !== name) fail('ファイル名を作れません: ' + program.fullTitle);
	return name;
}

async function exists(filename) {
	try { await fs.promises.lstat(filename); return true; }
	catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Finds every cut and names every part, without writing anything.
async function checkSplit(files, target, config, input) {
	const plan = readPlan(input);
	const source = await files.file(target.registeredPath);
	const original = target.program;
	const directory = path.dirname(source.absolute);
	const file = await fs.promises.open(source.real, 'r');
	let parts;
	try {
		const splitter = await openTsSplitter(file, source.size);
		const cuts = [];
		for (const part of plan.parts) cuts.push(await splitter.findCut(part.start));
		parts = plan.parts.map((part, index) => ({ ...part, cut: cuts[index], next: cuts[index + 1] || null }));
	} finally { await file.close(); }
	const total = Number(original.recordedDurationSeconds) || Number(original.operatorActualSeconds) || Number(original.seconds);
	const names = new Map();
	for (const [index, part] of parts.entries()) {
		part.bytes = (part.next ? part.next.offset : source.size) - part.cut.offset;
		part.seconds = (part.next ? part.next.at : Math.max(total, part.cut.at + 1)) - part.cut.at;
		if (part.bytes <= 0) fail('開始位置が近すぎて分けられません。1秒以上あけてください。');
		if (part.kind === 'skip') continue;
		part.program = partProgram(original, plan.title, part, index);
		part.name = partName(part.program, plan.title, { ...part, originalTitle: original.fullTitle || original.title }, source.absolute, config);
		if (names.has(part.name)) fail('同じ名前のファイルが2つできます: ' + part.name);
		names.set(part.name, part);
	}
	const conflicts = [];
	for (const name of names.keys()) if (await exists(path.join(directory, name))) conflicts.push(name);
	const space = await fs.promises.statfs(directory);
	return { title: plan.title, directory, fingerprint: source.fingerprint, parts, conflicts,
		needBytes: parts.reduce((sum, part) => sum + (part.kind === 'skip' ? 0 : part.bytes), 0), freeBytes: space.bavail * space.bsize };
}

async function openSource(files, target, split) {
	const source = await files.file(target.registeredPath);
	if (!sameFile(source.fingerprint, split.fingerprint)) fail('確認後に録画ファイルが変更されています。');
	return source;
}

async function writeSplitPart(files, target, split, onProgress) {
	const source = await openSource(files, target, split);
	const { cut, next } = split.part;
	const input = await fs.promises.open(source.real, 'r');
	try {
		const splitter = await openTsSplitter(input, source.size);
		const output = await fs.promises.open(path.join(split.directory, temporaryName(split.token, split.index)), 'w', 0o644);
		try {
			let unsynced = 0;
			await splitter.writePart(cut, next, async data => {
				await output.writeFile(data);
				unsynced += data.length;
				if (unsynced < SYNC_BYTES) return;
				// Written out as it goes: a pile of unwritten data would hold up a recording that starts now.
				await output.datasync();
				onProgress(unsynced);
				unsynced = 0;
			});
			await output.sync();
		} finally { await output.close(); }
	} finally { await input.close(); }
	return {};
}

// Gives every part its name and enters it in the recordings, the way an imported TS is entered.
async function finishSplit(root, files, target, split, beforeCommit) {
	const { registerTsBatch } = require('./recorded-ts-import');
	await openSource(files, target, split);
	// Asked before the first name is given: from here on nothing interrupts, so no named file is left out of the ledger.
	if (!await beforeCommit()) return { status: 'deferred' };
	const placed = [];
	const undo = async () => {
		// Back to the unfinished name, never deleted here: the leftovers are cleared by their own name.
		for (const item of placed.splice(0)) await fs.promises.rename(item.path, item.temporary);
	};
	try {
		for (const { index, name, program, seconds } of split.parts) {
			const item = { temporary: path.join(split.directory, temporaryName(split.token, index)), path: path.join(split.directory, name),
				program, seconds };
			if (await exists(item.path)) fail('同じ名前のファイルがあります: ' + name);
			await fs.promises.rename(item.temporary, item.path);
			placed.push(item);
		}
		const receipts = [];
		for (const item of placed) {
			const { fingerprint } = await files.file(item.path);
			receipts.push({ status: 'ready', path: item.path, fingerprint, program: item.program, durationSeconds: item.seconds });
		}
		const result = await registerTsBatch(root, receipts, { retryStale: true, whole: true });
		if (result.status === 'deferred') { await undo(); return result; }
		const refused = result.results.find(item => item.status !== 'registered');
		if (refused) fail(refused.reason || '分けた録画を登録できませんでした。');
		return { ids: result.results.map(item => item.id) };
	} catch (error) {
		await undo();
		throw error;
	}
}

// Files left by a split that did not finish. `live` are the tokens of the splits still under way.
async function removeTemporary(directory, matches) {
	let removed = 0;
	for (const name of await fs.promises.readdir(directory)) {
		if (!name.startsWith(PREFIX) || !name.endsWith('.part') || !matches(name)) continue;
		await fs.promises.rm(path.join(directory, name), { force: true });
		removed++;
	}
	return removed;
}
const removeSplit = (directory, token) => removeTemporary(directory, name => name.startsWith(PREFIX + token + '-'));
const removeStale = (directory, live) => removeTemporary(directory, name => !live.some(token => name.startsWith(PREFIX + token + '-')));

module.exports = { checkSplit, writeSplitPart, finishSplit, removeSplit, removeStale };
