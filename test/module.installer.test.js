'use strict';

const { runShell } = require('./fixtures/installer-shell');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const repositoryRoot = path.resolve(__dirname, '..');
const launcherPath = path.join(repositoryRoot, 'chinachu');
const fixtureIdentity = 'id() { case "$*" in -u) echo 1000;; -un) echo fixture;; "-gn fixture") echo fixture-group;; *) return 1;; esac; }';

function createLauncherFixture() {
	const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-installer-'));

	fs.copyFileSync(launcherPath, path.join(temporaryDir, 'chinachu'));
	fs.chmodSync(path.join(temporaryDir, 'chinachu'), 0o755);
	fs.mkdirSync(path.join(temporaryDir, 'lib'));
	for (const name of ['installer-nave.sh', 'service-setup.sh']) {
		fs.copyFileSync(path.join(repositoryRoot, 'lib', name), path.join(temporaryDir, 'lib', name));
	}
	fs.copyFileSync(path.join(repositoryRoot, 'config.sample.json'), path.join(temporaryDir, 'config.sample.json'));

	return temporaryDir;
}

function runServiceBootstrap(temporaryDir) {
	const sourceable = writeSourceableLauncher(temporaryDir);
	return runShell(temporaryDir, [ '-c', [
		'cd "$1"',
		'. "$2"',
		'CHINACHU_DIR=$PWD',
		fixtureIdentity,
		'USR_DIR="$PWD/usr"',
		'NODE_PATH="$3"',
		'NODE_VER=$("$NODE_PATH" --version)',
		'NODE_VER=${NODE_VER#v}',
		'chinachu_runtime_bootstrap'
	].join('; '), 'bash', temporaryDir, sourceable, process.execPath ]);
}

function writeSourceableLauncher(temporaryDir) {
	const source = fs.readFileSync(launcherPath, 'utf8').replace(/\nmain "\$@"\s*$/, '\n');
	const sourceable = path.join(temporaryDir, 'chinachu-functions.sh');

	fs.writeFileSync(sourceable, source);
	return sourceable;
}

