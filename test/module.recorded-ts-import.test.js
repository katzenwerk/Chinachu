'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const childProcess = require('node:child_process');
const { Writable } = require('node:stream');
const { finished } = require('node:stream/promises');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const { TsCrc32 } = createRequire(require.resolve('mirakurun'))('@chinachu/aribts');
const { extractTs, registerTs, registerTsBatch } = require('../lib/recorded-ts-import');
const resolver = require('../lib/match-detail-resolver');
const matching = require('../app-matching');
const store = require('../lib/reservation-store');
const history = require('../lib/recording-history-csv');
const bitrate = require('../lib/bitrate-stats');
const { createSeriesService } = require('../lib/series-service');
const { createSeriesManualStore } = require('../lib/series-manual-store');
const { candidates } = require('../lib/recorded-series-name');
const { createMaintenance } = require('../lib/recorded-maintenance');
const { scanFolder } = require('../lib/recorded-ts-folder-import');

const start = Date.UTC(2024, 1, 2, 0);
const nowMs = Date.UTC(2026, 11, 5);
const channelId = 'f0dp';
const key = channelId + '|' + start + '|1800';

function section(id, syntax, payload) {
  const length = payload.length + 4;
  const body = Buffer.from([id, (syntax ? 0xb0 : 0x30) | (length >> 8), length & 255, ...payload]);
  return Buffer.concat([body, TsCrc32.calcToBuffer(body)]);
}

function siPacket(pid, cc, data) {
  const packet = Buffer.alloc(188, 0xff);
  packet.set([0x47, 0x40 | pid >> 8, pid & 255, 0x10 | cc, 0]);
  packet.set(data, 5);
  return packet;
}

function jstTime(ms) {
  const date = new Date(ms + 9 * 60 * 60 * 1000);
  const mjd = Math.floor(date.getTime() / 86400000) + 40587;
  const bcd = value => (Math.floor(value / 10) << 4) | value % 10;
  return [mjd >> 8, mjd & 255, bcd(date.getUTCHours()), bcd(date.getUTCMinutes()), bcd(date.getUTCSeconds())];
}

function testTransport({ conflicting = false, noClock = false, clockOffset = 0, programStart = start } = {}) {
  const nid = 7, tsid = 0x7100, sid = 333, pmtPid = 0x040f, pcrPid = 0x0100;
  const sidBytes = [sid >> 8, sid & 255], tsidBytes = [tsid >> 8, tsid & 255];
  const pat = section(0, true, [...tsidBytes, 0xc1, 0, 0, ...sidBytes, 0xe0 | (pmtPid >> 8), pmtPid & 255]);
  const pmt = section(2, true, [...sidBytes, 0xc1, 0, 0, 0xe0 | (pcrPid >> 8), pcrPid & 255, 0xf0, 0, 2, 0xe1, 1, 0xf0, 0]);
  const name = [0x0e, ...Buffer.from('Fixture channel')];
  const service = [0x48, name.length + 3, 1, 0, name.length, ...name];
  const sdt = section(0x42, true, [...tsidBytes, 0xc1, 0, 0, 0, nid, 0xff, ...sidBytes, 0xff, 0x80, service.length, ...service]);
  const title = [0x0e, ...Buffer.from('Fixture series #7')];
  const text = [0x0e, ...Buffer.from('Fixture episode')];
  const short = [0x4d, 5 + title.length + text.length, 0x6a, 0x70, 0x6e, title.length, ...title, text.length, ...text];
  const event = id => [0, id, ...jstTime(programStart), 0, 0x30, 0, 0x80, short.length, ...short];
  const eit = section(0x4e, true, [...sidBytes, 0xc1, 0, 0, ...tsidBytes, 0, nid, 0, 0x4e,
    ...event(25), ...(conflicting ? event(26) : [])]);
  const packets = [siPacket(0, 0, pat), siPacket(pmtPid, 0, pmt), siPacket(0x11, 0, sdt), siPacket(0x12, 0, eit)];
  for (let tick = 0; tick <= 4; tick++) {
    const pcr = Buffer.alloc(188, 0xff);
    const base = tick * 90000;
    pcr.set([0x47, pcrPid >> 8, pcrPid & 255, 0x20, 183, 0x10, base >>> 25, base >>> 17 & 255,
      base >>> 9 & 255, base >>> 1 & 255, (base & 1) << 7 | 0x7e, 0]);
    packets.push(pcr);
    if (!noClock) packets.push(siPacket(0x14, tick, section(0x73, false, [...jstTime(programStart + (clockOffset + tick) * 1000), 0xf0, 0])));
  }
  return Buffer.concat(packets);
}

function fixture(t, bytes = testTransport()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-ts-import-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = name => path.join(root, 'data', name + '.json');
  const dir = path.join(root, 'recorded');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(root, 'data'));
  const input = path.join(dir, 'input.ts');
  fs.writeFileSync(input, bytes);
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ recordedDir: dir, epgTitleHalfWidthEnabled: true }));
  const write = (name, value) => fs.writeFileSync(data(name), JSON.stringify(value));
  for (const name of ['recorded', 'match', 'recording', 'reserves', 'reserves2']) write(name, []);
  write('schedule', [{ id: channelId, nid: 7, sid: 333, type: 'CS', channel: 'CS16' }]);
  return { root, input, data, write, read: name => store.readArray(data(name)) };
}

async function get(f, route, id, type, headers = {}) {
  const body = [];
  let status;
  const response = new Writable({ write(bytes, _encoding, next) { body.push(bytes); next(); } });
  response.head = code => { status = code; };
  response.error = code => { status = code; response.end(); };
  response.setHeader = () => {};
  const script = fs.readFileSync(path.join(__dirname, '..', 'api', 'script-' + route + '.vm.js'), 'utf8');
  vm.runInNewContext(script, {
    fs, path, config: {}, response, request: { method: 'GET', type, headers, query: {}, param: { id } },
    define: { MATCH_DATA_FILE: f.data('match'), RESERVES2_DATA_FILE: f.data('reserves2') },
    data: { recorded: f.read('recorded'), status: { feature: { filer: true, streamer: true } } },
    matchDetailResolver: resolver, util: { log() {} },
    child_process: { execFile(command, args, callback) {
      // The transport fixture contains SI and PCR. The raw playback route
      // uses these probe values before piping the real fixture file.
      assert.equal(command, 'ffprobe');
      assert.equal(args.at(-1), f.input);
      callback(null, JSON.stringify({ format: { duration: 4, size: fs.statSync(f.input).size, bit_rate: 90000 } }));
    } }
  });
  await finished(response);
  return { status, body: Buffer.concat(body) };
}

