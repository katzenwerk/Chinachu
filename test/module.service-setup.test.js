'use strict';

const {runShell} = require('./fixtures/installer-shell');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const assert = require('node:assert/strict');

const serviceSetup = path.resolve(__dirname, '../lib/service-setup.sh');
const launcher = fs.readFileSync(path.resolve(__dirname, '../chinachu'), 'utf8').replace(/\nmain "\$@"\s*$/, '\n');

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-service-setup-'));
	t.after(() => fs.rmSync(root, {recursive: true, force: true}));
	fs.writeFileSync(path.join(root, 'launcher'), launcher);
	fs.mkdirSync(path.join(root, 'lib'));
	fs.copyFileSync(path.join(__dirname, '../lib/pm2-legacy-repair.js'), path.join(root, 'lib/pm2-legacy-repair.js'));
	return root;
}

function shell(root, body, ...args) {
	return runShell(root, ['-c', String.raw`
		. "$1/launcher"; . "$2"
		CHINACHU_DIR="$1"; NAVE_DIR="$1/.nave"; BOOTSTRAP_NODE_COMMAND="$3"
		shift 3
	` + body, 'bash', root, serviceSetup, process.execPath, ...args]);
}

function apps(root) {
	return ['chinachu-operator', 'chinachu-wui'].map((name, index) => ({
		name, pid: 100 + index, pm_id: index, pm2_env: {
			name, status: 'online', exec_interpreter: '.nave/node', pm_cwd: root,
			pm_exec_path: path.join(root, name.replace('chinachu-', 'app-') + '.js')
		}
	}));
}

