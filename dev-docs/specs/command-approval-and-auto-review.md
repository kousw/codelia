# Sandbox and command approval

Codelia defaults to `workspace-write` with explicit confirmation. The sandbox setting determines what a running command and its descendants can access. Command approval determines whether the runtime may start that invocation. This document describes the **implemented local runtime**. The [permission request proposal](./permission-model.md) covers one-command escalation and its rollout.

For settings and examples, see the [English guide](../../docs/command-approval.md) or [Japanese guide](../../docs/command-approval.ja.md). For a walkthrough of the runtime, executors and OS boundary, see the [illustrated design](./command-approval-implementation.html) ([Japanese](./command-approval-implementation.ja.html)).

## Running a command

Suppose the user asks to run the tests. With Auto approve enabled for this workspace, the local parent agent can launch `cargo test -p parser` in the current sandbox. This takes one launch, no confirmation and no model call. A test may create cache files wherever that sandbox permits writes. A missing dependency can still cause the test to fail when it tries to connect to a registry.

| At admission | Runtime action |
| --- | --- |
| Invalid request, missing ownership or registration, explicit deny, host ceiling exceeded, or required isolation unavailable | Reject before execution. A deny that requires shell analysis must be enforceable on the whole request. |
| The operation needs an additional write grant within the host ceiling | Existing directory-scoped `additional_write_roots` (outside the workspace or targeting a home dot-directory, excluding filesystem roots, Codelia config and credentials, and paths overlapping the running installation or trusted launchers and helpers) route through the configured Auto approve reviewer when active and fall back to human confirmation otherwise. Remembered commands and workspace confined auto-launch never grant extra write roots. |
| Local parent shell requests `escalation: "unsandboxed"` from `readonly` or `workspace-write` | Launch this one invocation as the login user; the next launch is confined again. The request adds `invoke shell.unsandboxed`, which is never granted ahead of time, matched by saved or configured allows, or covered by workspace confined auto-launch. When Auto Review is active in granted `workspace-write` with no configured `protected_paths`, parsed (`!analysis.opaque`, with `opaqueReason` absent or `"unrestricted_program"`), non-destructive, non-indirect commands whose interpreter scripts (if any) resolve to inspectable non-protected workspace files route through Auto Review and fall back to human confirmation on deny/defer; `readonly`, ungranted `workspace-write`, explicit confirmation mode, configured `protected_paths`, unparsed commands (`analysis.opaque`), other opaque reasons (e.g., unbound working-directory changes), and destructive or indirect invocations stay strictly human-confirmed. Child agents, stdin `pipe`, combination with `additional_write_roots`, and hosts that supply custom shell/approval adapters or host `protectedPaths` are rejected. A session already in `full-access` ignores the field. [Routing order](../../packages/runtime/src/permissions/route.ts) · [Escalation tests](../../packages/runtime/tests/shell-escalation.test.ts) |
| Local parent shell, current enforced isolation, workspace Auto approve enabled | Allow this invocation once. An unknown executable or partially understood shell program can qualify when all mandatory checks pass. |
| Ordinary read, owned task lookup, or an applicable allow in explicit confirmation mode | Decide locally using the registered operation, operands and effective authority. |
| Explicit confirmation with no applicable allowance | Show the command and effective permissions. A client without a confirmation channel receives a reason and the command stays unstarted. |

The runtime binds its decision to the request and rechecks it immediately before dispatch. Child agents remain subject to their delegated ceiling. An SDK host may supply its own reviewer for registered categories. MCP services and host executors have their own execution boundaries. The workspace setting applies specifically to the confined local parent shell. [Routing order](../../packages/runtime/src/permissions/route.ts) · [Shell admission](../../packages/runtime/src/permissions/shell-approval.ts) · [Regression tests](../../packages/runtime/tests/confined-auto-launch.test.ts)

Confined directory-entry mutations and MCP environment delivery use a verified
`codelia-helper` outside writable sandbox roots. The stdio MCP launcher binds the
helper identity to the approval and passes configured values in a private stdin
frame before protocol traffic. The runtime rejects a launch if the helper is
unavailable or its identity changes before dispatch. When Linux MXC would
otherwise omit the helper, it bind-mounts just the verified executable read-only
for the invocation. Protected paths remain masked.

Standalone builds require the embedded SHA-256 for `codelia-helper`. On Windows,
npm installs rely on the version-matched platform package and the installation's
ACLs for ownership and write protection. The synchronous file metadata API does
not expose Windows owners or DACLs, and the credential ACL probe launches
PowerShell and enforces a policy specific to private credential storage.

## What the sandbox protects

| Mode | Read | Write | Direct network |
| --- | --- | --- | --- |
| `readonly` | Ordinary user-readable files, including outside the workspace | Private scratch space | Blocked |
| `workspace-write` | Same | Approved workspace, local Git metadata outside protected entries, and private scratch space | Blocked |
| `full-access` | Login user's access | Login user's access | Login user's access |

