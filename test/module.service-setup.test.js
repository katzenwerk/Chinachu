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
			status: 'online', exec_interpreter: '.nave/node', pm_cwd: root,
			pm_exec_path: path.join(root, name.replace('chinachu-', 'app-') + '.js')
		}
	}));
}

test('registers and saves a dedicated setup using PM2 and reuses an existing external setup', t => {
	const root = fixture(t);
	const existing = apps(root);
	const [operator, wui] = existing;
	const stoppedWui = { ...wui, pid: 0, pm2_env: { ...wui.pm2_env, status: 'stopped' } };
	const erroredOperator = { ...operator, pid: 0, pm2_env: { ...operator.pm2_env, status: 'errored' } };
	for (const [before, saved, shared, expected, after = existing, stopped = ''] of [
		[[], [], false, ['start processes.json --only chinachu-operator,chinachu-wui', 'save --force', 'startup']],
		[existing, existing, false, []],
		[existing, [{name: 'other-app'}], true, []],
		[[erroredOperator, stoppedWui], [operator, stoppedWui], false,
			['restart chinachu-operator', 'save --force'], [operator, stoppedWui], 'chinachu-wui']
	]) {
		const result = shell(root, String.raw`
			manager_user=fixture; SERVICE_SETUP_LOCAL_USER=fixture
			service_setup_user_home() { printf '%s/fixture-home\n' "$CHINACHU_DIR"; }
			upgrade_pm2_runtime_valid() {
				if [ -n "$setup_stopped" ]; then [ "$2" = chinachu-operator ]
				else [ "$2" = 'chinachu-operator chinachu-wui' ]; fi
			}
			manager_legacy_pid=''; manager_backup='[]'; setup_refresh_backup=false
			manager_active="$1"; manager_saved="$2"
			fixture_after="$3"; setup_dedicated="$4"; setup_stopped="$5"
			service_setup_read_manager() { manager_active="$fixture_after"; }
			service_setup_pm2_as_user() { shift; printf '%s\n' "$*" >> calls; }
			service_setup_pm2_startup() { echo "$1" >> calls; touch enabled; }
			service_setup_check_startup() { return 0; }
			systemctl() { [ "$*" = 'is-enabled --quiet pm2-fixture.service' ] && [ -e enabled ]; }
			: > calls
			rm -f enabled
			if [ "$manager_active" != '[]' ]; then touch enabled; fi
			service_setup_apply
		`, JSON.stringify(before), JSON.stringify(saved), JSON.stringify(after), String(!shared), stopped);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.deepEqual(fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean), expected);
		if (shared) assert.match(result.stdout, /共有 PM2/);
	}
});

test('reuses external PM2 and replaces a recognized Local PM2 link during user npm setup', t => {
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
			HOME="$home" PATH="$home/.local/bin:$external:$PATH" bash -c "$@"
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
});

