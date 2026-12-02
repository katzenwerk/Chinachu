#!/bin/bash

# Sourced by ./chinachu in the checkout.

service_setup_error () {
  printf '%sエラー:%s %s\n' "$INSTALLER_RED" "$INSTALLER_RESET" "$1" >&2
  return 1
}

service_setup_user_home () {
  getent passwd "$1" | awk -F: 'NR == 1 { print $6 }'
}

service_setup_origin_user () {
  local user
  if [ "$(id -u)" -eq 0 ]; then
    user="$SUDO_USER"
    [ -n "$user" ] && [ "$user" != root ] && id "$user" > /dev/null 2>&1 || return 1
  else
    user=$(id -un) || return 1
  fi
  printf '%s\n' "$user"
}

service_setup_config_identity () {
  local identity raw_user raw_group runtime_uid
  identity=$("$BOOTSTRAP_NODE_COMMAND" -e '
    const config = JSON.parse(require("fs").readFileSync("config.json", "utf8"));
    const uid = config.uid, gid = config.gid ?? "video";
    if (![uid, gid].every(x => (typeof x === "string" || typeof x === "number") &&
        String(x).length && !/[\t\r\n]/.test(String(x)))) process.exit(1);
    process.stdout.write(String(uid) + "\t" + String(gid));
  ') || { service_setup_error 'config.json の uid/gid を確認してください。'; return 1; }
  IFS=$'\t' read -r raw_user raw_group <<< "$identity"
  configured_run_user=$(id -un -- "$raw_user" 2>/dev/null) &&
    runtime_uid=$(id -u -- "$configured_run_user") &&
    configured_run_group=$(getent -- group "$raw_group" | cut -d: -f1) &&
    [ -n "$configured_run_group" ] && [ "$runtime_uid" != 0 ] || {
      service_setup_error 'sudo 管理では config.json に一般ユーザーの uid と有効な gid を指定してください。'
      return 1
    }
}

service_setup_as_account () {
  local user="$1"
  shift
  if [ "$user" = "$(id -un)" ]; then
    "$@"
  elif [ "$(id -u)" -eq 0 ]; then
    runuser -u "$user" -- "$@"
  else
    return 1
  fi
}

# Use the account's Bash environment, outside the launcher's Nave PATH.
service_setup_shell () {
  local user="$1" home initial_path flags=-lc
  shift
  home=$(service_setup_user_home "$user") && [ -n "$home" ] || return 1
  initial_path=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  if [ "$user" = "$(id -un)" ]; then
    [ "${PM2_HOME:-$home/.pm2}" = "$home/.pm2" ] ||
      { service_setup_error "通常の PM2_HOME を使用してください（$home/.pm2）。"; return 1; }
    initial_path="${CHINACHU_LOCAL_PATH:-$PATH}"
  fi
  if [ -t 0 ]; then flags=-lic; fi
  service_setup_as_account "$user" env -i HOME="$home" USER="$user" LOGNAME="$user" \
    PATH="$initial_path" TERM="${TERM:-dumb}" bash "$flags" "$@"
}

# Shared by preparation and PM2 calls. Resolve symlinks so an old wrapper on
# PATH cannot select the Nave PM2 or supply its Node.js.
SERVICE_SETUP_EXTERNAL_CLI='
  [ "${PM2_HOME:-$HOME/.pm2}" = "$HOME/.pm2" ] || exit 1
  [[ ! -v PM2_RPC_PORT && ! -v PM2_PUB_PORT && ! -v PM2_DAEMON_RPC_PORT && ! -v PM2_DAEMON_PUB_PORT ]] || exit 1
  pm2_external() {
    local file node
    file=$(readlink -f -- "$1") && node=$(type -P node) && node=$(readlink -f -- "$node") || return 1
    case "$file:$node" in *"/.nave/"*) return 1 ;; esac
    [[ "$file" = */pm2/bin/pm2 && -x "$file" ]]
  }
  find_pm2() {
    local candidate
    while IFS= read -r candidate; do
      if pm2_external "$candidate"; then printf "%s\n" "$candidate"; return; fi
    done < <(type -aP pm2)
    if pm2_external "$HOME/.local/bin/pm2"; then printf "%s\n" "$HOME/.local/bin/pm2"; return; fi
    return 1
  }
'

service_setup_pm2_result () {
  local command="$1"
  shift
  if [ "$command" != jlist ]; then "$@"; return $?; fi
  (
    set -o pipefail
    "$@" | "$BOOTSTRAP_NODE_COMMAND" "$CHINACHU_DIR/lib/pm2-jlist.js"
  )
}

service_setup_pm2_as_user () {
  local user="$1" command="$2"
  shift 2
  service_setup_pm2_result "$command" service_setup_shell "$user" "$SERVICE_SETUP_EXTERNAL_CLI"'
    cli=$(find_pm2) || {
      echo "外部 PM2 を利用できません。通常のシェルで Node.js と PM2 の PATH を確認してください。" >&2
      exit 1
    }
    cd -- "$1" && shift || exit 1
    export PATH="$PATH:$(dirname -- "$cli")"
    exec "$cli" "$@"
  ' bash "$CHINACHU_DIR" "$command" "$@"
}

service_setup_prepare_pm2 () (
  local user
  user="${1:-$(id -un)}"
  service_setup_shell "$user" "$SERVICE_SETUP_EXTERNAL_CLI"'
    set -e
    nave="$1"
    link="$HOME/.local/bin/pm2"
    legacy_link=false
    if [[ -L "$link" && "$(readlink -m -- "$link")" = "$nave/pm2" ]] &&
      { [[ ! -e "$nave/pm2" ]] || grep -Fxq "# Chinachu managed PM2" "$nave/pm2" 2>/dev/null ||
        cmp -s "$nave/pm2" <(printf "#!/bin/bash\nexec %q %q \"\$@\"\n" "$nave/node" "$nave/pm2-cli"); }; then
      legacy_link=true
    fi
    visible=$(type -P pm2) || visible=
    if cli=$(find_pm2); then
      if [[ -n "$visible" && "$visible" != "$cli" && ( "$visible" != "$link" || "$legacy_link" = false ) ]]; then
        echo "PATH 上で外部 PM2 より優先される $visible を確認してください。" >&2
        exit 1
      fi
      if $legacy_link; then rm -- "$link"; fi
      if [[ "$cli" != "$link" ]]; then
        printf "外部 PM2 を再利用します: %s\n" "$cli"
        exit 0
      fi
    fi
    # A prior installation may already be in the standard user prefix.
    if ! pm2_external "$link"; then
      if [[ "$EUID" = 0 || ( "$legacy_link" = false && ( -e "$link" || -L "$link" ) ) ]]; then
        echo "既存の PM2 コマンドと PATH を確認してください。" >&2
        exit 1
      fi
      node=$(type -P node) && npm=$(type -P npm) &&
        [[ "$(readlink -f -- "$node"):$(readlink -f -- "$npm")" != *"/.nave/"* ]] || {
          echo "PM2 用の外部 Node.js・npm を PATH に用意してください。" >&2
          exit 1
        }
      if $legacy_link; then old_link=$(readlink -- "$link"); rm -- "$link"; fi
      if ! (cd / && npm_config_engine_strict=true "$npm" install --global --prefix "$HOME/.local" pm2); then
        if $legacy_link && [[ ! -e "$link" && ! -L "$link" ]]; then ln -s -- "$old_link" "$link"; fi
        exit 1
      fi
    fi
    pm2_external "$link"
    printf "外部 PM2: %s\n" "$link"
    login="$HOME/.profile"
    for profile in "$HOME/.bash_profile" "$HOME/.bash_login"; do
      if [[ -f "$profile" ]]; then login="$profile"; break; fi
    done
    for profile in "$HOME/.bashrc" "$login"; do
      if ! grep -Fxq "# Chinachu PM2 command path" "$profile" 2>/dev/null; then
        printf "\n%s\n%s\n" "# Chinachu PM2 command path" \
          "case \":\$PATH:\" in *\":\$HOME/.local/bin:\"*) ;; *) export PATH=\"\$PATH:\$HOME/.local/bin\";; esac" >> "$profile"
      fi
    done
    printf "通常の Bash でも利用できます。既存の端末は開き直してください。\n"
  ' bash "$NAVE_DIR"
)

