# `codelia-runtime-client` Architecture & Consumer Contract

Status: Partial (Stage 0 + Stage 1 implemented; Stage 2 UDS attach and Stage 3 optional `SshMux` are planned)
Related: [`tui-remote-runtime-ssh.md`](./tui-remote-runtime-ssh.md), [`ui-protocol.md`](./ui-protocol.md), [`protocol-codegen.md`](./protocol-codegen.md), [`desktop/context-and-runtime.md`](./desktop/context-and-runtime.md), [`../reference-architecture.md`](../reference-architecture.md)

`crates/runtime-client` is the shared Rust runtime-connection crate for both the TUI (`crates/tui`) and future native clients (including the GPUI desktop shell). Its job is to own **how a client spawns, speaks to, switches, and tears down a `@codelia/runtime` instance** without coupling to any UI framework or async runtime.

---

## 1. Design Philosophy & Non-Goals

1. **1 checkout = 1 runtime (no host-side multiplex daemon)**
   - Each workspace checkout is owned by a single `@codelia/runtime` process (locally or over SSH).
   - Multi-workspace UIs (such as GPUI desktop tabs/windows) hold **one `RuntimeHost` per open workspace checkout** rather than routing unrelated repositories through a shared remote mux daemon.
   - Workspace isolation, permissions, sandbox root, and crash domains therefore stay 1:1 with the checkout.

2. **Framework- and async-runtime-agnostic (`std`-only I/O core)**
   - `codelia-runtime-client` intentionally depends only on `std`, `serde`, `serde_json`, and `codelia-protocol` (no `ratatui`, no `gpui`, no `tokio`, no `smol`).
   - Consumers integrate it into their own event loop via a wake callback (`WakeCallback`) and non-blocking reads from `Receiver<String>`.
   - `RuntimeHost<T>` and `StdioCommandStream` share request ID counters via `Rc<Cell<u64>>`, so they are `!Send` and must be owned by a single UI/coordinator thread (e.g., the GPUI foreground thread).

3. **Transport vs. protocol vs. UI separation**
   - `crates/protocol` owns pure wire types and codecs.
   - `crates/runtime-client` owns process/SSH launch, bounded non-blocking writes, generation tracking, connection state enums, and child reaping.
   - The UI consumer (`crates/tui`, future GPUI shell) owns handshake orchestration, UI state, overlays, prompt drafts, and rendering.

4. **Non-goals**
   - Owning UI state, transcript projection, prompt queues, or approval dialogs.
   - Performing silent fallback from remote SSH to local runtime, or silently replaying uncertain writes after a transport drop.
   - Implementing policy or sandbox decisions on the client (the runtime remains the authority).

---

## 2. Responsibility Boundary (`runtime-client` vs. UI Consumers)

| Concern | Owned by `crates/runtime-client` | Owned by Consumer (`crates/tui`, GPUI) |
| --- | --- | --- |
| Process / SSH launch | `SshExecConfig::prepare/spawn`, `StdioCommandStream`, Line-1 `runtime.startup` JSON envelope, `CODELIA_NATIVE_TUI_PARENT_PID` stripping | CLI/UI target selection, launch-context handoff, user-facing config |
| Stream I/O & backpressure | `WorkspaceStream::parts()`, `RuntimeTx::send_line/next_id`, background reader thread + `WakeCallback`, dedicated `QueuedWriter` thread (64 lines / 32 MiB cap including in-flight bytes for both local and SSH streams) | Waking the UI loop / async task when new lines or errors arrive; checking `write_error()` / `try_wait()` |
| Generation & switching | `RuntimeHost<T>` monotonic `generation`, `spawn_candidate`, `spawn_ssh_candidate`, `promote`, `disconnect`, `retire`, `poll_reapers`, `shutdown`, background `ReaperHandle` (5s grace) | Deciding when to reconnect or switch worktrees; calling `retire` on failed candidates; calling `poll_reapers` periodically; dropping events from retired generations |
| Input validation & display safety | `RemoteTarget::parse/validate` (ASCII host/user, bracketed IPv6, no leading `-`), `valid_remote_absolute_path` (no `.`/`..`), `sanitize_remote_display` (strips control chars plus listed bidi/line-separator/zero-width chars) | Applying `sanitize_remote_display` to every remote-sourced label (status bar, worktree picker, errors) |
| Startup & switch handshake | Shared `ConnectionState` enum | Initial/reconnect handshake (`initialize` with `can_open_local_browser=false` on remote → `worktree.list(workspace_only=true)` root check → optional `sandbox.get` when supported → optional `session.open` when binding a session) and `/worktree Open` verification (`worktree.list` checking target path, primary root, and checkout kind) |
| Disconnect & recovery UX | Reporting EOF / `stdout_closed()` / `write_error()` / `try_wait()` | Keeping composer draft, attachment markers, terminal run status, local `/queue`; triggering explicit reconnect |

---

## 3. Core Abstractions (Implemented)

- **`WorkspaceStream` & `RuntimeTx` (`src/stream.rs`)**:
  - `WorkspaceStream` exposes `parts(&mut self) -> (&Receiver<String>, &mut dyn RuntimeTx)`.
  - `RuntimeTx` exposes `next_id(&mut self) -> String` and `send_line(&mut self, line: &str) -> io::Result<()>`.
  - `StdioCommandStream` implements `WorkspaceStream` and adds process-lifecycle methods (`try_wait`, `close`, `stdout_closed`, `write_error`, `pid`).
