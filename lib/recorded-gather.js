'use strict';

// Gathers the recordings of one work, and the MP4s linked to it, into one folder.
const fs = require('node:fs');
const path = require('node:path');
const resolver = require('./match-detail-resolver');
const organizer = require('./recorded-folder-organizer');
const maintenance = require('./recorded-folder-maintenance');
const { findRuleIndex } = require('./reservation-store');
const { createFiles } = require('./recorded-maintenance-files');
const { readLibrary } = require('./library-mp4-import');
const { readSnapshot } = require('./storage-runtime-state');

const { conflict, digest } = maintenance;
// The page only ever sends these back; a path it names is not used.
const keyOf = value => digest(value).slice(0, 16);

function seriesRecordings(series) {
  const ids = new Set();
  for (const episode of series.episodes) for (const event of episode.events || []) for (const recording of event.recordings || []) {
    if (recording.recordedId && recording.current && !recording.deleted && !recording.fileMissing) ids.add(String(recording.recordedId));
  }
  return ids;
}

function destinationOf(destinations, filename) {
  return destinations.filter(item => filename.startsWith(item.path + path.sep)).sort((a, b) => b.path.length - a.path.length)[0] || null;
}

// What the ledgers say, without touching a recording disk: where the files are and where they could go.
function survey(root, series, mp4Entries, rules) {
  const data = maintenance.snapshot(root), files = createFiles(root, data.config);
  const destinations = files.roots();
  const ids = seriesRecordings(series);
  const programs = data.recorded.filter(item => ids.has(String(item?.id)) && typeof item.recorded === 'string' && item.recorded);
  const mp4Ids = new Set(mp4Entries.map(entry => entry.id));
  const library = readLibrary(root).filter(row => mp4Ids.has(row.id) && !row.fileMissing);
  const items = [
    ...programs.map(program => ({ kind: 'ts', id: String(program.id), title: program.fullTitle || program.title || '', path: path.resolve(root, program.recorded) })),
    ...library.map(row => ({ kind: 'mp4', id: row.id, title: series.title, path: path.resolve(root, row.path), row }))
  ];
  const folders = new Map();
  for (const item of items) {
    const directory = path.dirname(item.path);
    if (!folders.has(directory)) {
      const destination = destinationOf(destinations, item.path);
      folders.set(directory, { key: keyOf(directory), directory, destination, name: destination ? path.relative(destination.path, directory) : directory, ts: 0, mp4: 0 });
    }
    folders.get(directory)[item.kind]++;
  }
  const size = folder => folder.ts + folder.mp4;
  const sorted = [...folders.values()].sort((a, b) => size(b) - size(a) || a.directory.localeCompare(b.directory, 'ja'));

  // The recording folder of the rule that would reserve each of them now.
  const byRule = new Map();
  for (const program of programs) {
    const index = findRuleIndex(rules, program, data.config);
    if (index < 0) continue;
    const id = String(rules[index].recordedDirId || '').trim();
    const destination = destinations.find(item => id && item.aliasIds.includes(id)) || destinations[0];
    byRule.set(destination, (byRule.get(destination) || 0) + 1);
  }
  const [ruleDestination, ruleCount] = [...byRule].sort((a, b) => b[1] - a[1])[0] || [null, 0];

  const targets = sorted.filter(folder => folder.destination && folder.name).map(folder => ({ key: folder.key, destination: folder.destination,
    directory: folder.directory, name: folder.name, count: size(folder) }));
  for (const destination of destinations) {
    // Its folder for the work is looked up, or named, once it is chosen: that reads the disk.
    if (!targets.some(item => item.destination === destination && path.dirname(item.directory) === destination.path)) {
      targets.push({ key: keyOf(['destination', destination.path]), destination, directory: null, name: null, count: 0 });
    }
  }
  const folderIn = destination => targets.find(item => item.destination === destination &&
    (item.directory === null || path.dirname(item.directory) === destination.path));
  const largest = sorted.find(folder => folder.destination);
  const initial = !largest ? null : largest.name ? targets.find(item => item.key === largest.key) : folderIn(largest.destination);
  return { data, files, destinations, programs, items, folders: sorted, targets, initial,
    rule: ruleDestination && { target: folderIn(ruleDestination), matched: ruleCount, total: programs.length } };
}

function workFolder(target, series, { data, programs }, getSeriesIndex) {
  const root = target.destination.path;
  const folderNames = organizer.listExistingFolders(root);
  const program = programs[0] || { id: '', title: series.title };
  const chosen = organizer.workFolder({ program, root, folderNames, recorded: data.recorded, series, seriesByRecordedId: getSeriesIndex() });
  if (!chosen) throw conflict('この録画先で使うフォルダを1つに決められません。別の移動先を選んでください。');
  return chosen;
}

