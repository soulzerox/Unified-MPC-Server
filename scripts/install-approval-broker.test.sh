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
case "$*" in
  *"daemon-reload"*) exit 0;;
  *"enable --now "*) [[ "${FAKE_SYSTEMCTL_FAIL:-}" == "enable" ]] && exit 1; exit 0;;
  *"disable --now "*) exit 0;;
  *"is-enabled "*) printf 'enabled\n'; exit 0;;
  *"is-active "*) [[ "${FAKE_SYSTEMCTL_FAIL:-}" == "active" ]] && exit 1; printf 'active\n'; exit 0;;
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

broker_env() {
  PATH="$fake_bin:$PATH" \
  FAKE_COMMAND_LOG="$scenario/log" \
  FAKE_STATE_DIR="$scenario/state" \
  FAKE_FAIL="${FAKE_FAIL:-}" \
  FAKE_SYSTEMCTL_FAIL="${FAKE_SYSTEMCTL_FAIL:-}" \
  UNIFIED_MPC_BROKER_SOCKET_DIR="$scenario/run/unified-mpc-approval" \
  UNIFIED_MPC_BROKER_DATA_DIR="$scenario/var/lib/unified-mpc-approval" \
  UNIFIED_MPC_BROKER_CONFIG_DIR="$scenario/etc/unified-mpc" \
  UNIFIED_MPC_BROKER_ENV_FILE="$scenario/etc/unified-mpc/approval-broker.env" \
  UNIFIED_MPC_BROKER_UNIT_DIR="$scenario/etc/systemd/system" \
  UNIFIED_MPC_BROKER_NODE_BIN="$scenario/node-bin" \
  UNIFIED_MPC_BROKER_RUNTIME_ROOT="$scenario/runtime" \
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
grep -Fq 'systemctl enable --now unified-mpc-approval-broker.service' "$scenario/log"
grep -Fq 'systemctl is-enabled unified-mpc-approval-broker.service' "$scenario/log"
grep -Fq 'systemctl is-active unified-mpc-approval-broker.service' "$scenario/log"
[[ -f "$scenario/state/group" && -f "$scenario/state/user" ]]
[[ "$(stat -c %a "$scenario/run/unified-mpc-approval")" == "750" ]]
[[ "$(stat -c %a "$scenario/var/lib/unified-mpc-approval")" == "700" ]]
[[ "$(stat -c %a "$scenario/etc/unified-mpc/approval-broker.env")" == "640" ]]
[[ "$(stat -c %a "$scenario/etc/systemd/system/unified-mpc-approval-broker.service")" == "644" ]]
grep -Fq "UNIFIED_MPC_DATA_PATH=$scenario/var/lib/unified-mpc-approval" "$scenario/etc/unified-mpc/approval-broker.env"
unit="$scenario/etc/systemd/system/unified-mpc-approval-broker.service"
grep -Fq 'User=unified-mpc-broker' "$unit"
grep -Fq 'Group=unified-mpc-approval' "$unit"
grep -Fq 'RuntimeDirectory=unified-mpc-approval' "$unit"
grep -Fq 'RuntimeDirectoryMode=0750' "$unit"
grep -Fq "ExecStart=$scenario/node-bin $scenario/runtime/apps/cli/dist/index.js approvals broker --socket $scenario/run/unified-mpc-approval/approvals.sock --allow-caller-group" "$unit"
grep -Fq "ReadWritePaths=$scenario/run/unified-mpc-approval $scenario/var/lib/unified-mpc-approval" "$unit"

# 2. Uninstall removes socket, store data, config, unit and accounts, and is idempotent.
touch "$scenario/run/unified-mpc-approval/approvals.sock"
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
! grep -Fq 'systemctl' "$scenario/log"
! grep -Fq 'userdel' "$scenario/log"
! grep -Fq 'groupdel' "$scenario/log"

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
grep -Fq 'CONFIG_INVALID' <<<"$symlink_out"
[[ ! -e "$scenario/state/user" && ! -e "$scenario/state/group" ]]
[[ -L "$scenario/run/unified-mpc-approval" ]]

echo "install-approval-broker regression: PASS"
