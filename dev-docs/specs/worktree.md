# Worktree Management & Lane Migration Strategy

**Status**

- **Phase 1 — Implemented.** The runtime worktree service, policy inheritance, setup, user RPCs, CLI and TUI entry points, and repository-scoped session discovery are available. The [legacy lane design](../archive/lane-multiplexer.md) is historical.
- **Phase 2 subagent worktrees — Implemented.** Subagents can request `workspace_mode: "worktree"` for a separate Git checkout.
- **Phase 2 Desktop GPUI — Planned.** Desktop will consume the same operator RPCs.

---

## 1. Motivation & Goals

The [retired lane design](../archive/lane-multiplexer.md) coupled the Git worktree lifecycle to `tmux` and maintained a separate registry for its model-callable tools. The migration addressed several limitations:

- **Superseded autonomous execution**: `packages/runtime/src/subagents/` now provides structured child execution, mailbox messaging, parent-mediated approvals, and typed terminal reasons, making shell-injected `tmux` lanes redundant and weaker.
- **Cross-client & cross-OS mismatch**: `tmux` coupling leaves `zellij` unimplemented, cannot serve native Windows shells cleanly, and does not fit [`crates/desktop` / GPUI](./desktop/gpui-shell.md) (proposed).
- **Missing human-first CLI entry**: Users expect `codelia --worktree` (`-w`) to isolate an interactive session immediately without a five-tool multiplexer workflow.
- **Registry drift risk**: Duplicating worktree topology in a standalone lane registry desynchronizes from manual `git worktree` commands.

### Goals

1. Replace `lane` with a multiplexer-free, **DB-free** `WorktreeService` using `git worktree list --porcelain` as the topology truth source paired only with a lightweight per-worktree JSON file (for active-PID / `baseSha` / `createdBranch` accidental-deletion protection, with no database).
2. Decouple worktree storage and Git operations from execution callers: CLI `-w`, TUI `/worktree` via user-initiated `worktree.*` RPCs, subagent `workspace_mode: "worktree"`, and future Desktop GPUI.
3. Enforce DB-free policy inheritance: fail closed on restrictions (`protected_paths`, `readonly`), and gate permissive grants (`sandbox_mode`, `trust_project_allows`, `remembered_tool_allows`, `Auto approve`) on verified `worktreesDir` containment + live `.git` agreement.
4. Provide safe worktree setup (`.worktreeinclude` copy + trust-decoupled `worktree.setup_command`) with hardened Git execution.

---

## 2. Non-goals

- Bundling, launching, or managing `tmux`, `zellij`, or other terminal multiplexers.
- Maintaining a worktree database or secondary topology registry duplicating `git worktree list`.
- Automatically executing untrusted repository hooks, filters, or setup commands.
- Falling back silently to the shared parent workspace if an isolated worktree fails to provision.
- Evaluating untrusted repo file contents on another branch (e.g., `.codelia/config.json` or `AGENTS.md` in an external PR) — that is a general workspace trust concern identical to normal `git checkout`, not a worktree-specific mechanism.
- Building a legacy `lane` runtime migration UI or startup upgrade banner (pre-existing `~/.codelia/lanes/` and `~/.codelia/worktrees/` directories are simply left untouched on disk).

---

## 3. Worktree Model, Storage Layout, & `WorktreeService`

### 3.1 Storage location (strictly outside `storage.root` / `configDir`)

Current runtime confinement (`runtimeReadOnlyPaths()` in [`packages/runtime/src/permissions/shell-backend.ts`](../../packages/runtime/src/permissions/shell-backend.ts) and [`packages/runtime/src/sandbox/context.ts`](../../packages/runtime/src/sandbox/context.ts)) places `storage.root`, `configDir`, `cacheDir`, and `credentialsDir` into `strongerPaths` as read-only and blocks `.git` write scope over overlapping roots. Placing checkouts inside `~/.codelia/worktrees/` (where `~/.codelia` is `storage.root`) or `$XDG_STATE_HOME/codelia/worktrees/` (where `$XDG_STATE_HOME/codelia` is `storage.root`) would make managed checkouts non-writable. Opening exceptions inside `storage.root` is unsafe because credentials and policy stores sit right beside it.

