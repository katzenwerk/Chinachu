'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildCatalog, catalogPage } = require('../lib/library-catalog');

test('library lists registered recordings and MP4 with their dates and logos', () => {
  // Library lists registered recordings and imports by file and by storage folder.
  {
    const root = '/fixture';
    const recorded = [
      { id: 'ts-1', title: '番組A', recorded: 'recorded/anime/A.ts', end: 1000,
        channel: { id: 'channel-a', name: '放送局A', hasLogoData: true } },
      { id: 'ts-2', title: '番組B', recorded: '/fixture/archive/drama/B.m2ts', importSource: 'ts', end: 2000 },
      { id: 'ts-missing', title: '行方不明', recorded: 'recorded/Missing.ts' },
      { id: 'ts-deleted', title: '削除済み', recorded: 'recorded/Deleted.ts', deleted: true },
      { id: 'other', title: '番組C', recorded: '/fixture/archive-old/C.ts' }
    ];
    const mp4 = [
      { id: 'mp4-1', path: '/fixture/recorded/anime/A.mp4', name: { title: '番組A' }, registeredAt: 1200 },
      { id: 'mp4-2', path: '/fixture/archive/drama/season/B.mp4' }
    ];
    const matches = [{ status: 'RECORDED', recording: { recordedId: 'ts-missing' },
      fileMissing: { recordedId: 'ts-missing', checkedAt: 1 } }];
    const destinations = [
      { isDefault: true, name: 'Default', path: '/fixture/recorded' },
      { name: '保管先', path: '/fixture/archive' }
    ];
    const catalog = buildCatalog(root, destinations, recorded, mp4, matches);
    assert.deepEqual(catalogPage(catalog, {}).files.map(file => file.id), ['ts-2', 'mp4-1', 'ts-1', 'mp4-2', 'other']);
    assert.deepEqual(catalogPage(catalog, { q: 'ａｎｉｍｅ' }).files.map(file => file.kind), ['mp4', 'ts']);
    assert.deepEqual(catalogPage(catalog, { q: '放送局A', kind: 'ts' }).files.map(file => file.id), ['ts-1']);
    const ts = catalog.files.find(file => file.id === 'ts-1');
    assert.equal(ts.channelId, 'channel-a');
    assert.equal(ts.hasLogoData, true);
    assert.equal(catalog.files.find(file => file.id === 'mp4-1').thumbnailUrl, '/api/library/mp4-1/thumbnail.jpg');
    assert.ok(!JSON.stringify(catalogPage(catalog, { kind: 'ts' })).includes(root));

    const roots = catalogPage(catalog, { view: 'folders' }).folders;
    assert.deepEqual(roots.map(folder => [folder.name, folder.count]), [['Default', 2], ['保管先', 2], ['保存先未割り当て', 1]]);
    const archive = { view: 'folders', storage: roots[1].storage };
    assert.deepEqual(catalogPage(catalog, archive).folders.map(folder => [folder.folder, folder.count]), [['drama', 2]]);
    const drama = catalogPage(catalog, { ...archive, folder: 'drama' });
    assert.deepEqual(drama.files.map(file => [file.name, file.source]), [['B.m2ts', 'TS取り込み']]);
    assert.deepEqual(drama.folders.map(folder => [folder.folder, folder.count]), [['drama/season', 1]]);
    assert.deepEqual(catalogPage(catalog, { ...archive, folder: 'drama', kind: 'mp4' }).files, []);
    assert.throws(() => catalogPage(catalog, { ...archive, folder: '../recorded' }), { statusCode: 400 });
  }
  // MP4 dates prefer the filename and channel logos require a matching service.
  {
    const channels = [
      { id: 'cs-a', type: 'CS', sid: 999, channel: 'CS8', name: '架空CS', hasLogoData: true },
      { id: 'g1', type: 'GR', channel: '27', sid: 100, hasLogoData: true },
      { id: 'g2', type: 'GR', channel: '27', sid: 101, hasLogoData: true }
    ];
    const files = [
      { id: 'stamped', path: '/recorded/番組 CS999[2026-12-03 0930].mp4', name: { title: '番組' },
        createdAt: 1000, fingerprint: { mtimeMs: 2000 }, registeredAt: 3000 },
      { id: 'created', path: '/recorded/番組.mp4', createdAt: 4000, fingerprint: { mtimeMs: 5000 }, registeredAt: 6000 },
      { id: 'updated', path: '/recorded/別番組.mp4', fingerprint: { mtimeMs: 7000 }, registeredAt: 8000 },
      { id: 'unknown-date', path: '/recorded/不明.mp4', registeredAt: 9000 },
      { id: 'ambiguous', path: '/recorded/別番組 GR27[2026-12-03 0930].mp4' },
      { id: 'matched', path: '/recorded/番組 GR27[2026-12-03 0930].mp4' }
    ];
    const recordings = [{ channel: channels[1], id: 'ts', recorded: '/recorded/番組 GR27[2026-12-03 0930].ts' }];
    const catalog = buildCatalog('/', [], recordings, files, [], channels);
    const indexed = new Map(catalog.files.map(file => [file.id, file]));
    assert.equal(indexed.get('stamped').recordedAt, Date.UTC(2026, 11, 3, 0, 30));
    assert.equal(indexed.get('stamped').channelId, 'cs-a');
    assert.equal(indexed.get('stamped').hasLogoData, true);
    assert.equal(indexed.get('stamped').channel, '架空CS');
    assert.equal(indexed.get('created').recordedAt, 4000);
    assert.equal(indexed.get('updated').recordedAt, 7000);
    assert.equal(indexed.get('unknown-date').recordedAt, null);
    assert.equal(indexed.get('ambiguous').channelId, null);
    assert.equal(indexed.get('matched').channelId, 'g1');
  }
});

