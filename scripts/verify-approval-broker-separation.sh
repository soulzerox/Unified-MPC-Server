#!/usr/bin/env bash
set -euo pipefail

# Operator-run separation check for an installed separate-uid approval broker
# (#19 / #1308). Run as root on the host that runs the service. It verifies the
# installed ownership and modes, that the unit is active, that the chosen caller
# account can connect to the broker socket, that a non-member account is refused
# at connect, and that the caller cannot read or write the broker data directory
# or write the managed environment file.
#
# It does not run a live `decide`: that needs the operator secret and the
# broker's desktop dialog, and remains an interactive operator gesture. Tests
# override the paths and put fake commands first on PATH.

broker_user="${UNIFIED_MPC_BROKER_USER:-unified-mpc-broker}"
broker_group="${UNIFIED_MPC_BROKER_GROUP:-unified-mpc-approval}"
socket_dir="${UNIFIED_MPC_BROKER_SOCKET_DIR:-/run/unified-mpc-approval}"
data_dir="${UNIFIED_MPC_BROKER_DATA_DIR:-/var/lib/unified-mpc-approval}"
env_file="${UNIFIED_MPC_BROKER_ENV_FILE:-/etc/unified-mpc/approval-broker.env}"
caller_user="${UNIFIED_MPC_BROKER_CALLER_USER:-${SUDO_USER:-}}"
nonmember_user="${UNIFIED_MPC_BROKER_NONMEMBER_USER:-nobody}"
node_bin="${UNIFIED_MPC_BROKER_NODE_BIN:-/usr/bin/node}"
runuser_bin="${UNIFIED_MPC_RUNUSER_BIN:-runuser}"
systemctl_bin="${UNIFIED_MPC_SYSTEMCTL_BIN:-systemctl}"
id_bin="${UNIFIED_MPC_ID_BIN:-id}"
getent_bin="${UNIFIED_MPC_GETENT_BIN:-getent}"

fail() {
  local code="$1"
  shift
  printf '%s\n' "$*" >&2
  exit "$code"
}

validate_name() {
  local label="$1" value="$2"
  if [[ -z "$value" || ! "$value" =~ ^[a-z_][a-z0-9_-]*$ ]]; then
    fail 2 "CONFIG_INVALID: $label is not a valid Linux user or group name: $value"
  fi
}

validate_mutable_path() {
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
  local part prefix=""
  local -a parts
  IFS='/' read -r -a parts <<<"$value"
  for part in "${parts[@]}"; do
    [[ -z "$part" ]] && continue
    if [[ "$part" == "." || "$part" == ".." ]]; then
      fail 2 "CONFIG_INVALID: $label must not contain '.' or '..' components: $value"
    fi
    prefix="$prefix/$part"
    if [[ -L "$prefix" ]]; then
      fail 2 "CONFIG_INVALID: $label traverses a symlink: $prefix"
    fi
  done
}

check_owned_path() {
  local label="$1" path="$2" kind="$3" want_uid="$4" want_gid="$5" want_mode="$6"
  if [[ "$kind" == "dir" ]]; then
    [[ -d "$path" ]] || fail 4 "INSTALL_STATE_INVALID: $label does not exist: $path"
  elif [[ "$kind" == "file" ]]; then
    [[ -f "$path" ]] || fail 4 "INSTALL_STATE_INVALID: $label does not exist: $path"
  else
    [[ -S "$path" ]] || fail 4 "INSTALL_STATE_INVALID: $label is not a socket: $path"
  fi
  local uid gid mode
  uid="$(stat -c %u -- "$path" 2>/dev/null)" || fail 4 "INSTALL_STATE_INVALID: could not stat $label: $path"
  gid="$(stat -c %g -- "$path" 2>/dev/null)" || fail 4 "INSTALL_STATE_INVALID: could not stat $label: $path"
  mode="$(stat -c %a -- "$path" 2>/dev/null)" || fail 4 "INSTALL_STATE_INVALID: could not stat $label: $path"
  if [[ "$uid" != "$want_uid" ]]; then
    fail 4 "INSTALL_STATE_INVALID: $label is owned by uid $uid, expected $want_uid: $path"
  fi
  if [[ "$gid" != "$want_gid" ]]; then
    fail 4 "INSTALL_STATE_INVALID: $label is owned by gid $gid, expected $want_gid: $path"
  fi
  if [[ "$mode" != "$want_mode" ]]; then
    fail 4 "INSTALL_STATE_INVALID: $label must be mode $want_mode, found $mode: $path"
  fi
}