Therefore, Codelia-managed worktrees must live in a **disjoint user-owned directory** outside `storage.root`, `configDir`, `cacheDir`, and `credentialsDir`, exposed via `StoragePaths.worktreesDir` in [`packages/core/src/di/storage.ts`](../../packages/core/src/di/storage.ts) and [`packages/storage/src/paths.ts`](../../packages/storage/src/paths.ts):

- **Home layout** (default): `~/.codelia-worktrees/<repo-key>/<unique-dir>/`
- **XDG layout** (`CODELIA_LAYOUT=xdg`): `$XDG_DATA_HOME/codelia/worktrees/<repo-key>/<unique-dir>/` (distinct from `$XDG_CONFIG_HOME`, `$XDG_CACHE_HOME`, and `$XDG_STATE_HOME`)
- An explicit storage root uses the sibling `<root-basename>-worktrees/` directory.

Key invariants:

- `<repo-key>` derives deterministically from the canonical common Git directory / primary checkout root (sanitized repo basename + short SHA-256 prefix).
- **`<unique-dir>` is always unique and never recycled** (e.g., `<slug>-<shortId>`): removing a worktree never lets a later worktree reuse its path and accidentally re-activate stale `projects.json` grants or mix prior `--resume` session lists.
- **Confinement boundary**: because `worktreesDir` is disjoint from both `workspaceRoot` and `TMPDIR` and managed checkouts reside at exact 2-level depth (`<worktreesDir>/<repo-key>/<unique-dir>`), confined `workspace-write` / `readonly` shells cannot forge sibling or nested checkouts inside it.
- Legacy `~/.codelia/worktrees/` directories from older `lane` releases remain outside `worktreesDir` and untouched.

### 3.2 Hardened Git invocation & `WorktreeService` operations (DB-free)

All Codelia-triggered Git provisioning, inspection, and cleanup commands execute with hardened Git config overrides (preventing repository-controlled RCE via `post-checkout` hooks, `.git/config` smudge/process filters, or `core.fsmonitor`):

- Disable filesystem and config-defined hooks, filesystem monitors, recursive submodule operations, and network transports for service Git commands. Enumerate configured filter names and supply explicit `smudge`, `clean`, `process`, and `required` overrides for each name.
- Resolve `baseRef` to an exact commit SHA (`baseSha`) once and pass `baseSha` directly to `git worktree add` (eliminating ref-movement TOCTOU).

`WorktreeService` stores one private JSON file per managed checkout in `<storage.root>/worktree-state/`, named by the SHA-256 of the canonical checkout path. The record includes the checkout path, base commit, created branch, an optional `owners` list of PIDs and process identities, nullable `pid` and optional `pidIdentity` for the first owner, an optional `provisioning` flag, and an optional active subagent lease flag. When an identity is available, `list`, `remove`, and `prune` use it to distinguish a live owner from a reused PID. Automatic cleanup preserves a checkout while it has any live owner. Confined shells have read-only access to the state directory.

- `create({ workingDir, name?, baseRef?, detach?, pid?, provisioning? })`: validates non-empty repo/commit, sanitizes `name`, guards against branch D/F conflicts (e.g., an existing `codelia` branch blocking `codelia/<slug>`), provisions a checkout at `<worktreesDir>/<repo-key>/<unique-dir>`, and publishes its metadata. The create RPC marks provisioning through file copying and setup.
- `list({ workingDir })` reads Git topology and annotates verified managed entries with PID, lock state, and cleanliness.
- `isClean({ worktreePath, baseSha, createdBranch })`: runs `git -c core.fsmonitor=false -c status.showUntrackedFiles=all status --porcelain` and verifies no in-progress merge/rebase/cherry-pick, `HEAD === baseSha`, and (when Codelia created a branch) `refs/heads/<createdBranch> === baseSha`. Edits to copied gitignored bootstrap files (such as `.env.local`) are intentionally not tracked because the originals remain in `parentRoot`. Fails closed (preserves worktree) on any status error or initialized submodule.
- `remove({ workingDir, target, force?, excludePaths? })` validates the managed path and resolves relative paths from `workingDir`. An explicit `git worktree lock`, active `provisioning`, and excluded paths block removal even with `--force`. A live session `pid`, a dirty checkout, or an advanced created branch requires `--force`. Removal compares the branch tip before deleting its ref and clears checkout metadata and project policy. The RPC excludes the runtime's current checkout and writes share the run admission lock.
- `prune({ workingDir })`: wraps hardened `git worktree prune`, removes empty `<repo-key>` containers under `worktreesDir`, and deletes orphaned per-worktree JSON files whose checkouts are absent from disk and Git topology. It clears dead owners from remaining checkouts.

