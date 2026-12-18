# Approval trust boundary decision (#19)

Status: accepted — option 1 (approval broker in a separate uid) was selected by the operator on 2026-12-16. Supersedes no prior decision, constrains `approvalRequestCreationPort` / `approvalExecutionPort` wiring.

## Problem

Epic #19 has an approval protocol that can freeze an action, fingerprint it, store it, present it, and refuse anything that drifts. The create and consume ports are both opt-in to the separate-uid broker:

- `approvalRequestCreationPort` — turns a policy refusal into a pending request; a stdio/HTTP runtime wires the broker-backed adapter only when `UNIFIED_MPC_APPROVAL_BROKER_SOCKET` names an absolute broker socket.
- `approvalExecutionPort` — executes the frozen action after a human decision; wired under the same absolute socket gate through the broker's single-use `consume` operation, which adds a caller-side goal-liveness fence before the line is sent and never moves execution into the broker.

The reason the ports are gated is not missing plumbing. It is that a human decision recorded by the same OS user has no trust boundary against the caller that requested it.

## Threat model (the actual gap)

Everything below runs as the same OS user:

- the MCP `shell`/`file` tools the agent drives,
- the `unified-mpc` CLI that records the decision,
- the SQLite database holding the approval rows,
- the settings row holding the operator credential hash (`approvals.operator_credential.v1`),
- the desktop session the native OS dialog is confirmed in.

Consequences, all documented in `docs/architecture/MUTATION_SAFETY_MATRIX.md`:

1. **Credential bypass by write.** The operator credential is one settings row in the same database. A caller that can write workspace state can overwrite or delete it; a missing row is treated as first enrollment.
2. **Terminal check bypass by pty.** `approvals decide` requires a TTY, but a caller can allocate a pseudo-terminal.
3. **Dialog bypass by display selection.** `DISPLAY`, `WAYLAND_DISPLAY`, session-bus and authority variables are caller-supplied, so a caller that owns a virtual display can confirm its own dialog.
4. **Secret capture.** An operator secret typed in a caller-observable environment is readable by the same caller.

None of these is a bug in the current code — they are the honest limit of an in-process control. Wiring either port without the separate-uid broker would convert that limit into a self-approval path, which is why both ports are gated on the absolute broker socket and neither has a local-store fallback.

## Options

| # | Option | Separation | Cost | Verdict |
| --- | --- | --- | --- | --- |
| 1 | Approval broker in a **different OS user/uid**, owning the store, the credential and the decision UI | kernel-enforced FS/socket permissions | packaging per platform (systemd+polkit, launchd, Windows service), operator onboarding, install/uninstall path | **selected** |
| 2 | Out-of-band operator surface (phone/web session with its own auth) writing signed decisions | network + separate auth domain | remote dependency, replay/signature storage, offline story | not selected; documented fallback |
| 3 | Operator key in OS keyring guarded by ACL | none under the same uid | little — same uid reads the keyring | rejected |
| 4 | Add TOTP/second factor to `approvals decide` | none | little — caller reads the factor input | rejected |
| 5 | Keep both ports unwired; operator CLI decision stays the only human surface | model-level only | zero | superseded — both ports are now wired opt-in to the option 1 broker |

Option 1 is the only one where a Python/Node process of the agent cannot impersonate the operator: broker-owned files and a local socket owned by a different uid whose kernel group permissions admit only the caller group make the decision genuinely out-of-band without adding a network dependency.

Option 2 accepts a network dependency in exchange for zero packaging work; it is the right choice only if the packaged-install burden of option 1 is unacceptable.

## Decision

