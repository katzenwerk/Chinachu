'use strict';

const childProcess = require('child_process');
const { formatStorageGB } = require('../next-web/services/storage-thresholds');

const DEFAULT_TIMEOUT_MS = 1000 * 60;
const DEFAULT_KILL_GRACE_MS = 1000 * 5;

function normalizeCommand(value) {
	if (typeof value === 'string' && value.length > 0) {
		return {
			executable: value,
			args: []
		};
	}

	if (Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string') && value[0].length > 0) {
		return {
			executable: value[0],
			args: value.slice(1)
		};
	}

	return null;
}

function hasCommandValue(value) {
	return value !== null && typeof value !== 'undefined' && value !== '';
}

function resolveNotificationCommand(config) {
	const warnings = [];
	const notificationCommand = config.notificationCommand;
	const legacyCommand = config.storageLowSpaceCommand;

	if (hasCommandValue(notificationCommand)) {
		if (!normalizeCommand(notificationCommand)) {
			warnings.push('notificationCommand is invalid and notifications are disabled. Use an executable path or an array of executable and arguments.');
			return { command: null, source: null, warnings: warnings };
		}

		if (hasCommandValue(legacyCommand)) {
			warnings.push('storageLowSpaceCommand is deprecated and ignored because notificationCommand is configured.');
		}

		return { command: notificationCommand, source: 'notificationCommand', warnings: warnings };
	}

	if (hasCommandValue(legacyCommand)) {
		if (!normalizeCommand(legacyCommand)) {
			warnings.push('storageLowSpaceCommand is deprecated and invalid; notifications are disabled.');
			return { command: null, source: null, warnings: warnings };
		}

		warnings.push('storageLowSpaceCommand is deprecated; using it as a notificationCommand compatibility fallback.');
		return { command: legacyCommand, source: 'storageLowSpaceCommand', warnings: warnings };
	}

	return { command: null, source: null, warnings: warnings };
}

function createNotificationSender(commandValue, options) {
	const command = normalizeCommand(commandValue);
	const log = options && typeof options.log === 'function' ? options.log : function() {};
	const timeoutMs = getPositiveTimeout(options && options.timeoutMs, DEFAULT_TIMEOUT_MS);
	const killGraceMs = getPositiveTimeout(options && options.killGraceMs, DEFAULT_KILL_GRACE_MS);
	let inFlight = null;

	function getPositiveTimeout(value, defaultValue) {
		return Number.isFinite(value) && value > 0 ? value : defaultValue;
	}

	return function sendNotification(payload) {
		try {
			if (options && options.enabled && !options.enabled()) return Promise.resolve({ ok: false, skipped: true });
		} catch (_) {
			log('WARNING: Notification command ownership unavailable; legacy delivery skipped.');
			return Promise.resolve({ ok: false, skipped: true });
		}
		if (!command) {
			return Promise.resolve({ ok: false, skipped: true });
		}
		if (inFlight) {
			log('WARNING: Notification command is already running; skipping duplicate notification.');
			return Promise.resolve({ ok: false, skipped: true, reason: 'in-flight' });
		}

		let input;
		try {
			input = JSON.stringify(payload) + '\n';
		} catch (err) {
			log('WARNING: Notification payload serialization failed: ' + err.message);
			return Promise.resolve({ ok: false, error: err });
		}

		return new Promise(resolve => {
			let child;
			let finished = false;
			let timedOut = false;
			let timeoutTimer = null;
			let forceKillTimer = null;

			function finish(result) {
				if (finished) {
					return;
				}
				finished = true;
				if (timeoutTimer) {
					clearTimeout(timeoutTimer);
				}
				if (forceKillTimer) {
					clearTimeout(forceKillTimer);
				}
				if (inFlight === child) {
					inFlight = null;
				}
				resolve(result);
			}

			function killChild(signal) {
				try {
					if (!child.kill(signal)) {
						log('WARNING: Notification command could not be sent ' + signal + '.');
						return false;
					}
					return true;
				} catch (err) {
					log('WARNING: Notification command ' + signal + ' failed: ' + err.message);
					return false;
				}
			}

			try {
				child = childProcess.spawn(command.executable, command.args, {
				shell: false,
				stdio: [ 'pipe', 'ignore', 'ignore' ]
				});
			} catch (err) {
				log('WARNING: Notification command could not be started: ' + err.message);
				finish({ ok: false, error: err });
				return;
			}
			inFlight = child;
			timeoutTimer = setTimeout(() => {
				timedOut = true;
				log('WARNING: Notification command timed out after ' + timeoutMs + ' ms; sending SIGTERM.');
				killChild('SIGTERM');
				forceKillTimer = setTimeout(() => {
					if (finished) {
						return;
					}
					log('WARNING: Notification command did not exit after SIGTERM; sending SIGKILL.');
					const forceKilled = killChild('SIGKILL');
					finish({ ok: false, signal: 'SIGKILL', timedOut: true, forceKilled: forceKilled });
				}, killGraceMs);
			}, timeoutMs);

			child.once('spawn', () => {
				log('NOTIFY: External notification command started (pid=' + child.pid + ')');
			});

			child.once('error', err => {
				log('WARNING: Notification command failed to start: ' + err.message);
				finish({ ok: false, error: err, timedOut: timedOut });
			});

			child.once('close', (code, signal) => {
				if (finished) {
					return;
				}

				if (timedOut) {
					finish({ ok: false, code: code, signal: signal, timedOut: true });
					return;
				}

				if (code === 0) {
					finish({ ok: true, code: code });
					return;
				}

				const status = signal ? 'signal=' + signal : 'exit=' + code;
				log('WARNING: Notification command failed (' + status + ').');
				finish({ ok: false, code: code, signal: signal });
			});

			child.stdin.once('error', err => {
				log('WARNING: Notification command stdin failed: ' + err.message);
			});
			child.stdin.end(input, 'utf8');
		});
	};
}