### 3.3 Branch naming, sanitization & exit behavior

- The optional `name` is validated against path separators, `..`, leading `-`, and `git check-ref-format` rules. The service rejects invalid names and generates a unique branch.
- Auto-create a unique `codelia/<slug>-<shortId>` branch by default. `--detach` selects a detached `HEAD`. On `codelia -w` exit, the launcher clears its PID for the initial checkout and attempts guarded removal of that checkout, its created branch, and its state file if the checkout is clean. This rule also applies after the TUI switches to a different checkout through `Open`. For a preserved checkout the launcher prints the path, current branch or detached state, and resume and removal hints.
- A `tui-local` runtime registers its own PID on startup when its working directory resolves to a verified managed checkout with a state record. This includes checkout subdirectories, nested repositories, and nested linked worktrees. Startup can proceed if there is no verified managed checkout or if the claim returns `missing_worktree_state` or `unmanaged_worktree`. Other claim errors fail startup, including a live exclusive subagent or provisioning owner (`active_worktree`) and a busy state lock (`worktree_state_busy`). Normal shutdown, stdin EOF, `SIGINT`, `SIGTERM`, and `SIGHUP` release the runtime's PID after resource cleanup. CLI `-w` and multiple local runtimes can own the same ordinary checkout concurrently. [Runtime ownership](../../packages/runtime/src/worktree/runtime-ownership.ts)

---

## 4. Policy Inheritance & Security Invariants

A linked worktree receives its own filesystem root (`worktreeRoot`). Treating it as an unrelated workspace would silently relax `readonly` to `workspace-write` or drop `protected_paths`. Conversely, blindly trusting `.git` links would allow privilege escalation.

### 4.1 Containment + `.git` verification (no provenance DB)

In Codelia today, confined development shells have write access inside `commonDir` ([`packages/runtime/src/permissions/git-metadata.ts`](../../packages/runtime/src/permissions/git-metadata.ts)), so a confined agent could run `git worktree add` inside `TMPDIR` to create a valid linked worktree if `.git` linkage alone granted permissions. Instead of adding a provenance database, Codelia gates inheritance on containment under `worktreesDir` + live `.git` agreement:

1. **Restrictive constraints (`protected_paths`, `readonly`, legacy `minimal -> readonly`) — fail-closed**:
   - Applied whenever an enclosing linked checkout resolves to a candidate primary repository, including sessions started in a checkout subdirectory. A nested repository with its own `.git` directory retains restrictive settings from enclosing checkouts and their primary repositories.
2. **Permissive grants (`sandbox_mode`, `trust_project_allows`, `remembered_tool_allows`, `full-access`, confined `Auto approve`) — strictly gated**:
   - Permitted **only** when **both** hold:
     1. **Exact 2-level `worktreesDir` containment**: `worktreeRoot` resolves to an exact `<worktreesDir>/<repo-key>/<unique-dir>` path. On POSIX, the base and repository container must be user-owned, with no group or other write permission and with owner-verified ancestors. An enclosing workspace keeps the worktree base read-only.
     2. **Live bidirectional `.git` agreement**: `parentRoot`'s own non-symlink `.git` marker (`isSymbolicLink() === false`) and `worktreeRoot` independently resolve to the exact same canonical `commonDir` — blocking nested repos and submodules.
3. **Non-standard layouts** (bare repos, separate Git directories, and `core.worktree` overrides) supply restrictive policy candidates. A configured `core.worktree` identifies the primary checkout in a separate Git directory. These layouts confer no permissive inheritance.

### 4.2 Effective precedence & store mapping

Effective order inside a verified Codelia worktree:

