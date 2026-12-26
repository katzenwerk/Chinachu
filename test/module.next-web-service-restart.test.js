'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

describe('next WUI service restart model', function() {
	it('offers a restart only when it is safe and recognizes its completion', async t => {
		// Uses server safety state for Operator and never offers Scheduler restart.
		{
			const { restartButtonModel } = await import('../next-web/services/service-restart-model.js');
			const report = { targets: {
				operator: { restartable: true, restartSummary: '録画していません' },
				wui: { restartable: true }
			}, operations: {} };
			assert.deepStrictEqual(restartButtonModel('scheduler', report, null), { visible: false, enabled: false, reason: '' });
			assert.deepStrictEqual(restartButtonModel('mirakurun', report, null), { visible: false, enabled: false, reason: '' });
			assert.strictEqual(restartButtonModel('operator', report, null).enabled, true);
			report.targets.operator.restartable = false;
			report.targets.operator.activity = 'busy';
			report.targets.operator.activityPhase = 'recording';
			report.targets.operator.restartSummary = '録画中です';
			const blocked = restartButtonModel('operator', report, null);
			assert.strictEqual(blocked.visible, true);
			assert.strictEqual(blocked.enabled, false);
			assert.strictEqual(blocked.reasonKind, 'recording');
			assert.strictEqual(restartButtonModel('wui', report, null).visible, true);
			const unavailable = restartButtonModel('wui', {
				targets: { wui: { restartable: false, manager: 'unavailable' } }
			}, null);
			assert.strictEqual(unavailable.enabled, false);
			assert.strictEqual(unavailable.reasonKind, 'unknown');
		}
		// Locks an accepted operation and recognizes a verified process generation change.
		{
			const { restartButtonModel, serviceGenerationChanged } = await import('../next-web/services/service-restart-model.js');
			const report = { targets: { wui: { restartable: true } }, operations: {} };
			const pending = { target: 'wui', state: 'reconnecting', message: '確認中' };
			const model = restartButtonModel('wui', report, pending);
			assert.strictEqual(model.visible, true);
			assert.strictEqual(model.enabled, false);
			assert.strictEqual(serviceGenerationChanged(
				{ pid: 10, restartCount: 1, startedAt: 100 },
				{ pid: 11, restartCount: 2, startedAt: 200 }
			), true);
			assert.strictEqual(serviceGenerationChanged(
				{ pid: 10, restartCount: 1, startedAt: 100 },
				{ pid: 10, restartCount: 1, startedAt: 100 }
			), false);

			// Use the shared restart client with browser storage and HTTP isolated.
			const restoreGlobals = [];
			let resetRestart = () => {};
			t.after(() => {
				try { resetRestart(); } finally { restoreGlobals.forEach(restore => restore()); }
			});
			for (const [name, value] of [
				['window', new EventTarget()],
				['localStorage', { getItem: () => null, setItem() {}, removeItem() {} }]
			]) {
				const previous = Object.getOwnPropertyDescriptor(globalThis, name);
				Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
				restoreGlobals.push(() => {
					if (previous) Object.defineProperty(globalThis, name, previous);
					else delete globalThis[name];
				});
			}
			const { beginServiceRestart } = await import('../next-web/services/service-control-client.js');
			const { getPendingRestart, setPendingRestart, subscribePendingRestart } =
				await import('../next-web/services/service-restart-store.js');
			const { getWuiConnectionState } = await import('../next-web/services/wui-connection-monitor.js');
			let requests = 0, resolveRequest, failure, completion;
			const unsubscribe = subscribePendingRestart(state => { completion = state.completion; });
			resetRestart = () => { unsubscribe(); setPendingRestart(null); };
			setPendingRestart(null);
			t.mock.method(globalThis, 'fetch', (url, options) => {
				assert.equal(url, '/api/service-control/wui.json');
				assert.equal(options.method, 'POST');
				requests++;
				if (failure) return Promise.reject(failure);
				return new Promise(resolve => { resolveRequest = resolve; });
			});
			await beginServiceRestart('wui', { targets: { wui: { restartable: false } } });
			assert.strictEqual(requests, 0);
			const request = beginServiceRestart('wui', report);
			assert.strictEqual(getPendingRestart().state, 'requesting');
			assert.strictEqual(getPendingRestart().beforeInstanceId, getWuiConnectionState().instanceId);
			await beginServiceRestart('wui', report);
			assert.strictEqual(requests, 1);
			resolveRequest(Response.json({ accepted: true, operation: { id: 'operation', before: { pid: 123 } } }));
			await request;
			assert.strictEqual(getPendingRestart().state, 'reconnecting');
			assert.strictEqual(getPendingRestart().id, 'operation');
			assert.strictEqual(getPendingRestart().before.pid, 123);
			setPendingRestart(null);
			failure = new TypeError('disconnected');
			await beginServiceRestart('wui', report);
			assert.strictEqual(getPendingRestart().state, 'reconnecting');
			setPendingRestart(null);
			failure = new Error('PM2操作不可');
			await beginServiceRestart('wui', report);
			assert.strictEqual(getPendingRestart(), null);
			assert.strictEqual(completion.succeeded, false);
			assert.strictEqual(completion.message, 'PM2操作不可');
		}
	});
});
