'use strict';

// Associate registered files with the series projection. These associations
// also serve the work-oriented library API used by older clients.
const path = require('node:path');
const { catalogStations, mp4DisplayFields } = require('./library-program');
const { broadcastKey } = require('./library-broadcast');

const UNCLASSIFIED = 'library:unclassified';
const PAGE_SIZE = 50;
const SHORT_SECONDS = 300;
const IGNORED_FOLDERS = /^(?:フォルダなし|今期録画中\d*|新しいフォルダー?|old|anime\d+|video\d+|recorded|\d+-\d+)$/iu;

function stem(filename) {
  return path.basename(String(filename), path.extname(String(filename)));
}

// The current file name, not the one read at import: a series rename moves the MP4 with its TS.
function mp4Stem(row) {
  const base = stem(row.path), tail = row.name?.splitTail;
  return tail && base.endsWith(tail) ? base.slice(0, -tail.length) : base;
}

// "GR27", "BS141" and "CS333" in a Chinachu file name are a type with the
// physical channel or the service ID.
function channelCodes(channels) {
  const codes = new Map();
  for (const channel of channels) {
    if (!channel?.id || !channel.type) continue;
    for (const value of [channel.channel, channel.sid]) {
      const code = String(channel.type) + String(value ?? '');
      if (value != null && !codes.has(code)) codes.set(code, String(channel.id));
    }
    if (channel.type === 'CS' && Number(channel.sid) === 333 && !codes.has('AT-X')) codes.set('AT-X', String(channel.id));
  }
  return codes;
}

function availableRecording(recording) {
  return recording.current && recording.recordedId && !recording.deleted && !recording.fileMissing;
}

// Places one MP4 on a work and episode. A TS recording of the same name is the
// strongest evidence; otherwise the names go through the series resolver and
// only an unheld confirmation counts. The subtitle in a name is never used.
function linkMp4(row, { siblings, broadcasts = new Map(), codes = new Map(), resolve }) {
  const sibling = siblings.get(mp4Stem(row));
  if (sibling) return { ...sibling, source: 'ts-sibling' };
  const name = row.name || {};
  // A stamped name points at the broadcast, which the series projection has already placed.
  const channelId = name.channelCode ? codes.get(name.channelCode) : null;
  const broadcast = channelId && Number.isFinite(name.startMs) ? broadcasts.get(broadcastKey(channelId, name.startMs)) : null;
  if (broadcast) return { ...broadcast, source: 'broadcast' };
  // Where the TS or its broadcast placed the file while that was still recorded.
  if (row.placement) return { ...row.placement, source: 'saved' };
  const episode = Number.isInteger(name.episode) ? name.episode : null;
  const program = { title: name.title, fullTitle: name.fullTitle, subTitle: '', episode, detail: '', description: '',
    ...(Number.isFinite(name.startMs) ? { start: name.startMs } : {}) };
  const attempts = [[program, 'filename']];
  if (name.folder && !IGNORED_FOLDERS.test(name.folder)) {
    attempts.push([{ ...program, title: name.folder, fullTitle: name.folder + ' ' + (name.fullTitle || '') }, 'folder']);
  }
  for (const [input, source] of attempts) {
    let resolution;
    try { resolution = resolve(input); } catch { continue; }
    if (!resolution || resolution.classification === 'no-candidate') continue;
    // A file name carries no genre. When the only rival is a work from the drama
    // dictionary, ask again as an animation title, as a broadcast's genre would.
    const rivals = resolution.candidates || [];
    if (resolution.classification !== 'confirmed' && rivals.some(candidate => candidate.tid == null) && rivals.some(candidate => candidate.tid != null)) {
      let anime = null;
      try { anime = resolve({ ...input, category: 'anime' }); } catch { anime = null; }
      if (anime?.classification === 'confirmed' && !anime.heldForSafety && anime.selectedTid) {
        return { tid: anime.selectedTid, episode, source: source + '-anime' };
      }
    }
    if (resolution.classification !== 'confirmed' || resolution.heldForSafety || !(resolution.selectedTid || resolution.selectedSeriesId)) {
      return { tid: null, episode, source, reason: resolution.reason || resolution.classification,
        candidates: (resolution.candidates || []).map(candidate => candidate.tid).filter(Boolean) };
    }
    return resolution.selectedTid ? { tid: resolution.selectedTid, episode, source } :
      { workId: resolution.selectedSeriesId, episode, source };
  }
  return { tid: null, episode, source: null, reason: 'no-candidate' };
}