test('extracts one TS programme and registers it for listing, detail, playback and series', async t => {
  const f = fixture(t);
  const receipt = await extractTs(f.root, f.input);
  assert.equal(receipt.status, 'ready');
  assert.equal(resolver.makeCanonicalKey(receipt.program), key);
  assert.equal(receipt.program.episode, 7);
  assert.equal(receipt.program.channel.tsid, 0x7100);
  assert.deepEqual(f.read('recorded'), []);
  assert.deepEqual(f.read('match'), []);

  const added = await registerTs(f.root, JSON.parse(JSON.stringify(receipt)));
  assert.equal(added.status, 'registered');
  const [row] = f.read('recorded');
  const [match] = f.read('match');
  assert.equal(row.programId, receipt.program.id);
  assert.notEqual(row.id, row.programId);
  assert.equal(row.importSource, 'ts');
  assert.equal(resolver.resolveRecordedProgram(row.programId, [match], { recorded: [row] }).program, null);
  for (const field of ['tuner', 'mirakurunDrop', 'operatorRecordingStart', 'operatorRecordingEnd', 'ruleUid']) {
    assert.equal(Object.hasOwn(row, field), false);
  }
  assert.equal(match.recording.recordedId, row.id);
  assert.equal(match.importSource, 'ts');
  assert.equal(match.status, 'RECORDED_UNTRACKED');
  for (const name of ['recording', 'reserves', 'reserves2']) assert.deepEqual(f.read(name), []);
  assert.equal(resolver.buildPage([match], resolver.createDetailResolver({ recorded: [row] }), { results: 'recorded' }).total, 1);

  assert.equal(JSON.parse((await get(f, 'recorded', row.id, 'json')).body)[0].id, row.id);
  const detail = await get(f, 'recorded-program', row.id, 'json');
  assert.equal(detail.status, 200);
  assert.equal(JSON.parse(detail.body)._recordedSource, 'recorded');
  for (const route of ['recorded-program-file', 'recorded-program-watch']) {
    const result = await get(f, route, row.id, 'm2ts', { range: 'bytes=0-375' });
    assert.equal(result.status, 206);
    assert.deepEqual(result.body, fs.readFileSync(f.input).subarray(0, 376));
  }

  const dictionaryPath = path.join(f.root, 'dictionary.sqlite');
  const dictionary = new DatabaseSync(dictionaryPath);
  dictionary.exec(`
    CREATE TABLE titles(tid INTEGER PRIMARY KEY,title TEXT,lookup_key TEXT,short_title TEXT,first_year TEXT,first_month TEXT);
    CREATE TABLE aliases(tid INTEGER,lookup_key TEXT);
    CREATE TABLE episodes(tid INTEGER,episode INTEGER,subtitle TEXT,lookup_key TEXT);
    CREATE TABLE dictionary_meta(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO titles VALUES (1,'Fixture series','fixtureseries',NULL,NULL,NULL);
    INSERT INTO episodes VALUES (1,7,'Dictionary subtitle','dictionarysubtitle');
    INSERT INTO dictionary_meta VALUES ('published','{"generation":"test","source":"syobocal-official-titlelookup"}');
  `);
  dictionary.close();
  const manualPath = path.join(f.root, 'manual.json');
  const manual = createSeriesManualStore({ path: manualPath });
  manual.set(key, { tid: 1, episode: 7 });
  const series = createSeriesService({ dictionaryPath, manualPath, thumbnailDir: path.join(f.root, 'thumbnails'),
    ledgerPaths: Object.fromEntries(['recorded', 'match', 'reserves'].map(name => [name, f.data(name)])) });
  try {
    const items = series.getSnapshot().series;
    assert.equal(items.length, 1);
    assert.equal(items[0].episodes[0].dictionarySubtitle, 'Dictionary subtitle');
    assert.equal(candidates(items[0])[0].id, row.id);
  } finally { series.close(); }

  assert.deepEqual(await registerTs(f.root, receipt), { status: 'skipped', id: row.id });
  const alias = path.join(path.dirname(f.input), 'alias.ts');
  fs.linkSync(f.input, alias);
  const sameProgram = await registerTs(f.root, await extractTs(f.root, alias));
  assert.equal(sameProgram.status, 'held');
  assert.match(sameProgram.reason, /同じ番組の別の録画ファイル/);
  assert.deepEqual(f.read('recorded'), [row]);
  assert.deepEqual(f.read('match'), [match]);
  assert.deepEqual(fs.readFileSync(f.input), testTransport());
});

test('holds ambiguous and changed TS files', async t => {
  for (const bytes of [testTransport({ conflicting: true }), testTransport({ noClock: true })]) {
    const f = fixture(t, bytes);
    assert.equal((await extractTs(f.root, f.input)).status, 'held');
    assert.deepEqual(f.read('recorded'), []);
  }
  const f = fixture(t);
  const receipt = await extractTs(f.root, f.input);
  fs.appendFileSync(f.input, 'changed fixture');
  assert.equal((await registerTs(f.root, receipt)).status, 'held');
  assert.deepEqual(f.read('recorded'), []);
});

test('uses the 32 MiB head first and confirms a long file with one additional window', async t => {
  const head = testTransport();
  const size = 32 * 1024 * 1024;
  const padding = Buffer.alloc(Math.ceil(size / 188) * 188);
  for (let offset = 0; offset < padding.length; offset += 188) padding.set([0x47, 0x1f, 0xff, 0x10], offset);
  const f = fixture(t, Buffer.concat([head, padding, testTransport({ clockOffset: 30 })]));
  const original = fs.readSync;
  const ranges = [];
  const read = t.mock.method(fs, 'readSync', (fd, destination, offset, length, position) => {
    if (Number.isInteger(position)) ranges.push([position, length]);
    return original(fd, destination, offset, length, position);
  });
  try {
    assert.equal((await extractTs(f.root, f.input)).status, 'ready');
    assert.deepEqual(ranges, [[0, size], [size, fs.statSync(f.input).size - size]]);
  } finally { read.mock.restore(); }
});

test('retries only the missing MATCH write and retains old imports on regular update and cleanup', async t => {
  const f = fixture(t);
  const receipt = await extractTs(f.root, f.input);
  const write = store.writeArrayAtomic;
  const failingWrite = t.mock.method(store, 'writeArrayAtomic', (filename, value) => {
    if (filename === f.data('match')) throw new Error('injected MATCH write failure');
    write(filename, value);
  });
  const first = await registerTs(f.root, receipt);
  failingWrite.mock.restore();
  assert.equal(first.status, 'match-pending');
  const [row] = f.read('recorded');
  assert.equal(row.id, first.id);
  assert.deepEqual(f.read('match'), []);

  const writes = t.mock.method(store, 'writeArrayAtomic');
  assert.equal((await registerTs(f.root, receipt)).status, 'match-repaired');
  assert.deepEqual(writes.mock.calls.map(call => call.arguments[0]), [f.data('match')]);
  writes.mock.restore();
  assert.deepEqual(f.read('recorded'), [row]);
  const ordinary = { ...row, id: 'ordinary', importSource: undefined };
  const cleanup = matching.cleanupRecordedHistory([row, ordinary], 14, nowMs);
  assert.deepEqual(cleanup.kept, [row]);
  assert.deepEqual(cleanup.removed, [ordinary]);
  f.write('recorded', cleanup.kept);
  const options = { oldMatchPath: f.data('match'), output: f.data('match'), recordedPath: f.data('recorded'),
    recordingPath: f.data('recording'), reserves2Path: f.data('reserves2'), nowMs, keepDays: 14, readDays: 7 };
  matching.writeMatchLedgerLocked(options);
  assert.equal(f.read('match')[0].recording.recordedId, row.id);
  f.write('match', []);
  matching.writeMatchLedgerLocked(options);
  assert.equal(f.read('match')[0].recording.recordedId, row.id);
  assert.equal(f.read('match')[0].importSource, 'ts');
});