# jlist starts PM2 when the daemon is absent. During account selection and
# upgrades, check for the existing daemon first.
service_setup_daemon_pid () {
  local home pid='' uid
  home=$(service_setup_user_home "$1") && uid=$(id -u "$1") || return 2
  if [ -r "$home/.pm2/pm2.pid" ]; then read -r pid < "$home/.pm2/pm2.pid" || :; fi
  if [[ "$pid" =~ ^([2-9]|[1-9][0-9]+)$ ]] && [ -d "/proc/$pid" ] &&
     [ "$(stat -c %u -- "/proc/$pid")" = "$uid" ] &&
     [ -S "$home/.pm2/rpc.sock" ] &&
     [[ "$(tr '\0' ' ' < "/proc/$pid/cmdline")" = *"God Daemon ($home/.pm2)"* ]]; then
    printf '%s\n' "$pid"
    return 0
  fi
  # A dead/reused PID and a filesystem socket are not by themselves a daemon.
  # Do not launch PM2 to inspect an account with a live but unidentifiable socket.
  local sockets processes
  sockets=$(cat /proc/net/unix) || return 2
  if grep -Fq -- " $home/.pm2/rpc.sock" <<< "$sockets" ||
     grep -Fq -- " $home/.pm2/pub.sock" <<< "$sockets"; then return 2; fi
  processes=$(ps -u "$uid" -o args=) || { [ "$?" = 1 ] || return 2; }
  if grep -Fq -- "God Daemon ($home/.pm2)" <<< "$processes"; then return 2; fi
  return 1
}

service_setup_migration_required () {
  service_setup_error "$1 の旧 PM2 が残っています。Installer 項目 6 の解除・整理 → Full → 設定・修復を実行してください。"
}

service_setup_find_legacy_cli () {
  local cli
  for cli in "$NAVE_DIR/pm2-cli" "$NAVE_DIR"/installed/*/bin/pm2; do
    cli=$(readlink -f -- "$cli") || continue
    case "$cli" in
      "$NAVE_DIR"/installed/*/lib/node_modules/pm2/bin/pm2)
        [ -r "$cli" ] || continue
        printf '%s\n' "$cli"
        return 0 ;;
    esac
  done
  service_setup_error "旧 PM2 の CLI を確認できません。"
}

service_setup_legacy_pm2 () {
  local user="$1" command="$2" home cli
  shift 2
  home=$(service_setup_user_home "$user") && cli=$(service_setup_find_legacy_cli) || return 1
  service_setup_pm2_result "$command" service_setup_as_account "$user" env -i HOME="$home" PM2_HOME="$home/.pm2" \
    PATH=/usr/bin:/bin "$BOOTSTRAP_NODE_COMMAND" "$cli" "$command" "$@"
}

