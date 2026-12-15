# Approval trust boundary decision (#19)

Status: proposed — supersedes no prior decision, constrains `approvalRequestCreationPort` / `approvalExecutionPort` wiring.

## Problem

Epic #19 has an approval protocol that can freeze an action, fingerprint it, store it, present it, and refuse anything that drifts. What it cannot yet do is let an agent spend an approved grant, because no production runtime installs the two `ToolRegistry` ports:

- `approvalRequestCreationPort` — turns a policy refusal into a pending request.
- `approvalExecutionPort` — executes the frozen action after a human decision.

The reason is not missing plumbing. It is that today's human decision has no trust boundary against the caller that requested it.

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

None of these is a bug in the current code — they are the honest limit of an in-process control. The point of the missing ports is that today the limit costs nothing: nothing can spend a grant yet. Wiring the ports converts that limit into a self-approval path.

## Options

| # | Option | Separation | Cost | Verdict |
| --- | --- | --- | --- | --- |
| 1 | Approval broker in a **different OS user/uid**, owning the store, the credential and the decision UI | kernel-enforced FS/socket permissions | packaging per platform (systemd+polkit, launchd, Windows service), operator onboarding, install/uninstall path | **recommended** |
| 2 | Out-of-band operator surface (phone/web session with its own auth) writing signed decisions | network + separate auth domain | remote dependency, replay/signature storage, offline story | viable fallback |
| 3 | Operator key in OS keyring guarded by ACL | none under the same uid | little — same uid reads the keyring | rejected |
| 4 | Add TOTP/second factor to `approvals decide` | none | little — caller reads the factor input | rejected |
| 5 | Keep both ports unwired; operator CLI decision stays the only human surface | model-level only | zero | **current state, keep until 1 or 2** |

Option 1 is the only one where a Python/Node process of the agent cannot impersonate the operator: `0600` files and a `SO_PEERCRED`-checked local socket owned by a different uid make the decision genuinely out-of-band without adding a network dependency.

Option 2 accepts a network dependency in exchange for zero packaging work; it is the right choice only if the packaged-install burden of option 1 is unacceptable.

## Recommendation

1. Keep both ports uninstalled. The current safety story — "no live authority, no execution path" — stays true until step 3 lands.
2. Treat the approval broker (option 1) as a prerequisite issue of its own: broker process, owned store, decision UI, and a narrow IPC contract that returns only a decision for an exact `approvalId` + fingerprint.
3. Wire the ports only after the broker can refuse a caller-supplied `DISPLAY`/pty/credential path by construction, and after a test proves a same-uid caller cannot create, decide or rewrite a grant.
4. Do not weaken the existing controls while waiting: TTY requirement, enrolled secret, native dialog, workspace-scoped rows, single-use consume, goal-liveness spend fence and the terminal sweeps stay as they are.

## What must be true before wiring (checklist for the future slice)

- [ ] The approval store and operator credential are owned by a uid the caller cannot write.
- [ ] The decision channel authenticates the peer (uid/pid), not a caller-supplied path or environment variable.
- [ ] A test proves a same-uid process cannot overwrite the credential, confirm the dialog, or mark a request decided.
- [ ] A test proves an approved grant still executes only the frozen action, once.
- [ ] Denial, expiry, cancellation and goal death still invalidate the grant end to end.

Refs #19