test('MP4 details show the exact file with its broadcast metadata', async () => {
  // MP4 details show retained broadcast metadata while keeping all media actions on the MP4.
  {
    const { buildMp4DetailModel } = await import('../next-web/services/program-detail-model.js');
    const channel = { id: 'cs-a', type: 'CS', sid: 999, name: '架空CS', hasLogoData: true };
    const start = Date.UTC(2026, 11, 3, 0, 30);
    const file = { id: 'mp4-a', path: '/rec/作品 CS999[2026-12-03 0930].mp4', durationSeconds: 1380 };
    const recorded = { id: 'ts', recorded: '/private/recorded.ts', channel, start, end: start + 1800000,
      fullTitle: '作品 第1話', description: '概要文', category: 'アニメ', flags: ['新'], deleted: true };
    const catalog = (rows, programs, matches = [], source = file) =>
      buildCatalog('/', [], rows, [source], matches, [{ ...channel, programs }]).files[0];
    const item = catalog([recorded], [{ start, detail: '番組詳細' }]);
    assert.ok(!JSON.stringify(item).includes('/private'));
    const model = buildMp4DetailModel(item);
    assert.equal(model.title, recorded.fullTitle);
    assert.equal(model.summary, '概要文');
    assert.equal(model.detail, '番組詳細');
    assert.deepEqual(model.attributes, ['アニメ', '新']);
    assert.equal(model.channel.logoUrl, null);
    assert.equal(model.channel.badge, 'MP4');
    assert.equal(model.media.thumbnailUrl, '/api/library/mp4-a/thumbnail.jpg');
    assert.equal(model.media.downloadUrl, '/api/library/mp4-a/file.mp4');
    assert.equal(model.recordingPath.copyValue, file.path);
    assert.ok(model.media.playable);
    assert.ok(!model.media.recordedId);
    // It can be maintained and its library entry removed; other recording actions never apply.
    assert.deepEqual(Object.keys(model.actions).filter(name => model.actions[name]), ['recordedMaintenance', 'removeRecord']);
    assert.equal(catalog([], [{ start: start + 15000, fullTitle: '番組表' }]).program.fullTitle, '番組表');
    assert.equal(catalog([], [], [{ key: 'cs-a|' + start + '|1800', fullTitle: '履歴' }]).program.fullTitle, '履歴');
    assert.equal(catalog([recorded], [{ start: start + 15000 }]).program, undefined);
    assert.equal(catalog([{ ...recorded, channel: { id: 'other' } }], [{ start: start + 60000 }]).program, undefined);
    const unstamped = catalog([recorded], [], [], { ...file, path: '/rec/作品.mp4', createdAt: start });
    assert.equal(unstamped.program, undefined);
    assert.match(buildMp4DetailModel(unstamped).dateTime, /^作成 /);
  }
  // Series MP4 details select the exact file before pagination even with duplicate names.
  {
    const files = Array.from({ length: 55 }, (_, i) => ({ id: 'file-' + i, kind: 'mp4', name: 'same.mp4' }));
    const catalog = { files, roots: [] };
    assert.deepEqual(catalogPage(catalog, { kind: 'mp4', id: 'file-54' }).files, [files[54]]);
    assert.equal(catalogPage(catalog, { kind: 'mp4', id: 'gone' }).total, 0);
  }
});
