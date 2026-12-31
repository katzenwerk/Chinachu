'use strict';

// Starts a file import. The ledger is brought in line with the disk first, so that recordings which
// were only moved are followed instead of being left out of the import as already known.
function failure(message, statusCode) {
	return Object.assign(new Error(message), { publicMessage: message, statusCode });
}

function ledgerNote(job) {
	const tidy = job?.tidy;
	if (job?.status !== 'complete' || !tidy?.done) return '台帳を確認できませんでした';
	return [tidy.unreadable.length > 0 && '読めない録画先は確認を省きました', ...[['pathRepaired', '保存場所を修正'], ['fileRestored', '行方不明を解除'], ['fileMissing', '行方不明']]
		.filter(([name]) => tidy.counts[name] > 0).map(([name, label]) => `${label} ${tidy.counts[name]}件`)].filter(Boolean).join('・');
}

function createFileImport({ ledgerJobs, operatorRequest, log = () => {} }) {
	let preparing = false;
	let error = null;
	const request = (action, input = {}) => operatorRequest({ ...input, maintenance: true, maintenanceAction: 'folder-import-' + action });

	async function prepare(input) {
		let note;
		try {
			await ledgerJobs.finished();
			note = ledgerNote(ledgerJobs.get());
			if (note) log('FILE IMPORT: ledger check: ' + note);
			await request('start-all', { ...input, ledgerNote: note });
		} catch (cause) {
			error = '取り込みを始められませんでした。' + (cause.publicMessage || '');
			log('ERROR: FILE IMPORT: ' + (cause.stack || cause));
		} finally { preparing = false; }
	}

	async function start(input) {
		if (preparing) throw failure('取り込みの準備中です。', 409);
		// The check reads every recording destination: not for one disk, whose import leaves the others asleep.
		if (input.destinations || input.kinds && !input.kinds.includes('ts')) {
			error = null;
			return request('start-all', input);
		}
		preparing = true;
		try {
			const job = await request('status');
			if (job && job.phase !== 'complete') throw failure('実行中のフォルダ取り込みがあります。', 409);
			try { ledgerJobs.tidy(); }
			catch (cause) { throw cause.statusCode === 409 ? failure('台帳整理の実行中です。終わってから取り込んでください。', 409) : cause; }
		} catch (cause) { preparing = false; throw cause; }
		error = null;
		void prepare(input);
		return { preparing: true };
	}

	// The Operator does not know of the import yet, so its monitor is told here.
	function overlay(monitor) {
		if (!preparing && !error || !Array.isArray(monitor.queues)) return monitor;
		return { ...monitor, queues: monitor.queues.map(row => row.type !== 'folder-import' || row.state !== 'idle' ? row :
			{ ...row, state: preparing ? 'running' : 'held', remaining: preparing ? null : 0,
				note: preparing ? '録画の保存場所を確認しています' : error }) };
	}

	return { start, overlay };
}

module.exports = { createFileImport };
