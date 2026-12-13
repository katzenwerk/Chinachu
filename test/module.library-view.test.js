'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { buildLibrary, libraryPage, UNCLASSIFIED } = require('../lib/library-view');

const recording = (recordedId, fields = {}) => ({ recordedId, current: true, deleted: false, fileMissing: null, start: 1000,
  channel: { name: 'AT-X' }, recordedDurationSeconds: 1440, ...fields });
const series = [{
  id: 'tid:8019', tid: 8019, title: '魔法騎士レイアース(2026)', firstYear: '2026', episodes: [
    { key: 'confirmed:1', number: 1, label: '第1話', displaySubtitle: '異世界より', confirmed: true, recordings: [recording('r1')] },
    { key: 'confirmed:2', number: 2, label: '第2話', confirmed: true, recordings: [recording('r2', { deleted: true })] },
    { key: 'virtual:dict:3', number: 3, label: '第3話', confirmed: true, recordings: [] }
  ]
}, { id: 'tid:1040', tid: 1040, title: '魔法騎士レイアース', episodes: [
  { key: 'confirmed:5', number: 5, label: '第5話', confirmed: true, recordings: [recording('r5', { fileMissing: { at: 1 } })] }
] }];
const mp4 = (id, file, name) => ({ id, path: file, durationSeconds: 1420, name: { base: path.basename(file, '.mp4'), folder: path.basename(path.dirname(file)), ...name } });
const resolutions = {
  '魔法騎士レイアース': { classification: 'multiple', heldForSafety: true, reason: 'remake-held' },
  '無職転生': { classification: 'confirmed', selectedTid: 5000 },
  'HUNTER×HUNTER': { classification: 'confirmed', selectedTid: 2400, heldForSafety: true }
};
const resolved = [];
const works = buildLibrary({
  series,
  recordedPaths: new Map([['r1', '/rec/レイアース/魔法騎士レイアース #01 GR27[2026-10-07 2330].ts']]),
  mp4Rows: [
    // Same name as the TS recording: placed with it, even though the name alone is held.
    mp4('mp4-a', '/lib/魔法騎士レイアース #01 GR27[2026-10-07 2330].mp4', { title: '魔法騎士レイアース', episode: 1 }),
    mp4('mp4-b', '/lib/魔法騎士レイアース/魔法騎士レイアース #04.mp4', { title: '魔法騎士レイアース', episode: 4 }),
    mp4('mp4-c', '/lib/無職転生/無職転生 #03.mp4', { title: '無職転生', episode: 3 }),
    mp4('mp4-d', '/lib/HxH/HUNTER×HUNTER #22「宿命×の×対決」.mp4', { title: 'HUNTER×HUNTER', episode: 22, subTitle: '宿命×の×対決' })
  ],
  resolve: program => { resolved.push(program); return resolutions[program.title] || { classification: 'no-candidate' }; },
  getTitle: tid => ({ title: tid === 5000 ? '無職転生' : 'TID' + tid, firstYear: '2021' }),
  getDictionaryEpisodes: tid => tid === 5000 ? [1, 2, 3].map(episode => ({ episode, subtitle: '副題' + episode })) : []
});

test('library groups existing TS and placed MP4 by work and episode', () => {
  const rayearth = libraryPage(works, { id: 'tid:8019' }).work;
  assert.deepEqual(rayearth.episodes.map(episode => [episode.key, episode.files.map(file => file.kind + ':' + (file.recordedId || file.id))]),
    [['confirmed:1', ['ts:r1', 'mp4:mp4-a']]], 'deleted TS and episodes without files are left out by default');
  assert.equal(rayearth.episodes[0].files[1].linkSource, 'ts-sibling');
  assert.equal(libraryPage(works, { id: 'tid:1040' }).work.episodes.length, 0, 'a missing TS file is not owned');

  const mushoku = libraryPage(works, { id: 'tid:5000' }).work;
  assert.equal(mushoku.libraryOnly, true);
  assert.equal(mushoku.title, '無職転生');
  assert.deepEqual(mushoku.episodes.map(episode => [episode.number, episode.subtitle, episode.files[0].linkSource]), [[3, '副題3', 'filename']]);
  assert.deepEqual(libraryPage(works, { id: 'tid:5000', filter: 'all' }).work.episodes.map(episode => episode.number), [1, 2, 3]);

  // A held or unconfirmed name is not placed. The subtitle in a name is not sent to the resolver.
  const unclassified = libraryPage(works, { id: UNCLASSIFIED }).work;
  assert.deepEqual(unclassified.episodes.flatMap(episode => episode.files.map(file => [file.id, file.linkReason])).sort(),
    [['mp4-b', 'remake-held'], ['mp4-d', 'confirmed']]);
  assert.ok(resolved.every(program => program.subTitle === ''));
});

