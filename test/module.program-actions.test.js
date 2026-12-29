'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '..', 'next-web/services/program-actions.js')));
const names = items => items.map(item => item.action);

test('each kind of item offers its own actions', async () => {
  // A recording lists what its detail dialog offers, in group order.
  {
    const { programActionItems } = await load();
    const model = { title: '番組', phase: { key: 'recorded' }, recordingPath: { copyValue: '/rec/番組.ts' },
      media: { playable: true, downloadUrl: '/f.m2ts' },
      actions: { rule: { mode: 'edit', label: 'ルール #2' }, recordedMaintenance: { recordedId: 'r1' }, deleteRecording: { recordedId: 'r1' }, stopRecording: null } };
    const seriesContext = { seriesId: 'syobocal:1', tidConfirmed: true, manual: true, event: { key: 'e1' } };
    const items = programActionItems({ model, seriesContext });
    assert.deepEqual(names(items), ['play', 'download', 'rule', 'maintenance', 'series-view', 'series-change',
      'series-remove', 'copy-title', 'copy-path', 'search-google', 'delete']);
    assert.equal(items.find(item => item.action === 'delete').danger, true);
    assert.equal(items.find(item => item.action === 'copy-path').pcOnly, true);
    assert.equal(items.find(item => item.action === 'rule').title, 'ルール #2');
  }
  // An unlinked MP4 offers linking; a manual one also offers removal.
  {
    const { programActionItems } = await load();
    const model = { title: 'x', phase: { key: 'mp4' }, media: { playable: true, downloadUrl: '/f.mp4' }, actions: { stopRecording: null } };
    const unlinked = programActionItems({ model, mp4: { file: {}, series: null, manualGeneration: 0 } });
    assert.deepEqual(names(unlinked.filter(item => item.group === 'series')), ['series-change']);
    assert.equal(unlinked.find(item => item.action === 'series-change').label, 'シリーズに紐づけ');
    const manual = programActionItems({ model, mp4: { file: { linkSource: 'manual' }, series: { id: 's' }, manualGeneration: 3 } });
    assert.deepEqual(names(manual.filter(item => item.group === 'series')), ['series-view', 'series-change', 'series-remove']);
    assert.equal(manual.find(item => item.action === 'series-change').label, 'シリーズ・話数を修正');
    // Without the series worker only the file and the title remain.
    assert.deepEqual(names(programActionItems({ model, mp4: { file: {} } })),
      ['play', 'download', 'copy-title', 'search-google']);
  }
  // Reservation and stop items come from the same model for the menus that follow.
  {
    const { programActionItems } = await load();
    const items = programActionItems({ model: { title: 'p', phase: { key: 'program' }, media: {},
      actions: { reservation: 'reserve', rule: { mode: 'create' }, stopRecording: { requested: true } } } });
    assert.deepEqual(names(items).slice(0, 2), ['reserve', 'rule']);
    assert.equal(items[0].label, '録画予約');
    assert.equal(items[1].label, 'ルール作成');
    assert.equal(items.find(item => item.action === 'stop').disabled, true);
  }
});

test('menus decide their items from the rows and lists the screen holds', async t => {
  const start = Date.now() - 60000;
  const airing = { id: 'p1', title: '架空の番組', start, end: start + 1800000, seconds: 1800, channel: { id: 'c1' } };
  const lists = { recording: [airing], reserves: [airing, { ...airing, id: 'p2', isManualReserved: true }], rules: [] };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    return { ok: true, json: async () => lists[url.match(/^\/api\/(\w+)\.json$/)[1]] };
  });
  const { programActionItems, programMenuContext, recordingMenuContext } = await load();
  const program = async id => names(programActionItems(await programMenuContext({ id, program: { ...airing, id } })));
  // A reservation stays listed while it is recorded: recording wins, so it cannot be skipped.
  assert.ok((await program('p1')).includes('stop'));
  assert.ok(!(await program('p1')).includes('skip'));
  assert.ok((await program('p2')).includes('unreserve'));
  assert.ok((await program('p3')).includes('reserve-now'));

  const past = { key: 'c1|1000|60', recordedId: 'r1', title: '架空の番組', start: 1000, end: 61000, channel: { id: 'c1' } };
  const recording = async row => names(programActionItems(await recordingMenuContext({ ...past, ...row })));
  // A row without the file's path still offers it, playback and deletion.
  assert.deepEqual(await recording({}), ['play', 'download', 'rule', 'maintenance', 'series-view', 'series-change',
    'copy-title', 'copy-path', 'search-google', 'delete']);
  const deleted = await recording({ deletion: { reason: 'manual' }, detailSource: 'reserves2', recordingPathMissing: true });
  assert.ok(!deleted.includes('play') && !deleted.includes('delete') && deleted.includes('remove-record'));
  assert.ok(!(await recording({ deletionKind: 'file-missing' })).includes('play'));
  // Only the lists were read, each once.
  assert.deepEqual(requests.sort(), ['/api/recording.json', '/api/reserves.json', '/api/rules.json']);
});

test('search uses the linked series title, else the title without broadcast notes', async () => {
  const { programSearchTitle, programSearchUrl } = await load();
  const search = (title, shortTitle = null) => programSearchTitle({ title, shortTitle });
  assert.equal(search('架空の物語 #11 🈑', '架空の物語'), '架空の物語');
  assert.equal(search('【独占】【連日放送】架空の紀行：南の島'), '架空の紀行：南の島');
  assert.equal(search('［初］韓◆架空の恋［字］'), '架空の恋');
  assert.equal(search('架空ヒッツ▼出演者 他'), '架空ヒッツ');
  assert.equal(search('＜土曜サスペンス＞架空の事件簿（字幕版）'), '架空の事件簿');
  assert.equal(search('🅊架空刑事3 出演：誰か'), '架空刑事3');
  // A trailing 【】 often names what is searched for, and 「」 or ☆ belong to titles.
  assert.equal(search('Artist Clip【架空バンド】'), 'Artist Clip【架空バンド】');
  assert.equal(search('映画「架空☆の旅」'), '映画「架空☆の旅」');
  assert.equal(search('【告知】'), '【告知】');
  assert.equal(programSearchTitle({ title: 'x #1' }, { seriesId: 'syobocal:1', seriesTitle: '架空の作品' }), '架空の作品');
  assert.equal(programSearchTitle({ title: 'x', seriesTitle: '架空MP4作品' }), '架空MP4作品');
  assert.equal(programSearchUrl('架空 作品'), 'https://www.google.com/search?q=%E6%9E%B6%E7%A9%BA%20%E4%BD%9C%E5%93%81');
});