`SDK workspace.sandboxMode > CLI flag > CODELIA_SANDBOX_MODE > explicit worktree entry > parentRoot entry > global default`

Unverified linked worktrees inherit a parent sandbox mode only when it resolves to `readonly`. Each shell request revalidates an inherited mode against the live linkage and the parent policy before backend selection. Changes during approval invalidate the pending launch.

| Setting / Store | Runtime Owner | Inheritance Behavior | Security & Lifecycle Guards |
| --- | --- | --- | --- |
| `sandbox_mode` & legacy `approval_mode` (`projects.json`) | [`packages/storage/src/projects-store.ts`](../../packages/storage/src/projects-store.ts), [`packages/runtime/src/sandbox/mode.ts`](../../packages/runtime/src/sandbox/mode.ts) | Inherit `parentRoot.sandbox_mode` (or legacy `approval_mode`: `minimal -> readonly`, `trusted -> workspace-write`) unless worktree has an explicit override. | Preserve CLI/env and SDK (`environment.workspace.sandboxMode`) precedence; clean up worktree key in `projects.json` on `remove`. |
| `protected_paths` (`projects.json` + host) | [`packages/runtime/src/permissions/runtime-resource-policy.ts`](../../packages/runtime/src/permissions/runtime-resource-policy.ts) | Merge `default.protected_paths`, `parentRoot.protected_paths`, SDK `hostProtectedPaths`, and `worktree.protected_paths`, **and project parent-relative rules onto all registered checkouts**, including when the session runs in the primary checkout. | Also keep parent paths protected directly and across sibling copies; preserve ancestor rules covering `parentRoot`; invalidate cached policies on policy file or workspace identity changes and update projections as symlinks or linkage change. |
| `trust_project_allows` & `remembered_tool_allows` (`projects.json`) | [`packages/runtime/src/local-permission-allows.ts`](../../packages/runtime/src/local-permission-allows.ts), [`packages/runtime/src/permissions/tool-approval.ts`](../../packages/runtime/src/permissions/tool-approval.ts) | Inherit whenever `worktreesDir` containment + `.git` agreement pass. | Matches the same path-trust semantics as checking out branches in `parentRoot` (content-level trust for repo files such as `.codelia/config.json` or `AGENTS.md` is separate from worktree management). Legacy `trusted` continues to carry scoped allow trust where applicable. |
| Confined `Auto approve` opt-in | [`packages/runtime/src/permissions/local-reviewer.ts`](../../packages/runtime/src/permissions/local-reviewer.ts) | Require `worktreesDir` containment + `.git` agreement + no local disable override. | Inherited Auto approve transmits commands/prompts to the configured reviewer model; surface inherited state clearly in TUI/status (see Section 7). |
| Saved shell launch rules | [`packages/runtime/src/permissions/launch-rules.ts`](../../packages/runtime/src/permissions/launch-rules.ts) | Keep bound to exact `project` + `cwd` (no cross-worktree expansion). | Preserves exact executable + `argv` + `cwd` + authority binding across separate checkouts. |

---

## 5. Worktree Setup (File Inclusion & Setup Command)

### 5.1 Local file inclusion (`.worktreeinclude` / user config)

- The copier uses verified user-global `worktree.include_files` and, when enabled by `worktree.use_worktreeinclude`, reads `.worktreeinclude` from the primary checkout (`parentRoot`). It copies matching regular files when both the source checkout and destination branch ignore the path.
- **Mandatory guards**:
  1. Compute effective `protected_paths` (including projected child rules) before copying, and exclude protected paths by default.
  2. Skip symlinks and non-regular files, Codelia credential and authority paths in the resolved storage layout, and home dot directories reserved by runtime policy. Verify each destination directory and create the file exclusively, preserving existing and tracked files.

### 5.2 Setup command (`worktree.setup_command`)

