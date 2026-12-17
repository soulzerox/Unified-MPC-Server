#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
install_subject="$repo_root/scripts/install-approval-broker.sh"
uninstall_subject="$repo_root/scripts/uninstall-approval-broker.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fake_bin="$tmp/bin"
mkdir -p "$fake_bin"

cat > "$fake_bin/getent" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'getent %s\n' "$*" >> "$FAKE_COMMAND_LOG"
if [[ "${1:-}" == "group" && "${2:-}" == "unified-mpc-approval" && -f "$FAKE_STATE_DIR/group" ]]; then
  printf 'unified-mpc-approval:x:999:\n'
  exit 0
fi
exit 2
EOF

cat > "$fake_bin/id" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'id %s\n' "$*" >> "$FAKE_COMMAND_LOG"
if [[ "${1:-}" == "-u" && -n "${2:-}" ]]; then
  [[ -f "$FAKE_STATE_DIR/user" ]] && exit 0
  exit 1
fi
exit 0
EOF

cat > "$fake_bin/groupadd" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'groupadd %s\n' "$*" >> "$FAKE_COMMAND_LOG"
[[ "${FAKE_FAIL:-}" == "groupadd" ]] && exit 1
touch "$FAKE_STATE_DIR/group"
EOF

cat > "$fake_bin/useradd" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'useradd %s\n' "$*" >> "$FAKE_COMMAND_LOG"
[[ "${FAKE_FAIL:-}" == "useradd" ]] && exit 1
touch "$FAKE_STATE_DIR/user"
EOF

cat > "$fake_bin/userdel" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'userdel %s\n' "$*" >> "$FAKE_COMMAND_LOG"
[[ "${FAKE_FAIL:-}" == "userdel" ]] && exit 1
rm -f "$FAKE_STATE_DIR/user"
EOF

cat > "$fake_bin/groupdel" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'groupdel %s\n' "$*" >> "$FAKE_COMMAND_LOG"
[[ "${FAKE_FAIL:-}" == "groupdel" ]] && exit 1
rm -f "$FAKE_STATE_DIR/group"
EOF

cat > "$fake_bin/chown" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'chown %s\n' "$*" >> "$FAKE_COMMAND_LOG"
[[ "${FAKE_FAIL:-}" == "chown" ]] && exit 1
exit 0
EOF

cat > "$fake_bin/systemctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'systemctl %s\n' "$*" >> "$FAKE_COMMAND_LOG"
start_service() {
  if [[ "${FAKE_SYSTEMCTL_FAIL:-}" == "active" ]]; then
    if [[ "${FAKE_SYSTEMCTL_FAIL_ONCE:-0}" == "1" && ! -f "$FAKE_STATE_DIR/failed-once" ]]; then
      touch "$FAKE_STATE_DIR/failed-once"
      rm -f "$FAKE_STATE_DIR/active"
      return 1
    fi
    if [[ "${FAKE_SYSTEMCTL_FAIL_ONCE:-0}" != "1" ]]; then
      rm -f "$FAKE_STATE_DIR/active"
      return 1
    fi
  fi
  touch "$FAKE_STATE_DIR/active"
  if [[ -n "${FAKE_SOCKET_PATH:-}" && "${FAKE_SYSTEMCTL_FAIL:-}" != "socket" ]]; then
    node -e 'const net=require("node:net");const s=net.createServer();s.listen(process.argv[1],()=>process.exit(0));' "$FAKE_SOCKET_PATH" >/dev/null 2>&1 || true
  fi
}
case "${1:-}" in
  daemon-reload) exit 0;;
  enable)
    [[ "${FAKE_SYSTEMCTL_FAIL:-}" == "enable" ]] && exit 1
    touch "$FAKE_STATE_DIR/enabled"
    if [[ "${2:-}" == "--now" ]]; then start_service || exit 1; fi
    exit 0;;
  disable)
    [[ "${FAKE_SYSTEMCTL_FAIL:-}" == "disable" ]] && exit 1
    rm -f "$FAKE_STATE_DIR/enabled"
    if [[ "${2:-}" == "--now" ]]; then rm -f "$FAKE_STATE_DIR/active"; fi
    exit 0;;
  restart)
    start_service || exit 1
    exit 0;;
  stop)
    rm -f "$FAKE_STATE_DIR/active"
    exit 0;;
  is-enabled)
    if [[ -f "$FAKE_STATE_DIR/enabled" ]]; then printf 'enabled\n'; exit 0; fi
    printf 'disabled\n'
    exit 1;;
  is-active)
    if [[ -f "$FAKE_STATE_DIR/active" ]]; then printf 'active\n'; exit 0; fi
    printf 'inactive\n'
    exit 1;;
