#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
subject="$repo_root/scripts/verify-approval-broker-separation.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

real_uid="$(id -u)"
real_gid="$(id -g)"
real_stat="$(command -v stat)"
# The fixture fakes the broker account, so its uid/gid must be non-root even when
# the suite runs as root (for example through sudo). Keep every account distinct.
fake_broker_uid="$real_uid"
[[ "$fake_broker_uid" == "0" ]] && fake_broker_uid=1000
fake_broker_gid="$real_gid"
[[ "$fake_broker_gid" == "0" ]] && fake_broker_gid=1000
fake_nonmember_uid=65534
[[ "$fake_nonmember_uid" == "$fake_broker_uid" ]] && fake_nonmember_uid=65533
fake_caller_uid=1001
while [[ "$fake_caller_uid" == "$fake_broker_uid" || "$fake_caller_uid" == "$fake_nonmember_uid" ]]; do
  fake_caller_uid=$((fake_caller_uid + 1))
done
# Values the fixture reports for a deliberately wrong owner, never the expected one.
fake_wrong_uid=$((fake_broker_uid + 1))
fake_wrong_gid=$((fake_broker_gid + 1))
fake_bin="$tmp/bin"
mkdir -p "$fake_bin"

cat > "$fake_bin/id" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'id %s\n' "$*" >> "$FAKE_COMMAND_LOG"
if [[ "${1:-}" == "-u" && -n "${2:-}" ]]; then
  case "$2" in
    "$FAKE_BROKER_USER") [[ -f "$FAKE_STATE_DIR/broker" ]] || exit 1; printf '%s\n' "$FAKE_BROKER_UID"; exit 0;;
    "$FAKE_CALLER_USER") [[ -f "$FAKE_STATE_DIR/caller" ]] || exit 1; printf '%s\n' "$FAKE_CALLER_UID"; exit 0;;
    "$FAKE_NONMEMBER_USER") [[ -f "$FAKE_STATE_DIR/nonmember" ]] || exit 1; printf '%s\n' "$FAKE_NONMEMBER_UID"; exit 0;;
    *) exit 1;;
  esac
fi
if [[ "${1:-}" == "-u" ]]; then
  printf '%s\n' "${FAKE_ROOT_UID:-0}"
  exit 0
fi
if [[ "${1:-}" == "-nG" && -n "${2:-}" ]]; then
  case "$2" in
    "$FAKE_CALLER_USER") printf '%s\n' "${FAKE_CALLER_GROUPS:-$FAKE_BROKER_GROUP}"; exit 0;;
    "$FAKE_NONMEMBER_USER") printf '%s\n' "${FAKE_NONMEMBER_GROUPS:-nogroup}"; exit 0;;
    *) exit 1;;
  esac
fi
exit 1
EOF

cat > "$fake_bin/getent" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'getent %s\n' "$*" >> "$FAKE_COMMAND_LOG"
if [[ "${1:-}" == "group" && "${2:-}" == "$FAKE_BROKER_GROUP" ]]; then
  [[ "${FAKE_GETENT_GROUP_FAIL:-0}" == "1" ]] && exit 2
  printf '%s:x:%s:\n' "$FAKE_BROKER_GROUP" "$FAKE_BROKER_GID"
  exit 0
fi
exit 2
EOF

cat > "$fake_bin/systemctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'systemctl %s\n' "$*" >> "$FAKE_COMMAND_LOG"
if [[ "${1:-}" == "is-active" && "${2:-}" == "unified-mpc-approval-broker.service" ]]; then
  state="${FAKE_SERVICE_STATE:-active}"
  printf '%s\n' "$state"
  [[ "$state" == "active" ]] && exit 0 || exit 3
fi
exit 1
EOF

cat > "$fake_bin/stat" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
# Tests cannot chown temp paths, so report the managed install as broker-owned.
# The environment file stays root-owned but broker-group. Explicit
# FAKE_STAT_UID_PATH/FAKE_STAT_GID_PATH overrides win so defect cases can
# report a wrong owner for any managed path.
fmt="${2:-}"
path="${4:-}"
if [[ "${1:-}" == "-c" && -n "${FAKE_STAT_UID_PATH:-}" && "$fmt" == "%u" && "$path" == "$FAKE_STAT_UID_PATH" ]]; then
  printf '%s\n' "$FAKE_STAT_UID_VALUE"
  exit 0
fi
if [[ "${1:-}" == "-c" && -n "${FAKE_STAT_GID_PATH:-}" && "$fmt" == "%g" && "$path" == "$FAKE_STAT_GID_PATH" ]]; then
  printf '%s\n' "$FAKE_STAT_GID_VALUE"
  exit 0
