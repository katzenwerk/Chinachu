'use strict';

const fs = require('node:fs/promises');
const https = require('node:https');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { gunzip } = require('node:zlib');

const SITE = 'https://ja.wikipedia.org';
const ACTION = SITE + '/w/api.php';
const REST = SITE + '/w/rest.php/v1';
const AGENT = 'ChinachuDramaDictionary/1.0 (https://github.com/katzenwerk/Chinachu)';
const REQUEST_INTERVAL = 1050;
const COOLDOWN = 5000;
const unzip = promisify(gunzip);
const quote = text => encodeURIComponent(text).replace(/[!'()*]/gu, letter => '%' + letter.charCodeAt(0).toString(16).toUpperCase());

class ApiFailure extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

class StopFetch extends Error {}

async function request(url, signal) {
	const timeout = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
	for (let redirects = 0; redirects <= 5; redirects++) {
		const response = await new Promise((resolve, reject) => {
			https.get(url, {
				signal: timeout,
				headers: { 'User-Agent': AGENT, Accept: 'application/json', 'Accept-Encoding': 'gzip' }
			}, resolve).once('error', reject);
		});
		const status = response.statusCode;
		if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
			response.destroy();
			url = new URL(response.headers.location, url);
			continue;
		}
		if (status < 200 || status >= 300) {
			response.destroy();
			return { status, headers: response.headers };
		}
		const chunks = [];
		for await (const chunk of response) chunks.push(chunk);
		return { status, headers: response.headers, payload: Buffer.concat(chunks) };
	}
	throw new Error('Too many Wikipedia redirects');
}

function retryDelay(header, minimum) {
	let milliseconds = typeof header === 'string' && header.trim() ? Number(header) * 1000 : NaN;
	if (Number.isNaN(milliseconds)) milliseconds = Date.parse(header) - Date.now();
	return Math.max(minimum, Number.isFinite(milliseconds) ? milliseconds : COOLDOWN);
}

async function readCached(filename) {
	try {
		return JSON.parse(await fs.readFile(filename, 'utf8'));
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
		return null;
	}
}

async function writeCached(filename, value) {
	const temporary = filename + '.part';
	await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n');
	await fs.rename(temporary, filename);
}

function htmlRevision(value, id) {
	if (value?.id !== id || typeof value.html !== 'string' || !value.title) return null;
	const received = value.latest?.id;
	return Number.isInteger(received) && received > 0 ? received : null;
}

class WikipediaClient {
	constructor({ cache, seedCache, retainedCache, requestAfter = 0 }, signal, transport = request) {
		this.cache = cache;
		this.seedCache = seedCache;
		this.retainedCache = retainedCache;
		this.signal = signal;
		this.transport = transport;
		this.nextRequest = performance.now() + Math.max(REQUEST_INTERVAL, requestAfter - Date.now());
		this.retryAfter = null;
		this.stats = {};
		this.failures = 0;
	}

	count(name, amount = 1) {
		this.stats[name] = (this.stats[name] || 0) + amount;
	}

	requestDeadline(now = performance.now()) {
		return this.nextRequest > now ? Math.ceil(Date.now() + this.nextRequest - now) : 0;
	}

	async get(url) {
		const action = url.startsWith(ACTION);
		for (let attempt = 0; attempt < 2; attempt++) {
			const wait = this.nextRequest - performance.now();
			if (wait > 0) await delay(Math.ceil(wait), undefined, { signal: this.signal });
			this.signal.throwIfAborted();
			const start = performance.now();
			this.nextRequest = start + REQUEST_INTERVAL;
			this.count('requests');
			this.count(action ? 'action' : 'rest');
			let status, message, finished;
			let retry = 0;
			let serverLimited = false;
			try {
				const response = await this.transport(url, this.signal);
				const retryAfter = response.headers['retry-after'];
				if (response.status >= 200 && response.status < 300) {
					this.count('download_bytes', response.payload.length);
					const compressed = response.headers['content-encoding']?.trim().toLowerCase() === 'gzip';
					const payload = compressed ? await unzip(response.payload) : response.payload;
					const record = JSON.parse(payload.toString('utf8'));
					if (!Object.hasOwn(record, 'error')) {
						this.failures = 0;
						this.retryAfter = null;
						return record;
					}
					status = record.error.code;
					message = JSON.stringify(record.error);
					if (action && status === 'maxlag') {
						serverLimited = true;
						retry = retryDelay(retryAfter, COOLDOWN);
					} else if (status === 'ratelimited') {
						retry = COOLDOWN;
					}
				} else {
					status = response.status;
					message = 'Wikipedia HTTP ' + status;
					this.count('http_' + status);
					if ([429, 503].includes(status) || [502, 504].includes(status) && retryAfter) {
						serverLimited = true;
						retry = retryDelay(retryAfter, REQUEST_INTERVAL);
					}
				}
			} catch (error) {
				this.signal.throwIfAborted();
				status = 'transport';
				message = error.message;
				retry = COOLDOWN;
			} finally {
				finished = performance.now();
				const elapsed = finished - start;
				this.count('request_seconds', elapsed / 1000);
				if (action && elapsed > 1000) this.nextRequest = Math.max(this.nextRequest, finished + COOLDOWN);
			}
			if (status !== 404 && status !== 410) this.failures++;
			if (serverLimited) {
				this.nextRequest = Math.max(this.nextRequest, finished + retry);
				this.retryAfter = this.requestDeadline(finished);
				if (attempt || retry > 60_000 || this.failures >= 3) {
					throw new StopFetch(message + '; retry deadline ' + this.retryAfter);
				}
			}
			if (this.failures >= 3) throw new StopFetch('three consecutive request failures');
			if (retry && !attempt) {
				this.nextRequest = Math.max(this.nextRequest, finished + retry);
				continue;
			}
			throw new ApiFailure(status, message);
		}
	}

	action(params) {
		return this.get(ACTION + '?' + new URLSearchParams({
			action: 'query', format: 'json', formatversion: 2, maxlag: 5, ...params
		}));
	}

	async revisions(titles) {
		const pages = new Map();
		for (let start = 0; start < titles.length; start += 25) {
			const batch = titles.slice(start, start + 25);
			const { query } = await this.action({ titles: batch.join('|'), prop: 'revisions|pageprops',
				rvprop: 'ids|timestamp', redirects: 1 });
			const redirects = new Map(['normalized', 'redirects', 'converted']
				.flatMap(field => (query[field] || []).map(({ from, to }) => [from, to])));
			const byTitle = new Map(query.pages.map(page => [page.title, page]));
			for (const title of batch) {
				let resolved = title;
				const seen = new Set();
				while (redirects.has(resolved) && !seen.has(resolved)) {
					seen.add(resolved);
					resolved = redirects.get(resolved);
				}
				pages.set(title, byTitle.get(resolved) || { title: resolved, missing: true });
			}
		}
		return pages;
	}

	async pageIds(ids) {
		const result = new Map();
		for (let start = 0; start < ids.length; start += 40) {
			const { query } = await this.action({ pageids: ids.slice(start, start + 40).join('|'),
				prop: 'revisions|pageprops', rvprop: 'ids|timestamp' });
			for (const page of query.pages) {
				if (Object.hasOwn(page, 'pageid') && !Object.hasOwn(page, 'missing')) result.set(page.pageid, page);
			}
		}
		return result;
	}

	async html(page) {
		this.signal.throwIfAborted();
		const id = page.pageid;
		const revision = page.revisions[0].revid;
		const name = 'page-' + id + '-' + revision + '.json';
		const candidates = [
			this.retainedCache && path.join(this.retainedCache, 'page-' + id + '.json'),
			this.seedCache && path.join(this.seedCache, name),
			path.join(this.cache, name)
		];
		for (const filename of candidates) {
			if (!filename) continue;
			const value = await readCached(filename);
			if (htmlRevision(value, id) === revision) {
				this.count('revision_hits');
				return value;
			}
		}
		const value = await this.get(REST + '/page/' + quote(page.title.replaceAll(' ', '_')) + '/with_html');
		const received = htmlRevision(value, id);
		if (received === null || received < revision) {
			throw new ApiFailure('revision', 'Wikipedia HTML identity could not be verified (page ' + id + ', revision ' + revision + ')');
		}
		if (received !== revision) this.count('revision_races');
		await writeCached(path.join(this.cache, 'page-' + id + '-' + received + '.json'), value);
		return value;
	}

	async retain(page) {
		if (!this.retainedCache) return;
		await fs.mkdir(this.retainedCache, { recursive: true, mode: 0o700 });
		await writeCached(path.join(this.retainedCache, 'page-' + page.id + '.json'), page);
	}
}

function sourceInfo(page) {
	const revision = page.latest || {};
	return { page_id: page.id, title: page.title, revision_id: revision.id ?? null,
		updated_at: revision.timestamp ?? null, license: page.license ?? null,
		url: SITE + '/wiki/' + quote(page.title.replaceAll(' ', '_')),
		revision_url: SITE + '/w/index.php?oldid=' + (revision.id ?? 'None') };
}

module.exports = { WikipediaClient, ApiFailure, StopFetch, sourceInfo };
