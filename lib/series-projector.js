'use strict';

const { isDeepStrictEqual } = require('node:util');
const matchDetailResolver = require('./match-detail-resolver');
const seriesResolver = require('./series-resolver');

function stringValue(value) {
	return typeof value === 'undefined' || value === null ? '' : String(value);
}

function addUnique(values, value) {
	value = stringValue(value);
	if (value && !values.includes(value)) values.push(value);
}

function programIds(program) {
	const ids = [];
	['id', 'recordedId', 'origId', 'programId'].forEach(field => addUnique(ids, program && program[field]));
	return ids;
}

function eventKey(program, explicitKey) {
	return stringValue(explicitKey) || matchDetailResolver.makeCanonicalKey(program) ||
		(programIds(program)[0] ? 'id:' + programIds(program)[0] : '');
}

function richness(program) {
	if (!program || typeof program !== 'object') return 0;
	return ['title', 'fullTitle', 'detail', 'description', 'subTitle', 'episode', 'category']
		.reduce((score, field) => score + (typeof program[field] !== 'undefined' && program[field] !== '' ? 1 : 0), 0) +
		(program.channel && program.channel.name ? 2 : 0);
}

function sourceReference(source, program, normalized) {
	const ids = programIds(program);
	return {
		source,
		recordedProgram: source === 'recorded' ? program : null,
		ids,
		status: normalized && normalized.status || null,
		skipped: Boolean(program && program.isSkip === true) ||
			Boolean(normalized && normalized.status === 'SKIPPED_ONLY'),
		recordedId: normalized && (normalized.recording || normalized.fileMissing || {}).recordedId ||
			program && (program.recordedId || source === 'recorded' && program.id) || null,
		deleted: Boolean(normalized?.deletion && normalized.deletion.reason !== 'recorded-missing'),
		fileMissing: normalized && normalized.fileMissing || (source === 'recorded' && program.fileMissing ? { ...program.fileMissing, recordedId: String(program.id) } : null),
		deletion: normalized && normalized.deletion || null
	};
}

function hasRecordingHistory(event) {
	return event.recordingIds.length > 0 || event.deleted || event.sources.some(reference =>
		reference.source === 'recorded' || reference.status === 'RECORDED' ||
		reference.status === 'RECORDED_UNTRACKED');
}

function hasActiveReservation(event) {
	return event.sources.some(reference => reference.source === 'reserves' && reference.skipped !== true);
}

function isCurrentReservation(event, now) {
	if (!event || !hasActiveReservation(event) || event.sources.some(row => row.source === 'recorded')) return false;
	const start = Number(event.program.start);
	const end = Number(event.program.end) || start + Number(event.program.seconds) * 1000;
	return start > 0 && (start >= now || end > now);
}

function isSkippedOnlyEvent(event) {
	return event.sources.some(reference => reference.skipped === true) &&
		!hasActiveReservation(event) && !hasRecordingHistory(event);
}

function createEvent(key, program) {
	return {
		key,
		program,
		sources: [],
		ids: [],
		recordingIds: [],
		statuses: [],
		fileMissing: null,
		deleted: false,
		deletions: []
	};
}

function mergeEvent(events, key, program, source, match) {
	if (!key) return false;
	let event = events.get(key);
	if (!event) {
		event = createEvent(key, program);
		events.set(key, event);
	} else if ((source === 'recorded' && !event.sources.some(reference => reference.source === 'recorded')) ||
		richness(program) > richness(event.program)) {
		event.program = program;
	}
	const reference = sourceReference(source, program, match);
	event.sources.push(reference);
	reference.ids.forEach(id => addUnique(event.ids, id));
	addUnique(event.recordingIds, reference.recordedId);
	addUnique(event.statuses, reference.status);
	if (reference.fileMissing) event.fileMissing = reference.fileMissing;
	if (reference.deletion && reference.deletion.reason === 'recorded-missing') event.ledgerMissing = true;
	if (reference.deleted) {
		event.deleted = true;
		event.deletions.push(reference.deletion);
	}
	return true;
}

