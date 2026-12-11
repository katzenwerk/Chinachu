'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const test = require('node:test');

test('display titles use confirmed series, handle missing data, and retain the EPG heading', async function () {
	const { buildSeriesTitleIndex, detailTitlePresentation } = await import('../next-web/services/program-title.js');
	const episode = (key, number, dictionarySubtitle, confirmed = true) => ({
		confirmed, number, dictionarySubtitle, events: [{ key, episode: 99 }]
	});
	const snapshot = {
		series: [
			{ id: 'bangumi:123', title: '作品', episodes: [
				episode('all', 12, '最後の約束'), episode('number', 0.5, null), episode('subtitle', null, '特別編'),
				episode('work-only', 5, '未確定の副題', false), episode('multiple', 12, '前編'), episode('multiple', 13, '後編')
			] },
			{ id: 'syobocal:10', title: '作品 ＃12・13', episodes: [episode('same', 12, null), episode('same', 13, null)] }
		],
		attention: [{ events: [{ key: 'unconfirmed' }] }]
	};
	assert.deepStrictEqual(Object.fromEntries(buildSeriesTitleIndex(snapshot)), {
		all: '作品 #12 最後の約束', number: '作品 #0.5', subtitle: '作品 特別編',
		'work-only': '作品', multiple: '作品 #12・13 前編 / 後編', same: '作品 ＃12・13'
	});
	assert.strictEqual(buildSeriesTitleIndex({ ...snapshot, availability: { status: 'disabled' } }).size, 0);
	assert.strictEqual(buildSeriesTitleIndex({ ...snapshot, availability: { titleDisplayEnabled: false } }).size, 0);
	assert.deepStrictEqual(detailTitlePresentation('＜放送枠＞作品', '作品 #12'), { title: '作品 #12', epgTitle: '＜放送枠＞作品' });
	assert.deepStrictEqual(detailTitlePresentation('作品', '作品'), { title: '作品', epgTitle: null });
	assert.deepStrictEqual(detailTitlePresentation('作品', null), { title: '作品', epgTitle: null });
});

test('Home recorded-card menus use the same series context and actions as recorded results', async function () {
	const { buildSeriesEventIndex, buildSeriesIdentificationIndex, recordedSeriesContext, seriesEventHref } =
		await import('../next-web/services/series-event-model.js');
	const { buildSeriesTitleIndex } = await import('../next-web/services/program-title.js');
	const source = fs.readFileSync(path.join(__dirname, '../next-web/pages/home-page.js'), 'utf8');
	const item = { key: 'broadcast', recordedId: 'file', title: 'Recorded' };
	const event = { key: item.key, resolution: { manual: { active: true } } };
	const snapshot = { series: [{ id: 'syobocal:1', tid: 1, episodes: [{ confirmed: true, number: 2, events: [event] }] }] };
	const card = { dataset: { recordedKey: item.key }, closest: () => card };
	const handlers = new Map();
	const content = { contains: node => node === card,
		addEventListener: (type, callback) => handlers.set(type, callback),
		removeEventListener: type => handlers.delete(type) };
	const panel = { querySelector: selector => selector === '.home-recorded-content' ? content : null };
	let rendered;
	const ready = new Promise(resolve => { rendered = resolve; });
	let opened, hoverDismissed = false, keys, actions;
	const detail = [], window = { location: {} };
	const sandbox = {
		document: { createElement: () => ({ children: [], replaceChildren() {} }) }, AbortController, window,
		RECENT_RECORDED_DISPLAY_LIMIT: 10, RECENT_RECORDED_FETCH_LIMIT: 50,
		createRecentRecordedSection: () => panel,
		loadRecordedResultsPage: async () => ({ items: [item] }),
		buildRecentRecordedModels: () => { rendered(); return []; },
		loadSeriesProjection: async ({ eventKeys }) => { keys = eventKeys; return snapshot; },
		subscribeMatchNotifications: () => () => {}, subscribeSeriesNotifications: () => () => {},
		dismissProgramHover: () => { hoverDismissed = true; },
		buildSeriesEventIndex, buildSeriesIdentificationIndex, buildSeriesTitleIndex, recordedSeriesContext, seriesEventHref,
		isActive: () => true, openDetail: (...args) => detail.push(args),
		createRecordedContextMenu: menu => { actions = menu; }
	};
	vm.runInNewContext(source.slice(source.indexOf('function mountRecentRecordedSection'),
		source.indexOf('export function createHomeStorageWarningRenderer')), sandbox);
	const dispose = sandbox.mountRecentRecordedSection({ replaceChildren() {} }, () => true, context => { opened = context; });
	try {
		await ready;
		handlers.get('contextmenu')({ type: 'contextmenu', target: card, preventDefault() {} });
		assert.strictEqual(keys.join(','), item.key);
		assert.strictEqual(hoverDismissed, true);
		assert.strictEqual(opened.seriesContext.seriesId, 'syobocal:1');
		assert.strictEqual(opened.seriesContext.manual, true);
		assert.strictEqual(recordedSeriesContext(item, new Map()).eventKey, item.key);
		vm.runInNewContext(source.slice(source.indexOf('  const recentRecordedMenu ='),
			source.indexOf('  function openHomeContext')), sandbox);
		actions.onAction('series-view', opened);
		assert.strictEqual(window.location.hash, '#series?tab=recordings&id=syobocal%3A1&event=broadcast');
		for (const action of ['series-change', 'series-episode', 'series-remove']) {
			actions.onAction(action, opened);
			assert.deepStrictEqual(detail.at(-1).slice(0, 3), ['file', 'broadcast', action]);
		}
	} finally { dispose(); }
});

