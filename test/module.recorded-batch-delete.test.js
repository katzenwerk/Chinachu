'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { canonicalKey } = require('../lib/ledger-cleaner');
const { createBatchDeletion } = require('../lib/recorded-batch-delete');

test('a batch deletion removes only the files it may and saves both ledgers', async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recorded-batch-delete-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const rec = path.join(root, 'rec');
	for (const name of ['data', 'rec']) fs.mkdirSync(path.join(root, name));
	const file = name => path.join(root, 'data', name + '.json');
	const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
	const rows = ['one', 'two', 'kept', 'missing', 'active', 'split', 'no-history'].map((id, index) => {
		const start = 1760194800000 + index * 3600000;
		return { id, start, end: start + 1800000, seconds: 1800, channel: { id: 'channel-a' }, title: id, recorded: path.join(rec, id + '.m2ts') };
	});
	for (const row of rows) if (row.id !== 'missing') fs.writeFileSync(row.recorded, 'x');
	fs.writeFileSync(file('recorded'), JSON.stringify(rows));
	fs.writeFileSync(file('recording'), JSON.stringify([rows[4]]));
	fs.writeFileSync(file('match'), JSON.stringify(rows.slice(0, 6).map(row => ({ schemaVersion: 2, key: canonicalKey(row), status: 'RECORDED',
		start: row.start, end: row.end, fullTitle: row.title, recording: { recordedId: row.id }, deletion: null }))));

	let finished;
	const done = new Promise(resolve => { finished = resolve; });
	const batch = createBatchDeletion({ root, getConfig: () => ({ recordedDir: rec }), isSplitting: async id => id === 'split', onFinished: () => finished() });
	batch.start(['one', 'two', 'two', 'missing', 'active', 'split', 'no-history', 'unknown']);
	assert.equal(batch.holding(), true);
	assert.throws(() => batch.start(['kept']), error => error.statusCode === 409);
	await done;

	const job = batch.state();
	assert.equal(batch.holding(), false);
	assert.equal(job.error, null);
	assert.deepEqual(job.removed, ['one', 'two']);
	assert.deepEqual(job.failed.map(item => item.id), ['missing', 'active', 'split', 'no-history', 'unknown']);
	assert.deepEqual(fs.readdirSync(rec).sort(), ['active.m2ts', 'kept.m2ts', 'no-history.m2ts', 'split.m2ts']);
	assert.deepEqual(read('recorded').map(row => row.id), ['kept', 'missing', 'active', 'split', 'no-history']);
	assert.deepEqual(read('match').filter(row => row.deletion).map(row => [row.fullTitle, row.deletion.reason]), [['one', 'manual'], ['two', 'manual']]);
});