function buildEvents(options) {
	const sources = {
		recorded: Array.isArray(options.recorded) ? options.recorded : [],
		reserves: Array.isArray(options.reserves) ? options.reserves : []
	};
	const events = new Map();
	let sourceRecords = 0;
	let unidentifiedRecords = 0;

	for (const source of ['reserves', 'recorded']) {
		for (const program of sources[source]) {
			sourceRecords++;
			if (!mergeEvent(events, eventKey(program), program, source, null)) unidentifiedRecords++;
		}
	}

	const matches = Array.isArray(options.match) ? options.match : [];
	if (matches.length) {
		for (const match of matches) {
			// Explicit deletions remain in match for recorded results, not series cards.
			if (matchDetailResolver.isExplicitDeletion(match)) continue;
			const normalized = matchDetailResolver.normalizeMatchEntry(match, { includeAnalysis: false });
			const current = events.get(normalized.key);
			// Match owns deletion/history state, never the current EPG payload.
			// A history-only event needs evidence of an actual recording.
			if (!current && !normalized.deletion && !normalized.recording &&
				!['RECORDED', 'RECORDED_UNTRACKED'].includes(normalized.status)) continue;
			if (!current && ['MISSED', 'SKIPPED_ONLY', 'RESERVED'].includes(normalized.status) && !normalized.deletion) continue;
			sourceRecords++;
			const program = current ? current.program : {
				title: normalized.fullTitle,
				fullTitle: normalized.fullTitle,
				start: normalized.start,
				end: normalized.end,
				seconds: normalized.end > normalized.start ? Math.floor((normalized.end - normalized.start) / 1000) : 0,
				channel: { id: matchDetailResolver.parseCanonicalKey(normalized.key)?.channelId || '' }
			};
			if (!mergeEvent(events, eventKey(program, normalized.key), program, 'match', normalized)) unidentifiedRecords++;
		}
	}

	for (const [key, event] of events) {
		if (isSkippedOnlyEvent(event) || (!hasActiveReservation(event) && !hasRecordingHistory(event))) events.delete(key);
		else event.program = seriesResolver.completeProgramEpisode(event.program);
	}

	return { events, sourceRecords, unidentifiedRecords };
}

const ledgerNames = ['reserves', 'recorded', 'match'];

function indexLedgers(inputs, previousInputs, previous) {
	return ledgerNames.map((name, index) => {
		if (previousInputs?.[name] === inputs[name]) return previous[index];
		const rows = new Map();
		for (const row of inputs[name]) {
			const key = name !== 'match' ? eventKey(row) :
				matchDetailResolver.parseCanonicalKey(row?.key)?.key ||
				(matchDetailResolver.isExplicitDeletion(row) ? '' : matchDetailResolver.normalizeMatchEntry(row, { includeAnalysis: false }).key);
			if (!rows.has(key)) rows.set(key, []);
			rows.get(key).push(row);
		}
		return rows;
	});
}

function ledgerDelta(indexes, previous, built) {
	const keys = new Set();
	for (const [i, index] of indexes.entries()) {
		if (index === previous[i]) continue;
		for (const key of new Set([...previous[i].keys(), ...index.keys()])) {
			if (!isDeepStrictEqual(previous[i].get(key), index.get(key))) keys.add(key);
		}
	}
	const order = new Map();
	for (const index of indexes) for (const key of index.keys()) if (!order.has(key)) order.set(key, order.size);
	const oldOrder = new Set(previous.flatMap(index => [...index.keys()]));
	const commonBefore = [...oldOrder].filter(key => order.has(key) && !keys.has(key));
	const commonAfter = [...order.keys()].filter(key => oldOrder.has(key) && !keys.has(key));
	const reordered = new Set(commonAfter.filter((key, i) => key !== commonBefore[i]));
	for (const key of reordered) keys.add(key);
	const events = new Map(built.events);
	let { sourceRecords, unidentifiedRecords } = built;
	const from = (sets, key) => Object.fromEntries(ledgerNames.map((name, i) => [name, sets[i].get(key)]));
	for (const key of keys) {
		const old = buildEvents(from(previous, key));
		const next = buildEvents(from(indexes, key));
		sourceRecords += next.sourceRecords - old.sourceRecords;
		unidentifiedRecords += next.unidentifiedRecords - old.unidentifiedRecords;
		if (next.events.has(key)) events.set(key, next.events.get(key));
		else events.delete(key);
	}
	return { keys, reordered, order, built: { events, sourceRecords, unidentifiedRecords } };
}

// Keep the adopted EPG evidence separate from recording IDs and result fields.
function placementInputs(program) {
	return {
		title: program.title, fullTitle: program.fullTitle, subTitle: program.subTitle, episode: program.episode,
		detail: program.detail, description: program.description, category: program.category, flags: program.flags,
		start: program.start, end: program.end, seconds: program.seconds,
		channel: ['id', 'nid', 'sid', 'tsid', 'type', 'name'].map(field => program.channel?.[field])
	};
}

function samePlacementInputs(left, right) {
	return isDeepStrictEqual(placementInputs(left), placementInputs(right));
}

function recordingResultView(program, detailSource) {
	return {
		recordedDurationSeconds: program.recordedDurationSeconds ?? null,
		recordedBroadcastTime: program.recordedBroadcastTime ?? null,
		operatorRecordingStart: program.operatorRecordingStart ?? null,
		operatorRecordingEnd: program.operatorRecordingEnd ?? null,
		operatorActualSeconds: program.operatorActualSeconds ?? null,
		operatorInterruptionCount: program.operatorInterruptionCount ?? null,
		operatorAbort: program.operatorAbort === true,
		operatorAbortReason: program.operatorAbortReason || null,
		operatorEndLack: program.operatorEndLack === true,
		operatorResumePending: program.operatorResumePending === true,
		mirakurunDrop: program.mirakurunDrop || null,
		tsDrop: program.tsDrop || null,
		savedTsAnalysis: program.savedTsAnalysis || null,
		recordingPathMissing: program.recordingPathMissing === true || detailSource === 'recorded' &&
			(typeof program.recorded !== 'string' || !program.recorded.trim()),
		detailSource
	};
}

