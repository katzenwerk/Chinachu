'use strict';

const fs = require('node:fs/promises');
const { isDeepStrictEqual: equal } = require('node:util');
const { WikipediaClient, ApiFailure, StopFetch, sourceInfo } = require('./drama-wikipedia-client');
const { CATALOG_EXCLUDED, NOT_WORK, discover, splitArticles } = require('./drama-wikipedia-discovery');
const { extractArticle, candidateIdentity, candidateKey, priorCandidates } = require('./drama-wikipedia-article');
const { key, norm, yearIn, explicitSeason, parseHtml, tableContext } = require('./drama-wikipedia-tables');

const EXTRACTOR_REVISION = 3;
const readyForAlias = state => ['missing', 'unresolved', 'excluded'].includes(state);
const hasPage = page => page && Object.hasOwn(page, 'pageid');
const isDisambiguation = page => Object.hasOwn(page?.pageprops || {}, 'disambiguation');

function* aliasTitles(seed) {
	if (seed.bangumi?.length !== 1) return;
	const used = new Set([key(seed.title), key(seed.name)]);
	const [work] = seed.bangumi;
	for (const raw of [work.title, ...work.aliases]) {
		const title = norm(raw);
		const normalized = key(title);
		if (!normalized || used.has(normalized) || /[|\x00-\x1f]/u.test(title) ||
			NOT_WORK.test(title) || CATALOG_EXCLUDED.test(title)) continue;
		const year = yearIn(title);
		const season = explicitSeason(title);
		if (year && year !== seed.year || season && seed.season && season !== seed.season) continue;
		used.add(normalized);
		yield title;
	}
}

function confirmedCandidates(editions) {
	return new Set(editions.flatMap(edition => (edition.candidates || []).map(identity => JSON.stringify(identity))));
}

function wikipediaSeed(seed, confirmed) {
	return seed.routes?.some(route => route !== 'bangumi') ||
		!Object.hasOwn(seed, 'routes') && (seed.listed ?? true) ||
		confirmed.has(candidateKey(seed));
}

