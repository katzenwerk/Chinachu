'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '..', 'next-web/services/program-actions.js')));
const names = items => items.map(item => item.action);

test('a recording lists what its detail dialog offers, in group order', async () => {
  const { programActionItems } = await load();
  const model = { title: '番組', phase: { key: 'recorded' },
    media: { playable: true, downloadUrl: '/f.m2ts' },
    actions: { rule: { mode: 'edit', label: 'ルール #2' }, recordedMaintenance: { recordedId: 'r1' }, deleteRecording: { recordedId: 'r1' }, stopRecording: null } };
  const seriesContext = { seriesId: 'syobocal:1', tidConfirmed: true, manual: true, event: { key: 'e1' } };
  const items = programActionItems({ model, seriesContext });
  assert.deepEqual(names(items), ['play', 'download', 'rule', 'maintenance', 'series-view', 'series-change',
    'series-episode', 'series-remove', 'copy-title', 'search-google', 'search-wikipedia', 'delete']);
  assert.equal(items.find(item => item.action === 'delete').danger, true);
  assert.equal(items.find(item => item.action === 'rule').title, 'ルール #2');
});

test('an unlinked MP4 offers linking; a manual one also offers removal', async () => {
  const { programActionItems } = await load();
  const model = { title: 'x', phase: { key: 'mp4' }, media: { playable: true, downloadUrl: '/f.mp4' }, actions: { stopRecording: null } };
  const unlinked = programActionItems({ model, mp4: { file: {}, series: null, manualGeneration: 0 } });
  assert.deepEqual(names(unlinked.filter(item => item.group === 'series')), ['series-change']);
  assert.equal(unlinked.find(item => item.action === 'series-change').label, 'シリーズに紐づけ');
  const manual = programActionItems({ model, mp4: { file: { linkSource: 'manual' }, series: { id: 's' }, manualGeneration: 3 } });
  assert.deepEqual(names(manual.filter(item => item.group === 'series')), ['series-view', 'series-change', 'series-episode', 'series-remove']);
  // Without the series worker only the file and the title remain.
  assert.deepEqual(names(programActionItems({ model, mp4: { file: {} } })),
    ['play', 'download', 'copy-title', 'search-google', 'search-wikipedia']);
});

test('reservation and stop items come from the same model for the menus that follow', async () => {
  const { programActionItems } = await load();
  const items = programActionItems({ model: { title: 'p', phase: { key: 'program' }, media: {},
    actions: { reservation: 'reserve', rule: { mode: 'create' }, stopRecording: { requested: true } } } });
  assert.deepEqual(names(items).slice(0, 2), ['reserve', 'rule']);
  assert.equal(items[0].label, '録画予約');
  assert.equal(items[1].label, 'ルール作成');
  assert.equal(items.find(item => item.action === 'stop').disabled, true);
});
