#!/usr/bin/env bash
set -euo pipefail

# Enrolls (or rotates) the operator secret in the separate-uid approval broker's
# data directory (#19 / #1308).
#
# The broker reads `approvals.operator_credential.v1` from its own
# `UNIFIED_MPC_DATA_PATH`, which is `0700` and owned by the broker uid, so the
# operator cannot run `approvals enroll` as themselves and have the broker see
# it. This helper runs the installed CLI as the broker uid instead, with the
# caller's terminal attached for the hidden secret prompts. Run as root; tests
# override the paths and put fake `id`/`runuser` commands first on PATH.

broker_user="${UNIFIED_MPC_BROKER_USER:-unified-mpc-broker}"
data_dir="${UNIFIED_MPC_BROKER_DATA_DIR:-/var/lib/unified-mpc-approval}"
node_bin="${UNIFIED_MPC_BROKER_NODE_BIN:-/usr/bin/node}"
runtime_root="${UNIFIED_MPC_BROKER_RUNTIME_ROOT:-/opt/unified-mpc/current}"
entrypoint="${UNIFIED_MPC_BROKER_ENTRYPOINT:-$runtime_root/apps/cli/dist/index.js}"
runuser_bin="${UNIFIED_MPC_RUNUSER_BIN:-runuser}"
id_bin="${UNIFIED_MPC_ID_BIN:-id}"
env_bin="${UNIFIED_MPC_ENV_BIN:-/usr/bin/env}"

fail() {
  local code="$1"
  shift
  printf '%s\n' "$*" >&2
  exit "$code"
}

validate_name() {
  local label="$1" value="$2"
  if [[ ! "$value" =~ ^[a-z_][a-z0-9_-]*$ ]]; then
    fail 2 "CONFIG_INVALID: $label is not a valid Linux user name: $value"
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
  if [[ "$value" == "/" || "$value" == */ ]]; then
    fail 2 "CONFIG_INVALID: $label must be a named absolute path: $value"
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

# The data directory is read and written as the broker uid, so a root-run helper
# must not follow a symlink an operator did not name. Components are checked
# rather than only the final path, matching the install helper. Read-only
# runtime paths use validate_path instead, so a symlinked runtime root the
# install helper accepted, such as `current -> releases/<id>`, still enrolls.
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

if [[ "$("$id_bin" -u)" != "0" ]]; then
  fail 2 "ROOT_REQUIRED: run this helper as root, so the enrollment writes the broker-owned data directory"
fi

validate_name "broker user" "$broker_user"
validate_mutable_path "data directory" "$data_dir"
validate_path "node binary" "$node_bin"
validate_path "runtime root" "$runtime_root"
validate_path "CLI entrypoint" "$entrypoint"
if [[ ! "$runuser_bin" =~ ^[A-Za-z0-9._/:@+-]+$ ]]; then
  fail 2 "CONFIG_INVALID: runuser binary contains unsupported characters: $runuser_bin"
fi

if ! broker_uid="$("$id_bin" -u "$broker_user" 2>/dev/null)"; then
  fail 3 "ACCOUNT_MISSING: broker user $broker_user does not exist; install the broker first"
fi
if [[ ! "$broker_uid" =~ ^[0-9]+$ ]]; then
  fail 3 "ACCOUNT_MISSING: broker user $broker_user has no usable numeric uid"
fi

if [[ ! -d "$data_dir" ]]; then
  fail 4 "DATA_DIR_INVALID: broker data directory does not exist: $data_dir"
fi
if [[ "$(stat -c %u -- "$data_dir")" != "$broker_uid" ]]; then
  fail 4 "DATA_DIR_INVALID: broker data directory is not owned by $broker_user: $data_dir"
fi
if [[ "$(stat -c %a -- "$data_dir")" != "700" ]]; then
  fail 4 "DATA_DIR_INVALID: broker data directory must be mode 0700, found $(stat -c %a -- "$data_dir"): $data_dir"
fi

if [[ ! -x "$node_bin" ]]; then
  fail 2 "CONFIG_INVALID: Node binary is missing or not executable: $node_bin"
fi
if [[ ! -f "$entrypoint" || ! -r "$entrypoint" ]]; then
  fail 2 "CONFIG_INVALID: CLI entrypoint is missing or unreadable: $entrypoint"
fi
if ! command -v "$runuser_bin" >/dev/null 2>&1; then
  fail 2 "CONFIG_INVALID: runuser binary is unavailable: $runuser_bin"
fi

# `exec` keeps the caller's terminal for the hidden secret prompts and makes the
# CLI's exit code this helper's exit code, so a refused or failed enrollment is
# never reported as success.
exec "$runuser_bin" -u "$broker_user" -- "$env_bin" \
  "UNIFIED_MPC_DATA_PATH=$data_dir" NODE_ENV=production \
  "$node_bin" "$entrypoint" approvals enroll