test('keeps existing outcomes and distinguishes same-file, different-file, and missing-path registrations', async t => {
  const f = fixture(t);
  const receipt = await extractTs(f.root, f.input);
  const p = receipt.program;
  for (const status of ['MISSED', 'SKIPPED_ONLY', 'RECORDED']) {
    const result = matching.buildMatchItem(status, key, null, p, false);
    f.write('match', [result]);
    assert.equal((await registerTs(f.root, receipt)).status, 'held');
    assert.deepEqual(f.read('recorded'), []);
    assert.deepEqual(f.read('match'), [JSON.parse(JSON.stringify(result))]);
  }
  f.write('match', []);
  for (const [name, row] of [['reserves', p], ['reserves2', { key }]]) {
    f.write(name, [row]);
    assert.match((await registerTs(f.root, receipt)).reason, /同じ番組の予約または予約履歴/);
    f.write(name, []);
  }
  const other = path.join(path.dirname(f.input), 'other.ts');
  const current = { ...p, id: 'existing', recorded: other };
  let repairQueries = 0;
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (filename, ...args) => {
    if (filename === other) repairQueries++;
    return stat(filename, ...args);
  });
  f.write('recorded', [current]);
  assert.equal((await registerTs(f.root, receipt)).status, 'repair-candidate');
  assert.equal(repairQueries, 1);
  fs.writeFileSync(other, testTransport());
  assert.equal((await registerTs(f.root, receipt)).status, 'held');
  assert.equal(repairQueries, 2);
  f.write('recorded', [{ ...current, recorded: './recorded/input.ts' }]);
  assert.deepEqual(await registerTs(f.root, receipt), { status: 'skipped', id: current.id });
  assert.equal(repairQueries, 2);
});

test('rechecks the latest MATCH and the source after extraction while holding the ledger locks', async t => {
  const f = fixture(t);
  const receipt = await extractTs(f.root, f.input);
  const before = store.withLock;
  const outcome = matching.buildMatchItem('MISSED', key, null, receipt.program, false);
  let changeFile = false;
  const lock = t.mock.method(store, 'withLock', (filename, callback, options) => {
    return before(filename, () => {
      if (filename === f.data('match')) {
        if (changeFile) fs.appendFileSync(f.input, 'changed after preflight');
        else f.write('match', [outcome]);
      }
      return callback();
    }, options);
  });
  try {
    assert.equal((await registerTs(f.root, receipt)).status, 'held');
    assert.deepEqual(f.read('recorded'), []);
    assert.equal(f.read('match')[0].status, 'MISSED');
    changeFile = true;
    f.write('match', []);
    await assert.rejects(registerTs(f.root, receipt), /録画ファイル・録画先が確認後に変わりました/);
    assert.deepEqual(f.read('recorded'), []);
    assert.deepEqual(f.read('match'), []);
  } finally { lock.mock.restore(); }
});

test('batch registers non-conflicting files once, skips hardlinks and retries missing MATCH without writing recorded', async t => {
  const f = fixture(t);
  const make = (name, hours) => {
    const filename = path.resolve(path.dirname(f.input), name);
    fs.writeFileSync(filename, testTransport({ programStart: start + hours * 3600000 }));
    return filename;
  };
  const alias = path.resolve(path.dirname(f.input), 'hardlink.ts');
  fs.linkSync(f.input, alias);
  const files = [f.input, alias, make('conflict-a.ts', 1), make('conflict-b.ts', 1), make('valid.ts', 2),
    make('missed.ts', 3), make('skipped.ts', 4)];
  const receipts = [];
  for (const filename of files) receipts.push(await extractTs(f.root, filename));
  const outcomes = ['MISSED', 'SKIPPED_ONLY'].map((status, index) => {
    const program = receipts[5 + index].program;
    return matching.buildMatchItem(status, resolver.makeCanonicalKey(program), null, program, false);
  });
  f.write('match', outcomes);
  let failSave = true;
  const write = store.writeArrayAtomic;
  const saved = t.mock.method(store, 'writeArrayAtomic', (filename, rows) => {
    assert.equal(filename, f.data('recorded'));
    if (failSave) throw new Error('test write failure');
    return write(filename, rows);
  });
  const open = fs.openSync;
  const tsReads = t.mock.method(fs, 'openSync', (filename, ...args) => {
    assert.ok(!files.includes(filename), 'registration never reads the TS');
    return open(filename, ...args);
  });
  try {
    const failed = await registerTsBatch(f.root, receipts);
    assert.deepEqual(failed.results.map(row => row.status), ['failed', 'failed', 'held', 'held', 'failed', 'held', 'held']);
    assert.ok(failed.results.every(row => !row.matchPending && !row.recorded));
    assert.deepEqual(f.read('recorded'), []);
    failSave = false;
    const savedBatch = await registerTsBatch(f.root, receipts);
    assert.deepEqual(savedBatch.results.map(row => row.status), ['registered', 'skipped', 'held', 'held', 'registered', 'held', 'held']);
    assert.equal(savedBatch.results[1].id, savedBatch.results[0].id);
    const ids = f.read('recorded').map(row => row.id);
    assert.deepEqual(ids, [savedBatch.results[0].id, savedBatch.results[4].id]);
    const retry = await registerTsBatch(f.root, [receipts[0], receipts[1], receipts[4]]);
    assert.deepEqual(retry.results.map(row => [row.status, row.id, row.matchPending]),
      [ids[0], ...ids].map(id => ['skipped', id, true]));
    const program = receipts[6].program;
    const conflicting = await registerTsBatch(f.root, [receipts[0], { ...receipts[1], program }]);
    assert.deepEqual(conflicting.results.map(row => row.status), ['held', 'held']);
    assert.ok(conflicting.results.every(row => /同じファイルに異なる番組キー/.test(row.reason)));
    assert.deepEqual(f.read('recorded').map(row => row.id), ids);
    assert.equal(saved.mock.callCount(), 2);
    assert.deepEqual(f.read('match'), JSON.parse(JSON.stringify(outcomes)));
  } finally {
    saved.mock.restore();
    tsReads.mock.restore();
  }
});

test('batch rechecks source, mount and competing ledger paths after preflight', async t => {
  const f = fixture(t);
  const other = path.resolve(path.dirname(f.input), 'valid.ts');
  const alias = path.resolve(path.dirname(f.input), 'new-ledger-link.ts');
  fs.linkSync(f.input, alias);
  fs.writeFileSync(other, testTransport({ programStart: start + 3600000 }));
  const first = await extractTs(f.root, f.input);
  const second = await extractTs(f.root, other);
  const fileStat = fs.statSync;
  const realpath = fs.realpathSync;
  const readArray = store.readArray;
  const lock = store.withLock;
  let sharedLocks = 0;
  t.mock.method(store, 'withLock', (filename, callback, options) => lock(filename, () => {
    if (path.dirname(filename) !== path.dirname(f.data('recording'))) return callback();
    sharedLocks++;
    try { return callback(); }
    finally { sharedLocks--; }
  }, options));
  t.mock.method(fs, 'statSync', (filename, ...args) => {
    assert.notEqual(filename, alias, 'an unrelated alias must not be probed');
    return fileStat(filename, ...args);
  });
  t.mock.method(fs, 'realpathSync', (filename, ...args) => {
    assert.equal(sharedLocks, 0, 'directory resolution must finish before taking shared locks');
    return realpath(filename, ...args);
  });
  t.mock.method(store, 'readArray', filename => {
    if (sharedLocks) assert.equal(filename, f.data('recording'), 'only the active recordings are read after approval');
    return readArray(filename);
  });
  const batch = await registerTsBatch(f.root, [first, second], { beforeCommit() {
    f.write('recorded', [{ id: 'normal', recorded: './recorded/input.ts' }]);
    return true;
  } });
  assert.ok(batch.results.every(row => row.status === 'held' && /台帳が確認後に変わりました/.test(row.reason)));
  assert.deepEqual(f.read('recorded').map(row => row.id), ['normal']);
  const retry = await registerTsBatch(f.root, [first, second]);
  assert.equal(retry.results[0].status, 'skipped');
  assert.equal(retry.results[1].status, 'registered');
  assert.deepEqual(f.read('recorded').map(row => row.id), ['normal', retry.results[1].id]);

  for (const active of [
    { ...second.program, recorded: path.join(path.dirname(f.input), 'active.ts') },
    { id: 'active', recorded: second.path },
    { id: 'active', _operatorFilenameFinalTarget: second.path }
  ]) {
    const blocked = await registerTsBatch(f.root, [second], { beforeCommit() {
      f.write('recording', [active]);
      return true;
    } });
    assert.match(blocked.results[0].reason, /録画中の番組またはファイルと競合/);
  }
  f.write('recording', []);

  const changed = await registerTsBatch(f.root, [first], { beforeCommit() {
    const replacement = first.path + '.new';
    fs.copyFileSync(first.path, replacement);
    fs.renameSync(replacement, first.path);
    return true;
  } });
  assert.match(changed.results[0].reason, /録画ファイル・録画先が確認後に変わりました/);

  const read = fs.readFileSync;
  const mount = await registerTsBatch(f.root, [second], { beforeCommit() {
    t.mock.method(fs, 'readFileSync', (filename, ...args) => {
      const contents = read(filename, ...args);
      return filename === '/proc/self/mountinfo' ? contents + '\n' : contents;
    });
    return true;
  } });
  assert.equal(mount.results[0].status, 'held');
  assert.equal(f.read('recorded').length, 2);
});

