'use strict';

const path = require('node:path');
const { splitProgramTitleAndEpisode } = require('./program-episode');
const { compact, completeProgramEpisode, displayableEventSubtitle, hasExplicitInstallment,
  installmentIdentity, parseEpisodeNumbers, seriesKey, titleVariants } = require('./series-resolver');

function previewInput({ program, filename, folder }) {
  if (program) {
    const metadata = completeProgramEpisode(program);
    return { source: 'ledger', title: metadata.title || metadata.fullTitle, fullTitle: metadata.fullTitle,
      episode: metadata.episode, subTitle: displayableEventSubtitle(metadata) };
  }
  const stem = path.basename(filename || '', path.extname(filename || '')).normalize('NFKC')
    .replace(/\s+(?:GR|BS|CS)\d+\[\d{4}-\d\d-\d\d \d{4}\]$/iu, '');
  const parsed = splitProgramTitleAndEpisode(stem, '');
  return { source: 'filename', ...parsed, folder };
}

// This is work/episode evidence only. It never resolves an airing or source file.
function matchEpisode(metadata, dictionary) {
  const episodes = parseEpisodeNumbers(metadata.episode);
  const subtitle = compact(metadata.subTitle);
  const edition = installmentIdentity(metadata.title) || installmentIdentity(metadata.fullTitle);
  const explicit = hasExplicitInstallment(metadata);
  const keys = [...new Set([metadata.title, metadata.fullTitle].flatMap(value => {
    const title = String(value ?? '').normalize('NFKC');
    // This known EPG frame label is not part of a series title.
    const withoutFrame = title.replace(/\s+FRIDAY ANIME NIGHT(?=[\s🈑🈓]*$)/iu, '');
    return [title, withoutFrame].flatMap(item => titleVariants({ title: item }).map(([, key]) => key));
  }))];
  const tids = new Set();
  for (const key of keys) {
    for (const tid of dictionary.lookupIndex.get(key) || []) {
      if (!explicit || edition === installmentIdentity(dictionary.titles.get(tid)?.title)) tids.add(tid);
    }
    if (!explicit) for (const tid of dictionary.seriesIndex.get(seriesKey(key)) || []) tids.add(tid);
  }
  let folderUsed = false;
  const candidates = [...tids].flatMap(tid => {
    const title = dictionary.titles.get(tid);
    if (!title) return [];
    const byEpisode = dictionary.getEpisodes(tid);
    if (!episodes.length) {
      if (!subtitle) return [];
      return [...byEpisode].filter(([, value]) => compact(value) === subtitle)
        .map(([episode, value]) => ({ tid, title: title.title, episodes: [{ episode, subTitle: value }], subtitleMatches: true }));
    }
    if (!episodes.every(episode => byEpisode.has(episode))) return [];
    const matches = episodes.map(episode => ({ episode, subTitle: byEpisode.get(episode) }));
    return [{ tid, title: title.title, episodes: matches,
      subtitleMatches: !!subtitle && (matches.some(value => compact(value.subTitle) === subtitle) ||
        compact(matches.map(value => value.subTitle ?? '').join('')) === subtitle) }];
  });
  const narrowed = subtitle ? candidates.filter(value => value.subtitleMatches) : candidates;
  let matches = narrowed.length ? narrowed : candidates;
  if (!explicit && matches.length > 1 && metadata.folder && hasExplicitInstallment({ title: metadata.folder })) {
    const folderExact = dictionary.lookupIndex.get(compact(metadata.folder));
    const within = matches.filter(match => folderExact?.includes(match.tid));
    if (within.length > 0 && within.length < matches.length) {
      matches = within;
      folderUsed = true;
    }
  }
  // Mismatching nonempty subtitles are not evidence for auto-placement.
  const winner = matches.length === 1 && (!subtitle || matches[0].subtitleMatches) ? matches[0] : null;
  return { metadata, folderUsed, status: winner ? 'matched' : matches.length > 1 ? 'ambiguous' :
    matches.length ? 'subtitle-conflict' : tids.size ? 'work-only' : 'unmatched',
  ...(winner ? { match: winner } : {}), candidateCount: matches.length, airing: null, sourceTs: null };
}

function previewLibraryEpisode(input, dictionary, getBangumi) {
  const metadata = previewInput(input);
  const anime = matchEpisode(metadata, dictionary);
  // Only a title miss falls through. An ambiguous or conflicting result stays unresolved.
  const bangumi = anime.status === 'unmatched' ? getBangumi?.() : null;
  if (!bangumi) return { ...anime, dictionarySource: 'syobocal' };
  const result = matchEpisode(metadata, bangumi);
  if (result.match) {
    const { tid: workId, ...rest } = result.match;
    result.match = { workId, ...rest };
  }
  return { ...result, dictionarySource: 'bangumi' };
}

function createBangumiPreviewDictionary(filename) {
  const matcher = require('./series-drama-selection')
    .createDramaMatcher(filename, { bangumi: true, wikipedia: false });
  if (!matcher) return null;
  const lookupIndex = new Map();
  const seriesIndex = new Map();
  const add = (index, key, id) => {
    if (!key) return;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(id);
  };
  for (const { name, id } of matcher.names) {
    if (!id.startsWith('bangumi:')) continue;
    add(lookupIndex, compact(name), id);
    add(seriesIndex, seriesKey(name), id);
  }
  const episodes = new Map();
  return {
    lookupIndex, seriesIndex, titles: matcher.titles,
    getEpisodes(id) {
      if (!episodes.has(id)) {
        const entries = [...(matcher.getWork(id)?.episodes.values() || [])]
          .filter(row => row.number !== null)
          .map(row => [row.number, row.episode.subtitle?.value || '']);
        episodes.set(id, new Map(entries));
      }
      return episodes.get(id);
    }
  };
}

module.exports = { createBangumiPreviewDictionary, previewInput, previewLibraryEpisode };
