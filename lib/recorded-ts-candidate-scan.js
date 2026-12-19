'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createFiles } = require('./recorded-maintenance-files');
const store = require('./reservation-store');
const health = require('./storage-health');

const MAX_OPERATIONS = 64;
const MAX_CHUNK_MS = 25;
const DIR_BUFFER_SIZE = 16;
const TS_EXTENSION = /\.(ts|m2ts)$/i;
const MP4_EXTENSION = /\.mp4$/i;

function within(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function directoryId(stat) {
  return 'linux-dev:' + health.linuxDeviceId(stat.dev) + ':ino:' + stat.ino;
}

function registeredPaths(filename, root, destinations) {
  const paths = new Set();
  const physical = new Set();
  const scopes = destinations.flatMap(destination => [...new Set([destination.path, destination.real])]
    .map(base => ({ base, mount: destination.mount, volumePath: destination.volumePath })))
    .sort((a, b) => b.base.length - a.base.length);
  for (const row of store.readArray(filename)) {
    if (typeof row?.recorded !== 'string' || !row.recorded) continue;
    const file = path.resolve(root, row.recorded);
    paths.add(file);
    const scope = scopes.find(({ base }) => within(base, file));
    if (scope) physical.add(scope.mount.filesystemId + ':' + path.join(scope.volumePath, path.relative(scope.base, file)));
  }
  return { paths, physical };
}

async function closeDirectory({ entries, fd }) {
  try { await entries?.close(); }
  finally { await fd?.close(); }
}

// Internal cursor for the import worker. A caller keeps it between idle turns,
// persists the returned candidates as needed, and closes it on task termination.
// kinds lists the files to collect: 'ts' for recordings, 'mp4' for the library.
function createTsCandidateScan(root, config, completed = [], kinds = ['ts'], only = undefined) {
  const wantTs = kinds.includes('ts');
  const wantMp4 = kinds.includes('mp4');
  // Destinations on one disk read only that disk, so the other (possibly sleeping) disks stay idle.
  const destinations = createFiles(root, config).roots().filter(destination => !only || only.includes(destination.path));
  const roots = [];
  const rootPaths = new Set(destinations.map(destination => destination.path));
  const rootIds = new Set();
  const visited = new Set();
  const completedPaths = new Set(completed);
  const stack = [];
  let mountInfo, mountPoints, registered, library, inFlight, closing;
  let inspectedRoots = 0, nextRoot = 0;
  let done = false;

  function inspectRoot(destination, failures) {
    const inspection = health.inspectDestination(destination, { mountInfo, checkCapacity: false });
    if (inspection.resolvedPath) rootPaths.add(inspection.resolvedPath);
    if (inspection.rootIdentity) rootIds.add(inspection.rootIdentity);
    const mount = inspection.resolvedPath && health.findMount(mountInfo.mounts, inspection.resolvedPath, inspection.filesystemId);
    if (inspection.status !== 'ok' || !mount) {
      failures.push({ path: destination.path, code: inspection.status === 'ok' ? 'unknown-mount' : inspection.status,
        reason: inspection.detail || '録画先のマウントを確認できません。' });
      return;
    }
    if (completedPaths.has(destination.path)) visited.add(inspection.rootIdentity);
    roots.push({ path: destination.path, real: inspection.resolvedPath, id: inspection.rootIdentity,
      fingerprint: inspection.mountFingerprint, volumePath: path.join(mount.root, path.relative(mount.mountPoint, inspection.resolvedPath)), mount });
  }

  async function finishDirectory(failures, error) {
    const frame = stack.pop();
    try { await closeDirectory(frame); }
    catch (closeError) { error ??= closeError; }
    if (error) failures.push({ path: frame.path, code: error.code || 'directory-error', reason: error.message });
    return frame.path;
  }

  async function readChunk(canRun) {
    const chunk = { candidates: [], failures: [], completed: [], excluded: 0, completedExcluded: 0, done, paused: false };
    if (done || !canRun()) {
      chunk.paused = !done;
      return chunk;
    }
    // Keep synchronous root validation and the single ledger read in separate turns.
    if (!mountInfo) {
      mountInfo = health.readMountInfo(fs);
      mountPoints = new Set(mountInfo.mounts.map(mount => mount.mountPoint));
      if (!mountInfo.available) {
        chunk.failures = destinations.map(({ path }) => ({ path, code: 'unknown-mount', reason: 'マウント情報を確認できません。' }));
        chunk.done = done = true;
      }
      return chunk;
    }
    if (inspectedRoots < destinations.length) {
      inspectRoot(destinations[inspectedRoots++], chunk.failures);
      return chunk;
    }
    if (!registered && roots.length) {
      registered = registeredPaths(path.join(root, 'data', 'recorded.json'), root, roots);
      library = wantMp4 ? require('./library-mp4-import').libraryPaths(root) : { paths: new Set(), inodes: new Set() };
      return chunk;
    }

    const deadline = performance.now() + MAX_CHUNK_MS;
    for (let operations = 0; operations < MAX_OPERATIONS && performance.now() < deadline && canRun(); operations++) {
      if (!stack.length) {
        const source = roots[nextRoot++];
        if (!source) { chunk.done = done = true; break; }
        if (!visited.has(source.id) && !completedPaths.has(source.path)) {
          stack.push({ source, path: source.path, real: source.real, openPath: source.real });
        }
        continue;
      }
      const frame = stack.at(-1);
      try {
        if (!frame.fd) {
          frame.fd = await fs.promises.open(frame.openPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
          continue;
        }
        if (!frame.id) {
          const stat = await frame.fd.stat({ bigint: true });
          frame.id = directoryId(stat);
          if (frame.source.mount.filesystemId !== health.linuxDeviceId(stat.dev) ||
              frame.path === frame.source.path && frame.id !== frame.source.id) {
            throw new Error('録画先または配下のファイルシステムが変更されました。');
          }
          if (visited.has(frame.id) || frame.path !== frame.source.path && rootIds.has(frame.id)) {
            await finishDirectory(chunk.failures);
          } else {
            frame.identity = [frame.real, Number(stat.dev), Number(stat.ino), frame.source.fingerprint];
          }
          continue;
        }
        if (!frame.mountVerified) {
          const info = await fs.promises.readFile('/proc/self/fdinfo/' + frame.fd.fd, 'utf8');
          if (info.match(/^mnt_id:\s*(\d+)$/m)?.[1] !== frame.source.mount.mountId) {
            const error = new Error('設定した録画先と異なるマウントです。');
            error.code = 'outside-mount';
            throw error;
          }
          frame.mountVerified = true;
          continue;
        }
        if (!frame.entries) {
          frame.entries = await fs.promises.opendir('/proc/self/fd/' + frame.fd.fd, { bufferSize: DIR_BUFFER_SIZE });
          visited.add(frame.id);
          continue;
        }
        const entry = await frame.entries.read();
        if (!entry) {
          chunk.completedExcluded += frame.excluded ?? 0;
          chunk.completed.push(await finishDirectory(chunk.failures));
          continue;
        }
        const directory = entry.isDirectory();
        const kind = entry.isFile() && (wantTs && TS_EXTENSION.test(entry.name) ? 'ts' : wantMp4 && MP4_EXTENSION.test(entry.name) ? 'mp4' : null);
        if (!directory && !kind) continue;
        const file = path.join(frame.path, entry.name);
        const real = path.join(frame.real, entry.name);
        if (rootPaths.has(file) || rootPaths.has(real) || completedPaths.has(file)) continue;
        if (mountPoints.has(real)) {
          chunk.failures.push({ path: file, code: 'outside-mount', reason: '設定した録画先と異なるマウントです。' });
        } else if (directory) {
          // Resolve children relative to an open directory, without following a replacement link.
          stack.push({ source: frame.source, path: file, real, openPath: '/proc/self/fd/' + frame.fd.fd + '/' + entry.name });
        } else {
          const physical = frame.source.mount.filesystemId + ':' + path.join(frame.source.volumePath, path.relative(frame.source.path, file));
          const known = kind === 'mp4' ? library.paths.has(file) || library.paths.has(real) :
            registered.paths.has(file) || registered.paths.has(real) || registered.physical.has(physical);
          if (known) {
            chunk.excluded++;
            frame.excluded = (frame.excluded ?? 0) + 1;
          } else {
            const candidate = { path: file, folder: frame.path, identity: frame.identity, mountId: frame.source.mount.mountId };
            chunk.candidates.push(kind === 'mp4' ? { ...candidate, kind } : candidate);
          }
        }
      } catch (error) {
        chunk.completedExcluded += frame.excluded ?? 0;
        chunk.completed.push(await finishDirectory(chunk.failures, error));
      }
    }
    chunk.paused = !done && !canRun();
    return chunk;
  }

  function next(canRun) {
    if (inFlight || closing) throw new Error('候補収集の読み取りを開始できません。');
    inFlight = readChunk(() => !closing && canRun()).finally(() => { inFlight = null; });
    return inFlight;
  }

  function close() {
    closing ??= (async () => {
      await inFlight?.catch(() => {});
      const failures = [];
      while (stack.length) await finishDirectory(failures);
      if (failures.length) throw new Error(failures[0].reason);
    })();
    return closing;
  }

  return { next, close };
}

module.exports = { createTsCandidateScan };