test('batch checks aliases of active paths and permits unrelated recorded paths', async t => {
  for (const [ledger, field, initialPath] of [
    ['recorded', 'recorded', 'file'], ['recorded', 'recorded', 'missing'],
    ['recording', '_operatorFilenameFinalTarget', 'symlink']
  ]) {
    const f = fixture(t);
    const dir = path.join(f.root, 'former-path');
    fs.mkdirSync(dir);
    const alias = path.join(dir, 'old-name.ts');
    const changed = initialPath === 'symlink' ? path.join(f.root, 'link-target.ts') : alias;
    if (initialPath !== 'missing') fs.writeFileSync(changed, 'original file');
    if (initialPath === 'symlink') fs.symlinkSync(changed, alias);
    const otherStart = start - 3600000;
    const rows = [{ id: 'original-id', [field]: alias, start: otherStart, end: otherStart + 1800000,
      seconds: 1800, channel: { id: channelId } }];
    f.write(ledger, rows);
    const receipt = await extractTs(f.root, f.input);
    const result = await registerTsBatch(f.root, [receipt], { beforeCommit() {
      fs.symlinkSync(f.input, changed + '.next');
      fs.renameSync(changed + '.next', changed);
      return true;
    } });
    if (ledger === 'recording') {
      assert.equal(result.results[0].status, 'held');
      assert.match(result.results[0].reason, /録画中の番組またはファイルと競合/);
      assert.deepEqual(f.read(ledger), rows);
      assert.deepEqual(f.read('recorded'), []);
    } else {
      assert.equal(result.results[0].status, 'registered');
      assert.deepEqual(f.read('recorded').map(row => row.id), ['original-id', result.results[0].id]);
    }
    assert.deepEqual(f.read('match'), []);
    const retry = await registerTsBatch(f.root, [receipt]);
    assert.equal(retry.results[0].status, ledger === 'recorded' ? 'skipped' : 'held');
  }
});

test('registers 16 TS files with one save and zero filesystem queries to 4,000 unrelated recorded paths', async t => {
  const f = fixture(t);
  const archive = path.join(f.root, 'archive');
  const group = path.dirname(f.input);
  const files = [f.input];
  for (let i = 1; i < 16; i++) {
    const filename = path.join(group, 'candidate-' + i + '.ts');
    fs.writeFileSync(filename, testTransport({ programStart: start + i * 3600000 }));
    files.push(filename);
  }
  fs.mkdirSync(archive);
  const unrelatedAlias = path.join(archive, path.basename(f.input));
  fs.linkSync(f.input, unrelatedAlias);
  const rows = Array.from({ length: 4000 }, (_, i) => {
    const previousStart = start - (i + 1) * 3600000;
    return { id: 'older-' + i, channel: { id: channelId }, start: previousStart, end: previousStart + 1800000,
      seconds: 1800, recorded: i === 0 ? unrelatedAlias : path.join(archive, 'older-' + i + '.ts') };
  });
  f.write('recorded', rows);
  const receipts = [];
  for (const filename of files) receipts.push(await extractTs(f.root, filename));

  let unrelatedQueries = 0;
  let candidateQueries = 0;
  for (const [api, methods] of [
    [fs, ['statSync', 'lstatSync', 'realpathSync', 'accessSync', 'openSync', 'readdirSync',
      'stat', 'lstat', 'realpath', 'access', 'open', 'readdir']],
    [fs.promises, ['stat', 'lstat', 'realpath', 'access', 'open', 'readdir']]
  ]) {
    for (const method of methods) {
      const original = api[method];
      t.mock.method(api, method, (filename, ...args) => {
        if (typeof filename === 'string' && (filename === archive || filename.startsWith(archive + path.sep))) unrelatedQueries++;
        if (files.includes(filename)) candidateQueries++;
        return original.call(api, filename, ...args);
      });
    }
  }
  const write = t.mock.method(store, 'writeArrayAtomic');
  const batch = await registerTsBatch(f.root, receipts);
  assert.deepEqual(batch.results.map(row => row.status), Array(16).fill('registered'));
  assert.ok(candidateQueries > 0);
  assert.equal(unrelatedQueries, 0);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(write.mock.calls[0].arguments[0], f.data('recorded'));
  const saved = f.read('recorded');
  assert.deepEqual(saved.slice(0, 4000), rows);
  assert.deepEqual(saved.slice(4000).map(row => row.recorded), files);
});

test('isolates imported rows from rule, outcome, bitrate and CSV statistics', async t => {
  const f = fixture(t);
  const receipt = await extractTs(f.root, f.input);
  await registerTs(f.root, receipt);
  const [imported] = f.read('recorded');
  const [asset] = f.read('match');
  const details = resolver.createDetailResolver({ recorded: [imported] });
  assert.equal(resolver.buildRuleRecordingCounts([{ ...asset, ruleUid: 'legacy-rule' }], details).total, 0);
  assert.equal(resolver.buildSummary([{ ...asset, status: 'RECORDED' }], details).counts.recorded, 0);
  assert.equal(bitrate.isEligibleRecording({ ...imported, operatorRecordingStart: start,
    operatorRecordingEnd: imported.end }, 1800), false);
  assert.deepEqual(history.buildRows({ recordedList: [imported], matchList: [asset] }, 0), []);
  assert.equal(history.completedRecordingEntry(imported, nowMs), null);
  const lock = t.mock.method(store, 'withLockAsync', () => assert.fail('CSV refresh must not acquire a lock for imported files'));
  await history.refreshAnalysis(f.root, { recordingResultCsvEnabled: true }, imported);
  lock.mock.restore();

  const reserve = { ...receipt.program, ruleUid: 'rule' };
  const normal = { ...reserve, id: 'normal', recorded: 'lost-normal.ts', operatorAbort: true };
  const failure = matching.buildMatchItem('RECORDED', key, normal, reserve, true);
  const missed = matching.buildMatchItem('MISSED', key, null, reserve, false);
  for (const matchList of [[asset, failure], [failure, asset]]) {
    for (const recordedList of [[imported, normal], [normal, imported]]) {
      const result = history.buildRows({ recordedList, matchList, reserves2List: [reserve], nowMs }, 0);
      assert.deepEqual(result.map(item => item.row.result), ['録画失敗']);
    }
  }
  for (const matchList of [[asset, missed], [missed, asset]]) {
    const result = history.buildRows({ recordedList: [imported], matchList, reserves2List: [reserve], nowMs }, 0);
    assert.deepEqual(result.map(item => item.row.result), ['録画漏れ']);
    for (const status of ['MISSED', 'SKIPPED_ONLY']) {
      const ordinaryMatch = { ...missed, status };
      const next = matching.buildMatchLedger({ oldResults: [ordinaryMatch], recordedList: [imported],
        recordedReadOk: true, nowMs: imported.end + 60_000 }).results;
      assert.deepEqual(next.map(item => [item.status, item.importSource]), [[status, undefined]]);
    }
  }
});

