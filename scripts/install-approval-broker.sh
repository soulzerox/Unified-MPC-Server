#!/usr/bin/env bash
set -euo pipefail

# Installs the separate-uid Linux approval broker service (#19 / #1308).
#
# The broker runs under its own system user, owns its socket directory and data
# directory, and shares the socket with one caller group via kernel permissions
# (`--allow-caller-group`: directory 0750, socket 0660). Run as root; tests
# override the directories and put fake account/systemctl commands first on
# PATH.

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
broker_user="${UNIFIED_MPC_BROKER_USER:-unified-mpc-broker}"
broker_group="${UNIFIED_MPC_BROKER_GROUP:-unified-mpc-approval}"
socket_dir="${UNIFIED_MPC_BROKER_SOCKET_DIR:-/run/unified-mpc-approval}"
socket_path="$socket_dir/approvals.sock"
data_dir="${UNIFIED_MPC_BROKER_DATA_DIR:-/var/lib/unified-mpc-approval}"
config_dir="${UNIFIED_MPC_BROKER_CONFIG_DIR:-/etc/unified-mpc}"
env_file="${UNIFIED_MPC_BROKER_ENV_FILE:-$config_dir/approval-broker.env}"
unit_dir="${UNIFIED_MPC_BROKER_UNIT_DIR:-/etc/systemd/system}"
unit_name="unified-mpc-approval-broker.service"
unit_source="$script_dir/$unit_name"
node_bin="${UNIFIED_MPC_BROKER_NODE_BIN:-/usr/bin/node}"
runtime_root="${UNIFIED_MPC_BROKER_RUNTIME_ROOT:-/opt/unified-mpc/current}"
entrypoint="${UNIFIED_MPC_BROKER_ENTRYPOINT:-$runtime_root/apps/cli/dist/index.js}"
session_env_file="${UNIFIED_MPC_BROKER_SESSION_ENV_FILE:-}"
systemctl_bin="${UNIFIED_MPC_SYSTEMCTL_BIN:-systemctl}"

fail() {
  local code="$1"
  shift
  printf '%s\n' "$*" >&2
  exit "$code"
}

validate_name() {
  local label="$1" value="$2"
  if [[ ! "$value" =~ ^[a-z_][a-z0-9_-]*$ ]]; then
    fail 2 "CONFIG_INVALID: $label is not a valid Linux user/group name: $value"
  fi
}

validate_path() {
  local label="$1" value="$2"
  if [[ -z "$value" || "$value" != /* ]]; then
    fail 2 "CONFIG_INVALID: $label must be an absolute path: $value"
  fi
  if [[ ! "$value" =~ ^[A-Za-z0-9._/:@+-]+$ ]]; then
    fail 2 "CONFIG_INVALID: $label contains unsupported characters: $value"
  fi
  if [[ "$value" == "/" ]]; then
    fail 2 "CONFIG_INVALID: $label must not be the filesystem root"
  fi
  if [[ "$value" == */ ]]; then
    fail 2 "CONFIG_INVALID: $label must not have a trailing slash: $value"
  fi
  local part
  local -a parts
  IFS='/' read -r -a parts <<<"$value"
  for part in "${parts[@]}"; do
    if [[ "$part" == "." || "$part" == ".." ]]; then
      fail 2 "CONFIG_INVALID: $label must not contain '.' or '..' components: $value"
    fi
  done
}

# Paths this script creates, changes the mode/owner of, or removes must not
# resolve through a symlinked component, otherwise a root-run install would
# mutate a directory the operator did not name.
validate_mutable_path() {
  local label="$1" value="$2"
  validate_path "$label" "$value"
  local part prefix=""
  local -a parts
  IFS='/' read -r -a parts <<<"$value"
  for part in "${parts[@]}"; do
    [[ -z "$part" ]] && continue
    prefix="$prefix/$part"
    if [[ -L "$prefix" ]]; then
      fail 2 "CONFIG_INVALID: $label traverses a symlink: $prefix"
    fi
  done
}

validate_target_directory() {
  local label="$1" value="$2"
  if [[ -L "$value" ]]; then
    fail 2 "CONFIG_INVALID: $label is a symlink: $value"
  fi
  if [[ -e "$value" && ! -d "$value" ]]; then
    fail 2 "CONFIG_INVALID: $label exists and is not a directory: $value"
  fi
}

validate_name "broker user" "$broker_user"
validate_name "caller group" "$broker_group"
validate_mutable_path "socket directory" "$socket_dir"
validate_mutable_path "socket path" "$socket_path"
validate_mutable_path "data directory" "$data_dir"
validate_mutable_path "config directory" "$config_dir"
validate_mutable_path "environment file" "$env_file"
validate_mutable_path "unit directory" "$unit_dir"
validate_mutable_path "unit file" "$unit_dir/$unit_name"
validate_path "node binary" "$node_bin"
validate_path "runtime root" "$runtime_root"
validate_path "CLI entrypoint" "$entrypoint"
if [[ -n "$session_env_file" ]]; then
  validate_mutable_path "operator session environment file" "$session_env_file"