service_setup_read_saved () {
  local dump="$1/.pm2/dump.pm2" file data primary_valid=false backup_valid=false
  manager_saved='[]' manager_backup='[]' manager_saved_damaged=false
  for file in "$dump" "$dump.bak"; do
    path_exists "$file" || continue
    if [ ! -f "$file" ] || [ -L "$file" ]; then
      service_setup_error "PM2 の保存先 $file を管理者が確認してください。"
      return 1
    fi
    data=$("$BOOTSTRAP_NODE_COMMAND" -e '
      const value = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      if (!Array.isArray(value)) process.exit(1);
      process.stdout.write(JSON.stringify(value));
    ' "$file" 2>/dev/null) || { manager_saved_damaged=true; continue; }
    if [ "$file" = "$dump" ]; then manager_saved="$data"; primary_valid=true
    else manager_backup="$data"; backup_valid=true; fi
  done
  if $manager_saved_damaged && ! $primary_valid && ! $backup_valid; then
    service_setup_error "有効な PM2 保存一覧がありません（$dump / $dump.bak）。管理者が確認してください。"
    return 1
  fi
  if ! $primary_valid; then manager_saved="$manager_backup"; fi
  if ! $backup_valid && $manager_saved_damaged; then manager_backup="$manager_saved"; fi
}

service_setup_read_manager () {
  local user="$1" mode="${2:-}" home pid rc=0 node
  manager_active='[]' manager_legacy_pid='' manager_pid=''
  home=$(service_setup_user_home "$user") || return 1
  pid=$(service_setup_daemon_pid "$user") || rc=$?
  case "$rc" in
    0)
      manager_pid="$pid"
      node=$(readlink -- "/proc/$pid/exe") || return 1
      case "$node" in
        "$NAVE_DIR"/*)
          [[ "$mode" = repair || "$mode" = cleanup ]] || { service_setup_migration_required "$user"; return 1; }
          manager_legacy_pid="$pid"
          manager_active=$(service_setup_legacy_pm2 "$user" jlist 2>/dev/null) ||
            manager_active=$(service_setup_pm2_as_user "$user" jlist) || {
              service_setup_error "旧 PM2 の状態を取得できません。外部 Node.js・PM2 の CLI を用意してから再実行してください。"; return 1; } ;;
        */.nave/*) service_setup_migration_required "$user"; return 1 ;;
        *) manager_active=$(service_setup_pm2_as_user "$user" jlist) || return 1 ;;
      esac
      ;;
    1) ;;
    *) service_setup_error "$user の既存 PM2 デーモンを確認できません。"; return 1 ;;
  esac
  service_setup_read_saved "$home" || return 1
  upgrade_pm2_state_valid "$manager_active" "${mode:+$mode-}active" &&
    upgrade_pm2_state_valid "$manager_saved" "${mode:+$mode-}saved" &&
    { [[ "$mode" != repair && "$mode" != cleanup ]] || upgrade_pm2_state_valid "$manager_backup" "$mode-saved"; } ||
    { service_setup_error "$user の PM2 の Chinachu 登録を確認してください。"; return 1; }
}

service_setup_select_manager () {
  local prefix user active saved saved_list names pid process_pids backup='' legacy_prefix='' legacy_user='' legacy_active='[]' legacy_saved='[]' unit
  local selected="${2:-}" action="${3:-}"
  manager_prefix='' manager_user='' online_names=''
  for prefix in LOCAL ROOT; do
    [ -z "$selected" ] || [ "$prefix" = "$selected" ] || continue
    user="$SERVICE_SETUP_LOCAL_USER"
    [ "$prefix" != ROOT ] || user=root
    backup=''
    service_setup_read_manager "$user" "$1" || return 1
    names=$(service_setup_chinachu_names <<< "$manager_active") &&
      saved=$(service_setup_chinachu_names <<< "$manager_saved") || return 1
    if [[ "$1" = repair || "$1" = cleanup ]]; then
      backup=$(service_setup_chinachu_names <<< "$manager_backup") || return 1
      unit=$(service_setup_read_unit "$user") || return 1
      if [ -n "$manager_legacy_pid" ] || [[ "$unit" = *"$NAVE_DIR/"* ]]; then
        if [ -z "$legacy_prefix" ]; then
          legacy_prefix="$prefix" legacy_user="$user"
          legacy_active="$manager_active" legacy_saved="$manager_saved"
        else
          legacy_prefix=both
        fi
      fi
    fi
    [ -n "$names$saved$backup" ] || continue
    [ -z "$manager_prefix" ] ||
      { service_setup_error "Local PM2 と Root PM2 の両方に Chinachu が登録されています。解除先を選択してください。"; return 1; }
    manager_prefix="$prefix" manager_user="$user"
    active="$manager_active" saved_list="$manager_saved"
  done
  if [[ "$1" = repair || "$1" = cleanup ]] && [ -z "$manager_prefix" ] && [ -n "$legacy_prefix" ]; then
    [ "$legacy_prefix" != both ] || { service_setup_error "Local と Root の両方に旧 PM2 が残っています。管理者が整理先を確認してください。"; return 1; }
    manager_prefix="$legacy_prefix" manager_user="$legacy_user"
    active="$legacy_active" saved_list="$legacy_saved"
  fi
  manager_active="${active:-[]}" manager_saved="${saved_list:-[]}"
  online_names=$(upgrade_pm2_online_names "$manager_active") || return 1
  [ "$action" != remove ] || return 0
  process_pids=$(service_setup_chinachu_pids) || return 1
  for pid in $process_pids; do
    service_setup_json_has_pid "$pid" <<< "$manager_active" ||
      { service_setup_error "確認した PM2 の登録に対応しない Chinachu プロセスがあります。"; return 1; }
  done
}

service_setup_check_startup () {
  local unit="pm2-$1.service" contents
  contents=$(systemctl cat "$unit" 2>/dev/null) || return 0
  if [[ "$contents" = *"/.nave/"* ]]; then service_setup_migration_required "$1"; return 1; fi
}

service_setup_existing_external () {
  [ "$1" != root ] || [ "$(id -u)" -eq 0 ] || return 1
  local manager_active manager_saved
  resolve_bootstrap_node && service_setup_read_manager "$1" && service_setup_check_startup "$1" &&
    service_setup_shell "$1" "$SERVICE_SETUP_EXTERNAL_CLI"'find_pm2 >/dev/null'
}

service_setup_chinachu_names () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const list = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.stdout.write(["chinachu-operator", "chinachu-wui"]
      .filter(name => list.some(item => item?.name === name &&
        (!process.argv[1] || (item.pm2_env || item).status === process.argv[1]))).join(" "));
  ' "$1"
}

# Startup is generated and removed by PM2. Inspect standard systemd units
# before allowing PM2 to replace one.
service_setup_read_unit () {
  local unit="pm2-$1.service" state
  if systemctl cat "$unit" 2>/dev/null; then return 0; fi
  state=$(systemctl show --property=LoadState --value "$unit" 2>/dev/null || :)
  [ "$state" = not-found ]
}

service_setup_standard_unit () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const [user, home] = process.argv.slice(1);
    const file = "/etc/systemd/system/pm2-" + user + ".service";
    const lines = require("fs").readFileSync(0, "utf8").trim().split("\n");
    if (lines.shift() !== "# " + file || lines.some(line => line.startsWith("# /"))) process.exit(1);
    const fixed = new Set(["[Unit]", "[Service]", "[Install]", "Description=PM2 process manager",
      "Documentation=https://pm2.keymetrics.io/", "After=network.target", "Type=forking", "User=" + user,
      "LimitNOFILE=infinity", "LimitNPROC=infinity", "LimitCORE=infinity", "Restart=on-failure",
      "WantedBy=multi-user.target", "Environment=PM2_HOME=" + home + "/.pm2", "PIDFile=" + home + "/.pm2/pm2.pid"]);
    const commands = new Map([["ExecStart", "resurrect"], ["ExecReload", "reload all"], ["ExecStop", "kill"]]);
    const config = lines.map(line => line.trim().replace(/"/g, "")).filter(line => line && !line.startsWith("#"));
    const executables = [];
    for (const line of config) {
      const key = line.split("=")[0];
      if (commands.has(key)) {
        const suffix = " " + commands.get(key);
        if (!line.endsWith(suffix)) process.exit(1);
        executables.push(line.slice(key.length + 1, -suffix.length));
        commands.delete(key);
      } else if (!fixed.has(line) && !line.startsWith("Environment=PATH=")) process.exit(1);
    }
    fixed.delete("Documentation=https://pm2.keymetrics.io/");
    if (commands.size || [...fixed].some(line => !config.includes(line)) ||
        config.filter(line => line.startsWith("Environment=PATH=")).length !== 1 ||
        new Set(executables).size !== 1 || !/^\/(?:[^ ]*\/node \/)?[^ ]*\/pm2(?:-cli)?$/.test(executables[0])) process.exit(1);
  ' "$1" "$2"
}

service_setup_pm2_startup () {
  local action="$1" home commands node cli
  home=$(service_setup_user_home "$manager_user") || return 1
  if [ "$2" = legacy ] && [ "$action" = unstartup ]; then
    node="$BOOTSTRAP_NODE_COMMAND"
    cli=$(service_setup_find_legacy_cli) || return 1
  else
    commands=$(service_setup_shell "$manager_user" "$SERVICE_SETUP_EXTERNAL_CLI"'
      cli=$(find_pm2) && printf "%s\n%s\n" "$(type -P node)" "$cli"
    ') || return 1
    node=${commands%%$'\n'*}
    cli=${commands#*$'\n'}
  fi
  [[ "$node" = /* && "$cli" = /* && "$node$cli$home" != *[[:space:]]* ]] || return 1
  # Equivalent to the sudo command shown by PM2 startup for this account.
  (cd / && env -i HOME=/root USER=root LOGNAME=root \
    PATH="$(dirname -- "$node"):/usr/sbin:/usr/bin:/sbin:/bin" \
    "$node" "$cli" "$action" systemd -u "$manager_user" --hp "$home")
}

service_setup_dedicated () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const lists = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.exit(lists.every(list => Array.isArray(list) && list.every(item =>
      ["chinachu-operator", "chinachu-wui"].includes(item?.name) ||
      (item?.name === "pm2-logrotate" && (item.pm2_env || item).pmx_module === true))) ? 0 : 1);
  '
}

service_setup_has_logrotate () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const list = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.exit(list.some(item => item?.name === "pm2-logrotate" && item.pm2_env?.pmx_module &&
      (!process.argv[1] || (item.pm2_env.status === process.argv[1] && Number(item.pid) > 0))) ? 0 : 1);
  ' "$1"
}

service_setup_legacy_references () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const nave = process.argv[1] + "/";
    const input = require("fs").readFileSync(0, "utf8");
    process.exit(input.includes(nave + "pm2") ||
      (process.argv[2] === "runtime" && input.includes(nave + "installed/24.")) ||
      input.split(nave + "installed/").slice(1).some(segment => /^[^/"\s]+\/(?:bin\/pm2|lib\/node_modules\/pm2)\b/.test(segment)) ? 0 : 1);
  ' "$NAVE_DIR" "$1"
}

# For a new registration, choose the account; retain the existing one on repair.
service_setup_choose_manager () {
  local action="${1:-repair}" requested="${2:-}" answer
  case "$requested" in ''|LOCAL|ROOT) ;; *) service_setup_error 'Local または Root を指定してください。'; return 1 ;; esac
  if [ "$action" = remove ] && [ -z "$requested" ] && [ -t 0 ]; then
    printf '\n解除する管理先を選択してください。\n1) Local PM2（%s）\n2) Root PM2（sudo）\n0) 戻る\n' "$SERVICE_SETUP_LOCAL_USER"
    read -r -p '> ' answer || return 1
    case "$answer" in 1) requested=LOCAL ;; 2) requested=ROOT ;; *) return 1 ;; esac
  fi
  if [ "$action" = remove ]; then
    service_setup_select_manager cleanup "$requested" remove || return 1
  else
    service_setup_select_manager repair || return 1
    if [ -n "$manager_prefix" ] && [ -n "$requested" ] && [ "$manager_prefix" != "$requested" ]; then
      service_setup_error '別の PM2 管理先に登録されています。先に既存の登録を解除してください。'
      return 1
    fi
    if [ -z "$manager_prefix$requested" ] && [ -t 0 ]; then
      printf '\n管理方式を選択してください。\n1) Local PM2（推奨）: %s で管理・実行\n2) Root PM2（sudo）: config.json の uid/gid で実行\n0) 戻る\n' "$SERVICE_SETUP_LOCAL_USER"
      read -r -p '> ' answer || return 1
      case "$answer" in 1) requested=LOCAL ;; 2) requested=ROOT ;; *) return 1 ;; esac
    fi
  fi
  manager_prefix=${manager_prefix:-${requested:-LOCAL}}
  if [ "$manager_prefix" = ROOT ]; then manager_user=root
  else manager_user="$SERVICE_SETUP_LOCAL_USER"; fi
}

service_setup_prepare_root_pm2 () {
  if service_setup_shell root "$SERVICE_SETUP_EXTERNAL_CLI"'find_pm2 >/dev/null'; then
    printf 'Root の外部 PM2 を再利用します。\n'
    return 0
  fi
  confirm_installer_action 'Root 管理用の外部 PM2 を /usr/local に導入しますか？' || return 1
  service_setup_shell root "$SERVICE_SETUP_EXTERNAL_CLI"'
    set -e
    node=$(type -P node) && npm=$(type -P npm) &&
      [[ "$(readlink -f -- "$node"):$(readlink -f -- "$npm")" != *"/.nave/"* ]] || {
        echo "Root 管理用の外部 Node.js・npm を用意してください。" >&2; exit 1;
      }
    # Never overwrite an unrelated command at the installation target.
    if [[ -e /usr/local/bin/pm2 || -L /usr/local/bin/pm2 ]]; then
      echo "既存の /usr/local/bin/pm2 を管理者が確認してください。" >&2; exit 1
    fi
    cd /
    npm_config_engine_strict=true "$npm" install --global --prefix /usr/local pm2
    pm2_external /usr/local/bin/pm2
  '
}

service_setup_prepare_manager () {
  local pid node prepared=false requested="${1:-}"
  if [ "$requested" != ROOT ] && pid=$(service_setup_daemon_pid "$SERVICE_SETUP_LOCAL_USER") &&
     ! service_setup_shell "$SERVICE_SETUP_LOCAL_USER" "$SERVICE_SETUP_EXTERNAL_CLI"'find_pm2 >/dev/null'; then
    node=$(readlink -- "/proc/$pid/exe") || return 1
    if [[ "$node" != "$NAVE_DIR/"* ]] || ! service_setup_find_legacy_cli >/dev/null 2>&1; then
      service_setup_prepare_pm2 "$SERVICE_SETUP_LOCAL_USER" || return 1
      prepared=true
    fi
  fi
  service_setup_choose_manager repair "$requested" || return 1
  if [ "$manager_prefix" = LOCAL ]; then
    $prepared || service_setup_prepare_pm2 "$manager_user"
  else
    local configured_run_user configured_run_group
    service_setup_config_identity && service_setup_prepare_root_pm2
  fi
}

service_setup_plan () {
  local mode="$1" home unit active_names saved_names name
  local read_mode=repair
  [ "$mode" != remove ] || read_mode=cleanup
  service_setup_read_manager "$manager_user" "$read_mode" || return 1
  setup_dedicated=false setup_replace_unit=false setup_refresh_backup=false
  setup_stopped=''
  if service_setup_dedicated <<< "[$manager_active,$manager_saved,$manager_backup]"; then setup_dedicated=true; fi
  if [ "$mode" = remove ] && ! $setup_dedicated; then
    local saved fallback
    saved=$(service_setup_chinachu_names <<< "$manager_saved") &&
      fallback=$(service_setup_chinachu_names <<< "$manager_backup") || return 1
    [ -z "$saved$fallback" ] && ! $manager_saved_damaged ||
      { service_setup_error "共有 PM2 の保存一覧を管理者が整理してください。無関係な登録を上書きしないため中止します。"; return 1; }
    return 0
  fi
  home=$(service_setup_user_home "$manager_user") || return 1
  unit=$(service_setup_read_unit "$manager_user") ||
    { service_setup_error "PM2 の自動起動設定を読み取れません。"; return 1; }
  if $manager_saved_damaged || service_setup_legacy_references runtime <<< "$manager_backup"; then setup_refresh_backup=true; fi
  if [[ "$unit" = *"/.nave/"* ]]; then
    [[ "$unit" = *"$NAVE_DIR/"* ]] ||
      { service_setup_error "別の環境を参照する PM2 自動起動設定を管理者が確認してください。"; return 1; }
    [ ! -e /etc/init.d/pm2-init.sh ] ||
      { service_setup_error "従来の PM2 起動スクリプトを管理者が確認してください。"; return 1; }
    setup_replace_unit=true
  elif [ -n "$unit" ] && [ -n "$manager_legacy_pid" ] &&
       [ "$(systemctl show --property=MainPID --value "pm2-$manager_user.service" 2>/dev/null)" = "$manager_legacy_pid" ]; then
    # The unit file may already be external while systemd still owns the old PID.
    setup_replace_unit=true
  fi
  if [ "$mode" != remove ] &&
     { [ -n "$manager_legacy_pid" ] || $setup_replace_unit ||
     ! upgrade_pm2_state_valid "$manager_active" active 2>/dev/null ||
     ! upgrade_pm2_state_valid "$manager_saved" saved 2>/dev/null ||
     service_setup_legacy_references runtime <<< "[$manager_active,$manager_saved]"; }; then
    service_setup_error "旧 PM2 登録または旧実行環境の参照があります。項目 6 の解除・整理 → Full → 項目 6 の設定・修復の順に実行してください。"
    return 1
  fi
  if [ -n "$unit" ] && $setup_dedicated &&
     { $setup_replace_unit || [ -n "$manager_legacy_pid" ] ||
       { [ "$mode" != remove ] && ! systemctl is-enabled --quiet "pm2-$manager_user.service" 2>/dev/null; }; }; then
    service_setup_standard_unit "$manager_user" "$home" <<< "$unit" ||
      { service_setup_error "独自の PM2 自動起動設定を管理者が確認してください。"; return 1; }
  fi
  if [ -n "$manager_pid" ] && { [ -n "$manager_legacy_pid" ] || $setup_replace_unit; } &&
     awk -F/ -v unit="pm2-$manager_user.service" '$NF ~ /[.]service$/ && $NF != unit { found=1 } END { exit !found }' "/proc/$manager_pid/cgroup"; then
    service_setup_error "独自サービス配下の PM2 は管理者が移行してください。"
    return 1
  fi

  [ "$mode" != remove ] || return 0
  active_names=$(service_setup_chinachu_names <<< "$manager_active") &&
    saved_names=$(service_setup_chinachu_names stopped <<< "$manager_saved") || return 1
  setup_stopped=$(service_setup_chinachu_names stopped <<< "$manager_active") || return 1
  for name in $saved_names; do
    [[ " $active_names " = *" $name "* ]] || setup_stopped="${setup_stopped:+$setup_stopped }$name"
  done
}

service_setup_remove_saved_chinachu () {
  local home remaining
  home=$(service_setup_user_home "$manager_user") || return 1
  remaining=$("$BOOTSTRAP_NODE_COMMAND" -e '
    const lists = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(lists.map(list => list.filter(item =>
      !["chinachu-operator", "chinachu-wui"].includes(item.name)))));
  ' <<< "[$manager_saved,$manager_backup]") || return 1
  if [ "$remaining" = '[[],[]]' ]; then
    service_setup_as_account "$manager_user" rm -f -- "$home/.pm2/dump.pm2" "$home/.pm2/dump.pm2.bak"
    return $?
  fi

  # Keep each dump's entries, using read_saved's fallback for a damaged dump.
  service_setup_as_account "$manager_user" "$BOOTSTRAP_NODE_COMMAND" -e '
    const fs = require("fs"), path = require("path");
    const [primary, backup] = JSON.parse(fs.readFileSync(0, "utf8"));
    const dump = process.argv[1];
    for (const [file, list] of [[dump + ".bak", backup], [dump, primary]]) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) process.exit(1);
      const directory = fs.mkdtempSync(file + ".chinachu-");
      const replacement = path.join(directory, "dump");
      try {
        fs.writeFileSync(replacement, JSON.stringify(list) + "\n", { mode: stat.mode & 0o777 });
        fs.chmodSync(replacement, stat.mode & 0o777);
        fs.renameSync(replacement, file);
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  ' "$home/.pm2/dump.pm2" <<< "$remaining"
}

service_setup_unregister () {
  local names saved fallback home unit remaining old_pid="$manager_legacy_pid" pid_before="$manager_pid" rc=0 attempt
  local replace_unit="$setup_replace_unit" pm2=service_setup_pm2_as_user startup_cli=''
  names=$(service_setup_chinachu_names <<< "$manager_active") || return 1
  if [ -n "$names$old_pid" ]; then service_setup_guard_activity || return 1; fi
  confirm_installer_action 'Chinachu の停止・PM2 登録の解除と旧実行環境の整理を行いますか？' || return 2
  service_setup_plan remove && [ "$manager_pid" = "$pid_before" ] &&
    [ "$manager_legacy_pid" = "$old_pid" ] && [ "$setup_replace_unit" = "$replace_unit" ] || return 1
  names=$(service_setup_chinachu_names <<< "$manager_active") &&
    saved=$(service_setup_chinachu_names <<< "$manager_saved") &&
    fallback=$(service_setup_chinachu_names <<< "$manager_backup") || return 1
  if [ -n "$names$old_pid" ]; then service_setup_guard_activity || return 1; fi
  if [ -n "$old_pid" ] && service_setup_find_legacy_cli >/dev/null 2>&1; then
    pm2=service_setup_legacy_pm2 startup_cli=legacy
  fi
  if [ -n "$names" ]; then "$pm2" "$manager_user" delete $names || return 1; fi
  $setup_dedicated || return 0

  if [ -n "$saved$fallback" ] || $manager_saved_damaged; then
    if [ -n "$manager_pid" ]; then
      remaining=$("$pm2" "$manager_user" jlist) &&
        service_setup_dedicated <<< "[$remaining,$manager_saved,$manager_backup]" || return 1
      # PM2 owns the saved lists; saving twice replaces the previous fallback too.
      "$pm2" "$manager_user" save --force && "$pm2" "$manager_user" save --force || return 1
    else
      service_setup_remove_saved_chinachu || return 1
    fi
  fi
  if $setup_replace_unit || [ -n "$old_pid" ]; then
    # Account-wide operations are allowed only for a dedicated legacy manager.
    service_setup_read_manager "$manager_user" cleanup &&
      service_setup_dedicated <<< "[$manager_active,$manager_saved,$manager_backup]" &&
      [ -z "$(service_setup_chinachu_names <<< "$manager_active")" ] || return 1
  fi
  if $setup_replace_unit; then
    # The old runtime may have been removed by a previous upgrade. The known
    # standard PM2 unit can still be disabled and removed without its old CLI.
    unit=$(service_setup_read_unit "$manager_user") || return 1
    home=$(service_setup_user_home "$manager_user") || return 1
    if [ -n "$unit" ]; then
      service_setup_standard_unit "$manager_user" "$home" <<< "$unit" || return 1
      if [ -n "$manager_pid" ]; then
        service_setup_pm2_startup unstartup "$startup_cli" || return 1
      else
        systemctl disable --now "pm2-$manager_user.service" &&
          rm -- "/etc/systemd/system/pm2-$manager_user.service" || return 1
      fi
      systemctl daemon-reload || return 1
    fi
  fi
  if [ -n "$old_pid" ]; then
    local current_pid
    current_pid=$(service_setup_daemon_pid "$manager_user") || rc=$?
    if [ "$current_pid" = "$old_pid" ]; then
      remaining=$("$pm2" "$manager_user" jlist) && service_setup_dedicated <<< "[$remaining]" &&
        [ -z "$(service_setup_chinachu_names <<< "$remaining")" ] || return 1
      "$pm2" "$manager_user" kill || return 1
    elif [ "$rc" -ne 1 ]; then return 1; fi
    for attempt in 1 2 3 4 5 6 7 8 9 10; do
      [ -e "/proc/$old_pid/exe" ] || break
      sleep 0.1
    done
    [ ! -e "/proc/$old_pid/exe" ] || return 1
  fi
}

service_setup_start_stopped () (
  local name="$1" config
  config=$(service_setup_as_account "$manager_user" mktemp --suffix=.json) || return 1
  trap 'service_setup_as_account "$manager_user" rm -f -- "$config"' EXIT
  (
    set -o pipefail
    "$BOOTSTRAP_NODE_COMMAND" -e '
      const apps = require("./processes.json").apps;
      const app = apps.find(app => app.name === process.argv[1]);
      console.log(JSON.stringify({apps: [{...app, autostart: false}]}));
    ' "$name" | service_setup_as_account "$manager_user" tee "$config" >/dev/null
  ) && service_setup_pm2_as_user "$manager_user" start "$config" --only "$name"
)

service_setup_cleanup_pm2 () {
  local home user unit prefix cli target link dir proc exe pid states='' units='' old_pending=false
  local removed_user="${1:-}" other_active='[]'
  local -a packages=("$NAVE_DIR"/installed/*/lib/node_modules/pm2/package.json)
  local -a old_nodes=("$NAVE_DIR"/installed/24.*)
  local -a remove_nodes=()
  home=$(service_setup_user_home "$SERVICE_SETUP_LOCAL_USER") || return 1
  link="$home/.local/bin/pm2"
  if ! path_exists "$NAVE_DIR/pm2" && ! path_exists "$NAVE_DIR/pm2-cli" &&
     ! path_exists "${packages[0]}" && ! path_exists "${old_nodes[0]}" &&
     ! { [ -L "$link" ] && [ "$(readlink -m -- "$link")" = "$NAVE_DIR/pm2" ]; }; then return 0; fi

  # Check both standard PM2 accounts before removing shared checkout files.
  for user in "$SERVICE_SETUP_LOCAL_USER" root; do
    local manager_active manager_saved manager_backup manager_legacy_pid manager_pid
    service_setup_read_manager "$user" repair || return 1
    unit=$(service_setup_read_unit "$user") || return 1
    if [ -n "$removed_user" ] && [ "$user" != "$removed_user" ]; then
      # The other account can still be using the shared runtime.
      if [ -n "$manager_legacy_pid" ] || [[ "$unit" = *"$NAVE_DIR/"* ]] ||
         service_setup_legacy_references runtime <<< "[$manager_active,$manager_saved,$manager_backup]"; then
        return 2
      fi
      other_active="$manager_active"
    fi
    [ -z "$manager_legacy_pid" ] || return 1
    if [[ "$unit" = *"$NAVE_DIR/"* ]] ||
       service_setup_legacy_references <<< "[$manager_active,$manager_saved,$manager_backup]"; then
      service_setup_error "$user の PM2 に旧実行環境の参照が残っています。"
      return 1
    fi
    states+="$manager_active$manager_saved$manager_backup"
    units+="$unit"
  done

  if path_exists "$NAVE_DIR/pm2-cli"; then
    [ -L "$NAVE_DIR/pm2-cli" ] || return 1
    target=$(readlink -m -- "$NAVE_DIR/pm2-cli") || return 1
    # thorn.34 also made this symlink when an existing external CLI was used.
    [[ "$target" = */pm2/bin/pm2 ]] || return 1
  fi
  if path_exists "$NAVE_DIR/pm2" &&
     { [ -L "$NAVE_DIR/pm2" ] || { ! grep -Fxq "# Chinachu managed PM2" "$NAVE_DIR/pm2" &&
       ! cmp -s "$NAVE_DIR/pm2" <(printf '#!/bin/bash\nexec %q %q "$@"\n' "$NAVE_DIR/node" "$NAVE_DIR/pm2-cli"); }; }; then return 1; fi

  # The current Node/npm links must be intact before considering old Node 24.
  if path_exists "${old_nodes[0]}"; then
    [ "$(readlink -f -- "$NAVE_DIR/installed")" = "$NAVE_DIR/installed" ] || return 1
    if ! chinachu_installer_node_ready; then
      printf '現在の Node.js が未準備のため、旧 Node.js は Full 実行まで保持します。\n'
    else
      for dir in "${old_nodes[@]}"; do
        [ -d "$dir" ] && [ ! -L "$dir" ] && [[ "${dir##*/}" =~ ^24\.[0-9]+\.[0-9]+$ ]] || {
          installer_warning "旧 Node.js の撤去対象を確認してください: $dir"; old_pending=true; continue; }
        if [[ "$states$units" = *"$dir/"* ]]; then
          installer_warning "参照中の旧 Node.js を保持します: $dir"
          old_pending=true; continue
        fi
        for proc in /proc/[0-9]*/exe; do
          exe=$(readlink -- "$proc" 2>/dev/null) || continue
          if [[ "$exe" = "$dir/"* ]]; then
            pid=${proc#/proc/}
            if service_setup_json_has_pid "${pid%/exe}" <<< "$other_active"; then return 2; fi
            break
          fi
          exe=''
        done
        if [[ "$exe" = "$dir/"* ]]; then
          installer_warning "稼働中の旧 Node.js を保持します: $dir"
          old_pending=true; continue
        fi
        # A custom unit can reference this version even when not running.
        if grep -rFl -- "$dir/" /etc/systemd/system /usr/lib/systemd/system /etc/systemd/user /usr/lib/systemd/user "$home/.config/systemd/user" 2>/dev/null | grep -q .; then
          installer_warning "起動設定から参照される旧 Node.js を保持します: $dir"
          old_pending=true; continue
        fi
        remove_nodes+=("$dir")
      done
    fi
  fi
  for cli in "${packages[@]}"; do
    [ -f "$cli" ] || continue
    prefix=${cli%/lib/node_modules/pm2/package.json}
    # Old Node 24 directories are removed as a whole after Full switches the links.
    if [[ "${prefix##*/}" = 24.* ]]; then continue; fi
    [ "$(readlink -f -- "$prefix")" = "$prefix" ] || return 1
    upgrade_as_user env PATH="$prefix/bin:/usr/bin:/bin" "$prefix/bin/node" "$prefix/bin/npm" \
      uninstall --global --prefix "$prefix" pm2 || return 1
    printf '撤去しました　%s の内部 PM2\n' "$prefix"
  done
  if [ -L "$link" ] && [ "$(readlink -m -- "$link")" = "$NAVE_DIR/pm2" ]; then
    upgrade_as_user rm -- "$link" || return 1
    printf '撤去しました　%s（旧リンク）\n' "$link"
  fi
  for target in "$NAVE_DIR/pm2" "$NAVE_DIR/pm2-cli"; do
    if path_exists "$target"; then
      upgrade_as_user rm -- "$target" || return 1
      printf '撤去しました　%s\n' "$target"
    fi
  done
  for dir in "${remove_nodes[@]}"; do
    upgrade_as_user rm -rf --one-file-system -- "$dir" && [ ! -e "$dir" ] || return 1
    printf '撤去しました　旧 Node.js %s（%s）\n' "${dir##*/}" "$dir"
  done
  if $old_pending; then installer_warning "旧 Node.js の保持対象は上記のとおりです。"; return 1; fi
}