if [[ "$("$id_bin" -u)" != "0" ]]; then
  fail 2 "ROOT_REQUIRED: run this helper as root, so it can verify installed ownership and run the caller and non-member probes"
fi

if [[ -z "$caller_user" ]]; then
  fail 2 "CONFIG_INVALID: set UNIFIED_MPC_BROKER_CALLER_USER to the non-broker account that runs the agent runtime, or run via sudo"
fi

validate_name "broker user" "$broker_user"
validate_name "broker group" "$broker_group"
validate_name "caller user" "$caller_user"
validate_name "nonmember user" "$nonmember_user"
validate_mutable_path "socket directory" "$socket_dir"
validate_mutable_path "data directory" "$data_dir"
validate_mutable_path "environment file" "$env_file"

if [[ ! -x "$node_bin" ]]; then
  fail 2 "CONFIG_INVALID: Node binary is missing or not executable: $node_bin"
fi
for bin in "$runuser_bin" "$systemctl_bin" "$getent_bin"; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    fail 2 "CONFIG_INVALID: required command is unavailable: $bin"
  fi
done

broker_uid="$("$id_bin" -u "$broker_user" 2>/dev/null)" || fail 3 "ACCOUNT_MISSING: broker user $broker_user does not exist; install the broker first"
[[ "$broker_uid" =~ ^[0-9]+$ ]] || fail 3 "ACCOUNT_MISSING: broker user $broker_user has no usable numeric uid"
if [[ "$broker_uid" == "0" ]]; then
  fail 2 "CONFIG_INVALID: broker user $broker_user must be a non-root account"
fi
group_line="$("$getent_bin" group "$broker_group" 2>/dev/null)" || fail 3 "ACCOUNT_MISSING: caller group $broker_group does not exist; install the broker first"
IFS=: read -r _ _ broker_gid _ <<<"$group_line"
[[ "$broker_gid" =~ ^[0-9]+$ ]] || fail 3 "ACCOUNT_MISSING: caller group $broker_group has no usable numeric gid"
caller_uid="$("$id_bin" -u "$caller_user" 2>/dev/null)" || fail 3 "ACCOUNT_MISSING: caller user $caller_user does not exist"
[[ "$caller_uid" =~ ^[0-9]+$ ]] || fail 3 "ACCOUNT_MISSING: caller user $caller_user has no usable numeric uid"
nonmember_uid="$("$id_bin" -u "$nonmember_user" 2>/dev/null)" || fail 3 "ACCOUNT_MISSING: nonmember user $nonmember_user does not exist"
[[ "$nonmember_uid" =~ ^[0-9]+$ ]] || fail 3 "ACCOUNT_MISSING: nonmember user $nonmember_user has no usable numeric uid"

if [[ "$caller_uid" == "0" || "$caller_uid" == "$broker_uid" ]]; then
  fail 2 "CONFIG_INVALID: caller user $caller_user must be a non-root account different from broker user $broker_user"
fi
if [[ "$nonmember_uid" == "0" || "$nonmember_uid" == "$broker_uid" || "$nonmember_uid" == "$caller_uid" ]]; then
  fail 2 "CONFIG_INVALID: nonmember user $nonmember_user must be a distinct non-root account, not the broker or caller user"
fi

caller_groups="$("$id_bin" -nG "$caller_user")"
if [[ " $caller_groups " != *" $broker_group "* ]]; then
  fail 2 "CONFIG_INVALID: caller user $caller_user is not a member of caller group $broker_group"
