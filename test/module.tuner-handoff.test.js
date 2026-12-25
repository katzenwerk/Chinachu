'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { planHandoff } = require('../lib/tuner-handoff');

const T = 1_000_000;
const url = id => `/api/programs/${parseInt(id, 36)}/stream?decode=1`;
const program = (id, channel, start, end, extra = {}) => ({ id, start, end, channel: { type: channel.split('/')[0], channel: channel.split('/')[1] }, ...extra });
const now = (id, channel, extra) => program(id, channel, 0, T, { mirakurunStreamPath: url(id), _stream: {}, ...extra });
const next = (id, channel, extra) => program(id, channel, T, T * 2, extra);
const tuner = (types, ...users) => ({ types: types.split(','), users: users.map(user => typeof user === 'string' ? { url: url(user), priority: 2 } : user) });

function plan({ policy = 'start', current, upcoming, later = [], tuners }) {
	const result = planHandoff({
		programs: upcoming, recording: current, reserves: [...current, ...upcoming, ...later], tuners, prepTime: 15000, now: T - 14500,
		priorityOf: item => item.isConflict ? 1 : 2, isProtected: item => item.safe === true,
		mayEnd: (a, b) => Boolean(a.safe) !== Boolean(b.safe) ? b.safe === true : policy === 'start'
	});
	return {
		cut: result.closings.flatMap(item => item.recordings.map(row => row.id)).sort().join(),
		order: result.order.flat().map(row => row.id).join(),
		missing: result.unassigned.flat().map(row => row.id).join()
	};
}

test('only the recordings that must end early for the next programmes are chosen', () => {
	const safe = { safe: true };
	const A = extra => now('1', 'GR/20', extra), B = extra => next('2', 'GR/21', extra);
	const one = [tuner('GR', '1')];
	const cases = [
		['start first', { current: [A()], upcoming: [B()], tuners: one }, '1', ''],
		['end first', { policy: 'end', current: [A()], upcoming: [B()], tuners: one }, '', '2'],
		['previous protected', { current: [A(safe)], upcoming: [B()], tuners: one }, '', '2'],
		['next protected', { policy: 'end', current: [A()], upcoming: [B(safe)], tuners: one }, '1', ''],
		['both protected, start first', { current: [A(safe)], upcoming: [B(safe)], tuners: one }, '1', ''],
		['both protected, end first', { policy: 'end', current: [A(safe)], upcoming: [B(safe)], tuners: one }, '', '2'],
		['a free tuner', { current: [A()], upcoming: [B()], tuners: [...one, tuner('GR')] }, '', ''],
		['EPG and low priority viewing give way', { current: [A()], upcoming: [B()], tuners: [...one, tuner('GR', { priority: -1 })] }, '', ''],
		['higher priority viewing on the same tuner', { current: [A()], upcoming: [B()], tuners: [tuner('GR', '1', { priority: 3 })] }, '', '2'],
		['the channel goes on', { current: [A()], upcoming: [next('3', 'GR/20'), B()], tuners: one }, '', '2'],
		['the channel is needed again only later', { current: [A()], upcoming: [B()], later: [program('3', 'GR/20', T + 1.8e6, T + 3e6)], tuners: one }, '1', ''],
		['the following reservation is skipped', { current: [A()], upcoming: [B()], later: [next('3', 'GR/20', { isSkip: true })], tuners: one }, '1', ''],
		['the previous one runs past the start', { current: [{ ...A(), end: T + 60000 }], upcoming: [B()], tuners: one }, '', '2'],
		['both recordings on one tuner', { current: [A(), now('3', 'GR/20')], upcoming: [B()], tuners: [tuner('GR', '1', '3')] }, '1,3', ''],
		['one of them protected', { current: [A(), now('3', 'GR/20', safe)], upcoming: [B()], tuners: [tuner('GR', '1', '3')] }, '', '2'],
		['unprotected ends first', { current: [A(safe), now('3', 'GR/22')], upcoming: [B(safe)], tuners: [tuner('GR', '1'), tuner('GR', '3')] }, '3', ''],
		['the free tuner goes to the one that cannot take over', { policy: 'end', current: [A()], upcoming: [B(safe), next('3', 'GR/22')], tuners: [...one, tuner('GR')] }, '1', ''],
		['only a tuner that receives the wave', { current: [now('1', 'CS/2'), now('3', 'CS/4')], upcoming: [next('2', 'BS/1')], tuners: [tuner('CS', '1'), tuner('BS,CS', '3')] }, '3', '']
	];
	for (const [name, input, cut, missing] of cases) {
		const result = plan(input);
		assert.deepEqual([result.cut, result.missing], [cut, missing], name);
	}
	// The programme with fewer tuners to choose from asks first.
	assert.deepEqual(plan({ current: [], upcoming: [next('1', 'CS/2'), next('2', 'BS/1')], tuners: [tuner('BS,CS'), tuner('CS')] }), { cut: '', order: '2,1', missing: '' });
});