Explicit `full-access`, or one approved escalation, switches off OS isolation for the launched process tree, which inherits the runtime environment. Startup approval and host ceilings still apply. Under `workspace-write`, an investigation profile can further narrow a particular launch. Changes are live. A failed command can leave earlier edits in place, and an ordinary test or script can delete uncommitted work.

Under confinement, the project's `.codelia/` is read-only to the agent. Built-in file tools keep Git administrative paths read-only. A `workspace-write` development shell on a backend that declares `supportsAbsentPathDenial` (currently macOS Seatbelt/MXC) gets the Git write scope for the workspace-root repository only (linked worktrees require a verified bidirectional `worktrees/<name>/gitdir` back-pointer; nested `.git` pointers under `cwd` stay read-only): its Git directory and common directory become writable (`gitWriteRoots`), while `gitProtectedPaths` stay read-only, including absent names, symlink targets, and absent `objects/info` create-protection — `config`, `config.worktree`, `hooks/`, `commondir`, `gitdir`, `objects/info/(http-)alternates`, `remotes/`, `branches/`, `modules/`, existing `worktrees/*/{gitdir,commondir,config.worktree}` and a linked worktree's `.git` marker. Backends without `supportsAbsentPathDenial` (such as Linux gVisor) keep `.git` read-only rather than removing entries after exit. Refs and history are therefore not protected by the OS boundary where the Git write scope applies. Confined shells use the login `HOME` (read-only outside grants) with private `TMPDIR` / `XDG_CACHE_HOME`, and Seatbelt allows pseudo-terminals created inside the sandbox (existing terminals: ioctl only). [Git write scope](../../packages/runtime/src/permissions/git-metadata.ts) · [Comparison](../comparisons/sandbox-git-home.md) When a write grant includes the user's home directory (`~`), ordinary files and folders remain writable in `workspace-write` (on Linux gVisor, `~` itself is mounted read-only while existing ordinary children are bind-mounted writable), while top-level dot-entries (`~/.*`, existing and future, plus symlink targets) and macOS `~/Library` are read-only by default across Seatbelt, Linux gVisor, and built-in/delegated file tools. Built-in `write`/`edit` keep home dot-entries read-only; shell commands can request write access to an existing external or home dot-directory via `additional_write_roots`. The runtime can write its own settings through management operations. Codelia's own credential directory (`<configDir>/credentials/`, plus legacy root `auth.json` and `mcp-auth.json`) is included in default protected paths (denied to confined shells and built-in file tools; see [auth spec](./auth.md#93-sandbox-read-protection-windows-acls-and-configjson-secret-boundary)). `config.json` remains read-only, and Git configuration, ordinary `.env` files, and other user-readable credential files can be read by default. Operators can deny both reads and writes to named paths using `protected_paths` in user-owned `projects.json`; hosts can add `approvalProtectedPaths`. The effective private paths include both sources. User-owned settings can be read and updated through management operations when the user's home is the workspace, provided the target is the canonical default reserved storage with verified ownership, directory permissions, ancestor checks, and no symlink redirection. Non-home workspace overlaps, redirects, and arbitrary overrides inside an active workspace remain rejected. When project `.codelia/config.json` resolves to the same file as the global `config.json`, runtime treats it once as the `global` layer and rejects `project`-scoped config/permission-rule writes with a message directing callers to `global`. [Configuration](../../docs/command-approval.md#shell-execution) · [Storage layout](./storage-layout.md)

Existing hard links share file contents. Editing an ordinary workspace file in place can change a name outside the workspace. The standard macOS development shell supports local Git clones that share objects: editing a pre-existing writable alias of an object may affect the source repository. Built-in file tools check the specific destination and reject writes to Git metadata aliases. Git configuration, hooks, refs, runtime control files and designated private paths retain their separate protections. Verification checks control files and their aliases without traversing session logs, caches or the entire shared object store. [Git metadata handling](../../packages/runtime/src/permissions/git-metadata.ts) · [Platform evidence (Japanese)](./command-approval-reference.ja.md#実際のシェルで確認した結果)

## Shell rules and saved allowances

The unit of approval is the original shell program. For example, a supported finite loop over `a.txt` and `b.txt` with `wc -l "$file"` can be checked against both operands. A matching deny stops the entire program before the first iteration. The runtime neither launches the loop keywords independently nor records them as commands.

In explicit confirmation mode a trusted hand-written `permissions.allow` can cover a bound invocation such as `cargo test` with trailing arguments. When someone chooses **Set up future allowance**, the model may suggest an exact match or a prefix. The runtime validates it against the actual invocation, shows its scope, and saves it only after confirmation. If suggestion generation fails, an eligible command can still be saved as an exact match. Composite shell programs cannot be saved this way. A saved launch rule binds the executable, argument match, working directory and effective authority. Additional authority requires another decision. Personal tool-only allowances such as `webfetch` are stored separately under `remembered_tool_allows`. [Configuration schema](../../docs/reference/config.md#permissions) · [Matching details (Japanese)](./command-approval-reference.ja.md#シェルの解析と保存)

## Confirmation and review

In the local TUI, **Enable in this workspace** enables confined launches. **Follow chat provider** and **Custom model** also set the model route. The workspace setting is independent of reviewer availability. An old global model selection carries forward as a preference. Each new workspace needs its own opt-in. If an enabled workspace's policy can no longer be verified, new automatic launches stop. Use `/auto-approve status` to inspect both states and `/auto-approve off` to restore explicit confirmation here.

A confirmation shows the command and the reason for asking. A sensitive preview can be withheld with an explanation. **Run once** applies to the displayed command and authority. Requesting a suggestion for future use sends the checked command words and request ID. The suggested text cannot by itself create an allowance. [Model routes and diagnostics](../../docs/command-approval.md#auto-approve)

When a host delegates a decision to a reviewer, the evidence includes the accepted user input or active goal, applied Steers and the bound invocation. Earlier consent requires original messages from the same session, workspace and effective directory. A reply such as “go ahead” requires a verifiable proposal and matching target, destination and effects. Quoted text, tool output, attachments and assistant summaries cannot grant authority. Runtime-side sharing checks apply before transmission. Steer, cancellation and authority changes invalidate pending decisions before consumption. Technical failures are distinguishable from model denial and produce an `approval.review_failure` record during an active run. [Evidence construction](../../packages/runtime/src/permissions/review-evidence.ts) · [Conversation archive](./conversation-archive.md) · [Failure diagnostics](../../docs/command-approval.md#finding-a-failed-review)

## Settings and migration

The runtime resolves the sandbox setting from the CLI, environment, workspace entry and global default, in that order. Within a layer the new spelling wins. Legacy `minimal` becomes `readonly`. Legacy `trusted` becomes `workspace-write` and carries forward trust in shared project allows at its original scope. Legacy `full-access` starts in `workspace-write` until the user explicitly selects the new `full-access` setting.

Existing deny rules take effect immediately. Personal allows apply from verified user settings. Shared project allows apply after inherited or explicit trust. With `/permissions trust` the user inspects the current rules and accepts future edits for the workspace. Explicit `/permissions untrust` overrides inherited trust. The decision lives in user-owned `projects.json` under `projects[normalized root].trust_project_allows`. [Migration examples](../../docs/command-approval.md#existing-settings)

Desktop clients check `supports_sandbox_mode_management` and call `sandbox.get` for the next run's mode, its source, the active mode, available choices and any lock reason. `sandbox.set` persists a workspace change while idle and invalidates the cached agent for the next run. A CLI or environment override can lock this choice. [RPC contract](./ui-protocol.md#workspace-sandbox-rpc) · [Desktop menu](./desktop/context-and-runtime.md#workspace-sandbox-menu)

The standalone runtime puts the entire canonical version directory in the
workspace read-only policy, protects hard links to its files, and denies
additional write roots that overlap it. Confined shell and file mutations
require the running executable's real path to reside in `bin/` beside the
version directory's `libexec/`. The runtime rechecks the layout before
updating a file after approval. The standalone MXC launcher must pass the
installed binary trust checks and match the SHA-256 embedded at build time.

## Platform coverage

| Platform | Confined local execution |
| --- | --- |
| macOS | Seatbelt by default. On arm64, `CODELIA_MAC_SHELL_BACKEND=mxc` selects the packaged Rust helper. Local installation and launch have been exercised for the CLI and standalone SDK. |
| Linux | Packaged MXC Bubblewrap helper (`bwrap >= 0.5.0`, unprivileged user namespaces, isolated network namespace, seccomp, private `/tmp` and `/run`) by default on x64 and arm64. `CODELIA_LINUX_SHELL_BACKEND=gvisor` selects the rootless gVisor `runsc bwrap` fallback (which also blocks pathname Unix sockets inside bind mounts via `--host-uds=none`). An absent protected mountpoint or an unenforceable profile prevents launch. |
| Windows | Native MXC ProcessContainer is under evaluation. No default confined host configuration is qualified. Existing host ACLs and named IPC are part of qualification. [Qualification procedure](./windows-mxc-qualification.md) |

MXC is the planned common local execution API. Adoption remains gated per platform. Destination-limited proxying, snapshot-based rollback and cloud gVisor workers are future work. [MXC evaluation (Japanese)](./command-approval-reference.ja.md#mxc-evaluation) · [Worker isolation](./sandbox-isolation.md)
