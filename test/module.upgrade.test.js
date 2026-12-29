'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {runShell} = require('./fixtures/installer-shell');
const test = require('node:test');

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-upgrade-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const source = fs.readFileSync(path.join(__dirname, '../chinachu'), 'utf8').replace(/\nmain "\$@"\s*$/, '\n');
	fs.writeFileSync(path.join(root, 'launcher.sh'), source);
	return root;
}

function shell(root, source, args = []) {
	return runShell(root, ['-c', 'set -e\n. "$1/launcher.sh"\nCHINACHU_DIR="$1"; NAVE_DIR="$1/.nave"; BOOTSTRAP_NODE_COMMAND="$2"\ncd "$1"\n' + source, 'bash', root, process.execPath, ...args]);
}

test('Upgrade validates the target before restoration and only recovers an unchanged failed merge', t => {
	const root = fixture(t);
	fs.mkdirSync(path.join(root, 'lib'));
	fs.writeFileSync(path.join(root, 'lib/service-setup.sh'), '');
	fs.writeFileSync(path.join(root, 'package.json'), '{"version":"1.0.0"}');
	fs.writeFileSync(path.join(root, 'package-lock.json'), '{"version":"1.0.0","packages":{"":{"version":"1.0.0"}}}');
	for (const scenario of ['runtime', 'docs', 'same', 'same-pulled', 'same-activation-failure', 'prepare-failure', 'stop-failure', 'merge-unapplied',
		'merge-dirty', 'merge-applied', 'merge-wrong-head', 'activate-failure', 'bootstrap-failure', 'verify-failure', 'busy', 'activity-unknown']) {
		const result = shell(root, String.raw`
scenario="$3"; : > calls; echo head > current-head; : > tracked-diff
id() { [ "$1" = -u ] && echo 0; }
NODE_VER=25.0.0
service_setup_origin_user() { echo fixture; }
installer_check_environment() { return 0; }
installer_lifecycle_lock() { return 0; }
upgrade_verify_repository_owner() { return 0; }
resolve_bootstrap_node() { return 0; }
service_setup_legacy_needed() { return 1; }
service_setup_select_manager() {
 if [ "$scenario" != same ]; then manager_prefix=LOCAL; manager_user=fixture; online_names='chinachu-operator'; fi
 if [ "$scenario" = same-pulled ]; then manager_active='[{"name":"chinachu-operator","pm2_env":{"pm_uptime":1700000000999}}]'; fi
}
chinachu_installer_node_ready() { [ "$NODE_VER" = 25.0.0 ] && [ "$scenario" != same-activation-failure ]; }
chinachu_installer_dependencies_ready() { return 0; }
chinachu_installer_ffmpeg() { return 0; }
upgrade_pm2_runtime_valid() { return 0; }
upgrade_git() {
 if [ "$1" = -c ]; then shift 2; fi
 case "$1" in
 branch) echo thorn;;
 rev-parse) case "$*" in *--short*) echo "$3";; *'HEAD@{1700000000 +0000}') echo old;; *HEAD) cat current-head;; *verify*) [[ "$scenario" == same* ]] && echo head || echo target;; *) echo origin/thorn;; esac;;
 config) echo origin;;
 fetch|read-tree|merge-base) return 0;;
 show)
  case "$2" in
   head:package.json | old:package.json) echo '{"version":"1.0.0"}';;
   *:package.json) echo '{"version":"1.0.1"}';;
   *:package-lock.json) echo '{"version":"1.0.1","packages":{"":{"version":"1.0.1"}}}';;
   *:chinachu) case "$scenario" in docs) echo NODE_VER=25.0.0;; *) echo NODE_VER=27.12.0;; esac;;
   *) return 81;;
  esac;;
 rev-list) echo 3;;
 diff) if [ "$2" = --name-only ] && [ "$3" = old ]; then echo app-operator.js; elif [ "$2" = --name-only ]; then
  case "$scenario" in same*) :;; docs) printf 'README.md\npackage.json\npackage-lock.json\n';; *) echo README.md;; esac
 elif [ "$2" = --binary ]; then cat tracked-diff; fi;;
 status) return 0;;
 merge)
  echo merge >> calls
  case "$scenario" in
   merge-unapplied) return 1;;
   merge-dirty) echo changed > tracked-diff; return 1;;
   merge-applied) echo target > current-head; return 1;;
   merge-wrong-head) echo unexpected > current-head;;
   *) echo target > current-head;;
  esac;;
 *) return 80;;
 esac
}
upgrade_prepare_target() {
 echo "prepare:$NODE_VER:$3:$4:$5" >> calls
 [ "$scenario" != prepare-failure ] || return 1
 [ "$4" != true ] || mkdir "$2/dependencies"
}
upgrade_revalidate_pm2_manager() { return 0; }
upgrade_activity_snapshot() { printf '0\tnone\n'; }
upgrade_show_activity() { return 0; }
service_setup_guard_activity() { [ "$scenario" != activity-unknown ] || { echo unreadable >&2; return 2; }; [ "$scenario" != busy ] || { echo '録画中のためサービス操作を中止します（録画の終了：12/20 23:26）。' >&2; return 1; }; }
service_setup_check_startup() { return 0; }
upgrade_confirm() { echo confirm >> calls; }
upgrade_confirm_activity() { echo confirm-activity >> calls; }
service_setup_pm2_as_user() {
 case "$2" in
  stop) echo "stop:$3" >> calls; echo "intermediate PM2 table"; [ "$scenario" != stop-failure ];;
  restart) [ "$3 $4" = 'processes.json --only' ] || return 1; echo "restart:$NODE_VER:$5" >> calls; echo "intermediate PM2 table";;
  jlist) if grep -q '^restart:' calls; then echo chinachu-operator; fi;;
  status) echo status >> calls; echo "final PM2 table";;
 esac
}
service_setup_daemon_pid() { return 0; }
upgrade_pm2_state_valid() { return 0; }
upgrade_pm2_online_names() { printf '%s' "$1"; }
upgrade_as_user() {
 case "$1" in
  "$CHINACHU_DIR/chinachu")
   echo "$3:$NODE_VER" >> calls
   case "$scenario:$3" in activate-failure:dependencies-publish | same-activation-failure:node) return 1;; esac
   ;;
  mktemp|mv|rmdir|rm) "$@";;
 *) return 97;;
 esac
}
cat > chinachu <<'TARGET'
#!/bin/bash
. ./launcher.sh
. "$TARGET_SERVICE_SETUP"
NODE_PATH="$FIXTURE_NODE"
scenario=$(cat scenario)
id() { [ "$1" = -u ] && echo 0; }
service_setup_origin_user() { echo fixture; }
prefix="$3"
chinachu_runtime_bootstrap() { echo "bootstrap:$prefix" >> calls; [ "$scenario" != bootstrap-failure ]; }
chinachu_installer_verify() { echo "verify:$prefix" >> calls; [ "$scenario" != verify-failure ]; }
case "$2" in
 upgrade-verify) service_setup_upgrade_verify "$3";;
 *) exit 90;;
esac
TARGET
export TARGET_SERVICE_SETUP="$4" FIXTURE_NODE="$2"
chmod +x chinachu
printf '%s\n' "$scenario" > scenario
chinachu_upgrade --allow-source-build
`, [scenario, path.join(__dirname, '../lib/service-setup.sh')]);
		const events = fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n');
		assert.equal(result.status, ['runtime', 'docs', 'same', 'same-pulled', 'busy'].includes(scenario) ? 0 : 1,
			scenario + ': ' + result.stdout + result.stderr);
		assert.doesNotMatch(result.stdout, /intermediate PM2 table/);
		assert.equal((result.stdout.match(/final PM2 table/g) || []).length, ['runtime', 'same-pulled', 'busy'].includes(scenario) ? 1 : 0);
		if (scenario === 'runtime') {
			assert.match(result.stdout, /Chinachu　1\.0\.0（稼働中） → 1\.0\.1（head → target）/);
			assert.match(result.stdout, /指定の Node\.js　v25\.0\.0 → v27\.12\.0/);
			assert.match(result.stdout, /PM2 管理方式　Local PM2　管理ユーザー　fixture/);
			assert.match(result.stdout, /サービスの一時停止と再起動が必要です/);
		}
		if (scenario === 'same') {
			assert.match(result.stdout, /Chinachu　1\.0\.0（最新です、head）/);
			assert.match(result.stdout, /PM2 管理方式　未登録　管理ユーザー　なし/);
			assert.match(result.stdout, /サービスの停止・再起動は不要です/);
		}
		if (scenario === 'same') assert.deepEqual(events, [
			'node-prepare:25.0.0', 'bootstrap:LOCAL', 'verify:LOCAL'
		]);
		else if (scenario === 'same-pulled') {
			// Files pulled by hand: the services still run the commit they were started from.
			assert.match(result.stdout, /Chinachu　1\.0\.0（新しい変更 3件、old → head）/);
			assert.deepEqual(events, ['node-prepare:25.0.0', 'confirm', 'stop:chinachu-operator', 'bootstrap:LOCAL', 'verify:LOCAL',
				'restart:25.0.0:chinachu-operator', 'status']);
		}
		else if (scenario === 'same-activation-failure') {
			assert.deepEqual(events, [
				'node-prepare:25.0.0', 'confirm', 'stop:chinachu-operator', 'node:25.0.0',
				'restart:25.0.0:chinachu-operator'
			]);
			assert.match(result.stderr, /Git の更新　変更なし（head）\n実行環境　以前の実行環境を確認済み/);
		}
		else if (scenario === 'docs') assert.deepEqual(events, [
			'prepare:25.0.0:false:false:--allow-source-build', 'merge', 'bootstrap:LOCAL', 'verify:LOCAL'
		]);
		else {
			const expected = ['prepare:27.12.0:true:true:--allow-source-build'];
			// Recording does not stop the upgrade; it is said and asked about on its own (thorn.34).
			if (!['prepare-failure', 'activity-unknown'].includes(scenario)) expected.push(scenario === 'busy' ? 'confirm-activity' : 'confirm', 'stop:chinachu-operator');
			if (!['prepare-failure', 'activity-unknown', 'stop-failure'].includes(scenario)) expected.push('merge');
			if (['stop-failure', 'merge-unapplied'].includes(scenario)) expected.push('restart:27.12.0:chinachu-operator');
			if (['activate-failure', 'bootstrap-failure', 'verify-failure', 'runtime', 'busy'].includes(scenario)) {
				expected.push('node:27.12.0', 'dependencies-publish:27.12.0');
				if (scenario === 'activate-failure') expected.push('restore-links:27.12.0');
				else {
					expected.push('bootstrap:LOCAL');
					if (scenario !== 'bootstrap-failure') expected.push('verify:LOCAL');
				if (['runtime', 'busy'].includes(scenario)) expected.push('restart:27.12.0:chinachu-operator', 'status');
				}
			}
			assert.deepEqual(events, expected, scenario);
		}
		if (scenario === 'activity-unknown') assert.match(result.stderr, /unreadable/);
		if (scenario === 'merge-unapplied') assert.match(result.stderr, /以前の作業ツリーを確認済み/);
		if (scenario === 'merge-applied') assert.match(result.stderr, /HEAD: target、作業ツリーは未確認/);
		if (scenario === 'merge-wrong-head') assert.match(result.stderr, /HEAD が予定と一致しません（実際: unexpected、予定: target）/);
		if (['activate-failure', 'bootstrap-failure', 'verify-failure'].includes(scenario)) {
			assert.match(result.stderr, /Git の更新　適用済み（target）/);
			assert.match(result.stderr, /再開を確認するサービス　chinachu-operator/);
		}
		assert(!fs.readdirSync(root).some(name => /^\.(upgrade|dependencies)\./.test(name)));
	}
});