function operatorFixture(t, f) {
  const repository = path.join(__dirname, '..');
  if (!fs.existsSync(path.join(f.root, 'lib'))) fs.symlinkSync(path.join(repository, 'lib'), path.join(f.root, 'lib'));
  const code = fs.readFileSync(path.join(repository, 'app-operator.js'), 'utf8');
  const section = (first, next) => code.slice(code.indexOf(first), code.indexOf(next, code.indexOf(first)));
  const wakeups = [];
  const probes = [];
  let now = Date.now();
  const context = vm.createContext({
    Date: class extends Date { static now() { return now; } },
    fs, shutdownStarted: false, durationProbeQueue: [], activeDurationProbes: new Set(), activeDurationProbeJobs: new Map(),
    pendingRecordedLedgerWrites: 0, matchLedgerProcess: null, matchLedgerUpdateReason: '', matchLedgerPendingAt: 0,
    matchLedgerReadyAt: 0, matchLedgerProbesRemaining: null, scheduler: null, lastAutomaticPostProcessing: 'ts',
    autoTsAnalysisEnabled: false, delay: 0,
    isFolderOrganizing: () => false, operatorLog() {}, postProcessingDelay: () => context.delay,
    recordedThumbnailGenerator: { getState: () => ({ pending: 0, active: null }), resume() {} },
    wakePostProcessing: delay => wakeups.push(delay || 0),
    startDurationProbe(job) {
      probes.push(job.importId || job.filePath);
      job.onStart?.();
      if (job.importId && context.failNextImportProbe) {
        context.failNextImportProbe = false;
        return job.callback(null, job.queuedAt, 'probe-failed');
      }
      return job.callback(1500, job.queuedAt);
    },
    queueRecordedLedgerUpdate(_reason, update, afterSave) {
      const next = store.updateArrayAtomic(f.data('recorded'), update);
      if (next) afterSave();
      return Promise.resolve(Boolean(next));
    },
    scheduleMatchLedgerUpdate() { assert.fail('Imported probes should not schedule an extra MATCH rebuild.'); }
  });
  const fork = childProcess.fork;
  t.mock.method(childProcess, 'fork', (...args) => {
    const child = fork(...args);
    const send = child.send;
    child.send = function (message, ...rest) {
      if (message.action) context.onWorkerAction?.(message);
      return send.call(this, message, ...rest);
    };
    child.on('message', message => {
      if (message.phase === 'commit') context.beforeApproval?.();
    });
    return child;
  });
  vm.runInContext(section('function probeRecordedDuration(', 'function lowerPostProcessingPriority(') +
    section('function persistRecordedDuration(', '// close済み録画ファイル') +
    section('function runPostProcessing(', 'function scheduleMatchLedgerUpdate('), context);
  let matchRequests = 0;
  const thumbnail = { getStatus: () => ({ available: false }) };
  const maintenance = createMaintenance({
    root: f.root, config: { recordedDir: path.dirname(f.input), recordedThumbnailAutoEnabled: false },
    thumbnail, canStart: () => context.startAllowed !== false, onChanged() {}, wake: context.wakePostProcessing,
    importDelay: () => context.delay, importCanCommit: () => context.delay === 0 && context.commitAllowed?.() !== false,
    getThumbnailSummary: () => ({ remaining: 0, candidate: null }), autoEnabled: false,
    scheduleImportMatch() {
      matchRequests++;
      context.matchLedgerUpdateReason = 'TS import';
      context.beforeMatch?.();
    },
    queueImportProbe: context.queueImportProbe
  });
  context.recordedMaintenance = maintenance;
  context.updateMatchLedger = () => {
    matching.writeMatchLedgerLocked({ output: f.data('match'), recordedPath: f.data('recorded'),
      recordingPath: f.data('recording'), reserves2Path: f.data('reserves2'), nowMs });
    maintenance.importMatchFinished(() => f.read('match'));
  };
  t.after(() => maintenance.stop());
  const state = () => maintenance.request({ action: 'import-status' });
  const startBatch = paths => maintenance.request({ action: 'import-start', paths });
  async function turn() {
    context.runPostProcessing();
    while (maintenance.isBusy()) await new Promise(resolve => setTimeout(resolve, 10));
  }
  async function registerBatch() {
    while (state().phase === 'inspection') await turn();
    if (state().status === 'queued') await turn();
  }
  const extraFile = (filename, data) => {
    const destination = path.join(path.dirname(f.input), filename);
    fs.writeFileSync(destination, data);
    return destination;
  };
  return { context, maintenance, wakeups, probes, state, startBatch, turn, registerBatch, extraFile,
    countMatch: () => matchRequests, advance(ms) { now += ms; } };
}

test('Operator serializes import files and resumes from a recording transition or a deferred commit', { timeout: 18000 }, async t => {
  const f = fixture(t);
  const operation = operatorFixture(t, f);
  const held = operation.extraFile('ambiguous.ts', testTransport({ conflicting: true }));
  const failed = path.join(path.dirname(f.input), 'missing.ts');
  const last = operation.extraFile('other.ts', testTransport({ programStart: start + 3600000 }));
  operation.startBatch([f.input, held, failed, last]);
  operation.context.delay = 2000;
  await operation.turn();
  assert.equal(operation.state().status, 'queued');
  assert.ok(operation.wakeups.includes(2000));
  assert.deepEqual(f.read('recorded'), []);

  operation.context.delay = 0;
  for (let index = 1; index <= 4; index++) {
    await operation.turn();
    assert.equal(operation.state().index, index);
    assert.deepEqual(f.read('recorded'), []);
    assert.deepEqual(f.read('match'), []);
  }
  assert.equal(operation.state().phase, 'registration');
  assert.deepEqual(operation.state().rows.map(row => row.status), ['inspected', 'held', 'failed', 'inspected']);
  operation.context.beforeApproval = () => { operation.context.delay = 2000; };
  await operation.turn();
  assert.equal(operation.state().status, 'queued');
  assert.deepEqual(f.read('recorded'), []);
  await operation.turn();
  assert.equal(operation.state().status, 'queued');
  assert.ok(operation.wakeups.includes(2000));
  operation.context.delay = 0;
  operation.context.beforeApproval = () => { operation.context.startAllowed = false; };
  await operation.turn();
  assert.equal(operation.state().status, 'queued');
  assert.deepEqual(f.read('recorded'), []);
  operation.context.startAllowed = true;
  operation.context.beforeApproval = null;
  await operation.turn();
  assert.equal(operation.state().status, 'registration-complete');
  assert.deepEqual(operation.state().rows.map(row => row.status), ['registered', 'held', 'failed', 'registered']);
  assert.equal(operation.countMatch(), 1);
  assert.equal(f.read('recorded').length, 2);
  assert.equal(operation.state().rows[0].postProcessing.match, 'queued');

  await operation.turn();
  assert.equal(f.read('match').length, 2);
  assert.equal(operation.state().rows[0].postProcessing.match, 'complete');
  operation.context.probeRecordedDuration('ordinary-probe', () => {});
  await operation.turn();
  assert.equal(operation.probes[0], 'ordinary-probe');
  await operation.turn();
  await operation.turn();
  while (f.read('recorded').some(row => !row.recordedDurationSeconds)) await new Promise(resolve => setTimeout(resolve, 10));
  const rows = f.read('recorded');
  assert.equal(operation.state().rows[0].postProcessing.ffprobe, 'complete');

  let expired = false;
  operation.context.durationProbeQueue.push({ importId: 'expired-import', queuedAt: Date.now() - 11 * 60 * 1000,
    filePath: 'expired-import', callback(_duration, _queuedAt, reason) { expired = reason === 'queue-expired'; } });
  operation.context.probeRecordedDuration('ordinary-before-match', () => {});
  operation.context.matchLedgerUpdateReason = 'recorded finalize';
  operation.context.matchLedgerProbesRemaining = 1;
  await operation.turn();
  assert.equal(expired, true);
  assert.equal(operation.probes.at(-1), 'ordinary-before-match');
  assert.equal(operation.context.matchLedgerUpdateReason, 'recorded finalize');
  await operation.turn();
  assert.equal(operation.context.matchLedgerUpdateReason, '');

  assert.deepEqual(history.buildRows({ recordedList: rows, matchList: f.read('match') }, 0), []);
  assert.equal(resolver.buildRuleRecordingCounts(f.read('match'), resolver.createDetailResolver({ recorded: rows })).total, 0);
  for (const name of ['recording', 'reserves', 'reserves2']) assert.deepEqual(f.read(name), []);
});

