'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

async function configModel() {
	return import('../next-web/services/config-model.js');
}

async function storageModel() {
	return import('../next-web/services/storage-model.js');
}

test('settings model preserves unknown and untouched values while validating explicit edits', async function () {
	const model = await configModel();
	const effects = (before, after) => model.configApplicationEffects(before, after);
	const explicitDefaults = {
		wuiBlockGlobalAccess: true, recordedCommandSerial: true, recordedThumbnailAutoEnabled: true, seriesUseSyobocal: true,
		vaapiEnabled: false, vaapiDevice: '/dev/dri/renderD128', wuiOpenPort: 20772,
		recordedFolderOrganizeEnabled: false, recordedFolderOrganizeOrder: 'filename', epgTitleHalfWidthEnabled: false,
		recordedSeriesTitleEnabled: false,
		storageLowSpaceThresholdGB: 10, storageLowSpaceAction: 'stop',
		storageLowSpaceWarningThresholdGB: 0, storageLowSpaceWarningIntervalMinutes: 180,
		storageLowSpaceCriticalNotifyIntervalMinutes: 180, handoffPrepSeconds: 10,
		matchRetentionDays: 365, reserves2RetentionDays: 365, recordedHistoryRetentionDays: 365,
		recordedStorage: { protectRootFilesystem: false }, broadcastClockIntervalHours: 3,
		recordingBoundaryPolicy: 'end', recordingPriority: 2,
		dropDetectionMode: 'mirakurun', autoTsMaxRecordings: 0, recordedStorageWakeupBeforeSec: 0
	};
	assert.deepStrictEqual(model.configApplicationMessages(effects({}, explicitDefaults)), []);
	for (const [key, value, targets] of [
		['mirakurunPath', 'http://192.0.2.1:40772/', ['operator', 'wui', 'scheduler', 'history']],
		['recordedDir', '/new', ['operator', 'wui', 'history']],
		['recordedDirs', [{ id: 'one', name: 'One', path: '/one' }], ['operator', 'wui', 'scheduler', 'history']],
		['storageLowSpaceThresholdGB', 5.1, ['operator', 'wui']],
		['recordedFolderOrganizeEnabled', true, ['operator', 'wui']],
		['recordedSeriesTitleEnabled', true, ['operator', 'wui']],
		['recordedFolderOrganizeOrder', 'title', ['operator']],
		['recordedCommandSerial', false, ['operator']],
		['vaapiEnabled', true, ['wui']], ['normalizationForm', 'NFKC', ['wui', 'scheduler', 'history']],
		['epgTitleHalfWidthEnabled', true, ['epg']],
		['excludeServices', [211], ['scheduler']], ['serviceOrder', [211], ['scheduler']],
		['matchRetentionDays', 30, ['history']], ['reserves2RetentionDays', 0, ['history']],
		['recordedHistoryRetentionDays', 90, ['history']], ['recordingResultCsvEnabled', true, ['history']],
		['externalNotifications', { routes: {}, events: {} }, ['immediate']],
		['updateNotifyReleases', 'stable', ['immediate']]
	]) {
		const result = effects({}, { [key]: value });
		assert.deepStrictEqual(['operator', 'wui', 'scheduler', 'epg', 'history', 'immediate'].filter(target => result[target]), targets, key);
		assert.deepStrictEqual(result.unknown, []);
	}
	assert.deepStrictEqual(model.configApplicationMessages(effects({ vaapiEnabled: false }, { vaapiEnabled: false, vaapiDevice: '/dev/dri/other' })), []);
	assert.strictEqual(effects({ vaapiEnabled: true }, { vaapiEnabled: true, vaapiDevice: '/dev/dri/renderD128' }).wui, false);
	assert.ok(model.configApplicationMessages(effects({}, { wuiOpenPort: 20773 })).some(text => text.includes('現在のURL')));
	assert.deepStrictEqual(model.configApplicationMessages(effects({}, { recordedFolderOrganizeEnabled: true })), ['保存後、Operator・WUIの再起動が必要です。']);
	assert.deepStrictEqual(model.configApplicationMessages(effects({}, { recordedCommandSerial: false })), ['保存後、Operatorの再起動が必要です。']);
	assert.deepStrictEqual(model.configApplicationMessages(effects({}, { serviceOrder: [211] })), ['再起動は不要です。次の処理から反映されます。']);
	assert.deepStrictEqual(model.configApplicationMessages(effects({}, { externalNotifications: {} })), []);
	assert.deepStrictEqual(model.configApplicationMessages(effects({}, { epgTitleHalfWidthEnabled: true })), ['再起動は不要です。次の処理から反映されます。']);
	assert.deepStrictEqual(model.configApplicationMessages(effects({ epgTitleHalfWidthEnabled: true }, { epgTitleHalfWidthEnabled: false })), ['再起動は不要です。次の処理から反映されます。']);
	assert.ok(!Object.hasOwn(model.configForSave({}), 'epgTitleHalfWidthEnabled'));
	for (const enabled of [false, true]) {
		const config = { recordedDir: '/recorded', epgTitleHalfWidthEnabled: enabled };
		assert.deepStrictEqual(model.validateConfig(config), []);
		assert.deepStrictEqual(model.unknownConfigKeys(config), []);
		assert.strictEqual(model.configForSave(config).epgTitleHalfWidthEnabled, enabled);
	}
	for (const value of ['false', 0, null, {}]) {
		assert.ok(model.validateConfig({ epgTitleHalfWidthEnabled: value }).some(message => message.includes('真偽値')));
	}
	const original = {
		recordedDir: '/recorded',
		handoffPrepSeconds: 20, endLackMaxSeconds: 30,
		recordedDurationProbeTimeoutMs: '8000',
		customFutureSetting: { enabled: true },
		recordedStorage: { expectedMount: '/recorded', custom: 'keep-default' },
		recordedDirs: [{ id: 'one', name: 'One', path: '/one', storage: { expectedMount: '/mnt/one', custom: 'keep' }, custom: 1 }]
	};
	const draft = model.cloneConfig(original);
	const parsed = model.parseFieldValue('9000', { label: 'timeout', type: 'number', min: 1 });
	model.setConfigValue(draft, 'recordedDurationProbeTimeoutMs', parsed.value);
	assert.strictEqual(draft.recordedDurationProbeTimeoutMs, 9000);
	assert.deepStrictEqual(draft.customFutureSetting, { enabled: true });
	assert.deepStrictEqual(model.unknownConfigKeys(draft), ['customFutureSetting']);
	const saved = model.configForSave(original);
	assert.ok(!Object.hasOwn(saved, 'endLackMaxSeconds'));
	assert.ok(!Object.hasOwn(model.configPreview(original), 'endLackMaxSeconds'));
	assert.deepStrictEqual(saved.customFutureSetting, original.customFutureSetting);
	assert.deepStrictEqual(saved.recordedDirs, original.recordedDirs);
	assert.deepStrictEqual(saved.recordedStorage, original.recordedStorage);
	assert.strictEqual(saved.recordedDurationProbeTimeoutMs, '8000');
	assert.strictEqual(saved.handoffPrepSeconds, 20);
	assert.strictEqual(original.endLackMaxSeconds, 30);
	const changedHandoff = model.configForSave({ ...original, handoffPrepSeconds: 10 });
	assert.strictEqual(changedHandoff.handoffPrepSeconds, 10);
	assert.ok(!Object.hasOwn(changedHandoff, 'endLackMaxSeconds'));
	const retiredOnly = model.configForSave({ endLackMaxSeconds: 60 });
	assert.ok(!Object.hasOwn(retiredOnly, 'handoffPrepSeconds'));
	assert.deepStrictEqual(model.configApplicationMessages(effects({ endLackMaxSeconds: 60 }, retiredOnly)), []);
	assert.strictEqual(effects({}, { handoffPrepSeconds: 20 }).operator, true);
	assert.strictEqual(model.configForSave({ handoffPrepSeconds: 0 }).handoffPrepSeconds, 0);

	for (const [mb, gb] of [[1000, 1], [2500, 2.5], [3000, 3], [10000, 9.8], [30720, 30], [512000, 500]]) {
		const legacy = { storageLowSpaceThresholdMB: mb, customFutureSetting: { enabled: true } };
		const draft = model.configDraft(legacy);
		assert.deepStrictEqual(draft, { storageLowSpaceThresholdGB: gb, customFutureSetting: legacy.customFutureSetting });
		assert.strictEqual(legacy.storageLowSpaceThresholdMB, mb);
		assert.deepStrictEqual(model.unknownConfigKeys(legacy), ['customFutureSetting']);
		assert.deepStrictEqual(model.configChanges(legacy, draft).map(change => change.key), ['storageLowSpaceThresholdGB', 'storageLowSpaceThresholdMB']);
		assert.deepStrictEqual(model.configChanges(draft, model.configDraft(draft)), []);
		assert.strictEqual(effects(legacy, draft).operator, gb * 1024 !== mb);
		assert.strictEqual(effects(legacy, draft).wui, gb * 1024 !== mb);
	}
	const closeThresholds = { storageLowSpaceThresholdMB: 3000, storageLowSpaceWarningThresholdMB: 3001 };
	const exactThresholds = { storageLowSpaceThresholdMB: 30720, storageLowSpaceWarningThresholdMB: 512000 };
	assert.deepStrictEqual(model.configApplicationMessages(effects(exactThresholds, model.configDraft(exactThresholds))), []);
	assert.deepStrictEqual(model.configDraft(closeThresholds), { storageLowSpaceThresholdGB: 3, storageLowSpaceWarningThresholdGB: 3.1 });
	assert.deepStrictEqual(model.configDraft({ ...closeThresholds, storageLowSpaceWarningThresholdGB: 3 }), {
		storageLowSpaceThresholdGB: 3, storageLowSpaceWarningThresholdGB: 3
	});
	assert.deepStrictEqual(model.configDraft({ storageLowSpaceWarningThresholdGB: 0, storageLowSpaceWarningThresholdMB: 10000 }), {
		storageLowSpaceWarningThresholdGB: 0
	});
	assert.deepStrictEqual(model.configApplicationMessages(effects({ storageLowSpaceWarningThresholdMB: 0 }, {})), []);
	assert.strictEqual(model.formatChangeValue(30720, false, 'storageLowSpaceThresholdMB'), '30 GB');
	assert.deepStrictEqual(model.parseFieldValue('2.9', { label: '閾値', type: 'number', step: 0.1 }), { value: 2.9 });
	assert.ok(model.parseFieldValue('2.95', { label: '閾値', type: 'number', step: 0.1 }).error);
	for (const thresholds of [{ storageLowSpaceThresholdGB: 0 }, { storageLowSpaceWarningThresholdGB: -1 },
		{ storageLowSpaceThresholdGB: 2.95 }, { storageLowSpaceWarningThresholdGB: '10' }]) {
		assert.ok(model.validateConfig({ ...original, ...thresholds }).some(message => message.startsWith(Object.keys(thresholds)[0])));
	}

	const dirs = model.normalizeRecordedDirs([{
		original: original.recordedDirs[0], id: 'one', name: 'One renamed', path: '/one', protectRootFilesystem: true
	}]);
	assert.deepStrictEqual(dirs.errors, []);
	assert.strictEqual(dirs.value[0].custom, 1);
	assert.strictEqual(dirs.value[0].storage.custom, 'keep');
	assert.strictEqual(dirs.value[0].storage.expectedMount, '/mnt/one');
	assert.strictEqual(dirs.value[0].storage.protectRootFilesystem, true);
	model.updateRecordedStorageRootProtection(draft, false);
	assert.strictEqual(draft.recordedStorage.expectedMount, '/recorded');
	assert.strictEqual(draft.recordedStorage.custom, 'keep-default');
	assert.strictEqual(draft.recordedStorage.protectRootFilesystem, false);

	const invalid = model.normalizeRecordedDirs([
		{ original: {}, id: 'same', name: 'A', path: '/a', protectRootFilesystem: false },
		{ original: {}, id: 'same', name: 'B', path: '/b', protectRootFilesystem: false }
	]);
	assert.ok(invalid.errors.some(message => message.includes('重複')));
	assert.deepStrictEqual(model.validateConfig({ recordedDir: '/recorded', storageLowSpaceAction: 'stop', recordedDirs: dirs.value }), []);
	assert.deepStrictEqual(model.validateConfig({ recordedDir: '/recorded', storageLowSpaceAction: 'stop-new', recordedDirs: dirs.value }), []);
	assert.ok(model.configChanges(original, draft).some(change => change.key === 'recordedDurationProbeTimeoutMs'));

	assert.strictEqual(model.configForSave(original).recordedCommandSerial, true);
	for (const serial of [true, false]) {
		const config = { ...original, recordedCommandSerial: serial };
		assert.strictEqual(model.configForSave(config).recordedCommandSerial, serial);
		assert.ok(!model.unknownConfigKeys(config).includes('recordedCommandSerial'));
		assert.deepStrictEqual(model.validateConfig(config), []);
	}
	assert.ok(model.validateConfig({ ...original, recordedCommandSerial: 'false' }).some(message => message.includes('1件ずつ実行')));
	assert.strictEqual(model.configForSave(original).recordedThumbnailAutoEnabled, true);
	for (const enabled of [true, false]) {
		const config = { ...original, recordedThumbnailAutoEnabled: enabled };
		assert.strictEqual(model.configForSave(config).recordedThumbnailAutoEnabled, enabled);
		assert.ok(!model.unknownConfigKeys(config).includes('recordedThumbnailAutoEnabled'));
		assert.deepStrictEqual(model.validateConfig(config), []);
	}
	assert.ok(model.validateConfig({ ...original, recordedThumbnailAutoEnabled: 'false' }).some(message => message.includes('サムネイル自動作成')));

	// Hidden controls and an untouched mixed retention policy survive other edits.
	const individual = {
		...original, ffprobeCommand: '/custom/ffprobe', recordedDurationProbeTimeoutMs: 12345,
		recordedNameEnclosingCharacterMap: { '🈟': '新番組' },
		vaapiEnabled: true, vaapiDevice: '/dev/dri/renderD129',
		recordedFolderOrganizeEnabled: true, recordedFolderOrganizeOrder: 'history',
		matchRetentionDays: 120, reserves2RetentionDays: 0
	};
	const mixedBefore = JSON.stringify(individual);
	assert.deepStrictEqual(model.historyRetentionValues(individual).map(item => item.days), [120, 0, 365]);
	assert.strictEqual(JSON.stringify(individual), mixedBefore);
	const untouched = model.cloneConfig(individual);
	model.setConfigValue(untouched, 'vaapiEnabled', false);
	model.setConfigValue(untouched, 'recordedFolderOrganizeEnabled', false);
	const savedUntouched = model.configForSave(untouched);
	assert.strictEqual(savedUntouched.vaapiDevice, individual.vaapiDevice);
	assert.strictEqual(savedUntouched.recordedFolderOrganizeOrder, 'history');
	assert.strictEqual(savedUntouched.ffprobeCommand, individual.ffprobeCommand);
	assert.strictEqual(savedUntouched.recordedDurationProbeTimeoutMs, 12345);
	assert.deepStrictEqual(savedUntouched.recordedNameEnclosingCharacterMap, individual.recordedNameEnclosingCharacterMap);
	assert.strictEqual(savedUntouched.matchRetentionDays, 120);
	assert.strictEqual(savedUntouched.reserves2RetentionDays, 0);
	assert.ok(!Object.hasOwn(savedUntouched, 'recordedHistoryRetentionDays'));
	assert.ok(!model.configChanges(individual, savedUntouched).some(change => /RetentionDays$/.test(change.key)));
	assert.deepStrictEqual(model.historyRetentionValues({}).map(item => item.days), [365, 365, 365]);
	assert.deepStrictEqual(model.historyRetentionValues({ matchRetentionDays: 365 }).map(item => item.days), [365, 365, 365]);
	model.setHistoryRetentionDays(untouched, 30);
	assert.deepStrictEqual(model.historyRetentionValues(model.configForSave(untouched)).map(item => item.days), [30, 30, 30]);
	assert.strictEqual(model.configChanges(individual, untouched).filter(change => /RetentionDays$/.test(change.key)).length, 3);
	model.setHistoryRetentionDays(untouched, 0);
	assert.deepStrictEqual(model.historyRetentionValues(untouched).map(item => item.days), [0, 0, 0]);
	const beforeInvalid = JSON.stringify(untouched);
	assert.throws(() => model.setHistoryRetentionDays(untouched, -1));
	assert.throws(() => model.setHistoryRetentionDays(untouched, 1.5));
	assert.strictEqual(JSON.stringify(untouched), beforeInvalid);
	assert.strictEqual(JSON.stringify(individual), mixedBefore);
	assert.ok(!Object.hasOwn(untouched, 'historyRetentionDays'));

	const commandDraft = model.cloneConfig(individual);
	commandDraft.externalNotifications = { routes: { command: { configured: true, enabled: false, command: ['/fixture/notifier', 'arg'] } },
		events: { failure: true }, commandManaged: true };
	assert.deepStrictEqual(model.configForSave(commandDraft).notificationCommand, individual.notificationCommand);
	assert.strictEqual(model.configForSave(commandDraft).externalNotifications.routes.command.enabled, false);

	const storage = await storageModel();
	assert.strictEqual(storage.formatThreshold(512), '0.5 GB');
	assert.strictEqual(storage.formatThreshold(30720), '30 GB');
	const blocked = {
		thresholds: {},
		storages: [{
			id: 'hdd2', name: 'HDD 2', configuredPath: '/mnt/hdd2/recorded',
			status: 'system-filesystem', safetyBlocked: true, rootProtectionEnabled: true,
			identityCheckedAt: Date.now()
		}]
	};
	const issues = storage.buildStorageWarnings(blocked);
	assert.strictEqual(issues.length, 1);
	assert.strictEqual(issues[0].code, 'system-filesystem');
	assert.strictEqual(issues[0].path, '/mnt/hdd2/recorded');
	assert.match(issues[0].message, /録画を禁止/);
	const view = storage.buildStorageViewModels({ storage: blocked, rules: [], reserves: [] })[0];
	assert.strictEqual(view.state.key, 'safety-error');
	assert.strictEqual(view.state.label, '録画禁止');
	assert.ok(view.notes.some(note => note.includes('rootファイルシステム')));
	assert.notStrictEqual(view.checkedAt, '未取得');
	assert.deepStrictEqual(storage.buildStorageWarnings({ thresholds: {}, storages: [{ status: 'ok' }] }), []);

	const GiB = 1024 ** 3;
	const storageSample = { id: 'one', name: 'One', status: 'ok', available: 12 * GiB, total: 20 * GiB,
		used: 8 * GiB, capacityReliable: true, capacityCheckedAt: Date.now() };
	const capacityData = { thresholds: { warningEnabled: true, warningMB: 10000, cleanupMB: 3000, action: 'stop-new' }, storages: [storageSample] };
	assert.strictEqual(storage.buildHomeStorageWarning(capacityData), null);
	capacityData.storages = [{ ...storageSample, status: 'low-space', lowSpacePhase: 'warning', available: 8 * GiB }];
	const homeWarning = storage.buildHomeStorageWarning(capacityData);
	assert.strictEqual(homeWarning.level, 'warning');
	assert.strictEqual(homeWarning.title, 'ストレージ容量低下');
	assert.strictEqual(homeWarning.entries[0].free, '8.00 GB');
	assert.strictEqual(homeWarning.entries[0].usagePercent, '60.0');
	assert.strictEqual(homeWarning.entries[0].note, '');
	const outlook = '1月3日ごろに容量不足になる見込みです。';
	const outlookData = { ...capacityData, storages: [{ ...capacityData.storages[0], shortageForecast: outlook }] };
	assert.strictEqual(storage.buildHomeStorageWarning(outlookData).entries[0].forecast, outlook);
	const normalView = storage.buildStorageViewModels({ storage: { ...capacityData, storages: [{ ...storageSample, shortageLeft: 'あと約9日', shortageBasis: '1月3日ごろ' }] }, rules: [], reserves: [] })[0];
	assert.deepStrictEqual([normalView.state.key, normalView.left, normalView.notes], ['normal', 'あと約9日', ['1月3日ごろ']], 'the outlook is shown before a warning too');
	const sharedNotes = storage.buildStorageViewModels({ storage: { ...capacityData, storages: ['One', 'Two', 'Three'].map((name, index) => ({
		...storageSample, id: name, name, filesystemId: index < 2 ? '8:1' : '8:2', shortageLeft: 'あと約9日', shortageBasis: '1月3日ごろ' })) }, rules: [], reserves: [] }).map(view => view.notes.length > 1 ? view.notes[0] : '');
	assert.deepStrictEqual(sharedNotes, ['Two と同じディスクです。', 'One と同じディスクです。', '']);
	const soonData = { ...capacityData, storages: [{ ...storageSample, shortageSoon: true, shortageForecast: outlook }] };
	assert.deepStrictEqual([storage.buildHomeStorageWarning(soonData).level, storage.buildHomeStorageWarning(soonData).entries[0].forecast], ['warning', outlook]);
	const low = { ...storageSample, id: 'two', name: 'Two', status: 'low-space', lowSpacePhase: 'cleanup', available: GiB };
	capacityData.storages.push(low, { ...low, id: 'three', name: 'Three' });
	const homeLow = storage.buildHomeStorageWarning(capacityData);
	assert.strictEqual(homeLow.level, 'low'); assert.strictEqual(homeLow.title, 'ストレージ容量不足');
	assert.strictEqual(homeLow.entries.length, 2); assert.strictEqual(homeLow.remaining, 1);
	assert.ok(homeLow.entries.every(row => row.level === 'low'));
	assert.ok(homeLow.entries.every(row => !row.note.includes('停止'))); // Low does not prove admission is blocked.
	capacityData.storages = [{ ...low, lowSpaceCurrent: true, stopNewRecordings: true }];
	assert.strictEqual(storage.buildHomeStorageWarning(capacityData).entries[0].note, '新規録画の開始を停止中');
	assert.ok(storage.buildHomeStorageWarning(capacityData, true).entries[0].note.startsWith('参考値'));
	capacityData.storages = [{ ...low, status: 'stale', observedStatus: 'low-space', observedLowSpacePhase: 'cleanup', capacityStale: true,
		lowSpaceCurrent: true, stopNewRecordings: true }];
	assert.ok(storage.buildHomeStorageWarning(capacityData).entries[0].note.startsWith('参考値'));
});