esac
exit 0
EOF
chmod +x "$fake_bin"/*

scenario=""
setup_scenario() {
  local name="$1"
  scenario="$tmp/$name"
  mkdir -p "$scenario/state" "$scenario/runtime/apps/cli/dist"
  : > "$scenario/log"
  printf '// fixture entrypoint\n' > "$scenario/runtime/apps/cli/dist/index.js"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$scenario/node-bin"
  chmod +x "$scenario/node-bin"
}

make_socket() {
  node -e 'const net=require("node:net");const s=net.createServer();s.listen(process.argv[1],()=>process.exit(0));' "$1"
}

broker_env() {
  PATH="$fake_bin:$PATH" \
  FAKE_COMMAND_LOG="$scenario/log" \
  FAKE_STATE_DIR="$scenario/state" \
  FAKE_SOCKET_PATH="$scenario/run/unified-mpc-approval/approvals.sock" \
  FAKE_FAIL="${FAKE_FAIL:-}" \
  FAKE_SYSTEMCTL_FAIL="${FAKE_SYSTEMCTL_FAIL:-}" \
  FAKE_SYSTEMCTL_FAIL_ONCE="${FAKE_SYSTEMCTL_FAIL_ONCE:-0}" \
  UNIFIED_MPC_BROKER_SOCKET_DIR="${UNIFIED_MPC_BROKER_SOCKET_DIR:-$scenario/run/unified-mpc-approval}" \
  UNIFIED_MPC_BROKER_DATA_DIR="${UNIFIED_MPC_BROKER_DATA_DIR:-$scenario/var/lib/unified-mpc-approval}" \
  UNIFIED_MPC_BROKER_CONFIG_DIR="${UNIFIED_MPC_BROKER_CONFIG_DIR:-$scenario/etc/unified-mpc}" \
  UNIFIED_MPC_BROKER_ENV_FILE="${UNIFIED_MPC_BROKER_ENV_FILE:-$scenario/etc/unified-mpc/approval-broker.env}" \
  UNIFIED_MPC_BROKER_UNIT_DIR="${UNIFIED_MPC_BROKER_UNIT_DIR:-$scenario/etc/systemd/system}" \
  UNIFIED_MPC_BROKER_NODE_BIN="${UNIFIED_MPC_BROKER_NODE_BIN:-$scenario/node-bin}" \
  UNIFIED_MPC_BROKER_RUNTIME_ROOT="${UNIFIED_MPC_BROKER_RUNTIME_ROOT:-$scenario/runtime}" \
  "$@"
}

# 1. Fresh install: accounts, directories, modes, unit, config and service.
setup_scenario "install"
out="$(broker_env bash "$install_subject")"
grep -Fq 'APPROVAL_BROKER_READY' <<<"$out"
grep -Fq 'groupadd --system unified-mpc-approval' "$scenario/log"
grep -Fq "useradd --system --gid unified-mpc-approval --home-dir $scenario/var/lib/unified-mpc-approval --no-create-home --shell /usr/sbin/nologin unified-mpc-broker" "$scenario/log"
grep -Fq "chown unified-mpc-broker:unified-mpc-approval -- $scenario/var/lib/unified-mpc-approval" "$scenario/log"
grep -Fq "chown unified-mpc-broker:unified-mpc-approval -- $scenario/run/unified-mpc-approval" "$scenario/log"
grep -Fq "chown root:unified-mpc-approval -- $scenario/etc/unified-mpc/approval-broker.env" "$scenario/log"
grep -Fq "chown root:root -- $scenario/etc/systemd/system/unified-mpc-approval-broker.service" "$scenario/log"
grep -Fq 'systemctl daemon-reload' "$scenario/log"
grep -Fxq 'systemctl enable unified-mpc-approval-broker.service' "$scenario/log"
grep -Fxq 'systemctl restart unified-mpc-approval-broker.service' "$scenario/log"
grep -Fq 'systemctl is-enabled unified-mpc-approval-broker.service' "$scenario/log"
grep -Fq 'systemctl is-active unified-mpc-approval-broker.service' "$scenario/log"
! grep -Fq 'systemctl enable --now' "$scenario/log"
[[ -S "$scenario/run/unified-mpc-approval/approvals.sock" ]]
[[ -f "$scenario/state/group" && -f "$scenario/state/user" ]]
[[ "$(stat -c %a "$scenario/run/unified-mpc-approval")" == "750" ]]
[[ "$(stat -c %a "$scenario/var/lib/unified-mpc-approval")" == "700" ]]
[[ "$(stat -c %a "$scenario/etc/unified-mpc/approval-broker.env")" == "640" ]]
[[ "$(stat -c %a "$scenario/etc/systemd/system/unified-mpc-approval-broker.service")" == "644" ]]
grep -Fq "UNIFIED_MPC_DATA_PATH=$scenario/var/lib/unified-mpc-approval" "$scenario/etc/unified-mpc/approval-broker.env"
unit="$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
grep -Fq 'User=unified-mpc-broker' "$unit"
grep -Fq 'Group=unified-mpc-approval' "$unit"
! grep -Fq 'RuntimeDirectory=' "$unit"
! grep -Fq 'RuntimeDirectoryMode=' "$unit"
grep -Fq "ExecStart=$scenario/node-bin $scenario/runtime/apps/cli/dist/index.js approvals broker --socket $scenario/run/unified-mpc-approval/approvals.sock --allow-caller-group" "$unit"
grep -Fq "ReadWritePaths=$scenario/run/unified-mpc-approval $scenario/var/lib/unified-mpc-approval" "$unit"
grep -Fq 'BindReadOnlyPaths=-/tmp/.X11-unix' "$unit"

# 2. Uninstall removes socket, store data, config, unit and accounts, and is idempotent.
mkdir -p "$scenario/var/lib/unified-mpc-approval/state"
touch "$scenario/var/lib/unified-mpc-approval/state/approvals.sqlite"
: > "$scenario/log"
out="$(broker_env bash "$uninstall_subject")"
grep -Fq 'APPROVAL_BROKER_REMOVED' <<<"$out"
grep -Fq 'systemctl disable --now unified-mpc-approval-broker.service' "$scenario/log"
grep -Fq 'systemctl daemon-reload' "$scenario/log"
grep -Fq 'userdel unified-mpc-broker' "$scenario/log"
grep -Fq 'groupdel unified-mpc-approval' "$scenario/log"
[[ ! -e "$scenario/run/unified-mpc-approval" ]]
[[ ! -e "$scenario/var/lib/unified-mpc-approval" ]]
[[ ! -e "$scenario/etc/unified-mpc/approval-broker.env" ]]
[[ ! -e "$scenario/etc/unified-mpc" ]]
[[ ! -e "$scenario/etc/systemd/system/unified-mpc-approval-broker.service" ]]
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]
: > "$scenario/log"
broker_env bash "$uninstall_subject" >/dev/null
! grep -Eq 'systemctl (disable|daemon-reload|stop|restart|enable)' "$scenario/log"
! grep -Fq 'userdel' "$scenario/log"
! grep -Fq 'groupdel' "$scenario/log"

# 2b. Uninstall refuses a regular file at the socket path before removing anything.
setup_scenario "uninstall-nonsocket-socket-path"
mkdir -p "$scenario/run/unified-mpc-approval" "$scenario/var/lib/unified-mpc-approval" "$scenario/etc/unified-mpc" "$scenario/etc/systemd/system"
printf 'not a socket\n' > "$scenario/run/unified-mpc-approval/approvals.sock"
printf 'unit\n' > "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
set +e
out="$(broker_env bash "$uninstall_subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq "CONFIG_INVALID: socket path is not a socket: $scenario/run/unified-mpc-approval/approvals.sock" <<<"$out"
[[ "$(cat "$scenario/run/unified-mpc-approval/approvals.sock")" == "not a socket" ]]
[[ -d "$scenario/var/lib/unified-mpc-approval" ]]
[[ -f "$scenario/etc/systemd/system/unified-mpc-approval-broker.service" ]]
! grep -Fq 'systemctl' "$scenario/log"

# 3. A service that fails to become active rolls back everything this install created.
setup_scenario "rollback-active"
set +e
rollback_out="$(FAKE_SYSTEMCTL_FAIL=active broker_env bash "$install_subject" 2>&1)"
rollback_rc=$?
set -e
[[ "$rollback_rc" -eq 5 ]]
grep -Fq 'SERVICE_START_FAILED' <<<"$rollback_out"
grep -Fq 'systemctl disable --now unified-mpc-approval-broker.service' "$scenario/log"
grep -Fq 'userdel unified-mpc-broker' "$scenario/log"
grep -Fq 'groupdel unified-mpc-approval' "$scenario/log"
[[ ! -e "$scenario/run/unified-mpc-approval" ]]
[[ ! -e "$scenario/var/lib/unified-mpc-approval" ]]
[[ ! -e "$scenario/etc/unified-mpc/approval-broker.env" ]]
[[ ! -e "$scenario/etc/systemd/system/unified-mpc-approval-broker.service" ]]
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]

# 4. A failed broker account creation rolls back the newly created caller group.
setup_scenario "rollback-useradd"
set +e
rollback_out="$(FAKE_FAIL=useradd broker_env bash "$install_subject" 2>&1)"
rollback_rc=$?
set -e
[[ "$rollback_rc" -eq 3 ]]
grep -Fq 'ACCOUNT_SETUP_FAILED' <<<"$rollback_out"
grep -Fq 'groupdel unified-mpc-approval' "$scenario/log"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]
[[ ! -e "$scenario/run/unified-mpc-approval" ]]
[[ ! -e "$scenario/var/lib/unified-mpc-approval" ]]
[[ ! -e "$scenario/etc/systemd/system/unified-mpc-approval-broker.service" ]]

# 5. Existing state is not adopted through symlinks.
setup_scenario "symlink"
mkdir -p "$scenario/run"
ln -s "$scenario/run/elsewhere" "$scenario/run/unified-mpc-approval"
set +e
symlink_out="$(broker_env bash "$install_subject" 2>&1)"
symlink_rc=$?
set -e
[[ "$symlink_rc" -eq 2 ]]
grep -Fq 'traverses a symlink' <<<"$symlink_out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]
[[ -L "$scenario/run/unified-mpc-approval" ]]

# 6. A path with '.'/'..' components is refused before any account is created.
setup_scenario "dotdot"
set +e
dotdot_out="$(UNIFIED_MPC_BROKER_DATA_DIR="$scenario/var/lib/../etc" broker_env bash "$install_subject" 2>&1)"
dotdot_rc=$?
set -e
[[ "$dotdot_rc" -eq 2 ]]
grep -Fq "must not contain '.' or '..' components" <<<"$dotdot_out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]

# 7. Re-install over an already enabled and active unit restarts it instead of
# leaving the old process running.
setup_scenario "existing-active"
mkdir -p "$scenario/etc/systemd/system"
printf 'old unit\n' > "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
touch "$scenario/state/enabled" "$scenario/state/active"
out="$(broker_env bash "$install_subject")"
grep -Fq 'APPROVAL_BROKER_READY' <<<"$out"
grep -Fxq 'systemctl restart unified-mpc-approval-broker.service' "$scenario/log"
! grep -Fq 'systemctl enable --now' "$scenario/log"

# 8. A failed install over a preexisting disabled unit restores it and leaves it
# disabled, so a wants symlink from the failed attempt is not left behind.
setup_scenario "rollback-existing-disabled"
mkdir -p "$scenario/etc/systemd/system"
printf 'old unit\n' > "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
set +e
rollback_out="$(FAKE_SYSTEMCTL_FAIL=active broker_env bash "$install_subject" 2>&1)"
rollback_rc=$?
set -e
[[ "$rollback_rc" -eq 5 ]]
grep -Fxq 'systemctl disable unified-mpc-approval-broker.service' "$scenario/log"
[[ ! -e "$scenario/state/enabled" ]]
[[ "$(cat "$scenario/etc/systemd/system/unified-mpc-approval-broker.service")" == "old unit" ]]

# 9. A failed install over a preexisting enabled unit restores the enabled state.
setup_scenario "rollback-existing-enabled"
mkdir -p "$scenario/etc/systemd/system"
printf 'old unit\n' > "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
touch "$scenario/state/enabled"
set +e
rollback_out="$(FAKE_SYSTEMCTL_FAIL=active broker_env bash "$install_subject" 2>&1)"
rollback_rc=$?
set -e
[[ "$rollback_rc" -eq 5 ]]
grep -Fxq 'systemctl enable unified-mpc-approval-broker.service' "$scenario/log"
[[ -e "$scenario/state/enabled" ]]
[[ "$(cat "$scenario/etc/systemd/system/unified-mpc-approval-broker.service")" == "old unit" ]]

# 10. Uninstall refuses a symlinked target before removing anything.
setup_scenario "uninstall-symlink-parent"
mkdir -p "$scenario/run/unified-mpc-approval" "$scenario/etc/systemd/system"
make_socket "$scenario/run/unified-mpc-approval/approvals.sock"
printf 'unit\n' > "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
ln -s "$scenario/elsewhere" "$scenario/etc/unified-mpc"
set +e
unlink_out="$(broker_env bash "$uninstall_subject" 2>&1)"
unlink_rc=$?
set -e
[[ "$unlink_rc" -eq 2 ]]
grep -Fq 'traverses a symlink' <<<"$unlink_out"
[[ -e "$scenario/run/unified-mpc-approval/approvals.sock" ]]
[[ -f "$scenario/etc/systemd/system/unified-mpc-approval-broker.service" ]]
! grep -Fq 'systemctl' "$scenario/log"

# 11. Install refuses a symlinked unit file before creating any account.
setup_scenario "symlink-unit-file"
mkdir -p "$scenario/etc/systemd/system" "$scenario/elsewhere"
printf 'target\n' > "$scenario/elsewhere/target.service"
ln -s "$scenario/elsewhere/target.service" "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
set +e
install_link_out="$(broker_env bash "$install_subject" 2>&1)"
install_link_rc=$?
set -e
[[ "$install_link_rc" -eq 2 ]]
grep -Fq 'traverses a symlink' <<<"$install_link_out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]
[[ "$(cat "$scenario/elsewhere/target.service")" == "target" ]]

# 12. Uninstall refuses a symlinked unit file before removing anything.
setup_scenario "uninstall-symlink-unit"
mkdir -p "$scenario/run/unified-mpc-approval" "$scenario/etc/systemd/system" "$scenario/elsewhere"
make_socket "$scenario/run/unified-mpc-approval/approvals.sock"
printf 'target\n' > "$scenario/elsewhere/target.service"
ln -s "$scenario/elsewhere/target.service" "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
set +e
uninstall_link_out="$(broker_env bash "$uninstall_subject" 2>&1)"
uninstall_link_rc=$?
set -e
[[ "$uninstall_link_rc" -eq 2 ]]
grep -Fq 'traverses a symlink' <<<"$uninstall_link_out"
[[ -e "$scenario/run/unified-mpc-approval/approvals.sock" ]]
[[ "$(cat "$scenario/elsewhere/target.service")" == "target" ]]
! grep -Fq 'systemctl' "$scenario/log"

# 13. A failed install over a preexisting active unit stops it first, restores
# the old unit, re-enables it and restarts it so it is active again.
setup_scenario "rollback-existing-active"
mkdir -p "$scenario/etc/systemd/system"
printf 'old unit\n' > "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
touch "$scenario/state/enabled" "$scenario/state/active"
set +e
rollback_out="$(FAKE_SYSTEMCTL_FAIL=active FAKE_SYSTEMCTL_FAIL_ONCE=1 broker_env bash "$install_subject" 2>&1)"
rollback_rc=$?
set -e
[[ "$rollback_rc" -eq 5 ]]
grep -Fxq 'systemctl stop unified-mpc-approval-broker.service' "$scenario/log"
grep -Fxq 'systemctl enable unified-mpc-approval-broker.service' "$scenario/log"
[[ "$(cat "$scenario/etc/systemd/system/unified-mpc-approval-broker.service")" == "old unit" ]]
[[ -e "$scenario/state/enabled" ]]
[[ -e "$scenario/state/active" ]]
[[ "$(grep -Fxc 'systemctl restart unified-mpc-approval-broker.service' "$scenario/log")" -eq 2 ]]

# 14. A custom entrypoint is written into the installed unit.
setup_scenario "custom-entrypoint"
printf '// custom entrypoint\n' > "$scenario/custom-entry.js"
UNIFIED_MPC_BROKER_ENTRYPOINT="$scenario/custom-entry.js" broker_env bash "$install_subject" >/dev/null
grep -Fq "ExecStart=$scenario/node-bin $scenario/custom-entry.js approvals broker --socket $scenario/run/unified-mpc-approval/approvals.sock --allow-caller-group" "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"

# 15. Uninstall aborts with nothing removed when the service cannot be disabled.
setup_scenario "uninstall-disable-fails"
mkdir -p "$scenario/run/unified-mpc-approval" "$scenario/var/lib/unified-mpc-approval" "$scenario/etc/unified-mpc" "$scenario/etc/systemd/system"
make_socket "$scenario/run/unified-mpc-approval/approvals.sock"
touch "$scenario/etc/unified-mpc/approval-broker.env" "$scenario/state/user" "$scenario/state/group"
printf 'unit\n' > "$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
set +e
out="$(FAKE_SYSTEMCTL_FAIL=disable broker_env bash "$uninstall_subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 5 ]]
grep -Fq 'could not stop/disable' <<<"$out"
[[ -e "$scenario/run/unified-mpc-approval/approvals.sock" ]]
[[ -d "$scenario/var/lib/unified-mpc-approval" ]]
[[ -e "$scenario/etc/unified-mpc/approval-broker.env" ]]
[[ -f "$scenario/etc/systemd/system/unified-mpc-approval-broker.service" ]]
[[ -e "$scenario/state/user" && -e "$scenario/state/group" ]]
! grep -Fq 'userdel' "$scenario/log"
! grep -Fq 'groupdel' "$scenario/log"

# 16. An operator-supplied desktop session environment is copied into the managed
# env file, stays root-owned 0640, and the source file survives uninstall.
setup_scenario "session-env"
session_file="$scenario/operator-session.env"
cat > "$session_file" <<'EOF'
# Operator desktop session for the broker-owned dialog.
DISPLAY=:0
XAUTHORITY=/var/lib/unified-mpc-approval/xauthority
LANG=en_US.UTF-8
EOF
out="$(UNIFIED_MPC_BROKER_SESSION_ENV_FILE="$session_file" broker_env bash "$install_subject")"
grep -Fq 'APPROVAL_BROKER_READY' <<<"$out"
env_file="$scenario/etc/unified-mpc/approval-broker.env"
grep -Fxq 'DISPLAY=:0' "$env_file"
grep -Fxq 'XAUTHORITY=/var/lib/unified-mpc-approval/xauthority' "$env_file"
grep -Fxq 'LANG=en_US.UTF-8' "$env_file"
! grep -Fq 'Operator desktop session for the broker-owned dialog.' "$env_file"
[[ "$(stat -c %a "$env_file")" == "640" ]]
broker_env bash "$uninstall_subject" >/dev/null
[[ -f "$session_file" ]]
[[ ! -e "$env_file" ]]

# 17. A session environment file with a non-allowlisted key is refused before
# any account or directory is created.
setup_scenario "session-env-unsafe-key"
printf 'LD_PRELOAD=/tmp/evil.so\n' > "$scenario/operator-session.env"
set +e
out="$(UNIFIED_MPC_BROKER_SESSION_ENV_FILE="$scenario/operator-session.env" broker_env bash "$install_subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'key is not allowed: LD_PRELOAD' <<<"$out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]
[[ ! -e "$scenario/etc/unified-mpc/approval-broker.env" ]]

# 18. A session environment value with whitespace is refused before mutation.
setup_scenario "session-env-unsafe-value"
printf 'DISPLAY=:0 :1\n' > "$scenario/operator-session.env"
set +e
out="$(UNIFIED_MPC_BROKER_SESSION_ENV_FILE="$scenario/operator-session.env" broker_env bash "$install_subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'value for DISPLAY is empty, too long, or contains unsupported characters' <<<"$out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]

# 19. A missing or symlinked session environment file is refused before mutation.
setup_scenario "session-env-missing"
set +e
out="$(UNIFIED_MPC_BROKER_SESSION_ENV_FILE="$scenario/operator-session.env" broker_env bash "$install_subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'operator session environment file is missing or unreadable' <<<"$out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]

setup_scenario "session-env-symlink"
printf 'DISPLAY=:0\n' > "$scenario/real-session.env"
ln -s "$scenario/real-session.env" "$scenario/operator-session.env"
set +e
out="$(UNIFIED_MPC_BROKER_SESSION_ENV_FILE="$scenario/operator-session.env" broker_env bash "$install_subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'traverses a symlink' <<<"$out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]

# 20. A duplicated session key is refused before mutation.
setup_scenario "session-env-duplicate"
printf 'DISPLAY=:0\nDISPLAY=:1\n' > "$scenario/operator-session.env"
set +e
out="$(UNIFIED_MPC_BROKER_SESSION_ENV_FILE="$scenario/operator-session.env" broker_env bash "$install_subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'key is duplicated: DISPLAY' <<<"$out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]

# 21. A key with whitespace (two allowlisted names on one line) is refused before mutation.
setup_scenario "session-env-multi-token-key"
printf 'DISPLAY WAYLAND_DISPLAY=:0\n' > "$scenario/operator-session.env"
set +e
out="$(UNIFIED_MPC_BROKER_SESSION_ENV_FILE="$scenario/operator-session.env" broker_env bash "$install_subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'key is not allowed: DISPLAY WAYLAND_DISPLAY' <<<"$out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]
[[ ! -e "$scenario/etc/unified-mpc/approval-broker.env" ]]

echo "install-approval-broker regression: PASS"