service_setup_apply () {
  local active_names name missing='' expected stopped boot errored added=false
  active_names=$(service_setup_chinachu_names <<< "$manager_active") || return 1
  for name in chinachu-operator chinachu-wui; do
    [[ " $active_names " = *" $name "* ]] && continue
    added=true
    if [[ " $setup_stopped " = *" $name "* ]]; then
      $setup_dedicated && service_setup_start_stopped "$name" || return 1
    else
      missing="${missing:+$missing,}$name"
    fi
  done
  if [ -n "$missing" ]; then
    service_setup_pm2_as_user "$manager_user" start processes.json --only "$missing" || return 1
  fi
  errored=$(service_setup_chinachu_names errored <<< "$manager_active") || return 1
  if [ -n "$errored" ]; then
    service_setup_pm2_as_user "$manager_user" restart $errored || return 1
    added=true
  fi
  service_setup_read_manager "$manager_user" repair && [ -z "$manager_legacy_pid" ] &&
    upgrade_pm2_state_valid "$manager_active" active || return 1
  expected=$(service_setup_chinachu_names online <<< "$manager_active") || return 1
  stopped=$(service_setup_chinachu_names stopped <<< "$manager_active") || return 1
  for name in chinachu-operator chinachu-wui; do
    if [[ " $setup_stopped " = *" $name "* ]]; then
      [[ " $stopped " = *" $name "* ]] || return 1
    else
      [[ " $expected " = *" $name "* ]] ||
        { service_setup_error "$name が起動しませんでした。pm2 logs $name で確認してください。"; return 1; }
    fi
  done
  upgrade_pm2_runtime_valid "$manager_active" "$expected" "$NODE_VER" ||
    { service_setup_error "実行 Node.js または実行ユーザー・グループが一致しません。"; return 1; }
  if ! $setup_dedicated; then
    printf '共有 PM2 では管理者が保存リストと自動起動を確認してください。\n'
    return 0
  fi

  boot=$(service_setup_chinachu_names <<< "$manager_saved") || return 1
  if [ "$setup_refresh_backup" = true ] || $added ||
     [ "$boot" != 'chinachu-operator chinachu-wui' ]; then
    service_setup_dedicated <<< "[$manager_active,$manager_saved,$manager_backup]" || return 1
    service_setup_pm2_as_user "$manager_user" save --force || return 1
    if $setup_refresh_backup; then service_setup_pm2_as_user "$manager_user" save --force || return 1; fi
  fi
  if ! systemctl is-enabled --quiet "pm2-$manager_user.service" 2>/dev/null; then
    service_setup_pm2_startup startup &&
      systemctl is-enabled --quiet "pm2-$manager_user.service" || return 1
  fi
  service_setup_check_startup "$manager_user" || return 1
  service_setup_cleanup_pm2 ||
    { service_setup_error "旧 PM2 の参照または撤去対象を管理者が確認してください。"; return 1; }
  return 0
}