fi
if [[ "${1:-}" == "-c" && "$fmt" == "%u" ]]; then
  case "$path" in
    "$FAKE_ENV_FILE") printf '0\n'; exit 0;;
    "$FAKE_DATA_DIR"|"$FAKE_SOCKET_DIR"|"$FAKE_SOCKET_PATH") printf '%s\n' "$FAKE_BROKER_UID"; exit 0;;
  esac
fi
if [[ "${1:-}" == "-c" && "$fmt" == "%g" ]]; then
  case "$path" in
    "$FAKE_ENV_FILE"|"$FAKE_DATA_DIR"|"$FAKE_SOCKET_DIR"|"$FAKE_SOCKET_PATH") printf '%s\n' "$FAKE_BROKER_GID"; exit 0;;
  esac
fi
exec "$FAKE_REAL_STAT" "$@"
EOF

cat > "$fake_bin/runuser" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'runuser %s\n' "$*" >> "$FAKE_COMMAND_LOG"
user="$2"
shift 3
cmd="$1"
case "$cmd" in
  test)
    flag="$2"
    path="$3"
    if [[ "$flag" == "-r" && "$path" == "$FAKE_DATA_DIR" ]]; then exit "${FAKE_CALLER_READS_DATA:-1}"; fi
    if [[ "$flag" == "-w" && "$path" == "$FAKE_DATA_DIR" ]]; then exit "${FAKE_CALLER_WRITES_DATA:-1}"; fi
    if [[ "$flag" == "-w" && "$path" == "$FAKE_ENV_FILE" ]]; then exit "${FAKE_CALLER_WRITES_ENV:-1}"; fi
    exit 1;;
  find)
    printf '%s' "${FAKE_FIND_WRITABLE:-}"
    exit 0;;
  touch)
    if [[ "${FAKE_TOUCH_SUCCEEDS:-0}" == "1" ]]; then
      : > "$3"
      exit 0
    fi
    exit 1;;
  *)
    if [[ "$cmd" == */node-bin ]]; then
      if [[ "$user" == "$FAKE_CALLER_USER" ]]; then exit "${FAKE_CALLER_CONNECT_EXIT:-0}"; fi
      if [[ "$user" == "$FAKE_NONMEMBER_USER" ]]; then
        printf '%s\n' "${FAKE_NONMEMBER_CONNECT_OUTPUT:-EACCES}" >&2
        exit "${FAKE_NONMEMBER_CONNECT_EXIT:-1}"
      fi
    fi
    exit 1;;
