'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createFiles } = require('./recorded-maintenance-files');
const { isExplicitDeletion, normalizeMatchEntry } = require('./match-detail-resolver');
const { libraryFile } = require('./library-mp4-import');
const { catalogStations, attachPrograms, mp4DisplayFields } = require('./library-program');
const { parseMp4Name, readNameAgain } = require('./library-mp4-name');

const compare = (a, b) => a.localeCompare(b, 'ja', { numeric: true });
const searchable = value => String(value ?? '').normalize('NFKC').toLowerCase();

function channelFields(channel) {
  return { channelId: channel?.id || null, hasLogoData: channel?.hasLogoData === true };
}

const positiveDate = value => Number.isFinite(value) && value > 0 ? value : null;

function buildCatalog(root, destinations, recorded, mp4, matches, schedule = []) {
  const findStation = catalogStations(recorded, schedule);
  const unavailable = new Set();
  for (const match of matches) {
    if (!match?.fileMissing && match?.deletion?.reason !== 'recorded-missing' && !isExplicitDeletion(match)) continue;
    const { recording, fileMissing } = normalizeMatchEntry(match, { includeAnalysis: false });
    if (fileMissing?.recordedId) unavailable.add(String(fileMissing.recordedId));
    else if (recording?.recordedId) unavailable.add(String(recording.recordedId));
  }
  const storages = destinations.map(destination => ({
    id: destination.isDefault ? 'default' : createHash('sha256').update(destination.path).digest('hex').slice(0, 20),
    name: destination.name,
    path: destination.path
  }));
  const paths = storages.slice().sort((a, b) => b.path.length - a.path.length);
  const rows = new Map();
  function add(file, filename) {
    const absolute = path.resolve(root, filename);
    const storage = paths.find(item => absolute.startsWith(item.path === path.sep ? path.sep : item.path + path.sep));
    const folder = storage ? path.dirname(path.relative(storage.path, absolute)) : '.';
    const row = { ...file, name: path.basename(absolute), folder: folder === '.' ? '' : folder,
      storage: storage?.id || 'unassigned', storageName: storage?.name || '保存先未割り当て' };
    rows.set(file.kind + ':' + file.id, row);
  }
  for (const row of recorded) {
    if (!row?.id || typeof row.recorded !== 'string' || !/\.(ts|m2ts)$/iu.test(row.recorded) ||
        row.deleted || row.cleanupState === 'deleted' || row.fileMissing || row.operatorResumePending || unavailable.has(String(row.id))) continue;
    const id = String(row.id);
    add({ kind: 'ts', id, title: row.fullTitle || row.title || path.basename(row.recorded),
      channel: row.channel?.name || '', category: row.category || '',
      ...channelFields(row.channel),
      start: row.start || null, end: row.end || null, sortAt: row.operatorRecordingEnd || row.end || row.start || 0,
      duration: row.recordedDurationSeconds ?? row.operatorActualSeconds ?? null,
      source: row.importSource === 'ts' ? 'TS取り込み' : '録画',
      thumbnailUrl: '/api/recorded/' + encodeURIComponent(id) + '/thumbnail.jpg' }, row.recorded);
  }
  for (const saved of mp4) {
    if (!saved?.id || typeof saved.path !== 'string' || !/\.mp4$/iu.test(saved.path)) continue;
    const row = { ...saved, name: readNameAgain(saved.name) };
    const parsed = !positiveDate(row.name?.startMs) ? parseMp4Name(row.path) : row.name;
    const name = positiveDate(parsed.startMs) ? parsed : row.name || parsed;
    const start = positiveDate(name.startMs);
    const createdAt = positiveDate(row.createdAt);
    const modifiedAt = positiveDate(row.fingerprint?.mtimeMs);
    const recordedAt = start ?? createdAt ?? modifiedAt;
    add({ kind: 'mp4', id: String(row.id), path: row.path, title: name.fullTitle || name.title || path.basename(row.path),
      ...mp4DisplayFields(row, findStation, name), channelCode: name.channelCode || '',
      program: row.program, start, createdAt, modifiedAt, recordedAt,
      sortAt: recordedAt ?? row.registeredAt ?? 0,
      duration: row.durationSeconds ?? null, size: row.fingerprint?.size ?? null,
      registeredAt: row.registeredAt ?? null, source: 'MP4取り込み',
      ...(row.fileMissing ? { fileMissing: true } : {}) }, row.path);
  }
  const files = [...rows.values()].sort((a, b) => b.sortAt - a.sortAt || compare(a.name, b.name) || compare(a.id, b.id));
  attachPrograms(files.filter(file => file.kind === 'mp4' && !file.program), recorded, schedule, matches);
  const roots = storages.map(({ id, name }) => ({ id, name }));
  if (files.some(file => file.storage === 'unassigned')) roots.push({ id: 'unassigned', name: '保存先未割り当て' });
  return { roots, files, paths: Object.fromEntries(storages.map(item => [item.id, item.path])) };
}

