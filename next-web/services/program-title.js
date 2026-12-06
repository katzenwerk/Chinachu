function validText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function normalizeDisplayText(value) {
  const text = validText(value);
  if (text === null) return null;
  return text.replace(/\r\n?/g, '\n').split('\n')
    .map(line => line.replace(/[\t\f\v ]+/g, ' ').trim())
    .filter(Boolean).join(' ');
}

function compactHeading(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase('ja-JP')
    .replace(/[＜＞<>【】\[\]「」『』（）()\s:：・]/gu, '');
}

function isDescriptionHeadingSubtitle(program, subtitle) {
  const key = compactHeading(subtitle);
  if (!['スタッフ', 'キャスト'].includes(key)) return false;
  const detail = normalizeDisplayText(program?.detail || program?.description);
  if (detail === null) return false;
  return compactHeading(detail).startsWith(key);
}

function usableParsedSubtitle(program) {
  const subtitle = normalizeDisplayText(program?.subTitle);
  if (subtitle === null) return null;
  const title = normalizeDisplayText(program?.title);
  if (title !== null && title.includes(subtitle)) return null;
  if (isDescriptionHeadingSubtitle(program, subtitle)) return null;
  return subtitle;
}

export function canonicalProgramKey(program) {
  const explicit = validText(program?.key);
  if (explicit !== null) return explicit;
  const channelId = validText(program?.channel?.id);
  const start = Number(program?.start);
  const seconds = Number(program?.seconds);
  return channelId !== null && Number.isFinite(start) && start > 0 &&
    Number.isFinite(seconds) && seconds > 0 ? `${channelId}|${start}|${seconds}` : null;
}

export function seriesTitleDisplayEnabled(snapshot) {
  return snapshot?.availability?.status !== 'disabled' && snapshot?.availability?.titleDisplayEnabled !== false;
}

export function epgProgramTitle(program) {
  return validText(program?.fullTitle) || validText(program?.title) || 'タイトル未取得';
}

export function buildSeriesTitleIndex(snapshot) {
  const index = new Map();
  if (!seriesTitleDisplayEnabled(snapshot)) return index;
  // The projection places confirmed works here and leaves unresolved candidates in attention.
  for (const series of Array.isArray(snapshot?.series) ? snapshot.series : []) {
    const title = normalizeDisplayText(series?.title);
    if (!title) continue;
    for (const episode of series.episodes || []) {
      for (const event of episode.events || []) {
        const key = validText(event.key);
        if (!key) continue;
        if (!index.has(key)) index.set(key, { title, numbers: new Set(), subtitles: new Set() });
        if (episode.confirmed !== true) continue;
        const entry = index.get(key);
        if (Number.isFinite(episode.number) && episode.number > 0) entry.numbers.add(episode.number);
        const subtitle = normalizeDisplayText(episode.dictionarySubtitle) || usableParsedSubtitle(event);
        if (subtitle && !title.includes(subtitle)) entry.subtitles.add(subtitle);
      }
    }
  }
  return new Map([...index].map(([key, { title, numbers, subtitles }]) => {
    const markers = title.normalize('NFKC').matchAll(/#\s*(\d+(?:\.\d+)?(?:・\d+(?:\.\d+)?)*)|第\s*(\d+(?:\.\d+)?)\s*話/gu);
    const previous = new Set(Array.from(markers).flatMap(match => (match[1] || match[2]).split('・').map(Number)));
    const numbered = [...numbers].filter(number => !previous.has(number)).sort((left, right) => left - right);
    return [key, [title, numbered.length ? '#' + numbered.join('・') : null, [...subtitles].join(' / ')]
      .filter(Boolean).join(' ')];
  }));
}

export function detailTitlePresentation(fullTitle, seriesTitle) {
  return {
    title: seriesTitle || fullTitle,
    epgTitle: seriesTitle && seriesTitle !== fullTitle ? fullTitle : null
  };
}