- **Complete decoupling from `/permissions trust`**: `/permissions trust` authorizes reviewed `permissions.allow` rules in a checkout — it never authorizes executing arbitrary startup scripts or package lifecycle scripts (`postinstall` in `baseRef`'s `package.json`, even if user global config sets `setup_command: bun install`).
- Running `worktree.setup_command` requires **dedicated explicit user confirmation** showing the resolved command, `baseSha`, and `worktreeRoot`, using the runtime's configured confined shell backend. Host execution requires a separate explicit decision and an eligible local host. Setup returns bounded stdout and stderr tails. Cancelling a running setup terminates the managed process group.
- The create RPC requires a client that supports structured approval pickers to offer setup. It returns cancelled setup status when provisioning is interrupted and a structured reason on setup failure. The result also reports skipped include files and warnings for discarded include policy.

---

## 6. Phased Rollout & `lane` Removal

### 6.1 Phase 1 — `WorktreeService`, user RPCs, CLI `-w`, TUI `/worktree`, and lane removal (implemented)

1. **Phase A — Core worktree and policy inheritance**
   - `StoragePaths.worktreesDir` locates checkouts outside runtime storage, configuration, credentials, and cache.
   - The runtime's DB-free `WorktreeService` uses hardened Git commands and per-worktree JSON state.
   - The runtime applies the policy inheritance and protected-path projection in §4, and the guarded file inclusion and setup flow in §5.
2. **Protocol and user-initiated RPCs**
   - The protocol catalog defines `worktree.list`, `worktree.create`, `worktree.remove`, and `worktree.prune` behind `supports_worktree_management`. The CLI and RPCs share the managed-path checks and setup consent requirements. [Protocol catalog](../../packages/protocol/src/catalog.ts)
3. **CLI and TUI surfaces**
   - `codelia --worktree [name]` (`-w`) accepts `--detach` and `--base <ref>`, runs gated setup and launches the TUI in the checkout. `-w --resume [id]` reuses an eligible saved checkout or provisions a new one.
   - `codelia worktree list`, `codelia worktree remove <name|path> [--force]`, and `codelia worktree prune` are standalone management commands.
   - TUI `/worktree` lists, inspects, creates, removes, and prunes checkouts through `worktree.*` on the connected runtime.
   - Resume pickers default to exact worktree scope (matching `workspace_root` in [`session-store.md`](./session-store.md)). Repository scope discovers sessions in checkouts sharing the same common Git directory.

#### TUI `/worktree Open`

`Open` switches to a local managed worktree or returns to the primary checkout marked `[main]`. The current checkout and prunable entries are ineligible. Opening a checkout with an active owner shows a notice.

The TUI starts a fresh runtime in the target checkout and waits for `initialize` and a `worktree.list` response confirming the target workspace root. It keeps the original runtime and session until those checks succeed, then switches to a fresh session and shuts down the original runtime. A startup or validation failure leaves the original session available.

Switching requires a verified local launch with resolvable executable and entry paths. `Open` is unavailable with a `CODELIA_RUNTIME_CMD` override, a remote runtime, or a nonempty `CODELIA_SANDBOX_ROOT`. The TUI checks for active runs, goal continuation, compaction, pending dialogs or worktree operations, self-update, and queued input before switching. UI hosts can use `task.list`'s `runtime_active_count` to guard teardown while the runtime still owns active shell or subagent tasks, including tasks from sessions used before `/resume`. The `tasks` array continues to expose details only for the current session, and list filters apply only to that array.

### 6.2 Legacy lane removal (completed)

Pre-existing `~/.codelia/lanes/` and `~/.codelia/worktrees/` directories remain on disk.

- The runtime lane registry and tools, their protocol fixtures, and the TUI's multiplexer command are retired. `--initial-message` remains a public launch option.
- The [environment registry](../environment-variables.md) records the retired launch override. The [multiplexer spec](../archive/lane-multiplexer.md) and [interactive command spec](../archive/tui-lane-command-interactive.md) are historical records.

### 6.3 Phase 2 — Subagent `workspace_mode: "worktree"` & Desktop GPUI integration

1. **Subagent worktrees (implemented).** An authorized local runtime provisions a checkout from the parent checkout's `HEAD` and registers a [workspace lease](./task-orchestration.md#38-workspace-lease) before executor launch. The session must start at the primary checkout or a verified managed worktree root such as `codelia -w`. A checkout subdirectory returns `subagent_worktree_requires_checkout_root`.
   - The lease binds child requests to the task, checkout path and directory identity. The runtime combines the parent, primary and child checkout restrictions and projects the delegating checkout’s relative protected paths onto the child. Ordinary OS-account reads remain subject to Codelia's confined read policy and protected paths. Writes stay inside the child checkout. Confined shells cannot write shared Git metadata, so children leave edits uncommitted. The parent can inspect them with `git -C <worktree_path> diff`.
   - The runtime retains capacity through executor exit and checkout finalization. Forced removal is blocked while a checkout is leased to a live subagent. Shutdown and orphan recovery record HEAD and change status. Orphan recovery confirms delegated shell exit before inspecting a checkout. Hosts without worktree recovery authority leave its task record pending. Cleanup removes clean checkouts without force and preserves dirty or committed checkouts for inspection, integration and later removal via `/worktree` or `codelia worktree remove`.
   - Worktree results include `worktree_path`, `branch`, `base_sha`, `head_sha`, and `has_changes`. The protocol reserves `branch: null` for future detached subagent checkouts. [Task result contract](./task-orchestration.md#93-worktree-backed-subagent-execution-implemented)
2. **Desktop GPUI integration (planned).** The [GPUI shell](./desktop/gpui-shell.md) will consume Phase 1 `worktree.*` RPCs. [Desktop workspace management](./desktop/workspace-management.md) describes the planned workspace UX.
   - Explore offering worktree cleanup when a session is archived. Preserve dirty worktrees unless the user explicitly confirms removal or a verified snapshot can recover their changes.

---

## 7. Resolved Decisions

1. **Branch by default.** Create a unique `codelia/<slug>-<shortId>` branch. Use `--detach` to opt into a detached checkout.
2. **Dedicated setup consent.** Each `worktree.setup_command` requires its own consent with source, command, base commit, and checkout path. `/permissions trust` applies to tool rules. Confined setup uses the workspace-write profile with network access blocked. Explicit `run_host` approval is available only when `supportsRuntimeShellEscalation()` permits it.
3. **Verified Auto approve inheritance.** Inherit confined Auto approve only after verifying the managed worktree, subject to an explicit local disable. TUI/status shows `Auto approve (inherited)`.
4. **Protected file inclusion.** Accept include policy from verified user-global configuration. The copier reads the primary checkout and skips effective default, parent, host, worktree, and projected protected paths as well as Codelia credential and authority paths.

---

## 8. Acceptance Criteria & Verification Plan

Phase 1 implementation must verify all of the following with unit and integration tests:

- **Disjoint writable storage (Home & XDG)**: Built-in `write`/`edit` and confined shell writes succeed inside `worktreesDir` in **both** home (`~/.codelia-worktrees/...`) and XDG (`$XDG_DATA_HOME/codelia/worktrees/...`) layouts while `storage.root`, `configDir`, `credentialsDir`, and sibling worktree checkouts stay strictly protected.
- **Containment + `.git` inheritance checks**: Confined-shell-created linked worktrees outside `worktreesDir` (e.g., `TMPDIR`), spoofed `.git` files, and nested repos/submodules fail to inherit permissive grants (`trust_project_allows`, `full-access`, `Auto approve`), while restrictive `protected_paths` and `readonly` fail closed.
- **Parent `protected_paths` projection**: Parent, default, and host `protected_paths` protect corresponding files in the child worktree across symlinks, aliases, and absent files.
- **Hardened Git, `.worktreeinclude`, & setup safety**: Malicious `post-checkout` hooks, `core.fsmonitor`, and repo filters never run during `WorktreeService` operations; escaping symlinks, tracked/existing destination overwrites, and `.git`/`.codelia` copies are rejected; `setup_command` never auto-runs without dedicated consent.
- **Safe `isClean` & active-PID accidental-deletion protection**: Active-PID checkouts, dirty checkouts, locked checkouts, submodules, index entries marked assume-unchanged or skip-worktree, and committed branches (`HEAD !== baseSha` or advanced `refs/heads/<createdBranch>`) are preserved during ordinary removal. Git worktree locks also block forced removal; clean checkouts remove worktree + created branch + per-worktree JSON file cleanly.
- **Legacy lane removal**: Verify the docs, protocol, dependency, JS, and TUI checks after removing the retired code and fixtures.
