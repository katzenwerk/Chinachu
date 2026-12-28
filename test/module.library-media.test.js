'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { execFileSync } = require('node:child_process');
const { text } = require('node:stream/consumers');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { findMp4, serveMp4, createMp4Thumbnails, createMp4Maintenance } = require('../lib/library-media');
const { unregisterMp4 } = require('../lib/library-mp4-import');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-library-media-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recorded = path.join(root, 'recorded');
  fs.mkdirSync(path.join(recorded, 'series'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data'));
  const config = { recordedDir: recorded };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  const file = path.join(recorded, 'series', 'episode #01.mp4');
  fs.writeFileSync(file, '0123456789');
  const stat = fs.statSync(file);
  const id = 'mp4-00000000-0000-4000-8000-000000000001';
  const outside = path.join(root, 'outside.mp4');
  fs.writeFileSync(outside, 'outside');
  const rows = [{ id, path: file, fingerprint: { path: file, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs } },
    { id: 'mp4-00000000-0000-4000-8000-000000000002', path: outside }];
  fs.writeFileSync(path.join(root, 'data', 'library-mp4.json'), JSON.stringify(rows));
  return { root, config, file, id };
}

function respond(request, file) {
  const response = new PassThrough();
  const headers = {};
  response.setHeader = (name, value) => { headers[name.toLowerCase()] = value; };
  response.writeHead = code => { response.statusCode = code; };
  serveMp4({ method: 'GET', headers: {}, ...request }, response, file);
  return text(response).then(body => ({ status: response.statusCode, headers, body }));
}

test('library MP4 is served only for a registered file inside a recording destination', async t => {
  const f = fixture(t);
  const found = await findMp4(f.root, f.config, f.id);
  assert.equal(found.size, 10);

  const whole = await respond({}, found);
  assert.equal(whole.status, 200);
  assert.equal(whole.body, '0123456789');
  assert.equal(whole.headers['accept-ranges'], 'bytes');
  assert.equal(whole.headers['content-type'], 'video/mp4');
  const part = await respond({ headers: { range: 'bytes=2-4' } }, found);
  assert.deepEqual([part.status, part.body, part.headers['content-range'], part.headers['content-length']], [206, '234', 'bytes 2-4/10', '3']);
  const tail = await respond({ headers: { range: 'bytes=-3' } }, found);
  assert.equal(tail.body, '789');
  assert.equal((await respond({ headers: { range: 'bytes=20-' } }, found)).status, 416);
  assert.equal((await respond({ method: 'HEAD' }, found)).body, '');

  const reject = (id, status, code) => assert.rejects(findMp4(f.root, f.config, id), error => error.statusCode === status && error.code === code);
  await reject('../../etc/passwd', 400, 'invalid-id');
  await reject('mp4-00000000-0000-4000-8000-000000000009', 404, 'not-registered');
  await reject('mp4-00000000-0000-4000-8000-000000000002', 409, 'file-unavailable');
  // The device number may change when a disk is mounted again; the file is still the registered one.
  const ledger = path.join(f.root, 'data', 'library-mp4.json');
  const saved = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  saved.find(row => row.id === f.id).fingerprint.dev += 1;
  fs.writeFileSync(ledger, JSON.stringify(saved));
  assert.equal((await findMp4(f.root, f.config, f.id)).size, found.size);
  // The path identifies the file: one encoded again under the same name is served.
  const replacement = f.file + '.new';
  fs.writeFileSync(replacement, 'another');
  fs.renameSync(replacement, f.file);
  assert.equal((await findMp4(f.root, f.config, f.id)).size, 7);
  fs.rmSync(f.file);
  await reject(f.id, 404, 'file-missing');
  // The entry of a file that is gone can be taken out of the library.
  await unregisterMp4(f.root, f.id);
  await reject(f.id, 404, 'not-registered');
});

test('library MP4 thumbnails share generation and reuse the saved image', async t => {
  const f = fixture(t);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1',
    '-threads', '1', '-c:v', 'mpeg4', '-y', f.file], { stdio: 'ignore' });
  const ledger = path.join(f.root, 'data', 'library-mp4.json');
  const rows = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  const stat = fs.statSync(f.file);
  rows[0].fingerprint = { path: f.file, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
  rows[0].durationSeconds = 1;
  fs.writeFileSync(ledger, JSON.stringify(rows));

  const thumbnails = createMp4Thumbnails(f.root, f.config);
  t.after(() => thumbnails.stop());
  const [first, second] = await Promise.all([thumbnails.get(f.id), thumbnails.get(f.id)]);
  assert.equal(first.readUInt16BE(0), 0xffd8, 'the generated preview is a JPEG');
  assert.deepEqual(second, first);
  assert.equal(fs.readdirSync(path.join(f.root, 'data', 'library-thumbnails')).length, 1);

  fs.renameSync(f.file, f.file + '.moved');
  assert.deepEqual(await thumbnails.get(f.id), first, 'the cached preview does not reopen the source');
  fs.writeFileSync(ledger, '[]');
  await assert.rejects(thumbnails.get(f.id), { statusCode: 404 });
});