service_setup_validate_runtime () {
  local BOOTSTRAP_RUNTIME_USER_OVERRIDE='' BOOTSTRAP_RUNTIME_GROUP_OVERRIDE=''
  case "$1" in
    LOCAL) BOOTSTRAP_RUNTIME_USER_OVERRIDE="$SERVICE_SETUP_LOCAL_USER" ;;
    ROOT)
      local configured_run_user configured_run_group
      service_setup_config_identity || return 1
      BOOTSTRAP_RUNTIME_USER_OVERRIDE="$configured_run_user"
      BOOTSTRAP_RUNTIME_GROUP_OVERRIDE="$configured_run_group" ;;
  esac
  chinachu_runtime_bootstrap && chinachu_installer_verify ||
    { service_setup_error "起動前の実行環境の検証に失敗しました。"; return 1; }
}

service_setup_upgrade_verify () {
  case "$1" in LOCAL | ROOT ) ;; * ) return 1 ;; esac
  [ "$(id -u)" -eq 0 ] || return 1
  local SERVICE_SETUP_LOCAL_USER
  SERVICE_SETUP_LOCAL_USER=$(service_setup_origin_user) || return 1
  resolve_bootstrap_node && service_setup_validate_runtime "$1"
}

service_setup_registration_ready () {
  local name
  chinachu_installer_node_ready && [ -d node_modules ] && [ -r processes.json ] ||
    { service_setup_error "Chinachu の実行環境が未準備です。旧環境が稼働中の場合は項目 6 の解除・整理を先に行い、installer full を実行してください。"; return 1; }
  for name in config.json rules.json data/recording.json data/reserves.json data/recorded.json data/reserves2.json data/schedule.json data/match.json; do
    [ -r "$name" ] || { service_setup_error "$name がありません。先に installer full を実行してください。"; return 1; }
  done
}

