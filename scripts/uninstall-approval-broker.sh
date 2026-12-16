#!/usr/bin/env bash
set -euo pipefail

# Removes the separate-uid Linux approval broker install (#19 / #1308): stops
# and removes the systemd unit, removes the broker-owned socket/socket
# directory and data directory, and deletes the broker account and shared
# caller group when present.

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
}

validate_path "socket directory" "$socket_dir"
validate_path "socket path" "$socket_path"
validate_path "data directory" "$data_dir"
validate_path "config directory" "$config_dir"
validate_path "environment file" "$env_file"
validate_path "unit directory" "$unit_dir"

remove_file() {
  local target="$1" label="$2"
  if [[ -L "$target" ]]; then
    fail 2 "CONFIG_INVALID: refusing to remove symlink for $label: $target"
  fi
  if [[ -e "$target" && ! -f "$target" ]]; then
    fail 2 "CONFIG_INVALID: $label is not a regular file: $target"
  fi
  if [[ -e "$target" ]]; then
    rm -f -- "$target" || fail 4 "REMOVE_FAILED: could not remove $target"
  fi
}

remove_directory() {
  local target="$1" label="$2"
  if [[ -L "$target" ]]; then
    fail 2 "CONFIG_INVALID: refusing to remove symlink for $label: $target"
  fi
  if [[ -e "$target" && ! -d "$target" ]]; then
    fail 2 "CONFIG_INVALID: $label is not a directory: $target"
  fi
  if [[ -d "$target" ]]; then
    rm -rf -- "$target" || fail 4 "REMOVE_FAILED: could not remove $target"
  fi
}

if [[ -L "$unit_dir/$unit_name" ]]; then
  fail 2 "CONFIG_INVALID: refusing to remove symlink for unit: $unit_dir/$unit_name"
fi
if [[ -e "$unit_dir/$unit_name" && ! -f "$unit_dir/$unit_name" ]]; then
  fail 2 "CONFIG_INVALID: unit path is not a regular file: $unit_dir/$unit_name"
fi
if [[ -f "$unit_dir/$unit_name" ]]; then
  "$systemctl_bin" disable --now "$unit_name" >/dev/null 2>&1 || true
  rm -f -- "$unit_dir/$unit_name" || fail 4 "REMOVE_FAILED: could not remove $unit_dir/$unit_name"
  if ! "$systemctl_bin" daemon-reload; then
    fail 5 "REMOVE_FAILED: systemctl daemon-reload failed"
  fi
fi

if [[ -L "$socket_path" ]]; then
  fail 2 "CONFIG_INVALID: refusing to remove symlink for socket: $socket_path"
fi
if [[ -e "$socket_path" && -d "$socket_path" ]]; then
  fail 2 "CONFIG_INVALID: socket path is a directory: $socket_path"
fi
if [[ -e "$socket_path" || -S "$socket_path" ]]; then
  rm -f -- "$socket_path" || fail 4 "REMOVE_FAILED: could not remove $socket_path"
fi
remove_directory "$socket_dir" "socket directory"
remove_directory "$data_dir" "data directory"
remove_file "$env_file" "environment file"
if [[ -L "$config_dir" ]]; then
  fail 2 "CONFIG_INVALID: refusing to remove symlink for config directory: $config_dir"
fi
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
    fail 3 "ACCOUNT_REMOVE_FAILED: could not delete caller group $broker_group; remove caller members first"
  fi
fi

printf '%s\n' "APPROVAL_BROKER_REMOVED: service=$unit_name uid=$broker_user group=$broker_group"