fi

# systemd RuntimeDirectory entries are always immediate children of /run.
# Only manage one when the socket directory is exactly /run/<name>; any other
# socket directory is created by this helper and must not make the unit create
# or remove an unrelated /run/<basename>.
runtime_directory_name=""
if [[ "$socket_dir" =~ ^/run/([A-Za-z0-9][A-Za-z0-9._-]*)$ ]]; then
  runtime_directory_name="${BASH_REMATCH[1]}"
fi

if [[ ! -f "$unit_source" || ! -r "$unit_source" ]]; then
  fail 2 "CONFIG_INVALID: approval broker unit template is unavailable: $unit_source"
fi
if [[ ! -x "$node_bin" ]]; then
  fail 2 "CONFIG_INVALID: Node binary is missing or not executable: $node_bin"
fi
if [[ ! -f "$entrypoint" || ! -r "$entrypoint" ]]; then
  fail 2 "CONFIG_INVALID: CLI entrypoint is missing or unreadable: $entrypoint"
fi

validate_target_directory "config directory" "$config_dir"
validate_target_directory "socket directory" "$socket_dir"
validate_target_directory "data directory" "$data_dir"
validate_target_directory "unit directory" "$unit_dir"
if [[ -e "$env_file" && ! -f "$env_file" ]]; then
  fail 2 "CONFIG_INVALID: environment file must be a regular file: $env_file"
fi
if [[ -e "$unit_dir/$unit_name" && ! -f "$unit_dir/$unit_name" ]]; then
  fail 2 "CONFIG_INVALID: existing unit path must be a regular file: $unit_dir/$unit_name"
fi
if [[ -e "$socket_path" && ! -S "$socket_path" ]]; then
  fail 2 "CONFIG_INVALID: socket path exists and is not a socket: $socket_path"
fi

