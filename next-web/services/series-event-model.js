function text(value, fallback = null) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

export function seriesEventHref(context, fallbackTab = 'recordings') {
  if (!context?.seriesId) return null;
  const params = new URLSearchParams({ tab: fallbackTab, id: context.seriesId });
  if (context.eventKey) {
    params.set('event', context.eventKey);
    if (context.focusEpisode) params.set('focus', 'episode');
  }
  return `#series?${params.toString()}`;
}

export function recordedSeriesContext(item, index) {
  return index.get(item.key) || {
    eventKey: item.key,
    event: { ...item, resolution: null },
    seriesId: null,
    tidConfirmed: false,
    manual: false,
    candidates: []
  };
}

function seriesIdentity(series) {
  const seriesId = text(series.id);
  if (!seriesId) return null;
  const tid = positiveInteger(series.tid);
  if (seriesId.startsWith('syobocal:') && tid !== null) {
    return { label: `TID ${tid}`, source: 'しょぼいカレンダー', id: String(tid) };
  }
  const separator = seriesId.indexOf(':');
  const namespace = seriesId.slice(0, separator);
  const id = seriesId.slice(separator + 1);
  if (separator <= 0 || !id) return null;
  if (namespace === 'bangumi' && /^[1-9]\d*$/u.test(id)) {
    return { label: `BG ${id}`, source: series.source === 'bangumi-wikipedia' ? 'Bangumi / Wikipedia' : 'Bangumi', id };
  }
  if (namespace === 'wikipedia') return { label: `WK ${id.slice(0, 8)}`, source: 'Wikipedia', id: seriesId };
  if (namespace === 'local') return { label: `OG ${id.slice(0, 8)}`, source: 'オリジナルシリーズ', id: seriesId };
  return null;
}

export function buildSeriesIdentificationIndex(snapshot) {
  const links = new Map();
  // Only finalized placements appear in series. Candidates are in attention.
  for (const series of snapshot?.series || []) {
    const identity = seriesIdentity(series);
    if (!identity) continue;
    for (const episode of series.episodes || []) {
      const episodeLabel = episode.confirmed === true ? text(episode.label) : null;
      const subtitle = episodeLabel && text(episode.dictionarySubtitle);
      for (const event of episode.events || []) {
        const key = text(event.key);
        if (!key) continue;
        if (!links.has(key)) {
          const resolution = event.resolution;
          const decision = resolution?.manual?.active === true ? '手動関連付け' :
            resolution?.workRule?.active === true ? '作品ルール' :
            resolution?.workConfirmed === true || resolution?.tidConfirmed === true ? '自動確定' : null;
          links.set(key, { identity, seriesId: series.id, title: text(series.title), decision, episodes: new Map() });
        }
        if (episodeLabel) links.get(key).episodes.set(episodeLabel, subtitle);
      }
    }
  }
  return new Map([...links].map(([key, { identity, seriesId, title, decision, episodes }]) => [key, {
    key: 'series',
    label: identity.label,
    seriesId,
    eventKey: episodes.size ? key : null,
    description: [
      title,
      `出典　${identity.source}`,
      `作品ID　${identity.id}`,
      episodes.size ? `EP　${[...episodes.keys()].join('・')}` : 'EP未確定',
      ...[...episodes].filter(([, subtitle]) => subtitle).map(([episode, subtitle]) =>
        `${episodes.size > 1 ? episode + '　' : '副題　'}${subtitle}`),
      decision && `判定　${decision}`
    ].filter(Boolean).join('\n')
  }]));
}

export function buildSeriesEventIndex(snapshot) {
  const index = new Map();
  for (const series of Array.isArray(snapshot?.series) ? snapshot.series : []) {
    const tid = positiveInteger(series.tid);
    for (const episode of Array.isArray(series.episodes) ? series.episodes : []) {
      for (const event of Array.isArray(episode.events) ? episode.events : []) {
        const eventKey = text(event.key);
        if (eventKey === null) continue;
        const manualEpisode = positiveInteger(event.resolution?.manual?.episode);
        const episodeSource = event.resolution?.manual?.episodeSource ||
          event.resolution?.workRule?.episodeSource || event.resolution?.episodeConfirmationSource || null;
        let context = index.get(eventKey);
        if (!context) {
          context = {
            eventKey,
            event,
            seriesId: text(series.id),
            seriesTitle: text(series.title, '作品名未取得'),
            tid,
            tidConfirmed: tid !== null,
            episodeConfirmed: false,
            multipleEpisodeConfirmed: false,
            episode: null,
            episodes: [],
            episodeHint: positiveInteger(event.episode),
            episodeLabel: 'EP未確定',
            manualEpisode,
            episodeSource,
            manual: event.resolution?.manual?.active === true,
            workRule: event.resolution?.workRule?.active === true ? event.resolution.workRule : null,
            candidates: series.source ? [{ id: series.id, source: series.source, title: series.title, firstYear: series.firstYear, season: series.season }] :
              tid === null ? [] : [{ tid, title: text(series.title, `TID ${tid}`) }],
            _episodeNumbers: new Set(),
            _externalLabels: new Set()
          };
          index.set(eventKey, context);
        }
        const number = episode.confirmed && Number.isFinite(episode.number) && episode.number > 0 ? episode.number : null;
        if (number !== null) context._episodeNumbers.add(number);
        if (series.source && episode.confirmed && episode.label) context._externalLabels.add(episode.label);
      }
    }
  }
  for (const context of index.values()) {
    context.episodes = Array.from(context._episodeNumbers).sort((left, right) => left - right);
    context.episodeConfirmed = context.episodes.length > 0;
    context.multipleEpisodeConfirmed = context.episodes.length > 1;
    context.episode = context.episodes.length === 1 ? context.episodes[0] : null;
    context.episodeLabel = context.episodes.length === 0 ? 'EP未確定' :
      context.episodes.length === 1 ? `第${context.episodes[0]}話` : `第${context.episodes.join('・')}話`;
    if (context._externalLabels.size) {
      context.episodeLabel = [...context._externalLabels].join('・');
      context.episodeConfirmed = true;
      context.multipleEpisodeConfirmed = context._externalLabels.size > 1;
      if (context.multipleEpisodeConfirmed) context.episode = null;
    }
    delete context._episodeNumbers;
    delete context._externalLabels;
  }
  for (const group of Array.isArray(snapshot?.attention) ? snapshot.attention : []) {
    for (const event of Array.isArray(group.events) ? group.events : []) {
      const eventKey = text(event.key);
      if (eventKey === null || index.has(eventKey)) continue;
      index.set(eventKey, {
        eventKey,
        event,
        seriesId: null,
        seriesTitle: null,
        tid: null,
        tidConfirmed: false,
        episodeConfirmed: false,
        multipleEpisodeConfirmed: false,
        episode: null,
        episodes: [],
        episodeHint: positiveInteger(event.episode),
        episodeLabel: 'EP未確定',
        manualEpisode: positiveInteger(event.resolution?.manual?.episode),
        episodeSource: event.resolution?.manual?.episodeSource ||
          event.resolution?.workRule?.episodeSource || event.resolution?.episodeConfirmationSource || null,
        manual: event.resolution?.manual?.active === true,
        workRule: event.resolution?.workRule?.active === true ? event.resolution.workRule : null,
        candidates: Array.isArray(group.candidates) ? group.candidates : []
      });
    }
  }
  return index;
}
