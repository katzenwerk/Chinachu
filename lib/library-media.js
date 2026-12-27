'use strict';

// Serves MP4 files of the library ledger. Only a registered ID is accepted:
// the path comes from the ledger and must be inside a configured recording
// destination. The path is what identifies a file: one encoded again is played too.
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream');
const childProcess = require('node:child_process');
const { createFiles, sameFile } = require('./recorded-maintenance-files');
const { readLibrary, probeDuration, thumbnailKey } = require('./library-mp4-import');
const { createGenerator, resolveOutputPath } = require('./recorded-thumbnail');
const { parseSingleRange } = require('./media-delivery');

const ID = /^mp4-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function failure(statusCode, message, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function registeredMp4(root, id) {
  if (typeof id !== 'string' || !ID.test(id)) throw failure(400, 'ライブラリIDが不正です。', 'invalid-id');
  const row = readLibrary(root).find(item => item.id === id);
  if (!row) throw failure(404, 'ライブラリに登録されていません。', 'not-registered');
  return row;
}

async function openRegisteredMp4(root, config, row) {
  let file;
  try { file = await createFiles(root, config).file(path.resolve(root, row.path), { mp4: true }); }
  catch (error) {
    if (error.code === 'ENOENT') throw failure(404, 'MP4ファイルが見つかりません。移動または削除された可能性があります。', 'file-missing');
    throw failure(409, error.publicMessage || error.message, 'file-unavailable');
  }
  return { row, real: file.real, size: file.size, fingerprint: file.fingerprint };
}

async function findMp4(root, config, id) {
  return openRegisteredMp4(root, config, registeredMp4(root, id));
}

// A request waits this long for its thumbnail. It is still made afterwards for the next
// request: images left waiting would hold up the browser's other requests.
const THUMBNAIL_WAIT_MS = 10000;

function createMp4Thumbnails(root, config, { log, getRunDelay } = {}) {
  const outputDir = path.join(root, 'data', 'library-thumbnails');
  const pending = new Map();
  const completions = new Map();
  const generator = createGenerator({
    outputDir, log, getRunDelay, probe: probeDuration,
    // One job for each MP4 at most, so every thumbnail asked for is made in the end.
    maxPending: Number.MAX_SAFE_INTEGER, maxQueueAgeMs: Infinity,
    onStatus(id, state) {
      if (state.status === 'complete' || state.status === 'failed') completions.get(id)?.(state.available);
    }
  });

  async function readThumbnail(filename) {
    try { return await fs.promises.readFile(filename); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }

  async function generate(key, filename, row) {
    const source = await openRegisteredMp4(root, config, row);
    const available = await new Promise(resolve => {
      completions.set(key, resolve);
      const job = generator.enqueue({ id: key, inputPath: source.real, durationSeconds: row.durationSeconds,
        async validate() {
          const current = await openRegisteredMp4(root, config, row);
          if (!sameFile(source.fingerprint, current.fingerprint)) throw new Error('MP4ファイルがサムネイル生成中に変更されました。');
        }
      });
      if (!job.accepted) resolve(job.reason === 'existing');
    });
    return available ? readThumbnail(filename) : null;
  }

  function answer(job) {
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, THUMBNAIL_WAIT_MS, null); });
    return Promise.race([job, late]).finally(() => clearTimeout(timer));
  }

  async function get(id) {
    const row = registeredMp4(root, id);
    const key = thumbnailKey(row);
    const filename = resolveOutputPath(outputDir, key);
    const cached = await readThumbnail(filename);
    if (cached?.length) return cached;
    if (pending.has(key)) return answer(pending.get(key));
    const previous = generator.getTaskStatus(key);
    if (previous?.status === 'failed' && Date.now() - previous.updatedAt < 60_000) return null;
    const job = generate(key, filename, row).finally(() => {
      pending.delete(key);
      completions.delete(key);
    });
    pending.set(key, job);
    return answer(job);
  }

  return { get, stop: generator.stop };
}

function serveMp4(request, response, { real, size }) {
  response.setHeader('Accept-Ranges', 'bytes');
  response.setHeader('Content-Type', 'video/mp4');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  const range = parseSingleRange(request.headers.range, size);
  if (range?.invalid) {
    response.setHeader('Content-Range', 'bytes */' + size);
    response.writeHead(416);
    response.end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  response.setHeader('Content-Length', String(end - start + 1));
  if (range) response.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
  response.writeHead(range ? 206 : 200);
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  pipeline(fs.createReadStream(real, { start, end }), response, () => {});
}

// Chapters are read when playback starts, not kept in the ledger. Amatsukaze
// writes them in the index at the head of the file, so only that part is read.
const CHAPTER_CACHE_SIZE = 64;
const chapterCache = new Map();

function probeChapters(real) {
  return new Promise(resolve => {
    childProcess.execFile('ffprobe', ['-v', 'error', '-show_entries', 'chapter=start_time,end_time:chapter_tags=title', '-of', 'json', real],
      { timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        if (error) return resolve(null);
        try {
          resolve((JSON.parse(stdout).chapters || []).map(chapter => ({
            start: Number(chapter.start_time), end: Number(chapter.end_time), title: String(chapter.tags?.title || '')
          })).filter(chapter => Number.isFinite(chapter.start) && Number.isFinite(chapter.end) && chapter.end > chapter.start));
        } catch { resolve(null); }
      });
  });
}

// Amatsukaze names a part by letter and adds "<N>Sec" when its length is a
// typical fixed length. A 90 second part is almost always the opening or the
// ending; which one follows from where it is. Shorter ones are not labelled.
function classifyChapters(chapters) {
  const duration = Math.max(0, ...chapters.map(chapter => chapter.end));
  const kinds = chapters.map(chapter => {
    const seconds = Number(/(\d+)Sec$/u.exec(chapter.title)?.[1]);
    const length = chapter.end - chapter.start;
    if (seconds !== 90 || Math.abs(length - 90) > 6 || duration <= 0) return null;
    return chapter.start < duration * 0.3 ? 'opening' : chapter.end > duration * 0.6 ? 'ending' : null;
  });
  // A story part can also run 90 seconds. With two candidates the order does not
  // tell which one is the song, so neither is named.
  for (const kind of ['opening', 'ending']) {
    if (kinds.filter(item => item === kind).length > 1) kinds.forEach((item, index) => { if (item === kind) kinds[index] = null; });
  }
  return chapters.map((chapter, index) => ({ ...chapter, kind: kinds[index] }));
}

async function readChapters(file, probe = probeChapters) {
  const key = file.real + '\u0000' + file.size + '\u0000' + (file.row?.fingerprint?.mtimeMs ?? '');
  if (chapterCache.has(key)) return chapterCache.get(key);
  const chapters = await probe(file.real);
  const result = { chapters: chapters ? classifyChapters(chapters) : [], available: chapters !== null };
  if (chapters !== null) {
    chapterCache.set(key, result);
    if (chapterCache.size > CHAPTER_CACHE_SIZE) chapterCache.delete(chapterCache.keys().next().value);
  }
  return result;
}

module.exports = { findMp4, serveMp4, createMp4Thumbnails, readChapters, classifyChapters };
