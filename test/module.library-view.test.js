'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { buildLibrary, libraryPage, tsEvidence, episodeProgram, UNCLASSIFIED } = require('../lib/library-view');

const recording = (recordedId, fields = {}) => ({ recordedId, current: true, deleted: false, fileMissing: null, start: 1000,
  channel: { name: '局A' }, recordedDurationSeconds: 1440, ...fields });
const series = [{
  id: 'tid:9101', tid: 9101, title: '架空の魔法作品(2026)', firstYear: '2026', episodes: [
    { key: 'confirmed:1', number: 1, label: '第1話', displaySubtitle: '新作の第一話', confirmed: true, recordings: [recording('r1')] },
    { key: 'confirmed:2', number: 2, label: '第2話', confirmed: true, recordings: [recording('r2', { deleted: true })] },
    { key: 'virtual:dict:3', number: 3, label: '第3話', confirmed: true, recordings: [] }
  ]
}, { id: 'tid:9102', tid: 9102, title: '架空の魔法作品', episodes: [
  { key: 'confirmed:5', number: 5, label: '第5話', confirmed: true, recordings: [recording('r5', { fileMissing: { at: 1 } })] }
] }];
const mp4 = (id, file, name) => ({ id, path: file, durationSeconds: 1420, name: { base: path.basename(file, '.mp4'), folder: path.basename(path.dirname(file)), ...name } });
const resolutions = {
  '架空の魔法作品': { classification: 'multiple', heldForSafety: true, reason: 'remake-held' },
  '空想の転生作品': { classification: 'confirmed', selectedTid: 9103 },
  'ARCH×ARCH': { classification: 'confirmed', selectedTid: 9104, heldForSafety: true }
};
const resolved = [];
const works = buildLibrary({
  series,
  recordedPaths: new Map([['r1', '/rec/架空の魔法作品/架空の魔法作品 #01 GR99[2026-10-07 2330].ts']]),
  mp4Rows: [
    // Same name as the TS recording: placed with it, even though the name alone is held.
    mp4('mp4-a', '/lib/架空の魔法作品 #01 GR99[2026-10-07 2330].mp4', { title: '架空の魔法作品', episode: 1 }),
    mp4('mp4-b', '/lib/架空の魔法作品/架空の魔法作品 #04.mp4', { title: '架空の魔法作品', episode: 4 }),
    mp4('mp4-c', '/lib/空想の転生作品/空想の転生作品 #03.mp4', { title: '空想の転生作品', episode: 3 }),
    mp4('mp4-d', '/lib/AxA/ARCH×ARCH #22「因縁×の×対決」.mp4', { title: 'ARCH×ARCH', episode: 22, subTitle: '因縁×の×対決' })
  ],
  resolve: program => { resolved.push(program); return resolutions[program.title] || { classification: 'no-candidate' }; },
  getTitle: tid => ({ title: tid === 9103 ? '空想の転生作品' : 'TID' + tid, firstYear: '2021' }),
  getDictionaryEpisodes: tid => tid === 9103 ? [1, 2, 3].map(episode => ({ episode, subtitle: '副題' + episode })) : []
});