test('Operator cancels uncommitted registration and preserves a batch after commit approval', { timeout: 18000 }, async t => {
  const f = fixture(t);
  const operation = operatorFixture(t, f);
  const pending = operation.extraFile('later.ts', testTransport({ programStart: start + 3600000 }));
  const cancel = jobId => operation.maintenance.request({ action: 'import-cancel', jobId });
  let batch = operation.startBatch([f.input, pending]);
  await operation.turn();
  assert.equal(cancel(batch.id).status, 'cancelled');
  assert.deepEqual(operation.state().rows.map(row => row.status), ['cancelled', 'cancelled']);
  assert.deepEqual(f.read('recorded'), []);

  batch = operation.startBatch([f.input, pending]);
  await operation.turn();
  await operation.turn();
  operation.context.beforeApproval = () => assert.equal(cancel(batch.id).status, 'cancelling');
  await operation.turn();
  operation.context.beforeApproval = null;
  assert.deepEqual(operation.state().rows.map(row => row.status), ['cancelled', 'cancelled']);
  assert.deepEqual(f.read('recorded'), []);
  assert.equal(operation.countMatch(), 0);

  batch = operation.startBatch([f.input, pending]);
  let commits = 0;
  operation.context.commitAllowed = () => {
    if (++commits === 2) setImmediate(() => cancel(batch.id));
    return true;
  };
  await operation.registerBatch();
  assert.equal(operation.state().status, 'cancelled');
  assert.deepEqual(operation.state().rows.map(row => row.status), ['registered', 'registered']);
  const ids = f.read('recorded').map(row => row.id);
  operation.context.commitAllowed = null;
  await operation.turn(); // MATCH
  await operation.turn();
  await operation.turn();
  while (f.read('recorded').some(row => !row.recordedDurationSeconds)) await new Promise(resolve => setTimeout(resolve, 10));

  // Retry through Operator when the recording was saved but MATCH is missing.
  f.write('match', []);
  operation.startBatch([f.input, pending]);
  await operation.registerBatch();
  assert.deepEqual(operation.state().rows.map(row => row.status), ['skipped', 'skipped']);
  assert.deepEqual(f.read('recorded').map(row => row.id), ids);
  assert.equal(operation.state().rows[0].postProcessing.match, 'queued');
  assert.equal(operation.state().rows[0].postProcessing.ffprobe, 'complete');
  await operation.turn();
  assert.deepEqual(f.read('match').map(row => row.recording.recordedId), ids);
});

test('Operator import probes can be retried after the existing queue is full or expires', { timeout: 18000 }, async t => {
  const f = fixture(t);
  const operation = operatorFixture(t, f);
  operation.context.beforeMatch = () => {
    for (let index = 0; index < 128; index++) operation.context.probeRecordedDuration('ordinary-' + index, () => {});
  };
  operation.startBatch([f.input]);
  await operation.registerBatch();
  const [first] = f.read('recorded');
  assert.equal(operation.state().rows[0].postProcessing.ffprobe, 'retryable');
  assert.equal(operation.state().rows[0].postProcessing.ffprobeReason, 'queue-full');
  assert.equal(first.recordedDurationSeconds, undefined);
  assert.equal(operation.context.durationProbeQueue.length, 128);
  operation.context.beforeMatch = null;
  operation.advance(10 * 60 * 1000);
  await operation.turn(); // Existing queued probes expire, then MATCH runs.
  assert.equal(operation.context.durationProbeQueue.length, 0);

  operation.startBatch([f.input]);
  await operation.registerBatch();
  assert.equal(operation.state().rows[0].status, 'skipped');
  assert.equal(operation.state().rows[0].postProcessing.ffprobe, 'queued');
  operation.advance(10 * 60 * 1000);
  await operation.turn();
  assert.equal(operation.state().rows[0].postProcessing.ffprobe, 'retryable');
  assert.equal(operation.state().rows[0].postProcessing.ffprobeReason, 'queue-expired');
  assert.equal(f.read('recorded')[0].recordedDurationSeconds, undefined);

  operation.startBatch([f.input]);
  await operation.registerBatch();
  for (let index = 0; index < 127; index++) operation.context.probeRecordedDuration('ordinary-' + index, () => {});
  assert.equal(operation.context.durationProbeQueue.length, 128);
  let priorityOutcome;
  assert.equal(operation.context.probeRecordedDuration('priority-ordinary', (_duration, _at, reason) => {
    priorityOutcome = reason;
  }), true);
  assert.equal(priorityOutcome, undefined);
  assert.equal(operation.context.durationProbeQueue.at(-1).filePath, 'priority-ordinary');
  assert.equal(operation.state().rows[0].postProcessing.ffprobe, 'retryable');
  assert.equal(operation.state().rows[0].postProcessing.ffprobeReason, 'queue-preempted');
  let ordinaryOverflow;
  assert.equal(operation.context.probeRecordedDuration('ordinary-overflow', (_duration, _at, reason) => {
    ordinaryOverflow = reason;
  }), false);
  assert.equal(ordinaryOverflow, 'queue-full');
  assert.equal(operation.context.durationProbeQueue.length, 128);
  operation.advance(10 * 60 * 1000);
  await operation.turn();
  assert.equal(priorityOutcome, 'queue-expired');

  operation.startBatch([f.input]);
  await operation.registerBatch();
  await operation.turn();
  while (!f.read('recorded')[0].recordedDurationSeconds) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(operation.state().rows[0].postProcessing.ffprobe, 'complete');
  assert.equal(f.read('recorded').length, 1);
  assert.equal(f.read('recorded')[0].id, first.id);
  assert.equal(operation.countMatch(), 1);
});

