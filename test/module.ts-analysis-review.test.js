'use strict';
const assert = require('assert');
const test = require('node:test');
const review = require('../next-web/services/ts-analysis-review');

function item(samples, extra = {}) {
	return { start: 0, end: 1800000, recordedDurationSeconds: 1800,
		savedTsAnalysis: { file: { ino: 7, size: 1800000000 }, result: { completed: true, status: 'SUSPECT',
			fileSizeBytes: 1800000000, ccErrorEvents: samples.length, ccSamples: samples, ...extra } } };
}
const tail = (pid, back = 1000) => ({ pid, byteOffset: 1800000000 - back });

test('only findings beyond the tail, and not marked OK, stay open', () => {
	// CC jumps confined to the final seconds are a tail boundary, not an open issue.
	{
		const value = item([tail(0x100), tail(0x110)]);
		assert.deepStrictEqual(review.tsIssueState(value), { state: 'boundary' });
		assert.strictEqual(review.hasOpenTsIssues(value), false);
	}
	// Anything beyond CC-at-the-tail stays an open issue.
	{
		assert.strictEqual(review.tsIssueState(item([tail(0x100), tail(0x100)])).state, 'issue', 'two per PID');
		assert.strictEqual(review.tsIssueState(item([tail(0x100, 10000000)])).state, 'issue', 'before the tail');
		assert.strictEqual(review.tsIssueState(item([tail(0x100)], { pcrGapEvents: 1 })).state, 'issue', 'GAP');
		assert.strictEqual(review.tsIssueState(item([tail(0x100)], { ccSamplesTruncated: true })).state, 'issue', 'truncated');
		assert.strictEqual(review.tsIssueState({ ...item([tail(0x100)]), mirakurunDrop: { dropTotal: 3 } }).state, 'issue', 'Mirakurun DROP');
		assert.strictEqual(review.tsIssueState(item([], { status: 'NO_FINDINGS' })), null, 'no findings');
	}
	// A manual OK holds only while the reviewed findings are unchanged.
	{
		const value = item([{ pid: 0x100, byteOffset: 1000 }]);
		value.savedTsAnalysis.review = { verdict: 'ok', fingerprint: review.reviewFingerprint(value), reviewedAt: 1 };
		assert.strictEqual(review.tsIssueState(value).state, 'reviewed');
		assert.strictEqual(review.hasOpenTsIssues(value), false);
		value.savedTsAnalysis.file.size += 188;
		assert.strictEqual(review.tsIssueState(value).state, 'issue');
	}
});