test('sets up dedicated, shared and existing PM2', t => {
	// Configures dedicated and shared PM2 and manages logrotate explicitly.
	{
		const root = fixture(t);
		const existing = apps(root);
		const [operator, wui] = existing;
		const stoppedWui = { ...wui, pid: 0, pm2_env: { ...wui.pm2_env, status: 'stopped' } };
		const erroredOperator = { ...operator, pid: 0, pm2_env: { ...operator.pm2_env, status: 'errored' } };
		const savedOnly = {name: 'other-saved-app', status: 'stopped'};
		const backupOnly = {name: 'other-backup-app', status: 'online'};
		for (const [before, saved, expected, after = existing, stopped = '', backup = []] of [
			[[], [], ['start processes.json --only chinachu-operator,chinachu-wui', 'save', 'startup']],
			[existing, existing, ['save']],
			[existing, [savedOnly], [], existing, '', [backupOnly]],
			[[erroredOperator, stoppedWui], [operator, stoppedWui],
				['restart chinachu-operator', 'save'], [operator, stoppedWui], 'chinachu-wui']
		]) {
			const result = shell(root, String.raw`
				set -e
				manager_user=fixture
				service_setup_user_home() { printf '%s/fixture-home\n' "$CHINACHU_DIR"; }
				upgrade_pm2_runtime_valid() {
					if [ -n "$setup_stopped" ]; then [ "$2" = chinachu-operator ]
					else [ "$2" = 'chinachu-operator chinachu-wui' ]; fi
				}
				manager_legacy_pid=''
				active="$1"; manager_saved="$2"; fixture_after="$3"; setup_stopped="$4"; manager_backup="$5"
				service_setup_read_manager() { manager_active="$active"; }
				service_setup_account_helper() {
					[ "$1:$2" = fixture:write ] || return 97
					shift; service_setup_helper "$@"
				}
				service_setup_pm2_as_user() {
					[ "$1" = fixture ] || return 97
					shift; printf '%s\n' "$*" >> calls
					case "$1" in start|restart) active="$fixture_after" ;; esac
				}
				service_setup_pm2_startup() { echo startup >> calls; touch enabled; }
				service_setup_check_startup() { [ "$1" = fixture ] && [ -e enabled ]; }
				systemctl() { [ "$*" = 'is-enabled --quiet pm2-fixture.service' ] && [ -e enabled ]; }
				: > calls
				rm -f enabled
				if [ "$active" != '[]' ]; then touch enabled; fi
				service_setup_apply
			`, JSON.stringify(before), JSON.stringify(saved), JSON.stringify(after), stopped, JSON.stringify(backup));
			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.deepEqual(fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean), expected);
			if (saved.includes(savedOnly)) {
				for (const [filename, foreign] of [['dump.pm2', savedOnly], ['dump.pm2.bak', backupOnly]]) {
					const dump = JSON.parse(fs.readFileSync(path.join(root, 'fixture-home/.pm2', filename)));
					assert.deepEqual(dump.map(row => row.name), [foreign.name, operator.name, wui.name]);
					assert.deepEqual(dump[0], foreign);
				}
			}
		}

		const moduleEntry = (status, pid) => ({name: 'pm2-logrotate', pid, pm2_env: {status, pmx_module: true}});
		const online = moduleEntry('online', 200);
		const stopped = moduleEntry('stopped', 0);
		for (const {mode, account, module, choice, expected, status = 0} of [
			{mode: 'explicit', account: 'fixture', expected: ['inspect:fixture', 'repair:fixture', 'confirm:install:y', 'fixture:install pm2-logrotate']},
			{mode: 'explicit', account: 'root', choice: 'n', expected: ['inspect:root', 'repair:root', 'confirm:install:y']},
			{mode: 'explicit', account: 'root', module: online, expected: ['inspect:root', 'repair:root']},
			{mode: 'explicit', account: 'fixture', module: stopped, expected: ['inspect:fixture', 'repair:fixture', 'confirm:restart:n']},
			{mode: 'menu', account: 'root', module: stopped, choice: 'y', expected: ['inspect:root', 'repair:root', 'confirm:restart:n', 'root:restart pm2-logrotate']},
			{mode: 'noninteractive', account: 'fixture', expected: ['inspect:fixture', 'repair:fixture', 'confirm:install:y']},
			{mode: 'failed', account: 'fixture', expected: ['inspect:fixture', 'repair:fixture'], status: 1}
		]) {
			const result = shell(root, String.raw`
				mode="$1"; account="$2"; initial="$3"; running="$4"; answer="$5"
				UPGRADE_USER=fixture; SERVICE_SETUP_LOCAL_USER=fixture
				installer_lifecycle_lock() { :; }
				function [ {
					if [[ "$*" = '-t 0 ]' ]]; then [[ "$mode" != noninteractive ]]
					else builtin [ "$@"; fi
				}
				service_setup_repair_selected_locked() {
					printf 'repair:%s\n' "$1" >> calls
					[ "$mode" != failed ]
				}
				service_setup_daemon_pid() {
					printf 'inspect:%s\n' "$1" >> calls
					[ "$1" = "$account" ]
				}
				service_setup_read_manager() { [ "$1" = "$account" ] && manager_active=$(cat active); }
				service_setup_pm2_as_user() {
					[ "$1" = "$account" ] || return 97
					local user="$1"; shift
					printf '%s:%s\n' "$user" "$*" >> calls
					printf '%s\n' "$running" > active
				}
				confirm_installer_action() {
					local action default=n reply="$answer"
					if [ -n "$2" ]; then default="$2"; fi
					case "$1" in *導入*) action=install ;; *起動*) action=restart ;; *) return 97 ;; esac
					printf 'confirm:%s:%s\n' "$action" "$default" >> calls
					if [ -z "$reply" ]; then reply="$default"; fi
					[ -t 0 ] && [ "$reply" = y ]
				}
				: > calls
				printf '%s\n' "$initial" > active
				if [ "$mode" = menu ]; then
					service_setup_logrotate <<< 2
				else
					service_setup_logrotate "$account"
				fi
			`, mode, account, JSON.stringify(module ? [...existing, module] : existing),
				JSON.stringify([...existing, online]), choice || '');
			assert.equal(result.status, status, result.stdout + result.stderr);
			assert.deepEqual(fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n'), expected);
			assert.equal(result.stdout.includes('ログローテーションの管理先'), mode === 'menu');
		}
	}
	// Reuses external PM2 and replaces a recognized Local PM2 link during user npm setup.
	{
		const root = fixture(t);
		const home = path.join(root, 'home');
		const localBin = path.join(home, '.local/bin');
		const externalBin = path.join(root, 'external/bin');
		const externalCli = path.join(root, 'external/pm2/bin/pm2');
		const wrapper = path.join(root, '.nave/pm2');
		for (const directory of [localBin, externalBin, path.dirname(externalCli), path.dirname(wrapper)]) {
			fs.mkdirSync(directory, {recursive: true});
		}
		fs.writeFileSync(wrapper, '#!/bin/bash\n# Chinachu managed PM2\nexit 98\n', {mode: 0o755});
		fs.writeFileSync(externalCli, '#!/bin/sh\nprintf "PM2 %s\\n" "$*"\n', {mode: 0o755});
		const pm2 = path.join(externalBin, 'pm2');
		fs.symlinkSync(externalCli, pm2);
		const link = path.join(localBin, 'pm2');
		fs.symlinkSync(wrapper, link);
		const npm = path.join(externalBin, 'npm');
		fs.writeFileSync(npm, `#!/bin/sh
			printf '%s\\n' "$@" > "$HOME/npm-calls"
			cp "${externalCli}" "$HOME/.local/bin/pm2-fixture"
			mkdir -p "$HOME/.local/lib/node_modules/pm2/bin"
			mv "$HOME/.local/bin/pm2-fixture" "$HOME/.local/lib/node_modules/pm2/bin/pm2"
			ln -s ../lib/node_modules/pm2/bin/pm2 "$HOME/.local/bin/pm2"
		`, {mode: 0o755});
		fs.symlinkSync('/bin/true', path.join(externalBin, 'node'));
		const setup = String.raw`
			home="$1"; external="$2"
			service_setup_shell() {
				shift
				HOME="$home" PATH="$home/.local/bin:$external:$PATH" CHINACHU_NAVE_DIR="$NAVE_DIR" bash -c "$@"
			}
			service_setup_prepare_pm2 fixture
		`;
		let result = shell(root, setup, home, externalBin);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout, /外部 PM2 を再利用します/);
		assert(!fs.existsSync(link));
		assert(!fs.existsSync(path.join(home, 'npm-calls')));
		fs.unlinkSync(pm2);
		fs.symlinkSync(wrapper, link);
		result = shell(root, setup, home, externalBin);
		if (process.getuid() === 0) {
			assert.equal(result.status, 1, result.stdout + result.stderr);
			assert.equal(fs.readlinkSync(link), wrapper);
			assert(!fs.existsSync(path.join(home, 'npm-calls')));
		} else {
			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /外部 PM2:/);
			assert.deepEqual(fs.readFileSync(path.join(home, 'npm-calls'), 'utf8').trim().split('\n'),
				['install', '--global', '--prefix', path.join(home, '.local'), 'pm2']);
			assert(!fs.realpathSync(link).startsWith(path.join(root, '.nave')));
			for (const file of ['.bashrc', '.profile']) {
				const login = shell(root, 'HOME="$1"; . "$HOME/$2"; . "$HOME/$2"; command -v pm2', home, file);
				assert.equal(login.status, 0, login.stderr);
				assert.equal(login.stdout.trim(), link);
			}
		}
		assert(fs.existsSync(wrapper));
	}
});