service_setup_show_account () {
  local user="$1" label="$2" home pid rc=0 saved fallback unit enabled node
  local manager_saved manager_backup
  printf '\n%s PM2（管理ユーザー %s）\n' "$label" "$user"
  pid=$(service_setup_daemon_pid "$user") || rc=$?
  case "$rc" in
    0)
      node=$(readlink -- "/proc/$pid/exe") || node='確認不能'
      printf '  デーモンの Node.js: %s\n' "$node"
      if [[ "$node" = "$NAVE_DIR/"* ]] && service_setup_find_legacy_cli >/dev/null 2>&1; then
        service_setup_legacy_pm2 "$user" status || installer_warning "旧 PM2 の状態を表示できません。"
      else
        service_setup_pm2_as_user "$user" status || installer_warning "PM2 の状態を表示できません。"
      fi ;;
    1) printf '  デーモン: 停止中（起動しません）\n' ;;
    *) installer_warning "PM2 デーモンの状態を確認できません。" ;;
  esac
  home=$(service_setup_user_home "$user") || return 1
  if service_setup_read_saved "$home" &&
     saved=$(service_setup_chinachu_names <<< "$manager_saved") &&
     fallback=$(service_setup_chinachu_names <<< "$manager_backup"); then
    printf '  Chinachu の保存済み登録: %s\n' "${saved:-なし}"
    printf '  Chinachu の予備保存登録: %s\n' "${fallback:-なし}"
    if $manager_saved_damaged; then installer_warning "保存一覧の一方が破損しています。有効な一覧を参照しています。"; fi
  else
    installer_warning "保存済み登録を確認できません。"
  fi
  if unit=$(service_setup_read_unit "$user"); then
    if [ -z "$unit" ]; then
      printf '  自動起動: 未設定\n'
    else
      enabled=$(systemctl is-enabled "pm2-$user.service" 2>/dev/null) || :
      case "$enabled" in enabled) printf '  自動起動: 有効\n' ;; disabled) printf '  自動起動: 無効\n' ;; *) printf '  自動起動: %s\n' "${enabled:-確認不能}" ;; esac
      if [[ "$unit" = *"$NAVE_DIR/"* ]]; then printf '  自動起動設定: 旧 Chinachu 内部環境を参照\n'; fi
    fi
  else
    installer_warning "自動起動設定を確認できません。"
  fi
}

