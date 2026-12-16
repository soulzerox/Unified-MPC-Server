#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
subject="$repo_root/scripts/enroll-approval-broker-operator.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

real_uid="$(id -u)"
fake_bin="$tmp/bin"
mkdir -p "$fake_bin"

# `id -u` with no argument is the root check; `id -u <user>` is the broker
# account lookup. Tests fake both so a non-root runner can exercise the root
# path, and the broker uid can be made to disagree with the directory owner.
cat > "$fake_bin/id" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'id %s\n' "$*" >> "$FAKE_COMMAND_LOG"
if [[ "${1:-}" == "-u" && -n "${2:-}" ]]; then
  [[ -f "$FAKE_STATE_DIR/user" ]] || exit 1
  printf '%s\n' "${FAKE_BROKER_UID:?}"
  exit 0
fi
if [[ "${1:-}" == "-u" ]]; then
  printf '%s\n' "${FAKE_ROOT_UID:-0}"
  exit 0
fi
exit 1
EOF

cat > "$fake_bin/runuser" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'runuser %s\n' "$*" >> "$FAKE_COMMAND_LOG"
exit "${FAKE_RUNUSER_EXIT:-0}"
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
  FAKE_BROKER_UID="${FAKE_BROKER_UID:-$real_uid}" \
  FAKE_ROOT_UID="${FAKE_ROOT_UID:-0}" \
  FAKE_RUNUSER_EXIT="${FAKE_RUNUSER_EXIT:-0}" \
  UNIFIED_MPC_ID_BIN="$fake_bin/id" \
  UNIFIED_MPC_RUNUSER_BIN="$fake_bin/runuser" \
  UNIFIED_MPC_BROKER_DATA_DIR="${UNIFIED_MPC_BROKER_DATA_DIR:-$scenario/var/lib/unified-mpc-approval}" \
  UNIFIED_MPC_BROKER_NODE_BIN="${UNIFIED_MPC_BROKER_NODE_BIN:-$scenario/node-bin}" \
  UNIFIED_MPC_BROKER_RUNTIME_ROOT="${UNIFIED_MPC_BROKER_RUNTIME_ROOT:-$scenario/runtime}" \
  "$@"
}

# 1. Non-root callers are refused before anything is read or run.
setup_scenario "non-root"
touch "$scenario/state/user"
mkdir -p "$scenario/var/lib/unified-mpc-approval"
chmod 0700 "$scenario/var/lib/unified-mpc-approval"
set +e
out="$(FAKE_ROOT_UID=1000 broker_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'ROOT_REQUIRED' <<<"$out"
! grep -Fq 'runuser' "$scenario/log"

# 2. A broker account that does not exist is refused.
setup_scenario "missing-user"
mkdir -p "$scenario/var/lib/unified-mpc-approval"
chmod 0700 "$scenario/var/lib/unified-mpc-approval"
set +e
out="$(broker_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 3 ]]
grep -Fq 'ACCOUNT_MISSING' <<<"$out"
! grep -Fq 'runuser' "$scenario/log"

# 3. A missing broker data directory is refused.
setup_scenario "missing-data-dir"
touch "$scenario/state/user"
set +e
out="$(broker_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'DATA_DIR_INVALID: broker data directory does not exist' <<<"$out"
! grep -Fq 'runuser' "$scenario/log"

# 4. A data directory that is not mode 0700 is refused.
setup_scenario "bad-mode"
touch "$scenario/state/user"
mkdir -p "$scenario/var/lib/unified-mpc-approval"
chmod 0755 "$scenario/var/lib/unified-mpc-approval"
set +e
out="$(broker_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'must be mode 0700' <<<"$out"
! grep -Fq 'runuser' "$scenario/log"

# 5. A data directory that is a symlink is refused.
setup_scenario "symlink-data-dir"
touch "$scenario/state/user"
mkdir -p "$scenario/var/lib" "$scenario/elsewhere"
chmod 0700 "$scenario/elsewhere"
ln -s "$scenario/elsewhere" "$scenario/var/lib/unified-mpc-approval"
set +e
out="$(broker_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'traverses a symlink' <<<"$out"
! grep -Fq 'runuser' "$scenario/log"