session_env_allowed_key_pattern='^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|XDG_SESSION_TYPE|XDG_CURRENT_DESKTOP|LANG|LC_ALL|LC_CTYPE|LC_MESSAGES|TZ)$'
declare -a session_env_lines=()
if [[ -n "$session_env_file" ]]; then
  if [[ ! -f "$session_env_file" || ! -r "$session_env_file" ]]; then
    fail 2 "CONFIG_INVALID: operator session environment file is missing or unreadable: $session_env_file"
  fi
  declare -A session_env_seen=()
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "${line:0:1}" == '#' ]] && continue
    if [[ "$line" != *=* ]]; then
      fail 2 "CONFIG_INVALID: operator session environment line must be KEY=VALUE: $line"
    fi
    key="${line%%=*}"
    value="${line#*=}"
    if [[ ! "$key" =~ $session_env_allowed_key_pattern ]]; then
      fail 2 "CONFIG_INVALID: operator session environment key is not allowed: $key"
    fi
    if [[ -n "${session_env_seen[$key]:-}" ]]; then
      fail 2 "CONFIG_INVALID: operator session environment key is duplicated: $key"
    fi
    if [[ -z "$value" || ${#value} -gt 1024 || ! "$value" =~ ^[A-Za-z0-9._:/@+=,-]+$ ]]; then
      fail 2 "CONFIG_INVALID: operator session environment value for $key is empty, too long, or contains unsupported characters"
    fi
    session_env_seen[$key]=1
    session_env_lines+=("$key=$value")
  done < "$session_env_file"
  if [[ ${#session_env_lines[@]} -eq 0 ]]; then
    fail 2 "CONFIG_INVALID: operator session environment file contains no KEY=VALUE lines: $session_env_file"
  fi
fi

work_dir="$(mktemp -d)"
created_group=0
created_user=0
created_config_dir=0
created_unit_dir=0
created_socket_dir=0
created_data_dir=0
env_preexisting=0
env_written=0
unit_preexisting=0
unit_preexisting_enabled=0
unit_preexisting_active=0
unit_installed=0
install_succeeded=0

if [[ -f "$unit_dir/$unit_name" ]]; then
  unit_preexisting=1
  if "$systemctl_bin" is-enabled "$unit_name" >/dev/null 2>&1; then
    unit_preexisting_enabled=1
  fi
  if "$systemctl_bin" is-active "$unit_name" >/dev/null 2>&1; then
    unit_preexisting_active=1
  fi
fi

rollback_install() {
  local rc=$?
  trap - EXIT
  if [[ "$install_succeeded" -eq 0 ]]; then
    set +e
    local restore_preexisting_unit=0
    if [[ "$unit_installed" -eq 1 ]]; then
      if [[ "$unit_preexisting" -eq 1 && -f "$work_dir/unit.backup" ]]; then
        # Stop before restoring env/dirs, then revive the original unit at the
        # end so it cannot start against state this rollback is about to undo.
        "$systemctl_bin" stop "$unit_name" >/dev/null 2>&1 || true
        restore_preexisting_unit=1
      else
        "$systemctl_bin" disable --now "$unit_name" >/dev/null 2>&1 || true
        rm -f -- "$unit_dir/$unit_name"
        "$systemctl_bin" daemon-reload >/dev/null 2>&1 || true
      fi
    fi
    if [[ "$env_written" -eq 1 ]]; then
      if [[ "$env_preexisting" -eq 1 && -f "$work_dir/env.backup" ]]; then
        cp -- "$work_dir/env.backup" "$env_file"
      else
        rm -f -- "$env_file"
      fi
    fi
    if [[ "$created_config_dir" -eq 1 ]]; then rmdir -- "$config_dir" 2>/dev/null || true; fi
    if [[ "$created_unit_dir" -eq 1 ]]; then rmdir -- "$unit_dir" 2>/dev/null || true; fi
    if [[ "$created_socket_dir" -eq 1 ]]; then
      rm -f -- "$socket_path" 2>/dev/null || true
      rmdir -- "$socket_dir" 2>/dev/null || true
    fi
    if [[ "$created_data_dir" -eq 1 ]]; then rm -rf -- "$data_dir" 2>/dev/null || true; fi
    if [[ "$created_user" -eq 1 ]]; then userdel "$broker_user" >/dev/null 2>&1 || true; fi
    if [[ "$created_group" -eq 1 ]]; then groupdel "$broker_group" >/dev/null 2>&1 || true; fi
    if [[ "$restore_preexisting_unit" -eq 1 ]]; then
      cp -- "$work_dir/unit.backup" "$unit_dir/$unit_name"
      "$systemctl_bin" daemon-reload >/dev/null 2>&1 || true
      if [[ "$unit_preexisting_enabled" -eq 1 ]]; then
        "$systemctl_bin" enable "$unit_name" >/dev/null 2>&1 || true
      else
        "$systemctl_bin" disable "$unit_name" >/dev/null 2>&1 || true
      fi
      if [[ "$unit_preexisting_active" -eq 1 ]]; then
        "$systemctl_bin" restart "$unit_name" >/dev/null 2>&1 || true
      fi
    fi
  fi
  rm -rf -- "$work_dir" 2>/dev/null || true
  exit "$rc"
}
trap rollback_install EXIT

if ! getent group "$broker_group" >/dev/null 2>&1; then
  if ! groupadd --system "$broker_group"; then
    fail 3 "ACCOUNT_SETUP_FAILED: could not create caller group $broker_group"
  fi
  created_group=1
fi

if ! id -u "$broker_user" >/dev/null 2>&1; then
  if ! useradd --system --gid "$broker_group" --home-dir "$data_dir" --no-create-home --shell /usr/sbin/nologin "$broker_user"; then
    fail 3 "ACCOUNT_SETUP_FAILED: could not create broker user $broker_user"
  fi
  created_user=1
fi

if [[ ! -d "$data_dir" ]]; then
  if ! mkdir -p -- "$data_dir"; then
    fail 4 "DIRECTORY_SETUP_FAILED: could not create broker data directory $data_dir"
  fi
  created_data_dir=1
fi
if ! chmod 0700 -- "$data_dir" || ! chown "$broker_user:$broker_group" -- "$data_dir"; then
  fail 4 "DIRECTORY_SETUP_FAILED: could not restrict broker data directory $data_dir"
fi

if [[ ! -d "$socket_dir" ]]; then
  if ! mkdir -p -- "$socket_dir"; then
    fail 4 "DIRECTORY_SETUP_FAILED: could not create broker socket directory $socket_dir"
  fi
  created_socket_dir=1
fi
if ! chmod 0750 -- "$socket_dir" || ! chown "$broker_user:$broker_group" -- "$socket_dir"; then
  fail 4 "DIRECTORY_SETUP_FAILED: could not restrict broker socket directory $socket_dir"
fi

if [[ ! -d "$config_dir" ]]; then
  if ! mkdir -p -- "$config_dir"; then
    fail 4 "DIRECTORY_SETUP_FAILED: could not create broker config directory $config_dir"
  fi
  created_config_dir=1
fi
if ! chmod 0755 -- "$config_dir" || ! chown root:root -- "$config_dir"; then
  fail 4 "DIRECTORY_SETUP_FAILED: could not set ownership on broker config directory $config_dir"
fi

if [[ ! -d "$unit_dir" ]]; then
  if ! mkdir -p -- "$unit_dir"; then
    fail 4 "DIRECTORY_SETUP_FAILED: could not create systemd unit directory $unit_dir"
  fi
  created_unit_dir=1
fi

if [[ -f "$env_file" ]]; then
  env_preexisting=1
  cp -- "$env_file" "$work_dir/env.backup" || fail 4 "BACKUP_FAILED: could not back up existing $env_file"
fi
if [[ -f "$unit_dir/$unit_name" ]]; then
  cp -- "$unit_dir/$unit_name" "$work_dir/unit.backup" || fail 4 "BACKUP_FAILED: could not back up existing $unit_dir/$unit_name"
fi

{
  printf '# Installed by scripts/install-approval-broker.sh for %s.\n' "$unit_name"
  printf 'UNIFIED_MPC_DATA_PATH=%s\n' "$data_dir"
  if [[ ${#session_env_lines[@]} -gt 0 ]]; then
    printf '# Operator desktop session for the broker-owned secret prompt and decision dialog.\n'
    printf '%s\n' "${session_env_lines[@]}"
  fi
} > "$work_dir/approval-broker.env"
env_written=1
if ! install -m 0640 "$work_dir/approval-broker.env" "$env_file"; then
  fail 4 "CONFIG_WRITE_FAILED: could not install $env_file"
fi
if ! chown "root:$broker_group" -- "$env_file"; then
  fail 4 "CONFIG_WRITE_FAILED: could not chown $env_file"
fi

escape_sed_replacement() {
  printf '%s' "$1" | sed 's/[&|\\]/\\&/g'
}
node_esc="$(escape_sed_replacement "$node_bin")"
entrypoint_esc="$(escape_sed_replacement "$entrypoint")"
socket_dir_esc="$(escape_sed_replacement "$socket_dir")"
data_dir_esc="$(escape_sed_replacement "$data_dir")"
env_file_esc="$(escape_sed_replacement "$env_file")"
sed_args=(
  -e "s|/usr/bin/node|$node_esc|g"
  -e "s|/opt/unified-mpc/current/apps/cli/dist/index.js|$entrypoint_esc|g"
  -e "s|/run/unified-mpc-approval|$socket_dir_esc|g"
  -e "s|/var/lib/unified-mpc-approval|$data_dir_esc|g"
  -e "s|/etc/unified-mpc/approval-broker.env|$env_file_esc|g"
  -e "s|^User=.*|User=$broker_user|"
  -e "s|^Group=.*|Group=$broker_group|"
)
if [[ -n "$runtime_directory_name" ]]; then
  sed_args+=(-e "s|^RuntimeDirectory=.*|RuntimeDirectory=$runtime_directory_name|")
else
  sed_args+=(-e '/^RuntimeDirectory=/d' -e '/^RuntimeDirectoryMode=/d')
fi
sed "${sed_args[@]}" "$unit_source" > "$work_dir/$unit_name"
unit_installed=1
if ! install -m 0644 "$work_dir/$unit_name" "$unit_dir/$unit_name"; then
  fail 4 "UNIT_INSTALL_FAILED: could not install $unit_dir/$unit_name"
fi
if ! chown root:root -- "$unit_dir/$unit_name"; then
  fail 4 "UNIT_INSTALL_FAILED: could not chown $unit_dir/$unit_name"
fi

if ! "$systemctl_bin" daemon-reload; then
  fail 5 "SERVICE_START_FAILED: systemctl daemon-reload failed"
fi
# enable + restart handles both a fresh install and a preexisting active unit;
# `enable --now` alone would leave an old process running against the old unit.
if ! "$systemctl_bin" enable "$unit_name"; then
  fail 5 "SERVICE_START_FAILED: could not enable $unit_name"
fi
if ! "$systemctl_bin" restart "$unit_name"; then
  fail 5 "SERVICE_START_FAILED: could not start $unit_name"
fi
# Type=simple reports active before the broker has bound its socket, so wait
# for the socket before declaring READY. A cold Node start can take tens of
# seconds, so keep a 90-second budget.
for _ in $(seq 1 90); do
  [[ -S "$socket_path" ]] && break
  sleep 1
done
if [[ ! -S "$socket_path" ]]; then
  fail 5 "SERVICE_START_FAILED: $socket_path was not created within 90s"
fi
if ! "$systemctl_bin" is-enabled "$unit_name" >/dev/null; then
  fail 5 "SERVICE_START_FAILED: $unit_name is not enabled"
fi
if ! "$systemctl_bin" is-active "$unit_name" >/dev/null; then
  fail 5 "SERVICE_START_FAILED: $unit_name is not active"
fi

install_succeeded=1
printf '%s\n' "APPROVAL_BROKER_READY: service=$unit_name uid=$broker_user group=$broker_group socket=$socket_path"
printf '%s\n' "Add caller users to the shared group with: usermod -aG $broker_group <caller-user>"