test('library list shows owned works by default and the unclassified group last', () => {
  const owned = libraryPage(works, {});
  assert.deepEqual(owned.works.map(work => [work.id, work.counts.ts, work.counts.mp4]),
    [['tid:8019', 1, 1], ['tid:5000', 0, 1], [UNCLASSIFIED, 0, 2]]);
  assert.equal(owned.filter, 'owned');
  const all = libraryPage(works, { filter: 'all' });
  assert.ok(all.works.some(work => work.id === 'tid:1040'), 'all includes works without files');
  assert.deepEqual(libraryPage(works, { q: '無職' }).works.map(work => work.id), ['tid:5000']);
  assert.throws(() => libraryPage(works, { filter: 'mine' }), /表示の指定/);
  assert.throws(() => libraryPage(works, { page: '0' }), /ページ/);
});

test('library API accepts only its own query fields', async () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'api/script-library.vm.js'), 'utf8');
  const call = (url, query, method = 'GET') => new Promise(resolve => {
    const requests = [];
    let status;
    vm.runInNewContext(script, {
      request: { method, url, query },
      libraryFiles: async input => { requests.push(['files', input]); return { files: [], folders: [] }; },
      seriesService: { request: async (command, input) => { requests.push([command, input]); return Buffer.from('{"ok":true}'); } },
      util: { log() {} },
      response: { head: code => { status = code; }, end: body => resolve({ status, body: String(body), requests }), error: code => resolve({ status: code, requests }) }
    });
  });
  const list = await call('/api/library.json?filter=all', { filter: 'all', page: '2' });
  assert.equal(list.status, 200);
  assert.deepEqual(list.requests, [['library', { filter: 'all', page: '2' }]]);
  assert.equal((await call('/api/library/detail.json', { id: 'tid:1' })).status, 200);
  assert.equal((await call('/api/library/detail.json', {})).status, 400);
  assert.equal((await call('/api/library.json', { id: 'tid:1' })).status, 400);
  assert.equal((await call('/api/library.json', { q: ['a', 'b'] })).status, 400);
  assert.equal((await call('/api/library.json', {}, 'POST')).status, 405);
  const files = await call('/api/library/files.json', { view: 'folders', storage: 'default', kind: 'ts' });
  assert.equal(files.status, 200);
  assert.deepEqual(files.requests, [['files', { view: 'folders', storage: 'default', kind: 'ts' }]]);
  const detail = await call('/api/library/files.json', { kind: 'mp4', id: 'mp4-a' });
  assert.deepEqual(detail.requests, [['files', { kind: 'mp4', id: 'mp4-a' }]]);
  assert.equal((await call('/api/library/files.json', { path: '/recorded' })).status, 400);
});

test('the thumbnail API returns the generated JPEG', async () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'api/script-library.vm.js'), 'utf8');
  const thumbnail = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const result = await new Promise(resolve => {
    let headers;
    vm.runInNewContext(script, {
      request: { method: 'GET', type: 'jpg', param: { id: 'mp4-a' }, url: '/api/library/mp4-a/thumbnail.jpg' },
      libraryMedia: { thumbnail: async id => { assert.equal(id, 'mp4-a'); return thumbnail; } },
      util: { log() {} },
      response: { writeHead: (status, value) => { headers = { status, ...value }; },
        end: body => resolve({ headers, body }), error: status => resolve({ status }) }
    });
  });
  assert.equal(result.headers.status, 200);
  assert.equal(result.headers['Content-Type'], 'image/jpeg');
  assert.deepEqual(result.body, thumbnail);
});

test('a file whose title is also in the drama dictionary is asked again as an animation title', () => {
  const { linkMp4 } = require('../lib/library-view');
  const calls = [];
  const resolve = program => {
    calls.push(program.category || null);
    if (program.category === 'anime') return { classification: 'confirmed', selectedTid: 8025, candidates: [{ tid: 8025 }] };
    return { classification: 'multiple', reason: 'equal-longest-match', candidates: [{ tid: null }, { tid: 6793 }, { tid: 8025 }] };
  };
  const row = { path: '/rec/薬屋のひとりごと 第53話 白蛇仙女 BS141[2026-10-31 2300].mp4',
    name: { title: '薬屋のひとりごと', fullTitle: '薬屋のひとりごと 第53話 白蛇仙女', episode: 53, channelCode: 'BS141', startMs: 1 } };
  assert.deepEqual(linkMp4(row, { siblings: new Map(), resolve }), { tid: 8025, episode: 53, source: 'filename-anime' });
  assert.deepEqual(calls, [null, 'anime']);
  // Two animation works tied is still held: the retry only settles the drama rival.
  const tied = program => ({ classification: 'multiple', reason: 'equal-longest-match',
    candidates: program.category === 'anime' ? [{ tid: 1 }, { tid: 2 }] : [{ tid: null }, { tid: 1 }, { tid: 2 }] });
  assert.equal(linkMp4(row, { siblings: new Map(), resolve: tied }).tid, null);
});