fi
nonmember_groups="$("$id_bin" -nG "$nonmember_user")"
if [[ " $nonmember_groups " == *" $broker_group "* ]]; then
  fail 2 "CONFIG_INVALID: nonmember user $nonmember_user is a member of caller group $broker_group; choose another account"
fi

check_owned_path "broker data directory" "$data_dir" dir "$broker_uid" "$broker_gid" "700"
check_owned_path "broker socket directory" "$socket_dir" dir "$broker_uid" "$broker_gid" "750"
check_owned_path "managed environment file" "$env_file" file "0" "$broker_gid" "640"

service_state="$("$systemctl_bin" is-active unified-mpc-approval-broker.service 2>/dev/null || true)"
if [[ "$service_state" != "active" ]]; then
  fail 4 "INSTALL_STATE_INVALID: unified-mpc-approval-broker.service is not active (state: ${service_state:-unknown})"
fi

socket_path="$socket_dir/approvals.sock"
if [[ -L "$socket_path" ]]; then
  fail 4 "INSTALL_STATE_INVALID: broker socket is a symlink: $socket_path"
fi
check_owned_path "broker socket" "$socket_path" socket "$broker_uid" "$broker_gid" "660"

if "$runuser_bin" -u "$caller_user" -- test -r "$data_dir" >/dev/null 2>&1; then
  fail 5 "SEPARATION_FAILED: caller $caller_user can read the broker data directory: $data_dir"
fi
if "$runuser_bin" -u "$caller_user" -- test -w "$data_dir" >/dev/null 2>&1; then
  fail 5 "SEPARATION_FAILED: caller $caller_user can write the broker data directory: $data_dir"
fi
if "$runuser_bin" -u "$caller_user" -- test -w "$env_file" >/dev/null 2>&1; then
  fail 5 "SEPARATION_FAILED: caller $caller_user can write the managed environment file: $env_file"
fi
writable="$("$runuser_bin" -u "$caller_user" -- find "$data_dir" -writable -print -quit 2>/dev/null || true)"
if [[ -n "$writable" ]]; then
  fail 5 "SEPARATION_FAILED: caller $caller_user can write a broker data path: $writable"
fi
probe="$data_dir/.separation-write-probe"
if "$runuser_bin" -u "$caller_user" -- touch -- "$probe" >/dev/null 2>&1; then
  rm -f -- "$probe"
  fail 5 "SEPARATION_FAILED: caller $caller_user created a file in the broker data directory: $data_dir"
fi

connect_script='const net=require("node:net");const socket=net.connect(process.argv[1]);const timer=setTimeout(()=>{console.error("ETIMEDOUT");process.exit(2);},5000);socket.on("connect",()=>{clearTimeout(timer);socket.end();process.exit(0);});socket.on("error",(error)=>{clearTimeout(timer);console.error(error.code||error.message);process.exit(1);});'
if ! "$runuser_bin" -u "$caller_user" -- "$node_bin" -e "$connect_script" "$socket_path" >/dev/null 2>&1; then
  fail 5 "SEPARATION_FAILED: caller $caller_user could not connect to the broker socket: $socket_path"
fi
set +e
nonmember_out="$("$runuser_bin" -u "$nonmember_user" -- "$node_bin" -e "$connect_script" "$socket_path" 2>&1)"
nonmember_rc=$?
set -e
if [[ "$nonmember_rc" -eq 0 ]]; then
  fail 5 "SEPARATION_FAILED: non-member user $nonmember_user connected to the broker socket: $socket_path"
fi
if [[ "$nonmember_out" != *EACCES* && "$nonmember_out" != *EPERM* ]]; then
  fail 5 "SEPARATION_FAILED: non-member connection was refused without a permission error: ${nonmember_out:-no output}"
fi

printf 'ok broker data directory %s is private to %s\n' "$data_dir" "$broker_user"
printf 'ok managed environment file %s is not writable by %s\n' "$env_file" "$caller_user"
printf 'ok caller %s can connect to %s\n' "$caller_user" "$socket_path"
printf 'ok non-member %s is refused at connect\n' "$nonmember_user"
printf 'APPROVAL_BROKER_SEPARATION_VERIFIED\n'