function eventView(event) {
	const program = event.program || {};
	const channel = program.channel || {};
	const recordings = event.sources.filter(ref => ref.source === 'recorded');
	return {
		key: event.key,
		ids: event.ids,
		recordingIds: event.recordingIds,
		currentRecordingIds: recordings.map(ref => String(ref.recordedId)),
		sources: event.sources.map(value => value.source),
		activeReservation: hasActiveReservation(event),
		statuses: event.statuses,
		deleted: event.deleted,
		fileMissing: event.deleted ? null : event.fileMissing,
		ledgerMissing: event.ledgerMissing === true,
		deletions: event.deletions,
		broadcast: {
			channel: {
				id: channel.id || null,
				name: channel.name || null,
				type: channel.type || null,
				nid: typeof channel.nid === 'undefined' ? null : channel.nid,
				sid: typeof channel.sid === 'undefined' ? null : channel.sid,
				hasLogoData: channel.hasLogoData === true
			},
			start: Number(program.start) || null,
			end: Number(program.end) || null,
			seconds: Number(program.seconds) || null,
			title: program.title || null,
			category: program.category || null,
			fullTitle: program.fullTitle || program.title || null,
			subTitle: typeof program.subTitle === 'undefined' ? null : program.subTitle,
			episode: typeof program.episode === 'undefined' ? null : program.episode,
			flags: Array.isArray(program.flags) ? program.flags.slice() : [],
			detail: program.detail || program.description || null
		},
		recordingResult: {
			...recordingResultView(recordings[0]?.recordedProgram || program, recordings.length ? 'recorded' : null),
			fileMissing: event.deleted ? null : event.fileMissing,
			deletion: event.deleted ? event.deletions[0] || null : event.sources.find(value => value.deletion?.reason === 'recorded-missing')?.deletion || null
		},
		recordingResults: event.recordingIds.length > 1 ? Object.fromEntries(recordings.map(ref => {
			const related = event.sources.filter(source => String(source.recordedId) === String(ref.recordedId));
			return [String(ref.recordedId), {
				...recordingResultView(ref.recordedProgram, 'recorded'),
				fileMissing: related.find(source => source.fileMissing)?.fileMissing || null,
				deletion: related.find(source => source.deletion)?.deletion || null
			}];
		})) : undefined
	};
}

function automaticPlacement(event, resolution) {
	if (!resolution || !(resolution.workConfirmed || resolution.tidConfirmed)) {
		return { seriesId: null, reason: resolution && resolution.classification || 'unresolved', episodeLinks: [] };
	}
	if (resolution.selectedSeriesId && resolution.selectedTid === null) {
		return { seriesId: resolution.selectedSeriesId, tid: null,
			title: resolution.candidates.find(candidate => candidate.id === resolution.selectedSeriesId)?.title,
			reason: 'automatic-confirmed', episodeLinks: resolution.dramaEpisode?.links || [] };
	}
	const identity = resolution.episodeIdentity;
	let episodeLinks;
	if (identity && identity.status === 'multi-episode-confirmed' &&
		Array.isArray(identity.episodeNumbers) && identity.episodeNumbers.length > 1) {
		episodeLinks = identity.episodeNumbers.map((number, index) => {
			const episodeIdentity = Array.isArray(identity.episodeIdentities) && identity.episodeIdentities[index] ||
				'epg:' + number;
			return {
				key: 'ep:' + episodeIdentity,
				kind: 'episode',
				identity: episodeIdentity,
				refs: identity.refs.filter(ref => ref === 'epg:' + number || ref === 'dict:' + number),
				status: identity.status
			};
		});
	} else if (identity && identity.mergeAllowed && identity.canonicalHint) {
		episodeLinks = [{
			key: 'ep:' + identity.canonicalHint,
			kind: 'episode',
			identity: identity.canonicalHint,
			refs: identity.refs,
			status: identity.status
		}];
	} else if (identity && identity.status === 'multi-episode-container') {
		episodeLinks = [{
			key: 'multiple:' + event.key,
			kind: 'multiple-unconfirmed',
			identity: null,
			refs: identity.refs,
			status: identity.status
		}];
	} else {
		episodeLinks = [{
			key: 'unresolved:' + event.key,
			kind: identity && identity.status === 'offset-unverified' ?
				'offset-unverified' : 'episode-unresolved',
			identity: null,
			refs: identity && identity.refs || [],
			status: identity && identity.status || 'unresolved'
		}];
	}
	return {
		seriesId: 'syobocal:' + resolution.selectedTid,
		tid: resolution.selectedTid,
		reason: 'automatic-confirmed',
		episodeLinks
	};
}