test('library groups owned files by work and episode', () => {
  // Library groups existing TS and placed MP4 by work and episode.
  {
    const fantasy = libraryPage(works, { id: 'tid:9101' }).work;
    assert.deepEqual(fantasy.episodes.map(episode => [episode.key, episode.files.map(file => file.kind + ':' + (file.recordedId || file.id))]),
      [['confirmed:1', ['ts:r1', 'mp4:mp4-a']]], 'deleted TS and episodes without files are left out by default');
    assert.equal(fantasy.episodes[0].files[1].linkSource, 'ts-sibling');
    assert.equal(libraryPage(works, { id: 'tid:9102' }).work.episodes.length, 0, 'a missing TS file is not owned');

    const reincarnation = libraryPage(works, { id: 'tid:9103' }).work;
    assert.equal(reincarnation.libraryOnly, true);
    assert.equal(reincarnation.title, '空想の転生作品');
    assert.deepEqual(reincarnation.episodes.map(episode => [episode.number, episode.subtitle, episode.files[0].linkSource]), [[3, '副題3', 'filename']]);
    assert.deepEqual(libraryPage(works, { id: 'tid:9103', filter: 'all' }).work.episodes.map(episode => episode.number), [1, 2, 3]);

    // A held or unconfirmed name is not placed. The subtitle in a name is not sent to the resolver.
    const unclassified = libraryPage(works, { id: UNCLASSIFIED }).work;
    assert.deepEqual(unclassified.episodes.flatMap(episode => episode.files.map(file => [file.id, file.linkReason])).sort(),
      [['mp4-b', 'remake-held'], ['mp4-d', 'confirmed']]);
    assert.ok(resolved.every(program => program.subTitle === ''));
  }
  // Library list shows owned works by default and the unclassified group last.
  {
    const owned = libraryPage(works, {});
    assert.deepEqual(owned.works.map(work => [work.id, work.counts.ts, work.counts.mp4]),
      [['tid:9101', 1, 1], ['tid:9103', 0, 1], [UNCLASSIFIED, 0, 2]]);
    assert.equal(owned.filter, 'owned');
    const all = libraryPage(works, { filter: 'all' });
    assert.ok(all.works.some(work => work.id === 'tid:9102'), 'all includes works without files');
    assert.deepEqual(libraryPage(works, { q: '転生' }).works.map(work => work.id), ['tid:9103']);
    assert.throws(() => libraryPage(works, { filter: 'mine' }), /表示の指定/);
    assert.throws(() => libraryPage(works, { page: '0' }), /ページ/);
  }
  // A file whose title is also in the drama dictionary is asked again as an animation title.
  {
    const { linkMp4 } = require('../lib/library-view');
    const calls = [];
    const resolve = program => {
      calls.push(program.category || null);
      if (program.category === 'anime') return { classification: 'confirmed', selectedTid: 9201, candidates: [{ tid: 9201 }] };
      return { classification: 'multiple', reason: 'equal-longest-match', candidates: [{ tid: null }, { tid: 9202 }, { tid: 9201 }] };
    };
    const row = { path: '/rec/架空の宮廷作品 第53話 白い蛇 BS99[2026-10-31 2300].mp4',
      name: { title: '架空の宮廷作品', fullTitle: '架空の宮廷作品 第53話 白い蛇', episode: 53, channelCode: 'BS99', startMs: 1 } };
    assert.deepEqual(linkMp4(row, { siblings: new Map(), resolve }), { tid: 9201, episode: 53, source: 'filename-anime' });
    assert.deepEqual(calls, [null, 'anime']);
    // Two animation works tied is still held: the retry only settles the drama rival.
    const tied = program => ({ classification: 'multiple', reason: 'equal-longest-match',
      candidates: program.category === 'anime' ? [{ tid: 1 }, { tid: 2 }] : [{ tid: null }, { tid: 1 }, { tid: 2 }] });
    assert.equal(linkMp4(row, { siblings: new Map(), resolve: tied }).tid, null);
  }
});

