'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { text } = require('node:stream/consumers');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { findMp4, serveMp4 } = require('../lib/library-media');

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
  // A file put in place of the registered one is not served.
  const replacement = f.file + '.new';
  fs.writeFileSync(replacement, 'another');
  fs.renameSync(replacement, f.file);
  await reject(f.id, 409, 'file-replaced');
  fs.rmSync(f.file);
  await reject(f.id, 404, 'file-missing');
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

test('chapters are read on demand, cached, and 90 second parts are named by position', async () => {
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
});

test('chapter buttons move to the next part and back to the start of the current one', async () => {
  const { chapterAt, chapterJump } = await import(pathToFileURL(path.join(__dirname, '..', 'next-web/lib/library-player.js')));
  const chapters = [{ start: 0, end: 69 }, { start: 69, end: 159, kind: 'opening' }, { start: 159, end: 780 }];
  assert.equal(chapterAt(chapters, 100), 1);
  assert.equal(chapterJump(chapters, 100, 1), 159);
  assert.equal(chapterJump(chapters, 500, 1), null);
  assert.equal(chapterJump(chapters, 100, -1), 69, 'back goes to the start of the current part');
  assert.equal(chapterJump(chapters, 70, -1), 0, 'right after a start it goes to the previous part');
});

test('the library sits between recorded results and series in the menu', () => {
  const shell = fs.readFileSync(path.join(__dirname, '..', 'next-web/components/app-shell.js'), 'utf8');
  assert.match(shell, /\['recorded', 'film', '録画結果'\],\s*\['library', 'library', 'ライブラリ'\],\s*\['series', 'film', 'シリーズ'\]/);
  const app = fs.readFileSync(path.join(__dirname, '..', 'next-web/app.js'), 'utf8');
  assert.match(app, /name === 'library'[\s\S]*?renderLibraryPage\(page, query/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'next-web/index.html'), 'utf8'), /styles\/library\.css/);
});