// PM2 commands operate on these in-fixture state files. Saved-file parsing,
// migration planning, merging and writes use the production helper.
const simulatedManagers = String.raw`
	UPGRADE_USER=local; SERVICE_SETUP_LOCAL_USER=local
	id() { [ "$1" = -u ] && stat -c %u "$CHINACHU_DIR"; }
	installer_lifecycle_lock() { :; }
	service_setup_user_home() { printf '%s/%s\n' "$CHINACHU_DIR" "$1"; }
	service_setup_read_unit() {
		if [ "$1" = local ] && [ -e custom.conf ]; then
			printf '# %s/custom.conf\n' "$CHINACHU_DIR"; cat custom.conf
		fi
		return 0
	}
	service_setup_read_manager() {
		manager_active=$(cat "$1/active") || return 1
		manager_pid=''; manager_legacy_pid=''
		if [ -e "$1/daemon" ]; then
			manager_pid=2147483646
			if [ -e "$1/legacy-daemon" ]; then manager_legacy_pid="$manager_pid"; fi
		fi
		service_setup_read_saved "$CHINACHU_DIR/$1"
	}
	service_setup_daemon_pid() { [ -e "$1/daemon" ] && echo 2147483646; }
	service_setup_guard_activity() {
		echo guard >> calls
		[ ! -e blocked ]
	}
	confirm_installer_action() {
		echo confirm >> calls
		[ ! -e declined ]
	}
	service_setup_prepare_account() { :; }
	service_setup_external_commands() {
		external_node="$BOOTSTRAP_NODE_COMMAND"; external_cli=/bin/true; external_path="$PATH"
	}
	service_setup_as_account() {
		local user="$1" target
		shift
		case "$user" in local|root) ;; *) return 97 ;; esac
		case "$1" in
			rm)
				shift; [ "$1" != -f ] || shift
				[ "$1" = -- ] || return 97; shift
				for target; do [[ "$target" = "$CHINACHU_DIR/$user/"* ]] || return 97; done
				command rm -f -- "$@" ;;
			"$BOOTSTRAP_NODE_COMMAND")
				case "$2" in
					-e) [ "$4" = "$CHINACHU_DIR/$user/.pm2/dump.pm2" ] || return 97 ;;
					"$CHINACHU_DIR/lib/pm2-legacy-repair.js")
						[ "$3:$4:$5" = "write:$CHINACHU_DIR:$CHINACHU_DIR/$user" ] || return 97 ;;
					*) return 97 ;;
				esac
				"$@" ;;
			env)
				[ "$2" = -i ] && [ "$3" = "HOME=$CHINACHU_DIR/$user" ] || return 97
				(shift 8; [ "$1:$2:$3" = "$CHINACHU_DIR/lib/pm2-legacy-repair.js:plan:$CHINACHU_DIR" ]) || return 97
				"$@" ;;
			*) return 97 ;;
		esac
	}
	awk() {
		for value; do
			# The fixture's daemon has no host cgroup.
			[ "$value" != /proc/2147483646/cgroup ] || return 1
		done
		command awk "$@"
	}
	systemctl() {
		# Simulate a daemon started from the account's command line.
		[ "$1:$2" = is-active:--quiet ] && return 1
		echo "unexpected systemctl: $*" >&2
		return 97
	}
	service_setup_pm2_as_user() {
		local user="$1"
		shift
		case "$user" in local|root) ;; *) return 97 ;; esac
		printf '%s:%s\n' "$user" "$*" >> calls
		case "$1" in
			delete)
				shift
				"$BOOTSTRAP_NODE_COMMAND" -e '
					const fs = require("node:fs"), [file, ...names] = process.argv.slice(1);
					const rows = JSON.parse(fs.readFileSync(file));
					fs.writeFileSync(file, JSON.stringify(rows.filter(row => !names.includes(row.name))));
				' "$user/active" "$@" ;;
			kill)
				cp "$user/active" "$user/before-restart" &&
					rm -f -- "$user/daemon" "$user/legacy-daemon" &&
					printf '[]\n' > "$user/active" ;;
			resurrect)
				[ ! -e restart-fails ] || return 1
				"$BOOTSTRAP_NODE_COMMAND" -e '
					const fs = require("node:fs"), home = process.argv[1];
					const rows = JSON.parse(fs.readFileSync(home + "/.pm2/dump.pm2"));
					const modules = JSON.parse(fs.readFileSync(home + "/before-restart"))
						.filter(row => row.pm2_env?.pmx_module)
						.map(row => ({...row, pm2_env: {...row.pm2_env, status: "online"}}));
					fs.writeFileSync(home + "/active", JSON.stringify([
						...rows.map(pm2_env => ({name: pm2_env.name, pm2_env})), ...modules
					]));
				' "$user" && touch "$user/daemon" ;;
			stop)
				"$BOOTSTRAP_NODE_COMMAND" -e '
					const fs = require("node:fs"), [file, name] = process.argv.slice(1);
					const rows = JSON.parse(fs.readFileSync(file));
					rows.find(row => row.name === name).pm2_env.status = "stopped";
					fs.writeFileSync(file, JSON.stringify(rows));
				' "$user/active" "$2" ;;
			*) return 97 ;;
		esac
	}
	: > calls
`;