test('folder import accepts 1,500 files before its worker scans and opens only the selected directory', { timeout: 18000 }, async t => {
  const f = fixture(t);
  const directory = path.dirname(f.input);
  fs.mkdirSync(path.join(directory, 'nested'));
  fs.writeFileSync(path.join(directory, 'nested', 'nested.ts'), testTransport());
  fs.writeFileSync(path.join(directory, 'movie.mp4'), '');
  fs.symlinkSync(path.join(directory, 'nested', 'nested.ts'), path.join(directory, 'linked.ts'));
  const outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(directory, 'outside-link'));
  for (let i = 0; i < 1500; i++) fs.writeFileSync(path.join(directory, 'scan-' + i + '.ts'), '');
  f.write('recorded', [{ id: 'existing', recorded: './recorded/input.ts' }]);

  const config = JSON.parse(fs.readFileSync(path.join(f.root, 'config.json'), 'utf8'));
  const open = fs.promises.open;
  const opened = [];
  const check = t.mock.method(fs.promises, 'open', (filename, ...args) => {
    opened.push(filename);
    return open(filename, ...args);
  });
  try {
    const direct = await scanFolder(f.root, config, directory);
    assert.equal(direct.paths.length, 1500);
    assert.equal(direct.excluded, 1);
    assert.deepEqual(opened, [directory], 'no TS is opened to discover candidates');
    await assert.rejects(scanFolder(f.root, config, path.join(directory, 'outside-link')), /シンボリックリンク/);
    await assert.rejects(scanFolder(f.root, config, outside), /登録済み録画先の配下/);
  } finally { check.mock.restore(); }

  const operation = operatorFixture(t, f);
  const request = (action, values = {}) => operation.maintenance.request({ action: 'folder-import-' + action, ...values });
  const actions = [];
  operation.context.onWorkerAction = message => actions.push(message.action);
  assert.deepEqual((await request('destinations')).destinations.map(item => item.path), [directory]);
  await assert.rejects(request('start', { destination: directory, subfolder: '../outside' }), /相対フォルダ/);
  assert.deepEqual(actions, []);
  const startRequest = performance.now();
  const accepted = await request('start', { destination: directory });
  const acceptanceMs = performance.now() - startRequest;
  assert.equal(accepted.phase, 'scan');
  assert.equal(accepted.total, null);
  assert.deepEqual(actions, []);

  operation.context.delay = 2500;
  await operation.turn();
  assert.deepEqual(actions, []);
  assert.equal(operation.maintenance.folderImportStatus().waiting, true);
  assert.ok(operation.wakeups.includes(2500));
  operation.context.delay = 0;
  await operation.turn();
  const listed = operation.maintenance.folderImportStatus();
  assert.deepEqual(actions, ['import-folder-scan']);
  assert.equal(listed.total, 1500);
  assert.equal(listed.excluded, 1);
  assert.equal(listed.inspected, 0);
  assert.ok(listed.scanMs > 0);
  assert.ok(JSON.stringify(listed).length < 700);
  t.diagnostic(`1,500 TS: acceptance ${acceptanceMs.toFixed(1)} ms, worker list/ledger ${listed.scanMs.toFixed(1)} ms, TS opens 0`);
});

