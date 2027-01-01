'use strict';

// Deletes many recordings from one request. A worker removes the files one after another and saves the
// ledgers once every few seconds instead of once a file; between two saves the locks are free, so that a
// recording that ends is not kept waiting. The WUI looks at the ledgers again when all is done (holding()).
const fs = require('node:fs');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const SAVE_INTERVAL_MS = 3000;

function deleteFiles({ root, config, ids, splitting }, post) {
	const store = require('./reservation-store');
	const history = require('./match-deletion-history');
	const { pendingId } = require('./recorded-folder-maintenance');
	const file = name => path.join(root, 'data', name + '.json');
	const destinations = require('./storage-health').getDestinations(config).sort((a, b) => b.path.length - a.path.length);
	// A disk that is away keeps its files; only the records go, as for a file that is not there.
	const isAway = require('./storage-presence').createAwayLookup(root, () => destinations)();
	const queue = ids.slice();
	const missing = [];

	function remove(id, ledgers) {
		const rows = ledgers.recorded.filter(row => String(row?.id) === id);
		if (rows.length !== 1) throw new Error(rows.length ? '録画台帳の対象が複数あります。' : '録画台帳にありません。');
		const [row] = rows;
		if (typeof row.recorded !== 'string' || !row.recorded) throw new Error('録画台帳の保存先が不正です。');
		if (splitting.includes(id)) throw new Error('この録画は分割中です。');
		if (ledgers.pendingFolderId === id) throw new Error('未完了の振り分けを復旧してから削除してください。');
		const target = path.resolve(root, row.recorded);
		if (ledgers.recording.some(item => String(item?.id) === id || item?.recorded && path.resolve(root, item.recorded) === target)) {
			throw new Error('録画中のファイルは削除できません。');
		}
		if (isAway?.(target)) {
			missing.push(id);
			return;
		}
		let stat;
		try { stat = fs.statSync(target); }
		catch (error) {
			if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw new Error('録画ファイルを確認できませんでした。(' + error.code + ')');
			missing.push(id);
			return;
		}
		if (!stat.isFile()) throw new Error('保存先が通常のファイルではありません。');
		const selection = { recordedEntries: [row], requestedId: id, path: row.recorded };
		// The history has one row for a broadcast: of two recordings of it, one is in no row. That does not keep its file.
		const targets = history.findTargets(ledgers.match, selection);
		const index = targets.length === 1 ? ledgers.match.indexOf(targets[0]) : -1;
		const before = index < 0 ? null : structuredClone(targets[0]);
		history.markDeleted(ledgers.match, { ...selection, deletedAt: Date.now(), reason: 'manual' });
		try { fs.unlinkSync(target); }
		catch (error) {
			if (before) ledgers.match[index] = before;
			throw new Error('録画ファイルを削除できませんでした。(' + error.code + ')');
		}
		ledgers.removed.add(row);
		const destination = destinations.find(item => target.startsWith(path.resolve(root, item.path) + path.sep));
		post({ removed: id, storageId: destination ? destination.id || null : undefined });
	}

	function removeSome() {
		const ledgers = { recorded: store.readArray(file('recorded')), match: store.readArray(file('match')),
			recording: store.readArray(file('recording')), pendingFolderId: pendingId(root), removed: new Set() };
		const until = Date.now() + SAVE_INTERVAL_MS;
		do {
			const id = queue.shift();
			try { remove(id, ledgers); }
			catch (error) { post({ failed: { id, message: error.message } }); }
		} while (queue.length && Date.now() < until);
		if (!ledgers.removed.size) return;
		store.writeArrayAtomic(file('match'), ledgers.match);
		store.writeArrayAtomic(file('recorded'), ledgers.recorded.filter(row => !ledgers.removed.has(row)));
	}

	// Another process may have the ledgers for long. Nothing was deleted in that turn: go on when it is done.
	async function whenFree(work) {
		try { await work(); }
		catch (error) {
			if (error.code !== 'RESERVATION_LOCK_TIMEOUT') throw error;
			post({ waiting: true });
		}
	}

	return (async () => {
		while (queue.length) {
			await whenFree(() => store.withRecordedDeletionLocks(file('recorded'), file('match'), removeSome, () => post({ waiting: true })));
			if (queue.length) await new Promise(resolve => setTimeout(resolve, 200));
		}
		// Without a file only the records go, with their history: a history kept as deleted would refuse
		// the file if it turned up and was imported.
		while (missing.length) {
			await whenFree(async () => {
				const result = await require('./ledger-cleaner').removeMissingRecords(root, missing);
				missing.length = 0;
				for (const id of result.removed) post({ removed: id, missing: true });
				for (const failed of result.failed) post({ failed });
			});
		}
	})();
}

function createBatchDeletion({ root, getConfig, isSplitting, onRemoved = () => {}, onFinished = () => {}, log = () => {} }) {
	let job = null;
	const running = () => job?.status === 'running';

	function finish(error = null) {
		if (!running()) return;
		job.status = 'complete';
		job.waiting = false;
		job.error = error;
		log('RECORDED BATCH DELETE: removed ' + job.removed.length + ' of ' + job.total +
			(job.missing ? ' (' + job.missing + ' without a file)' : '') + ', failed ' + job.failed.length + (error ? ' (' + error + ')' : ''));
		onFinished();
	}

	async function run(ids) {
		const splitting = [];
		for (const id of ids) if (await isSplitting(id)) splitting.push(id);
		const worker = new Worker(__filename, { workerData: { batchDelete: true, root, config: getConfig(), ids, splitting } });
		worker.on('message', message => {
			job.waiting = message.waiting === true;
			if (job.waiting) return;
			if (message.failed) {
				log('WARNING: RECORDED BATCH DELETE: #' + message.failed.id + ' ' + message.failed.message);
				return job.failed.push(message.failed);
			}
			if (message.error) return finish(message.error);
			job.removed.push(message.removed);
			if (message.missing) job.missing++;
			if (message.storageId !== undefined && !job.storageIds.includes(message.storageId)) job.storageIds.push(message.storageId);
			onRemoved(message.removed);
		});
		worker.on('error', error => finish(error.message));
		worker.on('exit', () => finish());
	}

	return {
		holding: running,
		state: () => job,
		start(ids) {
			if (running()) throw Object.assign(new Error('ほかのまとめて削除を実行中です。終わってからやり直してください。'), { statusCode: 409 });
			ids = [...new Set(ids)];
			job = { id: Date.now().toString(36), status: 'running', total: ids.length, removed: [], missing: 0, failed: [], waiting: false, storageIds: [], error: null };
			run(ids).catch(error => finish(error.message));
			return job;
		}
	};
}

if (!isMainThread && workerData?.batchDelete) {
	deleteFiles(workerData, message => parentPort.postMessage(message)).catch(error => parentPort.postMessage({
		error: '台帳を保存できませんでした。(' + error.message + ')'
	}));
}

module.exports = { createBatchDeletion };