async function checkContextMenus() {
	// Minimal DOM for the existing menus: no browser, server, timers or real actions.
	class Element {
		constructor(tag, document) { this.tag = tag; this.document = document; this.children = []; this.style = {}; this.dataset = {}; this.listeners = new Map(); this.hidden = false; this.disabled = false; this.attributes = {}; const classes = new Set(); this.classList = { toggle: (name, force) => force ? classes.add(name) : classes.delete(name), contains: name => classes.has(name) }; }
		setAttribute(key, value) { this.attributes[key] = value; }
		set innerHTML(html) {
			this.children = [];
			for (const match of html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>|<(?:div|hr)([^>]*role="separator"[^>]*)>/g)) {
				const attrs = match[1] ?? match[3], child = new Element(match[1] === undefined ? 'separator' : 'button', this.document);
				child.hidden = /\bhidden\b/.test(attrs); child.disabled = /\bdisabled\b/.test(attrs);
				child.dataset.action = /data-action="([^"]+)"/.exec(attrs)?.[1];
				child.textContent = (match[2] || '').replace(/<[^>]+>/g, '');
				this.append(child);
			}
		}
		append(...items) { for (const item of items) { item.parent = this; this.children.push(item); } }
		contains(item) { return this === item || this.children.some(child => child.contains(item)); }
		querySelector(selector) { return selector.includes('separator') ? this.children.find(child => child.tag === 'separator') : this.children.find(child => child.dataset.action === /data-action="([^"]+)"/.exec(selector)?.[1]); }
		querySelectorAll() { return this.children.filter(child => child.tag === 'button'); }
		closest() { return this.tag === 'button' ? this : null; }
		getBoundingClientRect() { return { left: parseFloat(this.style.left) || 0, top: parseFloat(this.style.top) || 0, right: 200, bottom: 40, width: 200, height: this.children.filter(child => !child.hidden).length * 20 }; }
		focus() { this.document.activeElement = this; }
		blur() { this.document.activeElement = this.document.body; }
		remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
		addEventListener(type, listener) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(listener); }
		removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
		emit(type, values = {}) { const event = { target: this, preventDefault() {}, stopPropagation() {}, ...values }; for (const listener of this.listeners.get(type) || []) listener(event); }
	}
	const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
	const modules = ['home-program-context-menu', 'recorded-context-menu', 'series-context-menu', 'rules-context-menu'];
	for (const name of modules) {
		const document = new Element('document'); document.document = document;
		document.createElement = tag => new Element(tag, document);
		document.body = document.createElement('body'); document.activeElement = document.body;
		const window = new Element('window', document); window.innerWidth = 800; window.innerHeight = 800;
		const requests = [], actions = [], details = [];
		const deletionListeners = new Set(), deleting = new Set(), deletions = [];
		const sandbox = { document, window, AbortController, viewportCssPixels: value => `${value}px`,
			loadProgramActionContext: id => { const request = { id, ...deferred() }; requests.push(request); return request.promise; },
			reservationActionLabel: action => action || '', seriesCorrectionActions: () => [],
			isRecordedResultPlayable: () => true, openProgramDetailDialog: item => details.push(item),
			isRecordedDeletionPending: id => deleting.has(id),
			subscribeRecordedDeletions(listener) { deletionListeners.add(listener); listener(); return () => deletionListeners.delete(listener); },
			deleteRecordedFromContext(item, { signal }) {
				const request = { item, signal, ...deferred() };
				deletions.push(request); return request.promise;
			} };
		const source = fs.readFileSync(path.join(__dirname, `../next-web/components/${name}.js`), 'utf8')
			.replace(/^import .*;\n/gm, '').replace(/export function /g, 'function ');
		vm.runInNewContext(source, sandbox);
		const factory = Object.values(sandbox).find(value => typeof value === 'function' && value.name.startsWith('create'));
		const menu = factory({ enableFilter: true, onAction: (action, item) => actions.push({ action, item }),
			prepareItem: name === modules[1] ? item => { const request = { id: item.id, ...deferred() }; requests.push(request); return request.promise; } : undefined,
			resolveRule: (item, context) => { assert.ok(context.detail.rules); return context.model.actions.rule; } });
		const root = document.body.children[0], submenu = document.body.children[1];
		const state = () => JSON.stringify(root.children.map(child => [child.dataset.action, child.hidden, child.disabled, child.textContent]));
		const item = id => ({ id, title: id, uid: id, enabled: true, program: {}, event: { key: id }, seriesId: 'syobocal:1' });
		const context = { detail: { rules: [] }, model: { actions: { reservation: 'skip', stopRecording: null, rule: { mode: 'create' } },
			media: { liveModel: null }, phase: { key: 'reserved' } }, seriesContext: null };
		const readyItem = id => name === modules[0] ? context : item(id);
		if (name === modules[0] || name === modules[1]) {
			const first = menu.open(item('first'), { x: 790, y: 790 });
			assert.strictEqual(root.hidden, true);
			const second = menu.open(item('second'), { x: 790, y: 790 });
			await Promise.resolve();
			requests[1].resolve(readyItem('second')); await second;
			assert.strictEqual(root.hidden, false);
			const shown = state(), position = JSON.stringify(root.style);
			requests[0].resolve(readyItem('first')); await first;
			assert.strictEqual(state(), shown); assert.strictEqual(JSON.stringify(root.style), position);
			root.emit('click', { target: root.querySelector('[data-action="detail"]') });
			assert.strictEqual(name === modules[0] ? details[0].id : actions[0].item.id, 'second');
			for (const cancel of [() => document.emit('keydown', { key: 'Escape' }),
				() => document.emit('pointerdown', { target: document.body }),
				() => window.emit('scroll', { target: document.body }), () => window.emit('resize')]) {
				const ready = menu.open(item('cancelled'), { x: 30, y: 30 }); cancel();
				await Promise.resolve();
				requests.at(-1).resolve(readyItem('cancelled')); await ready; assert.strictEqual(root.hidden, true);
			}
		}
		const opening = menu.open(item('final'), { x: 790, y: 790 });
		await Promise.resolve();
		if (requests.length) requests.at(-1).resolve(readyItem('final'));
		await opening;
		assert.strictEqual(root.hidden, false);
		document.emit('keydown', { key: 'ArrowDown' });
		assert.strictEqual(document.activeElement, root.children.find(child => child.tag === 'button' && !child.disabled && !child.hidden));
		window.emit('scroll', { target: root }); assert.strictEqual(root.hidden, false);
		if (submenu) {
			const filter = root.querySelector('[data-action="filter"]'); filter.focus();
			document.emit('keydown', { key: 'ArrowRight' }); assert.strictEqual(submenu.hidden, false);
			window.emit('scroll', { target: submenu }); assert.strictEqual(root.hidden, false);
			document.emit('keydown', { key: 'ArrowLeft' }); assert.strictEqual(submenu.hidden, true);
			assert.strictEqual(document.activeElement, filter);
		}
		document.emit('keydown', { key: 'Escape' }); assert.strictEqual(root.hidden, true);
		menu.destroy(); assert.strictEqual(document.body.children.length, 0);
		if (name === modules[1]) {
			const direct = factory({ onAction() {} });
			const first = { ...item('known'), recordedId: 'recorded-a' };
			const second = { ...item('other'), recordedId: 'recorded-b' };
			direct.open(first, { x: 30, y: 30 });
			const directMenu = document.body.children[0];
			assert.strictEqual(directMenu.hidden, false);
			const button = directMenu.querySelector('[data-action="delete"]');
			directMenu.emit('click', { target: button });
			assert.strictEqual(deletions[0].item, first);
			deleting.add(first.recordedId);
			deletionListeners.forEach(listener => listener());
			assert.ok(button.disabled && button.classList.contains('is-running'));
			directMenu.emit('click', { target: button });
			assert.strictEqual(deletions.length, 1);
			direct.open(second, { x: 30, y: 30 });
			assert.strictEqual(button.disabled, false);
			assert.strictEqual(deletions[0].signal.aborted, true);
			direct.open(first, { x: 30, y: 30 });
			assert.ok(button.disabled && button.classList.contains('is-running'));
			deletions[0].resolve(null);
			await Promise.resolve();
			assert.strictEqual(directMenu.hidden, false);
			direct.destroy();
			assert.strictEqual(deletionListeners.size, 0);
		}
		for (const listeners of [...document.listeners.values(), ...window.listeners.values()]) assert.strictEqual(listeners.size, 0);
	}
	// Repeated opening requests share a pending detail read and reuse known series data.
	let reads = 0, pending = deferred();
	const service = { loadProgramDetail: () => { reads++; return pending.promise; },
		buildProgramDetailModel: () => ({ eventKey: 'known' }),
		loadSeriesProjection: () => { throw new Error('Known series information must not be fetched again'); } };
	const actionSource = fs.readFileSync(path.join(__dirname, '../next-web/services/program-actions.js'), 'utf8');
	vm.runInNewContext(actionSource.slice(actionSource.indexOf('const pendingActionDetails'), actionSource.indexOf('function validTitle')).replace('export async function ', 'async function '), service);
	const known = { eventKey: 'known' };
	const first = service.loadProgramActionContext('same', known), second = service.loadProgramActionContext('same', known);
	assert.strictEqual(reads, 1); pending.resolve({ program: {} });
	assert.strictEqual((await first).seriesContext, known); await second;
	pending = deferred(); const fresh = service.loadProgramActionContext('same', known);
	assert.strictEqual(reads, 2); pending.resolve({ program: {} }); await fresh;
	// A confirmation belongs to the initiating view. A submitted request does not.
	let preflight = deferred(), confirmations = 0;
	const firstRequestStarted = deferred();
	const inFlight = new Map();
	const results = [];
	const state = {
		window: { location: { hash: '#series' }, confirm() { confirmations++; return true; } },
		crypto: require('node:crypto').webcrypto,
		loadProgramDetail: () => preflight.promise,
		buildProgramDetailModel: value => value,
		deleteRecordedProgram(id, token) {
			const request = { token, ...deferred() };
			inFlight.set(id, request);
			if (id === 'recorded-a') firstRequestStarted.resolve();
			return request.promise;
		}
	};
	const source = fs.readFileSync(path.join(__dirname, '../next-web/services/recorded-delete-action.js'), 'utf8')
		.replace(/^import .*;\n/gm, '').replace(/export function /g, 'function ');
	vm.runInNewContext(source, state);
	state.subscribeRecordedDeletionResults(result => results.push(result));
	let pendingPhases;
	state.subscribeRecordedDeletions(operations => { pendingPhases = Array.from(operations, operation => operation.phase); });
	const recording = { recordedId: 'recorded-a', title: '番組A' };
	const model = { title: recording.title, actions: { deleteRecording: recording } };
	const abandoned = state.deleteRecordedFromContext(recording);
	state.window.location.hash = '#recorded';
	preflight.resolve(model);
	assert.strictEqual(await abandoned, null);
	assert.strictEqual(confirmations, 0);
	assert.strictEqual(inFlight.size, 0);

	preflight = deferred();
	const controller = new AbortController();
	const deletion = state.deleteRecordedFromContext(recording, { signal: controller.signal });
	assert.strictEqual(await state.deleteRecordingFromDetail({ ...recording, confirmed: true }), null);
	preflight.resolve(model);
	await firstRequestStarted.promise;
	controller.abort();
	assert.strictEqual(state.isRecordedDeletionPending(recording.recordedId), true);
	assert.deepStrictEqual(pendingPhases, ['requesting']);
	state.receiveRecordedDeletionProgress({ token: 'another-tab', phase: 'deleting' });
	assert.deepStrictEqual(pendingPhases, ['requesting']);
	const token = inFlight.get('recorded-a').token;
	state.receiveRecordedDeletionProgress({ token, phase: 'lock-waiting' });
	assert.deepStrictEqual(pendingPhases, ['lock-waiting']);
	const secondDeletion = state.deleteRecordingFromDetail({ recordedId: 'recorded-b', title: '番組B', confirmed: true });
	assert.strictEqual(inFlight.size, 2);
	state.receiveRecordedDeletionProgress({ token, phase: 'deleting' });
	assert.deepStrictEqual(pendingPhases, ['deleting', 'requesting']);
	inFlight.get('recorded-a').resolve({ message: '削除しました。' });
	inFlight.get('recorded-b').reject(Object.assign(new Error('履歴を更新できませんでした。'), { details: { result: { fileDeleted: true } } }));
	await Promise.all([deletion, secondDeletion]);
	assert.deepStrictEqual(results.map(result => result.level), ['activity', 'warning']);
	assert.deepStrictEqual(pendingPhases, []);
	assert.strictEqual(state.isRecordedDeletionPending(recording.recordedId), false);
}