const PROPAGATION_RANGE = 180 * 86400_000;
const WEEK = 7 * 86400_000;
// A rerun repeats a recent first broadcast of the same episode on the same service.
const RERUN_RANGE = 14 * 86400_000;

function propagationService(channel) {
	if (!channel) return null;
	const service = channel.nid != null && channel.sid != null ? seriesResolver.broadcastServiceIdentity({ channel }) : null;
	return service ? [service.type, service.nid, service.sid, service.tsid].join(':') : channel.id;
}

function propagationSlot(service, start) {
	return JSON.stringify([service, Math.floor(((start + 9 * 3600_000) % 86400_000) / 60000)]);
}

function propagationGroup(program, identity = seriesResolver.workIdentity(program)) {
	const service = propagationService(program.channel);
	const start = Number(program.start);
	return service && Number.isFinite(start) && identity ? JSON.stringify([propagationSlot(service, start), identity]) : null;
}

function rerunKey(program, identity) {
	const service = propagationService(program.channel);
	const episode = propagationEpisode(program);
	return service && identity && episode !== null ? JSON.stringify([service, identity, episode]) : null;
}

function propagationEpisode(program) {
	const episodes = seriesResolver.parseEpisodeNumbers(program.episode);
	return episodes.length === 1 && Number.isSafeInteger(episodes[0]) && episodes[0] > 0 ? episodes[0] : null;
}

