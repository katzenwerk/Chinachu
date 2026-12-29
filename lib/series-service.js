'use strict';

const { isDeepStrictEqual } = require('node:util');

const fs = require('fs');
const { performance } = require('node:perf_hooks');
const { createHash } = require('node:crypto');
const { stableJson, dramaSourceState } = require('./series-input-context');
const path = require('path');
const recordedThumbnail = require('./recorded-thumbnail');
const seriesResolver = require('./series-resolver');
const { readSyobocalDictionary } = require('./series-dictionary-view');
const { isDramaId, numberOf, loadDramaSelection, resolveDramaEpisodes, createDramaMatcher } = require('./series-drama-selection');
const seriesProjector = require('./series-projector');
const { indexProgBoundaries, episodeBoundaries } = require('./series-episode-boundaries');
const seriesManualStore = require('./series-manual-store');
const syobocalChannelMap = require('./syobocal-channel-map');

const RESULT_STATUSES = new Set(['RECORDED', 'RECORDED_UNTRACKED', 'MISSED', 'SKIPPED_ONLY']);
const RECORDED_STATUSES = new Set(['RECORDED', 'RECORDED_UNTRACKED']);
const STRONG_TID_SOURCES = new Set([
	'proglookup', 'proglookup-title', 'dictionary-subtitle-reverse', 'dictionary-subtitle',
	'dictionary-contained-title', 'dictionary-single-title', 'dictionary-longest-title', 'dictionary-title-evidence'
]);

function readArray(filePath) {
	const value = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '') || '[]');
	if (!Array.isArray(value)) throw new TypeError(path.basename(filePath) + ' must contain an array');
	return value;
}

function sourceSignature(paths) {
	return paths.map(filePath => {
		const stat = fs.statSync(filePath);
		return filePath + ':' + stat.size + ':' + stat.mtimeMs;
	}).join('|');
}