test('requires explicit cleanup for legacy PM2 and preserves other applications and files', t => {
	const root = fixture(t);
	const legacy = apps(root).map(item => ({
		...item, pm2_env: {...item.pm2_env, exec_interpreter: 'node'}
	}));
	const other = {name: 'mirakurun'};
	for (const scenario of [
		{mode: 'repair', active: legacy, saved: legacy, refused: /解除・整理.*Full/},
		{mode: 'legacy', active: legacy, saved: legacy},
		{mode: 'saved-only', active: [], saved: legacy},
		{mode: 'shared-live', active: [...legacy, other], saved: [other]},
		{mode: 'shared-saved', active: [...legacy, other], saved: [other], backup: legacy, refused: /共有 PM2/},
		{mode: 'custom', active: legacy, saved: legacy, refused: /独自/},
		{mode: 'cancel', active: legacy, saved: legacy},
		{mode: 'external', active: apps(root), saved: apps(root)}
	]) {
		const result = shell(root, String.raw`
			fixture_mode="$1"; initial_active="$2"; initial_saved="$3"; initial_backup="$4"
			UPGRADE_USER=fixture; SERVICE_SETUP_LOCAL_USER=fixture; manager_user=fixture
			installer_lifecycle_lock() { :; }
			id() { stat -c %u "$CHINACHU_DIR"; }
			service_setup_choose_manager() { manager_user=fixture; }
			service_setup_user_home() { printf '%s/home\n' "$CHINACHU_DIR"; }
			service_setup_read_unit() {
				[ "$1" = fixture ] && [ ! -e unit-removed ] || return 0
				if [[ "$fixture_mode" = external || "$fixture_mode" = shared-live ]]; then echo 'external unit'; return; fi
				cat <<EOF
# /etc/systemd/system/pm2-fixture.service
[Unit]
Description=PM2 process manager
After=network.target
[Service]
Type=forking
User=fixture
LimitNOFILE=infinity
LimitNPROC=infinity
LimitCORE=infinity
Environment=PATH=$NAVE_DIR:/usr/bin
Environment=PM2_HOME=$CHINACHU_DIR/home/.pm2
PIDFile=$CHINACHU_DIR/home/.pm2/pm2.pid
Restart=on-failure
ExecStart=$NAVE_DIR/node $NAVE_DIR/pm2-cli resurrect
ExecReload=$NAVE_DIR/node $NAVE_DIR/pm2-cli reload all
ExecStop=$NAVE_DIR/node $NAVE_DIR/pm2-cli kill
[Install]
WantedBy=multi-user.target
EOF
				if [ "$fixture_mode" = custom ]; then echo '# /etc/systemd/system/pm2-fixture.service.d/custom.conf'; fi
				return 0
			}
			service_setup_read_manager() {
				manager_active='[]'; manager_saved='[]'; manager_backup='[]'
				manager_pid=''; manager_legacy_pid=''; manager_saved_damaged=false
				[ "$1" = fixture ] || return 0
				manager_active=$(cat active)
				service_setup_read_saved "$CHINACHU_DIR/home" || return 1
				[ "$fixture_mode" != saved-only ] && [ ! -e daemon-killed ] || return 0
				manager_pid=2147483646
				if [[ "$fixture_mode" != external && "$fixture_mode" != shared-live ]]; then manager_legacy_pid="$manager_pid"; fi
			}
			service_setup_daemon_pid() { [ ! -e daemon-killed ] && echo 2147483646; }
			service_setup_chinachu_pids() { :; }
			service_setup_guard_activity() { echo guard >> calls; }
			confirm_installer_action() { echo confirm >> calls; [ "$fixture_mode" != cancel ]; }
			service_setup_find_legacy_cli() { :; }
			service_setup_shell() { return 1; }
			service_setup_as_account() {
				[ "$1:$2:$3:$4" = 'fixture:rm:-f:--' ] &&
					[ "$5" = "$PWD/home/.pm2/dump.pm2" ] && [ "$6" = "$5.bak" ] || return 97
				command rm -f -- "$5" "$6"
			}
			service_setup_pm2_as_user() {
				shift; echo "$*" >> calls
				case "$1" in
					delete) [ "$2 $3" = 'chinachu-operator chinachu-wui' ] || return 97
						if [ "$fixture_mode" = shared-live ]; then echo '[{"name":"mirakurun"}]' > active; else echo '[]' > active; fi ;;
					jlist) cat active ;;
					save) [ "$2" = --force ] || return 97
						cp home/.pm2/dump.pm2 home/.pm2/dump.pm2.bak && cp active home/.pm2/dump.pm2 ;;
					kill) touch daemon-killed ;;
					*) return 97 ;;
				esac
			}
			service_setup_legacy_pm2() { service_setup_pm2_as_user "$@"; }
			service_setup_pm2_startup() { [ "$1" = unstartup ] && touch unit-removed; }
			systemctl() { [ "$*" = daemon-reload ]; }
			upgrade_as_user() {
				case "$1" in
					env) [ "$5 $6 $7 $8 $9" = "uninstall --global --prefix $prefix pm2" ] &&
						command rm -- "$prefix/lib/node_modules/pm2/package.json" ;;
					rm) [ "$2" = -- ] && [[ "$3" = "$PWD/"* ]] && command rm -- "$3" ;;
					*) return 97 ;;
				esac
			}
			# Only the fake startup callback can remove the unit.
			rm() {
				for arg; do
					if [[ "$arg" = /* && "$arg" != "$CHINACHU_DIR/"* ]]; then exit 97; fi
				done
				command rm "$@"
			}
			: > calls
			rm -f unit-removed daemon-killed
			prefix="$NAVE_DIR/installed/26.13.0"
			pkg="$prefix/lib/node_modules/pm2"
			mkdir -p "$pkg/bin" home/.local/bin home/.pm2
			if [ "$fixture_mode" = shared-live ]; then
				rm -f "$pkg/package.json" "$NAVE_DIR/pm2" "$NAVE_DIR/pm2-cli" home/.local/bin/pm2
			else
				printf '{}\n' > "$pkg/package.json"
				printf '# Chinachu managed PM2\n' > "$NAVE_DIR/pm2"
				ln -sfn "$pkg/bin/pm2" "$NAVE_DIR/pm2-cli"
				ln -sfn "$NAVE_DIR/pm2" home/.local/bin/pm2
			fi
			echo "$initial_active" > active
			echo "$initial_saved" > home/.pm2/dump.pm2
			echo "$initial_backup" > home/.pm2/dump.pm2.bak
			mkdir -p data recorded log
			for artifact in config.json data/recorded.json recorded/example.ts log/operator external-pm2; do
				printf '%s\n' "$artifact" > "$artifact"
			done
			if [ "$fixture_mode" = repair ]; then
				service_setup_read_manager fixture && service_setup_plan repair
			else
				service_setup_remove local
			fi
		`, scenario.mode, JSON.stringify(scenario.active), JSON.stringify(scenario.saved), JSON.stringify(scenario.backup || []));
		const {mode, refused} = scenario;
		assert.equal(result.status, refused ? 1 : 0, mode + ': ' + result.stdout + result.stderr);
		if (refused) assert.match(result.stderr, refused);
		const calls = fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean);
		const exists = name => fs.existsSync(path.join(root, name));
		const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
		for (const artifact of ['config.json', 'data/recorded.json', 'recorded/example.ts', 'log/operator', 'external-pm2']) {
			assert.equal(fs.readFileSync(path.join(root, artifact), 'utf8'), artifact + '\n');
		}
		if (refused || mode === 'cancel') {
			assert.deepEqual(calls, mode === 'cancel' ? ['guard', 'confirm'] : [], mode);
			assert.deepEqual(read('active'), scenario.active);
			assert.deepEqual(read('home/.pm2/dump.pm2'), scenario.saved);
			assert.deepEqual(read('home/.pm2/dump.pm2.bak'), scenario.backup || []);
			assert(exists('.nave/pm2'));
			continue;
		}
		if (mode === 'shared-live') {
			assert.deepEqual(read('active'), [other]);
			assert.deepEqual(read('home/.pm2/dump.pm2'), [other]);
			assert.deepEqual(calls, ['guard', 'confirm', 'guard', 'delete chinachu-operator chinachu-wui']);
			assert(!exists('daemon-killed'));
			assert(!exists('unit-removed'));
			continue;
		}
		assert.deepEqual(read('active'), []);
		assert.equal(exists('daemon-killed'), mode === 'legacy', mode);
		assert.equal(exists('unit-removed'), mode !== 'external', mode);
		assert.equal(calls.includes('save --force'), mode !== 'saved-only');
		for (const file of ['home/.pm2/dump.pm2', 'home/.pm2/dump.pm2.bak']) {
			if (mode === 'saved-only') assert(!exists(file));
			else assert.deepEqual(read(file), []);
		}
		assert(!exists('.nave/pm2'));
		assert(!fs.lstatSync(path.join(root, '.nave/pm2-cli'), {throwIfNoEntry: false}));
		assert(!fs.lstatSync(path.join(root, 'home/.local/bin/pm2'), {throwIfNoEntry: false}));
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
});