test('MP4s cut from one broadcast hold its episodes only when all are there', () => {
  const split = (tail, extra = {}) => ({ ...mp4('split' + tail, `/lib/空想の転生作品 #01-#03 GR99[2026-10-07 2330]_CS1(999)${tail}.mp4`,
    { title: '空想の転生作品', episode: '01-03', splitTail: `_CS1(999)${tail}` }), ...extra });
  const held = mp4Rows => {
    const work = buildLibrary({ mp4Rows, resolve: program => resolutions[program.title],
      getDictionaryEpisodes: () => [1, 2, 3, 4].map(episode => ({ episode })) }).get('tid:9103');
    return [...work.episodes.values()].filter(episode => episode.splitMp4).map(episode => episode.number);
  };
  assert.deepEqual(held([split(''), split('-1'), split('-2')]), [1, 2, 3]);
  assert.deepEqual(held([split(''), split('-1')]), []);
  assert.deepEqual(held([split(''), split('-1'), split('-2', { fileMissing: { checkedAt: 1 } })]), []);
  assert.deepEqual(held([split(''), split('-1'), split('-2', { durationSeconds: 30 })]), []);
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

test('an MP4 keeps what a TS told about it after the TS is gone', () => {
  const rows = [
    mp4('paired', '/lib/架空の魔法作品 #01 GR99[2026-10-07 2330].mp4', { title: '架空の魔法作品', episode: 1 }),
    mp4('other-airing', '/lib/作品/空想の転生作品 #03.mp4', { title: '空想の転生作品', episode: 3 })
  ];
  const input = { mp4Rows: rows, resolve: program => resolutions[program.title] || { classification: 'no-candidate' },
    getTitle: () => ({ title: '空想の転生作品' }) };
  const recorded = [{ id: 'r1', detail: '第一話の詳細' }, { id: 'r3', detail: '第三話の詳細', description: '概要' }];
  const withTs = buildLibrary({ ...input, recordedPaths: new Map([['r1', '/rec/架空の魔法作品 #01 GR99[2026-10-07 2330].ts']]),
    series: [...series, { id: 'syobocal:9103', tid: 9103, title: '空想の転生作品', episodes: [
      { key: 'confirmed:3', number: 3, label: '第3話', confirmed: true, recordings: [recording('r3')] }] }] });
  const evidence = tsEvidence(withTs, rows, recorded);
  assert.deepEqual(evidence.get('paired').placement, { tid: 9101, episode: 1 });
  // A place read from the file name can be worked out again, so it is not saved.
  assert.equal(evidence.get('other-airing').placement, undefined);
  assert.equal(evidence.get('other-airing').episodeProgram.detail, '第三話の詳細');
  for (const row of rows) Object.assign(row, evidence.get(row.id));
  assert.equal(tsEvidence(withTs, rows, recorded).size, 0);

  const place = works => Object.fromEntries([...works.values()].flatMap(work => [...work.episodes.values()].flatMap(entry =>
    entry.files.filter(file => file.kind === 'mp4').map(file => [file.id, [work.tid, entry.number, file.linkSource,
      episodeProgram(rows.find(row => row.id === file.id), work, entry)?.detail]]))));
  assert.deepEqual(place(buildLibrary(input)), { paired: [9101, 1, 'saved', '第一話の詳細'],
    'other-airing': [9103, 3, 'filename', '第三話の詳細'] });
  // Moved to another episode by hand: the details of the old one no longer apply.
  const moved = place(buildLibrary({ ...input, mp4Overrides: { paired: { seriesId: 'syobocal:9101', episode: 2 } } }));
  assert.deepEqual(moved.paired, [9101, 2, 'manual', undefined]);
});

test('the next episode is played from the best of its files', async () => {
  const { episodesAround, chooseEpisodes } = require('../lib/next-episode');
  const hour = 3600000;
  const row = (id, channel, start, fields) => ({ id, channel: { id: channel, name: channel }, start: start * hour, end: (start + 2) * hour, ...fields });
  const rows = new Map([row('one', 'A', 1), row('dropped', 'A', 5, { savedTsAnalysis: { result: { completed: true, status: 'SUSPECT', ccErrorEvents: 12 } } }),
    row('later', 'A', 9), row('soon', 'A', 7), row('other', 'B', 3), row('marathon', 'A', 2), row('special', 'A', 20), row('end', 'A', 30)].map(item => [item.id, item]));
  const held = { 1: ['one', 'marathon'], 2: ['marathon', 'dropped', 'later', 'soon', 'other'], 2.5: ['special'], 3: ['special'], 6: ['end'] };
  const works = buildLibrary({ series: [{ id: 'syobocal:9201', tid: 9201, title: '架空の続き物', episodes: Object.keys(held).map(Number).sort((a, b) => a - b).map(number => ({
    key: 'confirmed:' + number, number, label: '第' + number + '話', confirmed: true,
    recordings: held[number].map(id => recording(id, { start: rows.get(id).start, channel: rows.get(id).channel })) })) }] });
  const around = (id, gone = []) => {
    const found = episodesAround(works, 'ts', id, new Map());
    const current = { kind: 'ts', id, start: rows.get(id)?.start, channelId: rows.get(id)?.channel.id };
    return chooseEpisodes(found, current, file => rows.get(file.id), file => !gone.includes(file.id));
  };
  const next = async (id, gone) => (await around(id, gone)).next;
  // Starts with the episode, no drops, same station, soonest; a marathon that has it in the middle comes last.
  assert.deepEqual((await next('one')).files.map(file => file.id), ['soon', 'later', 'other', 'dropped', 'marathon']);
  // Only the marathon is left: from about where the episode starts.
  const inside = (await next('one', ['soon', 'later', 'other', 'dropped'])).files[0];
  assert.deepEqual([inside.id, inside.startSeconds], ['marathon', 3600]);
  // While it plays, its own episodes have their places too.
  assert.deepEqual((await around('marathon')).parts.map(part => [part.number, part.startSeconds]), [[1, 0], [2, 3600]]);
  // Drops close together are one place; a clock that was reset gives none.
  const result = rows.get('dropped').savedTsAnalysis.result;
  Object.assign(result, { ccSamples: ['0:10:00.500', '0:00:25.700', '0:00:27.000'].map(pcr => ({ pcr })),
    pcrGapSamples: [{ fromPcr: '0:00:28.000', toPcr: '0:00:30.500' }] });
  assert.deepEqual((await around('dropped')).drops, [{ start: 25.7, end: 30.5 }, { start: 600.5, end: 600.5 }]);
  result.pcrResets = 1;
  assert.deepEqual((await around('dropped')).drops, []);
  // After a marathon comes the episode after its last one, and #02.5 comes before #03.
  assert.equal((await next('marathon')).number, 2.5);
  const jump = await next('special');
  assert.deepEqual([jump.number, jump.skipped], [6, [4, 5]]);
  assert.equal(await next('end'), null);
  // Nothing follows: the last episode, a reservation, or neither.
  const after = (last, reservations) => episodesAround(new Map([...works].map(([key, work]) => [key, { ...work, lastEpisode: last }])), 'ts', 'end', new Map(),
    () => ({ episodes: [{ number: 7, confirmed: true, reservations }] })).following;
  assert.deepEqual(after(6, []), { last: true });
  assert.deepEqual(after(null, [{ start: 1, end: 2 }]), { number: null });
  assert.deepEqual(after(null, [{ start: 1, end: Infinity }]), { number: null, reserved: { number: 7, start: 1 } });
  assert.equal(await next('unknown'), null);
});
