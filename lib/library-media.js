'use strict';

// Serves MP4 files of the library ledger. Only a registered ID is accepted:
// the path comes from the ledger and must be inside a configured recording
// destination. The path is what identifies a file: one encoded again is played too.
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream');
const childProcess = require('node:child_process');
const { createFiles, sameFile } = require('./recorded-maintenance-files');
const { readLibrary, libraryFile, probeDuration, thumbnailKey, refreshDuration, noteMissing, noteFound } = require('./library-mp4-import');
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

// Whoever finds the file gone, or back, notes it in the ledger.
async function openRegisteredMp4(root, config, row) {
  let file;
  try { file = await createFiles(root, config).file(path.resolve(root, row.path), { mp4: true }); }
  catch (error) {
    if (error.code === 'ENOENT') {
      // Not noted while another writer holds the ledger: the next attempt does it.
      if (!row.fileMissing) await noteMissing(root, row).catch(() => {});
      throw failure(404, 'MP4ファイルが見つかりません。移動または削除された可能性があります。', 'file-missing');
    }
    throw failure(409, error.publicMessage || error.message, 'file-unavailable');
  }
  if (row.fileMissing) await noteFound(root, row.id).catch(() => {});
  return { row, real: file.real, size: file.size, fingerprint: file.fingerprint };
}

async function findMp4(root, config, id) {
  return openRegisteredMp4(root, config, registeredMp4(root, id));
}

// A request waits this long for its thumbnail. It is still made afterwards for the next
// request: images left waiting would hold up the browser's other requests.
const THUMBNAIL_WAIT_MS = 10000;
// One that failed is not tried again automatically for this long.
const THUMBNAIL_RETRY_MS = 10 * 60 * 1000;

