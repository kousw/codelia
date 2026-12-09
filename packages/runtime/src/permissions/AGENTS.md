# Runtime Permissions & Command Approval

Canonical specs: `dev-docs/specs/command-approval-and-auto-review.md`, `dev-docs/specs/permission-model.md`, `dev-docs/specs/user-shell-and-confined-sandbox.md`. Keep OS enforcement, request binding, and UI transport in runtime.

## Admission, Binding & Evidence

- Keep requested resources, host ceilings, and grants independent (`route.ts`); run deterministic checks before building previews/evidence, keeping read/status paths free of reviewer, history, or model setup.
- Bind original invocation (resolved executable outside writable/masked paths without hard-link accounting scans, argv, `PATH`, cwd, authority) to once-only receipts (`dispatch.ts`, `shell-approval.ts`, `request-receipts.ts`) and recheck at dispatch; owner changes discard in-flight receipts. `shell.exec` and `task_spawn` share this boundary.
- `tool-approval.ts` wraps exact runtime tool registrations (wire `approval` / toolbox names grant no authority). `apply_patch` reuses `workspace-write` only for independent adds/updates (bind all targets before first write; deletes/moves/symlinks/protected move-into-vacated targets fail closed or confirm).
- Stdio MCP startup & `mcp test` share the confined launcher: validate env keys up front and pass env values over private stdin only (never argv/previews).
- Review never grants file/network/billing authority; embedded bang/result text never authorizes; `trust_project_allows: false` always beats inherited trust; keep config/launch rules outside worker write scope.
- SDK backends declare `supportsCommandBinding` only when resolved executable/argv identity is enforced at launch, and `supportsReadOnlyPaths` only when OS-enforced.

## Escalation, Egress, PTY & Auto Review

- **`full-access`**: When effective mode is `"full-access"` (non-`mcp_service`, non-escalated), `full_access_auto_allow` admits non-denied shell/tools/children without confirmation after hard validation/deny/ceiling/enforceability checks (Auto approve has no effect). Stdio `mcp_service` launches remain excluded from `full_access_auto_allow` and stay confined to `workspace-write`. `readonly` and isolated-worktree children keep delegated confinement without prompting; built-in file tools allow outside-workspace edits while still protecting Codelia credentials and `protected_paths`.
- **Confined auto-launch**: Per-workspace (`<sha256>.json`), verified worktree inheritance, and global `default.json` (never inherited by `~` or ancestors) cover confined parent shell launches only — never `interactive stdin`, `full-access`, `additional_write_roots`, or unapproved `network_allow_domains`.
- **Scoped network egress (`network-egress.ts`, `egress-proxy.ts`, `tls-sni.ts`)**: Activate **only** on explicit `network_allow_domains` (never implicitly from global config); reject `child_agent`, invalid/private/IP-literal/shared-hosting wildcards, `shell.network.deny_domains`, or `escalation: "unsandboxed"`. In `route.ts`, check `workspaceGranted` explicitly (never infer from `facts.granted.length > 0`). Linux gVisor and Windows fail closed.
- **Sandboxed PTY (`pty: true`)**: Runs `codelia-helper pty` inside the sandbox on `supportsPty` backends (macOS Seatbelt/MXC and POSIX `full-access`; Linux confined and Windows fail closed), keeping `shell` `"exclusive"` and merging `stderr` into `stdout`.
- **`escalation: "unsandboxed"`**: Local parent shell only; never pre-granted or covered by saved allows/confined auto-launch. Routes to Auto Review *only* in granted `workspace-write` with active reviewer, no user `protected_paths`, parsed non-destructive non-indirect commands (`opaqueReason === undefined`), and inspectable workspace scripts. Set structured `ui.pick.request` `escalation` / `protected_paths_enforced` from `Confirmation` (never parse display text).
- **Auto Review (`local-reviewer.ts`, `reviewer-models.ts`, `review-inspector.ts`, `review-evidence.ts`)**: `review-inspector.ts` checks raw unclipped lines for privacy before clipping, refuses `allow_once` on unsandboxed workspace executables until read completely, and re-verifies fd/dir digests synchronously in `stillApproved()`. Evidence uses raw same-session/workspace user input, active goal, and applied Steers only; persist redacted `approval.review_failure` without raw secrets.

## Sandbox Paths & Backends

- **Protected & home-dot paths (`home-dot-paths.ts`, `../sandbox/context.ts`)**: Protect `.codelia/`, `<configDir>/credentials/` (+ legacy auth), `projects.json`, and `protected_paths` + `approvalProtectedPaths`. When workspace includes `~`, keep top-level `~/.*` (existing/future/dangling/symlinks) and macOS `~/Library` read-only across confined shells and file tools. If project `.codelia/config.json` aliases global `config.json`, treat once as `global` and reject `project` writes. Built-in file mutations run directly through `SandboxContext` (`O_NOFOLLOW` + `dev:ino:size:mtimeNs` without `ctimeNs`, no hard-link alias scanning or subprocess file-mutation broker).
- **Git write scope (`git-metadata.ts`)**: Gated by `allowGitWrites` + `supportsAbsentPathDenial` (macOS Seatbelt/MXC; Linux gVisor and built-in file tools keep `.git` read-only); keep `config`/`config.worktree`/`hooks/`/`commondir`/`gitdir`/`alternates`/`remotes/`/`branches/`/`modules/`/`rebase-*`/`sequencer/`/`worktrees/*` and their resolved symlink chains read-only (symlink cycles fail closed).
- **Backends (`shell-backend.ts`, `user-shell/env-filter.ts`)**: macOS Seatbelt default (`CODELIA_MAC_SHELL_BACKEND=mxc` arm64; sets private `TMPPREFIX` stripped from probe/authority digests; `workspace-write` also allows `/private/tmp` writes with `protectedPaths`/`readOnlyPaths` denied after it and `/private/tmp` excluded from saved command/helper trust checks; note setuid `/bin/ps` returns `EPERM` on macOS 26.2); Linux MXC Bubblewrap default (`CODELIA_LINUX_SHELL_BACKEND=gvisor` fallback; unrecognized values fail closed). Keep raw env values out of `ApprovalRequest.input` and argv (`--probe-v4`).

## Verification

- Unit fixtures: `bun test packages/runtime/tests/command-approval*.test.ts`
- Opt-in live sandbox tests: `CODELIA_TEST_APPROVAL_MAC_LIVE=1`, `CODELIA_TEST_APPROVAL_MXC_LIVE=1`, `CODELIA_TEST_APPROVAL_LINUX_LIVE=1`, `CODELIA_TEST_APPROVAL_LINUX_MXC_LIVE=1`.
