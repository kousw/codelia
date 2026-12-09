# Shell Background Execution Spec (B-035)

Status: `Implemented` (2026-03-10)

This spec defines the implemented shell-specific UX/RPC profile over the common task orchestration substrate while preserving the current "feels synchronous" UX by default.

Canonical naming/lifecycle rules now live in `dev-docs/specs/task-orchestration.md`. Historical `job` wording in older drafts should be read as `task`.

Implemented today:

- runtime shell-task lifecycle and compatibility RPCs (`shell.start/list/status/output/wait/detach/cancel`)
- task-backed agent shell follow-up tools (`shell_list`, `shell_status`, `shell_logs`, `shell_wait`, `shell_result`, `shell_cancel`, `shell_stdin_write`)
- TUI wait-mode bang execution via `shell.start + shell.wait` when supported
- in-flight detach via `Ctrl+B` when `supports_shell_detach` is advertised
- `/tasks` list/show/cancel over retained task metadata

---

## 0. Motivation

Legacy bang shell (`!cmd`) blocked until `shell.exec` returned.
For long-running commands, users need to keep working without losing command output.

Implemented UX goals:

1. Shell execution should be internally task-based (asynchronous).
2. Default behavior can still feel synchronous (wait for completion).
3. User can switch active wait to background while running (for example `Ctrl+B`).
4. Output must remain retrievable (tail/read/cached full output).

---

## 1. Scope / Non-goals

### In scope

- Task model for shell execution.
- Runtime APIs for shell task lifecycle (`start/list/status/cancel/output`).
- TUI/agent UX for:
  - wait mode (current behavior equivalent)
  - task-backed background mode where the caller does not stay attached
  - in-flight detach (`Ctrl+B`) while waiting.
- Compatibility plan with existing `shell.exec` and deferred `<shell_result>` injection.

### Non-goals (initial)

- Full interactive PTY attach session.
- Raw-byte/base64 stdin, terminal resize/control, or a Core-to-UI stdin RPC.
- Arbitrary job dependency graph or scheduling policy.
- Cross-device distributed job execution.

---

## 2. UX Contract

### 2.1 Execution modes

Current shipped surfaces expose two relevant modes:

- **Wait mode (default bang flow):** TUI starts a shell task and waits until terminal status.
  - User experience is similar to the old synchronous `shell.exec` flow.
- **Detached-wait mode:** the caller starts a shell task and does not stay attached.
  - The agent-facing `shell` tool exposes this as `detached_wait=true`.
  - In TUI bang flow, the implemented user path is in-flight detach (`Ctrl+B`) rather than a separate "start detached" command.
  - This detaches the wait only; the runtime still owns the child process, so it is not a persistence/daemonization mechanism.

### 2.2 In-flight detach (`Ctrl+B`)

When TUI is waiting on a shell task:

- `Ctrl+B` detaches UI wait from that task.
- Task continues in runtime.
- TUI returns to normal composer input.
- TUI logs `Detached shell task <task_id> (running in background)`.

### 2.3 Post-detach task operations

TUI currently exposes this minimal command surface:

- `/tasks` (summary list)
- `/tasks show <task_id>` (status + preview)
- `/tasks cancel <task_id>`

The runtime/agent shell surfaces already support output retrieval (`shell.output`, `shell_logs`, cache-backed results). A dedicated TUI `/tasks tail <task_id>` command can remain follow-up polish if needed.

### 2.4 Agent-facing managed stdin

The agent-facing `shell` tool defaults to `stdin_mode="closed"`, preserving
immediate EOF. `stdin_mode="pipe"` is valid only with `detached_wait=true`.
The originating agent session can then call `shell_stdin_write` with the task
`key`, UTF-8 `text`, optional `append_newline`, and optional `close`.

Each encoded write is capped at 64 KiB and serialized per task. Completion is
reported only after the writable callback; stalled backpressure times out after
30 seconds and invalidates stdin. Writes require a live handle owned by the
current runtime and, when recorded, the same `parent_session_id`. Output and
completion remain separate through `shell_logs` and `shell_wait`.

### 2.5 Opt-in sandboxed PTY (`pty=true`)