test('folder import persists review and approval, recovers a saved batch, and submits only one probe at a time', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const dir = path.dirname(f.input);
  const files = [f.input];
  for (let i = 1; i < 17; i++) {
    const filename = path.join(dir, 'episode-' + i + '.ts');
    fs.writeFileSync(filename, testTransport({ programStart: start + i * 3600000 }));
    files.push(filename);
  }
  fs.writeFileSync(path.join(dir, 'unknown.ts'), testTransport({ noClock: true }));
  const duplicate = testTransport({ programStart: start + 55 * 3600000 });
  fs.writeFileSync(path.join(dir, 'a-duplicate.ts'), duplicate);
  fs.writeFileSync(path.join(dir, 'z-duplicate.ts'), duplicate);

  let operation = operatorFixture(t, f);
  const status = () => operation.maintenance.folderImportStatus();
  const request = (action, values = {}) => operation.maintenance.request({ action: 'folder-import-' + action, ...values });
  const seen = [];
  const track = () => { operation.context.onWorkerAction = input => seen.push({ action: input.action, filename: input.filename }); };
  track();
  const accepted = await request('start', { destination: dir });
  const jobId = accepted.id;
  await assert.rejects(request('approve', { jobId }), /精査が完了/);
  await operation.turn(); // Scan.
  await operation.turn(); // First inspection is durable.
  assert.equal(status().inspected, 1);
  await request('pause', { jobId });
  operation.context.onWorkerAction = null;
  operation.maintenance.stop();

  operation = operatorFixture(t, f);
  track();
  assert.equal((await request('status')).inspected, 1);
  assert.equal(status().paused, true);
  await request('resume', { jobId });
  while (status().phase !== 'approval') await operation.turn();
  assert.equal(status().inspected, 20);
  assert.equal(status().eligible, 17);
  assert.equal(status().held, 3);
  assert.equal(seen.filter(item => item.action === 'import-folder-scan').length, 1);
  assert.equal(new Set(seen.filter(item => item.action === 'import-extract').map(item => item.filename)).size, 20);
  assert.equal(seen.filter(item => item.action === 'import-extract').length, 20);
  assert.deepEqual(f.read('recorded'), []);
  await operation.turn();
  assert.deepEqual(f.read('recorded'), []);

  await request('approve', { jobId });
  operation.context.beforeApproval = () => {
    operation.context.delay = 2500;
  };
  await operation.turn();
  assert.deepEqual(f.read('recorded'), []);
  await request('pause', { jobId });
  assert.equal(status().paused, true);
  assert.deepEqual(f.read('recorded'), []);
  await request('resume', { jobId });
  operation.context.delay = 0;
  let stopping;
  operation.context.beforeApproval = () => { stopping = request('pause', { jobId }); };
  await operation.turn();
  await stopping;
  assert.equal(status().paused, true);
  assert.deepEqual(f.read('recorded'), []);
  await request('resume', { jobId });
  operation.context.beforeApproval = null;

  const open = fs.promises.open;
  const journal = path.join(f.root, 'data', 'ts-folder-import.jsonl');
  let loseCheckpoint = true;
  const injection = t.mock.method(fs.promises, 'open', (filename, ...args) => {
    if (filename === journal && loseCheckpoint && f.read('recorded').length === 16) {
      loseCheckpoint = false;
      return Promise.reject(new Error('test: lost registration checkpoint after save'));
    }
    return open(filename, ...args);
  });
  await operation.turn();
  injection.mock.restore();
  const savedPrefix = f.read('recorded').map(row => row.id);
  assert.equal(savedPrefix.length, 16);
  assert.equal(status().attempted, 0);
  assert.equal(status().paused, true);
  operation.context.onWorkerAction = null;
  operation.maintenance.stop();

  operation = operatorFixture(t, f);
  track();
  assert.equal((await request('status')).phase, 'register');
  assert.equal(status().paused, true);
  await request('resume', { jobId });
  await operation.turn(); // Recover the same 16 IDs via Phase 3.
  assert.equal(status().registered, 16);
  assert.deepEqual(f.read('recorded').map(row => row.id), savedPrefix);
  await operation.turn(); // Register the last candidate.
  assert.equal(status().registered, 17);
  assert.equal(seen.filter(item => item.action === 'import-extract').length, 20);
  assert.deepEqual(f.read('recorded').slice(0, 16).map(row => row.id), savedPrefix);
  assert.equal(new Set(f.read('recorded').map(row => row.id)).size, 17);
  assert.deepEqual(history.buildRows({ recordedList: f.read('recorded'), matchList: [] }, 0), []);

  operation.context.probeRecordedDuration('ordinary-first', () => {});
  await operation.turn();
  assert.equal(operation.probes[0], 'ordinary-first');
  const until = Date.now() + 5000;
  let maxImportedQueued = 0;
  operation.context.failNextImportProbe = true;
  while (status().phase !== 'complete' && Date.now() < until) {
    await operation.turn();
    maxImportedQueued = Math.max(maxImportedQueued, operation.context.durationProbeQueue.filter(item => item.importId).length);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(status().phase, 'complete');
  assert.equal(status().probed, 16);
  assert.equal(status().probeRetryable, 1);
  assert.equal(maxImportedQueued, 1);
  await request('resume', { jobId });
  while (status().phase !== 'complete' && Date.now() < until) {
    await operation.turn();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(status().phase, 'complete');
  assert.equal(status().probed, 17);
  assert.equal(status().probeRetryable, 0);
  assert.equal(operation.countMatch(), 1);
  assert.equal(f.read('match').length, 17);
});

test('folder import WUI shares its start dialog and sends approval from the single monitor row', async () => {
  const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  for (const page of ['storage', 'recorded']) {
    const code = source('next-web/pages/' + page + '-page.js');
    assert.match(code, /import \{ openTsFolderImportDialog \} from '..\/components\/ts-folder-import-dialog.js'/);
    assert.match(code, /\[data-ts-folder-import\].*addEventListener\('click', openTsFolderImportDialog\)/);
  }
  const monitor = source('next-web/pages/postprocess-page.js');
  const extract = (first, next) => monitor.slice(monitor.indexOf(first), monitor.indexOf(next, monitor.indexOf(first)));
  class Element {
    constructor(tag, value) { this.tag = tag; this.value = value; this.children = []; this.dataset = {}; }
    append(...children) { this.children.push(...children); }
  }
  const descendants = element => [element, ...element.children.flatMap(descendants)];
  let click;
  const submissions = [];
  const context = vm.createContext({
    node: (tag, _cls, value) => new Element(tag, value),
    number: value => Number(value) || 0,
    status: (_type, label) => label,
    empty: label => label,
    dataTable: (_headers, rows, keys) => ({ rows, keys }),
    root: { addEventListener: (_type, handler) => { click = handler; } },
    actionFeedback: {},
    controller: { signal: 'test signal' },
    requestTsFolderImport: async input => { submissions.push(input); },
    refresh: async () => {}
  });
  vm.runInContext(extract('function renderTasks(', 'function renderAutoThumbnail(') + '\nlet acting = false, disposed = false;\n' +
    extract("  root.addEventListener('click', async event =>", '  async function refresh()'), context);
  const task = { id: 'fixture', phase: 'approval', folder: '/temporary/recorded', inspected: 1500, total: 1500, eligible: 1448, held: 52 };
  const rendered = context.renderTasks({ queues: [], folderImport: task });
  assert.equal(rendered.children[0].keys.length, 1);
  assert.equal(rendered.children[0].keys[0], 'folder-import');
  const controls = descendants(rendered.children[0].rows[0][3]);
  const approve = controls.find(element => element.dataset.folderImportAction === 'approve');
  assert.equal(approve.value, '登録可能な全件を登録');
  await click({ target: { closest: () => approve } });
  assert.equal(JSON.stringify(submissions), JSON.stringify([{ action: 'approve', jobId: 'fixture' }]));

  const apiScript = source('api/script-recorded-folder-import.vm.js');
  let ipc;
  let finish;
  const responseDone = new Promise(resolve => { finish = resolve; });
  vm.runInNewContext(apiScript, {
    request: { method: 'POST', query: submissions[0] },
    define: { RECORDED_THUMBNAIL_SOCKET: '/temporary/operator.sock' },
    storageRefreshIpc: { request: async (_options, input) => { ipc = input; return { phase: 'register' }; } },
    response: { head: status => assert.equal(status, 200), end: finish }
  });
  assert.deepEqual(JSON.parse(await responseDone), { phase: 'register' });
  assert.equal(ipc.jobId, 'fixture');
  assert.equal(ipc.maintenanceAction, 'folder-import-approve');
});

test('ending a paused folder import refreshes MATCH only for saved rows still missing from it', { timeout: 30000 }, async t => {
  for (const [stage, count] of [['after a partial batch', 17], ['before registration', 1],
    ['during ffprobe', 2], ['after an ordinary MATCH update', 1], ['after a lost registration checkpoint', 17]]) {
    await t.test(stage, async t => {
      const f = fixture(t);
      const dir = path.dirname(f.input);
      for (let i = 1; i < count; i++) {
        fs.writeFileSync(path.join(dir, 'episode-' + i + '.ts'), testTransport({ programStart: start + i * 3600000 }));
      }
      const operation = operatorFixture(t, f);
      const status = operation.maintenance.folderImportStatus;
      const request = (action, values = {}) => operation.maintenance.request({ action: 'folder-import-' + action, ...values });
      const actions = [];
      operation.context.onWorkerAction = message => actions.push(message.action);
      const { id: jobId } = await request('start', { destination: dir });
      const journal = path.join(f.root, 'data', 'ts-folder-import.jsonl');

      while (status().phase !== 'approval') await operation.turn();
      assert.equal(status().eligible, count);
      if (stage !== 'before registration') {
        await request('approve', { jobId });
        if (stage === 'after a lost registration checkpoint') {
          const open = fs.promises.open;
          let loseCheckpoint = true;
          const injection = t.mock.method(fs.promises, 'open', (filename, ...args) => {
            if (filename === journal && loseCheckpoint && f.read('recorded').length === 16) {
              loseCheckpoint = false;
              return Promise.reject(new Error('test: registration checkpoint failed'));
            }
            return open(filename, ...args);
          });
          try { await operation.turn(); }
          finally { injection.mock.restore(); }
          assert.equal(status().attempted, 0);
          assert.equal(status().paused, true);
        } else {
          await operation.turn(); // Save one internal batch.
          assert.equal(status().registered, Math.min(count, 16));
        }
      }
      if (stage === 'during ffprobe') {
        await operation.turn(); // Queue the folder task's MATCH update.
        await operation.turn();
        const deadline = Date.now() + 4000;
        while (status().phase !== 'probe' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(status().phase, 'probe');
        await operation.turn(); // Queue the first ffprobe.
        await operation.turn();
        while (status().probed !== 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(status().probed, 1);
      } else if (stage === 'after an ordinary MATCH update') {
        operation.context.updateMatchLedger();
        assert.equal(f.read('match').length, 1);
        assert.equal(status().phase, 'match');
      }

      const saved = f.read('recorded');
      assert.equal(saved.length, stage === 'before registration' ? 0 : Math.min(count, 16));
      const previousRequests = operation.countMatch();
      await request('pause', { jobId });
      assert.equal(operation.countMatch(), previousRequests, 'pause alone leaves the task resumable');

      if (stage === 'after a partial batch') {
        const open = fs.promises.open;
        const injection = t.mock.method(fs.promises, 'open', (filename, ...args) => {
          if (filename === journal) return Promise.reject(new Error('test: end checkpoint failed'));
          return open(filename, ...args);
        });
        try { await assert.rejects(request('end', { jobId }), /end checkpoint failed/); }
        finally { injection.mock.restore(); }
        assert.equal(status().phase, 'register');
        assert.equal(operation.countMatch(), previousRequests);
      }

      const needsMatch = stage === 'after a partial batch' || stage === 'after a lost registration checkpoint';
      operation.context.beforeMatch = () => {
        const events = fs.readFileSync(journal, 'utf8').trimEnd().split('\n');
        assert.equal(JSON.parse(events.at(-1)).type, 'end');
      };
      const probesBeforeEnd = operation.probes.slice();
      const actionsBeforeEnd = actions.slice();
      const ended = await request('end', { jobId });
      assert.equal(ended.ended, true);
      assert.equal(ended.phase, 'complete');
      const expectedRequests = previousRequests + Number(needsMatch);
      assert.equal(operation.countMatch(), expectedRequests);
      await assert.rejects(request('end', { jobId }), /見つかりません/);
      for (let i = 0; i < 3; i++) await operation.turn();
      assert.deepEqual(f.read('recorded'), saved);
      assert.deepEqual(f.read('match').map(row => row.recording.recordedId).sort(), saved.map(row => row.id).sort());
      assert.equal(operation.countMatch(), expectedRequests);
      assert.equal(operation.context.durationProbeQueue.length, 0);
      assert.deepEqual(operation.probes, probesBeforeEnd);
      assert.deepEqual(actions, actionsBeforeEnd, 'no more files are registered or analyzed by the ended task');
    });
  }
});
