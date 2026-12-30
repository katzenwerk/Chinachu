'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const { createPlanToken } = require('./ledger-cleaner');

// What the user can add to the cleanup, and what the check could not decide of it.
const REMOVALS = {
	removeSkipped: { actions: ['remove-skipped-history', 'remove-missed-history'], held: ['skipped-history-held', 'missed-history-held'] },
	removeMissing: { actions: ['remove-history', 'remove-recorded-missing-history', 'remove-deleted-match'],
		held: ['deleted-match-held', 'recorded-missing-history-held', 'recorded-missing-uninspected'] }
};

function clone(value) {
	return value === null ? null : JSON.parse(JSON.stringify(value));
}

function createLedgerCleanerJobs(options) {
	options = options || {};
	let current = null;
	let currentWorker = null;
	const waiting = [];
	let sequence = 0;

	function publicState() {
		return clone(current);
	}

	function runWorker(type, payload) {
		if (current && current.status === 'running') {
			const error = new Error('A ledger scan is already running.');
			error.statusCode = 409;
			throw error;
		}
		const id = String(++sequence) + '-' + Date.now().toString(36);
		current = {
			id,
			type,
			previewId: payload.previewId || null,
			status: 'running',
			startedAt: Date.now(),
			completedAt: null,
			progress: { phase: 'queued', files: 0, visitedDirectories: 0 },
			tidy: payload.tidy || null,
			result: null,
			error: null
		};
		const worker = new Worker(path.join(__dirname, 'ledger-cleaner-worker.js'), {
			workerData: Object.assign({ rootDir: options.rootDir, action: type }, payload.workerData)
		});
		currentWorker = worker;
		worker.on('message', message => {
			if (!current || current.id !== id || !message) return;
			if (message.type === 'progress') current.progress = message.progress;
			if (message.type === 'result') {
				current.status = 'complete';
				current.completedAt = Date.now();
				current.result = message.result;
				current.progress = message.result.index ? { phase: 'complete', files: message.result.index.files,
					visitedDirectories: message.result.index.visitedDirectories } :
					{ phase: 'complete', files: 0, visitedDirectories: 0 };
				if (payload.next) {
					try { payload.next(message.result); }
					catch (error) {
						current.status = 'failed';
						current.error = { message: error.message, code: error.code || null };
					}
				}
			}
			if (message.type === 'error') {
				current.status = 'failed';
				current.completedAt = Date.now();
				current.error = message.error;
			}
		});
		worker.on('error', error => {
			if (!current || current.id !== id || current.status !== 'running') return;
			current.status = 'failed';
			current.completedAt = Date.now();
			current.error = { message: error.message, code: error.code || null };
		});
		worker.on('exit', code => {
			if (current && current.id === id && current.status === 'running') {
				current.status = 'failed';
				current.completedAt = Date.now();
				current.error = { message: 'Ledger cleaner worker exited before producing a result.', code: String(code) };
			}
			// Another worker here is the next step of the same cleanup.
			if (currentWorker !== worker) return;
			currentWorker = null;
			waiting.splice(0).forEach(resolve => resolve());
		});
		return publicState();
	}

	function start(request) {
		return runWorker('scan', { workerData: { request } });
	}

	// The whole cleanup from one request, also while no page is open. Moved recordings are always followed and
	// absent ones marked; history is removed, and files renamed, only when asked for.
	function tidy({ removeSkipped = false, removeMissing = false, rename = false } = {}) {
		const summary = { startedAt: Date.now(), done: false, checked: false, enumerationMs: 0, counts: {}, held: [],
			thumbnailErrors: [], unreadable: [], postProcessing: null, rename: null };
		const removals = [removeSkipped && REMOVALS.removeSkipped, removeMissing && REMOVALS.removeMissing].filter(Boolean);
		const actions = new Set(['restore-file', 'normalize-location', 'mark-file-missing', ...removals.flatMap(item => item.actions)]);
		const held = new Set(['ambiguous', 'review', 'uninspected', ...removals.flatMap(item => item.held)]);
		const finish = () => {
			summary.done = true;
			if (!rename) return;
			summary.rename = { status: 'preparing' };
			options.rename().then(
				({ count }) => { summary.rename = { status: 'registered', count }; },
				error => { summary.rename = { status: 'failed', message: error.message }; });
		};
		const run = (request, next) => runWorker('scan', { tidy: summary, workerData: { request: {
			checkLocations: true, normalizeLocations: true, cleanupMissed: removeSkipped, selectedIds: null, ...request } }, next(plan) {
			if (!plan.index.complete) {
				summary.unreadable = plan.roots.filter(root => !root.complete).map(root => root.path);
				return;
			}
			if (!summary.checked) Object.assign(summary, { checked: true, enumerationMs: plan.timings.enumerationMs, postProcessing: plan.postProcessing });
			summary.held.push(...plan.results.filter(item => !item.automatic && held.has(item.classification))
				.map(({ id, title, originalPath, classification }) => ({ id, title, originalPath, classification })));
			const chosen = { ...plan, results: plan.results.map(item => item.automatic && !actions.has(item.action) ? { ...item, automatic: false } : item) };
			if (!chosen.results.some(item => item.automatic)) return next();
			chosen.planToken = createPlanToken(chosen);
			runWorker('apply', { tidy: summary, workerData: { plan: chosen }, next(result) {
				for (const [name, count] of Object.entries(result.counts)) summary.counts[name] = (summary.counts[name] || 0) + count;
				summary.thumbnailErrors.push(...result.thumbnailErrors);
				next();
			} });
		} });
		if (removeMissing) return run({ missingPolicy: 'remove-history' }, finish);
		// Skipped history has no file, so the folders need not be read again for it.
		return run({ missingPolicy: 'keep-history' }, () => removeSkipped ?
			run({ missingPolicy: 'remove-history', checkLocations: false }, finish) : finish());
	}

	function apply(previewId) {
		if (!current || current.type !== 'scan' || current.status !== 'complete' || !current.result || current.id !== previewId) {
			const error = new Error('A completed current preview is required.');
			error.statusCode = 409;
			throw error;
		}
		if (!current.result.applyAvailable || !current.result.index || !current.result.index.complete) {
			const error = new Error('This preview cannot be applied safely.');
			error.statusCode = 409;
			throw error;
		}
		const plan = current.result;
		return runWorker('apply', { previewId, workerData: { plan } });
	}

	const finished = () => currentWorker ? new Promise(resolve => waiting.push(resolve)) : Promise.resolve();

	return { get: publicState, start, tidy, apply, finished };
}

module.exports = { createLedgerCleanerJobs };
