'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findRepeats } = require('../lib/repeat-recording');
const { makeCanonicalKey } = require('../lib/match-detail-resolver');

const program = (id, start, title, extra = {}) => ({ id, start, seconds: 1800, end: start + 1800000, title: '作品甲', fullTitle: title,
	channel: { id: 'aaaa', type: 'BS', nid: 4, sid: 101 }, ...extra });
const held = (title, extra = {}) => program('held', 1700000000000, title, { recorded: './recorded/a.ts', recordedDurationSeconds: 1805,
	savedTsAnalysis: { result: { completed: true, status: 'NO_FINDINGS' } }, ...extra });

function repeated(reserveTitle, recordedTitle, { reserve = {}, recorded = {}, episodes = [['1'], ['1']] } = {}) {
	const rows = [program('next', 1700600000000, reserveTitle, reserve), held(recordedTitle, recorded)];
	return findRepeats({ reserves: [rows[0]], recorded: [rows[1]],
		placements: rows.map((row, index) => [makeCanonicalKey(row), 'work', episodes[index]]) }).length === 1;
}

test('only a reservation of exactly what is held as a sound TS counts as a repeat', () => {
	assert.equal(repeated('作品甲 #1', '作品甲 #01'), true);
	assert.equal(repeated('作品甲 #1', '作品甲 #1', { reserve: { seconds: 1740 } }), true);
	assert.equal(repeated('作品甲 #1', '作品甲 #1', { reserve: { seconds: 2100 } }), false);
	assert.equal(repeated('作品甲 #1', '作品甲 #1', { reserve: { channel: { id: 'bbbb', type: 'BS', nid: 4, sid: 102 } } }), false);
	assert.equal(repeated('作品甲 #1', '作品甲 #1', { reserve: { isManualReserved: true } }), false);
	assert.equal(repeated('作品甲 #1', '作品甲 #1', { reserve: { subTitle: '旅立ち' }, recorded: { subTitle: '帰り道' } }), false);
	assert.equal(repeated('作品甲 #2', '作品甲 #1', { episodes: [['2'], ['1']] }), false);

	const several = [['1', '2'], ['1', '2']];
	assert.equal(repeated('作品甲 #1-2', '作品甲 #01～#02', { episodes: several }), true);
	assert.equal(repeated('作品甲 #1,2', '作品甲 #1-2', { episodes: several }), false);
	assert.equal(repeated('作品甲 #1-2', '作品甲 #1-3', { episodes: [['1', '2'], ['1', '2', '3']] }), false);
	assert.equal(repeated('作品甲 #1-2,Ex', '作品甲 #1-2', { episodes: several }), false);
	assert.equal(repeated('作品甲 #1-2,OVA', '作品甲 #1-2,OVA', { episodes: several }), false);

	for (const recorded of [{ savedTsAnalysis: null }, { savedTsAnalysis: { result: { completed: true, status: 'SUSPECT' } } },
		{ fileMissing: {} }, { recorded: './recorded/a.mp4' }, { recordedDurationSeconds: 1500 }, { operatorInterruptionCount: 1 }]) {
		assert.equal(repeated('作品甲 #1', '作品甲 #1', { recorded }), false, JSON.stringify(recorded));
	}
});

test('a skip is decided once, taken back when the recording goes, and never overrides the user', async () => {
	const { createRepeatSkipper, applyChanges } = require('../lib/repeat-skip');
	const { carryChoices } = require('../lib/repeat-recording');
	const start = Date.now() + 7 * 86400000;
	const row = held('作品甲 #1', { recorded: __filename.replace(/\.js$/u, '.ts') });
	const ledgers = { rules: [{ ruleUid: 'r', skipRecorded: true }], recorded: [row], reserves: [program('next', start, '作品甲 #1', { ruleUid: 'r' })] };
	const told = [];
	const fs = require('node:fs');
	const access = fs.promises.access;
	let present = true;
	fs.promises.access = async () => { if (!present) throw new Error('gone'); };
	try {
		const skipper = createRepeatSkipper({ root: '/', log() {}, getLedgers: () => ledgers,
			getPlacements: async () => ledgers.reserves.filter(item => !item.isSkip).concat(row).map(item => [makeCanonicalKey(item), 'work', ['1']]),
			apply: async changes => applyChanges(ledgers.reserves, changes, Date.now()), notify: (item, detail) => told.push([item.id, detail]) });
		await skipper.run();
		await skipper.run();
		assert.equal(ledgers.reserves[0].isSkip, true);
		assert.equal(told.length, 1);
		assert.match(told[0][1], /手元の録画: 作品甲 #1/);

		// The Scheduler makes the reservation anew: the choice stays.
		const again = program('next', start, '作品甲 #1', { ruleUid: 'r' });
		carryChoices(again, ledgers.reserves[0]);
		ledgers.reserves = [again];
		await skipper.run();
		assert.equal(again.isSkip, true);

		present = false;
		await skipper.run();
		assert.equal(again.isSkip, undefined);

		present = true;
		again.recordRepeat = true;
		await skipper.run();
		assert.equal(again.isSkip, undefined);
		delete again.recordRepeat;
		ledgers.rules[0].skipRecorded = false;
		await skipper.run();
		assert.equal(again.isSkip, undefined);
		assert.equal(told.length, 1);
	} finally { fs.promises.access = access; }
});