function writeManagers(root, localActive, localSaved, localBackup, rootActive = [], rootSaved = []) {
	for (const [name, active, saved, backup] of [
		['local', localActive, localSaved, localBackup],
		['root', rootActive, rootSaved, rootSaved]
	]) {
		const home = path.join(root, name);
		fs.mkdirSync(path.join(home, '.pm2'), {recursive: true});
		fs.mkdirSync(path.join(home, '.local/bin'), {recursive: true});
		for (const [file, value] of [['active', active], ['.pm2/dump.pm2', saved], ['.pm2/dump.pm2.bak', backup]]) {
			fs.writeFileSync(path.join(home, file), JSON.stringify(value));
		}
		if (active.length) fs.writeFileSync(path.join(home, 'daemon'), '');
		fs.writeFileSync(path.join(home, '.pm2/module_conf.json'), '{"retain":7}');
		fs.symlinkSync(path.join(root, '.nave/pm2'), path.join(home, '.local/bin/pm2'));
	}
	const bin = path.join(root, '.nave/installed/24.20.0/bin');
	fs.mkdirSync(bin, {recursive: true});
	fs.mkdirSync(path.join(bin, '../lib/node_modules/pm2'), {recursive: true});
	fs.writeFileSync(path.join(bin, '../lib/node_modules/pm2/package.json'), '{}');
	fs.writeFileSync(path.join(bin, 'node'), 'old runtime fixture');
	fs.writeFileSync(path.join(root, '.nave/pm2'), '# Chinachu managed PM2\n');
	fs.symlinkSync('installed/24.20.0/lib/node_modules/pm2/bin/pm2', path.join(root, '.nave/pm2-cli'));
}

