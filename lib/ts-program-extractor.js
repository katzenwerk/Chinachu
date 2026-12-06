'use strict';

const fs = require('node:fs');
const { createRequire } = require('node:module');
const { BroadcastClock } = require('../tools/ts-time-reader');

const TS_PACKET_SIZE = 188;
const WINDOW_BYTES = 32 * 1024 * 1024;
const MIN_OVERLAP = 0.8;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const requireMirakurun = createRequire(require.resolve('mirakurun'));
const { TsStreamLite, TsChar } = requireMirakurun('@chinachu/aribts');
const { getTimeFromMJD, getTimeFromBCD24 } = require('mirakurun/lib/Mirakurun/common');
const { default: Epg } = require('mirakurun/lib/Mirakurun/EPG');
const { getProgramItemId } = require('mirakurun/lib/Mirakurun/Program');
const { default: mirakurunState } = require('mirakurun/lib/Mirakurun/_');
const { default: ServiceItem } = require('mirakurun/lib/Mirakurun/ServiceItem');
const { mirakurunProgramsToLegacyPrograms } = require('./mirakurun-epg-program');

function readWindow(fd, start, length) {
  const bytes = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const count = fs.readSync(fd, bytes, read, length - read, start + read);
    if (!count) break;
    read += count;
  }
  return bytes.subarray(0, read);
}

function validClockFields(fields) {
  return fields.every(byte => (byte >> 4) <= 9 && (byte & 15) <= 9) &&
    fields[1] <= 0x59 && fields[2] <= 0x59;
}

function readTables(bytes) {
  let offset = 0;
  while (offset < TS_PACKET_SIZE && ![0, 1, 2, 3].every(i => bytes[offset + i * TS_PACKET_SIZE] === 0x47)) offset++;
  if (offset === TS_PACKET_SIZE) return null;

  const parser = new TsStreamLite();
  const clock = new BroadcastClock();
  const pids = new Set([0, 0x11, 0x12, 0x26, 0x27]);
  const transports = new Map(), services = new Map(), pcrByService = new Map();
  const seenSections = new Set(), present = new Map(), programs = new Map();
  const anchors = [];

  parser.on('pat', (_pid, table) => {
    if (table.current_next_indicator !== 1) return;
    if (!transports.has(table.transport_stream_id)) transports.set(table.transport_stream_id, new Set());
    for (const service of table.programs) {
      if (!service.program_number) continue;
      transports.get(table.transport_stream_id).add(service.program_number);
      pids.add(service.program_map_PID);
    }
  });
  parser.on('pmt', (_pid, table) => {
    if (table.current_next_indicator === 1) pcrByService.set(table.program_number, table.PCR_PID);
  });
  parser.on('sdt', (_pid, table) => {
    if (table.table_id !== 0x42 || table.current_next_indicator !== 1) return;
    for (const service of table.services) {
      const name = service.descriptors.find(row => row.descriptor_tag === 0x48)?.service_name_char;
      const { original_network_id: nid, transport_stream_id: tsid } = table;
      const sid = service.service_id;
      services.set([nid, tsid, sid].join('|'), { nid, tsid, sid, name: name?.length ? new TsChar(name).decode() : '' });
    }
  });
  const epg = new Epg();
  parser.on('eit', (pid, table) => {
    const { transport_stream_id: tsid, original_network_id: nid, service_id: sid, table_id: tableId } = table;
    if (table.current_next_indicator !== 1 || !transports.get(tsid)?.has(sid) ||
        !(tableId === 0x4e || (tableId >= 0x50 && tableId <= 0x5f))) return;
    const section = [pid, tableId, nid, tsid, sid, table.section_number, table.CRC_32.toString('hex')].join('|');
    if (seenSections.has(section)) return;
    seenSections.add(section);
    epg.write(table);
    if (tableId !== 0x4e || table.section_number !== 0) return;
    for (const event of table.events) {
      if (event.start_time[2] > 0x23 || !validClockFields(event.start_time.subarray(2)) ||
          !validClockFields(event.duration)) continue;
      const startAt = getTimeFromMJD(event.start_time);
      const duration = getTimeFromBCD24(event.duration);
      if (!Number.isSafeInteger(startAt) || startAt <= 0 || !Number.isSafeInteger(duration) || duration <= 0) continue;
      const id = [nid, tsid, sid, event.event_id, startAt, duration].join('|');
      present.set(id, { nid, tsid, sid, eventId: event.event_id, startAt, duration });
    }
  });

  // Mirakurun's decoder uses a process-local sink. Each synchronous window
  // owns its sink, and neither opens a Mirakurun database nor starts services.
  const original = mirakurunState.program;
  mirakurunState.program = {
    exists: id => programs.has(id),
    add: program => programs.set(program.id, program),
    set: (id, fields) => { if (programs.has(id)) Object.assign(programs.get(id), fields); }
  };
  try {
    for (; offset + TS_PACKET_SIZE <= bytes.length; offset += TS_PACKET_SIZE) {
      if (bytes[offset] !== 0x47) return null;
      const pid = ((bytes[offset + 1] & 31) << 8) | bytes[offset + 2];
      const adaptation = bytes[offset + 3] & 0x20;
      if (!pids.has(pid) && !adaptation && pid !== 0x14) continue;
      const packet = bytes.subarray(offset, offset + TS_PACKET_SIZE);
      if (pids.has(pid)) parser.write([packet]);
      if (adaptation || pid === 0x14) {
        const count = clock.totValidSections;
        clock.observe(packet, offset);
        if (clock.totValidSections > count && clock.latestPcrMs !== null) {
          anchors.push(clock.totJstMs - JST_OFFSET_MS - clock.latestPcrMs);
        }
      }
    }
  } finally {
    mirakurunState.program = original;
    parser.end();
  }

  const serviceIds = [...transports].flatMap(([tsid, sids]) => [...sids].map(sid => ({ tsid, sid })));
  const matchingServices = [...services.values()].filter(service =>
    serviceIds.some(({ tsid, sid }) => service.tsid === tsid && service.sid === sid));
  const service = matchingServices.length === 1 ? matchingServices[0] : null;
  const events = service ? [...present.values()].filter(item =>
    item.nid === service.nid && item.tsid === service.tsid && item.sid === service.sid).map(item => {
    const program = programs.get(getProgramItemId(item.nid, item.sid, item.eventId));
    return program ? { ...program, startAt: item.startAt, duration: item.duration } : null;
  }).filter(Boolean) : [];
  anchors.sort((a, b) => a - b);
  const hasClock = service && clock.pcrPid !== null && pcrByService.get(service.sid) === clock.pcrPid &&
    anchors.length && anchors.at(-1) - anchors[0] <= 2000 && clock.latestPcrMs > 0 &&
    clock.segment === 1 && !clock.pcrGaps;
  const begin = hasClock ? Math.round(anchors[Math.floor(anchors.length / 2)]) : null;
  return { service, ambiguous: serviceIds.length > 1 || matchingServices.length > 1,
    begin, end: begin === null ? null : Math.round(begin + clock.latestPcrMs), events };
}

