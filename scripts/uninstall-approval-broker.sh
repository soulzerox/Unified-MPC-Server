#!/usr/bin/env bash
set -euo pipefail

# Removes the separate-uid Linux approval broker install (#19 / #1308): stops
# and removes the systemd unit, removes the broker-owned socket/socket
# directory and data directory, and deletes the broker account and shared
# caller group when present. Every target is validated before anything is
# removed so a refusal cannot leave a partially removed install.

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
systemctl_bin="${UNIFIED_MPC_SYSTEMCTL_BIN:-systemctl}"

fail() {
  local code="$1"
  shift
  printf '%s\n' "$*" >&2
  exit "$code"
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

# Refuse to remove through a symlinked component: check every existing prefix
# of the configured path before any destructive command runs.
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

validate_mutable_path "socket directory" "$socket_dir"
validate_mutable_path "socket path" "$socket_path"
validate_mutable_path "data directory" "$data_dir"
validate_mutable_path "config directory" "$config_dir"
validate_mutable_path "environment file" "$env_file"
validate_mutable_path "unit directory" "$unit_dir"
validate_mutable_path "unit file" "$unit_dir/$unit_name"

# Preflight every target's type before touching anything.
if [[ -e "$unit_dir/$unit_name" && ! -f "$unit_dir/$unit_name" ]]; then
  fail 2 "CONFIG_INVALID: unit path is not a regular file: $unit_dir/$unit_name"
fi
if [[ ( -e "$socket_path" || -L "$socket_path" ) && ! -S "$socket_path" ]]; then
  fail 2 "CONFIG_INVALID: socket path is not a socket: $socket_path"
fi
if [[ -e "$env_file" && ! -f "$env_file" ]]; then
  fail 2 "CONFIG_INVALID: environment file is not a regular file: $env_file"
fi
if [[ -e "$socket_dir" && ! -d "$socket_dir" ]]; then
  fail 2 "CONFIG_INVALID: socket directory is not a directory: $socket_dir"
fi
if [[ -e "$data_dir" && ! -d "$data_dir" ]]; then
  fail 2 "CONFIG_INVALID: data directory is not a directory: $data_dir"
fi
if [[ -e "$config_dir" && ! -d "$config_dir" ]]; then
  fail 2 "CONFIG_INVALID: config directory is not a directory: $config_dir"
fi

remove_file() {
  local target="$1"
  if [[ -e "$target" ]]; then
    rm -f -- "$target" || fail 4 "REMOVE_FAILED: could not remove $target"
  fi
}

remove_directory() {
  local target="$1"
  if [[ -d "$target" ]]; then
    rm -rf -- "$target" || fail 4 "REMOVE_FAILED: could not remove $target"
  fi
}

if [[ -f "$unit_dir/$unit_name" ]]; then
  if ! "$systemctl_bin" disable --now "$unit_name"; then
    fail 5 "REMOVE_FAILED: could not stop/disable $unit_name; nothing removed"
  fi
  remove_file "$unit_dir/$unit_name"
  if ! "$systemctl_bin" daemon-reload; then
    fail 5 "REMOVE_FAILED: systemctl daemon-reload failed"
  fi
elif "$systemctl_bin" is-active "$unit_name" >/dev/null 2>&1; then
  fail 5 "REMOVE_FAILED: $unit_name is active but its unit file is missing; stop it first"
fi

if [[ -e "$socket_path" || -S "$socket_path" ]]; then
  remove_file "$socket_path"
fi
remove_directory "$socket_dir"
remove_directory "$data_dir"
remove_file "$env_file"
if [[ -d "$config_dir" ]]; then
  rmdir -- "$config_dir" 2>/dev/null || true
fi

if id -u "$broker_user" >/dev/null 2>&1; then
  if ! userdel "$broker_user"; then
    fail 3 "ACCOUNT_REMOVE_FAILED: could not delete broker user $broker_user"
  fi
fi
if getent group "$broker_group" >/dev/null 2>&1; then
  if ! groupdel "$broker_group"; then
    fail 3 "ACCOUNT_REMOVE_FAILED: could not delete caller group $broker_group"
  fi
fi

printf '%s\n' "APPROVAL_BROKER_REMOVED: service=$unit_name uid=$broker_user group=$broker_group"
