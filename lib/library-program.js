'use strict';

const path = require('node:path');
const { parseCanonicalKey } = require('./match-detail-resolver');
const { broadcastKey } = require('./library-broadcast');

const positiveDate = value => Number.isFinite(value) && value > 0 ? value : null;

function stationCode(channel) {
  const value = channel.type === 'GR' ? channel.channel : channel.sid;
  return ['GR', 'BS', 'CS'].includes(channel.type) && value != null && String(value).trim()
    ? channel.type + String(value).trim().toUpperCase() : null;
}

function catalogStations(recorded, schedule) {
  const channels = new Map();
  const byName = new Map();
  function add(index, key, channel) {
    if (!key || !channel?.id) return;
    if (!index.has(key)) index.set(key, new Map());
    const candidates = index.get(key);
    const previous = candidates.get(channel.id);
    if (!previous || !previous.hasLogoData) candidates.set(channel.id, channel);
  }
  for (const program of recorded) {
    const channel = program?.channel;
    if (!channel?.id) continue;
    add(channels, stationCode(channel), channel);
    if (typeof program.recorded === 'string') {
      add(byName, path.basename(program.recorded, path.extname(program.recorded)), channel);
    }
  }
  for (const channel of schedule) if (channel?.id) add(channels, stationCode(channel), channel);
  return (name, filename) => {
    const code = name.channelCode?.toUpperCase() === 'AT-X' ? 'CS333' : name.channelCode?.toUpperCase();
    const candidates = channels.get(code);
    if (candidates?.size === 1) return candidates.values().next().value;
    const base = name.base || path.basename(filename, path.extname(filename));
    const matchingNames = byName.get(name.splitTail ? base.slice(0, -name.splitTail.length) : base);
    if (matchingNames?.size !== 1) return null;
    const matchingStation = matchingNames.values().next().value;
    return !code || stationCode(matchingStation) === code
      ? candidates?.get(matchingStation.id) || matchingStation : null;
  };
}

// Only project broadcast metadata. Recording IDs, paths and actions belong to the TS.
function attachPrograms(files, recorded, schedule, matches) {
  const wanted = new Map();
  for (const file of files) {
    if (file.channelId && file.start) {
      wanted.set(broadcastKey(file.channelId, file.start), null);
    }
  }
  if (!wanted.size) return;
  function consider(channelId, program) {
    if (!channelId || !positiveDate(program?.start)) return;
    const key = broadcastKey(channelId, program.start);
    const previous = wanted.get(key);
    if (previous === undefined || previous === false) return;
    // Two distinct starts within the same filename minute cannot be distinguished.
    if (previous && previous.start !== program.start) {
      wanted.set(key, false);
      return;
    }
    const info = previous || { start: program.start };
    info.fullTitle ||= program.fullTitle || program.title;
    info.end ||= positiveDate(program.end);
    info.description ||= program.description;
    info.detail ||= program.detail;
    info.category ||= program.category;
    if (!info.flags?.length && Array.isArray(program.flags)) info.flags = program.flags;
    wanted.set(key, info);
  }
  for (const row of recorded) consider(row?.channel?.id, row);
  for (const channel of schedule) {
    for (const program of channel?.programs || []) consider(channel.id, program);
  }
  for (const match of matches) {
    const event = parseCanonicalKey(match?.key);
    if (event) consider(event.channelId, { start: event.start, end: event.end, fullTitle: match.fullTitle });
  }
  for (const file of files) {
    if (!file.channelId || !file.start) continue;
    const info = wanted.get(broadcastKey(file.channelId, file.start));
    if (info) file.program = info;
  }
}

function saveProgramMetadata(rows, recorded, schedule, matches) {
  const findStation = catalogStations(recorded, schedule);
  const candidates = [];
  for (const row of rows) {
    if (!positiveDate(row.name?.startMs)) continue;
    const station = findStation(row.name, row.path);
    if (station) candidates.push({ row, station, channelId: station.id, start: row.name.startMs });
  }
  attachPrograms(candidates, recorded, schedule, matches);
  for (const { row, station, program } of candidates) {
    if (!program) continue;
    row.program = { ...program, channel: { id: station.id, name: station.name } };
  }
}

function mp4DisplayFields(row, findStation, name = row.name || {}) {
  const current = findStation(name, row.path);
  const saved = row.program?.channel;
  const station = saved && saved.id !== current?.id ? saved : current;
  return {
    channel: station?.name || name.channelCode || '',
    channelId: station?.id || null,
    hasLogoData: station?.hasLogoData === true,
    thumbnailUrl: '/api/library/' + encodeURIComponent(row.id) + '/thumbnail.jpg'
  };
}

module.exports = { catalogStations, attachPrograms, saveProgramMetadata, mp4DisplayFields };