test('thumbnails are filled in without opening the list, and one MP4 can be maintained', async t => {
  const f = fixture(t);
  const ledger = path.join(f.root, 'data', 'library-mp4.json');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=size=16x16:rate=2:duration=2', '-c:v', 'mpeg4', f.file]);
  const broken = path.join(path.dirname(f.file), 'broken.mp4');
  fs.writeFileSync(broken, 'not a video');
  const entry = (id, file) => {
    const { dev, ino, size, mtimeMs } = fs.statSync(file);
    return { id, path: file, durationSeconds: 1, fingerprint: { path: file, dev, ino, size, mtimeMs } };
  };
  const rows = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  fs.writeFileSync(ledger, JSON.stringify([{ ...rows[0], ...entry(f.id, f.file) }, { ...rows[0], ...entry('mp4-00000000-0000-4000-8000-00000000000b', broken) }]));

  const logs = [];
  const thumbnails = createMp4Thumbnails(f.root, f.config, { log: line => logs.push(line) });
  t.after(() => thumbnails.stop());
  const ids = new Set();
  assert.equal(thumbnails.missing(ids).remaining, 2);
  assert.deepEqual([...ids].sort(), [f.id, 'mp4-00000000-0000-4000-8000-00000000000b'].sort());
  assert.equal(thumbnails.missing().candidate.id, 'mp4-00000000-0000-4000-8000-00000000000b', 'the latest registered comes first');
  assert.ok((await thumbnails.fill('mp4-00000000-0000-4000-8000-00000000000b')).reason);
  assert.deepEqual([thumbnails.missing().remaining, thumbnails.missing().candidate.id], [1, f.id],
    'one that failed is left alone for a while');
  const interrupted = thumbnails.fill(f.id);
  thumbnails.interrupt();
  assert.deepEqual(await interrupted, { interrupted: true });
  assert.equal(thumbnails.missing().remaining, 1, 'interrupted while the file is opened: nothing is made');
  fs.renameSync(f.file, f.file + '.away');
  assert.deepEqual(await thumbnails.fill(f.id), { absent: true });
  fs.renameSync(f.file + '.away', f.file);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 60 * 60 * 1000);
  assert.deepEqual([thumbnails.missing().remaining, thumbnails.missing().candidate.id], [1, 'mp4-00000000-0000-4000-8000-00000000000b'],
    'a missing file is not looked for again');
  t.mock.restoreAll();
  assert.equal(await thumbnails.get(f.id), null);
  assert.ok(JSON.parse(fs.readFileSync(ledger, 'utf8'))[0].fileMissing.checkedAt > 0);
  await findMp4(f.root, f.config, f.id);
  assert.equal(JSON.parse(fs.readFileSync(ledger, 'utf8'))[0].fileMissing, undefined, 'one that is back is no longer missing');
  assert.deepEqual(await thumbnails.fill(f.id), { reason: null });
  assert.deepEqual(thumbnails.missing(), { remaining: 0, candidate: null });

  const maintenance = createMp4Maintenance(f.root, thumbnails);
  const run = async (id, input) => {
    let state = await maintenance.request(id, { action: 'run', ...input });
    while (state.job.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 20));
      state = await maintenance.state(id);
    }
    return state;
  };
  const done = await run(f.id, { redo: { ffprobe: true, thumbnail: true }, percent: 0 });
  assert.equal(done.job.status, 'complete', JSON.stringify(done.job));
  assert.equal(done.ffprobe.seconds, 2, 'the length is read again and saved');
  assert.equal(done.thumbnail.available, true);
  const failed = await run('mp4-00000000-0000-4000-8000-00000000000b', { tasks: { ffprobe: true } });
  assert.equal(failed.job.stages.ffprobe.state, 'failed');
  assert.equal(failed.ffprobe.seconds, 1, 'a failure leaves the saved length');
  await assert.rejects(maintenance.request(f.id, { action: 'run', tasks: { ts: true } }), { statusCode: 400 });
  await assert.rejects(maintenance.state('mp4-00000000-0000-4000-8000-00000000000c'), { statusCode: 404 });

  fs.writeFileSync(ledger, '[{');
  logs.length = 0;
  for (let i = 0; i < 2; i++) assert.deepEqual(thumbnails.missing(), { remaining: 0, candidate: null });
  assert.equal(logs.length, 1, 'an unreadable ledger is reported once and does not stop the recordings');
});