test('repairs legacy PM2 references while preserving applications, saved state and account boundaries', t => {
	const read = (root, name) => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
	const calls = root => fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean);
	const exists = (root, file) => Boolean(fs.lstatSync(path.join(root, file), {throwIfNoEntry: false}));
	for (const mode of ['repair', 'saved-only', 'declined', 'blocked', 'custom', 'restart-fails', 'local-first', 'root-first', 'cleanup']) {
		const root = fixture(t);
		const [operator, wui] = apps(root);
		const legacy = (item, status = 'online') => ({...item, pm2_env: {...item.pm2_env, name: item.name,
			status, exec_interpreter: path.join(root, '.nave/installed/24.20.0/bin/node')}});
		const oldOperator = legacy(operator);
		const stoppedWui = legacy({...wui, pid: 0}, 'stopped');
		const other = {name: 'mirakurun', pm2_env: {name: 'mirakurun', status: 'online', exec_interpreter: 'node',
			PATH: path.join(root, '.nave') + ':/usr/bin'}};
		const rotate = {name: 'pm2-logrotate', pm2_env: {name: 'pm2-logrotate', status: 'stopped', pmx_module: true}};
		const savedOnly = {name: 'saved-only', status: 'stopped', exec_interpreter: 'node'};
		const backupOnly = {name: 'backup-only', status: 'stopped'};
		const active = mode === 'saved-only' ? [] : [oldOperator, stoppedWui, other, rotate];
		const saved = [oldOperator.pm2_env, stoppedWui.pm2_env, savedOnly];
		const backup = [oldOperator.pm2_env, backupOnly];
		writeManagers(root, active, mode === 'saved-only' ? null : saved, backup,
			mode === 'root-first' || mode === 'local-first' || mode === 'cleanup' ? [legacy(operator)] : [],
			[legacy(operator).pm2_env, backupOnly]);

		if (['declined', 'blocked', 'restart-fails'].includes(mode)) fs.writeFileSync(path.join(root, mode), '');
		if (mode === 'repair') fs.writeFileSync(path.join(root, 'local/legacy-daemon'), '');
		if (mode === 'custom') fs.writeFileSync(path.join(root, 'custom.conf'), 'Environment=PATH=' + root + '/.nave:/usr/bin\n');
		const beforeRoot = read(root, 'root/.pm2/dump.pm2');
		if (mode === 'cleanup') {
			const result = shell(root, simulatedManagers + '\nservice_setup_remove local\n');
			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.deepEqual(read(root, 'local/active'), [other, rotate]);
			assert.deepEqual(read(root, 'local/.pm2/dump.pm2'), [savedOnly]);
			assert.deepEqual(read(root, 'local/.pm2/dump.pm2.bak'), [backupOnly]);
			assert.deepEqual(read(root, 'root/.pm2/dump.pm2'), beforeRoot);
			assert.deepEqual(calls(root), ['guard', 'confirm', 'local:delete chinachu-operator chinachu-wui']);
			assert(exists(root, '.nave/pm2'));
			continue;
		}
		if (mode === 'local-first' || mode === 'root-first') {
			const first = mode === 'local-first' ? 'local' : 'root';
			const second = first === 'local' ? 'root' : 'local';
			const before = read(root, second + '/.pm2/dump.pm2');
			const firstResult = shell(root, simulatedManagers + '\nservice_setup_legacy_repair_locked "$1"\n', first);
			assert.equal(firstResult.status, 0, firstResult.stdout + firstResult.stderr);
			assert.deepEqual(read(root, second + '/.pm2/dump.pm2'), before);
			assert(calls(root).includes(first + ':resurrect'));
			assert(!calls(root).some(call => call.startsWith(second + ':')));
			assert(exists(root, '.nave/pm2'), 'the other manager still references the old runtime');
			const lastResult = shell(root, simulatedManagers + '\nservice_setup_legacy_repair_locked "$1"\n', second);
			assert.equal(lastResult.status, 0, lastResult.stdout + lastResult.stderr);
			assert(!exists(root, '.nave/pm2'));
			continue;
		}

		const artifacts = ['config.json', 'data/recorded.json', 'recorded/example.ts', 'log/operator'];
		for (const file of artifacts) {
			const target = path.join(root, file);
			fs.mkdirSync(path.dirname(target), {recursive: true});
			fs.writeFileSync(target, file);
		}
		const result = shell(root, simulatedManagers + '\nservice_setup_legacy_repair_locked\n');
		for (const file of artifacts) assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), file);
		assert.equal(result.status, {declined: 2, blocked: 1, custom: 1, 'restart-fails': 1}[mode] || 0,
			mode + ': ' + result.stdout + result.stderr);
		if (['declined', 'blocked', 'custom'].includes(mode)) {
			if (mode === 'custom') assert.match(result.stderr, /local PM2 の修復準備に失敗/);
			assert.deepEqual(read(root, 'local/active'), active);
			assert.deepEqual(read(root, 'local/.pm2/dump.pm2'), saved);
			assert.deepEqual(read(root, 'root/.pm2/dump.pm2'), beforeRoot);
			assert.deepEqual(calls(root), mode === 'blocked' ? ['confirm', 'guard'] : ['confirm']);
			assert(exists(root, '.nave/pm2'));
			continue;
		}
		const primary = read(root, 'local/.pm2/dump.pm2');
		const secondary = read(root, 'local/.pm2/dump.pm2.bak');
		assert.deepEqual(secondary.map(row => row.name), [operator.name, backupOnly.name]);
		assert.deepEqual(secondary[1], backupOnly);
		assert.equal(secondary[0].exec_interpreter, path.join(root, '.nave/node'));
		if (mode === 'restart-fails') {
			assert(exists(root, '.nave/pm2'));
			assert.deepEqual(primary.map(row => row.name), [operator.name, wui.name, 'mirakurun', savedOnly.name]);
			assert.deepEqual(primary.at(-1), savedOnly);
			assert.deepEqual(calls(root), ['confirm', 'guard', 'local:kill', 'local:resurrect']);
			continue;
		}
		if (mode === 'saved-only') {
			assert.deepEqual(primary, secondary);
			assert.deepEqual(calls(root), ['confirm']);
			assert.deepEqual(read(root, 'local/active'), []);
		} else {
			assert.deepEqual(calls(root), ['confirm', 'guard', 'local:kill', 'local:resurrect', 'local:stop pm2-logrotate']);
			assert.deepEqual(primary.map(row => row.name), [operator.name, wui.name, savedOnly.name]);
			assert.deepEqual(primary.at(-1), savedOnly);
			const running = read(root, 'local/active');
			assert.deepEqual(running.map(row => [row.name, row.pm2_env.status]),
				[[operator.name, 'online'], [wui.name, 'stopped'], ['mirakurun', 'online'], ['pm2-logrotate', 'stopped']]);
			assert.equal(running[2].pm2_env.exec_interpreter, process.execPath);
			assert(!running[2].pm2_env.PATH.includes(path.join(root, '.nave')));
		}
		assert.equal(read(root, 'root/.pm2/dump.pm2')[0].exec_interpreter, path.join(root, '.nave/node'));
		assert.deepEqual(read(root, 'local/.pm2/module_conf.json'), {retain: 7});
		for (const file of ['.nave/pm2', '.nave/pm2-cli', 'local/.local/bin/pm2', 'root/.local/bin/pm2',
			'.nave/installed/24.20.0/lib/node_modules/pm2']) assert(!exists(root, file), file);
		assert(exists(root, '.nave/installed/24.20.0/bin/node'));
	}
});