# 6. A data directory owned by a different uid than the broker is refused.
setup_scenario "owner-mismatch"
touch "$scenario/state/user"
mkdir -p "$scenario/var/lib/unified-mpc-approval"
chmod 0700 "$scenario/var/lib/unified-mpc-approval"
set +e
out="$(FAKE_BROKER_UID="$((real_uid + 1))" broker_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 4 ]]
grep -Fq 'is not owned by unified-mpc-broker' <<<"$out"
! grep -Fq 'runuser' "$scenario/log"

# 7. A missing CLI entrypoint is refused.
setup_scenario "missing-entrypoint"
touch "$scenario/state/user"
mkdir -p "$scenario/var/lib/unified-mpc-approval"
chmod 0700 "$scenario/var/lib/unified-mpc-approval"
set +e
out="$(UNIFIED_MPC_BROKER_ENTRYPOINT="$scenario/runtime/missing.js" broker_env bash "$subject" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 2 ]]
grep -Fq 'CLI entrypoint is missing or unreadable' <<<"$out"
! grep -Fq 'runuser' "$scenario/log"

# 8. The installed CLI runs as the broker uid against the broker data directory.
setup_scenario "enroll"
touch "$scenario/state/user"
mkdir -p "$scenario/var/lib/unified-mpc-approval"
chmod 0700 "$scenario/var/lib/unified-mpc-approval"
out="$(broker_env bash "$subject")"
[[ -z "$out" ]]
grep -Fxq "runuser -u unified-mpc-broker -- /usr/bin/env UNIFIED_MPC_DATA_PATH=$scenario/var/lib/unified-mpc-approval NODE_ENV=production $scenario/node-bin $scenario/runtime/apps/cli/dist/index.js approvals enroll" "$scenario/log"

# 9. A custom broker user and entrypoint are used verbatim.
setup_scenario "custom"
touch "$scenario/state/user"
mkdir -p "$scenario/var/lib/unified-mpc-approval"
chmod 0700 "$scenario/var/lib/unified-mpc-approval"
printf '// custom entrypoint\n' > "$scenario/custom-entry.js"
UNIFIED_MPC_BROKER_USER="custom-broker" UNIFIED_MPC_BROKER_ENTRYPOINT="$scenario/custom-entry.js" \
  broker_env bash "$subject" >/dev/null
grep -Fxq "runuser -u custom-broker -- /usr/bin/env UNIFIED_MPC_DATA_PATH=$scenario/var/lib/unified-mpc-approval NODE_ENV=production $scenario/node-bin $scenario/custom-entry.js approvals enroll" "$scenario/log"

# 10. The CLI's exit code is this helper's exit code.
setup_scenario "exit-code"
touch "$scenario/state/user"
mkdir -p "$scenario/var/lib/unified-mpc-approval"
chmod 0700 "$scenario/var/lib/unified-mpc-approval"
set +e
FAKE_RUNUSER_EXIT=7 broker_env bash "$subject" >/dev/null 2>&1
rc=$?
set -e
[[ "$rc" -eq 7 ]]

# 11. A symlinked runtime root accepted by the install helper still enrolls.
setup_scenario "symlink-runtime-root"
touch "$scenario/state/user"
mkdir -p "$scenario/var/lib/unified-mpc-approval"
chmod 0700 "$scenario/var/lib/unified-mpc-approval"
ln -s "$scenario/runtime" "$scenario/current"
UNIFIED_MPC_BROKER_RUNTIME_ROOT="$scenario/current" broker_env bash "$subject" >/dev/null
grep -Fxq "runuser -u unified-mpc-broker -- /usr/bin/env UNIFIED_MPC_DATA_PATH=$scenario/var/lib/unified-mpc-approval NODE_ENV=production $scenario/node-bin $scenario/current/apps/cli/dist/index.js approvals enroll" "$scenario/log"

echo "enroll-approval-broker-operator regression: PASS"
