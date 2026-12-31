// Recordings holding several episodes (back-to-back broadcasts). One is listed at each of its
// episodes, so deleting it as a duplicate of one episode also removes the others it holds.

const currentIds = episode => new Set((episode.recordings || [])
  .filter(recording => recording.current && !recording.deleted && !recording.fileMissing && recording.recordedId)
  .map(recording => recording.recordedId));
const isNumbered = episode => episode.confirmed && Number.isFinite(episode.number);

// An MP4 whose file is there: its own, or one of a broadcast cut into a file per episode (splitMp4).
export const heldByMp4 = episode => episode.splitMp4 === true ||
  (episode.libraryFiles || []).some(file => file.kind === 'mp4' && !file.fileMissing);

export const hasDuplicates = episode => isNumbered(episode) && currentIds(episode).size > 1;

// 1, 2, 3, 5 reads "1〜3, 5".
export function episodeRanges(numbers) {
  const ranges = [];
  for (const number of [...new Set(numbers)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && number === last[1] + 1) last[1] = number;
    else ranges.push([number, number]);
  }
  return ranges.map(([from, to]) => from === to ? String(from) : `${from}〜${to}`).join(', ');
}

// recordedId -> the numbers of its episodes, for recordings holding more than one.
export function multiEpisodeRecordings(series) {
  const held = new Map();
  for (const episode of series.episodes) {
    if (isNumbered(episode)) for (const id of currentIds(episode)) held.set(id, [...(held.get(id) || []), episode.number]);
  }
  return new Map([...held].filter(([, numbers]) => new Set(numbers).size > 1));
}

// Adds to each episode the ranges of its multi-episode recordings (multiEpisodes: { recordedId: '1〜12' })
// and whether a single one of them is all it has (multiOnly): no other recording and no MP4.
export function markMultiEpisodes(series) {
  const multi = multiEpisodeRecordings(series);
  if (!multi.size) return series.episodes;
  return series.episodes.map(episode => {
    const ids = isNumbered(episode) ? [...currentIds(episode)] : [];
    const marked = ids.filter(id => multi.has(id));
    if (!marked.length) return episode;
    return { ...episode, multiEpisodes: Object.fromEntries(marked.map(id => [id, episodeRanges(multi.get(id))])),
      multiOnly: ids.length === 1 && !heldByMp4(episode) };
  });
}

// The duplicated episodes, and those kept only by a multi-episode recording listed among them.
export function duplicateEpisodes(episodes) {
  const listed = new Set(episodes.filter(hasDuplicates).flatMap(episode => [...currentIds(episode)]));
  return episodes.filter(episode => hasDuplicates(episode) ||
    episode.multiOnly && [...currentIds(episode)].some(id => listed.has(id)));
}

// The episodes left without a recording or an MP4 when all of these recordings are deleted.
export function episodesLostWithAll(series, recordedIds) {
  return series.episodes.filter(episode => {
    const ids = [...currentIds(episode)];
    return isNumbered(episode) && ids.length > 0 && ids.every(id => recordedIds.has(id)) && !heldByMp4(episode);
  }).map(episode => episode.number);
}

// The episodes left without a recording or an MP4 when this multi-episode recording is deleted.
export function episodesLostWith(series, recordedId) {
  return !multiEpisodeRecordings(series).has(recordedId) ? [] : series.episodes.filter(episode => {
    const ids = currentIds(episode);
    return isNumbered(episode) && ids.size === 1 && ids.has(recordedId) && !heldByMp4(episode);
  }).map(episode => episode.number);
}