async function checkMaintenanceState() {
	const source = fs.readFileSync(path.join(__dirname, '../next-web/components/recorded-maintenance-dialog.js'), 'utf8');
	function section(text, start, end) {
		const begin = text.indexOf(start), finish = text.indexOf(end, begin);
		assert.ok(begin >= 0 && finish > begin);
		return text.slice(begin, finish);
	}
	function dialogState() {
		const timers = new Map(), alerts = [];
		let sequence = 0, close;
		const context = vm.createContext({
			state: null, pendingInput: null, disposed: false, error: '', timer: null, failures: {}, analysisOpen: null,
			id: 'recorded-a', controller: { signal: {}, abort() {} }, STEP_LABELS: { failed: '失敗' },
			render() {}, updated: async () => {}, pending: false,
			dialog: { addEventListener(event, fn) { assert.strictEqual(event, 'close'); close = fn; }, remove() {} },
			document: { createElement: () => ({ setAttribute() {} }) },
			body: { append: message => alerts.push(message.textContent) },
			window: { clearTimeout: id => timers.delete(id), setTimeout(fn, delay) {
				assert.strictEqual(delay, 1500); timers.set(++sequence, fn); return sequence;
			} }
		});
		vm.runInContext(section(source, '  function accept(', '  async function updated(') +
			section(source, '  function planPoll(', '  async function perform(') +
			section(source, '    function progress(', '    function row(') +
			section(source, "  dialog.addEventListener('close'", '  document.body.append(dialog)'), context);
		return { context, timers, alerts, close: () => close() };
	}
	const queued = { job: { action: 'run', status: 'queued', createdAt: 1,
		tasks: { ts: { selected: true } }, stages: {}, waitReason: 'recording' } };
	const first = dialogState(), c = first.context;
	c.loadRecordedMaintenance = async () => { throw new Error('通信エラー'); };
	await c.poll(); // Initial acquisition can fail before a job state is known.
	assert.strictEqual(first.timers.size, 1);
	c.loadRecordedMaintenance = async () => queued;
	await first.timers.values().next().value();
	assert.strictEqual(c.error, '');
	c.loadRecordedMaintenance = async () => { throw new Error('通信エラー'); };
	await first.timers.values().next().value();
	assert.strictEqual(first.timers.size, 1);
	c.loadRecordedMaintenance = async () => queued;
	await first.timers.values().next().value();
	assert.strictEqual(c.error, '');
	const failed = { job: { ...queued.job, status: 'failed', message: '待機期限切れ',
		stages: { ts: { state: 'failed', message: '解析失敗理由' } } } };
	const reopened = dialogState();
	reopened.context.loadRecordedMaintenance = async () => failed;
	await reopened.context.poll();
	assert.strictEqual(reopened.context.failures.ts, '解析失敗理由');
	vm.runInContext(section(source, "    if (error || state?.job?.status === 'failed'", '    if (refreshError)'), reopened.context);
	assert.deepStrictEqual(reopened.alerts, ['待機期限切れ']);
	assert.strictEqual(reopened.timers.size, 0);
	let respond;
	c.loadRecordedMaintenance = () => new Promise(resolve => { respond = resolve; });
	const inFlight = c.poll();
	first.close(); respond(queued); await inFlight;
	assert.strictEqual(first.timers.size, 0);
	assert.strictEqual(c.disposed, true);

	// Read the actual status callback and serializer without running Operator or any jobs.
	const operator = fs.readFileSync(path.join(__dirname, '../app-operator.js'), 'utf8');
	const backend = vm.createContext({ shutdownStarted: false, recording: [], activeRecordingOutputs: new Set(),
		guard: 0, postProcessingDelay: () => backend.guard,
		recordedMaintenance: { isBusy: () => false }, matchLedgerProcess: null,
		activeDurationProbes: new Set(), pendingRecordedLedgerWrites: 0,
		recordedThumbnailGenerator: { getState: () => ({ active: null }) } });
	vm.runInContext('options = { ' + section(operator, '\tdelay: ts => {', '\tprobe:') + '};', backend);
	assert.strictEqual(backend.options.waitReason(true), null);
	backend.recording.push({});
	assert.strictEqual(backend.options.delay(true), 0);
	assert.strictEqual(backend.options.waitReason(true), null);
	assert.strictEqual(backend.options.waitReason(false), null);
	backend.recording.length = 0; backend.guard = 1000;
	assert.strictEqual(backend.options.delay(false), 1000);
	assert.strictEqual(backend.options.waitReason(true), null);
	assert.strictEqual(backend.options.waitReason(false), 'recording-transition');
	backend.guard = 0; backend.matchLedgerProcess = {};
	assert.strictEqual(backend.options.waitReason(true), 'post-processing');
	Object.assign(backend, { saved: () => ({}), thumb: () => ({ getStatus: () => ({}) }), files: { roots: () => [] } });
	const maintenance = fs.readFileSync(path.join(__dirname, '../lib/recorded-maintenance.js'), 'utf8');
	vm.runInContext(section(maintenance, '  function snapshot(', '  function state('), backend);
	const target = { identity: 'fixture' };
	assert.strictEqual(backend.snapshot(target, { ...queued.job, target }).job.waitReason, 'post-processing');
	assert.strictEqual(backend.snapshot(target, { ...failed.job, target }).job.waitReason, null);

	// Automatic TS selection and five-minute recording-limit calculation use
	// ledger metadata only; no actual recording files are opened.
	const auto = require('../lib/recorded-auto-analysis');
	const now = Date.UTC(2026, 10, 7);
	const available = [
		{ id: 'older', recorded: '/recordings/older.ts', end: now - 2000 },
		{ id: 'newer', recorded: '/recordings/newer.ts', end: now - 1000 },
		{ id: 'done', recorded: '/recordings/done.ts', end: now - 3000,
			savedTsAnalysis: { result: { status: 'NO_FINDINGS', completed: true } } }
	];
	const automatic = auto.summarize(available, now);
	assert.deepStrictEqual(automatic.counts, { completed: 1, remaining: 2, failed: 0, suspect: 0, openIssues: 0 });
	assert.strictEqual(automatic.candidate.id, 'newer');
	assert.strictEqual(auto.summarize(available, now, entry => entry.id === 'newer').candidate.id, 'older');
	const active = [{ id: 'active', end: now + 120000 }];
	assert.strictEqual(auto.peakRecordings(active,
		[{ id: 'next', start: now + 120000, end: now + 240000 }], () => false, now), 1);
	assert.strictEqual(auto.peakRecordings(active,
		[{ id: 'next', start: now + 60000, end: now + 240000 }], () => false, now), 2);

	// Distinguish a completed clean result, a quality finding, and processing progress.
	const warningSource = fs.readFileSync(path.join(__dirname, '../next-web/services/recorded-result-warnings.js'), 'utf8')
		.replace("from './ts-analysis-review.js'", `from '${require('url').pathToFileURL(path.join(__dirname, '../next-web/services/ts-analysis-review.js')).href}'`);
	const { savedTsResultInfo, recordedResultWarnings, recordingPostProcessingStates, seriesRecordingStatuses,
		seriesRecordingIndicator } = await import('data:text/javascript;base64,' + Buffer.from(warningSource).toString('base64'));
	const clean = { result: { status: 'NO_FINDINGS', completed: true, ccErrorEvents: 0, pcrGapEvents: 0 } };
	assert.strictEqual(savedTsResultInfo(clean).findings, false);
	assert.ok(!recordedResultWarnings({ savedTsAnalysis: clean }).some(item => item.key === 'saved-ts'));
	for (const field of ['ccErrorEvents', 'pcrGapEvents']) {
		const suspect = { result: { status: 'SUSPECT', completed: true, [field]: 1 } };
		assert.strictEqual(savedTsResultInfo(suspect).findings, true);
		assert.ok(recordedResultWarnings({ savedTsAnalysis: suspect }).some(item => item.key === 'saved-ts'));
	}
	const probe = { current: true, status: 'RECORDED', recordedId: 'probe' };
	const pending = { current: true, status: 'RECORDED', recordedId: 'pending' };
	const taskSnapshot = { waiting: [{ id: 'probe', type: 'ffprobe' }, { id: 'probe', type: 'thumbnail' },
		{ id: 'pending', type: 'ts' }], running: [{ id: 'probe', type: 'ffprobe' }] };
	const jobs = recordingPostProcessingStates(taskSnapshot);
	const grey = seriesRecordingStatuses(probe, jobs.get('probe'));
	assert.deepStrictEqual(grey.map(({ label, tone }) => [label, tone]), [['ffprobe実行中', 'muted'], ['サムネイル待ち', 'muted']]);
	assert.strictEqual(seriesRecordingIndicator(grey), 'muted');
	assert.strictEqual(seriesRecordingStatuses(pending, jobs.get('pending'))[0].label, 'TS解析待ち');
	assert.strictEqual(seriesRecordingStatuses(pending, undefined, true)[0].label, 'TS解析未完了');
	assert.deepStrictEqual(seriesRecordingStatuses(pending), []);
	assert.equal(seriesRecordingIndicator(seriesRecordingStatuses({ ...pending, savedTsAnalysis: clean }, undefined, true)), null);
	const interrupted = { ...pending, savedTsAnalysis: { result: { status: 'CANCELLED', completed: false } }, tsDrop: { completed: false } };
	assert.strictEqual(seriesRecordingIndicator(seriesRecordingStatuses(interrupted)), 'muted');
	const processingError = seriesRecordingStatuses({ ...pending, savedTsAnalysis: { result: { status: 'ERROR', error: 'fixture' } } });
	assert.deepStrictEqual(processingError.map(({ label, kind }) => [label, kind]), [['TS解析失敗', 'processing-error']]);
	const mixed = seriesRecordingStatuses({ ...probe, mirakurunDrop: { dropTotal: 3 } }, jobs.get('probe'), true);
	assert.strictEqual(seriesRecordingIndicator(mixed), 'warning');
	for (const unavailable of [{ deleted: true }, { fileMissing: { recordedId: 'probe' } },
		{ current: false }, { recordingPathMissing: true }, { operatorResumePending: true }]) {
		assert.ok(!seriesRecordingStatuses({ ...probe, ...unavailable }, jobs.get('probe'), true)
			.some(item => item.kind === 'post-processing'));
	}
	assert.deepStrictEqual(seriesRecordingStatuses(probe, jobs.get('probe'), true, true), []);
	const { programHoverInfo, programHoverTags } = await import('../next-web/components/program-hover.js');
	const hover = programHoverInfo({ title: 'Fixture', category: 'anime' }, { statusTones: true, statuses: ['録画済み', ...mixed] });
	const chips = programHoverTags(hover);
	assert.strictEqual(chips.get('録画済み'), null);
	assert.strictEqual(chips.get('Mirakurun: 3'), 'warning');
	assert.strictEqual(chips.get('サムネイル待ち'), 'muted');
	assert.strictEqual(programHoverTags(programHoverInfo({}, { statuses: mixed })).get('Mirakurun: 3'), null);
	const seriesSource = fs.readFileSync(path.join(__dirname, '../next-web/pages/series-page.js'), 'utf8');
	const element = () => ({ children: [], dataset: {}, classes: new Set(), append(...nodes) { this.children.push(...nodes); },
		setAttribute() {}, removeAttribute() {}, addEventListener() {} });
	const logoContext = vm.createContext({ document: { createElement: () => {
		const node = element();
		node.classList = { toggle: (name, on) => on ? node.classes.add(name) : node.classes.delete(name) };
		return node;
	} }, window: { matchMedia: () => ({ matches: false }) }, MOBILE_QUERY: '',
	seriesRecordingStatuses, seriesRecordingIndicator, programHoverInfo, setProgramHover: (button, info) => { button.hover = info; },
	seriesEventContext: () => ({}), dateTime: () => '', text: (value, fallback) => value || fallback,
	createChannelLogo: () => ({ element: element() }) });
	vm.runInContext(section(seriesSource, 'const eventLogoUpdates', 'function seriesEventContext') +
		section(seriesSource, 'function eventRecordingStatuses(', 'function eventTimeLabel('), logoContext);
	let currentJobs = { tasks: jobs, sourceMissing: new Set() };
	const logoEvent = { key: 'fixture', recordings: [{ ...probe, statusLabel: '録画済み' }] };
	const wrapper = logoContext.appendEventLogo(element(), logoEvent, { getRecordingJobs: () => currentJobs });
	const button = wrapper.children[0], indicator = button.children[1];
	assert.ok(!indicator.hidden && indicator.classes.has('is-muted'));
	assert.match(indicator.innerHTML, /#icon-alert/);
	assert.strictEqual(programHoverTags(button.hover).get('サムネイル待ち'), 'muted');
	logoContext.button = button;
	currentJobs = { tasks: new Map(), sourceMissing: new Set() };
	vm.runInContext('eventLogoUpdates.get(button)()', logoContext);
	assert.strictEqual(indicator.hidden, true);
	assert.strictEqual(programHoverTags(button.hover).has('サムネイル待ち'), false);

	// The compact monitor mode reads all actual queues without the dashboard's thumbnail scan.
	const operatorJobs = vm.createContext({
		recordedMaintenance: { monitorState: ({ pendingLimit }) => {
			assert.strictEqual(pendingLimit, Infinity);
			return { pendingJobs: [{ id: 'manual', type: 'ts' }], autoTsId: 'active', autoTsPaused: false };
		} },
		recordedThumbnailGenerator: { getState: () => ({ active: 'thumbnail' }), getPendingJobs: limit => {
			assert.strictEqual(limit, Infinity);
			return [{ id: 'queued-thumb' }];
		}, getSourceMissingIds: () => ['missing'] },
		durationProbeQueue: [{ filePath: 'probe' }], activeDurationProbeJobs: new Map(),
		recordedForPath: filePath => ({ id: filePath }), nextAutoTsCandidate: () => ({ id: 'auto-next' }), autoTsAnalysisEnabled: true
	});
	vm.runInContext(section(operator, 'function postProcessingMonitorStatus(', 'function handleRecordedThumbnailRequest('), operatorJobs);
	const monitor = operatorJobs.postProcessingMonitorStatus(true);
	assert.deepStrictEqual(monitor.sourceMissing, ['missing']);
	assert.deepStrictEqual([...recordingPostProcessingStates(monitor)], [
		['manual', { ts: 'waiting' }], ['probe', { ffprobe: 'waiting' }], ['queued-thumb', { thumbnail: 'waiting' }],
		['auto-next', { ts: 'waiting' }], ['thumbnail', { thumbnail: 'running' }], ['active', { ts: 'running' }]
	]);
	operatorJobs.autoTsAnalysisEnabled = false;
	assert.strictEqual(recordingPostProcessingStates(operatorJobs.postProcessingMonitorStatus(true)).has('auto-next'), false);
	const api = fs.readFileSync(path.join(__dirname, '../api/script-recorded-auto-analysis.vm.js'), 'utf8');
	const apiResult = await new Promise((resolve, reject) => vm.runInNewContext(api, {
		request: { method: 'GET', type: 'json', query: { monitor: 'series' } }, define: { RECORDED_THUMBNAIL_SOCKET: '/fixture.sock' },
		storageRefreshIpc: { request: async (_options, payload) => {
			assert.strictEqual(payload.maintenanceAction, 'monitor-status');
			assert.strictEqual(payload.recordingJobsOnly, true);
			return monitor;
		} }, response: { head: status => { if (status !== 200) reject(new Error('HTTP ' + status)); },
			end: body => resolve(JSON.parse(body)), error: reject }
	}));
	assert.deepStrictEqual(apiResult, JSON.parse(JSON.stringify(monitor)));

	const project = require('../lib/series-projector');
	const event = { title: 'Fixture', channel: { id: 'fixture' }, start: now - 2000, end: now - 1000, seconds: 1 };
	const projection = project.projectSeries({ resolver: { resolve: () => ({ classification: 'unknown', candidates: [] }) }, recorded: [
		{ ...event, id: 'clean', recorded: '/recordings/clean.ts', savedTsAnalysis: clean },
		{ ...event, id: 'other', recorded: '/recordings/other.ts', mirakurunDrop: { dropTotal: 3 } }
	] });
	const projected = projection.unassigned[0].event;
	assert.deepStrictEqual(projected.recordingResults.clean.savedTsAnalysis, clean);
	assert.strictEqual(projected.recordingResults.other.savedTsAnalysis, null);
	assert.strictEqual(projected.recordingResults.other.mirakurunDrop.dropTotal, 3);
	const serviceSource = fs.readFileSync(path.join(__dirname, '../lib/series-service.js'), 'utf8');
	const recordedStatuses = new Set(['RECORDED', 'RECORDED_UNTRACKED']);
	const service = vm.createContext({ text: value => value || null, unique: values => [...new Set(values)], URLSearchParams,
		RESULT_STATUSES: new Set([...recordedStatuses, 'MISSED', 'SKIPPED_ONLY']), RECORDED_STATUSES: recordedStatuses });
	vm.runInContext(section(serviceSource, 'function eventStatus(', 'function newest('), service);
	const rendered = service.eventView(projected, null).recordings;
	assert.strictEqual(seriesRecordingIndicator(seriesRecordingStatuses(rendered[0], undefined, true)), null);
	assert.strictEqual(seriesRecordingIndicator(seriesRecordingStatuses(rendered[1], { ts: 'waiting' }, true)), 'warning');
}

function detail(overrides = {}) {
	const start = Date.now() + 3600000;
	return {
		program: {
			id: 'program-a', title: '番組A', start, end: start + 1800000, seconds: 1800,
			channel: { id: 'GR_1', name: '放送局', type: 'GR' },
			...overrides.program
		},
		match: overrides.match || null,
		resolution: overrides.resolution || null,
		currentSource: overrides.currentSource || 'schedule',
		rules: overrides.rules || [],
		historyAmbiguous: false
	};
}

test('common programme detail maps reservation, rule and recorded actions without merging phase/file/history state', async function (t) {
	const { buildProgramDetailModel, seriesCorrectionActions } = await import('../next-web/services/program-detail-model.js');
	const localActions = seriesCorrectionActions({ event: { key: 'local-fixture' }, seriesId: 'local:' + 'a'.repeat(24), manual: true, tidConfirmed: false });
	assert.deepStrictEqual(localActions.map(item => item.action), ['series-change', 'series-remove']);
	assert.ok(seriesCorrectionActions({ event: { key: 'tid-fixture' }, seriesId: 'syobocal:1', tidConfirmed: true }).some(item => item.action === 'series-episode'));
	// A conflicting live candidate must not override resolved history.
	const { loadProgramDetail } = await import('../next-web/services/program-detail-client.js');
	const { invalidateResources } = await import('../next-web/services/api-client.js');
	const candidate = { id: 'current-id', channel: { id: 'channel' }, start: 1000, seconds: 60 };
	const history = { match: { status: 'RECORDED' }, program: { id: 'history' }, resolution: { source: 'match' } };
	invalidateResources(['recording', 'reserves', 'rules']);
	const fetch = t.mock.method(globalThis, 'fetch', async url => {
		const route = new URL(url, 'http://fixture.invalid').pathname;
		if (route === '/api/match.json') return Response.json(history);
		if (route === '/api/recording.json') return Response.json([candidate]);
		if (route === '/api/reserves.json' || route === '/api/rules.json') return Response.json([]);
		if (route.startsWith('/api/program/')) return new Response(null, { status: 404 });
		assert.fail(`Unexpected request: ${url}`);
	});
	try {
		for (const [id, key, expected] of [
			['old-id', 'channel|1000|60', history.program],
			['current-id', 'different|1000|60', history.program],
			['current-id', 'channel|1000|60', candidate]
		]) {
			const result = await loadProgramDetail({ id, key });
			assert.deepStrictEqual(result.program, expected);
		}
	} finally {
		fetch.mock.restore();
		invalidateResources(['recording', 'reserves', 'rules']);
	}
	const future = buildProgramDetailModel(detail());
	assert.strictEqual(future.phase.key, 'program');
	assert.strictEqual(future.actions.reservation, 'reserve');
	assert.strictEqual(future.actions.rule.mode, 'create');

	const manual = buildProgramDetailModel(detail({
		currentSource: 'reserves',
		program: { isManualReserved: true }
	}));
	assert.strictEqual(manual.actions.reservation, 'unreserve');

	const ruled = buildProgramDetailModel(detail({
		currentSource: 'reserves',
		program: { ruleUid: 'stable-rule' },
		rules: [{ ruleUid: 'stable-rule' }]
	}));
	assert.strictEqual(ruled.actions.reservation, 'skip');
	assert.strictEqual(ruled.actions.rule.mode, 'edit');
	assert.strictEqual(ruled.actions.rule.ruleUid, 'stable-rule');
	assert.strictEqual(ruled.actions.rule.index, 0);
	assert.strictEqual(ruled.actions.rule.rule.ruleUid, 'stable-rule');
	assert.strictEqual(ruled.actions.rule.pending, false);
	const legacyRuled = buildProgramDetailModel(detail({ currentSource: 'reserves', program: { ruleId: 0 } }));
	assert.strictEqual(legacyRuled.actions.rule.mode, 'unavailable');

	const skipped = buildProgramDetailModel(detail({
		currentSource: 'reserves',
		program: { isSkip: true, ruleUid: 'stable-rule' },
		rules: [{ ruleUid: 'stable-rule' }]
	}));
	assert.strictEqual(skipped.phase.key, 'skipped');
	assert.strictEqual(skipped.actions.reservation, 'unskip');

	const skippedHistory = buildProgramDetailModel(detail({
		currentSource: null,
		program: { isSkip: false },
		match: { status: 'SKIPPED_ONLY' }
	}));
	assert.strictEqual(skippedHistory.phase.key, 'missed');
	assert.strictEqual(skippedHistory.phase.reason.key, 'skipped');

	const recorded = buildProgramDetailModel(detail({
		currentSource: 'recorded',
		program: { id: 'recorded-a', recorded: '/recordings/a.m2ts' },
		match: { status: 'RECORDED', recording: { recordedId: 'recorded-a', path: '/recordings/a.m2ts' } },
		resolution: { source: 'recorded' }
	}));
	assert.strictEqual(recorded.phase.key, 'recorded');
	assert.strictEqual(recorded.fileState.key, 'unknown');
	assert.strictEqual(recorded.matchStatus, 'RECORDED');
	assert.strictEqual(recorded.media.playable, true);
	assert.strictEqual(recorded.actions.deleteRecording.recordedId, 'recorded-a');
	assert.strictEqual(recorded.operatorRecording.tunerLabel, '割当不明');
	assert.strictEqual(recorded.operatorRecording.startLabel, '未取得');
	assert.strictEqual(recorded.operatorRecording.endLabel, '未取得');
	const actualStart = new Date(2026, 10, 11, 19, 59, 45, 280).getTime();
	const actualEnd = new Date(2026, 10, 11, 20, 29, 59, 830).getTime();
	const actual = buildProgramDetailModel(detail({ currentSource: 'recorded',
		program: { id: 'recorded-a', operatorRecordingStart: actualStart, operatorRecordingEnd: actualEnd,
			tuner: { name: 'dummy' }, mirakurunDrop: { tunerName: 'PT3 GR 1', tunerIndex: 0 } },
		match: { status: 'RECORDED' } }));
	assert.strictEqual(actual.operatorRecording.tunerLabel, 'PT3 GR 1');
	assert.match(actual.operatorRecording.startLabel, /19:59:45\.280$/);
	assert.match(actual.operatorRecording.endLabel, /20:29:59\.830$/);

	const lowStorageAbort = buildProgramDetailModel(detail({
		currentSource: 'recorded',
		program: {
			id: 'recorded-a', recorded: '/recordings/a.m2ts',
			operatorAbort: true, operatorAbortReason: 'LOW STORAGE'
		},
		match: { status: 'RECORDED', recording: { recordedId: 'recorded-a', path: '/recordings/a.m2ts' } },
		resolution: { source: 'recorded' }
	}));
	assert.strictEqual(lowStorageAbort.phase.key, 'aborted');
	assert.strictEqual(lowStorageAbort.phase.reason.key, 'storage-low');
	assert.strictEqual(lowStorageAbort.media.playable, true);
	assert.strictEqual(lowStorageAbort.actions.deleteRecording.recordedId, 'recorded-a');

	const deleted = buildProgramDetailModel(detail({
		currentSource: null,
		program: { id: 'recorded-a', recorded: '/recordings/a.m2ts' },
		match: { status: 'RECORDED', recording: { recordedId: 'recorded-a', path: '/recordings/a.m2ts' }, deletion: { reason: 'manual' } },
		resolution: { source: 'reserves2' }
	}));
	assert.strictEqual(deleted.phase.key, 'deleted');
	assert.strictEqual(deleted.phase.reason.key, 'manual-delete');
	assert.strictEqual(deleted.fileState.key, 'deleted');
	assert.strictEqual(deleted.matchStatus, 'RECORDED');
	assert.strictEqual(deleted.media.playable, false);
	assert.strictEqual(deleted.media.thumbnailUrl, '/api/recorded/recorded-a/thumbnail.jpg');
	assert.strictEqual(deleted.actions.deleteRecording, null);
	assert.strictEqual(deleted.actions.recordedMaintenance, null);
	assert.strictEqual(deleted.recordingPath?.copyValue ?? null, null);
	const lostDetail = detail({ program: { id: 'recorded-a', recorded: '/recordings/a.m2ts' },
		match: { status: 'RECORDED', recording: { recordedId: 'recorded-a', path: '/recordings/a.m2ts' },
			deletion: { reason: 'recorded-missing' }, fileMissing: { recordedId: 'recorded-a', path: '/recordings/a.m2ts', checkedAt: Date.now() } },
		currentSource: 'recorded' });
	const lost = buildProgramDetailModel(lostDetail);
	assert.strictEqual(lost.phase.key, 'file-missing');
	assert.strictEqual(lost.media.playable, false);
	assert.strictEqual(lost.media.downloadUrl, null);
	assert.strictEqual(lost.media.canCreateThumbnail, false);
	assert.strictEqual(lost.fileState.key, 'file-missing');
	assert.ok(lost.recordingWarnings.some(warning => warning.key === 'file-missing'));
	assert.ok(lost.recordingWarnings.some(warning => warning.key === 'recorded-unknown'));


	const start = Date.now() + 60000;
	const liveDetail = detail({ program: { start, end: start + 60000 } });
	assert.strictEqual(buildProgramDetailModel(liveDetail, start - 1).media.liveModel, null);
	assert.strictEqual(buildProgramDetailModel(liveDetail, start).media.liveModel.liveChannel.id, 'GR_1');
	assert.strictEqual(buildProgramDetailModel(liveDetail, start + 30000).media.liveModel.liveChannel.id, 'GR_1');
	assert.strictEqual(buildProgramDetailModel(liveDetail, start + 60000).media.liveModel, null);
	const liveReserved = buildProgramDetailModel(detail({
		currentSource: 'reserves',
		program: { start, end: start + 60000, isManualReserved: true }
	}), start + 1);
	assert.strictEqual(liveReserved.media.liveModel.liveChannel.id, 'GR_1');
	const liveRecording = buildProgramDetailModel(detail({
		currentSource: 'recording',
		program: { start, end: start + 60000, recorded: '/recordings/live.m2ts', pid: 1 }
	}), start + 1);
	assert.strictEqual(liveRecording.media.liveModel.liveChannel.id, 'GR_1');

	const pendingRule = buildProgramDetailModel({ ...detail(), preferredRuleUid: 'created-rule', rules: [{ ruleUid: 'created-rule' }] });
	assert.strictEqual(pendingRule.phase.key, 'program');
	assert.strictEqual(pendingRule.actions.rule.mode, 'edit');
	assert.strictEqual(pendingRule.actions.rule.pending, true);
	await checkContextMenus();
	await checkMaintenanceState();
});