function createMp4Thumbnails(root, config, { log, getRunDelay } = {}) {
  const outputDir = path.join(root, 'data', 'library-thumbnails');
  const pending = new Map();
  const completions = new Map();
  const retryAt = new Map();
  const absent = new Set();
  let ledger = null;
  let filling = null;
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

  async function generate(key, row, { percent, replace = false, requestedAt, cancelled } = {}) {
    const source = await openRegisteredMp4(root, config, row);
    // Opening waits for a sleeping disk: the generator has no job to cancel until then.
    if (cancelled?.()) return false;
    return new Promise(resolve => {
      completions.set(key, resolve);
      const job = generator.enqueue({ id: key, inputPath: source.real, durationSeconds: row.durationSeconds, percent, replace, requestedAt,
        async validate() {
          const current = await openRegisteredMp4(root, config, row);
          if (!sameFile(source.fingerprint, current.fingerprint)) throw new Error('MP4ファイルがサムネイル生成中に変更されました。');
        }
      });
      if (!job.accepted) resolve(job.reason === 'existing');
    });
  }

  // One job for each thumbnail: whoever asks while it is being made waits for the same one.
  function start(key, row, options) {
    const job = generate(key, row, options).finally(() => {
      pending.delete(key);
      completions.delete(key);
    });
    pending.set(key, job);
    return job;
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
    if (row.fileMissing) return null;
    if (!pending.has(key)) {
      const previous = generator.getTaskStatus(key);
      if (previous?.status === 'failed' && Date.now() - previous.updatedAt < 60_000) return null;
    }
    return answer((pending.get(key) || start(key, row)).then(available => available ? readThumbnail(filename) : null));
  }

  // Made at the user's request, before those waiting for a list. Returns why it failed, or null.
  async function make(id, { percent, replace = false } = {}) {
    const row = registeredMp4(root, id);
    const key = thumbnailKey(row);
    while (pending.has(key)) await pending.get(key).catch(() => {});
    if (await start(key, row, { percent, replace, requestedAt: 1 })) return null;
    return generator.getTaskStatus(key)?.reason || 'failed';
  }

  async function status(id) {
    const key = thumbnailKey(registeredMp4(root, id));
    const stat = await fs.promises.stat(resolveOutputPath(outputDir, key)).catch(() => null);
    return { available: !!stat?.size, status: stat?.size ? 'complete' : 'not-generated', updatedAt: stat ? Math.round(stat.mtimeMs) : null };
  }

  // The registered MP4s without a thumbnail, for the Operator to make one at a time.
  // Read again only when the ledger changes: the monitor asks every few seconds.
  function missing(remainingIds) {
    let stamp;
    try {
      const stat = fs.statSync(libraryFile(root));
      stamp = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
    } catch (error) {
      if (error.code === 'ENOENT') return { remaining: 0, candidate: null };
      throw error;
    }
    if (ledger?.stamp !== stamp) {
      // An unreadable ledger must not stop the recordings' thumbnails, which are made in the same turn.
      let library = [];
      try { library = readLibrary(root); }
      catch (error) { log?.('WARNING: Library MP4 ledger cannot be read, thumbnails are skipped: ' + error.message); }
      ledger = { stamp, rows: library.filter(row => ID.test(row.id) && !row.fileMissing).map(row => ({ id: row.id, key: thumbnailKey(row),
        title: row.name?.fullTitle || row.name?.title || path.basename(row.path) })).reverse() };
    }
    let names;
    try { names = new Set(fs.readdirSync(outputDir)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; names = new Set(); }
    const rows = ledger.rows.filter(row => !names.has(row.key + '.jpg') && !(retryAt.get(row.key) > Date.now()));
    rows.forEach(row => remainingIds?.add(row.id));
    return { remaining: rows.length, candidate: rows[0] ? { id: rows[0].id, title: rows[0].title } : null };
  }

  async function fill(id) {
    const row = registeredMp4(root, id);
    const key = thumbnailKey(row);
    const job = filling = { key, interrupted: false };
    let reason = null;
    try { if (!await start(key, row, { cancelled: () => job.interrupted })) reason = generator.getTaskStatus(key)?.reason || 'failed'; }
    catch (error) {
      reason = error.message;
      // Not there, or on a disk that is not connected: skipped like a recording whose file is gone.
      job.absent = ['file-missing', 'file-unavailable'].includes(error.code);
    }
    finally { filling = null; }
    if (job.interrupted) return { interrupted: true };
    if (reason) retryAt.set(key, Date.now() + THUMBNAIL_RETRY_MS);
    if (job.absent) {
      if (!absent.has(key)) log?.('AUTO THUMBNAIL: source unavailable ' + id + ' (' + reason + ')');
      absent.add(key);
      return { absent: true };
    }
    absent.delete(key);
    return { reason };
  }

  function interrupt() {
    if (!filling) return;
    filling.interrupted = true;
    generator.cancel(filling.key, 'interrupted');
  }

  return { get, make, status, missing, fill, interrupt, stop: generator.stop };
}

const MAKE_FAILURES = { timeout: '時間内に作成できませんでした。', 'duration-unavailable': '再生時間を取得できません。', 'ffmpeg-failed': '映像を読み取れませんでした。' };

// Maintenance of one library MP4, in the shape of the recordings' maintenance state
// (lib/recorded-maintenance.js) so that the same dialog shows both.
function createMp4Maintenance(root, thumbnails) {
  const jobs = new Map();

  async function state(id) {
    const row = registeredMp4(root, id);
    return { maintenanceVersion: 1, id, path: path.resolve(root, row.path),
      ffprobe: { state: row.durationSeconds > 0 ? 'complete' : 'missing', seconds: row.durationSeconds ?? null },
      thumbnail: await thumbnails.status(id), job: jobs.get(id) || null };
  }

  async function run(id, job, percent) {
    const open = () => openRegisteredMp4(root, JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')), registeredMp4(root, id));
    const tasks = { async ffprobe() {
      await open();
      await refreshDuration(root, id);
    },
      async thumbnail() {
        await open();
        const reason = await thumbnails.make(id, { percent, replace: true });
        if (reason) throw new Error(MAKE_FAILURES[reason] || 'サムネイルを作成できませんでした。');
      } };
    for (const name of Object.keys(tasks)) {
      if (!job.tasks[name].selected) continue;
      job.stages[name] = { state: 'running' };
      try {
        await tasks[name]();
        job.stages[name] = { state: 'complete' };
      } catch (error) {
        job.stages[name] = { state: 'failed', message: error.message };
      }
    }
    job.status = Object.values(job.stages).some(stage => stage.state === 'failed') ? 'failed' : 'complete';
  }

  async function request(id, input) {
    registeredMp4(root, id);
    const selected = name => input?.tasks?.[name] === true || input?.redo?.[name] === true;
    const percent = input?.percent ?? 35;
    if (input?.action !== 'run' || !selected('ffprobe') && !selected('thumbnail') ||
        !Number.isInteger(percent) || percent < 0 || percent > 99) throw failure(400, '操作の指定が不正です。', 'invalid-action');
    if (jobs.get(id)?.status === 'running') throw failure(409, 'このMP4は処理中です。', 'maintenance-running');
    const job = { action: 'run', status: 'running', createdAt: Date.now(), stages: {},
      tasks: { ffprobe: { selected: selected('ffprobe') }, thumbnail: { selected: selected('thumbnail') } } };
    // A finished one is kept for a while: its dialog may still be asking.
    for (const [key, value] of jobs) if (value.status !== 'running' && Date.now() - value.createdAt > 10 * 60 * 1000) jobs.delete(key);
    jobs.set(id, job);
    void run(id, job, percent);
    return state(id);
  }

  return { state, request };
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

module.exports = { findMp4, serveMp4, createMp4Thumbnails, createMp4Maintenance, readChapters, classifyChapters };
