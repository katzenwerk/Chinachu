'use strict';

// DLNA サーバー（Gerbera など）に録画のサムネイルを渡すためのリンクを管理する。
// data/.dlna-art/<録画ファイル名から拡張子を除いたもの>.jpg を、
// data/thumbnails/<録画ID>.jpg（まだ無ければ代わりの画像）へのシンボリックリンクとして置く。
// サーバーは取り込み時にこの名前で画像を探し、配信のたびにリンクをたどる。
// 改名の前に新しい名前のリンクを置けば取り込みに間に合い、
// サムネイルができたらリンクの向き先を替えるだけで差し替わる。

const fs = require('fs');
const path = require('path');

const LINK_DIR = path.join('data', '.dlna-art');
const THUMBNAIL_DIR = path.join('data', 'thumbnails');
const PLACEHOLDER = path.join(__dirname, 'dlna-placeholder.jpg');
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function enabled(config) {
	return config && config.dlnaThumbnailLinkEnabled === true;
}

function linkDir(root) {
	return path.join(root, LINK_DIR);
}

function linkName(recordedPath) {
	const name = path.basename(String(recordedPath || ''));
	const stem = path.extname(name) ? name.slice(0, -path.extname(name).length) : name;
	return stem && stem !== '.' && stem !== '..' ? stem + '.jpg' : null;
}

function linkPath(root, recordedPath) {
	const name = linkName(recordedPath);
	return name ? path.join(linkDir(root), name) : null;
}

// サーバーは別のユーザーで動くので、フォルダは umask によらず読めるようにする。
function ensureDir(root) {
	const dir = linkDir(root);
	fs.mkdirSync(dir, { recursive: true });
	fs.chmodSync(dir, 0o755);
	return dir;
}

function targetFor(root, id) {
	const value = String(id || '');
	if (ID_PATTERN.test(value)) {
		const thumbnail = path.join(root, THUMBNAIL_DIR, value + '.jpg');
		if (fs.existsSync(thumbnail)) return thumbnail;
	}
	return PLACEHOLDER;
}

function isOurLink(file) {
	try { return fs.lstatSync(file).isSymbolicLink(); }
	catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// 一時名でリンクを作ってから rename で置き換える。リンクが無い瞬間を作らない。
function place(root, recordedPath, id) {
	if (!linkPath(root, recordedPath)) return null;
	ensureDir(root);
	return placeInDir(root, recordedPath, id);
}

// フォルダが用意できている前提で置く。全件をそろえるときは、フォルダの用意を最初の1回で済ませる。
function placeInDir(root, recordedPath, id) {
	const file = linkPath(root, recordedPath);
	if (!file) return null;
	if (fs.existsSync(file) && !isOurLink(file)) return null; // 利用者が置いたファイルは触らない。
	const target = path.relative(path.dirname(file), targetFor(root, id));
	try { if (fs.readlinkSync(file) === target) return file; } catch (_) {}
	const temporary = path.join(path.dirname(file), '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2));
	fs.symlinkSync(target, temporary);
	try { fs.renameSync(temporary, file); }
	catch (error) { try { fs.unlinkSync(temporary); } catch (_) {} throw error; }
	return file;
}

function remove(root, recordedPath) {
	const file = linkPath(root, recordedPath);
	if (!file || !isOurLink(file)) return false;
	fs.unlinkSync(file);
	return true;
}

// 改名のあと、名前が変わったときだけ古い名前のリンクを外す。
function moved(root, source, target) {
	return linkName(source) !== linkName(target) ? remove(root, source) : false;
}

function liveRows(recorded) {
	return (Array.isArray(recorded) ? recorded : []).filter(row => row && typeof row.recorded === 'string' && row.recorded &&
		row.deleted !== true && row.cleanupState !== 'deleted');
}

// 台帳に合わせてリンクをそろえる。無効なら置いたリンクをすべて外す。
// 1件のリンクを置けなくても（名前が長すぎるなど）、残りの録画は続けてそろえる。
function sync(root, recorded, config) {
	const dir = linkDir(root);
	const wanted = new Set();
	const failed = [];
	let placed = 0;
	if (enabled(config)) {
		ensureDir(root);
		for (const row of liveRows(recorded)) {
			try {
				const file = placeInDir(root, row.recorded, row.id);
				if (file) { wanted.add(path.basename(file)); placed++; }
			} catch (error) {
				failed.push({ recorded: row.recorded, message: error.message });
				// A link already there for this recording stays.
				const name = linkName(row.recorded);
				if (name) wanted.add(name);
			}
		}
	}
	let names;
	try { names = fs.readdirSync(dir); }
	catch (error) { if (error.code === 'ENOENT') return { placed, removed: 0, failed }; throw error; }
	let removed = 0;
	for (const name of names) {
		if (wanted.has(name)) continue;
		const file = path.join(dir, name);
		if (isOurLink(file)) { fs.unlinkSync(file); removed++; }
	}
	return { placed, removed, failed };
}

module.exports = { enabled, linkDir, linkName, linkPath, place, remove, moved, sync, PLACEHOLDER };