esac
exit 1
EOF
chmod +x "$fake_bin"/*

scenario=""
setup_scenario() {
  local name="$1"
  scenario="$tmp/$name"
  mkdir -p "$scenario/state" "$scenario/etc" "$scenario/run/unified-mpc-approval" "$scenario/var/lib/unified-mpc-approval"
  : > "$scenario/log"
  touch "$scenario/state/broker" "$scenario/state/caller" "$scenario/state/nonmember"
  chmod 0750 "$scenario/run/unified-mpc-approval"
  chmod 0700 "$scenario/var/lib/unified-mpc-approval"
  cat > "$scenario/etc/approval-broker.env" <<EOF
UNIFIED_MPC_DATA_PATH=$scenario/var/lib/unified-mpc-approval
EOF
  chmod 0640 "$scenario/etc/approval-broker.env"
  node -e 'const net=require("node:net");const s=net.createServer();s.listen(process.argv[1],()=>process.exit(0));' "$scenario/run/unified-mpc-approval/approvals.sock"
  chmod 0660 "$scenario/run/unified-mpc-approval/approvals.sock"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$scenario/node-bin"
  chmod +x "$scenario/node-bin"
}

verify_env() {
  # Clear SUDO_USER so the missing-caller-variable case behaves the same when
  # the suite itself is run through sudo.
  SUDO_USER= \
  PATH="$fake_bin:$PATH" \
  FAKE_COMMAND_LOG="$scenario/log" \
  FAKE_STATE_DIR="$scenario/state" \
  FAKE_REAL_STAT="$real_stat" \
  FAKE_ROOT_UID="${FAKE_ROOT_UID:-0}" \
  FAKE_BROKER_USER="${FAKE_BROKER_USER:-unified-mpc-broker}" \
  FAKE_BROKER_UID="${FAKE_BROKER_UID:-$fake_broker_uid}" \
  FAKE_BROKER_GID="${FAKE_BROKER_GID:-$fake_broker_gid}" \
  FAKE_BROKER_GROUP=unified-mpc-approval \
  FAKE_CALLER_USER="${FAKE_CALLER_USER:-broker-caller}" \
  FAKE_CALLER_UID="${FAKE_CALLER_UID:-$fake_caller_uid}" \
  FAKE_NONMEMBER_USER="${FAKE_NONMEMBER_USER:-nobody}" \
  FAKE_NONMEMBER_UID="${FAKE_NONMEMBER_UID:-$fake_nonmember_uid}" \
  FAKE_CALLER_GROUPS="${FAKE_CALLER_GROUPS:-unified-mpc-approval}" \
  FAKE_NONMEMBER_GROUPS="${FAKE_NONMEMBER_GROUPS:-nogroup}" \
  FAKE_DATA_DIR="$scenario/var/lib/unified-mpc-approval" \
  FAKE_SOCKET_DIR="$scenario/run/unified-mpc-approval" \
  FAKE_SOCKET_PATH="$scenario/run/unified-mpc-approval/approvals.sock" \
  FAKE_ENV_FILE="$scenario/etc/approval-broker.env" \
  FAKE_SERVICE_STATE="${FAKE_SERVICE_STATE:-active}" \
  FAKE_CALLER_READS_DATA="${FAKE_CALLER_READS_DATA:-1}" \
  FAKE_CALLER_WRITES_DATA="${FAKE_CALLER_WRITES_DATA:-1}" \
  FAKE_CALLER_WRITES_ENV="${FAKE_CALLER_WRITES_ENV:-1}" \
  FAKE_FIND_WRITABLE="${FAKE_FIND_WRITABLE:-}" \
  FAKE_TOUCH_SUCCEEDS="${FAKE_TOUCH_SUCCEEDS:-0}" \
  FAKE_CALLER_CONNECT_EXIT="${FAKE_CALLER_CONNECT_EXIT:-0}" \
  FAKE_NONMEMBER_CONNECT_EXIT="${FAKE_NONMEMBER_CONNECT_EXIT:-1}" \
  FAKE_NONMEMBER_CONNECT_OUTPUT="${FAKE_NONMEMBER_CONNECT_OUTPUT:-EACCES}" \
  UNIFIED_MPC_BROKER_USER=unified-mpc-broker \
  UNIFIED_MPC_BROKER_GROUP=unified-mpc-approval \
  UNIFIED_MPC_BROKER_CALLER_USER="${CALLER_USER-broker-caller}" \
  UNIFIED_MPC_BROKER_NONMEMBER_USER="${NONMEMBER_USER-nobody}" \
  UNIFIED_MPC_BROKER_SOCKET_DIR="${UNIFIED_MPC_BROKER_SOCKET_DIR:-$scenario/run/unified-mpc-approval}" \
  UNIFIED_MPC_BROKER_DATA_DIR="${UNIFIED_MPC_BROKER_DATA_DIR:-$scenario/var/lib/unified-mpc-approval}" \
  UNIFIED_MPC_BROKER_ENV_FILE="${UNIFIED_MPC_BROKER_ENV_FILE:-$scenario/etc/approval-broker.env}" \
  UNIFIED_MPC_BROKER_NODE_BIN="$scenario/node-bin" \
  UNIFIED_MPC_SYSTEMCTL_BIN="$fake_bin/systemctl" \
  UNIFIED_MPC_RUNUSER_BIN="$fake_bin/runuser" \
  UNIFIED_MPC_ID_BIN="$fake_bin/id" \
  UNIFIED_MPC_GETENT_BIN="$fake_bin/getent" \
  "$@"
}

# 1. Happy path: installed layout passes every separation check.
setup_scenario "verified"
out="$(verify_env bash "$subject")"
grep -Fq 'ok broker data directory' <<<"$out"
grep -Fq 'ok managed environment file' <<<"$out"
grep -Fq 'ok caller broker-caller can connect' <<<"$out"
grep -Fq 'ok non-member nobody is refused at connect' <<<"$out"
grep -Fxq 'APPROVAL_BROKER_SEPARATION_VERIFIED' <<<"$out"
log="$(cat "$scenario/log")"
grep -Fq "runuser -u broker-caller -- test -r $scenario/var/lib/unified-mpc-approval" <<<"$log"
grep -Fq "runuser -u broker-caller -- test -w $scenario/var/lib/unified-mpc-approval" <<<"$log"
grep -Fq "runuser -u broker-caller -- test -w $scenario/etc/approval-broker.env" <<<"$log"
grep -Fq "runuser -u broker-caller -- find $scenario/var/lib/unified-mpc-approval -writable -print -quit" <<<"$log"
grep -Fq "runuser -u broker-caller -- touch -- $scenario/var/lib/unified-mpc-approval/.separation-write-probe" <<<"$log"
grep -Fq 'runuser -u broker-caller -- ' <<<"$log"
grep -Fq 'runuser -u nobody -- ' <<<"$log"
grep -Fq 'systemctl is-active unified-mpc-approval-broker.service' "$scenario/log"

# 2. A non-root caller is refused before inspecting the install.
setup_scenario "non-root"
set +e
out="$(FAKE_ROOT_UID=1000 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'ROOT_REQUIRED' <<<"$out"
! grep -Fq 'runuser' "$scenario/log"

# 3. A missing caller account variable is refused.
setup_scenario "missing-caller-var"
set +e
out="$(CALLER_USER= verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'CONFIG_INVALID: set UNIFIED_MPC_BROKER_CALLER_USER' <<<"$out"

# 4. Missing broker, caller, group or nonmember accounts are refused.
setup_scenario "missing-broker"
rm -f "$scenario/state/broker"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 3 ]]
grep -Fq 'ACCOUNT_MISSING: broker user unified-mpc-broker does not exist' <<<"$out"

setup_scenario "missing-broker-group"
set +e
out="$(FAKE_GETENT_GROUP_FAIL=1 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 3 ]]
grep -Fq 'ACCOUNT_MISSING: caller group unified-mpc-approval does not exist' <<<"$out"

setup_scenario "missing-caller"
rm -f "$scenario/state/caller"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 3 ]]
grep -Fq 'ACCOUNT_MISSING: caller user broker-caller does not exist' <<<"$out"

setup_scenario "missing-nonmember"
rm -f "$scenario/state/nonmember"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 3 ]]
grep -Fq 'ACCOUNT_MISSING: nonmember user nobody does not exist' <<<"$out"

# 5. Root, broker-as-caller and nonmember=same-account callers are refused.
setup_scenario "root-caller"
set +e
out="$(FAKE_CALLER_UID=0 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'caller user broker-caller must be a non-root account different from broker user' <<<"$out"

setup_scenario "broker-is-root"
set +e
out="$(FAKE_BROKER_UID=0 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'CONFIG_INVALID: broker user unified-mpc-broker must be a non-root account' <<<"$out"

setup_scenario "caller-is-broker"
set +e
out="$(FAKE_CALLER_UID="$fake_broker_uid" verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'caller user broker-caller must be a non-root account different from broker user' <<<"$out"

setup_scenario "nonmember-is-caller"
set +e
out="$(FAKE_NONMEMBER_UID="$fake_caller_uid" verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'nonmember user nobody must be a distinct non-root account, not the broker or caller user' <<<"$out"

# 6. Caller group membership must be present, and nonmember must not be a member.
setup_scenario "caller-not-in-group"
set +e
out="$(FAKE_CALLER_GROUPS=users verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'caller user broker-caller is not a member of caller group unified-mpc-approval' <<<"$out"

setup_scenario "nonmember-in-group"
set +e
out="$(FAKE_NONMEMBER_GROUPS=unified-mpc-approval verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'nonmember user nobody is a member of caller group unified-mpc-approval' <<<"$out"

# 7. Relative paths and symlinked paths are refused before inspecting state.
setup_scenario "relative-data-dir"
set +e
out="$(UNIFIED_MPC_BROKER_DATA_DIR=var/lib/unified-mpc-approval verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'CONFIG_INVALID: data directory must be an absolute path' <<<"$out"

setup_scenario "symlinked-data-dir"
rmdir "$scenario/var/lib/unified-mpc-approval"
mkdir -p "$scenario/elsewhere"
ln -s "$scenario/elsewhere" "$scenario/var/lib/unified-mpc-approval"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'CONFIG_INVALID: data directory traverses a symlink' <<<"$out"

# 8. Installed layout defects are refused: directory/file modes and missing paths.
setup_scenario "bad-data-mode"
chmod 0755 "$scenario/var/lib/unified-mpc-approval"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'broker data directory must be mode 700' <<<"$out"

setup_scenario "bad-socket-dir-mode"
chmod 0700 "$scenario/run/unified-mpc-approval"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'broker socket directory must be mode 750' <<<"$out"

setup_scenario "bad-env-mode"
chmod 0644 "$scenario/etc/approval-broker.env"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'managed environment file must be mode 640' <<<"$out"

setup_scenario "missing-data-dir"
rm -rf "$scenario/var/lib/unified-mpc-approval"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq "INSTALL_STATE_INVALID: broker data directory does not exist: $scenario/var/lib/unified-mpc-approval" <<<"$out"

setup_scenario "missing-env-file"
rm -f "$scenario/etc/approval-broker.env"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq "INSTALL_STATE_INVALID: managed environment file does not exist: $scenario/etc/approval-broker.env" <<<"$out"

setup_scenario "wrong-data-uid"
set +e
out="$(FAKE_STAT_UID_PATH="$scenario/var/lib/unified-mpc-approval" FAKE_STAT_UID_VALUE="$fake_wrong_uid" verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq "INSTALL_STATE_INVALID: broker data directory is owned by uid $fake_wrong_uid, expected $fake_broker_uid" <<<"$out"

setup_scenario "wrong-data-gid"
set +e
out="$(FAKE_STAT_GID_PATH="$scenario/var/lib/unified-mpc-approval" FAKE_STAT_GID_VALUE="$fake_wrong_gid" verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq "INSTALL_STATE_INVALID: broker data directory is owned by gid $fake_wrong_gid, expected $fake_broker_gid" <<<"$out"

setup_scenario "bad-socket-mode"
chmod 0600 "$scenario/run/unified-mpc-approval/approvals.sock"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'broker socket must be mode 660' <<<"$out"

setup_scenario "missing-socket"
rm -f "$scenario/run/unified-mpc-approval/approvals.sock"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'broker socket is not a socket' <<<"$out"

setup_scenario "symlinked-socket"
node -e 'const net=require("node:net");const s=net.createServer();s.listen(process.argv[1],()=>process.exit(0));' "$scenario/real.sock"
chmod 0660 "$scenario/real.sock"
rm -f "$scenario/run/unified-mpc-approval/approvals.sock"
ln -s "$scenario/real.sock" "$scenario/run/unified-mpc-approval/approvals.sock"
set +e
out="$(verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'INSTALL_STATE_INVALID: broker socket is a symlink' <<<"$out"

setup_scenario "inactive-service"
set +e
out="$(FAKE_SERVICE_STATE=inactive verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'unified-mpc-approval-broker.service is not active' <<<"$out"

# 9. Caller isolation failures are refused: readable/writable data, writable env,
#    writable files, and a successful write probe (which is cleaned up).
setup_scenario "caller-reads-data"
set +e
out="$(FAKE_CALLER_READS_DATA=0 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 5 ]]
grep -Fq 'SEPARATION_FAILED: caller broker-caller can read the broker data directory' <<<"$out"

setup_scenario "caller-writes-data"
set +e
out="$(FAKE_CALLER_WRITES_DATA=0 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 5 ]]
grep -Fq 'SEPARATION_FAILED: caller broker-caller can write the broker data directory' <<<"$out"

setup_scenario "caller-writes-env"
set +e
out="$(FAKE_CALLER_WRITES_ENV=0 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 5 ]]
grep -Fq 'SEPARATION_FAILED: caller broker-caller can write the managed environment file' <<<"$out"

setup_scenario "caller-writable-path"
set +e
out="$(FAKE_FIND_WRITABLE="$tmp/unified-mpc.sqlite" verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 5 ]]
grep -Fq "SEPARATION_FAILED: caller broker-caller can write a broker data path: $tmp/unified-mpc.sqlite" <<<"$out"

setup_scenario "caller-write-probe-succeeds"
set +e
out="$(FAKE_TOUCH_SUCCEEDS=1 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 5 ]]
grep -Fq 'SEPARATION_FAILED: caller broker-caller created a file in the broker data directory' <<<"$out"
[[ ! -e "$scenario/var/lib/unified-mpc-approval/.separation-write-probe" ]]

# 10. Socket admission failures: caller refused, or non-member allowed/unexpected.
setup_scenario "caller-cannot-connect"
set +e
out="$(FAKE_CALLER_CONNECT_EXIT=1 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 5 ]]
grep -Fq 'SEPARATION_FAILED: caller broker-caller could not connect to the broker socket' <<<"$out"

setup_scenario "nonmember-connects"
set +e
out="$(FAKE_NONMEMBER_CONNECT_EXIT=0 verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 5 ]]
grep -Fq 'SEPARATION_FAILED: non-member user nobody connected to the broker socket' <<<"$out"

setup_scenario "nonmember-refused-without-eacces"
set +e
out="$(FAKE_NONMEMBER_CONNECT_OUTPUT=ECONNREFUSED verify_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 5 ]]
grep -Fq 'SEPARATION_FAILED: non-member connection was refused without a permission error: ECONNREFUSED' <<<"$out"

echo "verify-approval-broker-separation regression: PASS"