function tsFile(recording) {
  return { kind: 'ts', recordedId: recording.recordedId, start: recording.start, end: recording.end,
    channelName: recording.channel?.name || null, durationSeconds: recording.recordedDurationSeconds ?? null,
    thumbnailUrl: recording.thumbnailUrl || null, detailUrl: recording.detailUrl || null };
}

function mp4File(row, link, findStation) {
  return { kind: 'mp4', ...mp4DisplayFields(row, findStation), id: row.id, path: row.path, name: path.basename(row.path), folder: row.name?.folder || null,
    durationSeconds: row.durationSeconds ?? null, start: row.name?.startMs ?? null, channelCode: row.name?.channelCode || null,
    linkSource: link.source, ...(link.reason ? { linkReason: link.reason } : {}), ...(link.short ? { short: true } : {}),
    ...(row.fileMissing ? { fileMissing: true } : {}) };
}

function buildLibrary({ series = [], mp4Rows = [], mp4Overrides = {}, recorded = [], recordedPaths = new Map(), channels = [], resolve = () => null,
  getTitle = () => null, getDictionaryEpisodes = () => [], getDramaWork = () => null }) {
  const works = new Map();
  const workByTid = new Map();
  const siblings = new Map();
  const broadcasts = new Map();
  const codes = channelCodes(channels);
  const findStation = catalogStations(recorded, channels);
  const ensureEpisode = (work, key, fields) => {
    if (!work.episodes.has(key)) work.episodes.set(key, { key, files: [], ...fields });
    return work.episodes.get(key);
  };
  for (const item of series) {
    const work = { id: item.id, tid: item.tid ?? null, title: item.title, firstYear: item.firstYear ?? null,
      thumbnailUrl: item.representativeThumbnailUrl || null, lastEpisode: item.episodeBoundaries?.last ?? null, episodes: new Map() };
    works.set(item.id, work);
    if (item.tid != null && !workByTid.has(item.tid)) workByTid.set(item.tid, work);
    for (const episode of item.episodes || []) {
      const entry = ensureEpisode(work, episode.key, { number: episode.number, label: episode.label,
        subtitle: episode.displaySubtitle || null, confirmed: episode.confirmed === true });
      for (const event of episode.events || []) {
        if (!event.channel?.id || !event.start) continue;
        const key = broadcastKey(event.channel.id, event.start);
        // Only a confirmed episode is precise enough to inherit.
        if (!broadcasts.has(key)) broadcasts.set(key, episode.confirmed ? { workId: work.id, episodeKey: entry.key } : { workId: work.id });
      }
      for (const recording of episode.recordings || []) {
        if (!availableRecording(recording)) continue;
        entry.files.push(tsFile(recording));
        const recorded = recordedPaths.get(String(recording.recordedId));
        if (recorded) {
          const name = stem(recorded);
          const previous = siblings.get(name);
          if (previous === undefined) siblings.set(name, { workId: work.id, episodeKey: entry.key });
          else if (previous && (previous.workId !== work.id || previous.episodeKey !== entry.key)) siblings.set(name, null);
        }
      }
    }
  }
  const unclassified = { id: UNCLASSIFIED, tid: null, title: '未分類', firstYear: null, thumbnailUrl: null, episodes: new Map() };
  const links = mp4Rows.map(row => {
    // A saved work can be gone, such as a deleted local series.
    const lost = row.placement?.workId && !works.has(row.placement.workId) && !getDramaWork(row.placement.workId);
    return linkMp4(lost ? { ...row, placement: null } : row, { siblings, broadcasts, codes, resolve });
  });
  // A held file follows the other files of the same title in its folder when
  // they all name one work and the resolver had that work among its candidates.
  const groupKey = row => path.dirname(row.path) + '\u0000' + String(row.name?.title || '').normalize('NFKC').replace(/\s+/gu, '');
  const groups = new Map();
  mp4Rows.forEach((row, index) => {
    const tid = links[index].tid ?? (links[index].workId ? works.get(links[index].workId)?.tid : null);
    if (!tid) return;
    if (!groups.has(groupKey(row))) groups.set(groupKey(row), new Set());
    groups.get(groupKey(row)).add(tid);
  });
  mp4Rows.forEach((row, index) => {
    const link = links[index];
    const agreed = !link.tid && !link.workId && link.candidates?.length ? groups.get(groupKey(row)) : null;
    if (agreed?.size === 1 && link.candidates.includes([...agreed][0])) {
      links[index] = { tid: [...agreed][0], episode: link.episode, source: 'folder-consensus' };
    }
  });
  const splits = new Map();
  for (const [index, row] of mp4Rows.entries()) {
    const override = mp4Overrides[row.id];
    const link = override ? { source: 'manual', episode: override.episode,
      ...(override.seriesId.startsWith('syobocal:') ? { tid: Number(override.seriesId.slice(9)) } : { workId: override.seriesId }) } : links[index];
    // A preview or extra is far shorter than an episode; its number is not the episode's.
    if (Number(row.durationSeconds) > 0 && row.durationSeconds < SHORT_SECONDS && !['ts-sibling', 'broadcast', 'saved', 'manual'].includes(link.source)) {
      link.episode = null;
      delete link.episodeKey;
      link.short = true;
    }
    let work = link.workId ? works.get(link.workId) : link.tid ? workByTid.get(link.tid) : null;
    if (!work && link.tid) {
      const title = getTitle(link.tid);
      work = { id: 'tid:' + link.tid, tid: link.tid, title: title?.title || 'TID ' + link.tid, firstYear: title?.firstYear || null,
        thumbnailUrl: null, episodes: new Map(), libraryOnly: true };
      for (const episode of getDictionaryEpisodes(link.tid)) {
        ensureEpisode(work, 'confirmed:' + episode.episode, { number: episode.episode, label: '第' + episode.episode + '話',
          subtitle: episode.subtitle || null, confirmed: true });
      }
      works.set(work.id, work);
      workByTid.set(link.tid, work);
    }
    if (!work && link.workId) {
      const drama = getDramaWork(link.workId);
      if (drama) {
        work = { id: link.workId, tid: null, title: drama.title, firstYear: drama.firstYear ?? drama.year ?? null,
          source: drama.source, thumbnailUrl: null, episodes: new Map(), libraryOnly: true };
        works.set(work.id, work);
      }
    }
    if (!work) {
      ensureEpisode(unclassified, row.name?.title || stem(row.path), { number: link.episode, label: row.name?.title || stem(row.path),
        subtitle: null, confirmed: false }).files.push(mp4File(row, link, findStation));
      continue;
    }
    // One broadcast of several episodes ("#01-#04") cut into a file for each.
    const range = /^(\d+)-(\d+)$/u.exec(row.name?.episode ?? '');
    if (range && !link.short && !row.fileMissing) {
      const key = [work.id, path.dirname(row.path), mp4Stem(row)].join('\u0000');
      if (!splits.has(key)) splits.set(key, { work, first: Number(range[1]), last: Number(range[2]), files: 0 });
      splits.get(key).files++;
    }
    let entry = link.episodeKey ? work.episodes.get(link.episodeKey) : null;
    if (!entry && link.episode !== null) {
      entry = [...work.episodes.values()].find(episode => episode.confirmed && episode.number === link.episode) ||
        ensureEpisode(work, 'confirmed:' + link.episode, { number: link.episode, label: '第' + link.episode + '話', subtitle: null, confirmed: true });
    }
    entry ??= link.short ? ensureEpisode(work, 'extras', { number: null, label: '短い映像（予告など）', subtitle: null, confirmed: false }) :
      ensureEpisode(work, 'episode-unresolved', { number: null, label: 'EP未確定', subtitle: null, confirmed: false });
    entry.files.push(mp4File(row, link, findStation));
  }
  // With as many files as episodes, all of them are there. Which file is which episode stays open:
  // the numbers of the files need not follow the broadcast.
  for (const { work, first, last, files } of splits.values()) {
    if (last <= first || files !== last - first + 1) continue;
    for (let number = first; number <= last; number++) {
      const entry = [...work.episodes.values()].find(episode => episode.confirmed && episode.number === number) ||
        ensureEpisode(work, 'confirmed:' + number, { number, label: '第' + number + '話', subtitle: null, confirmed: true });
      entry.splitMp4 = true;
    }
  }
  if (unclassified.episodes.size) works.set(UNCLASSIFIED, unclassified);
  return works;
}

