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
    PATH="$initial_path" CHINACHU_NAVE_DIR="$NAVE_DIR" TERM="${TERM:-dumb}" bash "$flags" \
    'exec "$BASH" --noprofile --norc -c "$@"' bash "$@"
}

# Shared by preparation and PM2 calls. Resolve symlinks so an old wrapper on
# PATH cannot select the Nave PM2 or supply its Node.js.
SERVICE_SETUP_EXTERNAL_CLI='
  # Login profiles may contain the old Chinachu path. Never pass it on to PM2.
  IFS=: read -r -a entries <<< "$PATH"
  PATH=
  for entry in "${entries[@]}"; do
    case "$entry" in "$CHINACHU_NAVE_DIR"|"$CHINACHU_NAVE_DIR"/*|"") continue ;; esac
    PATH="${PATH:+$PATH:}$entry"
  done
  export PATH
  [ "${PM2_HOME:-$HOME/.pm2}" = "$HOME/.pm2" ] || exit 1
  [[ ! -v PM2_RPC_PORT && ! -v PM2_PUB_PORT && ! -v PM2_DAEMON_RPC_PORT && ! -v PM2_DAEMON_PUB_PORT ]] || exit 1
  find_node() {
    local candidate file
    while IFS= read -r candidate; do
      file=$(readlink -f -- "$candidate") || continue
      case "$file" in "$CHINACHU_NAVE_DIR"/*) continue ;; esac
      if [[ -x "$file" ]]; then printf "%s\n" "$candidate"; return 0; fi
    done < <(type -aP node)
    return 1
  }
  pm2_external() {
    local file node direct
    if [[ -L "$1" ]]; then
      direct=$(readlink -- "$1") || return 1
      [[ "$direct" = /* ]] || direct="$(dirname -- "$1")/$direct"
      direct=$(realpath -ms -- "$direct") || return 1
      case "$direct" in "$CHINACHU_NAVE_DIR"/*) return 1 ;; esac
    fi
    file=$(readlink -f -- "$1") && node=$(find_node) && node=$(readlink -f -- "$node") || return 1
    case "$file:$node" in *"$CHINACHU_NAVE_DIR/"*) return 1 ;; esac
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
    node=$(find_node) || exit 1
    export PATH="$(dirname -- "$node"):$PATH:$(dirname -- "$cli")"
    exec "$node" "$cli" "$@"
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
    if [[ -L "$link" ]]; then
      direct=$(readlink -- "$link")
      [[ "$direct" = /* ]] || direct="$(dirname -- "$link")/$direct"
      if [[ "$(realpath -ms -- "$direct")" = "$nave/"* || "$(readlink -m -- "$link")" = "$nave/"* ]]; then
        legacy_link=true
      fi
    fi
    visible=$(type -P pm2) || visible=
    if cli=$(find_pm2); then
      if [[ -n "$visible" && "$visible" != "$cli" && ( "$visible" != "$link" || "$legacy_link" = false ) ]]; then
        echo "PATH 上で外部 PM2 より優先される $visible を確認してください。" >&2
        exit 1
      fi
      if $legacy_link; then rm -f -- "$link"; fi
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
      node=$(find_node) && npm=$(type -P npm) &&
        [[ "$(readlink -f -- "$node"):$(readlink -f -- "$npm")" != *"$CHINACHU_NAVE_DIR/"* ]] || {
          echo "PM2 用の外部 Node.js・npm を PATH に用意してください。" >&2
          exit 1
        }
      if $legacy_link; then rm -f -- "$link"; fi
      if ! (cd / && PATH="$(dirname -- "$node"):$PATH" npm_config_engine_strict=true "$npm" install --global --prefix "$HOME/.local" pm2); then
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
  service_setup_error "$1 の PM2 自動起動設定に旧参照が残っています。"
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
  manager_saved_primary=$primary_valid
  if ! $primary_valid; then manager_saved="$manager_backup"; fi
  if ! $backup_valid && $manager_saved_damaged; then manager_backup="$manager_saved"; fi
}

service_setup_read_manager () {
  local user="$1" mode="${2:-}" home pid rc=0 node validation=repair-active
  manager_active='[]' manager_legacy_pid='' manager_pid=''
  home=$(service_setup_user_home "$user") || return 1
  pid=$(service_setup_daemon_pid "$user") || rc=$?
  case "$rc" in
    0)
      manager_pid="$pid"
      node=$(readlink -- "/proc/$pid/exe") || return 1
      case "$node" in "$NAVE_DIR"/*) manager_legacy_pid="$pid" ;; esac
      if tr '\0' '\n' < "/proc/$pid/environ" | awk -v nave="$NAVE_DIR" '
        /^(PATH|NODE_PATH|_|PM2_[^=]+)=/ {
          sub(/^[^=]*=/, ""); n=split($0, entries, ":");
          for (i=1; i<=n; i++) if (entries[i] == nave || index(entries[i], nave "/") == 1) old=1
        }
        END { exit !old }
      '; then manager_legacy_pid="$pid"; fi
      if [[ "$mode" = prepare* ]] && ! service_setup_shell "$user" "$SERVICE_SETUP_EXTERNAL_CLI"'find_pm2 >/dev/null'; then
        local unit candidates p parent relevant=false
        unit=$(service_setup_read_unit "$user") || return 1
        service_setup_read_saved "$home" || return 1
        if [ -n "$manager_legacy_pid" ] || service_setup_unit_uses_nave "$unit" ||
           [ -n "$(service_setup_chinachu_names <<< "$manager_saved")$(service_setup_chinachu_names <<< "$manager_backup")" ]; then
          relevant=true
        else
          candidates=$(service_setup_chinachu_pids) || return 1
          for p in $candidates; do
            parent=$(ps -p "$p" -o ppid= | tr -d ' ') || continue
            if [ "$parent" = "$pid" ]; then relevant=true; break; fi
          done
        fi
        if $relevant; then service_setup_prepare_account "$user" || return 1; fi
      fi
      manager_active=$(service_setup_pm2_as_user "$user" jlist) || return 1 ;;
    1) ;;
    *) service_setup_error "$user の既存 PM2 デーモンを確認できません。"; return 1 ;;
  esac
  service_setup_read_saved "$home" || return 1
  # Saved Chinachu rows are replaced from processes.json. Accept obsolete
  # interpreters/duplicates, but keep the existing checkout ownership check.
  if [ "$mode" = cleanup ] || [ "$mode" = prepare-cleanup ]; then validation=cleanup-active; fi
  upgrade_pm2_state_valid "$manager_active" "$validation" &&
    upgrade_pm2_state_valid "$manager_saved" cleanup-saved &&
    upgrade_pm2_state_valid "$manager_backup" cleanup-saved || {
      service_setup_error "$user の PM2 の Chinachu 登録を確認してください。"; return 1; }
}

service_setup_select_manager () {
  local prefix user active='[]' saved_list='[]' names saved pid process_pids priority=0 candidate
  local mode="${1:-}" selected="${2:-}" action="${3:-}"
  local manager_backup manager_pid manager_legacy_pid manager_saved_damaged manager_saved_primary
  manager_prefix='' manager_user='' online_names=''
  for prefix in LOCAL ROOT; do
    # /root cannot be read without sudo. The process check below still finds a Chinachu run elsewhere.
    [ "$prefix" = LOCAL ] || [ "${SERVICE_SETUP_LOCAL_ONLY:-false}" = false ] || continue
    [ "$action" != remove ] || [ -z "$selected" ] || [ "$prefix" = "$selected" ] || continue
    user="$SERVICE_SETUP_LOCAL_USER"
    [ "$prefix" != ROOT ] || user=root
    service_setup_read_manager "$user" "$mode" || return 1
    names=$(service_setup_chinachu_names <<< "$manager_active") &&
      saved=$(service_setup_chinachu_names <<< "$manager_saved") || return 1
    candidate=0
    if [ -n "$names" ]; then candidate=2
    elif [ -z "$manager_pid" ] && [ "$manager_saved_primary" = true ] && [ -n "$saved" ]; then candidate=1; fi
    [ "$candidate" -gt 0 ] || continue
    if [ "$candidate" = 2 ] && [ "$priority" = 2 ]; then
      service_setup_error "Local と Root の両方に Chinachu が登録されています。解除先を指定してください。"; return 1
    fi
    # Actual registrations take precedence over saved-only remnants. A backup
    # is never evidence that Chinachu is currently managed by that account.
    if [ "$candidate" = 1 ] && [ "$priority" = 1 ]; then
      if [ -z "$selected" ]; then
        service_setup_error 'Local と Root の両方に保存済み登録があります。管理先を指定してください。'; return 1
      fi
      [ "$prefix" = "$selected" ] || continue
    else
      [ "$candidate" -gt "$priority" ] || continue
    fi
    priority="$candidate"
    manager_prefix="$prefix" manager_user="$user"
    active="$manager_active" saved_list="$manager_saved"
  done
  if [ -n "$selected" ] && [ -n "$manager_prefix" ] && [ "$manager_prefix" != "$selected" ]; then
    service_setup_error '別の PM2 管理先に Chinachu の登録があります。既存の管理先を使用してください。'; return 1
  fi
  manager_active="$active" manager_saved="$saved_list"
  online_names=$(upgrade_pm2_online_names "$manager_active") || return 1
  if [ "$action" = remove ] || [ "$action" = inspect ]; then return 0; fi
  process_pids=$(service_setup_chinachu_pids) || return 1
  for pid in $process_pids; do
    service_setup_json_has_pid "$pid" <<< "$manager_active" || {
      service_setup_error "PM2 管理外の Chinachu が稼働しています。現在の起動方法（systemd 等）で停止してから再実行してください。"; return 1; }
  done
  if [ -z "$mode" ] && [ -n "$manager_user" ]; then
    upgrade_pm2_state_valid "$manager_active" active && upgrade_pm2_state_valid "$manager_saved" saved &&
      service_setup_check_startup "$manager_user" || return 1
  fi
}

service_setup_unit_uses_nave () {
  local contents="$1"
  # A PATH entry can refer to .nave itself without a trailing slash.
  [[ "$contents" = *"$NAVE_DIR/"* || "$contents" = *"$NAVE_DIR:"* ||
     "$contents" = *"$NAVE_DIR\""* || "$contents"$'\n' = *"$NAVE_DIR"$'\n'* ]]
}

service_setup_check_startup () {
  local unit="pm2-$1.service" contents
  contents=$(systemctl cat --no-pager "$unit" 2>/dev/null) || return 0
  if service_setup_unit_uses_nave "$contents"; then service_setup_migration_required "$1"; return 1; fi
}

service_setup_chinachu_names () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const list = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.stdout.write(["chinachu-operator", "chinachu-wui"]
      .filter(name => list.some(item => item?.name === name &&
        (!process.argv[1] || (item.pm2_env || item).status === process.argv[1]))).join(" "));
  ' "$1"
}

# Read the existing systemd unit, including its drop-ins.
service_setup_read_unit () {
  local unit="pm2-$1.service" state
  if systemctl cat --no-pager "$unit" 2>/dev/null; then return 0; fi
  state=$(systemctl show --property=LoadState --value "$unit" 2>/dev/null || :)
  [ "$state" = not-found ]
}

service_setup_pm2_startup () {
  local home node cli existing
  home=$(service_setup_user_home "$manager_user") || return 1
  service_setup_external_commands "$manager_user" || return 1
  node="$external_node" cli="$external_cli"
  # Standard systemd equivalent of PM2 startup. Local npm packages are
  # executed by their owner, not by a root shell running a user-owned CLI.
  local unit="/etc/systemd/system/pm2-$manager_user.service"
  existing=$(service_setup_read_unit "$manager_user") || return 1
  if [ -z "$existing" ]; then
    cat > "$unit" <<EOF
[Unit]
Description=PM2 process manager
Documentation=https://pm2.keymetrics.io/
After=network.target

[Service]
Type=forking
User=$manager_user
LimitNOFILE=infinity
LimitNPROC=infinity
LimitCORE=infinity
Environment="PATH=$(dirname -- "$node"):$(dirname -- "$cli"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
Environment="PM2_HOME=$home/.pm2"
PIDFile=$home/.pm2/pm2.pid
Restart=on-failure
ExecStart="$node" "$cli" resurrect
ExecReload="$node" "$cli" reload all
ExecStop="$node" "$cli" kill

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload || return 1
  fi
  systemctl enable "pm2-$manager_user.service"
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
      (!process.argv[1] || (item.pm2_env.status === process.argv[1] &&
        (process.argv[1] !== "online" || Number(item.pid) > 0)))) ? 0 : 1);
  ' "$1"
}

# For a new registration, choose the account; retain the existing one on repair.
service_setup_choose_manager () {
  local action="${1:-configure}" requested="${2:-}" answer
  case "$requested" in ''|LOCAL|ROOT) ;; *) service_setup_error 'Local または Root を指定してください。'; return 1 ;; esac
  if [ "$action" = remove ]; then
    if [ -z "$requested" ] && [ -t 0 ]; then
      printf '\n解除する管理先\n1) Local PM2（%s）\n2) Root PM2（sudo）\n0) 戻る\n' "$SERVICE_SETUP_LOCAL_USER"
      read -r -p '> ' answer || return 1
      case "$answer" in 1) requested=LOCAL ;; 2) requested=ROOT ;; *) return 1 ;; esac
    fi
    requested=${requested:-LOCAL}
    service_setup_select_manager prepare-cleanup "$requested" remove || return 1
  else
    service_setup_select_manager prepare "$requested" || return 1
    if [ -z "$manager_prefix$requested" ] && [ -t 0 ]; then
      printf '\n管理先を選択してください。\n1) Local PM2（%s）\n2) Root PM2（sudo）\n0) 戻る\n' "$SERVICE_SETUP_LOCAL_USER"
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
    node=$(find_node) && npm=$(type -P npm) &&
      [[ "$(readlink -f -- "$node"):$(readlink -f -- "$npm")" != *"$CHINACHU_NAVE_DIR/"* ]] || {
        echo "Root 管理用の外部 Node.js・npm を用意してください。" >&2; exit 1;
      }
    # Never overwrite an unrelated command at the installation target.
    if [[ -e /usr/local/bin/pm2 || -L /usr/local/bin/pm2 ]]; then
      echo "既存の /usr/local/bin/pm2 を管理者が確認してください。" >&2; exit 1
    fi
    cd /
    PATH="$(dirname -- "$node"):$PATH" npm_config_engine_strict=true "$npm" install --global --prefix /usr/local pm2
    pm2_external /usr/local/bin/pm2
  '
}

service_setup_prepare_account () {
  if [ "$1" = root ]; then service_setup_prepare_root_pm2
  else service_setup_prepare_pm2 "$1"; fi
}

service_setup_external_commands () {
  local commands
  local -a fields
  commands=$(service_setup_shell "$1" "$SERVICE_SETUP_EXTERNAL_CLI"'
    cli=$(find_pm2) && node=$(find_node) && printf "%s\n%s\n%s\n" "$node" "$(readlink -f -- "$cli")" "$(dirname -- "$node"):$PATH"
  ') || return 1
  mapfile -t fields <<< "$commands"
  external_node=${fields[0]} external_cli=${fields[1]} external_path=${fields[2]}
  [[ "$external_node" = /* && "$external_cli" = /* ]]
}

service_setup_helper () {
  "$BOOTSTRAP_NODE_COMMAND" "$CHINACHU_DIR/lib/pm2-legacy-repair.js" "$1" "$CHINACHU_DIR" "${@:2}"
}

service_setup_account_helper () {
  local user="$1" action="$2" home
  shift 2
  if [ "$action" = write ]; then
    service_setup_as_account "$user" "$BOOTSTRAP_NODE_COMMAND" "$CHINACHU_DIR/lib/pm2-legacy-repair.js" "$action" "$CHINACHU_DIR" "$@"
    return $?
  fi
  home=$(service_setup_user_home "$user") || return 1
  service_setup_as_account "$user" env -i HOME="$home" USER="$user" LOGNAME="$user" \
    PATH="$external_path" PM2_HOME="$home/.pm2" \
    "$external_node" "$CHINACHU_DIR/lib/pm2-legacy-repair.js" "$action" "$CHINACHU_DIR" "$@"
}

service_setup_read_field () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const value = JSON.parse(require("fs").readFileSync(0,"utf8"))[process.argv[1]];
    process.stdout.write(JSON.stringify(value));
  ' "$1"
}

service_setup_state () {
  printf '{"active":%s,"saved":%s,"backup":%s}\n' "$manager_active" "$manager_saved" "$manager_backup"
}

service_setup_legacy_link () {
  local file="$1" target
  [ -L "$file" ] || return 1
  target=$(readlink -- "$file") || return 1
  [[ "$target" = /* ]] || target="$(dirname -- "$file")/$target"
  [[ "$(realpath -ms -- "$target")" = "$NAVE_DIR/"* || "$(readlink -m -- "$file")" = "$NAVE_DIR/"* ]]
}

service_setup_legacy_files () {
  local file home user
  for file in "$NAVE_DIR/pm2" "$NAVE_DIR/pm2-cli" "$NAVE_DIR"/installed/*/lib/node_modules/pm2 "$NAVE_DIR"/installed/*/bin/pm2; do
    path_exists "$file" && return 0
  done
  for user in "$SERVICE_SETUP_LOCAL_USER" root; do
    home=$(service_setup_user_home "$user") || return 2
    for file in "$home/.local/bin/pm2"; do
      if service_setup_legacy_link "$file"; then return 0; fi
    done
  done
  return 1
}

# 0: legacy detected; 1: no legacy reference; 2: unable to inspect.
service_setup_account_legacy_needed () {
  local user="$1" mode="${2:-repair}" unit rc=0
  local manager_active manager_saved manager_backup manager_pid manager_legacy_pid manager_saved_damaged manager_saved_primary
  service_setup_read_manager "$user" "$mode" || return 2
  unit=$(service_setup_read_unit "$user") || return 2
  if [ -n "$manager_legacy_pid" ] || service_setup_unit_uses_nave "$unit"; then return 0; fi
  service_setup_helper refs <<< "[$manager_active,$manager_saved,$manager_backup]" || rc=$?
  return "$rc"
}

service_setup_legacy_needed () {
  local user rc found=false
  service_setup_legacy_files && found=true
  for user in "$SERVICE_SETUP_LOCAL_USER" root; do
    [ "$user" != root ] || [ "${SERVICE_SETUP_LOCAL_ONLY:-false}" = false ] || continue
    rc=0; service_setup_account_legacy_needed "$user" "${1:-repair}" || rc=$?
    case "$rc" in
      0) found=true; if [ "${2:-}" = report ]; then printf '%s PM2 に旧参照があります。\n' "$user"; fi ;;
      1) ;;
      *) return 2 ;;
    esac
  done
  $found
}

service_setup_prepare_selected_manager () {
  if [ "$manager_user" = root ]; then
    local configured_run_user configured_run_group
    service_setup_config_identity || return 1
  fi
  service_setup_prepare_account "$manager_user"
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
  local names running
  names=$(service_setup_chinachu_names <<< "$manager_active") &&
    running=$(upgrade_pm2_online_names "$manager_active") || return 1
  if [ -n "$running" ]; then service_setup_guard_activity || return 1; fi
  [ "${1:-}" = approved ] || confirm_installer_action 'Chinachu の PM2 登録を解除しますか？' || return 2
  if [ -n "$names" ]; then service_setup_pm2_as_user "$manager_user" delete $names || return 1; fi
  service_setup_remove_saved_chinachu
}

service_setup_start_stopped () {
  local home stopped state rc=0
  home=$(service_setup_user_home "$manager_user") || return 1
  service_setup_external_commands "$manager_user" || return 1
  # PM2 Common resolves the current processes.json into the same dump format
  # as pm2 save. The CLI resurrects stopped registrations without running them.
  stopped=$(service_setup_shell "$manager_user" "$SERVICE_SETUP_EXTERNAL_CLI"'
    export PM2_HOME="$HOME/.pm2"
    cd -- "$1" && shift || exit 1
    cli=$(find_pm2) || exit 1
    node=$(find_node) || exit 1
    export PATH="$(dirname -- "$node"):$PATH"
    exec "$node" lib/pm2-legacy-repair.js stopped "$PWD" "$cli" "$HOME" "$@"
  ' bash "$CHINACHU_DIR" "$@") || return 1
  state=$(printf '{"active":%s,"saved":%s,"backup":%s}' "$stopped" "$manager_saved" "$manager_backup")
  service_setup_account_helper "$manager_user" write "$home" active <<< "$state" || return 1
  service_setup_pm2_as_user "$manager_user" resurrect || rc=$?
  # Preserve both original (already normalized) saved lists independently.
  service_setup_account_helper "$manager_user" write "$home" saved <<< "$state" || return 1
  [ "$rc" = 0 ]
}

service_setup_cleanup_pm2 () {
  local user home link dir target
  # This function is only called after both managers were normalized. Never
  # restore old wrappers or reinstall the old PM2 when deletion fails.
  for user in "$SERVICE_SETUP_LOCAL_USER" root; do
    home=$(service_setup_user_home "$user") || return 1
    link="$home/.local/bin/pm2"
    if service_setup_legacy_link "$link"; then
      service_setup_as_account "$user" rm -- "$link" || return 1
    fi
  done
  for target in "$NAVE_DIR/pm2" "$NAVE_DIR/pm2-cli"; do
    path_exists "$target" || continue
    rm -- "$target" || return 1
  done
  for dir in "$NAVE_DIR"/installed/*; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    if path_exists "$dir/lib/node_modules/pm2"; then
      # Remove the known package without running a broken old npm or touching
      # other global packages. PM2 installs both pm2 and pm2-* bin symlinks.
      rm -rf -- "$dir/lib/node_modules/pm2" || return 1
    fi
    for target in "$dir"/bin/pm2 "$dir"/bin/pm2-*; do
      if [ -L "$target" ] && [[ "$(readlink -m -- "$target")" = "$dir/lib/node_modules/pm2/"* ]]; then
        rm -- "$target" || return 1
      fi
    done
  done
  # The application's own Node/npm and runtime cache remain its responsibility.
  # No obsolete PM2 package, wrapper or symlink is retained in that cache.
}

service_setup_apply () {
  local active_names name missing='' expected stopped errored home state
  local -a register_stopped=()
  service_setup_read_manager "$manager_user" repair || return 1
  active_names=$(service_setup_chinachu_names <<< "$manager_active") || return 1
  for name in chinachu-operator chinachu-wui; do
    [[ " $active_names " = *" $name "* ]] && continue
    if [[ " $setup_stopped " = *" $name "* ]]; then register_stopped+=("$name")
    else missing="${missing:+$missing,}$name"; fi
  done
  if [ "${#register_stopped[@]}" -gt 0 ]; then service_setup_start_stopped "${register_stopped[@]}" || return 1; fi
  if [ -n "$missing" ]; then service_setup_pm2_as_user "$manager_user" start processes.json --only "$missing" || return 1; fi
  errored=$(service_setup_chinachu_names errored <<< "$manager_active") || return 1
  if [ -n "$errored" ]; then service_setup_pm2_as_user "$manager_user" restart $errored || return 1; fi
  service_setup_read_manager "$manager_user" repair && [ -z "$manager_legacy_pid" ] &&
    upgrade_pm2_state_valid "$manager_active" active || return 1
  expected=$(service_setup_chinachu_names online <<< "$manager_active") &&
    stopped=$(service_setup_chinachu_names stopped <<< "$manager_active") || return 1
  for name in chinachu-operator chinachu-wui; do
    if [[ " $setup_stopped " = *" $name "* ]]; then [[ " $stopped " = *" $name "* ]] || return 1
    else [[ " $expected " = *" $name "* ]] || {
      service_setup_error "$name が起動しませんでした。pm2 logs $name で確認してください。"; return 1; }; fi
  done
  upgrade_pm2_runtime_valid "$manager_active" "$expected" "$NODE_VER" || {
    service_setup_error "実行 Node.js または実行ユーザー・グループが一致しません。"; return 1; }
  # Save only Chinachu registrations. A shared PM2's unrelated active and
  # saved-only processes must not be synchronized by a blanket pm2 save.
  if service_setup_dedicated <<< "[$manager_active,$manager_saved,$manager_backup]"; then
    service_setup_pm2_as_user "$manager_user" save || return 1
  else
    home=$(service_setup_user_home "$manager_user") || return 1
    state=$(service_setup_helper merge <<< "[$manager_active,$manager_saved,$manager_backup]") || return 1
    service_setup_account_helper "$manager_user" write "$home" saved <<< "$state" || return 1
  fi
  if ! systemctl is-enabled --quiet "pm2-$manager_user.service" 2>/dev/null; then
    if ! service_setup_dedicated <<< "[$manager_active,$manager_saved,$manager_backup]"; then
      confirm_installer_action '共有 PM2 の自動起動を有効にしますか？' || return 0
    fi
    service_setup_pm2_startup || return 1
  fi
  service_setup_check_startup "$manager_user"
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
  [ "$(id -u)" -eq 0 ] || [ "$1" = LOCAL ] || return 1
  local SERVICE_SETUP_LOCAL_USER
  SERVICE_SETUP_LOCAL_USER=$(service_setup_origin_user) || return 1
  resolve_bootstrap_node && service_setup_validate_runtime "$1" || return 1
  service_setup_refresh_options "$1" ||
    installer_warning "サービスの起動オプションを更新できませんでした。更新後に pm2 restart processes.json --only chinachu-wui,chinachu-operator を実行してください。"
}

# Have PM2 take changed node_args from processes.json, in the list it saved for the next boot and for the
# services an upgrade has stopped. Up to thorn.55 the launcher that finishes the upgrade restarts them by
# name, with the options PM2 remembers. They are left stopped: which ones to resume is for it to say.
service_setup_refresh_options () {
  local user="$SERVICE_SETUP_LOCAL_USER" home state list name names
  local manager_active='[]' manager_saved manager_backup manager_saved_damaged manager_saved_primary
  if [ "$1" = ROOT ]; then user=root; fi
  home=$(service_setup_user_home "$user") && service_setup_read_saved "$home" || return 1
  if $manager_saved_primary; then
    state=$(service_setup_state | service_setup_changed_options saved) || return 1
    if [ -n "$state" ]; then service_setup_account_helper "$user" write "$home" saved <<< "$state" || return 1; fi
  fi
  service_setup_daemon_pid "$user" >/dev/null 2>&1 || return 0
  list=$(service_setup_pm2_as_user "$user" jlist) || return 1
  names=$(service_setup_changed_options stopped <<< "$list") || return 1
  for name in $names; do
    service_setup_pm2_as_user "$user" restart processes.json --only "$name" >/dev/null || return 1
    service_setup_pm2_as_user "$user" stop "$name" >/dev/null || return 1
  done
}

# stopped: the names of stopped services whose node_args differ from processes.json.
# saved: the saved lists with those replaced, or nothing when they are the same.
service_setup_changed_options () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const fs = require("node:fs");
    const list = value => [].concat(value || []).join(" ").split(/\s+/).filter(Boolean);
    const apps = new Map(JSON.parse(fs.readFileSync("processes.json", "utf8")).apps.map(app => [app.name, list(app.node_args)]));
    const changed = (name, args) => apps.has(name) && list(args).join(" ") !== apps.get(name).join(" ");
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    if (process.argv[1] === "stopped") {
      for (const { name, pm2_env: env } of input) if (env.status === "stopped" && changed(name, env.node_args)) console.log(name);
    } else {
      const rows = [...input.saved, ...input.backup].filter(row => changed(row.name, row.node_args));
      for (const row of rows) row.node_args = apps.get(row.name);
      if (rows.length) console.log(JSON.stringify(input));
    }
  ' "$1"
}

service_setup_registration_ready () {
  local name
  chinachu_installer_node_ready && [ -d node_modules ] && [ -r processes.json ] || {
    if [ "${1:-}" != quiet ]; then
      service_setup_error "Chinachu の実行環境が未準備です。先に installer full を実行してください。"
    fi
    return 1
  }
  for name in config.json rules.json data/recording.json data/reserves.json data/recorded.json data/reserves2.json data/schedule.json data/match.json; do
    [ -r "$name" ] || {
      if [ "${1:-}" != quiet ]; then service_setup_error "$name がありません。先に installer full を実行してください。"; fi
      return 1
    }
  done
}

service_setup_show_account () {
  local user="$1" label="$2" home pid rc=0 saved fallback unit enabled node
  local manager_saved manager_backup external_node external_cli active
  printf '\n%s PM2（管理ユーザー %s）\n' "$label" "$user"
  if service_setup_external_commands "$user" 2>/dev/null; then
    printf "  外部 PM2: %s（%s）\n" "$external_cli" "$external_node"
  else printf "  外部 PM2: 利用不可\n"; fi
  pid=$(service_setup_daemon_pid "$user") || rc=$?
  case "$rc" in
    0)
      node=$(readlink -- "/proc/$pid/exe") || node='確認不能'
      printf '  デーモンの Node.js: %s\n' "$node"
      service_setup_pm2_as_user "$user" status || installer_warning "PM2 の状態を表示できません。"
      if active=$(service_setup_pm2_as_user "$user" jlist); then
        "$BOOTSTRAP_NODE_COMMAND" -e '
          const fs = require("fs");
          for (const row of JSON.parse(fs.readFileSync(0,"utf8"))) {
            const env = row.pm2_env; let exe = "-";
            try { if (row.pid > 0) exe = fs.readlinkSync("/proc/" + row.pid + "/exe"); } catch (_) {}
            console.log("  " + row.name + ": " + exe + " / interpreter=" + env.exec_interpreter);
            if (env.PATH?.includes(process.argv[1]) || env.env?.PATH?.includes(process.argv[1])) console.log("    PATH: 旧 Chinachu Nave 参照");
          }
        ' "$NAVE_DIR/" <<< "$active"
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
    if service_setup_helper refs <<< "[$manager_saved,$manager_backup]"; then printf "  保存一覧: 旧 Chinachu Nave 参照\n"; fi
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
      if service_setup_unit_uses_nave "$unit"; then printf '  自動起動設定: 旧 Chinachu 内部環境を参照\n'; fi
    fi
  else
    installer_warning "自動起動設定を確認できません。"
  fi
}

service_setup_show_status () {
  printf '\n現在の PM2 状態\n'
  service_setup_show_account "$SERVICE_SETUP_LOCAL_USER" Local || :
  service_setup_show_account root Root || :
  if service_setup_legacy_files; then printf "\n旧 PM2 のファイルまたはリンクが残っています（Installer 6 → 5）。\n"; fi
  return 0
}

service_setup_logrotate () (
  local choice user="${1:-}" active names installer_lock rc=0
  if [ -z "$user" ]; then
    printf '\nログローテーションの管理先\n1) Local PM2（%s）\n2) Root PM2\n0) 戻る\n' "$SERVICE_SETUP_LOCAL_USER"
    [ -t 0 ] && read -r -p '> ' choice || return 1
    case "$choice" in 1) user="$SERVICE_SETUP_LOCAL_USER" ;; 2) user=root ;; 0|'') return 0 ;; *) return 1 ;; esac
  fi
  service_setup_daemon_pid "$user" >/dev/null || { service_setup_error "PM2 が停止しています。先に設定・修復を行ってください。"; return 1; }
  installer_lifecycle_lock || return 1
  service_setup_read_manager "$user" prepare || return 1
  names=$(service_setup_chinachu_names <<< "$manager_active") || return 1
  [ -n "$names" ] || { service_setup_error "この PM2 に Chinachu の登録がありません。"; return 1; }
  service_setup_repair_selected_locked "$user" || return $?
  service_setup_read_manager "$user" repair || return 1
  active="$manager_active"
  names=$(service_setup_chinachu_names <<< "$active") || return 1
  [ -n "$names" ] || { service_setup_error "この PM2 に Chinachu の登録がありません。"; return 1; }
  if service_setup_has_logrotate <<< "$active"; then
    if service_setup_has_logrotate online <<< "$active"; then
      printf 'pm2-logrotate は既に稼働しています。既存の設定を維持します。\n'
      return 0
    fi
    confirm_installer_action '既存の pm2-logrotate を起動しますか？' || return 0
    service_setup_pm2_as_user "$user" restart pm2-logrotate &&
      service_setup_read_manager "$user" && service_setup_has_logrotate online <<< "$manager_active" || {
      service_setup_error 'pm2-logrotate の稼働を確認できません。'; return 1; }
    return 0
  fi
  printf 'pm2-logrotate は %s の PM2 全体のログに作用します。\n' "$user"
  confirm_installer_action 'pm2-logrotate を導入しますか？' y || return 0
  service_setup_install_logrotate "$user"
)

service_setup_install_logrotate () {
  service_setup_pm2_as_user "$1" install pm2-logrotate &&
    service_setup_read_manager "$1" && service_setup_has_logrotate online <<< "$manager_active" || {
    service_setup_error "pm2-logrotate の稼働を確認できません。"; return 1; }
}

service_setup_configure_locked () {
  local setup_stopped
  local manager_pid manager_legacy_pid manager_backup manager_saved_damaged manager_saved_primary external_node external_cli external_path
  service_setup_choose_manager configure "${1^^}" && service_setup_registration_ready &&
    service_setup_prepare_selected_manager || return 1
  service_setup_repair_selected_locked "$manager_user" || return $?
  service_setup_read_manager "$manager_user" repair || return 1
  setup_stopped=$(service_setup_chinachu_names stopped <<< "$manager_active") || return 1
  if [ -z "$manager_pid" ] && [ "$manager_saved_primary" = true ]; then
    setup_stopped=$(service_setup_chinachu_names stopped <<< "$manager_saved") || return 1
  fi
  if [ "${2:-}" != prepared ] || { [ "$manager_prefix" = ROOT ] && [ "${full_manager:-}" != root ]; }; then
    service_setup_validate_runtime "$manager_prefix" || return 1
  fi
  # Explicit configuration selects one manager. Remove old saved-only
  # Chinachu entries in the other *running, empty* manager, never live entries.
  service_setup_remove_stale_other "$manager_user" || return 1
  service_setup_apply && installer_success 'PM2 の設定が完了しました。'
}

service_setup_configure () (
  local manager_prefix manager_user manager_active manager_saved online_names installer_lock
  [ "$(stat -c %u -- "$CHINACHU_DIR")" = "$(id -u "$UPGRADE_USER")" ] || return 1
  installer_lifecycle_lock && service_setup_configure_locked "$@"
)

# Plan before stopping a daemon, including when Full will stop Chinachu first.
# Migration changes references, not the set of registered applications.
service_setup_legacy_account_plan () {
  local user="$1" unit rc=0 refs=false
  local manager_active manager_saved manager_backup manager_pid manager_legacy_pid manager_saved_damaged manager_saved_primary
  service_setup_read_manager "$user" prepare || return 1
  unit=$(service_setup_read_unit "$user") || return 1
  service_setup_helper refs <<< "[$manager_active,$manager_saved,$manager_backup]" || rc=$?
  case "$rc" in 0) refs=true ;; 1) ;; *) return 1 ;; esac
  account_plan='' unit_plan='[]' restart_account=false
  if ! $refs && [ -z "$manager_legacy_pid" ] && ! service_setup_unit_uses_nave "$unit"; then return 0; fi
  if [ -z "$manager_pid" ] && ! service_setup_unit_uses_nave "$unit"; then
    rc=0; service_setup_helper foreign-refs <<< "[$manager_saved,$manager_backup]" || rc=$?
    case "$rc" in
      1) account_plan=$(service_setup_state | service_setup_helper plan '' '') || return 1; return 0 ;;
      0) ;;
      *) return 1 ;;
    esac
  fi
  service_setup_prepare_account "$user" && service_setup_external_commands "$user" || return 1
  account_plan=$(service_setup_state | service_setup_account_helper "$user" plan "$external_node" "$external_cli") || return 1
  if service_setup_unit_uses_nave "$unit"; then
    unit_plan=$(service_setup_helper unit-plan "$user" "$external_node" "$external_cli" <<< "$unit") || return 1
    [ "$unit_plan" != '[]' ] || { service_setup_error "$user の旧起動設定を確認してください。"; return 1; }
  fi
  if [ -n "$manager_legacy_pid" ] || [ "$unit_plan" != '[]' ] || [ "$(service_setup_read_field restart <<< "$account_plan")" = true ]; then
    restart_account=true
    if [ -n "$manager_pid" ] &&
       awk -F/ -v unit="pm2-$user.service" '$NF ~ /[.]service$/ && $NF != unit && $NF !~ /^user@[0-9]+[.]service$/ { found=1 } END { exit !found }' "/proc/$manager_pid/cgroup"; then
      service_setup_error "$user の PM2 は独自のサービス配下です。起動元を先に整理してください。"; return 1
    fi
  fi
}

service_setup_legacy_account_apply () {
  local user="$1" plan="$2" unit_changes="$3" restart="$4"
  local home rc=0 unit_active=false expected stopped_modules name
  local manager_active manager_saved manager_backup manager_pid manager_legacy_pid manager_saved_damaged manager_saved_primary
  local external_node external_cli external_path
  [ -n "$plan" ] || return 0
  home=$(service_setup_user_home "$user") || return 1
  service_setup_read_manager "$user" repair || return 1
  if ! $restart || [ -z "$manager_pid" ]; then
    if [ "$unit_changes" != '[]' ]; then
      service_setup_helper unit-apply <<< "$unit_changes" && systemctl daemon-reload || return 1
    fi
    service_setup_account_helper "$user" write "$home" saved <<< "$plan"
    return $?
  fi
  if systemctl is-active --quiet "pm2-$user.service"; then
    unit_active=true
    if [ "$(systemctl show --property=MainPID --value "pm2-$user.service")" != "$manager_pid" ]; then
      service_setup_error "$user の PM2 起動元を確認してください。"; return 1
    fi
  fi
  # Before stopping, persist the corrected active list so a failed restart
  # cannot lose the applications that were running. Do not delete registrations.
  service_setup_account_helper "$user" write "$home" active <<< "$plan" || return 1
  if (
    if $unit_active; then
      if ! systemctl stop "pm2-$user.service"; then
        rc=0; service_setup_daemon_pid "$user" >/dev/null || rc=$?
        case "$rc" in 0) service_setup_pm2_as_user "$user" kill || return 1 ;; 1) ;; *) return 1 ;; esac
      fi
    else
      service_setup_pm2_as_user "$user" kill || return 1
    fi
    rc=0; service_setup_daemon_pid "$user" >/dev/null || rc=$?
    [ "$rc" = 1 ] || { service_setup_error "$user の PM2 が停止していません。"; return 1; }
    if [ "$unit_changes" != '[]' ]; then
      service_setup_helper unit-apply <<< "$unit_changes" && systemctl daemon-reload || return 1
    fi
    if $unit_active; then systemctl start "pm2-$user.service" || return 1
    else service_setup_pm2_as_user "$user" resurrect || return 1; fi
    stopped_modules=$("$BOOTSTRAP_NODE_COMMAND" -e 'for (const name of JSON.parse(require("fs").readFileSync(0,"utf8")).stoppedModules) console.log(name)' <<< "$plan") || return 1
    while IFS= read -r name; do
      [ -z "$name" ] || service_setup_pm2_as_user "$user" stop "$name" || return 1
    done <<< "$stopped_modules"
    service_setup_read_manager "$user" repair && [ -z "$manager_legacy_pid" ] || return 1
    expected=$(service_setup_read_field expected <<< "$plan") || return 1
    service_setup_helper verify <<< "{\"expected\":$expected,\"active\":$manager_active}"
  ); then
    # Restore each normalized saved list independently after resurrection.
    service_setup_account_helper "$user" write "$home" saved <<< "$plan"
  else
    # Preserve current corrected definitions, including saved-only apps, on failure.
    # This is not a rollback to the old Nave PM2.
    service_setup_account_helper "$user" write "$home" recover <<< "$plan" || return 1
    return 1
  fi
}

# The caller owns the lifecycle lock. Full prepares these plans before stopping
# Chinachu, then applies the same plans after its runtime is ready.
service_setup_legacy_prepare_locked () {
  local target="${1:-}" user account_plan unit_plan restart_account external_node external_cli external_path
  for user in root "$SERVICE_SETUP_LOCAL_USER"; do
    [ -z "$target" ] || [ "$target" = "$user" ] || continue
    service_setup_legacy_account_plan "$user" || {
      service_setup_error "$user PM2 の修復準備に失敗しました。"; return 1; }
    plans[$user]="$account_plan" units[$user]="$unit_plan" restarts[$user]="$restart_account"
    if [ -n "$account_plan" ] && $restart_account; then
      printf '%s PM2 の再起動対象: %s\n' "$user" "$(service_setup_read_field expected <<< "$account_plan")"
    fi
  done
}

service_setup_legacy_apply_locked () {
  local target="${1:-}" user rc=0 remaining=false
  if [ "${restarts[root]:-false}" = true ] || [ "${restarts[$SERVICE_SETUP_LOCAL_USER]:-false}" = true ]; then
    service_setup_guard_activity || return 1
  fi
  for user in root "$SERVICE_SETUP_LOCAL_USER"; do
    [ -z "$target" ] || [ "$target" = "$user" ] || continue
    service_setup_legacy_account_apply "$user" "${plans[$user]:-}" "${units[$user]:-[]}" "${restarts[$user]:-false}" || {
      service_setup_error "$user PM2 の参照修復に失敗しました。旧PM2は撤去していません。"; return 1; }
  done
  # No shared Nave PM2 files may be removed while either account refers to them.
  for user in "$SERVICE_SETUP_LOCAL_USER" root; do
    rc=0; service_setup_account_legacy_needed "$user" repair || rc=$?
    if [ "$rc" != 1 ]; then
      if [ -z "$target" ] || [ "$target" = "$user" ]; then
        service_setup_error "$user PM2 の旧参照を解消できませんでした。旧PM2は撤去していません。"; return 1
      fi
      remaining=true
    fi
  done
  if $remaining; then
    printf '選択した PM2 の修復が完了しました。他方の PM2 のため旧PM2ファイルはまだ撤去しません。\n'
  else
    service_setup_cleanup_pm2 || return 1
    installer_success '旧PM2の参照修復・撤去が完了しました。'
  fi
}

service_setup_legacy_repair_locked () {
  local target="${1:-}" approved="${2:-}"
  local -A plans units restarts
  if [ "$approved" != approved ]; then
    confirm_installer_action '旧PM2の参照を修復して撤去しますか？ 旧依存のあるPM2は他サービスを含め再起動します。' y || return 2
  fi
  service_setup_legacy_prepare_locked "$target" && service_setup_legacy_apply_locked "$target"
}

service_setup_repair_selected_locked () {
  local user="$1" rc=0 other other_rc=0
  service_setup_account_legacy_needed "$user" prepare || rc=$?
  case "$rc" in
    0) service_setup_legacy_repair_locked "$user"; return $? ;;
    1) ;;
    *) return 1 ;;
  esac
  if service_setup_legacy_files; then
    other=root; [ "$user" != root ] || other="$SERVICE_SETUP_LOCAL_USER"
    service_setup_account_legacy_needed "$other" repair || other_rc=$?
    # Files alone can be cleaned now. Unrelated legacy dependencies must not
    # block normal configuration of an already independent manager.
    if [ "$other_rc" = 1 ]; then service_setup_legacy_repair_locked "$user"; return $?; fi
  fi
  return 0
}

service_setup_remove_stale_other () {
  local selected="$1" other=root manager_user
  local manager_active manager_saved manager_backup manager_pid manager_legacy_pid manager_saved_damaged manager_saved_primary
  [ "$selected" != root ] || other="$SERVICE_SETUP_LOCAL_USER"
  service_setup_read_manager "$other" repair || return 1
  if [ -n "$(service_setup_chinachu_names <<< "$manager_active")" ]; then
    service_setup_error '別のPM2にChinachuが登録されています。'; return 1
  fi
  if [ -n "$manager_pid" ] || [ "$manager_saved_primary" != true ]; then
    # An empty running manager or backup-only remnants are not an existing
    # registration; do not allow them to resurrect a second Chinachu later.
    if [ -n "$(service_setup_chinachu_names <<< "$manager_saved")$(service_setup_chinachu_names <<< "$manager_backup")" ]; then
      manager_user="$other"
      service_setup_remove_saved_chinachu || return 1
    fi
  elif [ -n "$(service_setup_chinachu_names <<< "$manager_saved")" ]; then
    service_setup_error '別のPM2に保存済みのChinachu登録があります。'; return 1
  fi
}

service_setup_legacy_repair () (
  local manager_prefix='' manager_user='' manager_active='[]' manager_saved='[]' online_names='' installer_lock rc=0 scope="${1^^}"
  [ "$(stat -c %u -- "$CHINACHU_DIR")" = "$(id -u "$UPGRADE_USER")" ] || return 1
  installer_lifecycle_lock || return 1
  service_setup_legacy_needed prepare || rc=$?
  if [ "$rc" = 1 ]; then printf '旧PM2の修復対象はありません。\n'; return 0; fi
  [ "$rc" = 0 ] || return 1
  service_setup_legacy_repair_locked || rc=$?
  [ "$rc" != 2 ] || return 0
  [ "$rc" = 0 ] || return 1
  # Registration is an independent operation, after all old references and
  # files have been removed. Keep an existing management account.
  service_setup_select_manager prepare "$scope" inspect || return 1
  if [ -n "$manager_user" ]; then
    service_setup_configure_locked "$manager_prefix"
  elif [ -n "$scope" ] || confirm_installer_action 'Chinachu をPM2へ登録しますか？' y; then
    service_setup_configure_locked "$scope"
  fi
)

service_setup_remove () (
  local manager_prefix='' manager_user='' manager_active='[]' manager_saved='[]' manager_backup='[]' online_names=''
  local manager_pid manager_legacy_pid manager_saved_damaged installer_lock rc=0
  [ "$(stat -c %u -- "$CHINACHU_DIR")" = "$(id -u "$UPGRADE_USER")" ] || return 1
  installer_lifecycle_lock && service_setup_choose_manager remove "${1^^}" &&
    service_setup_read_manager "$manager_user" cleanup || return 1
  service_setup_unregister || rc=$?
  [ "$rc" != 2 ] || return 0
  [ "$rc" = 0 ] || return 1
  service_setup_read_manager "$manager_user" cleanup &&
    [ -z "$(service_setup_chinachu_names <<< "$manager_active")$(service_setup_chinachu_names <<< "$manager_saved")$(service_setup_chinachu_names <<< "$manager_backup")" ] || return 1
  installer_success 'Chinachu の PM2 登録の解除・整理が完了しました。'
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
      1|setup|configure) service_setup_configure "$scope" && service_setup_show_status ;;
      5|repair) service_setup_legacy_repair "$scope" && service_setup_show_status ;;
      2|status) service_setup_show_status ;;
      3|cleanup) service_setup_remove "$scope" && service_setup_show_status ;;
      4|logrotate)
        case "${scope,,}" in local) service_setup_logrotate "$SERVICE_SETUP_LOCAL_USER" ;; root) service_setup_logrotate root ;; "") service_setup_logrotate ;; *) return 1 ;; esac && service_setup_show_status ;;
      local) service_setup_show_account "$SERVICE_SETUP_LOCAL_USER" Local ;;
      0) return 0 ;;
      *) service_setup_error "PM2 の項目は configure、status、cleanup、logrotate、repair [local|root] を指定してください。" ;;
    esac
    return $?
  fi
  printf '\nChinachu PM2 サービス管理\n'
  while true; do
    service_setup_show_status
    printf '\n1) PM2 設定（Local / Root）\n2) 状態確認\n3) Chinachu の PM2 登録解除・整理\n4) ログローテーション（任意）\n5) 旧PM2環境の修復（thorn.34～44）\n0) 戻る\n'
    read -r -p '> ' choice || return 0
    case "$choice" in
      1) service_setup_configure || installer_warning "設定は完了していません。" ;;
      5) service_setup_legacy_repair || installer_warning "旧PM2環境の修復は完了していません。" ;;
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

# Returns 1 while recording or shortly before, and 2 when that cannot be told.
service_setup_guard_activity () {
  "$BOOTSTRAP_NODE_COMMAND" -e '
    const fs = require("fs"), now = Date.now(), guard = Number(process.argv[1]) * 1000;
    const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
    const arrays = ["recording", "recorded", "reserves", "reserves2"].map(name => {
      const file = "data/" + name + ".json";
      try {
        const rows = read(file);
        if (!Array.isArray(rows)) throw new Error("JSON 配列が必要です");
        return rows;
      } catch (error) {
        fs.writeSync(2, "録画・予約の状態を確認できませんでした。" + file + " : " + error.message.split("\n")[0] + "\n");
        process.exit(2);
      }
    });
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
