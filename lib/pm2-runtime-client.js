'use strict';

// Compatibility for an Upgrade launcher that was loaded before the checkout
// changed. Current Installer and Upgrade use the PM2 CLI directly.
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

function command(file, args, options = {}) {
	const result = spawnSync(file, args, {encoding: 'utf8', timeout: 30000, ...options});
	if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr || `${file} failed`);
	return result.stdout;
}

function account(key) {
	const [user, , uid, , , home] = command('getent', ['passwd', key]).trim().split(':');
	if (!user || !Number.isInteger(Number(uid)) || !path.isAbsolute(home || '') ||
		(process.getuid() !== 0 && process.getuid() !== Number(uid))) throw new Error('Cannot use this PM2 account');
	return {user, uid: Number(uid), home};
}

function existingCli(binary, pm2Home, uid, cwd) {
	const {user, home} = account(uid);
	if (path.join(home, '.pm2') !== pm2Home) throw new Error('Unexpected PM2 home');
	const pidFile = path.join(pm2Home, 'pm2.pid');
	const socket = fs.statSync(path.join(pm2Home, 'rpc.sock'));
	const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
	if (!socket.isSocket() || socket.uid !== uid || fs.statSync(pidFile).uid !== uid ||
		!Number.isSafeInteger(pid) || pid < 2 || fs.statSync('/proc/' + pid).uid !== uid ||
		!fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes('God Daemon (')) {
		throw new Error('Cannot verify the existing PM2 daemon');
	}

	const cli = fs.realpathSync(binary);
	if (!cli.endsWith('/pm2/bin/pm2')) throw new Error('Not a PM2 CLI');
	const invoke = args => {
		const env = {HOME: home, USER: user, LOGNAME: user, PM2_HOME: pm2Home, PATH: process.env.PATH};
		if (process.getuid() === uid) return command(process.execPath, [cli, ...args], {env, cwd});
		return command('runuser', ['-u', user, '--', process.execPath, cli, ...args], {env, cwd});
	};
	return invoke;
}

function resume(cli, root, snapshot, names) {
	const active = JSON.parse(cli(['jlist']));
	for (const name of names) {
		if (!['chinachu-operator', 'chinachu-wui'].includes(name)) throw new Error('Unexpected PM2 application');
		const saved = snapshot.find(item => item.name === name && item.pm2_env?.status === 'online');
		const matches = active.filter(item => item.name === name);
		const [item] = matches;
		const script = path.join(root, name.replace('chinachu-', 'app-') + '.js');
		if (matches.length !== 1 || !saved || item.pm_id !== saved.pm_id ||
			item.pm2_env?.pm_cwd !== root || item.pm2_env?.pm_exec_path !== script ||
			item.pm2_env?.status !== 'stopped' || item.pm2_env.watch || item.pm2_env.cron_restart) {
			throw new Error('PM2 registration changed: ' + name);
		}
	}
	cli(['restart', 'processes.json', '--only', names.join(',')]);
}

module.exports = {account, existingCli, resume};
if (require.main === module) {
	try {
		const [action, binary, home, uid, root, names = ''] = process.argv.slice(2);
		const cli = existingCli(binary, home, Number(uid), root);
		if (action === 'inspect') process.stdout.write(cli(['jlist']));
		else if (action === 'start' && names) resume(cli, root, JSON.parse(fs.readFileSync(0, 'utf8')), names.split(' '));
		else throw new Error('Unknown legacy PM2 action');
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