test('settings are saved with their notifications, without exposing secrets or replacing a broken file', async function () {
	const model = await configModel();
	const vm = require('vm');
	const original = {
		recordedDir: '/recorded',
		handoffPrepSeconds: 20, endLackMaxSeconds: 30,
		recordedDurationProbeTimeoutMs: '8000',
		customFutureSetting: { enabled: true },
		recordedStorage: { expectedMount: '/recorded', custom: 'keep-default' },
		recordedDirs: [{ id: 'one', name: 'One', path: '/one', storage: { expectedMount: '/mnt/one', custom: 'keep' }, custom: 1 }]
	};
	const closeThresholds = { storageLowSpaceThresholdMB: 3000, storageLowSpaceWarningThresholdMB: 3001 };

	// Notification drafts share the ordinary change/restore model; secrets never enter previews.
	const notification = require('../lib/external-notification');
	const os = require('os');
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-settings-'));
	try {
		fs.mkdirSync(path.join(root, 'data'));
		const configFile = path.join(root, 'config.json');
		fs.writeFileSync(configFile, JSON.stringify(original));
		notification.update(root, { route: 'slack', values: { webhook: 'https://hooks.slack.com/services/fixture/only/secret' } });
		const saved = { ...original, externalNotifications: notification.publicSettings(notification.read(root)) };
		const pending = model.cloneConfig(saved);
		pending.externalNotifications.routes.slack.enabled = true;
		pending.externalNotifications.events.start = true;
		assert.deepStrictEqual(model.configChanges(saved, pending).map(item => item.key), ['externalNotifications']);
		pending.externalNotifications.routes.slack.enabled = false;
		pending.externalNotifications.events.start = false;
		assert.deepStrictEqual(model.configChanges(saved, pending), []);
		pending.externalNotifications.routes.slack.webhook = 'https://hooks.slack.com/services/fixture/new/new-secret';
		assert.ok(!JSON.stringify(model.configPreview(pending)).includes('new-secret'));
		assert.ok(!model.formatChangeValue(pending.externalNotifications, false, 'externalNotifications').includes('new-secret'));
		const apiSource = fs.readFileSync(path.join(__dirname, '../api/script-config.vm.js'), 'utf8');
		function put(config, notifications) {
			let status, body;
			const query = { json: JSON.stringify(config) };
			if (notifications) query.notifications = JSON.stringify(notifications);
			vm.runInNewContext(apiSource, { fs, data: { status: { feature: { configurator: true } } },
				define: { CONFIG_FILE: configFile, REPOSITORY_ROOT: root }, request: { method: 'PUT', query },
				wuiConfigStore: require('../lib/wui-config'), storageLow: require('../lib/storage-low'), externalNotification: notification,
				response: { head: code => { status = code; }, end: text => { body = JSON.parse(text); }, error: code => { status = code; } } });
			return { status, body };
		}
		const combined = put({ ...original, recordedFormat: 'new-format' }, pending.externalNotifications);
		assert.strictEqual(combined.status, 200);
		assert.strictEqual(combined.body.recordedFormat, 'new-format');
		assert.ok(!JSON.stringify(combined.body).includes('new-secret'));
		assert.ok(!fs.readFileSync(configFile, 'utf8').includes('externalNotifications'));
		assert.ok(notification.read(root).routes.slack.webhook.endsWith('new-secret'));
		const mixed = put({ ...original, storageLowSpaceThresholdMB: 30720,
			storageLowSpaceWarningThresholdMB: 512000, storageLowSpaceWarningThresholdGB: 0 });
		assert.strictEqual(mixed.status, 200);
		assert.strictEqual(mixed.body.storageLowSpaceThresholdGB, 30);
		assert.strictEqual(mixed.body.storageLowSpaceWarningThresholdGB, 0);
		assert.ok(!Object.hasOwn(mixed.body, 'storageLowSpaceThresholdMB'));
		assert.ok(!Object.hasOwn(mixed.body, 'storageLowSpaceWarningThresholdMB'));
		assert.deepStrictEqual(mixed.body.customFutureSetting, original.customFutureSetting);
		assert.strictEqual(put({ ...original, storageLowSpaceThresholdGB: 3.05 }).status, 400);
		assert.deepStrictEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), mixed.body);
		const legacyConfig = { ...original, recordedFormat: 'other-tab', ...closeThresholds };
		fs.writeFileSync(configFile, JSON.stringify(legacyConfig));
		assert.ok(notification.read(root).routes.slack.webhook.endsWith('new-secret'));
		const clientSource = fs.readFileSync(path.join(__dirname, '../next-web/services/config-client.js'), 'utf8');
		const client = await import('data:text/javascript;base64,' + Buffer.from(clientSource).toString('base64'));
		const realFetch = globalThis.fetch, calls = [];
		globalThis.fetch = async (url, init) => {
			calls.push({ url, init });
			let value;
			if (init.method === 'GET') value = url.includes('notification') ? notification.publicSettings(notification.read(root)) : JSON.parse(fs.readFileSync(configFile, 'utf8'));
			else {
				assert.strictEqual(url, '/api/config.json');
				assert.ok(!init.body.get('json').includes('externalNotifications'));
				const result = put(JSON.parse(init.body.get('json')), init.body.has('notifications') ? JSON.parse(init.body.get('notifications')) : null);
				return { ok: result.status === 200, status: result.status, json: async () => result.body };
			}
			return { ok: true, status: 200, json: async () => value };
		};
		try {
			const loaded = await client.loadConfig();
			assert.ok(loaded.externalNotifications.routes.slack.configured);
			const edited = model.configDraft(loaded);
			assert.strictEqual(edited.storageLowSpaceWarningThresholdGB, 3.1);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), legacyConfig);
			delete edited.storageLowSpaceWarningThresholdGB; // Clear the migrated field before saving.
			edited.recordedThumbnailAutoEnabled = false;
			edited.epgTitleHalfWidthEnabled = true;
			edited.externalNotifications.events.start = !edited.externalNotifications.events.start;
			edited.externalNotifications.routes.slack.webhook = 'https://hooks.slack.com/services/fixture/edited/new-secret';
			const result = await client.saveConfig(edited, undefined, loaded);
			assert.strictEqual(result.externalNotifications.events.start, edited.externalNotifications.events.start);
			assert.strictEqual(result.externalNotifications.routes.slack.webhook, undefined);
			assert.strictEqual(result.storageLowSpaceThresholdGB, 3);
			assert.ok(!Object.hasOwn(result, 'storageLowSpaceWarningThresholdGB'));
			assert.ok(!Object.hasOwn(result, 'storageLowSpaceWarningThresholdMB'));
			assert.ok(!Object.hasOwn(result, 'storageLowSpaceThresholdMB'));
			assert.deepStrictEqual(model.configChanges(result, model.configDraft(result)), []);
			assert.deepStrictEqual(model.configChanges(result, model.cloneConfig(result)), []);
			assert.strictEqual((await client.loadConfig()).recordedThumbnailAutoEnabled, false);
			assert.strictEqual((await client.loadConfig()).epgTitleHalfWidthEnabled, true);
			const onlyOtherTab = { ...result, recordedFormat: 'unchanged-notification', recordedThumbnailAutoEnabled: true, epgTitleHalfWidthEnabled: false };
			await client.saveConfig(onlyOtherTab, undefined, result);
			assert.strictEqual(calls.at(-1).init.body.has('notifications'), false);
			assert.strictEqual((await client.loadConfig()).recordedThumbnailAutoEnabled, true);
			assert.strictEqual((await client.loadConfig()).epgTitleHalfWidthEnabled, false);
		} finally { globalThis.fetch = realFetch; }
		const deleted = model.cloneConfig(combined.body.externalNotifications);
		deleted.routes.slack = { configured: false, enabled: false };
		assert.ok(notification.read(root).routes.slack); // Staging deletion makes no server change.
		assert.strictEqual(put(original, deleted).status, 200);
		assert.strictEqual(notification.read(root).routes.slack, undefined);
		const invalid = model.cloneConfig(deleted);
		invalid.routes.mail = { configured: true, enabled: true }; // No SMTP connection information.
		assert.strictEqual(put({ recordedDir: '/should-not-save' }, invalid).status, 400);
		assert.strictEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).recordedDir, original.recordedDir);
		fs.writeFileSync(configFile, '{invalid');
		assert.strictEqual(put(original, deleted).status, 400);
		assert.strictEqual(fs.readFileSync(configFile, 'utf8'), '{invalid');
	} finally { fs.rmSync(root, { recursive: true, force: true }); }

	const serverDisabled = model.configForSave({ recordedDir: '/recorded', wuiOpenServer: false });
	assert.strictEqual(serverDisabled.wuiOpenServer, false);
	assert.ok(!Object.hasOwn(model.configForSave({ recordedDir: '/recorded' }), 'wuiOpenServer'));

});