function applyOneStepPropagation(items, options) {
	const { resolver } = options;
	const groups = new Map();
	const targetServices = new Set();
	const targetSlots = new Set();
	const ledgerStarts = new Set();
	const targetsOnly = options.anchorEvents ? new Set(items) : null;
	const manualFor = (event, resolution) => options.getManualOverride ? options.getManualOverride(event.key) :
		options.manualOverlay?.(eventView(event), resolution, automaticPlacement(event, resolution));
	const rerunAnchors = new Map();
	function addRerunAnchor(program, resolution, id) {
		const key = rerunKey(program, resolution.workIdentity || seriesResolver.workIdentity(program));
		if (!key) return;
		if (!rerunAnchors.has(key)) rerunAnchors.set(key, []);
		rerunAnchors.get(key).push({ start: Number(program.start), id });
	}
	function addAnchor(group, program, resolution, direct) {
		const id = resolution.selectedSeriesId || 'syobocal:' + resolution.selectedTid;
		group.anchors.push({ start: Number(program.start), id, program, direct });
		addRerunAnchor(program, resolution, id);
	}
	for (const item of options.anchorEvents ? items.concat(options.anchorEvents) : items) {
		const { event, resolution } = item;
		const target = !targetsOnly || targetsOnly.has(item);
		const { program } = event;
		const service = propagationService(program.channel);
		const start = Number(program.start);
		if (!service || !Number.isFinite(start)) continue;
		ledgerStarts.add(JSON.stringify([service, start]));
		if (!resolution?.workIdentity) continue;
		const slot = propagationSlot(service, start);
		const key = propagationGroup(program, resolution.workIdentity);
		if (!groups.has(key)) groups.set(key, { anchors: [], targets: [], manual: [] });
		const group = groups.get(key);
		const manual = manualFor(event, resolution);
		const manualId = manual && manual.mode !== 'auto' && manual.mode !== 'unlinked' ?
			manual.seriesId || 'syobocal:' + manual.tid : null;
		if (manualId) group.manual.push({ start, id: manualId });
		if (resolution.scheduleConflict) continue;
		if (resolution.workConfirmed || resolution.tidConfirmed) {
			const manualEpisode = manual?.episode ?? manual?.manualEpisode;
			if (manual && manual.mode !== 'auto' && (manual.mode === 'unlinked' ||
				manualId !== resolution.selectedSeriesId ||
				manualEpisode != null && resolution.episodeIdentity?.canonicalHint !== 'dict:' + manualEpisode ||
				manual.episodes?.length)) continue;
			addAnchor(group, program, resolution, Boolean(resolver.resolveDirectAnchor?.(program, resolution)));
			continue;
		}
		if (!target || options.canPropagate && !options.canPropagate(event) ||
			(manual && manual.mode !== 'auto') || !['multiple', 'no-candidate'].includes(resolution.classification)) continue;
		group.targets.push(item);
		targetServices.add(service);
		targetSlots.add(slot);
	}
	// The schedule contributes evidence only. It is never merged into the event ledger.
	if (targetSlots.size && resolver.resolveDirectAnchor) {
		for (const { programs, ...channel } of options.schedule || []) {
			const service = propagationService(channel);
			if (!targetServices.has(service)) continue;
			for (const row of programs || []) {
				const start = Number(row.start);
				if (!Number.isFinite(start) || ledgerStarts.has(JSON.stringify([service, start]))) continue;
				const slot = propagationSlot(service, start);
				if (!targetSlots.has(slot)) continue;
				const program = row.channel ? row : { ...row, channel };
				const group = groups.get(JSON.stringify([slot, seriesResolver.workIdentity(program)]));
				if (!group?.targets.some(({ event }) => start !== Number(event.program.start) &&
					Math.abs(start - event.program.start) <= PROPAGATION_RANGE)) continue;
				if (propagationService(program.channel) !== service || options.getManualOverride?.(eventKey(program))) continue;
				const resolution = resolver.resolveDirectAnchor(program);
				if (resolution) addAnchor(group, resolution.program, resolution, true);
			}
		}
	}
	// An earlier projection may have confirmed the first broadcast by propagation.
	for (const item of options.anchorEvents || []) {
		const placed = item.propagatedResolution;
		if (placed?.workConfirmed) addRerunAnchor(item.event.program, placed, placed.selectedSeriesId || 'syobocal:' + placed.selectedTid);
	}
	let propagated = 0;
	const reruns = [];
	for (const { anchors, targets, manual } of groups.values()) for (const item of targets) {
		const { event, resolution } = item;
		const { program } = event;
		const start = Number(program.start);
		const nearby = anchors.filter(anchor => anchor.start !== start && Math.abs(anchor.start - start) <= PROPAGATION_RANGE);
		const ids = new Set(nearby.map(anchor => anchor.id));
		if (ids.size !== 1) {
			if (resolution.classification === 'multiple') reruns.push(item);
			continue;
		}
		const id = ids.values().next().value;
		let resolved;
		if (resolution.classification === 'multiple') {
			if (!resolution.competitiveSeriesIds?.includes(id)) continue;
			resolved = resolver.resolveWithHistory?.(program, id);
		} else {
			const episode = propagationEpisode(program);
			if (episode === null || manual.some(binding => binding.id !== id && Math.abs(binding.start - start) <= PROPAGATION_RANGE)) continue;
			const compatibleAnchor = nearby.some(anchor => {
				const anchorEpisode = propagationEpisode(anchor.program);
				return anchor.direct && anchorEpisode !== null &&
					anchorEpisode - episode === (anchor.start - start) / WEEK &&
					resolver.sameBroadcastEdition(program, anchor.program);
			});
			if (!compatibleAnchor) continue;
			if (options.workRuleOverlay?.(eventView(event), resolution, automaticPlacement(event, resolution))?.mode === 'work-rule') continue;
			resolved = resolver.resolveWithHistoryCandidate?.(program, id);
		}
		if (!resolved?.workConfirmed || resolved.selectedSeriesId !== id) continue;
		if (options.programExplorer) {
			const observed = resolver.resolveExploration?.(program, options.programExplorer, resolution);
			if (observed?.tidConfirmed) { item.resolution = observed; continue; }
		}
		item.resolution = resolved;
		item.propagated = true;
		propagated++;
		addRerunAnchor(program, resolved, id);
	}
	// Same service, same episode number, within two weeks after a confirmed broadcast.
	for (const item of reruns) {
		const { event, resolution } = item;
		const { program } = event;
		const start = Number(program.start);
		const ids = new Set((rerunAnchors.get(rerunKey(program, resolution.workIdentity)) || [])
			.filter(anchor => anchor.start < start && start - anchor.start <= RERUN_RANGE).map(anchor => anchor.id));
		if (ids.size !== 1) continue;
		const id = ids.values().next().value;
		if (!resolution.competitiveSeriesIds?.includes(id)) continue;
		const resolved = resolver.resolveWithHistory?.(program, id);
		if (!resolved?.workConfirmed || resolved.selectedSeriesId !== id) continue;
		item.resolution = resolved;
		item.propagated = true;
		propagated++;
	}
	return propagated;
}

function normalizeManualPlacement(value, automatic) {
	if (!value || value.mode === 'auto') return automatic;
	if (value.mode === 'unlinked') {
		return { seriesId: null, reason: 'manual-unlinked', episodeLinks: [] };
	}
	if (value.mode !== 'override' || !stringValue(value.seriesId)) return automatic;
	return {
		seriesId: stringValue(value.seriesId),
		title: value.title || null,
		tid: value.tid == null ? null : Number(value.tid),
		reason: 'manual-override',
		manualDramaEpisodes: value.manualDramaEpisodes,
		episodeSource: stringValue(value.episodeSource),
		manualEpisode: Number.isInteger(Number(value.manualEpisode)) && Number(value.manualEpisode) > 0 ?
			Number(value.manualEpisode) : null,
		episodeLinks: Array.isArray(value.episodeLinks) ? value.episodeLinks.map((link, index) => ({
			key: stringValue(link.key) || 'manual:' + index,
			kind: stringValue(link.kind) || 'manual',
			identity: link.identity === null ? null : stringValue(link.identity),
			...(link.label ? { label: link.label } : {}),
			refs: Array.isArray(link.refs) ? link.refs.map(stringValue).filter(Boolean) : [],
			status: 'manual'
		})) : []
	};
}

