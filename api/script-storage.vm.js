(function() {
	function readSmart() {
		try { return diskSmartState.read(define.REPOSITORY_ROOT); }
		catch (e) { return []; }
	}

	switch (request.method) {
		case 'GET':
			var storageThresholds = storageLow.resolveStorageThresholds(config);
			var warningEnabled = storageThresholds.warningEnabled;
			var action = storageLow.normalizeAction(config.storageLowSpaceAction);
			var cleanupThresholdMB = storageThresholds.cleanupThresholdMB;
			var warningThresholdMB = storageThresholds.warningThresholdMB;
			var configured = storageHealth.getDestinations(config);
			var currentThresholds = {
				action: action,
				cleanupMB: cleanupThresholdMB,
				warningMB: warningThresholdMB,
				warningEnabled: warningEnabled
			};
			var snapshot = storageRuntimeState.readSnapshot(fs, define.STORAGE_STATE_FILE, currentThresholds);
			var runtimeState = snapshot ? snapshot.state : null;
			// Thresholds changed but the Operator has not been restarted: show its capacity, judged by the current thresholds.
			var operatorOutdated = !!(snapshot && snapshot.outdated);

			var observedByToken = {};
			if (runtimeState) {
				runtimeState.storages.forEach(function (storage) {
					var destination = configured.find(function (item) {
						return storageRuntimeState.matchesDestination(storage, item);
					});
					if (!destination) return;
					var token = storage.id ? 'id:' + storage.id : 'path:' + path.resolve(storage.path || storage.configuredPath || '');
					observedByToken[token] = storage;
				});
			}

			var currentWindowMs = 30000;
			var now = Date.now();
			var storageUsage = configured.map(function (destination) {
				var token = destination.id ? 'id:' + destination.id : 'path:' + path.resolve(destination.path);
				var observed = observedByToken[token];
				var storage = observed ? Object.assign({}, observed) : {
					id: destination.id || null,
					name: destination.name,
					path: destination.path,
					configuredPath: destination.configuredPath,
					expectedMount: destination.expectedMount,
					rootProtectionEnabled: destination.rootProtectionEnabled === true,
					status: 'unobserved',
					detail: 'Capacity has not been checked by an Operator storage event.',
					capacityReliable: false,
					capacityCheckedAt: null,
					total: null,
					used: null,
					available: null,
					lowSpacePhase: null,
					stopNewRecordings: false
				};
				storage.id = destination.id || null;
				storage.name = destination.name;
				storage.path = destination.path;
				storage.configuredPath = destination.configuredPath;
				storage.expectedMount = destination.expectedMount;
				storage.rootProtectionEnabled = destination.rootProtectionEnabled === true;
				storage.lowStorageManaged = true;
				storage.recorded = null;
				storage.capacityStale = storage.safetyBlocked === true ? false :
					!storage.capacityCheckedAt || now - storage.capacityCheckedAt > currentWindowMs;
				if (operatorOutdated && observed) storageRuntimeState.reclassify(storage, currentThresholds);
				storage.observedStatus = storage.status;
				storage.observedLowSpacePhase = storage.lowSpacePhase || null;
				storage.lowSpaceCurrent = storage.status === 'low-space' && !storage.capacityStale;
				if (storage.capacityStale && storage.capacityCheckedAt) {
					storage.status = 'stale';
					storage.lowSpacePhase = null;
					storage.stopNewRecordings = false;
				}
				if (!storage.capacityCheckedAt && storage.identityCheckedAt && now - storage.identityCheckedAt > currentWindowMs &&
					storage.status !== 'unobserved' && storage.safetyBlocked !== true) {
					storage.status = 'stale';
					storage.stopNewRecordings = false;
				}
				return storage;
			});

			// The same outlook the Operator warns with (lib/storage-forecast.js).
			var shortageDays = storageLow.resolveShortageWarningDays ? storageLow.resolveShortageWarningDays(config) : 0;
			storageUsage.forEach(function (storage) {
				storage.shortageForecast = null;
				storage.shortageLeft = null;
				storage.shortageBasis = null;
				storage.shortageSoon = false;
				if (typeof storageOutlook === 'undefined' || storage.capacityReliable !== true || !storage.filesystemId) return;
				var phase = storageLow.getPhase(storage.available / 1024 / 1024, cleanupThresholdMB, warningThresholdMB, warningEnabled);
				if (phase === 'cleanup') return;
				// Destinations on one disk may have been checked at different times.
				var latest = storageUsage.filter(function (other) {
					return other.filesystemId === storage.filesystemId && other.capacityReliable === true;
				}).sort(function (a, b) { return b.capacityCheckedAt - a.capacityCheckedAt; })[0];
				try {
					var outlook = storageOutlook({
						filesystemId: latest.filesystemId, roots: latest.roots, availableBytes: latest.available
					}, cleanupThresholdMB * 1024 * 1024);
					storage.shortageSoon = phase !== 'warning' && outlook.soon(shortageDays);
					storage.shortageForecast = outlook.text || null;
					storage.shortageLeft = outlook.left || null;
					storage.shortageBasis = outlook.basis || null;
				} catch (e) {
					util.log('WARNING: Storage forecast failed: ' + e.message);
				}
			});

			var defaultStorage = storageUsage.find(function (storage) {
				return storage.id === null;
			}) || storageUsage[0] || {};
			var result = {
				schemaVersion: 3,
				storages: storageUsage,
				thresholds: {
					warningEnabled: warningEnabled,
					warningMB: warningThresholdMB,
					cleanupMB: cleanupThresholdMB,
					action: action,
					configuredAction: typeof config.storageLowSpaceAction === 'string' ? config.storageLowSpaceAction : null,
					warningIntervalMinutes: storageLow.resolvePositiveNumber(config.storageLowSpaceWarningIntervalMinutes, 180),
					criticalIntervalMinutes: storageLow.resolvePositiveNumber(config.storageLowSpaceCriticalNotifyIntervalMinutes, 180),
					operatorOutdated: operatorOutdated,
					operatorThresholds: operatorOutdated ? (runtimeState.thresholds ? Object.assign({ action: runtimeState.action || null }, runtimeState.thresholds) : { action: runtimeState.action || null }) : null
				},
				// File totals are intentionally not recomputed here: doing so would wake every recording filesystem.
				recorded: null,
				size: defaultStorage.total === undefined ? null : defaultStorage.total,
				used: defaultStorage.used === undefined ? null : defaultStorage.used,
				avail: defaultStorage.available === undefined ? null : defaultStorage.available,
				// Disks smartd warned about (tools/smartd-notify.js); a WUI started before this knows none.
				smart: typeof diskSmartState === 'undefined' ? [] : readSmart()
			};

			response.head(200);
			response.end(JSON.stringify(result, null, '  '));
			return;

		case 'POST':
			if (/^\/api\/storage\/smart\.json(?:\?|$)/.test(request.url)) {
				var device = request.query && request.query.device;
				var marked = typeof diskSmartState !== 'undefined' && typeof device === 'string' &&
					diskSmartState.acknowledge(define.REPOSITORY_ROOT, device);
				response.head(marked ? 200 : 404);
				response.end(JSON.stringify(marked ? { ok: true } : { error: 'not_found', message: 'このディスクの記録はありません。' }));
				return;
			}
			var refreshRequest = request.query || {};
			storageRefreshIpc.request({
				socketPath: define.STORAGE_REFRESH_SOCKET,
				timeoutMs: 120000
			}, refreshRequest).then(function (result) {
				response.head(200);
				response.end(JSON.stringify(result, null, '  '));
			}).catch(function (error) {
				var statusCode = Number(error && error.statusCode);
				if (!statusCode || statusCode < 400 || statusCode > 599) statusCode = 500;
				response.head(statusCode);
				response.end(JSON.stringify({
					error: error && error.code || 'refresh_failed',
					message: error && error.publicMessage || '容量情報を更新できませんでした。'
				}, null, '  '));
			});
			return;
	}
})();
