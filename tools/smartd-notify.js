'use strict';

// Forwards a smartd warning to the external notification routes set up in the WUI.
// smartd runs it through tools/smartd-notify, which passes the SMARTD_* variables.

const fs = require('node:fs');
const path = require('node:path');
const external = require('../lib/external-notification');
const diskSmartState = require('../lib/disk-smart-state');
const storageHealth = require('../lib/storage-health');

const ROOT = path.resolve(__dirname, '..');
const SYS_BLOCK = '/sys/class/block';

// SMARTD_FAILTYPE values listed in smartd.conf(5).
const FAILTYPES = {
	EmailTest: 'テスト（smartd の設定を確かめるための通知）',
	Health: 'ディスクの自己診断の総合判定が「不合格」',
	Usage: '劣化を示す値が基準を下回った',
	SelfTest: 'セルフテストに失敗した',
	ErrorCount: 'ディスクのエラー記録が増えた',
	CurrentPendingSector: '読み取れないセクタがある',
	OfflineUncorrectableSector: '修復できないセクタがある',
	Temperature: '温度が上限を超えた',
	FailedHealthCheck: 'ディスクの状態を読み取れない',
	FailedReadSmartData: 'ディスクの状態を読み取れない',
	FailedReadSmartErrorLog: 'ディスクのエラー記録を読み取れない',
	FailedReadSmartSelfTestLog: 'セルフテストの記録を読み取れない',
	FailedOpenDevice: 'ディスクを開けない（外れた・認識されていない可能性）'
};

// The whole disks under a block device: a partition's disk, and the members of
// LVM, dm-crypt or md devices.
function underlyingDisks(name, depth = 0) {
	if (depth > 8) return [];
	const entry = path.join(SYS_BLOCK, name);
	let slaves = [];
	try { slaves = fs.readdirSync(path.join(entry, 'slaves')); } catch (_) {}
	if (slaves.length) return slaves.flatMap(slave => underlyingDisks(slave, depth + 1));
	if (fs.existsSync(path.join(entry, 'partition'))) {
		try { return [path.basename(path.dirname(fs.realpathSync(entry)))]; } catch (_) { return []; }
	}
	return [name];
}

function blockName(devicePath) {
	try { return path.basename(fs.realpathSync(devicePath)); } catch (_) { return null; }
}

function affectedDestinations(device) {
	const disk = blockName(device);
	if (!disk) return [];
	const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
	const mountInfo = storageHealth.readMountInfo(fs);
	return storageHealth.getDestinations(config).filter(destination => {
		const mount = storageHealth.findMount(mountInfo.mounts, destination.path);
		if (!mount || !mount.source.startsWith('/dev/')) return false;
		const name = blockName(mount.source);
		return !!name && underlyingDisks(name).includes(disk);
	}).map(destination => destination.configuredPath);
}

function detailText(env, destinations) {
	const failType = env.SMARTD_FAILTYPE || '';
	return [
		'内容: ' + (FAILTYPES[failType] || failType || '不明'),
		'ディスク: ' + (env.SMARTD_DEVICEINFO ? env.SMARTD_DEVICESTRING + '（' + env.SMARTD_DEVICEINFO + '）' : env.SMARTD_DEVICESTRING || env.SMARTD_DEVICE || '不明'),
		destinations.length ? '録画先: ' + destinations.join(', ') : '',
		env.SMARTD_TFIRST ? '最初に検出: ' + env.SMARTD_TFIRST : '',
		env.SMARTD_MESSAGE ? 'smartd: ' + env.SMARTD_MESSAGE : ''
	].filter(Boolean).join('\n');
}

async function main() {
	const env = process.env;
	// smartd starts it in /; config.json paths are relative to the Chinachu folder, as for the Operator.
	process.chdir(ROOT);
	if (!env.SMARTD_FAILTYPE && !env.SMARTD_DEVICE) {
		console.error('smartd から呼ばれたときに使います。登録の仕方は WUI のヘルプ「通知」を見てください。');
		return 2;
	}
	let destinations = [];
	try { destinations = env.SMARTD_DEVICE ? affectedDestinations(env.SMARTD_DEVICE) : []; }
	catch (_) { console.error('WARNING: 録画先とディスクの対応を調べられませんでした。'); }
	// Kept for the home and storage pages whatever the notification settings are; a test is not a problem.
	if (env.SMARTD_FAILTYPE !== 'EmailTest') {
		try {
			diskSmartState.record(ROOT, { device: env.SMARTD_DEVICESTRING || env.SMARTD_DEVICE, deviceInfo: env.SMARTD_DEVICEINFO,
				failType: env.SMARTD_FAILTYPE, label: FAILTYPES[env.SMARTD_FAILTYPE] || env.SMARTD_FAILTYPE || '不明',
				message: env.SMARTD_MESSAGE, destinations });
		} catch (_) { console.error('WARNING: ディスクの異常を Chinachu の記録に残せませんでした。'); }
	}
	const results = await external.send(ROOT, 'disk', null, detailText(env, destinations), { log: line => console.error(line) });
	if (!results.length) {
		console.error('通知は送られませんでした。通知イベント「ディスクの異常」がオフか、通知の経路が有効になっていません。');
		return 1;
	}
	return results.some(result => result.ok) ? 0 : 1;
}

main().then(code => { process.exitCode = code; }, error => {
	console.error('ERROR: ' + (error && error.message || error));
	process.exitCode = 1;
});