The agent-facing `shell` tool supports an opt-in `pty=true` flag for TTY-dependent commands (programs checking `isatty`, interactive prompts, progress/REPL flows) on POSIX backends that declare `supportsPty` (macOS Seatbelt/MXC and `full-access` POSIX user shells).

- PTY allocation is executed **inside** the OS sandbox via the verified `codelia-helper pty` subcommand (`posix_openpt` / `setsid` / `TIOCSCTTY`), so all filesystem, protected-path, and network restrictions remain enforced.
- Under PTY, child `stderr` is merged into `stdout` by the terminal driver; when `stdin_mode="closed"`, child `stdin` is bound to `/dev/null` (with `GIT_TERMINAL_PROMPT=0` if unset) so stdin readers receive immediate EOF while `stdout`/`stderr` and `/dev/tty` remain attached to the PTY. Interactive writes continue to use `detached_wait=true` + `stdin_mode="pipe"` + `shell_stdin_write`.
- `codelia-helper pty` multiplexes PTY I/O via a single `poll` loop with bounded per-tick drains and a bounded outbound queue, escalates `SIGTERM` to child-group `SIGKILL` within 800ms (faster than the runtime's 2s force-kill window), terminates the child group on parent death (`EPIPE` / `getppid` change), and re-raises terminating signals so `signal` metadata stays consistent with non-PTY launches. (On macOS without a PID namespace, descendants that explicitly create a new job-control process group share the same cleanup limitation as non-PTY launches; programs that open `/dev/tty` directly under `stdin_mode="closed"` still terminate via command timeout.)
- PTY launches are always scheduled with `exclusive` concurrency, never bypass approval via `localRead` or saved launch rules (workspace confined Auto approve applies to ordinary confined PTY launches just like other confined launches), and are rejected for `child_agent` and `mcp_service` origins.
- Unsupported backends (Linux MXC Bubblewrap until live Linux CI e2e verification is added, Linux gVisor `runsc`, Windows) fail closed with `sandbox_unavailable` when `pty=true` is requested. Full TUI terminal-attach / raw binary resize RPCs remain out of scope.

### 2.6 Large-output spill and rolling retention

Shell execution never sends `SIGTERM` merely because a command emits large output:

- Per-stream capture stays in memory up to 4 MiB, then spills to a private `0600` file under the cache store's same-filesystem spill directory up to a 64 MiB prefix cap.
- If output exceeds 64 MiB, the full 64 MiB prefix stays on disk (monotonic retention) while a rolling 512 KiB tail is tracked in memory and appended with an explicit omission marker on completion before atomic `saveFile` commit into `tool_output_cache`.
- Live `shell_logs` / `shell.output` reads during execution report accurate total bytes, total lines, and absolute line offsets via `readOutputSnapshot`.
- If disk spill fails (e.g. `ENOSPC`), capture degrades safely in memory to bounded rolling retention without killing the running command; temporary spill directories are cleaned up on exit/cancellation and dead-PID orphans are swept automatically.

---

## 3. Execution Model

Runtime treats every shell run as a task with stable identity.
Persistent services that must survive runtime exit are out of scope for this task model and should use explicit shell-native out-of-process techniques instead.

Task states:

- `queued` (optional)
- `running`
- `completed`
- `failed`
- `cancelled`

Task record (minimum):

- `task_id`
- `command`
- `cwd`
- `started_at`
- `ended_at?`
- `exit_code?`
- `signal?`
- `stdout_cache_id?`
- `stderr_cache_id?`
- truncation metadata

Output policy:

- small output inline in status/result using stream-named `stdout` / `stderr` fields
- successful terminal shell results may suppress `stderr` by default to stay compact; explicit stream reads use `shell_logs`
- large output persisted in tool-output cache, retrieved by reference

---

## 4. Protocol Surface

Runtime/TUI compatibility uses these `shell.*` RPC methods (UI -> Runtime):

1. `shell.start`
   - starts a shell task, returns `task_id` immediately
   - accepts timeout values above 300 seconds; if `timeout_seconds` is omitted, the shell task runs until completion, cancellation, or runtime exit
2. `shell.list`
   - returns recent shell tasks and state summary
3. `shell.status`
   - returns single-task detail
4. `shell.output`
   - paged/tail output retrieval
5. `shell.cancel`
   - cancel running shell task
6. `shell.wait`
   - wait for terminal status with timeout semantics
   - `wait_timeout_seconds` default 120, max 300
   - if the wait window expires first, return current task info with `still_running: true`
7. `shell.detach`
   - detach active wait without cancelling the underlying shell task

### 4.1 Capability flags

Extend server capabilities:

- `supports_shell_tasks?: boolean`
- `supports_shell_detach?: boolean`

---

## 5. Compatibility with existing `shell.exec`

Current `shell.exec` is implemented and used by bang flow.

Compatibility policy:

- Keep `shell.exec` in phase 1 for older clients.
- Runtime may implement `shell.exec` as wrapper behavior over the shell task substrate.
- New TUI path should prefer shell task APIs (`shell.start` + optional `shell.wait`).
- The existing `shell.exec` confirm bypass remains limited to the UI-origin bang path (`origin=ui_bang`) and must not leak into agent-originated shell tasks built on the same substrate.

---

## 6. Deferred `<shell_result>` Integration

Deferred injection rules stay compatible:

- If user waits and command completes before next prompt, enqueue normal `<shell_result>`.
- If detached/background shell task completes later, user can:
  - explicitly inject selected task result, or
  - use a helper command that appends the latest completed task summary.

Initial recommendation: explicit injection to avoid accidental context pollution.

---

## 7. TUI State Notes

The shipped TUI keeps equivalent state for an active shell wait, pending deferred shell results, and recent task interactions.

Key handling:

- `Ctrl+B` is active only when an attached shell wait exists and the runtime advertises `supports_shell_detach`; it issues `shell.detach { task_id }`.
- Outside shell wait, keep existing key behavior unchanged.

---

## 8. Runtime Behavior Notes

- Shell task execution reuses existing shell runner and sandbox constraints.
- Cancellation maps to process group termination where supported.
- Persist `executor_pid` / `executor_pgid` so crash recovery can terminate orphaned shell tasks.
- Task metadata retention should be bounded (LRU/time window) to avoid unbounded memory growth.
- Long output should always be recoverable via cache IDs while respecting size limits.
- Opt-in piped stdin is runtime-local and never persisted. Cancellation,
  timeout, process exit, runtime shutdown, backpressure timeout, and explicit
  close invalidate the writable handle idempotently.

---

## 9. Test Plan

### 9.1 Runtime tests

- `shell.start` returns `task_id`, state transitions to `running`.
- completion path stores status/output metadata plus persisted executor identifiers needed for recovery.
- `shell.cancel` transitions running shell task to `cancelled`.
- `shell.output` paged/tail retrieval works with cache-backed output.
- `shell.detach` detaches wait without cancelling the underlying shell task.
- agent `shell_stdin_write` enforces pipe opt-in, per-call size, write ordering,
  close, live-runtime ownership, and originating-session ownership.

### 9.2 TUI tests

- wait mode behaves equivalent to legacy synchronous UX.
- `Ctrl+B` while waiting detaches and restores composer usability.
- detached shell task remains visible in `/tasks`, can be inspected/cancelled from TUI, and remains retrievable through shell/task output surfaces.

### 9.3 Compatibility tests

- legacy `shell.exec` callers still function.
- mixed old/new capability negotiation degrades safely.

---

## 10. Implementation Summary

1. Runtime ships the common task substrate plus shell-specific `shell.*` compatibility APIs behind capability flags.
2. TUI wait mode uses shell tasks when `supports_shell_tasks` is available.
3. `Ctrl+B` performs in-flight detach via `shell.detach` when `supports_shell_detach` is available.
4. Legacy `shell.exec` remains for older clients and compatibility paths.

---

## 11. Related docs

- `dev-docs/specs/task-orchestration.md` (canonical substrate/lifecycle/naming)
- `dev-docs/specs/tui-bang-shell-mode.md`
- `dev-docs/specs/ui-protocol.md`