async function processSeeds(client, seeds, state, emit, aliases, bangumiEnabled) {
	const { known, revisions, idRevisions, seen, loadKnown } = state;
	const results = new Map();
	const priorIds = new Map();
	// A confirmed alias's page ID takes precedence over a new title lookup.
	if (!aliases) {
		for (const record of known.values()) {
			const ready = confirmedCandidates(record.editions);
			const excluded = new Set(record.unconfirmed.filter(item => item.state === 'excluded').map(item => JSON.stringify(item.key)));
			for (const seed of record.seeds) {
				const id = candidateKey(seed);
				if (ready.has(id) || excluded.has(id) && !priorIds.has(id)) priorIds.set(id, record.id);
			}
		}
	}
	const ids = Array.from(new Set(seeds.map(seed => priorIds.get(candidateKey(seed)))
		.filter(id => id !== undefined && !idRevisions.has(id)))).sort((a, b) => a - b);
	if (ids.length) {
		const batch = await client.pageIds(ids);
		for (const id of ids) idRevisions.set(id, batch.get(id) || null);
		for (const page of batch.values()) {
			const normalized = key(page.title);
			if (!revisions.has(normalized)) revisions.set(normalized, page);
		}
	}
	const lookupTitle = seed => aliases ? seed.lookupTitle : seed.title;
	const titles = new Map();
	for (const seed of seeds) {
		const previous = idRevisions.get(priorIds.get(candidateKey(seed)));
		if (previous && !isDisambiguation(previous)) continue;
		const title = lookupTitle(seed);
		const normalized = key(title);
		if (!revisions.has(normalized) && !titles.has(normalized)) titles.set(normalized, title);
	}
	if (titles.size) {
		const lookedUp = await client.revisions(Array.from(titles.values()));
		for (const [normalized, title] of titles) revisions.set(normalized, lookedUp.get(title));
		for (const page of lookedUp.values()) {
			if (!hasPage(page)) continue;
			if (!idRevisions.has(page.pageid)) idRevisions.set(page.pageid, page);
			const normalized = key(page.title);
			if (!revisions.has(normalized)) revisions.set(normalized, page);
		}
	}
	const byPage = new Map();
	const resolved = new Map();
	for (const seed of seeds) {
		const identity = candidateKey(seed);
		const prior = priorIds.get(identity);
		let candidate = idRevisions.get(prior);
		if (!candidate || isDisambiguation(candidate)) candidate = revisions.get(key(lookupTitle(seed)));
		if (!hasPage(candidate) || isDisambiguation(candidate)) {
			const status = hasPage(candidate) ? 'unresolved' : 'missing';
			results.set(identity, status);
			if (!aliases) emit({ event: status, seed, pageId: prior ?? null });
			continue;
		}
		const pageId = candidate.pageid;
		if (!seen.has(identity)) seen.set(identity, new Set());
		if (aliases && seen.get(identity).has(pageId)) {
			results.set(identity, 'unresolved');
			continue;
		}
		seen.get(identity).add(pageId);
		if (!byPage.has(pageId)) byPage.set(pageId, []);
		byPage.get(pageId).push(seed);
		resolved.set(pageId, candidate);
	}
	loadKnown(byPage.keys());
	const relatedIds = new Set(Array.from(byPage.keys()).flatMap(id => (known.get(id)?.related || []).map(source => source.page_id)));
	const unseen = Array.from(relatedIds).filter(id => !resolved.has(id) && !idRevisions.has(id)).sort((a, b) => a - b);
	if (unseen.length) {
		const batch = await client.pageIds(unseen);
		for (const id of unseen) idRevisions.set(id, batch.get(id) || null);
	}
	const linkedMetadata = new Map(Array.from(relatedIds, id => [id, resolved.get(id) || idRevisions.get(id)]));
	const relatedByTitle = new Map([...resolved.values(), ...linkedMetadata.values()].filter(Boolean).map(page => [page.title, page]));

	for (const [pageId, group] of byPage) {
		client.signal.throwIfAborted();
		const page = resolved.get(pageId);
		const revision = page.revisions[0].revid;
		const previous = known.get(pageId);
		const oldSeeds = previous?.seeds || [];
		const previousEditions = previous?.editions || [];
		const unconfirmedPrior = previous?.unconfirmed || [];
		const existing = new Map(oldSeeds.map(seed => [candidateKey(seed), seed]));
		const linkedUnchanged = (previous?.related || []).every(source =>
			linkedMetadata.get(source.page_id)?.revisions?.[0]?.revid === source.revision_id);
		if (previous?.revision === revision && previous.extractor === EXTRACTOR_REVISION && linkedUnchanged &&
			!aliases && group.every(seed => {
				const old = existing.get(candidateKey(seed));
				return old && (!seed.listed || old.listed && old.network === seed.network);
			})) {
			const candidates = priorCandidates(group, previousEditions, unconfirmedPrior);
			for (const { seed, state, editionKeys } of candidates) {
				const identity = candidateKey(seed);
				const unchanged = state === 'excluded' && equal(existing.get(identity).bangumi, seed.bangumi);
				results.set(identity, editionKeys.length ? 'ready' : unchanged ? 'excluded_unchanged' : state);
			}
			emit({ event: 'unchanged', pageId, seeds: candidates });
			continue;
		}
		const byIdentity = new Map(existing);
		for (const seed of group) {
			const identity = candidateKey(seed);
			byIdentity.set(identity, { ...byIdentity.get(identity), ...seed });
		}
		let allSeeds = Array.from(byIdentity.values());
		const knownCandidates = bangumiEnabled ? null : confirmedCandidates(previousEditions);
		const extractSeeds = bangumiEnabled ? allSeeds : allSeeds.filter(seed => wikipediaSeed(seed, knownCandidates));
		try {
			const obj = await client.html(page);
			const root = parseHtml(obj.html);
			const entries = tableContext(root);
			let related = [];
			async function loadRelated() {
				related = await splitArticles(client, obj, extractSeeds, relatedByTitle, root);
				if (related.length) await client.retain(obj);
				return related;
			}
			let [editions, candidates, removeEditions] = await extractArticle(obj, entries, loadRelated, extractSeeds,
				previousEditions, (name, count) => client.count(name, count));
			const groupKeys = new Set(group.map(candidateKey));
			const confirmed = new Set();
			for (const { seed, editionKeys, state } of candidates) {
				const identity = candidateKey(seed);
				if (!groupKeys.has(identity)) continue;
				results.set(identity, editionKeys.length ? 'ready' : state);
				if (editionKeys.length) confirmed.add(identity);
			}
			if (aliases) {
				// A rejected alias cannot establish that a different edition disappeared.
				if (!confirmed.size) continue;
				const retained = id => existing.has(id) || confirmed.has(id);
				allSeeds = allSeeds.filter(seed => retained(candidateKey(seed)));
				candidates = candidates.filter(item => retained(candidateKey(item.seed)));
				removeEditions = [];
				client.count('alias_hits', confirmed.size);
			}
			const unconfirmed = candidates.filter(item => !item.editionKeys.length)
				.map(item => ({ key: candidateIdentity(item.seed), state: item.state }));
			if (!bangumiEnabled) {
				const checked = new Set(extractSeeds.map(candidateKey));
				unconfirmed.push(...unconfirmedPrior.filter(item => !checked.has(JSON.stringify(item.key))));
			}
			const source = { ...sourceInfo(obj), extractor: EXTRACTOR_REVISION, unconfirmed_candidates: unconfirmed };
			const currentEditions = new Map(previousEditions.filter(edition => !removeEditions.includes(edition.key))
				.map(edition => [edition.key, edition]));
			for (const { key, seed, metadata } of editions) {
				currentEditions.set(key, { key, title: seed.name, season: seed.season, firstAirDate: metadata.first_air_date,
					identity: metadata.broadcast_identity, candidates: metadata.candidate_keys });
			}
			related = related.map(sourceInfo);
			known.set(pageId, { id: pageId, revision: obj.latest.id, extractor: EXTRACTOR_REVISION, seeds: allSeeds,
				editions: Array.from(currentEditions.values()), unconfirmed, related });
			emit({ event: 'page', source, seeds: allSeeds, candidates, editions, removeEditions, related });
		} catch (error) {
			if (!(error instanceof ApiFailure)) throw error;
			for (const seed of group) results.set(candidateKey(seed), 'failed');
			emit({ event: 'failed', seeds: group, message: error.message, retryAfter: client.retryAfter });
		}
	}
	return results;
}