test('blocks migration while recording, resume is pending, or a reservation is imminent', t => {
	const root = fixture(t);
	fs.mkdirSync(path.join(root, 'data'));
	for (const name of ['recording', 'recorded', 'reserves', 'reserves2']) {
		fs.writeFileSync(path.join(root, 'data', name + '.json'), '[]');
	}
	assert.equal(shell(root, '\nservice_setup_guard_activity').status, 0);
	for (const [file, rows, message] of [
		['recording', [{}], /録画中/],
		['recorded', [{operatorResumePending: true, end: Date.now() + 60000}], /再開待ち/],
		['reserves', [{start: Date.now() + 60000, end: Date.now() + 120000}], /直近予約/]
	]) {
		const target = path.join(root, 'data', file + '.json');
		fs.writeFileSync(target, JSON.stringify(rows));
		const result = shell(root, '\nservice_setup_guard_activity');
		assert.equal(result.status, 1);
		assert.match(result.stderr, message);
		fs.writeFileSync(target, '[]');
	}
	fs.writeFileSync(path.join(root, 'data/reserves2.json'), '[{');
	const unreadable = shell(root, '\nservice_setup_guard_activity');
	assert.equal(unreadable.status, 2);
	assert.match(unreadable.stderr, /確認できませんでした.*reserves2\.json/);
});