function normalizeWorkRulePlacement(value, automatic) {
	if (!value || value.mode !== 'work-rule' || !stringValue(value.seriesId)) return automatic;
	return {
		seriesId: stringValue(value.seriesId),
		title: value.title || null,
		tid: value.tid == null ? null : Number(value.tid),
		reason: 'work-rule',
		episodeSource: stringValue(value.episodeSource),
		workRule: value.workRule || null,
		episodeLinks: Array.isArray(value.episodeLinks) ? value.episodeLinks.map((link, index) => ({
			key: stringValue(link.key) || 'work-rule:' + index,
			kind: stringValue(link.kind) || 'episode-unresolved',
			identity: link.identity === null ? null : stringValue(link.identity),
			...(link.label ? { label: link.label } : {}),
			refs: Array.isArray(link.refs) ? link.refs.map(stringValue).filter(Boolean) : [],
			status: stringValue(link.status) || 'work-rule'
		})) : []
	};
}

function placeEvent(item, options) {
	const { event } = item;
	let resolution = item.resolution;
	let automatic = automaticPlacement(event, resolution);
	let workRule = typeof options.workRuleOverlay === 'function' ?
		options.workRuleOverlay(eventView(event), resolution, automatic) : null;
	if ((automatic.seriesId && automatic.tid === null || workRule?.seriesId && workRule.tid === null) &&
		options.programExplorer && typeof options.resolver.resolveExploration === 'function') {
		const observed = options.resolver.resolveExploration(event.program, options.programExplorer, resolution);
		if (observed.tidConfirmed) {
			resolution = observed;
			automatic = automaticPlacement(event, resolution);
			workRule = typeof options.workRuleOverlay === 'function' ? options.workRuleOverlay(eventView(event), resolution, automatic) : null;
		}
	}
	const workRulePlacement = normalizeWorkRulePlacement(workRule, automatic);
	const manual = typeof options.manualOverlay === 'function' ?
		options.manualOverlay(eventView(event), resolution, workRulePlacement) : null;
	let placement = normalizeManualPlacement(manual, workRulePlacement);
	// Discovery is a last resort after existing decisions and overlays. Run it
	// after propagation too, so these new confirmations never become anchors.
	if (!placement.seriesId && placement.reason !== 'manual-unlinked' && options.programExplorer &&
		typeof options.resolver.resolveExploration === 'function') {
		resolution = options.resolver.resolveExploration(event.program, options.programExplorer, resolution);
		automatic = automaticPlacement(event, resolution);
		placement = automatic;
	}
	return { resolution, baseResolution: item.baseResolution, automatic, workRulePlacement, placement, evidenceRevision: options.evidenceRevision || 0, propagated: item.propagated === true };
}