const programText = program => program?.detail || program?.description;
const samePlacement = (a, b) => (a?.tid ?? a?.workId) === (b?.tid ?? b?.workId) && a?.episode === b?.episode;

// What an MP4 knows only through a TS or its broadcast record: the work and episode
// they place it on, and the programme details of a TS of the same episode. Returned
// for the rows that do not hold it yet, so that it outlives the TS.
function tsEvidence(works, mp4Rows, recorded) {
  const rows = new Map(mp4Rows.map(row => [String(row.id), row]));
  const recordings = new Map(recorded.filter(row => row?.id).map(row => [String(row.id), row]));
  const found = new Map();
  for (const work of works.values()) {
    if (work.id === UNCLASSIFIED) continue;
    for (const entry of work.episodes.values()) {
      const episode = entry.confirmed && Number.isInteger(entry.number) ? entry.number : null;
      const placement = { ...(work.tid != null ? { tid: work.tid } : { workId: work.id }), episode };
      const source = episode === null ? null : entry.files.filter(file => file.kind === 'ts')
        .map(file => recordings.get(String(file.recordedId))).find(programText);
      for (const file of entry.files) {
        const row = file.kind === 'mp4' && rows.get(String(file.id));
        if (!row) continue;
        const fields = {};
        if (['ts-sibling', 'broadcast'].includes(file.linkSource) && !samePlacement(row.placement, placement)) fields.placement = placement;
        if (source && !programText(row.program) && !samePlacement(row.episodeProgram, placement)) {
          fields.episodeProgram = { ...placement, description: source.description || '', detail: source.detail || '',
            category: source.category || '' };
        }
        if (Object.keys(fields).length) found.set(row.id, fields);
      }
    }
  }
  return found;
}

