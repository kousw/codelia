# User-shell execution and confined sandbox environment

Status: **Partial** (POSIX/macOS/Linux implemented; Windows keeps PowerShell without `supports_shell_snapshot`, with staged follow-ups below).

## Overview

Codelia executes shell tool calls in a verified system binary matching the user's POSIX shell dialect (`zsh`, `bash`, or `posix` `sh`) using a one-time sanitized snapshot of user-defined functions, aliases, and filtered environment variables. Non-POSIX user shells (for example `fish`) harvest `env -0` only and execute commands in a POSIX fallback shell (`bash` / `sh`).

All environment handling and snapshot discovery is **language- and tool-agnostic**: the runtime never embeds hardcoded language/toolchain/cache/plugin lists (`CARGO_HOME`, `GOCACHE`, `NVM_DIR`, `oh-my-zsh`, etc.). Rules rely solely on OS, POSIX, shell-specification primitives, and existing security/credential filters.

## User-only configuration (`shell`)

Configured in user-global `config.json` only (`CONFIG_GROUP_DEFAULT_WRITE_SCOPE.shell = "global"`). Project `.codelia/config.json` and global configs located inside the active workspace are ignored by `resolveShellConfig`.

- `shell.mode`: `"user-snapshot"` (default) | `"system-bash"` (escape hatch disabling snapshots and pinning verified system Bash).
- `shell.snapshot.source`: `"auto"` (default) | `"inherit"` | `"login"` | `"none"`.
- `shell.snapshot.probe`: `"confined"` (default; readonly sandbox using the host's effective backend and `protected_paths`) | `"user"` (opt-in unconfined probe, automatically forced back to `"confined"` when the workspace contains `HOME`).
- `shell.snapshot.timeout_ms`: bounded integer `500..30000` (default `5000`).
- `shell.env`:
  - `inherit`: `"filtered"` (default) | `"core"` | `"all"`.
  - `allow`, `deny`, `set`: explicit user overrides; `deny` always wins, and shell/loader injection hooks (`BASH_ENV`, `ENV`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `NODE_OPTIONS`, `BASH_FUNC_*`, etc.) and sandbox-managed keys (`PATH`, `HOME`, `TMPDIR`, `XDG_CACHE_HOME`, `GIT_OPTIONAL_LOCKS`) are never re-enabled.

## Private environment delivery (`mxc-launcher` v4, Seatbelt, gVisor)

- **Filtering & privacy**: Confined launches scrub injection hooks, host IPC sockets (`SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`, etc.), `CODELIA_*` internal variables, secret-named keys (`TOKEN`, `SECRET`, `PASSWORD`, `KEY`, `PAT`, `AUTH`, `SESSION`, etc.), and credential-like values (`containsCredentialMaterial`), normalize UTF-8 `LANG`/`LC_*` (`en_US.UTF-8` on macOS, `C.UTF-8` on Linux), and enforce a 60 KiB cap.
- **Out-of-band launch store**: Raw filtered environment maps and env-derived readable directories (`extraReadableDirs`) are kept in a bounded process-local store (`launch-env-store.ts`) keyed by a full delivery digest (`launchEnvId`), while saved-rule authority binds to a volatile-free `envDigest`. Neither raw env values nor `extraReadableDirs` appear in `ApprovalRequest.input`, audit records, or reviewer packets.
- **Generic readable directory discovery**: Readable directories are extracted generically from filtered env paths while rejecting world-writable directories and anything crossing isolated OS boundary roots (`/`, `/tmp`, `/var/tmp`, `/run`, `/var/run`, `/var/lib`, `/nix/var`, `/proc`, `/dev`, `/sys`) in either direction.
- **`mxc-launcher` v4 (`--probe-v4`)**: Accepts a generic `env: BTreeMap<String, String>` over private FD 3 (no language-specific fields). On Linux, the launcher passes only minimal container env to `mxc-sdk` and delivers arbitrary env + workload `PATH` via a `0600` scratch file (`O_CREAT|O_EXCL|O_NOFOLLOW`) sourced and removed via absolute `/bin/rm` / `/usr/bin/rm` inside the container, keeping env values and `PATH` out of `bwrap` and `sh -c` `argv`.

## Snapshot lifecycle, sanitization, and RPCs

- **Probing**: Startup probes run inside the same readonly sandbox backend and `protected_paths` as normal confined shells (`CODELIA_SHELL_SNAPSHOT=1` set during probe; probe-synthetic keys such as `TMPDIR`, `XDG_CACHE_HOME`, and `TERM=dumb` stripped before merge). Non-zero exit, timeout, or output truncation (> 1 MiB) is rejected.
- **Sanitization**: Drops invalid identifiers, builtins/keywords, shell hooks/traps/completions (`${(v)_comps}`, `user:*` widgets, `TRAP*`, `*_functions`), unresolved autoloads, and credential-bearing definitions. Each surviving definition is parsed with `analyzeShell` to record full `argv` operations and dynamic-dispatch markers (`eval`, positional/parameter expansion `$@`/`$1`/`$var`, indirect wrappers). Per-item binary-split dry-run executes inside the same confined readonly sandbox (degrading cleanly to `env-only` if confined dry-run is unavailable — never sourcing untrusted definitions on the host).
- **Wrapper execution**: Snapshot scripts load via a `0600` per-launch file inside scratch, preserve `$# == 0` and exit codes, clean up with absolute `/bin/rm` / `/usr/bin/rm`, and exit `125` without running the user command if sourcing fails.
- **Management RPCs & TUI**:
  - Capability: `server_capabilities.supports_shell_snapshot` (omitted/false on `win32`).
  - User-initiated JSON-RPC methods (never model tools): `shell.snapshot.status`, `shell.snapshot.reload`, `shell.snapshot.set_mode`.
  - TUI command: `/shell snapshot [status|reload|off|on]`.
  - Reload preserves the previous healthy `full-snapshot` epoch if re-probing degrades to `launch-env`; epoch changes invalidate cached approval authority (`approvalAuthorityGeneration`).

## Admission, deny-taint, and Auto Review

- **Dialect-aware analysis & binding**: `analyzeShell` supports `bash`, `zsh` (marking Zsh dynamic syntax opaque), and `posix`, and records `headQuoted` so quoted command words are never alias-expanded. Simple single-line aliases expand up to depth 4 before command classification; complex, multiline, or cyclic aliases mark the invocation opaque. Non-shadowed commands remain exact-bindable while shadowed commands stay non-bindable; `stillCurrent()` re-verifies `/etc/zshenv` and `/etc/zsh/zshenv` identities for Zsh epochs.
- **Dispatch-time transitive deny-taint**: Evaluated against the live active `deny` rule set across aliases and nested functions using full `argv` matching (blocking subcommand bypasses such as `git push` inside a function, as well as forwarding wrappers like `git "$@"` whenever any shell deny rule is active).
- **Escalated (`unsandboxed`) Auto Review**: Includes external binaries, expanded simple aliases, and user-owned static snapshot functions while merging all transitive function operations into destructive/indirect classification, workspace script inspection, and reviewer evidence.

## Planned follow-ups: Windows support

Windows currently runs fixed `powershell.exe -NoLogo -NoProfile -NonInteractive -Command` (`dialect: "unsupported"`) under approval-gated `full-access` and does not advertise `supports_shell_snapshot`. Remaining Windows work is staged in three independent steps:

1. **Windows env-filter and shell portability (`win32` full-access hardening)**:
   - Make `env-filter.ts` key matching case-insensitive on `win32` so mixed-case keys (e.g. `Path` vs `PATH`, `SystemRoot`, `USERPROFILE`, `TEMP`, `TMP`) never duplicate or bypass `allow`/`deny`/injection-hook scrubbing.
   - Allow standard Windows parenthesized variable names (such as `ProgramFiles(x86)` and `CommonProgramFiles(x86)`) in `win32` env-key validation.
   - Evaluate verified `pwsh.exe` preference with fallback to `powershell.exe` and consistent UTF-8 console output encoding.
2. **Windows `env-only` user environment snapshot**:
   - Adopt the existing `EnvironmentEpoch` `state: "env-only"` model on `win32` to capture user/system environment variables without attempting unsafe POSIX-style function restoration.
   - Keep WSL sessions on the Linux/POSIX path rather than conflating WSL with native Windows.
   - Defer PowerShell function/alias snapshots and Auto Review until a dedicated PowerShell AST analyzer (`System.Management.Automation.Language.Parser`) exists for accurate deny-taint and side-effect classification.
3. **Windows confined sandbox (`mxc-launcher` / `ProcessContainer`)**:
   - Resolve the native qualification blockers tracked in [`windows-mxc-qualification.md`](./windows-mxc-qualification.md) (Node/Bun `0xC0000142` DLL initialization failure, minimal PowerShell registry/Win32k access, junctions/cross-volume identity, and pre-existing `ALL_APPLICATION_PACKAGES` ACLs).
   - Add `crates/mxc-launcher/src/windows.rs` and a `windows-mxc-backend.ts` implementation reusing the v4 generic `env` map and `LaunchEnvBundle` (`launchEnvId`), then enable `probe: "confined"` on qualified Windows hosts.