async function processArticles(client, instruction, readArticles, emit) {
	const { articleIds, bangumiEnabled } = instruction;
	const known = new Map();
	const tried = new Set();
	function loadKnown(ids) {
		const missing = Array.from(new Set(ids)).filter(id => !tried.has(id)).sort((a, b) => a - b);
		for (const id of missing) tried.add(id);
		if (!missing.length) return;
		for (const article of readArticles(missing)) {
			known.set(article.id, article);
			client.count('known_articles');
		}
	}
	loadKnown(articleIds);
	let seeds = instruction.seeds;
	if (!bangumiEnabled) {
		const confirmed = confirmedCandidates(Array.from(known.values()).flatMap(article => article.editions));
		seeds = seeds.filter(seed => wikipediaSeed(seed, confirmed));
	}
	const state = { known, revisions: new Map(), idRevisions: new Map(), seen: new Map(), loadKnown };
	let results = await processSeeds(client, seeds, state, emit, false, bangumiEnabled);
	if (!bangumiEnabled) return;
	let fallback = seeds.filter(seed => readyForAlias(results.get(candidateKey(seed)))).map(seed => [seed, aliasTitles(seed)]);
	while (fallback.length) {
		const wave = [];
		for (const [seed, aliases] of fallback) {
			const { value } = aliases.next();
			if (value) wave.push({ ...seed, lookupTitle: value });
		}
		if (!wave.length) break;
		try {
			results = await processSeeds(client, wave, state, emit, true, true);
		} catch (error) {
			if (!(error instanceof ApiFailure)) throw error;
			emit({ event: 'failed', seeds: wave, message: error.message, retryAfter: client.retryAfter });
			break;
		}
		fallback = fallback.filter(([seed]) => readyForAlias(results.get(candidateKey(seed))));
	}
}

async function runWikipedia(instruction, signal, onEvent, readArticles) {
	signal.throwIfAborted();
	await fs.mkdir(instruction.cache, { recursive: true });
	const client = new WikipediaClient(instruction, signal);
	const emit = event => {
		signal.throwIfAborted();
		onEvent(event);
	};
	try {
		if (instruction.catalogs) {
			for (const { year, bangumi } of instruction.catalogs) {
				try {
					const [entries, sources] = await discover(client, year, bangumi);
					emit({ event: 'discovered', year, entries, sources });
				} catch (error) {
					if (!(error instanceof ApiFailure)) throw error;
					emit({ event: 'error', year, message: error.message });
				}
			}
		} else {
			await processArticles(client, instruction, readArticles, emit);
		}
	} catch (error) {
		if (!(error instanceof ApiFailure) && !(error instanceof StopFetch)) throw error;
		emit({ event: 'error', message: error.message, retryAfter: client.retryAfter, stopBatch: error instanceof StopFetch });
	} finally {
		if (!signal.aborted) {
			if (client.stats.requests) emit({ event: 'cooldown', requestAfter: client.requestDeadline() });
			emit({ event: 'metrics', ...client.stats });
		}
	}
}

module.exports = { runWikipedia };
