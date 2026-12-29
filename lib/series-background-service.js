'use strict';
const fs = require('node:fs');

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');

const { sourceState, requiresFullCapture, onlyDramaChanged, withDramaOf, withResultsOf } = require('./series-input-context');

const FULL_INTERVAL = 12 * 60 * 60 * 1000;
const FULL_SLOT_GRACE = 5 * 60 * 1000;
const JST_SLOT_OFFSET = -3 * 60 * 60 * 1000;
// Wikipedia checks write the drama dictionary about every eleven minutes. Read it into
// the series at most this often; other changes are still applied at once.
const DRAMA_INTERVAL = 6 * 60 * 60 * 1000;

function fullSlot(now) {
	return Math.floor((now - JST_SLOT_OFFSET) / FULL_INTERVAL) * FULL_INTERVAL + JST_SLOT_OFFSET;
}

function periodicDelay(now, reserves, recording, guard) {
	if (recording.length) return Infinity;
	let next = Infinity;
	for (const program of reserves) {
		if (!program || program.isSkip || program.isConflict) continue;
		const start = Number(program.start);
		if (start >= now && start < next) next = start;
	}
	return Math.max(guard, next - now < 300000 ? next - now + 15000 : 0);
}

function createSeriesService(options) {
	let active = null;
	let building = null;
	let checking = null;
	let checkAgain = false;
	let closed = false;
	let generation = 0;
	let matchCleanupAt = 0;
	let nextJob = 0;
	let publishedJob = 0;
	let latestManualGeneration = 0;
	let retryTimer = null;
	let periodicTimer = null;
	let completedSlot = -Infinity;
	let forceFull = null;
	let dramaReadAt = 0;
	let dramaTimer = null;
	const instance = randomUUID();
	let lastError = null;
	let failedSignature = null;
	let retryAt = 0;
	let mutation = Promise.resolve();
	const workers = new Set();
	const log = options.log || (() => {});
	const dictionaryStatus = () => options.getDictionaryStatus && options.getDictionaryStatus();
	// Within DRAMA_INTERVAL of the last full build, a drama change is held back: the
	// published projection stays current, and a timer reads the change afterwards.
	const signature = async () => {
		const current = await sourceState(options);
		if (!active) return current;
		// Only recording results changed (a TS analysis was saved): the links to the episodes are the same.
		const unchanged = state => !!options.samePlacement &&
			withResultsOf(state, active.signature, options.samePlacement) === active.signature;
		if (Date.now() >= dramaReadAt + DRAMA_INTERVAL) return unchanged(current) ? active.signature : current;
		const held = withDramaOf(current, active.signature, options);
		if (held !== current) armDrama();
		return unchanged(held) ? active.signature : held;
	};
	const notify = () => { if (!closed && options.onStatus) options.onStatus(); };
	// The drama dictionary commits each article while it is being built. Keep the
	// published projection until the build ends, then rebuild once (dramaSettled).
	const isCurrent = (record, state) => state === record?.signature ||
		!!record && onlyDramaChanged(record.signature, state, options) && options.isDramaUpdating?.() === true;
	const conflict = () => Object.assign(new Error('シリーズ情報が更新されました。最新の表示から再操作してください'), { statusCode: 409 });
	const dictionaryOptions = { enabled: options.enabled, useSyobocal: options.useSyobocal, dictionaryPath: options.dictionaryPath,
		dramaPath: options.dramaPath, dramaSources: options.dramaSources };

	function retire(record) {
		if (!record || record.retired) return;
		record.retired = true;
		if (!record.pending.size) record.worker.terminate();
	}
	function armPeriodic(now, wakeAt = fullSlot(now) + FULL_INTERVAL) {
		clearTimeout(periodicTimer);
		if (closed || !options.periodicDelay) return;
		periodicTimer = setTimeout(() => refresh(true), Math.max(1, Math.min(wakeAt, fullSlot(now) + FULL_INTERVAL) - now));
		periodicTimer.unref();
	}
	function armDrama() {
		if (dramaTimer || closed) return;
		dramaTimer = setTimeout(() => { dramaTimer = null; refresh(true); }, Math.max(1, dramaReadAt + DRAMA_INTERVAL - Date.now()));
		dramaTimer.unref();
	}
	function spawn(expected, reason) {
		const startedAt = Date.now();
		const record = { job: ++nextJob, startedAt, worker: new Worker(path.join(__dirname, 'series-worker.js'), { workerData: {
			options: { ...dictionaryOptions, recordedFolderOrganizeEnabled: options.recordedFolderOrganizeEnabled === true, channelMapPath: options.channelMapPath,
				recordedSeriesTitleEnabled: options.recordedSeriesTitleEnabled === true,
				manualPath: options.manualPath, matchCachePath: options.matchCachePath, schedulePath: options.schedulePath, libraryPath: options.libraryPath,
				seriesMatchCleanupIntervalDays: options.seriesMatchCleanupIntervalDays, matchCleanupAt, thumbnailDir: options.thumbnailDir, ledgerPaths: options.ledgerPaths },
			progLookupPath: options.progLookupPath
		} }), signature: expected, pending: new Map(), sequence: 0, retired: false };
		workers.add(record);
		building = record;
		record.worker.on('message', async message => {
			if (closed) return;
			if (message.captured) {
				record.signature = message.signature;
			} else if (message.ready) {
				try {
					// A save must finish before swapping the worker that owns the manual store.
					const publish = mutation.then(async () => {
						if (closed || building !== record || record.job <= publishedJob) return;
						const previous = active;
						record.generation = instance + ':' + (++generation);
						record.metadata = message.metadata;
						record.backfill = message.backfill;
						if (options.onPublished) options.onPublished(record.generation, message.identities || [], message.reservedSeriesNames);
						const publishedAt = Date.now();
						building = null;
						matchCleanupAt = Math.max(matchCleanupAt, message.metrics.matchCleanupAt || 0);
						active = record;
						dramaReadAt = record.startedAt;
						forceFull = null;
						publishedJob = record.job;
						lastError = null;
						failedSignature = null;
						clearTimeout(retryTimer);
						retire(previous);
						log('SERIES projection ' + JSON.stringify({ ...message.metrics, reason, generation: record.generation,
							coreTotalMs: message.metrics.totalMs, publishMs: publishedAt - message.completedAt, totalMs: publishedAt - record.startedAt }));
						// A completed full build can cover the next slot when it is imminent.
						completedSlot = Math.max(completedSlot, fullSlot(publishedAt + FULL_SLOT_GRACE));
					});
					mutation = publish.catch(() => {});
					await publish;
				} catch (error) {
					if (building === record) building = null;
					if (active === record) active = null;
					retire(record);
					failedSignature = expected;
					fail(error);
				}
				notify();
				refresh(true);
			} else if (message.failure) {
				building = null;
				retire(record);
				failedSignature = expected; fail(new Error(message.failure.message));
			} else {
				const pending = record.pending.get(message.id);
				if (!pending) return;
				record.pending.delete(message.id);
				if (Number.isSafeInteger(message.manualGeneration)) latestManualGeneration = Math.max(latestManualGeneration, message.manualGeneration);
				if (message.error) pending.reject(Object.assign(new Error(message.error.message), message.error));
				else pending.resolve(message.update || Buffer.from(message.body));
				if (record.retired && !record.pending.size) record.worker.terminate();
			}
		});
		record.worker.on('error', error => {
			if (building === record) { building = null; failedSignature = expected; }
			fail(error);
		});
		record.worker.on('exit', code => {
			workers.delete(record);
			for (const pending of record.pending.values()) pending.reject(new Error('シリーズWorkerが終了しました'));
			record.pending.clear();
			if (closed || record.retired) return;
			if (building === record) { building = null; failedSignature = expected; }
			if (active === record) active = null;
			fail(new Error('シリーズWorkerが終了しました (code ' + code + ')'));
		});
		notify();
	}
	function fail(error) {
		lastError = error.message;
		retryAt = Date.now() + 30000;
		clearTimeout(retryTimer);
		if (!closed) { retryTimer = setTimeout(() => refresh(true), 30000); retryTimer.unref(); }
		log('SERIES projection failed: ' + error.message);
		notify();
	}
	function updateLedgers(record, expected) {
		const update = { delta: true };
		let workerUpdated = false;
		building = update;
		update.done = mutation.then(async () => {
			if (closed || active !== record) return;
			const message = await rpc(record, 'updateLedgers', { signature: expected });
			if (closed || active !== record) return;
			if (message.fullRequired) {
				forceFull = expected;
				return;
			}
			workerUpdated = true;
			record.signature = message.signature;
			record.metadata = message.metadata;
			record.backfill = message.backfill;
			lastError = null;
			failedSignature = null;
			clearTimeout(retryTimer);
			if (message.changed) record.generation = instance + ':' + (++generation);
			if (options.onPublished) options.onPublished(record.generation, message.identities, message.reservedSeriesNames, message.changed);
			if (message.changed) log('SERIES delta ' + JSON.stringify({ ...message.metrics, generation: record.generation }));
		}).catch(error => {
			if (workerUpdated || error.rebuildRequired) {
				if (active === record) active = null;
				retire(record);
			}
			failedSignature = expected;
			fail(error);
		}).finally(() => {
			if (building === update) building = null;
			notify();
			refresh(true);
		});
		mutation = update.done;
		notify();
	}

	function refresh(recheck = false) {
		if (closed || options.enabled === false) return Promise.resolve();
		if (checking) { checkAgain = checkAgain || recheck; return checking; }
		checking = (async () => {
			const current = await signature();
			const now = Date.now();
			armPeriodic(now);
			if (closed || building || current === failedSignature && now < retryAt) return;
			if (!isCurrent(active, current)) {
				if (active && current !== forceFull && !requiresFullCapture(active.signature, current, options)) updateLedgers(active, current);
				else spawn(current, active ? 'inputs' : 'initial');
				return;
			}
			const due = fullSlot(now);
			if (!options.periodicDelay || due <= completedSlot) return;
			const delay = options.periodicDelay(now);
			if (delay > 0) armPeriodic(now, now + delay);
			else spawn(current, 'periodic');
		})().catch(fail).finally(() => {
			checking = null;
			if (checkAgain) { checkAgain = false; refresh(); }
		});
		return checking;
	}
	function status() {
		const dictionary = dictionaryStatus();
		const prog = options.useSyobocal === false ? null : options.progLookupStore.getStateSnapshot();
		const base = active ? active.metadata : { schemaVersion: 1, generatedAt: null, summary: null, hiddenSeries: [], availability: {} };
		const titleDisplayEnabled = options.enabled !== false && (options.useSyobocal !== false ||
			options.dramaSources?.bangumi === true || options.dramaSources?.wikipedia === true);
		const availability = { ...base.availability, dictionaryStatus: dictionary, titleDisplayEnabled,
			technical: { ...base.availability.technical, ...prog?.state, ...prog?.runtime } };
		if (dictionary && options.useSyobocal !== false) {
			availability.dictionary = dictionary.usable ? 'ready' : dictionary.phase;
			if (!dictionary.usable || dictionary.phase === 'failed' || dictionary.phase === 'updating') {
				availability.status = dictionary.usable ? (dictionary.phase === 'failed' ? 'stale' : 'updating') :
					dictionary.phase === 'preparing' ? 'updating' : active ? 'stale' : 'unavailable';
				availability.reason = 'dictionary-' + dictionary.phase;
				availability.message = dictionary.message;
			}
		}
		if (!active || building) {
			availability.status = 'updating';
			availability.reason = 'series-preparing';
			availability.message = active ? 'シリーズ情報を再生成しています。前回の結果を表示しています。' :
				(options.useSyobocal !== false && dictionary?.message) || 'シリーズ情報を準備しています。';
		}
		if (lastError) {
			availability.status = active ? 'stale' : 'unavailable';
			availability.reason = 'series-projection-failed';
			availability.message = lastError;
		}
		if (options.enabled === false) {
			availability.status = 'disabled';
			availability.reason = 'syobocal-disabled';
			availability.message = 'しょぼいカレンダーの情報利用は設定でOFFになっています。';
		}
		const manualPending = latestManualGeneration > (base.manualGeneration || 0);
		if (manualPending) availability.message = '補正を保存しました。シリーズ情報への反映を待っています。';
		return { ...base, generation: active?.generation || 0, building: !!building, manualPending, availability };
	}

	function rpc(record, command, input) {
		return new Promise((resolve, reject) => {
			const id = ++record.sequence;
			record.pending.set(id, { resolve, reject });
			record.worker.postMessage({ id, command, input, generation: record.generation });
		});
	}
	function browseWithoutProjection(input) {
		return new Promise((resolve, reject) => {
			const worker = new Worker(path.join(__dirname, 'series-worker.js'), { workerData: { options: dictionaryOptions, dictionaryBrowse: input } });
			worker.once('message', message => {
				if (message.error) reject(Object.assign(new Error(message.error.message), message.error));
				else resolve(Buffer.from(message.body));
			});
			worker.once('error', reject);
			worker.once('exit', code => reject(new Error('辞書参照を完了できませんでした (code ' + code + ')')));
		});
	}
	const writes = new Set(['setMp4Override', 'setManualOverride', 'setManualOverrides', 'removeManualOverride', 'removeWorkRule', 'setSeriesHidden']);
	async function request(command, input = {}) {
		// Hover reads the published projection without scheduling a refresh.
		if (command === 'view' && input.mode === 'events' && input.publishedOnly === true) {
			const record = active;
			const current = status();
			if (!record || !current.availability.titleDisplayEnabled) {
				return Buffer.from(JSON.stringify({ ...current, series: [], attention: [] }));
			}
			const result = JSON.parse(await rpc(record, command, input));
			return Buffer.from(JSON.stringify({ ...result, availability: current.availability }));
		}
		if (command === 'browseDictionary') return active ? rpc(active, command, input) : browseWithoutProjection(input);
		if (['listLocalSeries', 'createLocalSeries', 'removeLocalSeries'].includes(command)) {
			const store = require('./series-manual-store').createSeriesManualStore({ path: options.manualPath });
			if (options.enabled === false) throw Object.assign(new Error('シリーズ機能は無効です'), { statusCode: 403 });
			if (command === 'listLocalSeries') {
				const recorded = JSON.parse(await fs.promises.readFile(options.ledgerPaths.recorded, 'utf8'));
				if (!Array.isArray(recorded)) throw new Error('recorded ledger must be an array');
				return Buffer.from(JSON.stringify({ schemaVersion: 1, results: store.listLocalSeries(input.q || '', recorded), manualGeneration: store.getGeneration() }));
			}
			const result = command === 'createLocalSeries' ? store.createLocalSeries(input.title) : store.removeLocalSeries(input.ids, input.manualGeneration);
			latestManualGeneration = Math.max(latestManualGeneration, store.getGeneration());
			failedSignature = null; await refresh(true); notify();
			return Buffer.from(JSON.stringify({ schemaVersion: 1, result: { ...result, manualGeneration: store.getGeneration() } }));
		}
		await refresh();
		if (command === 'status') return Buffer.from(JSON.stringify(status()));
		if (building?.delta) await building.done;
		const record = active;
		if (!record) {
			if (command === 'searchTitles') {
				if (options.enabled === false) throw Object.assign(new Error('シリーズ機能は無効です'), { statusCode: 403 });
				const store = require('./series-manual-store').createSeriesManualStore({ path: options.manualPath });
				return Buffer.from(JSON.stringify({ schemaVersion: 1, results: input.kind === 'tid' ? [] : store.listLocalSeries(input.q || '').slice(0, 20) }));
			}
			if (command === 'view') return Buffer.from(JSON.stringify({ ...status(), series: [], attention: [] }));
			throw Object.assign(new Error('シリーズ情報を準備中です'), { statusCode: 503 });
		}
		if (writes.has(command) || command === 'previewManualSelection') {
			const operation = mutation.then(async () => {
				if (!active) throw Object.assign(new Error('シリーズ情報を準備中です'), { statusCode: 503 });
				const result = await rpc(active, command, input);
				if (writes.has(command)) { failedSignature = null; await refresh(true); notify(); }
				return result;
			});
			mutation = operation.catch(() => {});
			return operation;
		}
		if (command === 'view' && input.generation && input.generation !== record.generation) throw conflict();
		return rpc(record, command, input);
	}
	// Renames need the latest links, so wait for a rebuild instead of refusing. Give up only
	// when no rebuild is coming: the feature is off, the service closed, or the rebuild failed.
	async function getCurrentProjection(command, input) {
		for (;;) {
			if (closed) throw Object.assign(new Error('シリーズ情報の処理を終了しました。'), { statusCode: 503 });
			if (options.enabled === false) throw Object.assign(new Error('シリーズ機能は無効です'), { statusCode: 403 });
			await refresh();
			const record = active;
			const revision = record?.generation;
			const settled = async () => {
				const current = await signature();
				return !!record && active === record && record.generation === revision && !building &&
					!status().manualPending && isCurrent(record, current);
			};
			if (await settled()) {
				const result = JSON.parse(await rpc(record, command, input));
				if (await settled()) return result;
			} else if (!building && lastError) {
				throw Object.assign(new Error('シリーズ情報を更新できませんでした。' + lastError), { statusCode: 503 });
			}
			await sleep(200);
		}
	}
	async function getCurrentSeries(id) {
		const { series: rows } = await getCurrentProjection('view', { mode: 'series', id });
		const series = rows.find(item => item.id === id);
		if (!series) throw Object.assign(new Error('指定されたシリーズが見つかりません。'), { statusCode: 404 });
		return series;
	}
	return {
		request, getCurrentSeries,
		async getCurrentRenameCandidates() {
			return (await getCurrentProjection('renameCandidates', {})).entries;
		},
		async getCurrentMp4RenameCandidates(seriesId) {
			return (await getCurrentProjection('mp4RenameCandidates', { seriesId })).entries;
		},
		invalidate() { failedSignature = null; return refresh(true); },
		timingChanged() { return refresh(true); },
		reloadDictionary() { failedSignature = null; return refresh(true); },
		dramaSettled() { return refresh(true); },
		getBackfillRequests() { return active?.backfill || []; },
		close() {
			closed = true;
			clearTimeout(retryTimer);
			clearTimeout(periodicTimer);
			clearTimeout(dramaTimer);
			for (const record of workers) record.worker.terminate();
		},
		getSnapshot() { return status(); }
	};
}

module.exports = { createSeriesService, sourceState, fullSlot, periodicDelay };