// The saved details count only while the MP4 is still on the episode they were saved for.
function episodeProgram(row, work, entry) {
  const saved = row?.episodeProgram;
  return saved && samePlacement(saved, { tid: work.tid ?? undefined, workId: work.id, episode: entry.number }) ? saved : null;
}

function sortEpisodes(episodes) {
  return episodes.sort((left, right) => {
    if (left.number !== null && right.number !== null) return left.number - right.number || left.key.localeCompare(right.key, 'ja');
    if (left.number !== null) return -1;
    if (right.number !== null) return 1;
    return left.key.localeCompare(right.key, 'ja', { numeric: true });
  });
}

function summarize(work, owned) {
  const episodes = [...work.episodes.values()];
  const files = episodes.flatMap(episode => episode.files);
  const latest = Math.max(0, ...files.map(file => Number(file.start) || 0));
  // The projection's own image can lag behind; a recording of the work still has its thumbnail.
  const recording = files.filter(file => file.kind === 'ts').sort((left, right) => Number(right.start) - Number(left.start))[0];
  const thumbnailUrl = work.thumbnailUrl || (recording ? '/api/recorded/' + encodeURIComponent(recording.recordedId) + '/thumbnail.jpg' : null);
  return { id: work.id, tid: work.tid, title: work.title, firstYear: work.firstYear, thumbnailUrl,
    ...(work.libraryOnly ? { libraryOnly: true } : {}), ...(work.source ? { source: work.source } : {}),
    counts: { episodes: episodes.filter(episode => episode.files.length).length,
      ...(owned ? {} : { allEpisodes: episodes.filter(episode => episode.confirmed).length }),
      ts: files.filter(file => file.kind === 'ts').length, mp4: files.filter(file => file.kind === 'mp4').length },
    latestAt: latest || null };
}

function libraryPage(works, input = {}) {
  const filter = input.filter === undefined ? 'owned' : input.filter;
  if (!['owned', 'all'].includes(filter)) throw Object.assign(new Error('表示の指定が不正です'), { statusCode: 400 });
  const owned = filter === 'owned';
  if (input.id !== undefined) {
    const work = works.get(String(input.id));
    if (!work) return { filter, work: null };
    const episodes = sortEpisodes([...work.episodes.values()].filter(episode => episode.files.length || !owned && episode.confirmed));
    return { filter, work: { ...summarize(work, owned), episodes } };
  }
  const page = input.page === undefined ? 1 : Number(input.page);
  if (!Number.isSafeInteger(page) || page < 1) throw Object.assign(new Error('ページ指定が不正です'), { statusCode: 400 });
  const query = String(input.q || '').normalize('NFKC').toLowerCase();
  if (query.length > 512) throw Object.assign(new Error('検索文字列が長すぎます'), { statusCode: 400 });
  const rows = [...works.values()].map(work => summarize(work, owned))
    .filter(work => work.counts.episodes > 0 || !owned && work.id !== UNCLASSIFIED && work.counts.allEpisodes > 0)
    .filter(work => !query || String(work.title).normalize('NFKC').toLowerCase().includes(query))
    .sort((left, right) => (left.id === UNCLASSIFIED) - (right.id === UNCLASSIFIED) ||
      String(left.title).localeCompare(String(right.title), 'ja', { numeric: true }));
  const total = rows.length;
  return { filter, works: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    pagination: { page, pageSize: PAGE_SIZE, total, totalPages: Math.ceil(total / PAGE_SIZE), hasMore: page * PAGE_SIZE < total } };
}

module.exports = { buildLibrary, libraryPage, linkMp4, tsEvidence, episodeProgram, UNCLASSIFIED };