test('Upgrade skips sudo only when the caller\'s own PM2 runs every Chinachu', t => {
	const root = fixture(t);
	fs.mkdirSync(path.join(root, 'lib'));
	fs.copyFileSync(path.join(__dirname, '../lib/service-setup.sh'), path.join(root, 'lib/service-setup.sh'));
	for (const [scenario, expected] of [['local', 'local-only'], ['unmanaged', 'sudo'], ['unregistered', 'sudo'], ['legacy', 'sudo']]) {
		const result = shell(root, String.raw`
scenario="$3"; : > calls
id() { case "$1" in -u) echo 1000;; -un) echo fixture;; esac; }
sudo() { echo sudo >> calls; }
resolve_bootstrap_node() { return 0; }
# Runs inside the real service-setup.sh, replacing only what would look at the host.
source_real=$(cat lib/service-setup.sh)
cat > lib/service-setup.sh <<EOF
$source_real
service_setup_legacy_files() { [ "$scenario" = legacy ]; }
service_setup_read_unit() { return 0; }
service_setup_check_startup() { return 0; }
service_setup_helper() { return 1; }
service_setup_chinachu_pids() { [ "$scenario" != unmanaged ] || echo 99; }
service_setup_read_manager() {
 [ "\$1" = fixture ] || { echo "read:\$1" >> calls; return 1; }
 manager_pid=10 manager_legacy_pid='' manager_saved='[]' manager_backup='[]' manager_saved_primary=true
 manager_active='[{"name":"chinachu-wui","pid":11,"pm2_env":{"status":"online","pm_cwd":"$CHINACHU_DIR","pm_exec_path":"app-wui.js","exec_interpreter":".nave/node"}}]'
 [ "$scenario" != unregistered ] || manager_active='[]'
}
EOF
installer_check_environment() { echo "local-only" >> calls; return 1; }
status=0; chinachu_upgrade || status=$?
printf '%s' "$source_real" > lib/service-setup.sh
`, [scenario]);
		assert.equal(fs.readFileSync(path.join(root, 'calls'), 'utf8').trim(), expected, scenario + ': ' + result.stderr);
	}
});

test('the thorn.44 handoff resumes only the verified Chinachu process', t => {
	const root = fixture(t);
	const {resume} = require('../lib/pm2-runtime-client');
	const [operator, wui] = ['chinachu-operator', 'chinachu-wui'].map((name, pm_id) => ({
		name, pm_id, pm2_env: {
			pm_cwd: root, pm_exec_path: path.join(root, name.replace('chinachu-', 'app-') + '.js'),
			status: 'stopped', exec_interpreter: '.nave/node'
		}
	}));
	const snapshot = [{...operator, pm2_env: {...operator.pm2_env, status: 'online'}}, wui];
	const calls = [];
	const cli = args => {
		calls.push(args);
		if (args[0] === 'jlist') return JSON.stringify([operator, wui, {name: 'mirakurun'}]);
	};
	resume(cli, root, snapshot, [operator.name]);
	assert.deepEqual(calls, [['jlist'], ['restart', 'processes.json', '--only', operator.name]]);
	operator.pm2_env.pm_cwd = '/tmp/another-checkout';
	assert.throws(() => resume(cli, root, snapshot, [operator.name]), /registration changed/);
	assert.deepEqual(calls.at(-1), ['jlist']);
});
