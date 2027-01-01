'use strict';

// Live TV in Gerbera. Each channel is a small file in data/gerbera/live that Gerbera lists as a video, and
// dlna/live.sh receives the broadcast from Mirakurun when it is played. The programme on air is written
// into the titles through the interface of Gerbera: an item keeps its number that way, so that a list
// left open on a player still plays.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { liveFolder, serverId, shown } = require('./dlna-gerbera');

const PORTS = [49152, 49153, 49154];
const RETRY = 60 * 1000;
const CHECK = 5 * 60 * 1000;
const LIVE = 'ライブ';
const TRANSCODED = '[トランスコード]';

const serviceId = channel => String(parseInt(channel.id, 36));

function time(ms) {
	return new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(11, 16);
}

// The files follow the channels of the guide. One that stays is not touched, as Gerbera would give it a new number.
function syncChannels(root, schedule) {
	if (!schedule.length) return;
	const folder = liveFolder(root);
	const wanted = new Set(schedule.map((channel, index) => String(index + 1).padStart(3, '0') + ' ' + serviceId(channel) + ' ' + channel.type + ' ' +
		String(channel.name).replace(/[/\x00-\x1F]/gu, ' ').slice(0, 60) + '.chlive'));
	const present = new Set(fs.readdirSync(folder).filter(name => name.endsWith('.chlive')));
	for (const name of present) if (!wanted.has(name)) fs.unlinkSync(path.join(folder, name));
	for (const name of wanted) if (!present.has(name)) {
		fs.writeFileSync(path.join(folder, name), 'live\n');
		fs.chmodSync(path.join(folder, name), 0o644);
	}
}

// The title of each channel now, and when the next one changes.
function titles(schedule, now) {
	const result = new Map();
	let next = Infinity;
	for (const channel of schedule) {
		let title = channel.name;
		for (const program of channel.programs || []) {
			if (program.start > now) next = Math.min(next, program.start);
			else if (program.end > now) {
				next = Math.min(next, program.end);
				title += ' ' + time(program.start) + '〜' + time(program.end) + ' ' + (program.fullTitle || program.title);
			}
		}
		result.set(serviceId(channel), shown(title));
	}
	return { titles: result, next };
}

async function request(url, options) {
	const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
	if (!response.ok) throw new Error('HTTP ' + response.status);
	return response.text();
}

// Gerbera listens on an address of this computer. Only the one with the settings of this Chinachu is used.
async function findServer(root) {
	const addresses = Object.values(os.networkInterfaces()).flat().filter(item => item.family === 'IPv4').map(item => item.address);
	const found = await Promise.all(addresses.flatMap(address => PORTS.map(async port => {
		const base = 'http://' + address + ':' + port;
		try { return (await request(base + '/description.xml')).includes('uuid:' + serverId(root)) ? base : null; } catch { return null; }
	})));
	return found.find(Boolean) || null;
}

const unescapeXml = text => text.replace(/&(lt|gt|quot|apos|amp);/gu, (_, name) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[name]);

// [{ id, title, service }] in a container.
async function browse(base, id) {
	const text = await request(base + '/upnp/control/cds', { method: 'POST',
		headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: '"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"' },
		body: '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
			'<u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"><ObjectID>' + id + '</ObjectID><BrowseFlag>BrowseDirectChildren</BrowseFlag>' +
			'<Filter>*</Filter><StartingIndex>0</StartingIndex><RequestedCount>0</RequestedCount><SortCriteria></SortCriteria></u:Browse></s:Body></s:Envelope>' });
	const list = unescapeXml(/<Result>([\s\S]*?)<\/Result>/u.exec(text)?.[1] || '');
	return [...list.matchAll(/<(container|item) id="(\d+)"[\s\S]*?<\/\1>/gu)].map(match => ({ id: match[2],
		title: unescapeXml(/<dc:title>([\s\S]*?)<\/dc:title>/u.exec(match[0])?.[1] || ''),
		service: match[1] === 'item' ? /<upnp:composer>(\d+)<\/upnp:composer>/u.exec(match[0])?.[1] : undefined }));
}

function createUpdater({ root, getSchedule, log }) {
	let timer = null;
	let running = false;
	let again = false;
	let base = null;
	let session = null;
	let done = '';
	let checked = 0;
	let lastError = '';

	const call = async values => JSON.parse(await request(base + '/interface?' + new URLSearchParams(values)));
	// Gerbera forgets the session when it restarts.
	async function rename(id, title) {
		for (const retry of [true, false]) {
			if (!session) session = (await call({ req_type: 'auth', action: 'get_sid' })).GerberaSID;
			if ((await call({ req_type: 'edit_save', object_id: id, title, GerberaSID: session })).success) return;
			session = null;
			if (!retry) throw new Error('Gerbera refused a title');
		}
	}

	// Whether every channel is in the list with its title.
	async function apply(wanted) {
		if (!base) base = await findServer(root);
		if (!base) return false;
		const live = (await browse(base, 0)).find(item => item.title === LIVE);
		if (!live) return false;
		const found = new Set();
		for (const group of await browse(base, live.id)) {
			const items = await browse(base, group.id);
			const transcoded = items.find(item => item.title === TRANSCODED);
			for (const item of items.concat(transcoded ? await browse(base, transcoded.id) : [])) {
				const title = wanted.get(item.service);
				if (title === undefined) continue;
				if (item.title !== title) await rename(item.id, title);
				found.add(item.service);
			}
		}
		return found.size === wanted.size;
	}

	function schedule(delay) {
		if (running) { again = true; return; }
		clearTimeout(timer);
		timer = setTimeout(update, delay);
		timer.unref();
	}

	async function update() {
		running = true;
		const now = Date.now();
		const { titles: wanted, next } = titles(getSchedule(), now);
		const key = JSON.stringify([...wanted]);
		try {
			if (wanted.size && (key !== done || now - checked >= CHECK)) {
				done = await apply(wanted) ? key : '';
				checked = now;
			}
			lastError = '';
		} catch (error) {
			// Gerbera may be stopped or restarting. It is looked for again at the next turn.
			base = session = null;
			done = '';
			if (lastError !== error.message) log('WARNING: live titles for Gerbera: ' + error.message);
			lastError = error.message;
		} finally { running = false; }
		if (again) { again = false; schedule(1000); }
		else schedule(Math.max(1000, Math.min(RETRY, next - Date.now() + 1000)));
	}

	return {
		// Call when the guide changed.
		schedule() {
			try { syncChannels(root, getSchedule()); }
			catch (error) { log('WARNING: live channels for Gerbera: ' + error.message); }
			schedule(1000);
		}
	};
}

module.exports = { syncChannels, titles, findServer, createUpdater };
