'use strict';

const path = require('node:path');
const chinachu = require('chinachu-common');
const { displayableEventSubtitle } = require('./series-resolver');

const DEFAULT_FORMAT = '<fulltitle3> <channel-code>[<date:yyyy-mm-dd HHMM>]';
const captureConfig = config => ({
  format: config.seriesRenameFormat?.trim() || DEFAULT_FORMAT,
  replaceEnclosingCharacters: config.recordedNameReplaceEnclosingCharacters === true || config.needToReplaceEnclosingCharacters === true,
  enclosingCharacterMap: config.recordedNameEnclosingCharacterMap || null
});

function validFormat(value) {
  return value === undefined || typeof value === 'string' && value.length <= 1024 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function candidates(series) {
  const entries = new Map();
  for (const episode of series.episodes) {
    if (episode.virtual) continue;
    for (const event of episode.events) for (const recording of event.recordings) {
      if (!recording.recordedId || !recording.current || recording.deleted || recording.fileMissing) continue;
      const id = String(recording.recordedId);
      if (!entries.has(id)) entries.set(id, { id, key: event.key, title: series.title,
        epgSubtitle: displayableEventSubtitle(event), episodes: new Map(), unresolved: false });
      const item = entries.get(id);
      if (item.key !== event.key || !episode.confirmed) item.unresolved = true;
      else item.episodes.set(episode.key, { number: episode.number, label: episode.label, subtitle: episode.dictionarySubtitle,
        first: episode.number != null && series.episodeBoundaries?.first === episode.number,
        last: episode.number != null && series.episodeBoundaries?.last === episode.number });
    }
  }
  return [...entries.values()].filter(item => !item.unresolved && item.episodes.size).map(({ unresolved, episodes, ...item }) => ({
    ...item, episodes: [...episodes.values()].sort((a, b) => a.number != null && b.number != null ? a.number - b.number :
      a.number != null ? -1 : b.number != null ? 1 : String(a.label).localeCompare(String(b.label), 'ja', { numeric: true }))
  }));
}

function nameFor(program, series, filename, config) {
  if (!series.episodes.length) return null;
  const originalExtension = path.extname(filename);
  if (!originalExtension) return null;
  const { format, ...options } = captureConfig(config);
  const name = chinachu.formatRecordedName(program, format, { ...options, series, originalExtension, requireCompleteName: true });
  if (name === null) throw new Error('ファイル名が拡張子込みで255バイトを超えるため、改名しません。');
  if (!name || name === originalExtension || name === '.' || name === '..' || path.basename(name) !== name) return null;
  return name;
}

// An MP4 has no broadcast record of its own: what it knows comes from the guide data saved at import
// and from its file name ("CS333[2026-10-07 2330]").
function mp4Program(row) {
  const saved = row.program || {}, name = row.name || {};
  const code = /^(GR|BS|CS)([0-9A-Za-z]+)$/u.exec(name.channelCode || '') || (name.channelCode === 'AT-X' ? [null, 'CS', '333'] : null);
  const channel = { id: saved.channel?.id, name: saved.channel?.name,
    ...(code ? { type: code[1], [code[1] === 'GR' ? 'channel' : 'sid']: code[2] } : {}) };
  return { id: saved.id, start: saved.start ?? name.startMs, title: saved.title ?? name.title ?? '', fullTitle: saved.fullTitle ?? name.fullTitle ?? '',
    subTitle: saved.subTitle ?? name.subTitle ?? '', episode: saved.episode ?? name.episode ?? null, category: saved.category, channel };
}
const MP4_FIELDS = { 'channel-code': p => p.channel.type && (p.channel.channel || p.channel.sid), type: p => p.channel.type,
  channel: p => p.channel.channel, 'channel-sid': p => p.channel.sid, 'channel-id': p => p.channel.id, 'channel-name': p => p.channel.name,
  id: p => p.id, category: p => p.category, tuner: () => false };

// The tail of a split file ("_CS1(333)-2") is kept, so the parts stay apart.
function nameForMp4(row, series, filename, config) {
  if (!series.episodes.length) return null;
  const { format, ...options } = captureConfig(config);
  const program = mp4Program(row);
  for (const [, tag] of format.matchAll(/<([^>]+)>/gu)) {
    const known = tag.startsWith('date:') ? Number.isFinite(program.start) : MP4_FIELDS[tag] ? MP4_FIELDS[tag](program) : true;
    if (!known) throw new Error('MP4では「<' + tag + '>」に入れる情報が分からないため、改名しません。');
  }
  const extension = path.extname(filename), base = path.basename(filename, extension), tail = row.name?.splitTail || '';
  const ending = (tail && base.endsWith(tail) ? tail : '') + extension;
  const name = chinachu.formatRecordedName(program, format, { ...options, series, originalExtension: ending, requireCompleteName: true });
  if (name === null) throw new Error('ファイル名が拡張子込みで255バイトを超えるため、改名しません。');
  if (!name || name === ending || path.basename(name) !== name || path.extname(name) !== extension) return null;
  return name;
}

module.exports = { candidates, captureConfig, validFormat, nameFor, nameForMp4, mp4Program };