Option 1 is accepted; option 2 is not pursued. The approval broker (#1308) stays
the prerequisite. Both the create-side and consume-side ports are wired only
opt-in to that broker. The checklist below is met by the merged automated tests
plus the installed-host same-uid refusal proof recorded on #1308.

The first transport slice (`approvals broker --allow-caller-group`) lets the broker
share its Unix socket with its effective group: directory `0750`, socket `0660`,
both owned by the broker uid and effective gid, while the default stays owner-only
(`0700`/`0600`). A separate-uid caller in that group can create and read requests;
the kernel refuses non-members at connect before any request byte is parsed. Each
accepted socket is attributed through the kernel's `SO_PEERCRED` via the
`apps/cli/native/peercred.c` N-API shim: owner-only mode admits the broker uid and
`--allow-caller-group` admits the broker uid plus peer uids whose account database
entry (`id -G`) lists the broker effective gid. A missing shim or unreadable peer
identity fails closed before any request byte is parsed.

The broker also owns the presentation text on the create side: a `create`
request carries only structured fields (workspace id, optional goal id, risk
category, frozen action, scope, optional TTL), and the broker builds the stored
request's summaries itself; caller-supplied summary fields — including
`agentRationale`, `blastRadius`, `reversibility`, `safeguards` and `uncertainty`
— are refused as `malformed-request`.

The broker now owns a `decide` operation bound to the exact `approvalId` +
`actionFingerprint`: the caller may name only those two fields and the requested
decision, the broker verifies the typed operator secret against the credential
hash stored in its own data directory (`approvals.operator_credential.v1`)
through a broker-owned secret prompt, renders the stored request's presentation
itself (never caller-supplied summary/action text), shows it in an injected
broker-owned dialog, and writes only after that dialog confirms and the record is
revalidated. Any caller-supplied display/session/credential/operator-secret or
presentation field is refused as `malformed-request`; a missing, unavailable,
mismatched or unusable credential/secret is refused before any dialog or write.
An operator enrollment path now exists for the installed broker:
`scripts/enroll-approval-broker-operator.sh` validates the broker account and its
`0700` broker-owned data directory, then runs `approvals enroll` as the broker uid
with `UNIFIED_MPC_DATA_PATH` set to that directory and the caller's terminal
attached. The installed service has no desktop session of its own; the operator
can supply one at install time with
`UNIFIED_MPC_BROKER_SESSION_ENV_FILE=<absolute path>`, and the install helper
copies only an allowlisted set of display/session/locale keys (`DISPLAY`,
`WAYLAND_DISPLAY`, `XAUTHORITY`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`,
`XDG_SESSION_TYPE`, `XDG_CURRENT_DESKTOP`, `LANG`, `LC_ALL`, `LC_CTYPE`,
`LC_MESSAGES`, `TZ`) into its root-owned `0640` environment file. Unknown,
duplicate, malformed or unsafe lines are refused before any account or directory
is created. The unit keeps `PrivateTmp=true` and bind-mounts the host
`/tmp/.X11-unix` read-only for X11; `ProtectHome=true` stays, so an X authority
cookie must be copied to a broker-owned path outside the operator home, and X11
is the only display path the installed unit exposes. Wayland is not supported
by the unit as shipped: `ProtectHome=true` hides `/run/user`, so neither ACLs
nor a bind mount underneath that protected tree can expose the operator runtime
sockets; it would need an operator-built unit override that changes that
protection, which the installer does not provide. Without a configured session
and display access the service still
refuses `decide`; the install helper does not discover or grant a desktop session
on its own. Linux packaging for the separate uid exists:
`scripts/unified-mpc-approval-broker.service` runs
`approvals broker --socket /run/unified-mpc-approval/approvals.sock --allow-caller-group`
as `unified-mpc-broker` in shared caller group `unified-mpc-approval`, and
`scripts/install-approval-broker.sh` / `scripts/uninstall-approval-broker.sh`
manage the accounts, broker-owned data and socket directories (`0700`/`0750`),
environment file and unit with rollback on failed install. An operator-run
check, `scripts/verify-approval-broker-separation.sh` (run as root with
`UNIFIED_MPC_BROKER_CALLER_USER`), verifies on the installed host that the
caller can connect to the socket but cannot read or write the broker data
directory or write the environment file, and that a non-member account is refused at
connect; it does not run an interactive `decide`, so it does not prove the
multi-uid secret-prompt/dialog path. Packaging and the enrollment helper do not
check any acceptance box below by themselves: the separate-uid evidence is the
installed-host refusal proof recorded on #1308 (the caller cannot open the
broker-owned store, cannot read the broker X authority, and cannot drive the
broker display) plus the automated grant-invalidation and consume tests. Both
ports stay opt-in, and the broker's `consume` operation never executes the
action — it flips one `approved` row to `consumed` and returns no action, scope,
summary or credential data.

## Recommendation

1. Keep both ports opt-in. A runtime without `UNIFIED_MPC_APPROVAL_BROKER_SOCKET` keeps every `invokeApproved` refusal, so the safety story degrades to "no approval port configured" instead of a local-store fallback.
2. The approval broker (option 1) was closed as its own prerequisite issue (#1308): broker process, owned store, decision UI, and a narrow IPC contract that returns only a decision for an exact `approvalId` + fingerprint.
3. Keep the checklist below satisfied: any change that lets the caller supply the display, pty, credential path or store path reopens the self-approval path.
4. Do not weaken the existing controls: TTY requirement, enrolled secret, native dialog, workspace-scoped rows, single-use consume, caller-side goal-liveness spend fence and the terminal sweeps stay as they are.

## What must stay true (checked after wiring)

- [x] The approval store and operator credential are owned by a uid the caller cannot write. Evidence: `0700` broker-owned data directory; the installed-host probe on #1308 failed with `unable to open database file` for the caller uid.
- [x] The decision channel authenticates the peer (uid/pid), not a caller-supplied path or environment variable. Evidence: `SO_PEERCRED` via `apps/cli/native/peercred.c`; `peer-refused` cases in `apps/cli/src/commands/approvals-broker.test.ts`.
- [x] A same-uid process cannot overwrite the credential, confirm the dialog, or mark a request decided. Evidence: the installed-host refusal proof on #1308 (caller `node:sqlite` writes to credential/state failed with `unable to open database file`, broker X authority was unreadable and the broker display unreachable, and a second pending request stayed `pending`). This is a live-host probe, not an automated test at this head; the same-uid unit tests inject peer identities to pin admission rather than proving multi-uid separation.
- [x] A test proves an approved grant still executes only the frozen action, once. Evidence: `apps/cli/src/commands/approvals-broker-consume.integration.test.ts` (create → decide → consume → execute once, replay refused) and `apps/cli/src/commands/approvals-broker-grant-invalidation.integration.test.ts`.
- [x] Denial, expiry, cancellation and goal death still invalidate the grant end to end. Evidence: `approvals-broker-grant-invalidation.integration.test.ts` and `approvals-broker-goal-cancellation.integration.test.ts`.

Refs #19