test('the library player plays MP4 natively and resumes inside the file', async () => {
  global.document = { baseURI: 'http://chinachu.test/' };
  const { DirectMp4Engine, libraryMp4Url } = await import(pathToFileURL(path.join(__dirname, '..', 'next-web/lib/library-player.js')));
  assert.equal(libraryMp4Url('mp4-a b'), '/api/library/mp4-a%20b/file.mp4');
  const video = Object.assign(new EventTarget(), { duration: 1440, currentTime: 0, paused: true, loads: 0, attributes: {},
    load() { this.loads++; }, pause() { this.paused = true; }, removeAttribute(name) { delete this[name]; } });
  const engine = new DirectMp4Engine(video);
  assert.deepEqual([engine.capabilities.seek, engine.capabilities.rate, engine.capabilities.captions], [true, true, false]);
  await engine.load(libraryMp4Url('mp4-x'), { startSeconds: 600 });
  assert.equal(video.src, 'http://chinachu.test/api/library/mp4-x/file.mp4');
  video.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(video.currentTime, 600);
  const late = new DirectMp4Engine(Object.assign(new EventTarget(), { duration: 1440, currentTime: 0, load() {} }));
  await late.load('/x.mp4', { startSeconds: 1438 });
  late.video.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(late.video.currentTime, 0, 'a position at the very end starts over');
  engine.destroy();
  assert.equal(video.src, undefined);
  delete global.document;
});

test('chapters are read, named by position and moved between', async () => {
  // Chapters are read on demand, cached, and 90 second parts are named by position.
  {
    const { readChapters, classifyChapters } = require('../lib/library-media');
    const chapters = [[0, 68.969, 'A'], [68.969, 158.992, 'A90Sec'], [158.992, 779.979, 'B'], [779.979, 1349.949, 'C'],
      [1349.949, 1440.063, 'C90Sec'], [700, 715, 'B15Sec']].map(([start, end, title]) => ({ start, end, title }));
    assert.deepEqual(classifyChapters(chapters).map(chapter => chapter.kind), [null, 'opening', null, null, 'ending', null]);
    // A 90 second part in the middle of the programme is neither.
    assert.deepEqual(classifyChapters([{ start: 0, end: 600, title: 'A' }, { start: 600, end: 690, title: 'A90Sec' },
      { start: 690, end: 1440, title: 'B' }]).map(chapter => chapter.kind), [null, null, null]);
    // Two 90 second parts near the start: either could be the song, so neither is named.
    assert.deepEqual(classifyChapters([{ start: 0, end: 90, title: 'A90Sec' }, { start: 90, end: 95, title: 'A5Sec' },
      { start: 95, end: 185, title: 'B90Sec' }, { start: 185, end: 1350, title: 'B' }, { start: 1350, end: 1440, title: 'C90Sec' }])
      .map(chapter => chapter.kind), [null, null, null, null, 'ending']);

    let probes = 0;
    const probe = async () => { probes++; return chapters; };
    const file = { real: '/rec/a.mp4', size: 10, row: { fingerprint: { mtimeMs: 1 } } };
    assert.equal((await readChapters(file, probe)).chapters.length, 6);
    await readChapters(file, probe);
    assert.equal(probes, 1, 'the same file is read once');
    await readChapters({ ...file, size: 11 }, probe);
    assert.equal(probes, 2, 'a changed file is read again');
    const failed = await readChapters({ real: '/rec/b.mp4', size: 1 }, async () => null);
    assert.deepEqual(failed, { chapters: [], available: false });
  }
  // Chapter buttons move to the next part and back to the start of the current one.
  {
    const { chapterAt, chapterJump } = await import(pathToFileURL(path.join(__dirname, '..', 'next-web/lib/library-player.js')));
    const chapters = [{ start: 0, end: 69 }, { start: 69, end: 159, kind: 'opening' }, { start: 159, end: 780 }];
    assert.equal(chapterAt(chapters, 100), 1);
    assert.equal(chapterJump(chapters, 100, 1), 159);
    assert.equal(chapterJump(chapters, 500, 1), null);
    assert.equal(chapterJump(chapters, 100, -1), 69, 'back goes to the start of the current part');
    assert.equal(chapterJump(chapters, 70, -1), 0, 'right after a start it goes to the previous part');
  }
});