function text(value) {
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function unique(values) {
	return Array.from(new Set(values.filter(value => value !== null && typeof value !== 'undefined')));
}

function uniqueBy(values, identity) {
	const seen = new Set();
	return values.filter(value => {
		const key = identity(value);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

function projectedProgram(event) {
	const broadcast = event && event.broadcast || {};
	return {
		title: broadcast.title,
		category: broadcast.category,
		fullTitle: broadcast.fullTitle,
		subTitle: broadcast.subTitle,
		episode: broadcast.episode,
		start: broadcast.start,
		end: broadcast.end,
		seconds: broadcast.seconds,
		detail: broadcast.detail,
		flags: broadcast.flags,
		channel: broadcast.channel || {}
	};
}

function installmentTokens(value) {
	return new Set(String(value || '').split(',').filter(Boolean));
}

function workFamilyKey(value) {
	return seriesResolver.seriesKey(value).replace(/(?:第)?\d+クール/gu, '');
}

function installmentCompatible(eventInstallment, targetInstallment) {
	if (!eventInstallment) return true;
	const target = installmentTokens(targetInstallment);
	return Array.from(installmentTokens(eventInstallment)).every(value => target.has(value));
}

function sixMonthScope(firstYear, firstMonth) {
	const year = Number(firstYear);
	const month = Number(firstMonth);
	if (!Number.isInteger(year) || year < 1970 || !Number.isInteger(month) || month < 1 || month > 12) {
		return { start: null, end: null };
	}
	const start = Date.UTC(year, month - 1, 1) - 9 * 60 * 60 * 1000;
	return { start, end: Date.UTC(year, month - 1 + 6, 1) - 9 * 60 * 60 * 1000 };
}

function workRuleSummary(rule) {
	if (!rule) return null;
	return {
		id: rule.id || null,
		tid: rule.tid,
		...(rule.seriesId ? { seriesId: rule.seriesId } : {}),
		serviceName: rule.service.name || rule.service.channelId ||
			[rule.service.type, rule.service.nid, rule.service.sid].join('/'),
		workIdentity: rule.work.identity,
		scopeStart: rule.work.scopeStart,
		scopeEnd: rule.work.scopeEnd,
		episodeFloor: rule.work.episodeFloor,
		sourceEventKey: rule.sourceEventKey
	};
}

function episodeNumber(episode) {
	const match = String(episode && episode.identity || '').match(/(?:^|:)(?:dict|epg|prog):(\d+(?:\.\d+)?)(?:$|:)/u);
	if (match) return Number(match[1]);
	const refs = Array.isArray(episode && episode.refs) ? episode.refs : [];
	for (const prefix of ['dict', 'epg', 'prog']) {
		for (const ref of refs) {
			const value = String(ref).match(new RegExp('^' + prefix + ':(\\d+(?:\\.\\d+)?)$', 'u'));
			if (value) return Number(value[1]);
		}
	}
	return null;
}

function eventStatus(event) {
	if (event.deleted) return { key: 'deleted', label: '削除済み' };
	if (event.fileMissing) return { key: 'file-missing', label: '行方不明' };
	const statuses = Array.isArray(event.statuses) ? event.statuses : [];
	if (statuses.includes('MISSED')) return { key: 'missed', label: '未録画' };
	if (statuses.some(status => status === 'RECORDED' || status === 'RECORDED_UNTRACKED') ||
		(Array.isArray(event.sources) && event.sources.includes('recorded'))) {
		return { key: 'recorded', label: '録画済み' };
	}
	if (statuses.includes('SKIPPED_ONLY')) return { key: 'skipped', label: 'スキップ' };
	return { key: 'unknown', label: '録画結果' };
}

function channelLogoUrl(channel) {
	const id = text(channel && channel.id);
	return id && channel.hasLogoData === true ? '/api/channel/' + encodeURIComponent(id) + '/logo.png' : null;
}

function programDetailUrl(event, recordedId) {
	const params = new URLSearchParams();
	if (text(event.key)) params.set('key', event.key);
	if (text(recordedId)) params.set('id', recordedId);
	if (params.size === 0 && Array.isArray(event.ids) && text(event.ids[0])) params.set('id', event.ids[0]);
	return params.size ? '#program?' + params.toString() : null;
}

function thumbnailModifiedAt(thumbnailDir, recordedId) {
	if (!thumbnailDir || !text(recordedId)) return null;
	const outputPath = recordedThumbnail.resolveOutputPath(thumbnailDir, recordedId);
	if (!outputPath) return null;
	const stat = fs.statSync(outputPath, { throwIfNoEntry: false });
	return stat?.isFile() && stat.size > 0 ? stat.mtimeMs : null;
}

function eventView(event, thumbnailAvailable) {
	const broadcast = event.broadcast || {};
	const channel = broadcast.channel || {};
	const status = eventStatus(event);
	const resultStatus = (Array.isArray(event.statuses) ? event.statuses : []).find(value => RESULT_STATUSES.has(value)) ||
		(status.key === 'recorded' ? 'RECORDED' : status.key === 'missed' ? 'MISSED' :
			status.key === 'skipped' ? 'SKIPPED_ONLY' : '');
	const recordingIds = unique((Array.isArray(event.recordingIds) ? event.recordingIds : []).map(text));
	const hasResult = recordingIds.length > 0 || event.deleted ||
		(Array.isArray(event.sources) && event.sources.includes('recorded')) || statusesAreRecorded(event.statuses);
	const resultIds = recordingIds.length ? recordingIds : hasResult ? [null] : [];
	const recordings = resultIds.map(recordedId => {
		const current = (event.currentRecordingIds || []).includes(String(recordedId));
		const record = event.recordingResults && Object.hasOwn(event.recordingResults, recordedId) ?
			event.recordingResults[recordedId] : null;
		const missing = !event.deleted && (record?.fileMissing ||
			(event.fileMissing?.recordedId === recordedId ? event.fileMissing : null));
		const ledgerMissing = record ? record.deletion?.reason === 'recorded-missing' : event.ledgerMissing;
		const recordedStatus = current && !RECORDED_STATUSES.has(resultStatus) ? 'RECORDED' : resultStatus;
		const knownRecording = !event.deleted && (current || status.key === 'file-missing');
		return Object.assign({
			key: event.key,
			recordedId,
			status: recordedStatus,
			state: missing ? 'file-missing' : knownRecording ? 'recorded' : status.key,
			statusLabel: missing ? '行方不明' : knownRecording ? '録画済み' : status.label,
			deleted: event.deleted === true,
			channel: {
				id: channel.id || null,
				name: channel.name || null,
				type: channel.type || null,
				nid: Number.isFinite(Number(channel.nid)) ? Number(channel.nid) : null,
				sid: Number.isFinite(Number(channel.sid)) ? Number(channel.sid) : null,
				logoUrl: channelLogoUrl(channel)
			},
			start: broadcast.start || null,
			end: broadcast.end || null,
			detailUrl: programDetailUrl(event, recordedId),
			thumbnailUrl: recordedId && thumbnailAvailable?.(recordedId) ?
				'/api/recorded/' + encodeURIComponent(recordedId) + '/thumbnail.jpg' : null
		}, record || (!event.recordingResults ? event.recordingResult : null), {
			current,
			fileMissing: missing || null,
			deletionKind: event.deleted ? 'explicit' : missing ? 'file-missing' : ledgerMissing ? 'missing' : null
		});
	});
	const reservation = event.activeReservation === true && recordings.length === 0;
	return {
		key: event.key,
		ids: Array.isArray(event.ids) ? event.ids.slice() : [],
		title: broadcast.title || broadcast.fullTitle || 'タイトル未取得',
		fullTitle: broadcast.fullTitle || broadcast.title || 'タイトル未取得',
		subTitle: broadcast.subTitle || null,
		episode: typeof broadcast.episode === 'undefined' ? null : broadcast.episode,
		flags: Array.isArray(broadcast.flags) ? broadcast.flags.slice() : [],
		detail: broadcast.detail || null,
		start: broadcast.start || null,
		end: broadcast.end || null,
		channel: {
			id: channel.id || null,
			name: channel.name || null,
			type: channel.type || null,
			logoUrl: channelLogoUrl(channel)
		},
		reservation: reservation ? {
			status: 'reserved',
			detailUrl: programDetailUrl(event, null)
		} : null,
		recordings,
		resolution: event.resolution || null
	};
}

function sameProgBoundary(left, right) {
	const values = entry => entry ? [entry.numbers, entry.first, entry.last].map(set => [...set].sort((a, b) => a - b)) : null;
	return isDeepStrictEqual(values(left), values(right));
}

function statusesAreRecorded(statuses) {
	return (Array.isArray(statuses) ? statuses : []).some(status => RECORDED_STATUSES.has(status));
}

function newest(values, field) {
	return values.reduce((latest, value) => !latest || Number(value[field]) > Number(latest[field]) ? value : latest, null);
}

function representativeThumbnail(episodes, currentRecordings, thumbnailUrl) {
	const latest = recordings => {
		for (const recording of recordings.slice().sort((a, b) => Number(b.start) - Number(a.start))) {
			const url = thumbnailUrl(recording);
			if (url) return url;
		}
		return null;
	};
	const numbered = episodes.filter(episode => episode.confirmed && episode.number !== null)
		.sort((a, b) => b.number - a.number);
	for (const episode of numbered) {
		const url = latest(episode.recordings.filter(recording => !recording.deleted && !recording.fileMissing));
		if (url) return url;
	}
	return latest(currentRecordings);
}

function refreshThumbnailView(result, seriesById, thumbnailDir) {
	if (!thumbnailDir) return result;
	const checked = new Map();
	const thumbnailUrl = recording => {
		const id = recording.recordedId;
		if (!id) return null;
		if (!checked.has(id)) {
			const stamp = thumbnailModifiedAt(thumbnailDir, id);
			checked.set(id, stamp === null ? null :
				'/api/recorded/' + encodeURIComponent(id) + '/thumbnail.jpg?_n=' + encodeURIComponent(stamp));
		}
		return checked.get(id);
	};
	const refreshRecording = recording => {
		const url = thumbnailUrl(recording);
		return url === recording.thumbnailUrl ? recording : { ...recording, thumbnailUrl: url };
	};
	const refreshEvent = event => ({ ...event, recordings: event.recordings.map(refreshRecording) });
	const series = result.series.map(item => {
		const full = seriesById.get(item.id);
		if (!full) return item;
		const current = full.episodes.flatMap(episode => episode.recordings)
			.filter(recording => recording.current && !recording.deleted && !recording.fileMissing);
		const representativeThumbnailUrl = representativeThumbnail(full.episodes, current, thumbnailUrl);
		if (!item.episodes) return { ...item, representativeThumbnailUrl };

		const episodes = new Map(full.episodes.map(episode => [episode.key, episode]));
		return { ...item, representativeThumbnailUrl, episodes: item.episodes.map(episode => {
			const recordings = episode.recordings.map(refreshRecording);
			const image = newest(episodes.get(episode.key).recordings.filter(thumbnailUrl), 'start');
			return { ...episode, recordings, thumbnailUrl: image ? thumbnailUrl(image) : null,
				events: episode.events.map(refreshEvent) };
		}) };
	});
	const attention = result.attention.map(group => group.events ?
		{ ...group, events: group.events.map(refreshEvent) } : group);
	return { ...result, series, attention };
}

function shapeSeries(item, thumbnailAvailable, resolver, drama, savedDrama, progBoundaries) {
	const external = isDramaId(item.id);
	const today = drama && new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
	const externalDetails = entry => entry ? {
		subtitle: entry.subtitle, subtitleCandidate: entry.subtitleCandidate || entry.originalSubtitleCandidate,
		epgSubtitle: entry.epgSubtitle, streamingSubtitles: entry.streamingSubtitles,
		airdate: entry.airdate, airdateConflict: entry.airdateConflict
	} : null;
	const aired = entry => {
		const dates = entry.airdateConflict.length ? entry.airdateConflict : [entry.airdate];
		return dates.every(date => date?.value && date.value < today);
	};
	const dictionaryEpisodes = resolver && item.tid !== null && typeof item.tid !== 'undefined' ?
		resolver.getDictionaryEpisodes(item.tid) : [...(drama?.episodes.values() || [])]
			.filter(entry => aired(entry.episode))
			.map(entry => ({ episode: entry.number, key: entry.key, label: entry.label, subtitle: entry.episode.subtitle?.value || null,
				dictionaryDetails: externalDetails(entry.episode) }));
	const dictionaryEpisodesByNumber = new Map((external ? [] : dictionaryEpisodes).map(episode => [episode.episode, episode]));
	let episodes = item.episodes.map(episode => {
		const events = episode.events.map(event => eventView(event, thumbnailAvailable));
		const recordings = events.flatMap(event => event.recordings);
		const reservations = events.filter(event => event.reservation !== null);
		const number = external && episode.identity ? numberOf(episode.identity) : episodeNumber(episode);
		const externalEpisode = external ? drama?.episodes.get(episode.identity)?.episode : null;
		const dictionaryEpisode = external ? (externalEpisode && { subtitle: externalEpisode.subtitle?.value }) :
			(number !== null ? dictionaryEpisodesByNumber.get(number) || null : null);
		const confirmed = episode.kind === 'episode' && (number !== null || (external && Boolean(episode.identity)));
		const subtitleCandidates = Array.from(new Set(events.map(seriesResolver.displayableEventSubtitle).filter(Boolean)));
		const subtitle = subtitleCandidates.length === 1 ? subtitleCandidates[0] : null;
		const thumbnail = newest(recordings.filter(recording => recording.thumbnailUrl), 'start');
		return {
			key: episode.key,
			kind: episode.kind,
			identity: episode.identity,
			refs: episode.refs,
			status: episode.status,
			confirmed,
			number,
			label: confirmed ? episode.label || '第' + number + '話' :
				episode.kind === 'multiple-unconfirmed' ? '複数話・範囲未確定' : 'EP未確定',
			subtitle,
			dictionarySubtitle: dictionaryEpisode && dictionaryEpisode.subtitle || null,
			displaySubtitle: confirmed && dictionaryEpisode && dictionaryEpisode.subtitle || subtitle,
			subtitleSource: confirmed && dictionaryEpisode && dictionaryEpisode.subtitle ?
				'dictionary' : subtitle ? 'epg' : null,
			...(externalEpisode ? { dictionaryDetails: externalDetails(externalEpisode) } : {}),
			thumbnailUrl: thumbnail && thumbnail.thumbnailUrl || null,
			reservations,
			recordings,
			events
		};
	});
	const groupedEpisodes = new Map();
	for (const episode of episodes) {
		const groupKey = episode.confirmed ? 'confirmed:' + (external ? episode.identity : episode.number) :
			episode.kind === 'episode-unresolved' ? 'episode-unresolved' : episode.key;
		if (!groupedEpisodes.has(groupKey)) {
			groupedEpisodes.set(groupKey, Object.assign({}, episode, {
				key: groupKey,
				number: episode.confirmed ? episode.number : null,
				label: episode.confirmed ? episode.label :
					episode.kind === 'multiple-unconfirmed' ? episode.label : 'EP未確定',
				refs: Array.from(new Set(episode.refs || [])),
				reservations: episode.reservations.slice(),
				recordings: episode.recordings.slice(),
				events: episode.events.slice()
			}));
			continue;
		}
		const grouped = groupedEpisodes.get(groupKey);
		grouped.refs = Array.from(new Set(grouped.refs.concat(episode.refs || [])));
		grouped.events.push(...episode.events.filter(event => !grouped.events.some(current => current.key === event.key)));
		grouped.reservations.push(...episode.reservations.filter(event => !grouped.reservations.some(current => current.key === event.key)));
		grouped.recordings.push(...episode.recordings.filter(recording => !grouped.recordings.some(current =>
			current.key === recording.key && current.recordedId === recording.recordedId)));
		if (grouped.subtitle !== episode.subtitle) grouped.subtitle = null;
		if (grouped.displaySubtitle !== episode.displaySubtitle) {
			grouped.displaySubtitle = grouped.dictionarySubtitle || null;
			grouped.subtitleSource = grouped.displaySubtitle ? 'dictionary' : null;
		}
		const thumbnail = newest(grouped.recordings.filter(recording => recording.thumbnailUrl), 'start');
		grouped.thumbnailUrl = thumbnail && thumbnail.thumbnailUrl || null;
	}
	episodes = Array.from(groupedEpisodes.values());
	const confirmedKeys = new Set(episodes.filter(episode => episode.confirmed)
		.map(episode => external ? episode.identity : episode.number));
	for (const dictionaryEpisode of dictionaryEpisodes) {
		if (confirmedKeys.has(external ? dictionaryEpisode.key : dictionaryEpisode.episode)) continue;
		const identity = dictionaryEpisode.key || 'dict:' + dictionaryEpisode.episode;
		episodes.push({
			key: 'virtual:' + identity,
			kind: 'virtual-empty',
			identity,
			refs: [identity],
			status: 'no-record',
			confirmed: true,
			number: dictionaryEpisode.episode,
			label: dictionaryEpisode.label || '第' + dictionaryEpisode.episode + '話',
			subtitle: dictionaryEpisode.subtitle,
			dictionarySubtitle: dictionaryEpisode.subtitle,
			displaySubtitle: dictionaryEpisode.subtitle,
			subtitleSource: dictionaryEpisode.subtitle ? 'dictionary' : null,
			thumbnailUrl: null,
			reservations: [],
			recordings: [],
			events: [],
			virtual: true,
			empty: true,
			...(dictionaryEpisode.dictionaryDetails ? { dictionaryDetails: dictionaryEpisode.dictionaryDetails } : {})
		});
	}
	episodes.sort((left, right) => {
		if (left.number !== null && right.number !== null) return left.number - right.number;
		if (left.number !== null) return -1;
		if (right.number !== null) return 1;
		if (external && left.confirmed !== right.confirmed) return left.confirmed ? -1 : 1;
		if (external && left.confirmed) return left.label.localeCompare(right.label, 'ja', { numeric: true }) || left.key.localeCompare(right.key, 'ja');
		return left.key.localeCompare(right.key, 'ja');
	});
	const events = uniqueBy(episodes.flatMap(episode => episode.events), event => event.key);
	const recordings = uniqueBy(episodes.flatMap(episode => episode.recordings), recording =>
		recording.key + '\u0000' + String(recording.recordedId || ''));
	const reservations = uniqueBy(episodes.flatMap(episode => episode.reservations), event => event.key);
	const currentRecordings = recordings.filter(recording => recording.current && !recording.deleted && !recording.fileMissing);
	const knownEpisodeNumbers = new Set(episodes.filter(episode => episode.confirmed && episode.number !== null)
		.map(episode => episode.number));
	const availableEpisodeNumbers = episodes.filter(episode => episode.confirmed && episode.number !== null &&
		episode.recordings.some(recording => !recording.deleted && !recording.fileMissing)).map(episode => episode.number);
	const latestAvailableEpisode = availableEpisodeNumbers.length ? Math.max(...availableEpisodeNumbers) : null;
	const currentEpisodes = episodes.filter(episode => episode.confirmed && !episode.virtual &&
		episode.recordings.some(recording => !recording.deleted && !recording.fileMissing)).length;
	const image = representativeThumbnail(episodes, currentRecordings, recording => recording.thumbnailUrl);
	const nextReservation = reservations.filter(event => Number(event.start) >= Date.now())
		.sort((left, right) => Number(left.start) - Number(right.start))[0] ||
		reservations.sort((left, right) => Number(left.start) - Number(right.start))[0] || null;
	const latestRecording = newest(recordings, 'start');
	const boundaries = episodeBoundaries(item.id, episodes, progBoundaries, drama?.boundaries);
	return {
		id: item.id,
		tid: item.tid,
		...(external ? { source: drama?.source || item.id.split(':')[0],
			firstYear: drama?.firstYear ?? savedDrama?.firstYear ?? null,
			season: drama?.season ?? savedDrama?.season ?? null } :
			item.tid != null ? { firstYear: resolver?.getDictionaryTitle(item.tid)?.firstYear || null } : {}),
		title: item.title || events[0] && events[0].title || '作品名未取得',
		description: events.map(event => text(event.detail)).find(Boolean) || null,
		representativeThumbnailUrl: image,
		counts: {
			episodes: episodes.filter(episode => episode.confirmed && !episode.virtual).length,
			knownEpisodes: knownEpisodeNumbers.size,
			dictionaryEpisodes: dictionaryEpisodes.length,
			episodeUnresolved: episodes.filter(episode => !episode.confirmed)
				.reduce((count, episode) => count + episode.events.length, 0),
			reservations: reservations.length,
			recordings: recordings.length,
			currentRecordings: currentRecordings.length,
			currentEpisodes,
			deletedRecordings: recordings.filter(recording => recording.deleted).length,
			...(recordings.some(recording => recording.fileMissing && !recording.deleted) ? { missingRecordings: recordings.filter(recording => recording.fileMissing && !recording.deleted).length } : {})
		},
		nextReservationAt: nextReservation && nextReservation.start || null,
		nextReservationChannel: nextReservation && nextReservation.channel.name || null,
		latestRecordingAt: latestRecording && latestRecording.start || null,
		latestAvailableEpisode,
		...(Object.keys(boundaries).length ? { episodeBoundaries: boundaries } : {}),
		episodes
	};
}

function attentionProgLookupLabel(events) {
	const resolutions = events.map(event => event.resolution || {});
	if (resolutions.some(value => value.proglookupAvailability === 'outside-cache' || value.proglookupAvailability === 'covered-delta-only')) {
		return '放送データ未取得';
	}
	if (resolutions.some(value => value.proglookupStatus === 'unresolved-channel-time-title-episode')) return '放送データでTID・EP確認済み';
	if (resolutions.some(value => value.proglookupStatus === 'same-channel-time-same-tid')) return '放送データでTID確認済み';
	if (resolutions.some(value => ['same-channel-time-title-conflict', 'time-only-title-mismatch',
		'time-title-only-channel-mismatch-or-unmapped'].includes(value.proglookupStatus))) return '取得済み・放送情報不一致';
	if (resolutions.some(value => value.proglookupAvailability === 'covered-complete' && value.proglookupStatus === 'no-proglookup-at-time')) {
		return '取得済み・該当番組なし';
	}
	if (resolutions.some(value => value.proglookupStatus === 'same-channel-time-ambiguous-tid')) return '取得済み・TID候補未確定';
	return '放送データ判定不能';
}

function attentionTitle(item) {
	const { broadcast } = item.event;
	return text(broadcast?.title || broadcast?.fullTitle) || 'タイトル未取得';
}

function attentionKey(item) {
	return item.classification + ':' + attentionTitle(item).normalize('NFKC').trim();
}

function groupAttention(projected, seriesById, resolver, explorer) {
	const groups = new Map();
	for (const item of projected.unassigned) {
		const title = attentionTitle(item);
		const key = attentionKey(item);
		if (!groups.has(key)) {
			groups.set(key, {
				id: key,
				kind: item.classification,
				label: item.classification === 'likely' ? '有力候補あり' :
					item.classification === 'multiple' ? '複数候補' : '候補なし',
				title,
				candidateTids: [],
				candidateSeriesIds: [],
				events: []
			});
		}
		const group = groups.get(key);
		group.events.push(eventView(item.event, null));
		group.candidateTids = unique(group.candidateTids.concat(item.candidateTids || []));
		group.candidateWorks = uniqueBy((group.candidateWorks || []).concat(item.candidateWorks || []), work => work.id);
		if (explorer) {
			const exploration = explorer.find(projectedProgram(item.event));
			if (exploration.status === 'single-observed-tid') {
				// Only add a candidate for user review: projection/TID/EP decisions remain unchanged.
				group.candidateTids = unique(group.candidateTids.concat(exploration.candidateTids));
				if (!group.explorationMatches) group.explorationMatches = [];
				group.explorationMatches.push({ eventKey: item.event.key, tid: exploration.candidateTids[0],
					method: 'time-and-official-title', matches: exploration.matches.map(match => ({
						chId: match.chId, pid: match.pid, episodeMatch: match.episodeMatch,
						subtitleMatch: match.subtitleMatch
					})) });
			}
		}
	}
	for (const group of groups.values()) {
		group.candidateSeriesIds = group.candidateTids.map(tid => 'syobocal:' + tid).concat(group.candidateWorks.map(work => work.id))
			.filter(id => seriesById.has(id));
		const automaticCandidates = group.candidateTids.map(tid => resolver.getDictionaryTitle(tid))
			.filter(Boolean).map(item => ({ tid: item.tid, title: item.title, firstYear: item.firstYear || null }));
		const searchCandidates = resolver.searchDictionaryTitles(group.title, 20)
			.filter(item => ['exact', 'decorated-prefix', 'alias-exact'].includes(item.match));
		group.candidates = uniqueBy(automaticCandidates.concat(searchCandidates), item => item.tid).concat(group.candidateWorks);
		delete group.candidateWorks;
		if (group.explorationMatches && group.kind === 'none') group.label = '放送データにTID候補あり';
		group.progLookupLabel = attentionProgLookupLabel(group.events);
	}
	return Array.from(groups.values()).sort((left, right) => left.title.localeCompare(right.title, 'ja'));
}

function createSeriesService(options) {
	options = options || {};
	const enabled = options.enabled !== false;
	const useSyobocal = options.useSyobocal !== false;
	const fixed = options.inputContext || null;
	const ledgerPaths = options.ledgerPaths || {};
	const required = ['reserves', 'recorded', 'match'];
	let progLookupStore = useSyobocal ? options.progLookupStore || null : null;
	const manualStore = options.manualStore || (enabled ? seriesManualStore.createSeriesManualStore({ path: options.manualPath }) : null);
	let dictionary = null;
	let resolver = null;
	let resolverGeneration = null;
	let cache = null;
	let cacheSignature = null;
	let dictionaryStale = false;
	let eventIndex = null;
	let metrics = null;
	let projection = null;

	function dictionaryStatus() {
		return useSyobocal && typeof options.getDictionaryStatus === 'function' ? options.getDictionaryStatus() : null;
	}
	function withDictionaryStatus(snapshot) {
		const state = dictionaryStatus();
		if (!state) return snapshot;
		const availability = Object.assign({}, snapshot.availability, { dictionaryStatus: state,
			dictionary: state.usable ? 'ready' : state.phase });
		if (!state.usable || state.phase === 'failed' || state.phase === 'updating') {
			availability.status = state.usable ? (state.phase === 'failed' ? 'stale' : 'updating') :
				state.phase === 'preparing' ? 'updating' : 'unavailable';
			availability.reason = 'dictionary-' + state.phase;
			availability.message = state.message;
		} else if (!availability.message) availability.message = state.message;
		return Object.assign({}, snapshot, { availability });
	}
	function invalidate(settings) {
		if (!settings || !settings.retain) cache = null;
		cacheSignature = null;
	}
	function reloadDictionary(settings) {
		if (!enabled || !useSyobocal) return false;
		if (settings && settings.lazy) {
			dictionaryStale = true;
			invalidate({ retain: true });
			return true;
		}
		// Open first. A failed reload must not discard a working reader.
		const next = seriesResolver.createDictionaryStore({ path: options.dictionaryPath });
		if (resolver) resolver.close();
		if (dictionary) dictionary.close();
		dictionary = next;
		dictionaryStale = false;
		resolver = null;
		resolverGeneration = null;
		invalidate();
		return true;
	}

	function channelMapState() {
		if (!useSyobocal) return 'disabled';
		try {
			return (fixed ? fixed.independentMap : syobocalChannelMap.readIndependentChannelMap(options.channelMapPath)) ? 'ready' : 'missing';
		} catch (_) {
			return 'invalid';
		}
	}

	function channelMapSignature() {
		if (!useSyobocal) return 'disabled';
		if (!options.channelMapPath || !fs.existsSync(options.channelMapPath)) return 'missing';
		const stat = fs.statSync(options.channelMapPath);
		return stat.size + ':' + stat.mtimeMs;
	}

	function disabledSnapshot() {
		return {
			schemaVersion: 1,
			generatedAt: Date.now(),
			availability: {
				status: 'disabled',
				reason: 'syobocal-disabled',
				message: 'しょぼいカレンダーの情報利用は設定でOFFになっています。',
				dictionary: 'disabled',
				channelMap: 'disabled',
				progLookup: 'disabled',
				technical: null
			},
			summary: null,
			series: [],
			attention: [],
			hiddenSeries: []
		};
	}

	function ensureEnabled() {
		if (!enabled) {
			throw Object.assign(new Error('しょぼいカレンダーの情報利用は設定でOFFになっています'), {
				code: 'syobocal-disabled', statusCode: 503
			});
		}
	}

	function progLookupAvailability(snapshot) {
		if (!useSyobocal) return { status: 'ready', reason: null, message: null, progLookup: 'disabled', technical: null };
		if (!snapshot) return {
			status: 'unavailable', reason: 'proglookup-unavailable',
			message: '放送情報を取得できていません。シリーズ判定の一部は未確定です。',
			progLookup: 'unavailable', technical: null
		};
		const hasData = snapshot.programs.length > 0;
		const hasCompleteCoverage = snapshot.coverage.some(entry => entry.kind === 'full' || entry.kind === 'backfill');
		const hasCache = hasData || hasCompleteCoverage;
		const updating = snapshot.runtime.updating === true;
		const error = snapshot.state.lastError;
		let status = 'ready';
		let reason = null;
		let message = null;
		if (updating && !hasCache) {
			status = 'updating';
			reason = 'proglookup-initial-update';
			message = '放送情報を取得しています。取得済みの情報から表示します。';
		} else if (error && hasCache) {
			status = 'stale';
			reason = 'proglookup-update-failed';
			message = '放送情報を更新できませんでした。前回取得した情報を使用しています。';
		} else if (!hasCache) {
			status = 'unavailable';
			reason = error ? 'proglookup-initial-failed' : 'proglookup-not-fetched';
			message = '放送情報を取得できていません。シリーズ判定の一部は未確定です。';
		}
		return {
			status, reason, message, progLookup: hasCache ? (error ? 'stale' : 'ready') : (updating ? 'updating' : 'unavailable'),
			technical: {
				lastSuccessAt: snapshot.state.lastSuccessAt,
				lastFullSuccessAt: snapshot.state.lastFullSuccessAt,
				lastDeltaSuccessAt: snapshot.state.lastDeltaSuccessAt,
				lastBackfillSuccessAt: snapshot.state.lastBackfillSuccessAt,
				nextFullAt: snapshot.state.nextFullAt,
				nextDeltaAt: snapshot.state.nextDeltaAt,
				nextAttemptAt: snapshot.state.nextAttemptAt,
				targetChIds: snapshot.state.targetChIds,
				programCount: snapshot.programs.length,
				coverage: snapshot.coverage,
				lastUpdateCount: snapshot.state.lastUpdateCount,
				lastError: error,
				updating,
				updateKind: snapshot.runtime.updateKind
			}
		};
	}

	function unavailable(reason, message) {
		const hiddenSeries = cache?.hiddenSeries || [];
		return withDictionaryStatus({
			schemaVersion: 1,
			generatedAt: Date.now(),
			availability: {
				status: 'unavailable',
				reason,
				message,
				dictionary: options.dictionaryPath && fs.existsSync(options.dictionaryPath) ? 'ready' : 'missing',
				channelMap: channelMapState(),
				progLookup: 'unavailable'
			},
			summary: null,
			series: [],
			attention: [],
			hiddenSeries
		});
	}

	function initializeResolver(progSnapshot, context = fixed) {
		if (options.resolverResources) return options.resolverResources().resolver;
		if (dictionaryStale) reloadDictionary();
		const state = dictionaryStatus();
		if (!fixed && state && !state.usable) throw Object.assign(new Error(state.message), { code: 'dictionary-preparing', statusCode: 503 });
		if (useSyobocal && !fixed && (!options.dictionaryPath || !fs.existsSync(options.dictionaryPath))) {
			throw Object.assign(new Error('SQLite作品辞書が準備されていません'), { code: 'dictionary-missing' });
		}
		const store = context ? context.progLookupStore : progLookupStore;
		const generation = [context ? context.independentMap : channelMapSignature(),
			context ? context.progEvidence : progSnapshot?.generation, JSON.stringify(dramaSourceState(options))];
		if (resolver && generation.every((value, index) => value === resolverGeneration[index])) return resolver;
		const independentMap = (useSyobocal && (context ? context.independentMap : syobocalChannelMap.readIndependentChannelMap(options.channelMapPath))) || {
			version: 2,
			provenance: { kind: syobocalChannelMap.SOURCE_KIND, state: 'not-generated' },
			channels: []
		};
		if (!dictionary) dictionary = seriesResolver.createDictionaryStore({ path: options.dictionaryPath, db: context?.db, disabled: !useSyobocal || Boolean(context && !context.db) });
		if (resolver) resolver.close();
		resolver = seriesResolver.createSeriesResolver({
			dictionary,
			drama: createDramaMatcher(options.dramaPath, options.dramaSources),
			channelMap: independentMap,
			progLookupItems: progSnapshot ? progSnapshot.programs : [],
			getProgLookupCoverage: store ? store.coverageFor : function () { return 'unavailable'; }
		});
		resolverGeneration = generation;
		return resolver;
	}

	function buildWorkRuleProposal(event, tid, currentResolver) {
		const program = event && event.program || projectedProgram(event);
		const service = seriesResolver.broadcastServiceIdentity(program);
		if (!service) return { eligible: false, reason: '放送サービスのONID/SIDを特定できないため、個別補正のみ保存します。' };
		const identity = seriesResolver.workIdentity(program);
		const sourceSeriesKey = workFamilyKey(identity);
		const target = currentResolver.getDictionaryTitle(tid);
		if (!identity || !sourceSeriesKey || !target || workFamilyKey(target.title) !== sourceSeriesKey) {
			return { eligible: false, reason: '選択した作品とEPG作品名の系統を安全に対応付けられないため、個別補正のみ保存します。' };
		}
		const eventInstallment = seriesResolver.installmentIdentity(
			String(program.title || '') + ' ' + String(program.fullTitle || '')
		);
		const targetInstallment = seriesResolver.installmentIdentity(target.title);
		if (!installmentCompatible(eventInstallment, targetInstallment)) {
			return { eligible: false, reason: '期・クール表記が選択した作品と一致しないため、個別補正のみ保存します。' };
		}
		const scope = sixMonthScope(target.firstYear, target.firstMonth);
		const episodeNumbers = currentResolver.getDictionaryEpisodeNumbers(tid);
		const episodeFloor = episodeNumbers.length ? episodeNumbers[0] : null;
		if (!eventInstallment && scope.start === null && (episodeFloor === null || episodeFloor <= 1)) {
			return { eligible: false, reason: '期・クールを限定する根拠が不足しているため、個別補正のみ保存します。' };
		}
		const start = Number(program.start);
		if (scope.start !== null && Number.isFinite(start) && (start < scope.start || start >= scope.end)) {
			return { eligible: false, reason: '放送時期が選択した作品の登録時期と整合しないため、個別補正のみ保存します。' };
		}
		const epgNumbers = seriesResolver.parseEpisodeNumbers(program.episode);
		if (episodeFloor !== null && episodeFloor > 1 && epgNumbers.length === 1 && epgNumbers[0] < episodeFloor) {
			return { eligible: false, reason: 'EPG話数が選択した期・クールの辞書範囲より前のため、個別補正のみ保存します。' };
		}
		const rule = {
			service,
			work: {
				identity,
				seriesKey: sourceSeriesKey,
				installment: targetInstallment,
				scopeStart: scope.start,
				scopeEnd: scope.end,
				episodeFloor
			},
			tid,
			sourceEventKey: event.key
		};
		return {
			eligible: true,
			reason: (service.name || service.channelId || '同一放送局') +
				'の同じ作品系統へTIDのみを自動適用します。EPは各番組で判定します。',
			rule
		};
	}

	function buildDramaWorkRule(event, work, seriesId, currentResolver) {
		const program = event.program;
		const service = seriesResolver.broadcastServiceIdentity(program);
		const identity = seriesResolver.workIdentity(program);
		const start = Number(program.start);
		if (!work || program.category === 'anime' || program.channel?.nid == null || program.channel?.sid == null ||
			!service || !identity || !Number.isSafeInteger(start) || start <= 0 ||
			!currentResolver.compatibleWork(program, work)) return null;
		const installment = seriesResolver.installmentIdentity([program.title, program.fullTitle].join(' '));
		const scopeEnd = new Date(start + 9 * 3600_000);
		scopeEnd.setUTCMonth(scopeEnd.getUTCMonth() + 6);
		return { seriesId, service, sourceEventKey: event.key,
			work: { identity, seriesKey: workFamilyKey(identity), installment, scopeStart: start,
				scopeEnd: scopeEnd.valueOf() - 9 * 3600_000, episodeFloor: null } };
	}

	function serviceMatches(rule, program) {
		const service = seriesResolver.broadcastServiceIdentity(program);
		return Boolean(service && service.type === rule.service.type && service.nid === rule.service.nid &&
			service.sid === rule.service.sid && (rule.service.tsid === null || service.tsid === rule.service.tsid));
	}

	function workRuleMatches(rule, event, program) {
		if (!serviceMatches(rule, program) || seriesResolver.workIdentity(program) !== rule.work.identity) return false;
		if (workFamilyKey(seriesResolver.workIdentity(program)) !== rule.work.seriesKey) return false;
		const installment = seriesResolver.installmentIdentity(
			String(program.title || '') + ' ' + String(program.fullTitle || '')
		);
		if (!installmentCompatible(installment, rule.work.installment)) return false;
		const start = Number(program.start);
		if (rule.work.scopeStart !== null && (!Number.isFinite(start) || start < rule.work.scopeStart || start >= rule.work.scopeEnd)) {
			return false;
		}
		const numbers = seriesResolver.parseEpisodeNumbers(program.episode);
		if (rule.work.episodeFloor !== null && rule.work.episodeFloor > 1 && numbers.length === 1 &&
			numbers[0] < rule.work.episodeFloor) return false;
		return true;
	}

	function workRuleEpisodeLinks(event, preview) {
		if (preview.episodeConfirmed) return [{
			key: 'ep:' + (preview.episodeIdentity || 'epg:' + preview.episode),
			kind: 'episode',
			identity: preview.episodeIdentity || 'epg:' + preview.episode,
			refs: ['work-rule:' + preview.episode, 'epg:' + preview.episode],
			status: 'work-rule-episode-confirmed'
		}];
		if (preview.multipleEpisodeConfirmed && Array.isArray(preview.multipleEpisodes)) {
			return preview.multipleEpisodes.map((number, index) => {
				const identity = preview.multipleEpisodeIdentities[index] || 'epg:' + number;
				return {
					key: 'ep:' + identity,
					kind: 'episode',
					identity,
					refs: ['epg:' + number].concat(identity.startsWith('dict:') ? ['dict:' + number] : []),
					status: 'work-rule-multi-episode-confirmed'
				};
			});
		}
		if (preview.multipleEpisode) {
			const numbers = seriesResolver.parseEpisodeNumbers(projectedProgram(event).episode);
			return [{
				key: 'multiple:' + event.key,
				kind: 'multiple-unconfirmed',
				identity: null,
				refs: numbers.map(number => 'epg:' + number),
				status: 'multi-episode-container'
			}];
		}
		return [];
	}

	function manualEpisodeLinks(event, preview) {
		if (!preview || preview.contradiction) return [];
		if (preview.episodeConfirmed) return [{
			key: 'ep:' + (preview.episodeIdentity || 'epg:' + preview.episode),
			kind: 'episode',
			identity: preview.episodeIdentity || 'epg:' + preview.episode,
			refs: ['manual-tid:' + preview.episode, 'epg:' + preview.episode],
			status: 'manual-tid-episode-confirmed'
		}];
		if (preview.multipleEpisodeConfirmed && Array.isArray(preview.multipleEpisodes)) {
			return preview.multipleEpisodes.map((number, index) => {
				const identity = preview.multipleEpisodeIdentities[index] || 'epg:' + number;
				return {
					key: 'ep:' + identity,
					kind: 'episode',
					identity,
					refs: ['epg:' + number].concat(identity.startsWith('dict:') ? ['dict:' + number] : []),
					status: 'manual-tid-multi-episode-confirmed'
				};
			});
		}
		if (preview.multipleEpisode) {
			const numbers = seriesResolver.parseEpisodeNumbers(projectedProgram(event).episode);
			return [{
				key: 'multiple:' + event.key,
				kind: 'multiple-unconfirmed',
				identity: null,
				refs: numbers.map(number => 'epg:' + number),
				status: 'multi-episode-container'
			}];
		}
		return [];
	}

	function resolveWorkRule(event, resolution, currentResolver) {
		const program = projectedProgram(event);
		const matching = manualStore.getWorkRules().filter(rule => {
			const enabled = rule.seriesId ? options.dramaSources?.[rule.seriesId.split(':')[0]] !== false : useSyobocal;
			return enabled && workRuleMatches(rule, event, program);
		});
		if (!matching.length) return null;
		const tids = new Set(matching.map(rule => rule.seriesId || 'syobocal:' + rule.tid));
		if (tids.size !== 1) return null;
		const rule = matching.sort((left, right) => Number(right.updatedAt || 0) - Number(left.updatedAt || 0))[0];
		if (rule.seriesId) {
			if (resolution.tidConfirmed || resolution.scheduleConflict || program.category === 'anime') return null;
			const work = currentResolver.getDramaWork(rule.seriesId);
			if (!work || !currentResolver.compatibleWork(program, work)) return null;
			const evidence = currentResolver.resolveDramaEpisodes(program, rule.seriesId);
			return { mode: 'work-rule', seriesId: rule.seriesId, title: work.title, tid: null,
				episodeLinks: evidence.links, episodeSource: evidence.source, workRule: workRuleSummary(rule) };
		}
		if (resolution.selectedTid !== null && resolution.selectedTid !== rule.tid &&
			(resolution.proglookupTidConfirmed || resolution.scheduleConflict || STRONG_TID_SOURCES.has(resolution.tidConfirmationSource))) {
			return null;
		}
		const preview = currentResolver.previewSelection(program, rule.tid);
		if (!preview || preview.contradiction) return null;
		if (event.key !== rule.sourceEventKey && !preview.subtitlePresentation &&
			['mismatch', 'partial', 'exact-ambiguous'].includes(preview.subtitleStatus)) {
			return null;
		}
		return {
			mode: 'work-rule',
			seriesId: 'syobocal:' + rule.tid,
			tid: rule.tid,
			episodeLinks: workRuleEpisodeLinks(event, preview),
			episodeSource: preview.episodeSource || preview.multipleEpisodeSource,
			workRule: workRuleSummary(rule)
		};
	}

	function prepareProjection(context, schedule, progSnapshot, resolveEvent, previous) {
		const store = context ? context.progLookupStore : progLookupStore;
		const currentResolver = initializeResolver(progSnapshot, context);
		const independentMap = useSyobocal && (context ? context.independentMap : syobocalChannelMap.readIndependentChannelMap(options.channelMapPath));
		const explorer = independentMap && progSnapshot && Array.isArray(progSnapshot.programs) ?
			syobocalChannelMap.createProgramExplorer({
				channelMap: independentMap, progLookupItems: progSnapshot.programs,
				getTitle: tid => currentResolver.getDictionaryTitle(tid),
				isRangeCovered: (start, end, chIds) => !!store &&
					store.isRangeCovered(start, end, chIds)
			}) : null;
		const dramaWorks = previous?.dramaWorks || new Map();
		const dramaFallbacks = previous?.dramaFallbacks || new Map();
		const projectOptions = {
			resolver: currentResolver,
			resolveEvent,
			programExplorer: explorer,
			schedule,
			workRuleOverlay(event, resolution) {
				return resolveWorkRule(event, resolution, currentResolver);
			},
			getManualOverride: key => manualStore.get(key),
			manualOverlay(event) {
				const override = manualStore.get(event.key);
				if (!override) return null;
				if (isDramaId(override.seriesId)) {
					const id = override.seriesId;
					if (!dramaWorks.has(id)) dramaWorks.set(id, loadDramaSelection(options.dramaPath, id, options.dramaSources));
					const work = dramaWorks.get(id);
					dramaFallbacks.set(id, override);
					return { mode: 'override', seriesId: id, title: work?.title || override.title, tid: null,
						episodeSource: override.episodes.length ? 'manual' : null,
						manualDramaEpisodes: override.episodes,
						episodeLinks: override.episodes.map(({ key, label }) => ({
							key: 'ep:' + key, identity: key, kind: 'episode',
							label: work?.episodes.get(key)?.label || label, refs: ['manual:' + key]
						})) };
				}
				if (override.seriesId) {
					const local = manualStore.getLocalSeries(override.seriesId);
					return local ? { mode: 'override', seriesId: local.id, title: local.title, tid: null, manualEpisode: null, episodeLinks: [] } : null;
				}
				const preview = override.episode === null ?
					currentResolver.previewSelection(projectedProgram(event), override.tid) : null;
				return {
					mode: 'override',
					seriesId: 'syobocal:' + override.tid,
					title: currentResolver.getDictionaryTitle(override.tid)?.title || override.title,
					tid: override.tid,
					manualEpisode: override.episode,
					episodeSource: override.episode === null ? preview &&
						(preview.episodeSource || preview.multipleEpisodeSource) : 'manual',
					episodeLinks: override.episode === null ? manualEpisodeLinks(event, preview) : [{
						key: 'ep:dict:' + override.episode,
						kind: 'episode',
						identity: 'dict:' + override.episode,
						refs: ['manual:' + override.episode]
					}]
				};
			}
		};
		const hiddenTids = new Set(manualStore.getHiddenTids());
		const progBoundaries = indexProgBoundaries(progSnapshot?.programs);
		const shape = (item, thumbnailAvailable) => {
			if (isDramaId(item.id) && !dramaWorks.has(item.id)) dramaWorks.set(item.id, currentResolver.getDramaWork(item.id));
			const shaped = shapeSeries(item, thumbnailAvailable, currentResolver, dramaWorks.get(item.id),
				dramaFallbacks.get(item.id), progBoundaries.get(item.tid));
			shaped.hidden = shaped.counts.currentRecordings > 0 && (fixed ? fixed.manualState.hiddenTids.includes(Number(shaped.tid)) : hiddenTids.has(Number(shaped.tid)));
			return shaped;
		};
		return { projectOptions, shape, dramaWorks, dramaFallbacks, progBoundaries };
	}

	function getSnapshot() {
		if (!enabled) return disabledSnapshot();
		if (options.validationOnly) {
			if (options.completedSnapshot) return options.completedSnapshot;
			throw Object.assign(new Error('最新の要確認一覧を生成中です'), { statusCode: 503 });
		}
		if (fixed && cache) return withDictionaryStatus(cache);
		const dictionaryState = dictionaryStatus();
		if (!fixed && dictionaryState && !dictionaryState.usable) return unavailable('dictionary-preparing', dictionaryState.message);
		try {
			const started = performance.now();
			for (const name of fixed ? [] : required) {
				if (!ledgerPaths[name] || !fs.existsSync(ledgerPaths[name])) {
					return unavailable('ledger-missing', name + '台帳が準備されていません');
				}
			}
			const progState = progLookupStore ? (progLookupStore.getStateSnapshot ?
				progLookupStore.getStateSnapshot() : progLookupStore.getSnapshot()) : null;
			const progSignature = progState ? JSON.stringify({
				generation: progState.generation
			}) : 'none';
			const schedulePath = !fixed && useSyobocal && options.schedulePath && fs.existsSync(options.schedulePath) ?
				options.schedulePath : null;
			const signature = (fixed ? fixed.signature : sourceSignature(required.map(name => ledgerPaths[name]))) + '|' + progSignature +
				'|manual:' + manualStore.getGeneration() + (fixed ? '' : '|channel-map:' + channelMapSignature()) +
				(schedulePath ? '|schedule:' + sourceSignature([schedulePath]) : '') +
				(fixed ? '' : '|drama:' + JSON.stringify(dramaSourceState(options)));
			if (cache && signature === cacheSignature) return withDictionaryStatus(cache);
			const inputs = readProjectionInputs();
			const inputsRead = performance.now();
			const builtEvents = fixed && fixed.builtEvents || seriesProjector.buildEvents(inputs);
			const progSnapshot = progLookupStore ? (progLookupStore.getStateSnapshot ? progLookupStore.getSnapshot() : progState) : null;
			const availability = progLookupAvailability(progSnapshot);
			const schedule = fixed ? fixed.schedule : schedulePath ? readArray(schedulePath) : [];
			const preparedProjection = prepareProjection(fixed, schedule, progSnapshot, options.matchCache?.resolve);
			const { projectOptions, shape } = preparedProjection;
			const prepared = performance.now();
			const placements = fixed ? new Map() : null;
			const projected = seriesProjector.projectSeries({ ...projectOptions, builtEvents, placements });
			const thumbnailAvailable = fixed ? null : thumbnails();
			const series = projected.series.map(item => shape(item, thumbnailAvailable));
			if (useSyobocal && !fixed && !options.validationOnly) manualStore.pruneHiddenTids(series.filter(item => item.tid > 0 && item.counts.currentRecordings > 0).map(item => item.tid));
			const seriesById = new Map(series.map(item => [item.id, item]));

			const hiddenSeries = series.filter(item => item.hidden).map(item => ({ tid: item.tid, title: item.title }));
			cache = {
				schemaVersion: 1,
				generatedAt: Date.now(),
				availability: {
					status: availability.status,
					reason: availability.reason,
					message: availability.message,
					dictionary: useSyobocal ? (fixed && !fixed.db ? 'missing' : 'ready') : 'disabled',
					channelMap: channelMapState(),
					progLookup: availability.progLookup,
					technical: availability.technical
				},
				summary: { ...projected.summary, series: series.filter(item => item.counts.currentRecordings > 0).length },
				series,
				attention: groupAttention(projected, seriesById, projectOptions.resolver, projectOptions.programExplorer),
				hiddenSeries
			};
			if (fixed) projection = {
				...preparedProjection, placements, evidenceRevision: 0, indexes: seriesProjector.indexLedgers(inputs),
				groups: new Map(projected.series.map(item => [item.id, item])),
				unassigned: new Map(projected.unassigned.map(item => [item.event.key, item]))
			};
			eventIndex = builtEvents.events;
			const completed = performance.now();
			metrics = { ledgerReadMs: inputsRead - started, dictionaryAndIndexMs: prepared - inputsRead,
				projectionMs: completed - prepared, totalMs: completed - started, events: eventIndex.size,
				series: cache.series.length, attentionGroups: cache.attention.length,
				attentionEvents: cache.attention.reduce((n, group) => n + group.events.length, 0) };
			cacheSignature = signature;
			return withDictionaryStatus(cache);
		} catch (error) {
			if (options.throwOnFailure) throw error;
			return unavailable(error.code || 'series-projection-failed', error.message || 'シリーズ情報を生成できませんでした');
		}
	}

	function thumbnails() {
		const checked = new Map();
		return id => {
			if (!checked.has(id)) checked.set(id, thumbnailModifiedAt(options.thumbnailDir, id) !== null);
			return checked.get(id);
		};
	}

	function updateLedgers(next, pruneHiddenTids) {
		const started = performance.now();
		const externalChanged = fixed.schedule !== next.schedule || fixed.independentMap !== next.independentMap ||
			fixed.progEvidence !== next.progEvidence;
		const evidenceRevision = projection.evidenceRevision + Number(externalChanged);
		const progSnapshot = next.progLookupStore?.getSnapshot();
		const availability = externalChanged || fixed.progLookupStore !== next.progLookupStore ? {
			...cache.availability, ...progLookupAvailability(progSnapshot),
			channelMap: next.independentMap ? 'ready' : 'missing',
			...(externalChanged ? { pastReevaluationPending: true } : {})
		} : cache.availability;
		if (!externalChanged && required.every(name => fixed.inputs[name] === next.inputs[name])) {
			Object.assign(fixed, next);
			progLookupStore = next.progLookupStore;
			if (availability !== cache.availability) cache = { ...cache, availability };
			return { snapshot: cache, changed: false, updatedKeys: new Set(), metrics: {
				totalMs: performance.now() - started, changedEvents: 0, resolvedEvents: 0, affectedSeries: 0, affectedAttention: 0 } };
		}
		const now = Date.now();
		const indexes = seriesProjector.indexLedgers(next.inputs, fixed.inputs, projection.indexes);
		const { keys, reordered, order, built } = seriesProjector.ledgerDelta(indexes, projection.indexes, fixed.builtEvents);
		const affected = new Set([...keys].filter(key => {
			const old = eventIndex.get(key), event = built.events.get(key);
			if (!old || !event) return Boolean(old || event);
			return reordered.has(key) || !seriesProjector.samePlacementInputs(old.program, event.program) ||
				!isDeepStrictEqual(eventView(seriesProjector.eventView(old)), eventView(seriesProjector.eventView(event)));
		}));
		const canPropagate = event => seriesProjector.isCurrentReservation(event, now);
		const reservations = new Set();
		const candidates = externalChanged ? built.events.keys() : keys;
		for (const key of candidates) {
			const event = built.events.get(key);
			if (!canPropagate(event)) continue;
			const formerPlacement = projection.placements.get(key);
			if (!externalChanged && (!formerPlacement || formerPlacement.evidenceRevision === evidenceRevision)) continue;
			affected.add(key);
			reservations.add(key);
		}

		if (!affected.size && !externalChanged) {
			if (built.sourceRecords !== cache.summary.sourceRecords || built.unidentifiedRecords !== cache.summary.unidentifiedRecords) {
				cache = { ...cache, summary: { ...cache.summary, sourceRecords: built.sourceRecords,
					unidentifiedRecords: built.unidentifiedRecords,
					collapsedSourceRecords: built.sourceRecords - built.events.size - built.unidentifiedRecords } };
			}
			if (availability !== cache.availability) cache = { ...cache, availability };
			Object.assign(fixed, next, { builtEvents: built });
			progLookupStore = next.progLookupStore;
			eventIndex = built.events;
			projection.indexes = indexes;
			return { snapshot: cache, changed: false, updatedKeys: keys, metrics: {
				totalMs: performance.now() - started, changedEvents: keys.size, resolvedEvents: 0, affectedSeries: 0, affectedAttention: 0 } };
		}
		const ordered = events => new Map([...events].sort(([a], [b]) => order.get(a) - order.get(b)));
		const preparedProjection = externalChanged ?
			prepareProjection(next, next.schedule, progSnapshot, undefined, projection) : projection;
		const { projectOptions, shape } = preparedProjection;
		const changedEvents = new Map();
		const previousPlacements = new Map(projection.placements);
		const affectedSeries = new Set();
		const affectedAttention = new Set();
		const propagationGroups = new Set();
		const baseResolutions = new Map();
		let resolved = 0;
		for (const key of affected) {
			const former = eventIndex.get(key);
			const event = built.events.get(key);
			if (!reservations.has(key) && former && event && seriesProjector.samePlacementInputs(former.program, event.program)) continue;
			if (externalChanged && reservations.has(key)) {
				previousPlacements.delete(key);
				resolved++;
				continue;
			}
			const identity = previousPlacements.get(key)?.baseResolution.workIdentity;
			if (former) propagationGroups.add(seriesProjector.propagationGroup(former.program, identity));
			if (event) propagationGroups.add(seriesProjector.propagationGroup(event.program));
			previousPlacements.delete(key);
			if (event) resolved++;
		}
		propagationGroups.delete(null);
		if (propagationGroups.size) for (const [key, placed] of previousPlacements) {
			const event = built.events.get(key);
			const base = placed.baseResolution;
			if (!canPropagate(event) || base.workConfirmed || base.tidConfirmed ||
				base.scheduleConflict || !['multiple', 'no-candidate'].includes(base.classification)) continue;
			if (!propagationGroups.has(seriesProjector.propagationGroup(event.program, base.workIdentity))) continue;
			affected.add(key);
			if (placed.evidenceRevision === evidenceRevision) baseResolutions.set(key, base);
			else resolved++;
			previousPlacements.delete(key);
		}
		for (const key of affected) {
			const event = built.events.get(key);
			const id = projection.placements.get(key)?.placement.seriesId;
			if (id) affectedSeries.add(id);
			const attention = projection.unassigned.get(key);
			if (attention) affectedAttention.add(attentionKey(attention));
			if (event) changedEvents.set(key, event);
		}
		let checkedAnchors = 0;
		const placements = new Map(previousPlacements);
		const project = (events, previous, extra) => seriesProjector.projectSeries({
			...projectOptions, ...extra, builtEvents: { events },
			previousPlacements: previous, placements, evidenceRevision
		});
		const changed = project(ordered(changedEvents), previousPlacements, {
			canPropagate, baseResolutions,
			// Inherited placements are still eligible as evidence, including events
			// whose recording results changed in this batch. Use pre-propagation decisions.
			getAnchorEvents: (inSlot, canAnchor) => [...previousPlacements].flatMap(([key, value]) => {
				const event = built.events.get(key);
				if (!inSlot(event)) return [];
				if (value.evidenceRevision === evidenceRevision) return [{ event, resolution: value.baseResolution,
					propagatedResolution: value.propagated ? value.resolution : null }];
				if (!canAnchor(event)) return [{ event, resolution: null }];
				checkedAnchors++;
				return [{ event, resolution: projectOptions.resolver.resolve(event.program) }];
			})
		});
		for (const item of changed.series) affectedSeries.add(item.id);
		for (const item of changed.unassigned) affectedAttention.add(attentionKey(item));
		const rawGroups = new Map(projection.groups);
		const seriesById = new Map(cache.series.map(item => [item.id, item]));
		if (affectedSeries.size) {
			const members = new Map(changedEvents);
			for (const id of affectedSeries) {
				for (const episode of rawGroups.get(id)?.episodes || []) for (const event of episode.events) {
					if (!affected.has(event.key)) members.set(event.key, built.events.get(event.key));
				}
				rawGroups.delete(id);
				seriesById.delete(id);
			}
			for (const item of project(ordered(members), placements).series) {
				rawGroups.set(item.id, item);
				seriesById.set(item.id, shape(item, null));
			}
		}
		// New ProgLookup flags change the boundaries of that TID only; the placements stand.
		if (externalChanged && preparedProjection.progBoundaries !== projection.progBoundaries) {
			for (const [id, item] of seriesById) {
				if (affectedSeries.has(id) || item.tid == null || sameProgBoundary(projection.progBoundaries?.get(item.tid),
					preparedProjection.progBoundaries.get(item.tid))) continue;
				const { episodeBoundaries: former, ...rest } = item;
				const boundaries = episodeBoundaries(id, item.episodes, preparedProjection.progBoundaries.get(item.tid));
				seriesById.set(id, Object.keys(boundaries).length ? { ...rest, episodeBoundaries: boundaries } : rest);
			}
		}
		const unassigned = new Map(projection.unassigned);
		for (const key of affected) unassigned.delete(key);
		for (const item of changed.unassigned) unassigned.set(item.event.key, item);
		const attentionById = new Map(cache.attention.map(item => [item.id, item]));
		if (affectedAttention.size) {
			for (const id of affectedAttention) attentionById.delete(id);
			const members = [...unassigned.values()].filter(item => affectedAttention.has(attentionKey(item)))
				.sort((a, b) => order.get(a.event.key) - order.get(b.event.key));
			for (const group of groupAttention({ unassigned: members }, seriesById, projectOptions.resolver, projectOptions.programExplorer)) {
				attentionById.set(group.id, group);
			}
		}
		// A group can offer a link to a series even when none of its own events
		// changed. Refresh those links when a referenced series appears/disappears.
		const seriesChanged = [...affectedSeries].some(id => seriesById.has(id) !== projection.groups.has(id));
		if (seriesChanged) for (const group of attentionById.values()) {
			const ids = group.candidateTids.map(tid => 'syobocal:' + tid).concat(group.candidates.map(item => item.id).filter(Boolean));
			const candidateSeriesIds = ids.filter(id => seriesById.has(id));
			if (!isDeepStrictEqual(candidateSeriesIds, group.candidateSeriesIds)) {
				attentionById.set(group.id, { ...group, candidateSeriesIds });
			}
		}
		const series = [...seriesById.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
		pruneHiddenTids(next, series);
		const attention = [...attentionById.values()].sort((a, b) =>
			a.title.localeCompare(b.title, 'ja') || order.get(a.events[0]?.key) - order.get(b.events[0]?.key));
		const totals = { automaticConfirmed: 0, workRulePlacements: 0, manualPlacements: 0, propagated: 0, duplicateEventLinks: 0,
			episodeBuckets: 0, eventLinks: 0 };
		for (const { placement, propagated } of placements.values()) {
			if (placement.reason === 'automatic-confirmed') totals.automaticConfirmed++;
			if (placement.reason === 'work-rule') totals.workRulePlacements++;
			if (placement.reason === 'manual-override' || placement.reason === 'manual-unlinked') totals.manualPlacements++;
			if (propagated) totals.propagated++;
			totals.duplicateEventLinks += placement.episodeLinks.length - new Set(placement.episodeLinks.map(link => link.key)).size;
		}
		for (const item of rawGroups.values()) {
			totals.episodeBuckets += item.episodes.length;
			for (const episode of item.episodes) totals.eventLinks += episode.events.length;
		}
		const { sourceRecords, unidentifiedRecords } = built;
		const summary = { ...totals, sourceRecords, unidentifiedRecords, uniqueEvents: built.events.size,
			collapsedSourceRecords: sourceRecords - built.events.size - unidentifiedRecords,
			series: series.filter(item => item.counts.currentRecordings > 0).length, unassigned: unassigned.size };
		// Changes limited to provenance counters must still advance input freshness.
		const comparable = ({ sourceRecords, collapsedSourceRecords, ...visible }) => visible;
		const visibleChange = externalChanged || next.manualState.generation !== cache.manualGeneration || !isDeepStrictEqual(comparable(cache.summary), comparable(summary)) ||
			!isDeepStrictEqual(cache.series, series) || !isDeepStrictEqual(cache.attention, attention);
		cache = visibleChange ? { ...cache, availability, generatedAt: Date.now(), series, attention, summary, manualGeneration: next.manualState.generation,
			hiddenSeries: series.filter(item => item.hidden).map(item => ({ tid: item.tid, title: item.title })) } : { ...cache, availability, summary };
		Object.assign(fixed, next, { builtEvents: built });
		eventIndex = built.events;
		progLookupStore = next.progLookupStore;
		projection = { ...preparedProjection, evidenceRevision, indexes, placements, groups: rawGroups, unassigned };
		return { snapshot: cache, changed: visibleChange, externalChanged, updatedKeys: keys,
			metrics: { totalMs: performance.now() - started, changedEvents: keys.size, resolvedEvents: resolved,
				recheckedAnchors: checkedAnchors, affectedSeries: affectedSeries.size, affectedAttention: affectedAttention.size } };
	}

	function readProjectionInputs() {
		if (fixed) return fixed.inputs;
		for (const name of required) {
			if (!ledgerPaths[name] || !fs.existsSync(ledgerPaths[name])) {
				throw Object.assign(new Error(name + '台帳が準備されていません'), { statusCode: 503 });
			}
		}
		return {
			reserves: readArray(ledgerPaths.reserves),
			recorded: readArray(ledgerPaths.recorded),
			match: readArray(ledgerPaths.match)
		};
	}

	function getEvent(eventKey) {
		if (fixed) eventIndex = fixed.builtEvents.events;
		else getSnapshot();
		if (!eventIndex || (!fixed && !cacheSignature)) throw Object.assign(new Error('シリーズ情報を準備中です'), { statusCode: 503 });
		const event = eventIndex.get(eventKey);
		if (!event) {
			throw Object.assign(new Error('対象イベントが現在の台帳に存在しません'), { statusCode: 404 });
		}
		return event;
	}

	function ensureEventExists(eventKey) {
		getEvent(eventKey);
	}

	function dramaSelection(input, saved) {
		if (input.tid != null || input.episode != null) throw Object.assign(new Error('実写作品の指定が不正です'), { statusCode: 400 });
		const seriesId = input.seriesId;
		const previous = saved?.seriesId === seriesId ? saved : null;
		const work = loadDramaSelection(options.dramaPath, seriesId, options.dramaSources);
		const metadata = work || previous;
		if (!metadata) throw Object.assign(new Error('指定した実写作品は作品辞書に存在しません'), { statusCode: 400 });
		const episodes = resolveDramaEpisodes(input.episodeKeys ?? [], work, previous);
		return { work, previous, override: { seriesId, title: metadata.title, firstYear: metadata.firstYear, season: metadata.season, episodes } };
	}

	function previewManualSelection(input) {
		ensureEnabled();
		const event = getEvent(input && input.eventKey);
		if (isDramaId(input.seriesId)) {
			const { work, previous, override } = dramaSelection(input, manualStore.get(event.key));
			const currentResolver = initializeResolver(progLookupStore ? progLookupStore.getSnapshot() : null);
			const rule = buildDramaWorkRule(event, work, override.seriesId, currentResolver);
			const choices = new Map((previous?.episodes || []).map(row => [row.key, row]));
			for (const [key, value] of work?.episodes || []) choices.set(key, value);
			return { seriesId: override.seriesId, title: override.title, tid: null, episode: null, episodeConfirmed: false,
				dramaEpisodes: [...choices.values()].map(({ key, label, episode }) => ({
					key, label, subtitle: episode?.subtitle?.value || null,
					subtitleCandidate: (episode?.subtitleCandidate || episode?.originalSubtitleCandidate)?.value || null
				})),
				workRuleProposal: { eligible: Boolean(rule), reason: rule ?
					'同じ放送サービス・作品名の後続番組へ作品を適用します。話数は各番組で判定します。' :
					'選択した番組にだけ保存します。' } };
		}
		if (input.seriesId) {
			const local = manualStore.getLocalSeries(input.seriesId);
			if (!local) throw Object.assign(new Error('オリジナル登録が存在しません'), { statusCode: 400 });
			return { seriesId: local.id, title: local.title, tid: null, episode: null, episodeConfirmed: false,
				workRuleProposal: { eligible: false, reason: 'オリジナルシリーズは個別の関連付けのみ保存します。EP指定は不要です。' } };
		}
		const currentResolver = initializeResolver(progLookupStore ? progLookupStore.getSnapshot() : null);
		const tid = Number(input && input.tid);
		const preview = currentResolver.previewSelection(event.program, tid);
		if (!preview) throw Object.assign(new Error('指定したTIDは作品辞書に存在しません'), { statusCode: 400 });
		const requested = Number(input && input.episode);
		const requestedEpisode = Number.isInteger(requested) && requested > 0 ?
			currentResolver.getDictionaryEpisode(tid, requested) : null;
		const workRuleProposal = buildWorkRuleProposal(event, tid, currentResolver);
		return Object.assign(preview, {
			requestedEpisode: requestedEpisode && requestedEpisode.episode || null,
			requestedSubtitle: requestedEpisode && requestedEpisode.subtitle || null,
			workRuleProposal: {
				eligible: workRuleProposal.eligible,
				reason: workRuleProposal.reason
			}
		});
	}

	function setManualOverride(input) {
		ensureEnabled();
		const eventKey = input && input.eventKey;
		const event = getEvent(eventKey);
		if (isDramaId(input.seriesId)) {
			const { work, override } = dramaSelection(input, manualStore.get(eventKey));
			const resolver = initializeResolver(progLookupStore ? progLookupStore.getSnapshot() : null);
			const rule = buildDramaWorkRule(event, work, override.seriesId, resolver);
			const replaced = manualStore.getWorkRules().filter(item => item.sourceEventKey === eventKey &&
				(rule || item.seriesId && item.seriesId !== override.seriesId)).map(item => item.id);
			const saved = manualStore.setWithWorkRule(eventKey, override, rule, replaced);
			cache = null; cacheSignature = null;
			return { eventKey, override: saved.override, workRule: saved.workRuleId ? workRuleSummary({ ...saved.workRule, id: saved.workRuleId }) : null };
		}
		if (input.seriesId) {
			const saved = manualStore.setWithWorkRule(eventKey, { seriesId: input.seriesId, episode: null }, null,
				manualStore.getWorkRules().filter(rule => rule.sourceEventKey === eventKey).map(rule => rule.id));
			cache = null; cacheSignature = null;
			return { eventKey, override: saved.override, workRule: null };
		}
		const currentResolver = initializeResolver(progLookupStore ? progLookupStore.getSnapshot() : null);
		const tid = Number(input && input.tid);
		if (!currentResolver.getDictionaryTitle(tid)) {
			throw Object.assign(new Error('指定したTIDは作品辞書に存在しません'), { statusCode: 400 });
		}
		const proposal = buildWorkRuleProposal(event, tid, currentResolver);
		const sourceRuleIds = manualStore.getWorkRules()
			.filter(rule => rule.sourceEventKey === eventKey).map(rule => rule.id);
		const saved = manualStore.setWithWorkRule(eventKey, { tid, episode: input && input.episode, title: currentResolver.getDictionaryTitle(tid).title },
			proposal.eligible ? proposal.rule : null, sourceRuleIds);
		cache = null;
		cacheSignature = null;
		return {
			eventKey,
			override: saved.override,
			workRule: saved.workRuleId ? Object.assign(workRuleSummary(saved.workRule), { id: saved.workRuleId }) : null,
			workRuleStatus: proposal.reason
		};
	}

	function setManualOverrides(input) {
		ensureEnabled();
		const groupId = text(input && input.groupId);
		const eventKeys = input && input.eventKeys;
		if (!Array.isArray(eventKeys) || eventKeys.length === 0 ||
			eventKeys.some(key => !text(key)) || new Set(eventKeys).size !== eventKeys.length) {
			throw Object.assign(new Error('一括補正の対象が不正です'), { statusCode: 400 });
		}
		const snapshot = getSnapshot();
		const attention = snapshot && Array.isArray(snapshot.attention) ? snapshot.attention : [];
		const submitted = eventKeys.slice().sort((left, right) => left.localeCompare(right, 'en'));
		if (groupId) {
			// Keep the existing whole-group contract unchanged.
			const group = attention.find(item => item.id === groupId);
			const current = group ? group.events.map(event => event.key)
				.sort((left, right) => left.localeCompare(right, 'en')) : [];
			if (!group || submitted.length !== current.length || submitted.some((key, index) => key !== current[index])) {
				throw Object.assign(new Error('要確認グループの対象が変更されました'), {
					code: 'attention-group-changed', statusCode: 409
				});
			}
		} else {
			const available = new Set(attention.flatMap(group => group.events.map(event => event.key)));
			if (submitted.some(key => !available.has(key))) {
				throw Object.assign(new Error('選択した番組が要確認一覧から変更されました'), {
					code: 'attention-selection-changed', statusCode: 409
				});
			}
		}
		const conflicts = submitted.filter(eventKey => manualStore.get(eventKey));
		if (conflicts.length) {
			throw Object.assign(new Error('個別の手動補正が追加されたため一括保存できません'), {
				code: 'manual-overrides-conflict', statusCode: 409, eventKeys: conflicts
			});
		}
		if (isDramaId(input.seriesId)) {
			const { override } = dramaSelection({ seriesId: input.seriesId, tid: input.tid }, null);
			const saved = manualStore.setMany(submitted, override);
			cache = null; cacheSignature = null;
			return { groupId, seriesId: input.seriesId, count: saved.length, eventKeys: submitted };
		}
		if (input.seriesId) {
			const saved = manualStore.setMany(submitted, { seriesId: input.seriesId, episode: null });
			cache = null; cacheSignature = null;
			return { groupId, seriesId: input.seriesId, count: saved.length, eventKeys: submitted };
		}
		const currentResolver = initializeResolver(progLookupStore ? progLookupStore.getSnapshot() : null);
		const tid = Number(input && input.tid);
		if (!currentResolver.getDictionaryTitle(tid)) {
			throw Object.assign(new Error('指定したTIDは作品辞書に存在しません'), { statusCode: 400 });
		}
		const saved = manualStore.setMany(submitted, { tid, episode: null, title: currentResolver.getDictionaryTitle(tid).title });
		cache = null;
		cacheSignature = null;
		return { groupId, tid, count: saved.length, eventKeys: submitted };
	}

	function removeManualOverride(eventKey) {
		ensureEnabled();
		ensureEventExists(eventKey);
		const removed = manualStore.remove(eventKey);
		cache = null;
		cacheSignature = null;
		return { eventKey, removed };
	}

	function removeWorkRule(input) {
		ensureEnabled();
		const id = input && input.id;
		const removed = manualStore.removeWorkRule(id);
		cache = null;
		cacheSignature = null;
		return { id, removed };
	}

	function setSeriesHidden(input) {
		ensureEnabled();
		const tid = input && input.tid;
		const hidden = input && input.hidden;
		if (!Number.isInteger(tid) || tid <= 0) {
			throw Object.assign(new Error('TIDが不正です'), { statusCode: 400 });
		}
		if (typeof hidden !== 'boolean') {
			throw Object.assign(new Error('非表示状態が不正です'), { statusCode: 400 });
		}
		const result = manualStore.setHiddenTid(tid, hidden);
		if (result.changed) {
			cache = null;
			cacheSignature = null;
		}
		return result;
	}

	function searchTitles(query, limit, kind) {
		ensureEnabled();
		const currentResolver = initializeResolver(progLookupStore ? progLookupStore.getSnapshot() : null);
		const local = kind === 'tid' ? [] : manualStore.listLocalSeries(query);
		let matches;
		if (kind === 'tid' && !String(query || '').trim()) {
			matches = [];
			for (const item of (options.resolverResources?.().dictionary || dictionary).titles.values()) {
				matches.push({ tid: item.tid, title: item.title, firstYear: item.firstYear || null });
				if (matches.length >= (limit || 20)) break;
			}
		} else matches = currentResolver.searchDictionaryTitles(query, limit);
		const titles = matches.map(item => ({ ...item, id: 'syobocal:' + item.tid, kind: 'tid' }));
		return [...local.slice(0, limit || 20), ...titles];
	}

	function getDictionaryView(input) {
		ensureEnabled();
		if (!useSyobocal || (fixed && !fixed.db)) {
			throw Object.assign(new Error('しょぼいカレンダー辞書を利用できません'), { statusCode: 404 });
		}
		const currentResolver = initializeResolver(progLookupStore ? progLookupStore.getSnapshot() : null);
		return readSyobocalDictionary(currentResolver, input, fixed?.publication.generation || null);
	}

	function getBackfillRequests(settings) {
		if (!enabled || !progLookupStore) return [];
		// Automatic acquisition may use the last projection, but must not
		// synchronously rebuild the complete series view on a timer.
		const snapshot = settings && settings.background ? cache : getSnapshot();
		if (!snapshot || !Array.isArray(snapshot.attention)) return [];
		let map;
		try {
			const source = fixed ? fixed.independentMap : syobocalChannelMap.readIndependentChannelMap(options.channelMapPath);
			if (!source) return [];
			map = new Map((Array.isArray(source.channels) ? source.channels : [])
				.filter(entry => entry.status === 'verified')
				.map(entry => [Number(entry.nid) + ':' + Number(entry.sid), [Number(entry.chId)]]));
		} catch (_) {
			return [];
		}
		const current = Date.now();
		const minimum = current - 30 * 24 * 60 * 60 * 1000;
		let activeTitles = new Set();
		try {
			activeTitles = new Set((fixed ? fixed.inputs.reserves : readArray(ledgerPaths.reserves)).map(item => text(item.title || item.fullTitle))
				.filter(Boolean).map(value => value.normalize('NFKC').trim()));
		} catch (_) {}
		const groups = new Map();
		for (const group of snapshot.attention) {
			for (const event of Array.isArray(group.events) ? group.events : []) {
				const start = Number(event.start);
				if (!Number.isFinite(start) || start < minimum || start > current) continue;
				const chIds = map.get(Number(event.channel && event.channel.nid) + ':' + Number(event.channel && event.channel.sid));
				if (!chIds || !chIds.length) continue;
				const day = new Date(start + 9 * 60 * 60 * 1000);
				const dayStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) - 9 * 60 * 60 * 1000;
				const key = String(dayStart);
				const hasRecording = Array.isArray(event.recordings) && event.recordings.some(recording => !recording.deleted && !recording.fileMissing);
				const relatedToReservation = event.reservation || activeTitles.has(text(event.title || event.fullTitle, '').normalize('NFKC').trim());
				const priority = hasRecording ? 1 : relatedToReservation ? 2 : 3;
				if (!groups.has(key)) groups.set(key, { startMs: dayStart, endMs: dayStart + 24 * 60 * 60 * 1000, chIds: chIds.slice(), priority });
				else {
					const target = groups.get(key);
					target.priority = Math.min(target.priority, priority);
					for (const chId of chIds) if (!target.chIds.includes(chId)) target.chIds.push(chId);
				}
			}
		}
		return Array.from(groups.values()).map(group => Object.assign(group, { chIds: group.chIds.sort((a, b) => a - b) }))
			.sort((left, right) => left.priority - right.priority || right.startMs - left.startMs);
	}

	// Display generation is deliberately absent. Only this event's effective
	// correction inputs invalidate the optimistic check.
	function getCorrectionContext(eventKey, state) {
		const event = getEvent(eventKey);
		return { eventKey, title: event.program.title, fullTitle: event.program.fullTitle,
			episode: event.program.episode, manual: (state || manualStore.exportState()).overrides[eventKey] || null,
			rules: Object.entries((state || manualStore.exportState()).workRules).filter(([, rule]) =>
				rule.sourceEventKey === eventKey || workRuleMatches(rule, event, event.program)).map(([id, rule]) => ({
					id, tid: rule.tid, seriesId: rule.seriesId, token: createHash('sha256').update(stableJson(rule)).digest('hex') })),
			dictionaryGeneration: fixed?.publication.generation };
	}

	function getCorrectionRevision(input, manualState) {
		const event = getEvent(input.eventKey);
		const program = event.program;
		const state = manualState || fixed?.manualState || manualStore.exportState();
		const tid = Number(input.tid) || null;
		const currentResolver = initializeResolver(progLookupStore ? progLookupStore.getSnapshot() : null);
		const proposal = tid ? buildWorkRuleProposal(event, tid, currentResolver) : null;
		const proposedId = proposal?.eligible ? seriesManualStore.workRuleId(proposal.rule) : null;
		const rules = Object.entries(state.workRules).filter(([id, rule]) =>
			rule.sourceEventKey === event.key || id === proposedId || workRuleMatches(rule, event, program))
			.sort(([a], [b]) => a.localeCompare(b));
		const source = fixed ? fixed.independentMap : syobocalChannelMap.readIndependentChannelMap(options.channelMapPath);
		const mapping = (source?.channels || []).find(row => row.nid === Number(program.channel?.nid) && row.sid === Number(program.channel?.sid));
		const candidates = (source?.unresolved || []).find(row => row.nid === Number(program.channel?.nid) && row.sid === Number(program.channel?.sid));
		const chIds = [...new Set([mapping?.chId, ...(candidates?.acquisitionCandidateChIds || [])].filter(Boolean))].sort((a, b) => a - b);
		const start = Number(program.start);
		const end = Number(program.end) || start + Number(program.seconds) * 1000;
		// The resolver also consults same-time broadcasts on other channels.
		// Fingerprint its effective result rather than only the local ChID rows.
		const { program: _program, id: _id, index: _index, mapping: _mapping, ...resolution } = currentResolver.resolve(program);
		// Use the same effective recording states as the published view. A
		// mirrored MATCH row can change provenance without changing any state.
		const view = eventView(seriesProjector.eventView(event));
		const recordings = view.recordings.map(({ recordedId, current, state, deletionKind }) =>
			({ recordedId, current, state, deletionKind }));
		const selectedPreview = tid ? currentResolver.previewSelection(program, tid) : null;
		const drama = isDramaId(input.seriesId) ? dramaSelection(input, state.overrides[event.key]) : null;
		const revision = { event: { key: event.key, program: seriesProjector.placementInputs(program),
			ids: view.ids, reservation: view.reservation !== null, recordings },
			override: state.overrides[event.key] || null, rules, dictionary: fixed?.publication.generation,
			chIds, mappingStatus: mapping?.status || null, coverage: progLookupStore ? progLookupStore.coverageFor(program, mapping) : null,
			complete: progLookupStore ? progLookupStore.isRangeCovered(start, end, chIds) : false, resolution, selectedPreview,
			selection: drama ? [drama.override, Boolean(drama.work)] :
				input.seriesId ? [input.seriesId, state.localSeries?.[input.seriesId] || null] : tid ? [tid, input.episode ?? null] : null };
		return createHash('sha256').update(stableJson(revision)).digest('hex');
	}

	function close() {
		if (resolver) resolver.close();
		if (dictionary) dictionary.close();
		else if (fixed?.db && !options.resolverResources) fixed.db.close();
		resolver = null;
		dictionary = null;
		resolverGeneration = null;
		cache = null;
		cacheSignature = null;
	}

	// Future skipped reservations of one series, by episode key. Kept out of the snapshot.
	let skippedPlacements = null;
	function getSkippedReservations(seriesId) {
		if (!enabled || !cache || !projection?.projectOptions) return [];
		if (skippedPlacements?.cache !== cache) {
			const now = Date.now();
			const rows = (fixed ? fixed.inputs.reserves : readArray(ledgerPaths.reserves)).filter(row => row?.isSkip === true &&
				(Number(row.end) || Number(row.start) + Number(row.seconds) * 1000) > now);
			skippedPlacements = { cache, list: seriesProjector.placeSkippedReservations(rows, projection.projectOptions) };
		}
		// The page's episode cards are keyed by number, not by the projector's link keys.
		return skippedPlacements.list.filter(item => item.seriesId === seriesId).map(item => ({
			episodes: [...new Set(item.episodeKeys.map(key => /^ep:(?:dict|prog):(\d+)$/u.exec(key)?.[1]).filter(Boolean).map(Number))],
			event: Object.assign(eventView(item.event, null), { reservation: { status: 'skipped', detailUrl: programDetailUrl(item.event, null) } })
		}));
	}

	return {
		getSkippedReservations,
		reloadDictionary, invalidate, getMetrics: () => metrics, getCorrectionContext, getCorrectionRevision, getManualGeneration: () => manualStore.getGeneration(),
		releaseUnusedIndexes: () => resolver?.releaseUnused(),
		getSnapshot, updateLedgers, getBackfillRequests, previewManualSelection,
		isCurrentPlacement(key) {
			return projection.placements.get(key)?.evidenceRevision === projection.evidenceRevision;
		},
		getResolverResources() {
			const current = initializeResolver(progLookupStore?.getSnapshot());
			return { resolver: current, dictionary };
		},
		setManualOverride, setManualOverrides, removeManualOverride, removeWorkRule, setSeriesHidden, searchTitles, getDictionaryView, close
	};
}

module.exports = { createSeriesService, refreshThumbnailView };