function projectSeries(options) {
	options = options || {};
	if (!options.resolver || typeof options.resolver.resolve !== 'function') {
		throw new TypeError('resolver is required');
	}
	const built = options.builtEvents || buildEvents(options);
	const series = new Map();
	const unassigned = [];
	let duplicateEventLinks = 0;
	let automaticConfirmed = 0;
	let manualPlacements = 0;
	let workRulePlacements = 0;

	const resolvedEvents = Array.from(built.events.values(), event => {
		const previous = options.previousPlacements?.get(event.key);
		if (previous) return { event, previous };
		const resolution = options.baseResolutions?.get(event.key) ||
			(options.resolveEvent ? options.resolveEvent(event, options.resolver) : options.resolver.resolve(event.program));
		return { event, resolution, baseResolution: resolution };
	});
	if (!options.previousPlacements) applyOneStepPropagation(resolvedEvents, options);
	else if (options.getAnchorEvents) {
		const targets = resolvedEvents.filter(item => !item.previous);
		if (targets.length) {
			const slots = new Set();
			const startsByGroup = new Map();
			const rerunStarts = new Map();
			for (const { event, resolution } of targets) {
				if (!resolution.workIdentity || resolution.workConfirmed || resolution.tidConfirmed ||
					resolution.scheduleConflict || !['multiple', 'no-candidate'].includes(resolution.classification)) continue;
				const start = Number(event.program.start);
				if (options.canPropagate && !options.canPropagate(event)) continue;
				const key = propagationGroup(event.program, resolution.workIdentity);
				if (!key) continue;
				slots.add(propagationSlot(propagationService(event.program.channel), start));
				if (!startsByGroup.has(key)) startsByGroup.set(key, []);
				startsByGroup.get(key).push(start);
				const rerun = resolution.classification === 'multiple' ? rerunKey(event.program, resolution.workIdentity) : null;
				if (rerun) {
					if (!rerunStarts.has(rerun)) rerunStarts.set(rerun, []);
					rerunStarts.get(rerun).push(start);
				}
			}
			if (slots.size) {
				const rerunAnchor = program => rerunStarts.get(rerunKey(program, seriesResolver.workIdentity(program)))?.some(start =>
					Number(program.start) < start && start - Number(program.start) <= RERUN_RANGE);
				const inSlot = event => slots.has(propagationSlot(propagationService(event.program.channel), Number(event.program.start))) ||
					(rerunStarts.size > 0 && rerunAnchor(event.program));
				const canAnchor = ({ program }) => startsByGroup.get(propagationGroup(program))?.some(start =>
					Math.abs(start - Number(program.start)) <= PROPAGATION_RANGE) || rerunAnchor(program);
				applyOneStepPropagation(targets, { ...options, anchorEvents: options.getAnchorEvents(inSlot, canAnchor) });
			}
		}
	}
	let propagated = 0;

	for (const item of resolvedEvents) {
		const event = item.event;
		const placed = item.previous || placeEvent(item, options);
		const { resolution, automatic, workRulePlacement, placement } = placed;
		if (options.placements) options.placements.set(event.key, placed);
		if (placed.propagated) propagated++;
		if (placement.reason === 'automatic-confirmed') automaticConfirmed++;
		if (placement.reason === 'work-rule') workRulePlacements++;
		if (placement.reason === 'manual-override' || placement.reason === 'manual-unlinked') manualPlacements++;
		if (!placement.seriesId) {
			unassigned.push({
				event: Object.assign(eventView(event), {
					resolution: {
						classification: resolution.classification,
						selectedTid: resolution.selectedTid,
						selectedSeriesId: resolution.selectedSeriesId || null,
						workConfirmed: resolution.workConfirmed || resolution.tidConfirmed,
						candidateSeriesIds: resolution.competitiveSeriesIds || [],
						candidateTids: resolution.competitiveTids,
						tidConfirmed: resolution.tidConfirmed,
						tidConfirmationSource: resolution.tidConfirmationSource,
						episodeConfirmed: resolution.episodeConfirmed,
						multipleEpisodeConfirmed: resolution.multipleEpisodeConfirmed === true,
						episodeConfirmationSource: resolution.episodeConfirmationSource || null,
						episodeRelation: resolution.episodeRelation,
						episodeIdentity: resolution.episodeIdentity,
						proglookupStatus: resolution.proglookupStatus,
						proglookupAvailability: resolution.proglookupAvailability,
						directPids: resolution.directPids,
						automatic: {
							seriesId: automatic.seriesId,
							tid: automatic.tid ?? null,
							episodeLinks: automatic.episodeLinks
						},
						workRule: workRulePlacement.reason === 'work-rule' ?
							Object.assign({
								active: true,
								shadowed: false,
								episodeSource: workRulePlacement.episodeSource,
								episodeConfirmed: workRulePlacement.episodeLinks.length === 1 &&
									workRulePlacement.episodeLinks[0].kind === 'episode'
							}, workRulePlacement.workRule || {}) : null,
						manual: null
					}
				}),
				classification: resolution.classification,
				candidateTids: resolution.competitiveTids?.length ? resolution.competitiveTids : resolution.relatedTids,
				candidateWorks: (resolution.candidates || []).filter(candidate => candidate.tid === null &&
					resolution.competitiveSeriesIds?.includes(candidate.id)).map(({ id, title, firstYear, season, source }) => ({ id, title, firstYear, season, source })),
				reason: placement.reason,
				episodeIdentity: resolution.episodeIdentity
			});
			continue;
		}
		if (!series.has(placement.seriesId)) {
			const title = placement.tid === null || typeof placement.tid === 'undefined' ? null :
				options.resolver.getDictionaryTitle(placement.tid);
			series.set(placement.seriesId, {
				id: placement.seriesId,
				tid: placement.tid ?? null,
				title: placement.title || title && title.title || event.program.title || null,
				episodes: new Map(),
				eventKeys: new Set()
			});
		}
		const seriesItem = series.get(placement.seriesId);
		seriesItem.eventKeys.add(event.key);
		const links = placement.episodeLinks.length ? placement.episodeLinks : [{
			key: 'unresolved:' + event.key,
			kind: 'episode-unresolved',
			identity: null,
			refs: [],
			status: 'unresolved'
		}];
		for (const link of links) {
			if (!seriesItem.episodes.has(link.key)) {
				seriesItem.episodes.set(link.key, Object.assign({}, link, { events: new Map() }));
			}
			const episode = seriesItem.episodes.get(link.key);
			if (episode.events.has(event.key)) {
				duplicateEventLinks++;
				continue;
			}
			episode.events.set(event.key, Object.assign(eventView(event), {
				placement: placement.reason,
				resolution: {
					classification: resolution.classification,
					selectedTid: resolution.selectedTid,
						selectedSeriesId: resolution.selectedSeriesId || null,
						workConfirmed: resolution.workConfirmed || resolution.tidConfirmed,
						candidateSeriesIds: resolution.competitiveSeriesIds || [],
					candidateTids: resolution.competitiveTids,
					tidConfirmed: resolution.tidConfirmed,
					tidConfirmationSource: resolution.tidConfirmationSource,
					episodeConfirmed: resolution.episodeConfirmed,
					multipleEpisodeConfirmed: resolution.multipleEpisodeConfirmed === true,
					episodeConfirmationSource: resolution.episodeConfirmationSource || null,
					episodeRelation: resolution.episodeRelation,
					episodeIdentity: resolution.episodeIdentity,
					proglookupStatus: resolution.proglookupStatus,
					proglookupAvailability: resolution.proglookupAvailability,
					directPids: resolution.directPids,
					automatic: {
						seriesId: automatic.seriesId,
						tid: automatic.tid ?? null,
						episodeLinks: automatic.episodeLinks
					},
					workRule: workRulePlacement.reason === 'work-rule' ? Object.assign({
						active: true,
						shadowed: placement.reason === 'manual-override',
						episodeSource: workRulePlacement.episodeSource,
						episodeConfirmed: workRulePlacement.episodeLinks.length === 1 &&
							workRulePlacement.episodeLinks[0].kind === 'episode'
					}, workRulePlacement.workRule || {}) : null,
					manual: placement.reason === 'manual-override' ? {
						active: true,
						seriesId: placement.seriesId,
						title: placement.title || null,
						tid: placement.tid ?? null,
						episode: placement.manualEpisode,
						...(placement.manualDramaEpisodes ? { episodes: placement.manualDramaEpisodes } : {}),
						episodeSource: placement.episodeSource,
						episodeConfirmed: placement.episodeLinks.length === 1 &&
							placement.episodeLinks[0].kind === 'episode',
						multipleEpisodeConfirmed: placement.episodeLinks.length > 1 &&
							placement.episodeLinks.every(link => link.kind === 'episode')
					} : null
				}
			}));
		}
	}

	const seriesOutput = Array.from(series.values()).map(item => ({
		id: item.id,
		tid: item.tid,
		title: item.title,
		eventCount: item.eventKeys.size,
		episodes: Array.from(item.episodes.values()).map(episode => ({
			key: episode.key,
			kind: episode.kind,
			identity: episode.identity,
			...(episode.label ? { label: episode.label } : {}),
			refs: episode.refs,
			status: episode.status,
			events: Array.from(episode.events.values())
		})).sort((a, b) => a.key.localeCompare(b.key, 'ja'))
	})).sort((a, b) => a.id.localeCompare(b.id, 'en'));

	const episodeBuckets = seriesOutput.reduce((count, item) => count + item.episodes.length, 0);
	const eventLinks = seriesOutput.reduce((count, item) => count +
		item.episodes.reduce((sum, episode) => sum + episode.events.length, 0), 0);
	return {
		series: seriesOutput,
		unassigned,
		summary: {
			sourceRecords: built.sourceRecords,
			unidentifiedRecords: built.unidentifiedRecords,
			uniqueEvents: built.events.size,
			collapsedSourceRecords: built.sourceRecords - built.events.size - built.unidentifiedRecords,
			series: seriesOutput.length,
			episodeBuckets,
			eventLinks,
			automaticConfirmed,
			workRulePlacements,
			propagated,
			unassigned: unassigned.length,
			manualPlacements,
			duplicateEventLinks
		}
	};
}

// Skipped reservations stay out of the projection (counts, episodes, propagation). For the
// series page's "show skipped" option only, place each one on its own with the same overlays.
function placeSkippedReservations(rows, options) {
	const placed = [];
	for (const program of rows) {
		const key = eventKey(program);
		if (!key) continue;
		const event = createEvent(key, program);
		const reference = sourceReference('reserves', program, null);
		event.sources.push(reference);
		reference.ids.forEach(id => addUnique(event.ids, id));
		event.program = seriesResolver.completeProgramEpisode(event.program);
		const resolution = options.resolveEvent ? options.resolveEvent(event, options.resolver) : options.resolver.resolve(event.program);
		const { placement } = placeEvent({ event, resolution, baseResolution: resolution }, options);
		if (!placement.seriesId) continue;
		placed.push({ seriesId: placement.seriesId, episodeKeys: placement.episodeLinks.map(link => link.key), event: eventView(event) });
	}
	return placed;
}

module.exports = {
	automaticPlacement,
	placeSkippedReservations,
	buildEvents,
	eventKey,
	eventView,
	indexLedgers,
	ledgerDelta,
	isCurrentReservation,
	placementInputs,
	samePlacementInputs,
	propagationGroup,
	projectSeries
};