service_setup_show_status () {
  printf '\n現在の PM2 状態\n'
  service_setup_show_account "$SERVICE_SETUP_LOCAL_USER" Local
  service_setup_show_account root Root
}

service_setup_logrotate () (
  local choice user="${1:-}" active names
  if [ -z "$user" ]; then
    printf '\nログローテーションの管理先\n1) Local PM2（%s）\n2) Root PM2\n0) 戻る\n' "$SERVICE_SETUP_LOCAL_USER"
    [ -t 0 ] && read -r -p '> ' choice || return 1
    case "$choice" in 1) user="$SERVICE_SETUP_LOCAL_USER" ;; 2) user=root ;; 0|'') return 0 ;; *) return 1 ;; esac
  fi
  service_setup_daemon_pid "$user" >/dev/null || { service_setup_error "PM2 が停止しています。先に設定・修復を行ってください。"; return 1; }
  service_setup_read_manager "$user" && service_setup_check_startup "$user" || return 1
  active="$manager_active"
  names=$(service_setup_chinachu_names <<< "$active") || return 1
  [ -n "$names" ] || { service_setup_error "この PM2 に Chinachu の登録がありません。"; return 1; }
  if service_setup_has_logrotate <<< "$active"; then
    if service_setup_has_logrotate online <<< "$active"; then
      printf 'pm2-logrotate は既に稼働しています。既存の設定を維持します。\n'
      return 0
    fi
    confirm_installer_action '既存の pm2-logrotate を起動しますか？' || return 0
    installer_lifecycle_lock && service_setup_pm2_as_user "$user" restart pm2-logrotate &&
      service_setup_read_manager "$user" && service_setup_has_logrotate online <<< "$manager_active" || {
      service_setup_error 'pm2-logrotate の稼働を確認できません。'; return 1; }
    return 0
  fi
  printf 'pm2-logrotate は %s の PM2 全体のログに作用します。\n' "$user"
  confirm_installer_action 'pm2-logrotate を導入しますか？' y || return 0
  installer_lifecycle_lock && service_setup_pm2_as_user "$user" install pm2-logrotate &&
    service_setup_read_manager "$user" && service_setup_has_logrotate online <<< "$manager_active" || {
    service_setup_error "pm2-logrotate の稼働を確認できません。"; return 1; }
)

service_setup_repair () (
  local manager_prefix='' manager_user='' manager_active='[]' manager_saved='[]' manager_backup='[]'
  local manager_pid='' manager_legacy_pid='' online_names=''
  local setup_dedicated setup_replace_unit setup_refresh_backup setup_stopped manager_saved_damaged
  local installer_lock
  [ "$(stat -c %u -- "$CHINACHU_DIR")" = "$(id -u "$UPGRADE_USER")" ] ||
    { service_setup_error "Chinachu の所有者として実行してください。"; return 1; }
  installer_lifecycle_lock && service_setup_registration_ready || return 1
  service_setup_prepare_manager "${1^^}" && service_setup_plan repair || return 1
  service_setup_apply || return 1
  installer_success "PM2 の設定・修復が完了しました。"
  if [ -t 0 ]; then
    exec {installer_lock}<&-
    service_setup_logrotate "$manager_user" || installer_warning "ログローテーションの設定は完了していません。"
  fi
)

service_setup_cleanup_result () {
  local home unit names pids pid file result=0 allow_cleanup="${1:-true}"
  local other_user=root other_active='[]' remaining_pids=''
  printf '\n解除・整理の最終点検（%s）\n' "$manager_user"
  if service_setup_read_manager "$manager_user" cleanup; then
    names="$(service_setup_chinachu_names <<< "$manager_active") $(service_setup_chinachu_names <<< "$manager_saved") $(service_setup_chinachu_names <<< "$manager_backup")"
    if [[ "$names" = *chinachu-* ]] || $manager_saved_damaged; then
      installer_warning "PM2 登録または保存一覧に未整理の項目があります。"
      result=1
    else
      installer_success "Chinachu の稼働登録・主保存・予備保存なし"
      pids=$(service_setup_chinachu_pids) || result=1
      [ "$manager_user" != root ] || other_user="$SERVICE_SETUP_LOCAL_USER"
      other_active=$(service_setup_read_manager "$other_user" cleanup && printf '%s' "$manager_active") || other_active='[]'
      for pid in $pids; do
        service_setup_json_has_pid "$pid" <<< "$other_active" ||
          remaining_pids="${remaining_pids:+$remaining_pids }$pid"
      done
      if [ -n "$remaining_pids" ]; then
        installer_warning "Chinachu プロセスが残っています: $remaining_pids"; result=1
      fi
      if [ "$result" = 0 ]; then
        home=$(service_setup_user_home "$manager_user") || return 1
        for file in "$CHINACHU_DIR"/data/chinachu-{operator,wui}.pid "$CHINACHU_DIR"/data/chinachu-{operator,wui}-[0-9]*.pid "$home"/.pm2/pids/chinachu-{operator,wui}-[0-9]*.pid; do
          [ -f "$file" ] && [ ! -L "$file" ] || continue
          [[ "${file##*/}" =~ ^chinachu-(operator|wui)(-[0-9]+)?[.]pid$ ]] || continue
          # The checkout-wide PID files can still belong to the other account.
          if [[ "$file" = "$CHINACHU_DIR/"* ]] && [ -n "$pids" ]; then continue; fi
          if ! $allow_cleanup; then installer_warning "PID ファイルを保持: $file"; result=1; continue; fi
          # Do not remove a PID file still referring to a live Chinachu app.
          pid=''
          read -r pid < "$file" || :
          if [[ "$pid" =~ ^[0-9]+$ ]] && [ -d "/proc/$pid" ] &&
             [[ "$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" = *app-operator.js* || "$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" = *app-wui.js* ]]; then
            if service_setup_json_has_pid "$pid" <<< "$other_active"; then continue; fi
            installer_warning "使用中の PID ファイルを保持: $file"; result=1; continue
          fi
          if [[ "$file" = "$CHINACHU_DIR/"* ]]; then upgrade_as_user rm -- "$file" || result=1
          else service_setup_as_account "$manager_user" rm -- "$file" || result=1; fi
        done
      fi
    fi
    if [ -n "$manager_legacy_pid" ]; then installer_warning "旧 PM2 デーモンが残っています。"; result=1
    elif [ -n "$manager_pid" ]; then printf '外部 PM2 デーモンを保持しました。\n'; fi
  else
    installer_warning "PM2 登録の解除結果を確認できません。"; result=1
  fi
  if unit=$(service_setup_read_unit "$manager_user"); then
    if [[ "$unit" = *"$NAVE_DIR/"* ]]; then installer_warning "旧 PM2 の自動起動設定が残っています。"; result=1
    elif [ -n "$unit" ]; then printf '外部 PM2 の自動起動設定を保持しました。\n'; fi
  else result=1; fi
  printf '録画・設定・ログ、外部 PM2 本体とログローテーションの設定は削除対象外です。\n'
  return "$result"
}

