'use strict';

const preflight = require('./operator-scheduler-preflight');
const { SchedulerStateStore } = require('./scheduler-state');

const pending = new Map();
function fetch(name) {
	return new Promise((resolve, reject) => {
		pending.set(name, { resolve, reject });
		process.send({ type: 'fetch', name });
	});
}

function start(input) {
	const identities = () => Object.fromEntries(Object.entries(input.paths).map(([name, filename]) => {
		try { return [name, preflight.fileIdentity(filename)]; } catch (_) { return [name, null]; }
	}));
	const before = identities();
	const checker = new preflight.OperatorSchedulerPreflight({
		paths: input.paths,
		stateStore: new SchedulerStateStore(input.paths.state, { legacyFilePath: input.legacyStatePath }),
		fetchJobs: () => fetch('jobs'), fetchServices: () => fetch('services'), fetchTuners: () => fetch('tuners'),
		maxStalenessMs: input.maxStalenessMs,
		validSchedule: input.validSchedule,
		now: () => input.now
	});
	checker.check().then(value => {
		const after = identities();
		const changed = Object.keys(before).filter(name => !preflight.sameFileIdentity(before[name], after[name]));
		return { type: 'result', value, identities: after, changed };
	}).catch(error => ({ type: 'failed', error: error.message }))
		.then(message => process.send(message, () => { if (process.connected) process.disconnect(); }));
}

process.on('message', message => {
	if (message.type === 'start') return start(message);
	const request = pending.get(message.name);
	if (!request) return;
	pending.delete(message.name);
	if (message.error) request.reject(new Error(message.error));
	else request.resolve(message.value);
});