async function plan(root, { series, mp4Entries, rules, targetKey, skipped = [], getSeriesIndex, storageStateFile }) {
  const found = survey(root, series, mp4Entries, rules);
  const target = targetKey ? found.targets.find(item => item.key === targetKey) : found.initial;
  if (targetKey && !target) throw conflict('移動先が変わりました。もう一度開いてください。');
  const free = new Map((readSnapshot(fs, storageStateFile, {})?.state?.storages || []).map(item => [item.path && path.resolve(item.path), item.availableBytes]));
  const view = { folders: found.folders.map(({ key, directory, destination, ts, mp4 }) => ({ key, path: directory, destination: destination?.name || null, ts, mp4 })),
    targets: found.targets.map(({ key, directory, destination, count }) => ({ key, path: directory, root: destination.path, count, destination: destination.name,
      freeBytes: free.get(destination.path) ?? null, rule: found.rule?.target?.key === key })),
    rule: found.rule && { matched: found.rule.matched, total: found.rule.total }, target: target?.key || null };
  if (!target) return { view: { ...view, rows: [], count: 0, bytes: 0 }, plan: null };

  let { directory } = target, createFolder = false;
  if (directory === null) {
    const chosen = workFolder(target, series, found, getSeriesIndex);
    directory = path.join(target.destination.path, chosen.folderName);
    createFolder = chosen.create === true;
  }
  const targetRootState = maintenance.rootState(target.destination);
  const device = fs.statSync(createFolder ? target.destination.path : directory).dev;
  const { data, files } = found, library = readLibrary(root);
  const lookup = resolver.createRecordedLookup(data.recorded, data.match);
  const results = [], claimed = new Set();
  let copyBytes = 0;
  for (const item of found.items) {
    const source = path.dirname(item.path);
    if (source === directory || skipped.includes(keyOf(source))) continue;
    const row = { id: item.id, ...(item.kind === 'mp4' ? { kind: 'mp4' } : {}), title: item.title, oldPath: item.path, currentPath: item.path,
      newPath: path.join(directory, path.basename(item.path)), action: 'none', status: 'excluded' };
    results.push(row);
    try {
      if (item.kind === 'mp4') row.identity = digest(item.row);
      else {
        const recorded = files.target(item.id, data, { lookup });
        if (recorded.linked.length > 1 || recorded.fileMissing || recorded.recordedEntry.fileMissing || recorded.program.deleted ||
            recorded.program.cleanupState === 'deleted') throw new Error('現存する録画と台帳の対応を一意に確認できません。');
        row.identity = recorded.identity;
      }
      const { destination, fingerprint, inspection } = await files.file(item.path, { mp4: item.kind === 'mp4' });
      const check = { ...row, action: 'gather' };
      if (item.kind === 'mp4') maintenance.checkMp4Destination(root, data, library, check);
      else maintenance.checkRenameDestination(root, data, check);
      if (claimed.has(row.newPath)) throw new Error('同じ名前のファイルがほかにもあります。');
      claimed.add(row.newPath);
      Object.assign(row, { action: 'gather', status: 'ready', fingerprint, createFolder,
        rootPath: destination.path, rootState: maintenance.rootState(destination, inspection),
        targetRootPath: target.destination.path, targetRootState,
        destination: { id: target.destination.id, configuredPath: target.destination.configuredPath } });
      if (fingerprint.dev !== device) copyBytes += fingerprint.size;
    } catch (error) {
      row.status = error.code === 'ENOENT' ? 'missing' : 'excluded';
      row.reason = error.code === 'ENOENT' ? 'ファイルが見つかりません。' : error.publicMessage || error.message;
    }
  }
  const ready = results.filter(row => row.action === 'gather');
  const short = copyBytes ? maintenance.shortage(data.config, target.destination.path, copyBytes) : null;
  return {
    view: { ...view, folder: { path: directory, create: createFolder }, copyBytes, short, count: ready.length,
      bytes: ready.reduce((sum, row) => sum + row.fingerprint.size, 0),
      rows: results.map(row => ({ kind: row.kind, name: path.basename(row.oldPath), from: keyOf(path.dirname(row.oldPath)),
        size: row.fingerprint?.size ?? null, status: row.status, reason: row.reason })) },
    plan: { configSignature: maintenance.configDigest('gather', data.config), results }
  };
}

module.exports = { plan };