test('MP4 registration preserves display metadata after removing the TS without retaining recording state', async t => {
  const { extractMp4, registerMp4Batch, readLibrary } = require('../lib/library-mp4-import');
  const { buildCatalog } = require('../lib/library-catalog');
  const { root, config } = fixture(t);
  const file = path.join(config.recordedDir, '作品 CS999[2026-12-03 0930].mp4');
  fs.writeFileSync(file, 'video');
  const start = Date.UTC(2026, 11, 3, 0, 30);
  const channel = { id: 'cs-a', name: '架空CS', sid: 999, type: 'CS', hasLogoData: true };
  const metadata = { start, end: start + 1800000, fullTitle: '作品 #1', category: 'anime',
    description: '概要', detail: '詳細', flags: ['新'] };
  const ts = { ...metadata, channel, id: 'ts-id', recorded: '/private/ts.ts', ruleUid: 'rule',
    savedTsAnalysis: { errors: 5 }, mirakurunDrop: { count: 8 }, recordedDurationSeconds: 1800 };
  fs.writeFileSync(path.join(root, 'data', 'recorded.json'), JSON.stringify([ts]));
  const receipt = await extractMp4(root, file, null, { now: Date.now() + 720000, probe: async () => 1380 });
  const { results } = await registerMp4Batch(root, [receipt]);
  assert.ok(results[0].libraryId, results[0].reason);
  const row = readLibrary(root).find(item => item.id === results[0].libraryId);
  assert.deepEqual(row.program, { ...metadata, channel: { id: 'cs-a', name: '架空CS' } });
  const [item] = buildCatalog(root, [], [], [row], []).files;
  assert.equal(item.program.detail, '詳細');
  assert.equal(item.channel, '架空CS');
  assert.equal(item.duration, 1380);
  assert.equal(buildCatalog(root, [], [], [row], [], [channel]).files[0].hasLogoData, true);
});

test('an import brings the library in line with the disk', async t => {
  const { extractMp4, registerMp4Batch, reconcileLibrary, readLibrary, thumbnailKey } = require('../lib/library-mp4-import');
  const { root, config } = fixture(t);
  fs.writeFileSync(path.join(root, 'data', 'library-mp4.json'), '[]');
  const later = { now: Date.now() + 720000, probe: async () => 1380 };
  const add = async (name, content) => {
    const file = path.join(config.recordedDir, name);
    if (content) fs.writeFileSync(file, content);
    const { results } = await registerMp4Batch(root, [await extractMp4(root, file, null, later)]);
    assert.ok(results[0].libraryId, results[0].reason);
    return { file, id: results[0].libraryId };
  };
  const row = id => readLibrary(root).find(item => item.id === id);
  const moved = await add('作品 #01.mp4', 'first');
  const lost = await add('作品 #02.mp4', 'second!');
  const offline = await add('作品 #03.mp4', 'third file');
  const again = await add('作品 #04.mp4', 'fourth file');
  // What a TS told about it, which cannot be read from the file again.
  const ledger = path.join(root, 'data', 'library-mp4.json');
  const rows = readLibrary(root);
  Object.assign(rows.find(item => item.id === moved.id), { episodeProgram: { detail: '詳細' } });
  rows.find(item => item.id === offline.id).disk = 'a-disk-put-away';
  delete rows.find(item => item.id === again.id).disk;
  for (const id of [moved.id, again.id]) rows.find(item => item.id === id).fileMissing = { checkedAt: 1 };
  fs.writeFileSync(ledger, JSON.stringify(rows));

  const target = path.join(config.recordedDir, 'series', '作品 第1話.mp4');
  fs.renameSync(moved.file, target);
  fs.rmSync(lost.file);
  fs.rmSync(offline.file);
  fs.writeFileSync(again.file, 'encoded again');
  assert.equal((await add(path.join('series', '作品 第1話.mp4'))).id, moved.id, 'a moved file keeps its entry');
  assert.deepEqual([row(moved.id).path, row(moved.id).episodeProgram.detail], [target, '詳細']);

  const thumbnails = path.join(root, 'data', 'library-thumbnails');
  fs.mkdirSync(thumbnails);
  const unused = path.join(thumbnails, thumbnailKey(row(lost.id)) + '.jpg');
  const kept = path.join(thumbnails, thumbnailKey(row(moved.id)) + '.jpg');
  for (const file of [unused, kept]) fs.writeFileSync(file, 'jpeg');
  assert.deepEqual(await reconcileLibrary(root, { ...later, probe: async () => 1400 }), { removed: 1, updated: 1 });
  assert.equal(row(lost.id), undefined);
  assert.ok(row(offline.id), 'a file on a disk replaced by another one stays');
  assert.equal(row(again.id).disk, row(moved.id).disk, 'the disk of an earlier entry is noted');
  assert.equal(row(again.id).durationSeconds, 1400);
  assert.deepEqual([row(moved.id).fileMissing, row(again.id).fileMissing], [undefined, undefined]);
  assert.deepEqual([fs.existsSync(unused), fs.existsSync(kept)], [false, true]);
});
