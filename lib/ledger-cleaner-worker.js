'use strict';

const { parentPort, workerData } = require('worker_threads');
const cleaner = require('./ledger-cleaner');

const progress = value => parentPort.postMessage({ type: 'progress', progress: value });

// One step of the whole cleanup: checks and applies with one reading of the folders.
async function tidyStep({ rootDir, request, actions, held }) {
	const { plan, scan } = cleaner.planWithScan({ ...cleaner.loadLedgers(rootDir), ...request, rootDir, onProgress: progress });
	const result = { index: plan.index, enumerationMs: plan.timings.enumerationMs, postProcessing: plan.postProcessing,
		unreadable: plan.roots.filter(root => !root.complete).map(root => root.path), held: [], counts: {}, thumbnailErrors: [] };
	if (!plan.index.readable) return result;
	result.held = plan.results.filter(item => !item.automatic && held.includes(item.classification))
		.map(({ id, title, originalPath, classification }) => ({ id, title, originalPath, classification }));
	for (const item of plan.results) if (!actions.includes(item.action)) item.automatic = false;
	if (!plan.results.some(item => item.automatic)) return result;
	plan.planToken = cleaner.createPlanToken(plan);
	progress({ phase: 'applying', files: plan.index.files, visitedDirectories: plan.index.visitedDirectories });
	const { counts, thumbnailErrors } = await cleaner.applyPlan(rootDir, plan, { scan });
	return { ...result, counts, thumbnailErrors };
}

async function run() {
	let result;
	if (workerData.action === 'tidy') {
		result = await tidyStep(workerData);
	} else if (workerData.action === 'apply') {
		parentPort.postMessage({ type: 'progress', progress: { phase: 'revalidating', files: 0, visitedDirectories: 0 } });
		result = await cleaner.applyPlan(workerData.rootDir, workerData.plan);
	} else {
		const ledgers = cleaner.loadLedgers(workerData.rootDir);
		result = cleaner.buildPlan(Object.assign({}, ledgers, workerData.request, { rootDir: workerData.rootDir }, {
			onProgress: progress
		}));
	}
	parentPort.postMessage({ type: 'result', result });
}

run().catch(error => {
	parentPort.postMessage({
		type: 'error',
		error: { message: error.message, code: error.code || null }
	});
});