function shouldSendStorageLowNotification(source, now, lastNotifiedAt, intervalMs) {
	if (source === 'storageLowSpaceCommand') {
		return true;
	}

	return source === 'notificationCommand' && now - lastNotifiedAt >= intervalMs;
}

function shouldSendStorageLowPhaseNotification(source, phase, now, lastNotifiedAtByPhase, intervalMs) {
	const lastNotifiedAt = lastNotifiedAtByPhase && lastNotifiedAtByPhase[phase] || 0;

	return shouldSendStorageLowNotification(source, now, lastNotifiedAt, intervalMs);
}

function sendStorageLowPhaseNotification(sendNotification, payload, phase, notifiedAt, lastNotifiedAtByPhase) {
	return sendNotification(payload).then(result => {
		if (result && result.ok === true) {
			lastNotifiedAtByPhase[phase] = notifiedAt;
		}

		return result;
	});
}

function createNotificationQueue(sendNotification) {
	let tail = Promise.resolve();
	return function queueNotification(payload) {
		const current = tail.then(function () {
			return sendNotification(payload);
		}, function () {
			return sendNotification(payload);
		});
		tail = current.catch(function () {});
		return current;
	};
}

function createStorageLowNotification(details) {
	const payload = {
		event: 'storage-low',
		severity: details.severity || 'critical',
		title: details.severity === 'warning' ? '[Chinachu] WARNING: Storage Low Space!' : '[Chinachu] ALERT: Storage Low Space!',
		message: `Current Free Space is ${formatStorageGB(details.availableMB, 2)}.\n` +
			// Warned by its outlook, the disk is not below any threshold yet.
			(details.shortage ? details.shortage : `Threshold is ${formatStorageGB(details.thresholdMB)}.`),
		timestamp: new Date().toISOString(),
		metadata: {
			availableBytes: details.availableBytes,
			availableMB: details.availableMB,
			thresholdMB: details.thresholdMB,
			recordedDir: details.recordedDir,
			action: details.action
		}
	};

	if (details.phase) {
		payload.metadata.phase = details.phase;
	}
	if (details.filesystemKey) payload.metadata.filesystemKey = details.filesystemKey;
	if (details.recordedDirIds) payload.metadata.recordedDirIds = details.recordedDirIds;
	if (details.destinations) payload.metadata.destinations = details.destinations;
	if (details.forecast) payload.metadata.forecast = details.forecast;

	return payload;
}

// Recordings that were not started because they would not fit on the disk.
function createStorageRefusedNotification({ group, thresholdMB, items }) {
	return {
		event: 'storage-recording-skipped',
		severity: 'critical',
		title: '[Chinachu] ALERT: Recording skipped, not enough space!',
		message: items.map(({ program, bytes }) => `${program.fullTitle || program.title} (up to about ${formatStorageGB(bytes / 1024 / 1024, 1)})`).join('\n') +
			`\nCurrent Free Space is ${formatStorageGB(group.availableBytes / 1024 / 1024, 2)}.\nThreshold is ${formatStorageGB(thresholdMB)}.`,
		timestamp: new Date().toISOString(),
		metadata: {
			availableBytes: group.availableBytes,
			thresholdMB,
			filesystemKey: group.filesystemKey,
			destinations: group.destinations,
			programs: items.map(({ program, bytes }) => ({ id: program.id, title: program.fullTitle || program.title,
				channel: program.channel?.name, start: program.start, end: program.end, estimatedBytes: Math.round(bytes) }))
		}
	};
}

module.exports = {
	createStorageRefusedNotification: createStorageRefusedNotification,
	DEFAULT_KILL_GRACE_MS: DEFAULT_KILL_GRACE_MS,
	DEFAULT_TIMEOUT_MS: DEFAULT_TIMEOUT_MS,
	createNotificationSender: createNotificationSender,
	createNotificationQueue: createNotificationQueue,
	createStorageLowNotification: createStorageLowNotification,
	normalizeCommand: normalizeCommand,
	resolveNotificationCommand: resolveNotificationCommand,
	sendStorageLowPhaseNotification: sendStorageLowPhaseNotification,
	shouldSendStorageLowNotification: shouldSendStorageLowNotification,
	shouldSendStorageLowPhaseNotification: shouldSendStorageLowPhaseNotification
};