- **`QueuedWriter` (`src/stream/writer.rs`)**: Used by all `StdioCommandStream` instances (both local spawns and SSH streams) so a stalled child or SSH pipe never blocks the UI thread. Bounded to 64 queued lines and 32 MiB (counting the frame currently being written). Exceeding the cap or hitting an I/O error permanently retires the writer and returns `io::ErrorKind::BrokenPipe` so the caller transitions to disconnected instead of retrying.
- **`RuntimeHost<T>` & `RuntimeConnection<T>` (`src/host.rs`)**: `!Send` coordinator managing the active connection and allocating isolated candidates with monotonically increasing `generation` IDs. Public lifecycle methods are `start`, `new`, `active`, `active_mut`, `spawn_candidate`, `spawn_ssh_candidate`, `promote`, `disconnect`, `retire`, `poll_reapers`, `reaping_count`, and `shutdown` (internal reaping runs on `ReaperHandle` with a 5s stdin-EOF grace window before kill).
- **`SshExecConfig` & `RemoteTarget` (`src/ssh.rs`)**: Builds `ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=10 -- <host> <cmd>`, removes `CODELIA_NATIVE_TUI_PARENT_PID`, and serializes the ≤64 KiB Line-1 `runtime.startup` JSON envelope (`cwd`, optional `sandbox_mode`) so remote paths never pass through a remote shell parser.
- **`ConnectionState` (`src/state.rs`) & `RuntimeTarget` (`src/target.rs`)**: Shared state/target vocabulary used by TUI and planned for GPUI.

---

## 4. Consumer Invariants (Required for TUI and GPUI)

Any client integrating `codelia-runtime-client` must uphold these invariants:

1. **Single-generation acceptance**: Tag inbound messages and pending RPCs with the active `generation`. Drop any message, stderr line, or exit notice from a retired generation so stale SSH teardown never corrupts a promoted connection.
2. **No silent replay on uncertain delivery**: When `RuntimeTx::send_line` fails or `StdioCommandStream::write_error()` reports a failure, surface the disconnect and pause outbound queue dispatch. Never automatically re-send a `run.start` or approval whose delivery is uncertain.
3. **Fail-closed remote verification**:
   - Send `ui_capabilities.can_open_local_browser = Some(false)` unconditionally on remote connections (so OAuth uses device-code / manual paste and `nativeClientUi` local bypasses stay disabled).
   - On initial connect / reconnect, verify the canonical `current_workspace_root` via `worktree.list({ workspace_only: true })` and reject mismatches or non-POSIX paths.
   - On `/worktree Open`, verify the candidate via `worktree.list` (matching target checkout path, primary root, and checkout kind) before calling `promote`; call `retire` on any candidate that fails verification or is cancelled.
4. **Remote text sanitization**: Pass remote paths, host labels, worktree branches, and SSH stderr lines through `sanitize_remote_display` before rendering them in terminal cells or GUI widgets.
5. **Explicit lifecycle ownership & reaping**: Call `RuntimeHost::poll_reapers` periodically during the event loop so finished reaper threads are joined, call `retire` on failed candidates, and call `RuntimeHost::shutdown` on workspace close or app exit so child runtimes and SSH processes are not orphaned.

---

## 5. Integrating with GPUI (Planned Pattern)

Because GPUI runs UI state on the foreground executor while `WorkspaceStream` uses OS pipes and background reader/writer threads:

- **Ownership**: Hold one `!Send` `RuntimeHost<RuntimeTarget>` per open workspace `Entity` on the GPUI foreground thread (matching `1 checkout = 1 runtime`).
- **Event bridge**: Supply a `WakeCallback` that pushes a lightweight wake token onto an async channel (e.g., `async_channel`) awaited by a GPUI foreground task (`cx.spawn`). When woken, call `host.poll_reapers()`, drain `let (rx, tx) = conn.stream.parts(); while let Ok(line) = rx.try_recv() { ... }`, check `conn.stream.write_error()` / `try_wait()`, and apply updates to the workspace `Entity`. Because both local and SSH streams use `QueuedWriter`, `send_line` never blocks the GPUI foreground thread.
- **Remote worktree / workspace switching**: Opening another checkout on the same remote host either opens a new workspace tab with its own `RuntimeHost`, or uses `spawn_ssh_candidate` → candidate handshake (`worktree.list` verification) → `promote` (or `retire` on failure) for in-place switching without breaking the existing connection.
- **Connection-scoped vs. session-scoped UI**: Treat interactive dialogs (`ui.confirm.request`, `ui.prompt.request`, `ui.pick.request`), `client.tool.call`, and login flows as connection-scoped (reset on disconnect/generation change), while keeping workspace drafts, history views, and reconnect controls intact across disconnects.

---

## 6. Planned Evolution (Stage 2+)

- **Stage 2 (Resident runtime & attach/resync)**: Add a UDS-backed `WorkspaceStream` implementation (for local opt-in residency) and `codelia runtime attach` over `SshExec` without changing `RuntimeHost`'s generation/reaper contract. Add `runtime.attach` snapshot + `stream_seq` replay and `client_request_id` idempotency in the handshake layer.
- **Stage 3 (Desktop multi-workspace SSH multiplexing)**: If Windows OpenSSH or 2FA single-auth multi-workspace workflows require sharing one SSH connection across many open checkouts, introduce an optional `SshMux` transport **underneath `WorkspaceStream`** (framed with size caps and per-stream credit flow control) so GPUI workspace entities keep the exact same per-checkout `RuntimeHost` API.