function selectProgram(windows, head, tail) {
  if (!head?.begin || !tail?.end || head.begin >= tail.end || windows.some(window => window.ambiguous)) return null;
  const known = windows.map(window => window.service).filter(Boolean);
  const [service] = known;
  if (!service || known.some(row => row.nid !== service.nid || row.tsid !== service.tsid || row.sid !== service.sid)) return null;
  const candidates = new Map();
  const length = tail.end - head.begin;
  for (const window of windows) {
    for (const event of window.events) {
      const overlap = Math.min(tail.end, event.startAt + event.duration) - Math.max(head.begin, event.startAt);
      if (overlap < length * MIN_OVERLAP) continue;
      const key = [event.eventId, event.startAt, event.duration].join('|');
      if (!candidates.has(key) || Object.keys(event.extended || {}).length > Object.keys(candidates.get(key).extended || {}).length) {
        candidates.set(key, event);
      }
    }
  }
  if (candidates.size !== 1) return null;
  const [event] = candidates.values();
  return event.name?.trim() ? { service, event } : null;
}

function extractProgram(fd, size, config, channels) {
  const head = readTables(readWindow(fd, 0, Math.min(size, WINDOW_BYTES)));
  if (!head?.begin || head.ambiguous) return null;
  let chosen;
  if (size <= WINDOW_BYTES) {
    chosen = selectProgram([head], head, head);
  } else {
    // The end clock distinguishes short boundary padding from another programme.
    const tail = readTables(readWindow(fd, Math.max(WINDOW_BYTES, size - WINDOW_BYTES), Math.min(WINDOW_BYTES, size - WINDOW_BYTES)));
    if (!tail || tail.ambiguous) return null;
    chosen = selectProgram([head, tail], head, tail);
    if (!chosen && size > 2 * WINDOW_BYTES && head.begin && tail.end) {
      const length = Math.min(WINDOW_BYTES, size - 2 * WINDOW_BYTES);
      const middle = readTables(readWindow(fd, Math.floor((size - length) / 2), length));
      if (middle) chosen = selectProgram([head, middle, tail], head, tail);
    }
  }
  if (!chosen) return null;
  const { service, event } = chosen;
  const { nid, tsid, sid, name } = service;
  const id = ServiceItem.getId(nid, sid).toString(36);
  const channel = channels.find(row => row?.id === id && row.nid === nid && row.sid === sid);
  const [program] = mirakurunProgramsToLegacyPrograms({
    id, nid, tsid, sid, name,
    ...(channel ? { type: channel.type, channel: channel.channel, hasLogoData: channel.hasLogoData } : {})
  }, [event], config);
  return program ?? null;
}

module.exports = { extractProgram };