function writeSuccessfulNpm(temporaryDir) {
	const npmPath = path.join(temporaryDir, 'npm');

	fs.writeFileSync(npmPath, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 11.19.0; fi\nexit 0\n');
	fs.chmodSync(npmPath, 0o755);
	return npmPath;
}

function writeExecutable(filePath, source) {
	fs.writeFileSync(filePath, '#!/bin/sh\n' + source + '\n');
	fs.chmodSync(filePath, 0o755);
}

function writeFakeFfmpegPair(binDir, logPath) {
	fs.mkdirSync(binDir, { recursive: true });
	for (const name of [ 'ffmpeg', 'ffprobe' ]) {
		writeExecutable(path.join(binDir, name), [
			logPath ? 'printf \'%s %s\\n\' "' + name + '" "$*" >> "' + logPath + '"' : ':',
			'[ "$1" = "-version" ] || exit 64',
			'printf \'%s version system-test\\n\' "' + name + '"'
		].join('\n'));
	}
}

function writeLegacyFfmpegFixture(usrDir) {
	const binDir = path.join(usrDir, 'bin');
	fs.mkdirSync(binDir, { recursive: true });
	writeExecutable(
		path.join(binDir, 'ffmpeg'),
		'printf \'ffmpeg version 4.1.4-static https://johnvansickle.com/ffmpeg/ test\\n\''
	);
	writeExecutable(
		path.join(binDir, 'ffprobe'),
		'printf \'ffprobe version 4.1.4-static https://johnvansickle.com/ffmpeg/ test\\n\''
	);
	fs.symlinkSync(path.join(binDir, 'ffmpeg'), path.join(binDir, 'avconv'));
	fs.symlinkSync(path.join(binDir, 'ffprobe'), path.join(binDir, 'avprobe'));
}

describe('Installer bootstrap', function() {
	it('checks FFmpeg first, keeps the compact menu/name dispatch, and protects local FFmpeg files', function() {
		const unknownFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-installer-unknown-ffmpeg-'));
		const legacyFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-installer-legacy-ffmpeg-'));
		const orderFixture = createLauncherFixture();

		try {
			const menu = runShell(orderFixture, ['./chinachu', 'installer']);
			assert.equal(menu.status, 1);
			assert.match(menu.stdout, /^6\) PM2 サービス管理$/m);
			assert.doesNotMatch(menu.stdout, /^\d+\) FFmpeg/m);

			const orderSourceable = writeSourceableLauncher(orderFixture);
			// Full may inspect PM2 before preparing the runtime. Non-interactive
			// use on a clean installation must not configure or repair it.
			fs.writeFileSync(path.join(orderFixture, 'lib/service-setup.sh'), [
				'service_setup_origin_user() { echo fixture; }',
				'service_setup_select_manager() { echo inspect-pm2 >> "$ORDER_LOG"; }',
				'service_setup_legacy_needed() { return 1; }',
				'service_setup_configure_locked() { echo unexpected-pm2 >> "$ORDER_LOG"; return 1; }'
			].join('\n'));
			for (const [ffmpeg, verify, status, events] of [
				[1, 0, 1, ['inspect-pm2', 'packages']],
				[0, 1, 1, ['inspect-pm2', 'packages', 'node-prepare', 'bootstrap', 'verify']],
				[0, 0, 0, ['inspect-pm2', 'packages', 'node-prepare', 'bootstrap', 'verify']]
			]) {
				const result = runShell(orderFixture, ['-c', [
					'. "$1"',
					'CHINACHU_DIR=$PWD; ORDER_LOG="$PWD/order"; : > "$ORDER_LOG"',
					'PACKAGES_STATUS="$2"; VERIFY_STATUS="$3"',
					'id() { echo 0; }; detect_installer_user() { echo fixture; }',
					'installer_check_environment() { :; }; installer_lifecycle_lock() { :; }',
					'resolve_bootstrap_node() { :; }; chinachu_installer_require_stopped() { :; }',
					'chinachu_installer_ffmpeg() { echo packages >> "$ORDER_LOG"; return "$PACKAGES_STATUS"; }',
					'chinachu_installer_node_ready() { :; }; chinachu_installer_dependencies_ready() { :; }',
					'upgrade_as_user() { echo "$3" >> "$ORDER_LOG"; }',
					'chinachu_runtime_bootstrap() { echo bootstrap >> "$ORDER_LOG"; }',
					'chinachu_installer_verify() { echo verify >> "$ORDER_LOG"; return "$VERIFY_STATUS"; }',
					'chinachu_auth_setup_hint() { :; }',
					'chinachu_installer_auto_full'
				].join('; '), 'bash', orderSourceable, String(ffmpeg), String(verify)]);
				assert.equal(result.status, status, result.stdout + result.stderr);
				assert.deepEqual(fs.readFileSync(path.join(orderFixture, 'order'), 'utf8').trim().split('\n'), events);
			}

			fs.writeFileSync(path.join(orderFixture, 'lib/service-setup.sh'),
				'chinachu_service_setup() { printf "PM2 status\\n"; }\n');
			for (const choice of ['6', 'service', 'pm2']) {
				const entry = runShell(orderFixture, ['-c',
					'. "$1"; CHINACHU_DIR="$2"; chinachu_installer "$3"',
					'bash', orderSourceable, orderFixture, choice]);
				assert.equal(entry.status, 0, entry.stderr);
				assert.equal(entry.stdout, 'PM2 status\n');
			}

			const ffmpegDispatchMarker = path.join(orderFixture, 'ffmpeg-dispatch');
			const dispatched = runShell(orderFixture, [ '-c', [
				'. "$1"',
				'CHINACHU_DIR="$2"',
				'USR_DIR="$2/usr"',
				'FFMPEG_DISPATCH_MARKER="$3"',
				'chinachu_installer_ffmpeg() { : > "$FFMPEG_DISPATCH_MARKER"; }',
				'chinachu_installer ffmpeg'
			].join('\n'), 'bash', orderSourceable, orderFixture, ffmpegDispatchMarker ]);
			assert.strictEqual(dispatched.status, 0, dispatched.stdout + dispatched.stderr);
			assert.strictEqual(fs.existsSync(ffmpegDispatchMarker), true);

			const unknownSourceable = writeSourceableLauncher(unknownFixture);
			const unknownUsrBin = path.join(unknownFixture, 'usr', 'bin');
			const packageMarker = path.join(unknownFixture, 'package-install-ran');
			fs.mkdirSync(unknownUsrBin, { recursive: true });
			writeExecutable(path.join(unknownUsrBin, 'ffmpeg'), 'printf \'ffmpeg version user-managed\\n\'');

			const unknownResult = runShell(unknownFixture, [ '-c', [
				'. "$1"',
				'CHINACHU_DIR="$2"',
				'USR_DIR="$2/usr"',
				'PATH="$USR_DIR/bin"',
				'install_system_ffmpeg_package() { : > "$3"; return 1; }',
				'chinachu_installer_ffmpeg'
			].join('\n'), 'bash', unknownSourceable, unknownFixture, packageMarker ]);

			assert.strictEqual(unknownResult.status, 1, unknownResult.stdout + unknownResult.stderr);
			assert.strictEqual(fs.existsSync(path.join(unknownUsrBin, 'ffmpeg')), true);
			assert.strictEqual(fs.existsSync(packageMarker), false);

			const legacySourceable = writeSourceableLauncher(legacyFixture);
			const systemBin = path.join(legacyFixture, 'system-bin');
			writeFakeFfmpegPair(systemBin);
			writeLegacyFfmpegFixture(path.join(legacyFixture, 'usr'));
			fs.writeFileSync(path.join(legacyFixture, 'usr', 'bin', 'legacy-readme'), 'leave untouched');

			const declined = runShell(legacyFixture, [ '-c', [
				'. "$1"',
				'CHINACHU_DIR="$2"',
				'USR_DIR="$2/usr"',
				'PATH="$USR_DIR/bin:$3:$PATH"',
				'install_system_ffmpeg_package() { echo unexpected-package >&2; exit 96; }',
				'confirm_installer_action() { return 1; }',
				'chinachu_installer_ffmpeg'
			].join('\n'), 'bash', legacySourceable, legacyFixture, systemBin ]);

			assert.strictEqual(declined.status, 1, declined.stdout + declined.stderr);
			for (const name of [ 'ffmpeg', 'ffprobe', 'avconv', 'avprobe' ]) {
				assert.strictEqual(fs.existsSync(path.join(legacyFixture, 'usr', 'bin', name)), true);
			}

			const approved = runShell(legacyFixture, [ '-c', [
				'. "$1"',
				'CHINACHU_DIR="$2"',
				'USR_DIR="$2/usr"',
				'PATH="$USR_DIR/bin:$3:$PATH"',
				'install_system_ffmpeg_package() { echo unexpected-package >&2; exit 96; }',
				'confirm_installer_action() { return 0; }',
				'chinachu_installer_ffmpeg'
			].join('\n'), 'bash', legacySourceable, legacyFixture, systemBin ]);

			assert.strictEqual(approved.status, 0, approved.stdout + approved.stderr);
			for (const name of [ 'ffmpeg', 'ffprobe', 'avconv', 'avprobe' ]) {
				assert.strictEqual(fs.existsSync(path.join(legacyFixture, 'usr', 'bin', name)), false);
			}
			assert.strictEqual(
				fs.readFileSync(path.join(legacyFixture, 'usr', 'bin', 'legacy-readme'), 'utf8'),
				'leave untouched'
			);
		} finally {
			fs.rmSync(unknownFixture, { recursive: true, force: true });
			fs.rmSync(legacyFixture, { recursive: true, force: true });
			fs.rmSync(orderFixture, { recursive: true, force: true });
		}
	});

	it('prepares and activates Node 26 without switching active links prematurely', function() {
		const root = createLauncherFixture();
		try {
			const source = writeSourceableLauncher(root);
			const result = runShell(root, ['-c', `
set -e
. "$1"
CHINACHU_DIR="$2"; NAVE_DIR="$2/.nave"; export NAVE_DIR
NODE_PATH="$NAVE_DIR/installed/$NODE_VER/bin/node"
NPM_PATH="$NAVE_DIR/installed/$NODE_VER/bin/npm"
mkdir -p "$NAVE_DIR/installed/24.20.0/bin"
ln -s installed/24.20.0/bin/node "$NAVE_DIR/node"
ln -s installed/24.20.0/bin/npm "$NAVE_DIR/npm"
cat > "$NAVE_DIR/nave.sh" <<'NAVE'
NAVE_ROOT="$NAVE_DIR/installed"
NAVE_SRC="$NAVE_DIR/src"
osarch() { echo linux-x64; }
get() {
 [ "$NAVE_JOBS:$JOBS:$MAKEFLAGS" = 1:1:-j1 ] || return 74
 [ "$(ps -o ni= -p $$ | tr -d ' ')" -ge 10 ] || return 75
 version=$(printf '%s' "$1" | cut -d/ -f1 | cut -c2-)
 mkdir -p "$NAVE_DIR/payload/bin"
 printf '#!/bin/sh\\necho v%s\\n' "$version" > "$NAVE_DIR/payload/bin/node"
 printf '#!/bin/sh\\necho 11.20.0\\n' > "$NAVE_DIR/payload/bin/npm"
 chmod +x "$NAVE_DIR/payload/bin/"*
 tar czf "$NAVE_DIR/binary.tgz" -C "$NAVE_DIR" payload
 printf '%s\\n' "$NAVE_DIR/binary.tgz"
}

NAVE
chmod +x "$NAVE_DIR/nave.sh"
chinachu_installer_node_prepare
[ "$(readlink "$NAVE_DIR/node")" = installed/24.20.0/bin/node ]
[ -x "$NODE_PATH" ]
chinachu_application_processes_running() { return 1; }
chinachu_installer_node
chinachu_installer_node_ready
[ "$(readlink -f "$NAVE_DIR/node")" = "$NODE_PATH" ]
[ "$(readlink -f "$NAVE_DIR/npm")" = "$NPM_PATH" ]
# A bad target or failed download must not replace the selected runtime.
selected_node=$(readlink "$NAVE_DIR/node")
mkdir -p "$NAVE_DIR/installed/26.12.0"
if chinachu_installer_node_prepare 26.12.0; then exit 72; fi
printf 'NAVE_ROOT="$NAVE_DIR/installed"\\nNAVE_SRC="$NAVE_DIR/src"\\nosarch() { echo linux-x64; }\\nget() { return 1; }\\n' > "$NAVE_DIR/nave.sh"
if chinachu_installer_node_prepare 26.12.1; then exit 73; fi
[ "$(readlink "$NAVE_DIR/node")" = "$selected_node" ]
# A stale PM2 PID does not block repair. A live application in the
# checkout does, independently of PM2's saved state.
. "$1"
mkdir -p "$CHINACHU_DIR/home/.pm2/pids"
pid_file="$CHINACHU_DIR/home/.pm2/pids/chinachu-operator-2.pid"
printf '2147483646\\n' > "$pid_file"
chinachu_installer_require_stopped
app_name=app-
app_name+=operator.js
bash -c 'exec -a "$1" sleep 30' bash "$app_name" &
fixture_pid=$!
trap 'kill "$fixture_pid" 2>/dev/null || :; wait "$fixture_pid" 2>/dev/null || :' EXIT
for attempt in {1..50}; do
  [ "$(ps -o comm= -p "$fixture_pid")" = sleep ] && break
  sleep 0.02
done
[ "$(ps -o comm= -p "$fixture_pid")" = sleep ]
if chinachu_installer_require_stopped; then exit 74; fi
kill "$fixture_pid"
wait "$fixture_pid" || :
trap - EXIT
chinachu_installer_require_stopped
[ "$(readlink "$NAVE_DIR/node")" = "$selected_node" ]
`, 'bash', source, root]);
			assert.strictEqual(result.status, 0, result.stdout + result.stderr);
		} finally { fs.rmSync(root, {recursive: true, force: true}); }
	});

	it('keeps existing dependencies on ci failure and publishes only ABI-verified replacements', function() {
		const root = createLauncherFixture();
		try {
			const source = writeSourceableLauncher(root);
			fs.mkdirSync(path.join(root, 'common'));
			fs.writeFileSync(path.join(root, 'common/package.json'), '{}');
			fs.mkdirSync(path.join(root, 'node_modules'));
			fs.writeFileSync(path.join(root, 'node_modules', 'keep'), 'previous dependencies');
			fs.writeFileSync(path.join(root, 'package.json'), '{}');
			fs.writeFileSync(path.join(root, 'package-lock.json'),
				'{"packages":{"":{},"node_modules/fixture":{"version":"1.0.0","integrity":"fixture"},"node_modules/optional":{"version":"1.0.0","optional":true}}}');
			fs.writeFileSync(path.join(root, 'node_modules/.package-lock.json'),
				'{"packages":{"node_modules/fixture":{"version":"1.0.1","integrity":"old"}}}');
			fs.writeFileSync(path.join(root, 'node_modules/.chinachu-node-abi'), process.versions.modules);
			const npm = path.join(root, 'npm');
			writeExecutable(npm, `case "$1" in
--version) echo 11.20.0;;
ci) mkdir -p node_modules; printf '%s\\n' '{"packages":{"node_modules/fixture":{"version":"1.0.0","integrity":"fixture"}}}' > node_modules/.package-lock.json; [ "$CI_FAIL" != yes ];;
ls) exit 0;;
esac`);
			const result = runShell(root, ['-c', `
set -e
. "$1"
cd "$2"; CHINACHU_DIR=$PWD; NODE_PATH="$3"; NPM_PATH="$4"
NODE_VER=$("$NODE_PATH" -p 'process.versions.node')
chinachu_application_processes_running() { return 1; }
if chinachu_installer_dependencies_ready; then exit 77; fi
export CI_FAIL=yes
if chinachu_installer_node_modules; then exit 71; fi
[ "$(cat node_modules/keep)" = 'previous dependencies' ]
export CI_FAIL=no
prepared=$(chinachu_installer_dependencies_prepare)
chinachu_application_processes_running() { return 2; }
if chinachu_installer_dependencies_publish "$prepared"; then exit 75; fi
[ "$(cat node_modules/keep)" = 'previous dependencies' ]
chinachu_application_processes_running() { return 1; }
printf '{"changed":true}' > package.json
if chinachu_installer_dependencies_publish "$prepared"; then exit 76; fi
printf '{}' > package.json
[ "$(cat node_modules/keep)" = 'previous dependencies' ]
# A failed publication restores the previous dependencies.
mv() {
 case "$1:$2:$3:$4" in -T:--:*/.dependencies.*/node_modules:node_modules) return 1;; esac
 command mv "$@"
}
if chinachu_installer_node_modules; then exit 73; fi
[ "$(cat node_modules/keep)" = 'previous dependencies' ]
unset -f mv
cleanup_stage=$(chinachu_installer_dependencies_prepare)
(
 chinachu_installer_low_priority() {
  if [ "$1:$2:$3:$4" = "rm:-rf:--:$cleanup_stage" ]; then return 1; fi
  "$@"
 }
 chinachu_installer_dependencies_publish "$cleanup_stage"
)
[ "$(cat "$cleanup_stage/previous-node_modules/keep")" = 'previous dependencies' ]
chinachu_installer_dependencies_ready
[ ! -e node_modules/keep ]
"$NODE_PATH" -e '
 const fs = require("node:fs"), lock = require("./package-lock.json");
 lock.version = lock.packages[""].version = "a-new-release";
 fs.writeFileSync("package-lock.json", JSON.stringify(lock));
 fs.writeFileSync("package.json", JSON.stringify({version: "a-new-release"}));
'
chinachu_installer_dependencies_ready
! compgen -G "$CHINACHU_DIR/.*-recovery.*" > /dev/null
if upgrade_failed 'post-update verification'; then exit 74; fi
[ -d node_modules ]
! compgen -G "$CHINACHU_DIR/.*-recovery.*" > /dev/null
echo incompatible > node_modules/.chinachu-node-abi
if chinachu_installer_dependencies_ready; then exit 72; fi
`, 'bash', source, root, process.execPath, npm]);
			assert.strictEqual(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stderr, /依存モジュールは切り替え済みです。一時ディレクトリを削除できませんでした/);
		} finally { fs.rmSync(root, {recursive: true, force: true}); }
	});

	it('creates missing data without replacing existing or broken files', () => {
		// Creates a missing runtime baseline without replacing existing data.
		{
			const newFixture = createLauncherFixture();
			const existingFixture = createLauncherFixture();

			try {
				assert.strictEqual(fs.existsSync(path.join(newFixture, 'rules.sample.json')), false);
				const newResult = runServiceBootstrap(newFixture);
				assert.strictEqual(newResult.status, 0, newResult.stdout + newResult.stderr);
				assert.strictEqual(fs.readFileSync(path.join(newFixture, 'rules.json'), 'utf8'), '[]\n');

				// Standalone verify must initialize its own runtime context, without bootstrap.
				const standaloneSource = writeSourceableLauncher(newFixture);
				const standaloneNpm = writeSuccessfulNpm(newFixture);
				const standaloneBin = path.join(newFixture, 'system-bin');
				writeFakeFfmpegPair(standaloneBin);
				fs.mkdirSync(path.join(newFixture, '.nave'));
				fs.symlinkSync(process.execPath, path.join(newFixture, '.nave/node'));
				fs.symlinkSync(standaloneNpm, path.join(newFixture, '.nave/npm'));
				fs.mkdirSync(path.join(newFixture, 'node_modules'));
				fs.writeFileSync(path.join(newFixture, 'node_modules/.chinachu-node-abi'), process.versions.modules);
				fs.writeFileSync(path.join(newFixture, 'package.json'), '{}');
				fs.writeFileSync(path.join(newFixture, 'package-lock.json'), '{"packages":{"":{}}}');
				fs.writeFileSync(path.join(newFixture, 'node_modules/.package-lock.json'), '{"packages":{}}');
				const verified = runShell(newFixture, ['-c', [
					'. "$2"', 'cd "$1"', 'CHINACHU_DIR=$PWD', 'NAVE_DIR=$PWD/.nave', 'USR_DIR=$PWD/usr',
					'NODE_PATH="$3"', 'NPM_PATH="$4"', 'PATH="$5:$PATH"',
					fixtureIdentity, 'NODE_VER=$("$NODE_PATH" -p process.versions.node)',
					'BOOTSTRAP_NODE_COMMAND=', 'chinachu_installer_verify'
				].join('; '), 'bash', newFixture, standaloneSource, process.execPath, standaloneNpm, standaloneBin]);
				assert.strictEqual(verified.status, 0, verified.stdout + verified.stderr);

				const config = JSON.parse(fs.readFileSync(path.join(newFixture, 'config.json'), 'utf8'));
				assert.strictEqual(config.uid, 'fixture');
				assert.strictEqual(config.gid, 'fixture-group');
				for (const name of [ 'reserves', 'reserves2', 'recording', 'recorded', 'schedule', 'match' ]) {
					assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(newFixture, 'data', name + '.json'), 'utf8')), []);
				}

				fs.mkdirSync(path.join(existingFixture, 'data'));
				fs.mkdirSync(path.join(existingFixture, 'log'));
				fs.mkdirSync(path.join(existingFixture, 'recorded'));
				fs.writeFileSync(path.join(existingFixture, 'config.json'), JSON.stringify({
					uid: 'keep-this-value',
					gid: 'keep-this-group',
					recordedDir: './recorded/'
				}));
				fs.writeFileSync(path.join(existingFixture, 'rules.json'), 'existing rules content');
				for (const name of [ 'reserves', 'reserves2', 'recording', 'recorded', 'schedule', 'match' ]) {
					fs.writeFileSync(path.join(existingFixture, 'data', name + '.json'), 'existing ' + name + ' content');
				}
				fs.writeFileSync(path.join(existingFixture, 'recorded', 'keep.m2ts'), 'recording bytes');
				fs.writeFileSync(path.join(existingFixture, 'log', 'operator'), 'existing log');

				const before = new Map();
				for (const file of [
					'config.json', 'rules.json', 'data/reserves.json', 'data/reserves2.json',
					'data/recording.json', 'data/recorded.json', 'data/schedule.json', 'data/match.json',
					'recorded/keep.m2ts', 'log/operator'
				]) {
					before.set(file, fs.readFileSync(path.join(existingFixture, file)));
				}

				const existingResult = runServiceBootstrap(existingFixture);
				assert.strictEqual(existingResult.status, 0, existingResult.stdout + existingResult.stderr);
				for (const [ file, content ] of before) {
					assert.deepStrictEqual(fs.readFileSync(path.join(existingFixture, file)), content, file);
				}

				const missingVolume = path.join(existingFixture, 'missing-volume', 'recordings');
				fs.writeFileSync(path.join(existingFixture, 'config.json'), JSON.stringify({recordedDir: missingVolume}));
				const missing = runServiceBootstrap(existingFixture);
				assert.equal(missing.status, 1);
				assert.match(missing.stderr, /設定された録画先を利用できません/);
				assert(!fs.existsSync(path.dirname(missingVolume)));
				assert.deepEqual(fs.readFileSync(path.join(existingFixture, 'data', 'recorded.json')),
					before.get('data/recorded.json'));
			} finally {
				fs.rmSync(newFixture, { recursive: true, force: true });
				fs.rmSync(existingFixture, { recursive: true, force: true });
			}
		}
		// Rejects invalid existing config or runtime JSON without replacing it.
		{
			const configFixture = createLauncherFixture();
			const runtimeFixture = createLauncherFixture();

			try {
				fs.writeFileSync(path.join(configFixture, 'config.json'), 'invalid existing config');
				const configResult = runServiceBootstrap(configFixture);

				assert.strictEqual(configResult.status, 1);
				assert.strictEqual(fs.readFileSync(path.join(configFixture, 'config.json'), 'utf8'), 'invalid existing config');
				assert.strictEqual(fs.existsSync(path.join(configFixture, 'data')), false);

				const sourceable = writeSourceableLauncher(runtimeFixture);
				const npmPath = writeSuccessfulNpm(runtimeFixture);
				const systemBin = path.join(runtimeFixture, 'system-bin');
				writeFakeFfmpegPair(systemBin);
				fs.mkdirSync(path.join(runtimeFixture, 'data'));
				fs.writeFileSync(path.join(runtimeFixture, 'data', 'recorded.json'), 'do not replace invalid data');
				fs.mkdirSync(path.join(runtimeFixture, '.nave'));
				fs.symlinkSync(process.execPath, path.join(runtimeFixture, '.nave/node'));
				fs.symlinkSync(npmPath, path.join(runtimeFixture, '.nave/npm'));
				fs.mkdirSync(path.join(runtimeFixture, 'node_modules'));
				fs.writeFileSync(path.join(runtimeFixture, 'node_modules/.chinachu-node-abi'), process.versions.modules);
				fs.writeFileSync(path.join(runtimeFixture, 'package.json'), '{}');
				fs.writeFileSync(path.join(runtimeFixture, 'package-lock.json'), '{"packages":{"":{}}}');
				fs.writeFileSync(path.join(runtimeFixture, 'node_modules/.package-lock.json'), '{"packages":{}}');

				const runtimeResult = runShell(runtimeFixture, [ '-c', [
					'cd "$1"',
					'. "$2"',
					'CHINACHU_DIR=$PWD',
					'USR_DIR="$PWD/usr"',
					'NODE_PATH="$3"',
					'NPM_PATH="$4"',
					'PATH="$5:$PATH"',
					'NAVE_DIR="$PWD/.nave"',
					fixtureIdentity,
					'NODE_VER=$("$NODE_PATH" --version)',
					'NODE_VER=${NODE_VER#v}',
					'chinachu_runtime_bootstrap',
					'chinachu_installer_verify'
				].join('; '), 'bash', runtimeFixture, sourceable, process.execPath, npmPath, systemBin ]);

				assert.strictEqual(runtimeResult.status, 1);
				assert.match(runtimeResult.stderr, /設定または実行用データの JSON 検証に失敗しました/);
				assert.strictEqual(
					fs.readFileSync(path.join(runtimeFixture, 'data', 'recorded.json'), 'utf8'),
					'do not replace invalid data'
				);
			} finally {
				fs.rmSync(configFixture, { recursive: true, force: true });
				fs.rmSync(runtimeFixture, { recursive: true, force: true });
			}
		}
	});
});
