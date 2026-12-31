'use strict';

// Writes what Gerbera needs to show the recordings as Chinachu knows them into data/gerbera: the script
// that lays out the list, the transcoding and live commands and settings to copy. Written at every start of the WUI,
// so that the script always fits the table (dlna-table.js) and the recording destinations.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const storageHealth = require('./storage-health');
const mirakurunConnection = require('./mirakurun-connection');

const SOURCE = path.join(__dirname, '..', 'dlna');
const xml = value => String(value).replace(/[&<>"]/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character]);
// The same server keeps its identity, or players would see a new one each time.
function serverId(root) {
	const hash = createHash('sha256').update(os.hostname() + '\n' + root).digest('hex');
	return [hash.slice(0, 8), hash.slice(8, 12), '5' + hash.slice(13, 16), 'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

// Characters a PS3 cannot show, by code: the squared marks of broadcast titles, and the small katakana for Ainu.
function marks() {
	const table = {};
	for (const [first, last] of [[0x1F130, 0x1F14F], [0x1F200, 0x1F23B]]) for (let code = first; code <= last; code++) {
		const character = String.fromCodePoint(code), plain = character.normalize('NFKC');
		if (plain !== character) table[code] = '[' + plain + ']';
	}
	[...'クシストヌハヒフヘホムラリルレロ'].forEach((character, index) => { table[0x31F0 + index] = character; });
	return table;
}

const MARKS = marks();
// A title as the list shows it (cShown in dlna/gerbera.js).
const shown = text => Array.from(String(text), character => MARKS[character.codePointAt(0)] || character).join('').replace(/フ\u309A/gu, 'プ');

const liveFolder = root => path.join(root, 'data', 'gerbera', 'live');
const shell = value => "'" + String(value).replace(/'/gu, "'\\''") + "'";
// The arguments of curl for the Mirakurun of the settings, up to /api.
function mirakurunArguments(config) {
	const client = { basePath: '/api' };
	mirakurunConnection.configureClient(client, config);
	if (client.socketPath) return '--unix-socket ' + shell(client.socketPath) + ' ' + shell('http://localhost' + client.basePath);
	return shell('http://' + client.host + (client.port ? ':' + client.port : '') + client.basePath);
}

function files(root, config) {
	const read = name => fs.readFileSync(path.join(SOURCE, name), 'utf8');
	const destinations = storageHealth.getDestinations(config).map(item => ({ path: path.resolve(root, item.path).replace(/\/+$/u, '') + '/', name: item.name }));
	const roots = destinations.slice().sort((a, b) => b.path.length - a.path.length);
	// A destination inside another is already read with it.
	const scanned = destinations.filter(item => !destinations.some(other => other.path !== item.path && item.path.startsWith(other.path)));
	const values = {
		DATA: xml(path.join(root, 'data')), UDN: serverId(root), NAME: xml(os.hostname()),
		AUTOSCAN: scanned.map(item => '      <directory location="' + xml(item.path.slice(0, -1)) +
			'" mode="timed" import-mode="grb" interval="1800" recursive="yes" hidden-files="no" />').join('\n')
	};
	return [
		['js/chinachu.js', read('gerbera.js').replace('__CHINACHU_ROOTS__', () => JSON.stringify(roots.map(item => [item.path, item.name])))
			.replace('__CHINACHU_MARKS__', () => JSON.stringify(MARKS)), 0o644],
		['config.xml', read('gerbera-config.xml').replace(/__(DATA|UDN|NAME|AUTOSCAN)__/gu, (_, name) => values[name]), 0o644],
		['transcode.sh', read('transcode.sh'), 0o755],
		['live.sh', read('live.sh').replace('__MIRAKURUN__', () => mirakurunArguments(config)), 0o755]
	];
}

// Gerbera runs as another user, so everything is readable by all.
function write(root, config) {
	const folder = path.join(root, 'data', 'gerbera');
	for (const directory of [folder, path.join(folder, 'js'), liveFolder(root)]) {
		fs.mkdirSync(directory, { recursive: true });
		fs.chmodSync(directory, 0o755);
	}
	for (const [name, text, mode] of files(root, config)) {
		const file = path.join(folder, name), temporary = path.join(folder, '.' + path.basename(name) + '.tmp');
		fs.writeFileSync(temporary, text);
		fs.chmodSync(temporary, mode);
		fs.renameSync(temporary, file);
	}
}

// Before thorn.57 the thumbnails were given as links in data/.dlna-art.
function removeOldLinks(root) {
	const folder = path.join(root, 'data', '.dlna-art');
	let entries;
	try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
	catch (error) { if (error.code === 'ENOENT') return; throw error; }
	for (const entry of entries) if (entry.isSymbolicLink()) fs.unlinkSync(path.join(folder, entry.name));
	if (entries.every(entry => entry.isSymbolicLink())) fs.rmdirSync(folder);
}

module.exports = { files, write, removeOldLinks, serverId, shown, liveFolder };
