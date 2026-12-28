'use strict';

const path = require('node:path');
const { splitProgramTitleAndEpisode } = require('./program-episode');

const JST = 9 * 3600 * 1000;
// Chinachu names a recording "<title> GR99[2026-10-07 2330]"; split outputs add "_CS1(333)-2".
const STAMP = /[ _]?([A-Z]{2}[A-Za-z0-9_]*?|AT-X)\[(\d{4})-(\d{2})-(\d{2}) (\d{2})(\d{2})\]/u;
const DATE_STAMP = /[ _]?\[(\d{4})-(\d{2})-(\d{2})[ T_](\d{2}):?(\d{2})\]$|[ _](\d{4})-(\d{2})-(\d{2})[ T_](\d{2}):?(\d{2})$/u;

function dateFromName([year, month, day, hour, minute]) {
  const date = new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute));
  return date.getUTCFullYear() === +year && date.getUTCMonth() + 1 === +month && date.getUTCDate() === +day &&
    date.getUTCHours() === +hour && date.getUTCMinutes() === +minute ? date.getTime() - JST : null;
}

// Only names joined by "_" with no space, such as "Title_#03", use "_" as a space.
function normalizeSeparators(text) {
  if (/[ 　]/u.test(text) || !/[^_]_+[^_]/u.test(text)) return text;
  return text.replace(/_+/gu, ' ').trim();
}

// Names made for Plex ("S01E05", "E05", "Ep.3", "Episode 3") use the "#05" form. A later
// season stays in the title: "S02E01" is not the first episode of the first season.
function normalizeEpisodeTokens(text) {
  return text
    .replace(/(^|[\s　])S(\d{1,2})\s?E(\d{1,4})(?=$|[\s　「『(（[【])/giu, (whole, before, season, episode) =>
      Number(season) === 0 ? whole : before + (Number(season) > 1 ? '第' + Number(season) + '期 ' : '') + '#' + episode)
    .replace(/(^|[\s　])ep?\.?(\d{1,4})(?=$|[\s　「『(（[【])/gu, '$1#$2')
    .replace(/(^|[\s　])E[Pp]?\.?\s*(\d{1,4})(?=$|[\s　「『(（[【])/gu, '$1#$2')
    .replace(/(^|[\s　])[Ee]pisode\s*(\d{1,4})/gu, '$1#$2')
    .replace(/(\S)\s+[-–—]\s+(?=(?:第\d+期 )?#\d)/gu, '$1 ');
}

// Reads only what the file and folder names say. The subtitle in a name may
// have been written from the dictionary by an earlier rename, so it is a hint,
// never evidence for the work.
function parseMp4Name(filename) {
  const base = path.basename(filename, path.extname(filename));
  const folder = path.basename(path.dirname(filename));
  const result = { base, folder, channelCode: null, startMs: null, splitTail: null };
  let titlePart = base;
  const stamp = STAMP.exec(base);
  if (stamp) {
    const startMs = dateFromName(stamp.slice(2));
    if (startMs !== null) {
      Object.assign(result, { channelCode: stamp[1], startMs });
      titlePart = base.slice(0, stamp.index);
      result.splitTail = base.slice(stamp.index + stamp[0].length) || null;
    }
  } else {
    const date = DATE_STAMP.exec(base);
    if (date) {
      result.startMs = dateFromName(date[1] ? date.slice(1, 6) : date.slice(6));
      if (result.startMs !== null) titlePart = base.slice(0, date.index);
    }
  }
  const normalized = normalizeEpisodeTokens(normalizeSeparators(titlePart.trim()));
  const parsed = splitProgramTitleAndEpisode(normalized, '');
  return { ...result, title: parsed.title || normalized, fullTitle: normalized,
    episode: parsed.episode ?? null, subTitle: parsed.subTitle || '' };
}

// What the name read at import says now: the ledger keeps it as it was read then.
function readNameAgain(name) {
  if (typeof name?.base !== 'string') return name;
  return { ...parseMp4Name(path.join('/', name.folder || '', name.base + '.mp4')), folder: name.folder };
}

module.exports = { parseMp4Name, readNameAgain, normalizeSeparators, normalizeEpisodeTokens };
