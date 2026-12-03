'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const matching = require('../app-matching');

const nowMs = Date.UTC(2026, 9, 1, 12);
const program = {
	id: 'snapshot-program', start: nowMs - 3600000, end: nowMs - 1800000, seconds: 1800,
	title: 'Fixture anime', channel: { id: 'fixture-channel', name: 'Fixture channel', type: 'GR' }
};
const reservation = {
	...program, ruleId: 0, ruleIdSource: 'index', ruleUid: 'uid-recorded-a', recordedDirId: 'recorded-a', recordedDir: '/fixture/recorded-a/',
	isManualReserved: true, allowEndLack: true,
	snapshotAt: nowMs - 7200000, updatedAt: nowMs - 7200000, source: 'scheduler'
};
const recorded = { ...program, recorded: '/fixture/recorded-a/program.m2ts' };
function ledger(options = {}) {
	return matching.buildMatchLedger({ nowMs, keepDays: 0, ...options }).results;
}


describe('Matching v2 reservation identity', function() {
	it('preserves recording identity as reservations and matching rules change', function() {
		const old = ledger({ recordedList: [recorded], reserves2List: [reservation] });
		const before = JSON.stringify(old);
		const withoutReservation = ledger({ oldResults: old, recordedList: [recorded] })[0];
		assert.strictEqual(withoutReservation.ruleUid, reservation.ruleUid);
		assert.strictEqual(withoutReservation.status, 'RECORDED');
		assert.deepStrictEqual(withoutReservation.recording, { recordedId: recorded.id });
		for (const key of ['reservationMeta', 'sources', 'recd_flg']) {
			assert.strictEqual(withoutReservation[key], undefined);
		}
		assert.strictEqual(JSON.stringify(old), before);
		const current = { ...program, ruleUid: 'current-rule', recordedDir: '/fixture/other/' };
		const updated = ledger({ oldResults: old, recordedList: [recorded], reserves2List: [current] })[0];
		assert.strictEqual(updated.ruleUid, 'current-rule');
		assert.strictEqual(updated.reservationMeta, undefined);
		const other = { ...recorded, id: 'another-recording', start: program.start + 60000, end: program.end + 60000 };
		const metadataOnly = ledger({ reserves2List: [reservation] });
		const unrelated = ledger({ oldResults: metadataOnly, recordedList: [other] }).find(row => row.status === 'RECORDED_UNTRACKED');
		assert.strictEqual(unrelated.ruleUid, null);
		assert.strictEqual(unrelated.recording.recordedId, other.id);
		const missed = ledger({ reserves2List: [reservation] })[0];
		assert.strictEqual(matching.mergeOldNew(old[0], missed), old[0]);
		const rebuilt = ledger({ oldResults: old, recordedList: [{ ...recorded, recorded: '/fixture/temp/program.m2ts' }], reserves2List: [reservation] })[0];
		assert.strictEqual(rebuilt.status, 'RECORDED');
		assert.deepStrictEqual(rebuilt.recording, { recordedId: recorded.id });
		assert.strictEqual(rebuilt.program, undefined);
		assert.strictEqual(rebuilt.recordingResult, undefined);

		const analysis = Object.freeze({ registeredPath: '/fixture/legacy.ts', file: { path: '/fixture/fingerprint.ts' } });
		const snapshot = Object.freeze({ recorded: '/fixture/legacy.ts', savedTsAnalysis: analysis });
		const legacy = Object.freeze({
			key: matching.makeCanonicalKey(program), status: 'RECORDED', path: '/fixture/legacy.ts',
			program: Object.freeze({ ...program, recorded: '/fixture/legacy.ts' }),
			recordingResult: Object.freeze({ id: recorded.id, snapshot }), savedTsAnalysis: analysis
		});
		const [fallback] = ledger({ oldResults: [legacy], recordedReadOk: false });
		assert.equal(fallback.status, 'RECORDED');
		assert.equal(fallback.deletion, undefined);
		assert.equal(fallback.path, undefined);
		assert.equal(fallback.program.recorded, undefined);
		assert.equal(fallback.recordingResult.snapshot.recorded, undefined);
		assert.deepStrictEqual(fallback.recordingResult.snapshot.savedTsAnalysis, { file: analysis.file });
		assert.deepStrictEqual(fallback.savedTsAnalysis, { file: analysis.file });
		assert.equal(snapshot.recorded, '/fixture/legacy.ts');
		assert.equal(analysis.registeredPath, '/fixture/legacy.ts');
	});
});