function catalogPage(catalog, input) {
  const { view = 'files', kind = 'all', storage = '', folder = '', q = '' } = input;
  const page = Number(input.page ?? 1);
  if (!['files', 'folders'].includes(view) || !['all', 'ts', 'mp4'].includes(kind) ||
      !Number.isSafeInteger(page) || page < 1 || q.length > 512 || folder.includes('\0') ||
      folder.split('/').some(part => part === '.' || part === '..') || (folder && !storage)) {
    throw Object.assign(new Error('一覧の表示条件が不正です。'), { statusCode: 400 });
  }
  const query = searchable(q.trim());
  let files = catalog.files.filter(file => (input.id === undefined || file.id === input.id) && (kind === 'all' || file.kind === kind) &&
    (!query || [file.title, file.name, file.channel, file.channelCode, file.folder, file.storageName].some(value => searchable(value).includes(query))));
  const folders = new Map();
  let currentStorage = null;
  if (view === 'folders' && !storage) {
    const counts = new Map();
    for (const file of files) counts.set(file.storage, (counts.get(file.storage) || 0) + 1);
    return { folders: catalog.roots.map(root => ({ name: root.name, storage: root.id, folder: '', count: counts.get(root.id) || 0 }))
      .filter(root => !query && kind === 'all' || root.count > 0), files: [], total: files.length, hasMore: false, storage: null };
  }
  if (view === 'folders') {
    currentStorage = catalog.roots.find(root => root.id === storage);
    if (!currentStorage) throw Object.assign(new Error('この保存先は見つかりません。'), { statusCode: 404 });
    const prefix = folder ? folder + '/' : '';
    files = files.filter(file => {
      if (file.storage !== storage) return false;
      if (file.folder === folder) return true;
      if (file.folder.startsWith(prefix)) {
        const name = file.folder.slice(prefix.length).split('/')[0];
        const key = prefix + name;
        const entry = folders.get(key);
        if (entry) entry.count++;
        else folders.set(key, { name, storage, folder: key, count: 1 });
      }
      return false;
    });
  }
  const directories = [...folders.values()].sort((a, b) => compare(a.name, b.name));
  const size = 50;
  return { folders: directories, files: files.slice((page - 1) * size, page * size), total: files.length,
    hasMore: page * size < files.length, storage: currentStorage };
}

function createLibraryCatalog(root, config, getAway = () => null) {
  const filename = libraryFile(root);
  const destinations = createFiles(root, config).roots();
  let stamp;
  let mp4 = [];
  let cached;
  async function load(recorded, matches, schedule) {
    let nextStamp = null;
    try {
      const stat = await fs.stat(filename);
      nextStamp = [stat.dev, stat.ino, stat.mtimeMs, stat.size].join(':');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (nextStamp !== stamp) {
      try {
        const rows = nextStamp === null ? [] : JSON.parse(await fs.readFile(filename, 'utf8'));
        if (!Array.isArray(rows)) throw new Error('MP4台帳の形式が不正です。');
        mp4 = rows;
        stamp = nextStamp;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        mp4 = [];
        stamp = null;
      }
      cached = null;
    }
    // Weak, so that ledgers and a schedule the WUI has replaced are freed before the library is opened again.
    const sources = [recorded, matches, schedule];
    if (!cached || cached.sources.some((source, index) => source.deref() !== sources[index])) {
      cached = { sources: sources.map(source => new WeakRef(source)),
        catalog: buildCatalog(root, destinations, recorded, mp4, matches, schedule) };
    }
    return cached.catalog;
  }
  async function page(input, recorded, matches, schedule) {
    const catalog = await load(recorded, matches, schedule);
    const result = catalogPage(catalog, input);
    const isAway = getAway();
    if (!isAway) return result;
    return { ...result, files: result.files.map(file => isAway(path.join(catalog.paths[file.storage] || '', file.folder, file.name)) ?
      { ...file, storageAway: true } : file) };
  }
  // The number of files of each kind, for the menu's count.
  async function summary(recorded, matches, schedule) {
    const counts = { ts: 0, mp4: 0 };
    for (const file of (await load(recorded, matches, schedule)).files) counts[file.kind] += 1;
    return counts;
  }
  return { page, summary };
}

module.exports = { buildCatalog, catalogPage, createLibraryCatalog };