service_setup_cleanup_runtime_result () {
  local home file dir result=0
  home=$(service_setup_user_home "$SERVICE_SETUP_LOCAL_USER") || return 1
  for file in "$NAVE_DIR/pm2" "$NAVE_DIR/pm2-cli" "$NAVE_DIR"/installed/*/lib/node_modules/pm2/package.json; do
    if [[ "$file" = "$NAVE_DIR"/installed/24.*/* ]] && ! chinachu_installer_node_ready; then continue; fi
    if path_exists "$file"; then installer_warning "旧 PM2 が残っています: $file"; result=1; fi
  done
  if [ -L "$home/.local/bin/pm2" ] && [ "$(readlink -m -- "$home/.local/bin/pm2")" = "$NAVE_DIR/pm2" ]; then
    installer_warning "旧 PM2 コマンドへのリンクが残っています。"; result=1
  fi
  for dir in "$NAVE_DIR"/installed/24.*; do
    path_exists "$dir" || continue
    if ! chinachu_installer_node_ready; then
      printf 'Full 実行まで旧 Node.js を保持: %s（設定・修復で整理）\n' "$dir"
    else
      installer_warning "旧 Node.js が残っています: $dir"; result=1
    fi
  done
  return "$result"
}

service_setup_remove () (
  local manager_prefix='' manager_user='' manager_active='[]' manager_saved='[]' manager_backup='[]'
  local manager_pid='' manager_legacy_pid='' online_names=''
  local setup_dedicated setup_replace_unit setup_refresh_backup setup_stopped manager_saved_damaged
  [ "$(stat -c %u -- "$CHINACHU_DIR")" = "$(id -u "$UPGRADE_USER")" ] ||
    { service_setup_error "Chinachu の所有者として実行してください。"; return 1; }
  installer_lifecycle_lock && service_setup_choose_manager remove "${1^^}" && service_setup_plan remove || return 1
  local result=0 rc=0
  service_setup_unregister || rc=$?
  if [ "$rc" = 2 ]; then return 0; fi
  if [ "$rc" != 0 ]; then
    service_setup_cleanup_result false || :
    service_setup_error "解除処理が完了していません。上記の結果を確認してから再実行してください。"
    return 1
  fi
  service_setup_cleanup_result || result=1
  if [ "$result" = 0 ] && $setup_dedicated; then
    rc=0
    service_setup_cleanup_pm2 "$manager_user" || rc=$?
    if [ "$rc" = 2 ]; then
      printf '他方の PM2 が参照しているため、共通の旧実行環境を保持しました。\n'
    else
      service_setup_cleanup_runtime_result || result=1
      if [ "$rc" != 0 ]; then result=1; fi
    fi
  fi
  [ "$result" = 0 ] || { service_setup_error "整理できなかった項目を確認してください。"; return 1; }
  installer_success "Chinachu の PM2 登録の解除・整理が完了しました。"
)

chinachu_service_setup () (
  local choice="${1:-}" scope="${2:-}" UPGRADE_USER SERVICE_SETUP_LOCAL_USER
  if [ "$(id -u)" -ne 0 ]; then
    sudo -- "$CHINACHU_DIR/chinachu" installer pm2 "$@"
    return $?
  fi
  if [ "$choice" = root ]; then
    resolve_bootstrap_node && service_setup_show_account root Root
    return $?
  fi
  UPGRADE_USER=$(service_setup_origin_user) || { service_setup_error "一般ユーザーから sudo で実行してください。"; return 1; }
  SERVICE_SETUP_LOCAL_USER="$UPGRADE_USER"
  resolve_bootstrap_node || return 1
  if [ -n "$choice" ] || [ ! -t 0 ]; then
    case "${choice:-status}" in
      1|repair) service_setup_repair "$scope" && service_setup_show_status ;;
      2|status) service_setup_show_status ;;
      3|cleanup) service_setup_remove "$scope" && service_setup_show_status ;;
      4|logrotate) service_setup_logrotate && service_setup_show_status ;;
      local) service_setup_show_account "$SERVICE_SETUP_LOCAL_USER" Local ;;
      0) return 0 ;;
      *) service_setup_error "PM2 の項目は status、repair [local|root]、cleanup [local|root]、logrotate を指定してください。" ;;
    esac
    return $?
  fi
  printf '\nChinachu PM2 サービス管理\n'
  while true; do
    service_setup_show_status
    printf '\n1) PM2 の設定・修復（Local / Root）\n2) 状態を再確認\n3) Chinachu の PM2 登録を解除・整理（旧実行環境を含む）\n4) ログローテーション（任意）\n0) 戻る\n'
    read -r -p '> ' choice || return 0
    case "$choice" in
      1) service_setup_repair || installer_warning "設定・修復は完了していません。" ;;
      2) ;;
      3) service_setup_remove || installer_warning "解除・整理は完了していません。" ;;
      4) service_setup_logrotate || installer_warning "ログローテーションの設定は完了していません。" ;;
      0|'') return 0 ;;
      *) printf 'メニューの番号を指定してください。\n' ;;
    esac
  done
)

service_setup_chinachu_pids () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const fs = require("fs"), path = require("path"), root = path.resolve(process.argv[1]), found = [];
    const targets = new Set([path.join(root, "app-operator.js"), path.join(root, "app-wui.js")]);
    const isNodeCommand = value => {
      const name = path.basename(value);
      return name === "node" || name === "nodejs";
    };
    const scriptsFromArgv = argv => {
      if (argv.length > 1 && isNodeCommand(argv[0])) {
        return argv.slice(1).filter(arg => /(^|\/)app-(operator|wui)\.js$/.test(arg));
      }
      if (argv.length !== 1) return [];
      const title = argv[0].match(/^(\S+)\s+(.+)$/);
      if (!title || !isNodeCommand(title[1]) || !/(^|\/)app-(operator|wui)\.js$/.test(title[2])) return [];
      return [title[2]];
    };
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      let argv;
      try { argv = fs.readFileSync("/proc/" + entry + "/cmdline", "utf8").split("\0").filter(Boolean); }
      catch (error) {
        if (["ENOENT", "ESRCH"].includes(error.code)) continue;
        throw error;
      }
      const scripts = scriptsFromArgv(argv);
      if (!scripts.length) continue;
      try {
        const cwd = scripts.some(script => !path.isAbsolute(script)) ? fs.realpathSync("/proc/" + entry + "/cwd") : root;
        if (scripts.some(script => {
          const resolved = path.isAbsolute(script) ? path.resolve(script) : path.resolve(cwd, script);
          return targets.has(resolved);
        })) found.push(entry);
      } catch (error) {
        if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
      }
    }
    if (found.length) process.stdout.write(found.join("\n") + "\n");
  ' "$CHINACHU_DIR"
}

service_setup_json_has_pid () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const list = JSON.parse(require("fs").readFileSync(0, "utf8").trim() || "[]");
    process.exit(list.some(x => x && Number(x.pid) === Number(process.argv[1]) &&
      (x.name === "chinachu-operator" || x.name === "chinachu-wui")) ? 0 : 1);
  ' "$1"
}

service_setup_guard_activity () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const fs = require("fs"), now = Date.now(), guard = Number(process.argv[1]) * 1000;
    const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
    const arrays = ["recording", "recorded", "reserves", "reserves2"].map(name => read("data/" + name + ".json"));
    if (!arrays.every(Array.isArray)) throw new Error("録画・予約データの形式が不正です");
    const [recording, , reserves] = arrays;
    const refuse = text => { fs.writeSync(2, text + "\n"); process.exit(1); };
    if (recording.length) refuse("録画中のためサービス操作を中止します。");
    if (arrays.flat().some(item => item?.operatorResumePending === true && (!Number.isFinite(Number(item.end)) || Number(item.end) > now))) {
      refuse("録画の再開待ちがあるためサービス操作を中止します。");
    }
    if (reserves.some(x => x && !x.isSkip && Number(x.end || x.start) >= now && Number(x.start) <= now + guard)) {
      refuse("直近予約があるためサービス操作を中止します。");
    }
  ' "${SERVICE_SETUP_RESERVATION_GUARD_SECONDS:-300}"
}
