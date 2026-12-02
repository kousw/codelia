# Remote Runtime over SSH

Status: **Stages 0 and 1 implemented. Stages 2–4 planned.** (2026-12-01)

This specification defines Codelia's remote runtime and SSH architecture, designed to unify local TUI, remote SSH TUI, future GPUI Desktop multi-workspace management, headless/scheduled automation, and Managed Agent evolution under one clean connection and lifecycle contract.

The pre-implementation baseline and the current Stage 0 and 1 behavior are recorded below. The resident runtime, desktop, and managed-agent designs describe future stages.

---

## 1. Verified Baseline & Peer Takeaways

### 1.1 Baseline on `main` (pre-Stage 0)

- **Local stdio only in the pre-Stage 0 baseline**:
  - [`packages/cli/src/index.ts`](../../packages/cli/src/index.ts) routes interactive sessions (`tui`) via `packages/cli/src/tui/launcher.ts` using `--internal-launch-context=<json>` (never env vars) and does not yet expose a `codelia runtime` subcommand.
  - [`crates/tui/src/app/runtime/launch.rs`](../../crates/tui/src/app/runtime/launch.rs) (`RuntimeLaunch`) and [`crates/tui/src/app/runtime/client.rs`](../../crates/tui/src/app/runtime/client.rs) spawn a local child process and exchange NDJSON JSON-RPC over `stdin`/`stdout`.
  - [`crates/tui/src/app/runtime/host.rs`](../../crates/tui/src/app/runtime/host.rs) (`RuntimeHost`) manages monotonic `generation: u64`, preflight (`task.list`), `initialize` + `worktree.list` verification, atomic promotion, and background child reaping for `/worktree Open`, coupled to local `RuntimeLaunch` and local `Path::canonicalize()`.
- **Single-connection lifetime coupling in `@codelia/runtime`**:
  - [`packages/runtime/src/runtime.ts`](../../packages/runtime/src/runtime.ts) reads `process.stdin` directly and calls `shutdownResources("stdin.end")` on EOF, terminating `taskManager`, `mcpManager`, `state.attachments`, and managed worktree PID ownership immediately.
  - [`packages/runtime/src/rpc/transport.ts`](../../packages/runtime/src/rpc/transport.ts) writes RPC responses and default live notifications directly to `process.stdout` (`events.live === "host"` redirects notifications only).
  - [`packages/runtime/src/runtime-state.ts`](../../packages/runtime/src/runtime-state.ts) maintains single-workspace mutable state, per-run `agent.event.seq` (`nextSequence(runId)` — excludes `run.status`), in-memory `pendingUiRequests`, and bumps `approvalConnectionGeneration` on every `setUiCapabilities()`.
  - [`packages/storage/src/session-store.ts`](../../packages/storage/src/session-store.ts) (`SessionStoreWriterImpl`) writes run logs asynchronously via `writeChain` and projects out `llm.request` and `tool.output`, so existing run JSONL logs are **not** a synchronous wire-event replay store.
- **Remote-compatible primitives and trust constraints already on `main`**:
  - Chunked attachment uploads (`attachment.upload.{begin,chunk,finish,cancel}`), bounded generated image retrieval (`image.artifact.get`), remote-safe `worktree.{list,create,remove,prune}`, and `sandbox.get`/`sandbox.set` are implemented.
  - [`packages/runtime/src/auth/oauth-utils.ts`](../../packages/runtime/src/auth/oauth-utils.ts) defaults OAuth browser mode to `"manual"` when `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` are set, which breaks if a detached daemon strips inherited env vars.
  - [`packages/runtime/src/tools/client.ts`](../../packages/runtime/src/tools/client.ts) and [`packages/runtime/src/permissions/tool-approval.ts`](../../packages/runtime/src/permissions/tool-approval.ts) grant `nativeClientUi: true` approval bypass only when `CODELIA_NATIVE_TUI_PARENT_PID === String(process.ppid)`. This does not hold over SSH or detached daemons.
  - [`packages/runtime/src/worktree/runtime-ownership.ts`](../../packages/runtime/src/worktree/runtime-ownership.ts) records a single runtime `process.pid` per managed checkout.

### 1.2 Observed Peer Agent & Remote-Dev Lessons

| System | Relevant Pattern | Concrete Adoption / Avoidance in Codelia |
| --- | --- | --- |
| **Zed Remote Dev** | Persistent workspace daemon + SSH-invoked thin stdio proxy; single active reconnect task per remote target; local draft preservation. | Adopt stateless `attach` proxy + persistent Workspace Runtime, single-owner reconnect tracking, and client-local draft preservation. Avoid automatic full binary upload in initial phases. |
| **OpenAI Codex (`app-server`)** | Unified JSON-RPC over `stdio` and `unix://`; history resync, ID dedup, stale-connection close isolation. Known operational issues after sleep/wake: stale sockets, duplicate daemon spawns, failed reattach. | Adopt `stdio` + UDS unification and stale-generation isolation; add lockfile-enforced single instance per checkout, same-`client_instance_id` auto-takeover, and `runtime_instance_id` restart detection to prevent sleep/wake races. |
| **Claude Code** | Separates developer **SSH Remote Sessions** (`~/.ssh/config`) from outbound HTTPS/WSS **Remote Control**; explicit `daemon status`/`stop` CLI. | Keep SSH workstation transport separate from future WAN/mobile relay or Managed Agent control planes; provide explicit `codelia runtime ls` / `stop`. |
| **OpenCode (`serve`/`attach`)** | Rust TUI driving TypeScript backend; explicit full-resync fallback on event queue overflow; container (`docker exec`) attach workflows. | Adopt bounded per-client queue with explicit `full_resync_required` fallback; keep `WorkspaceStream` generic over any stdio command so future `docker exec` / `kubectl exec` reuse the same path. Avoid HTTP localhost port-forwarding/CORS surface for TUI/Desktop. |
| **Cursor SDK** | Emits connection-level `reconnecting` state separately from terminal `run.status`. | Enforce strict separation of connection state, runtime liveness, and `run.status`. |

---

## 2. Target Architecture

### 2.1 Core Architectural Decisions

1. **One canonical workspace/checkout = one Workspace Runtime process**
   - `@codelia/runtime` remains single-workspace per process, preserving crash containment, OS sandbox/cwd fidelity, per-workspace MCP/subagent isolation, `.codelia/config.json` write safety, and worktree PID ownership (`claimRuntimeWorktreeOwnership`).
   - Parallel work on the same repository uses Codelia's existing Git worktree model, not multiple concurrent top-level runtimes in one checkout.
2. **No persistent host multiplexer daemon (no new SPOF)**
   - Each resident Workspace Runtime (Stage 2+) owns its own `0600` Unix Domain Socket (UDS), lockfile, and metadata JSON inside a `0700` user-owned directory.
   - `codelia runtime attach` is a **stateless per-connection stdio↔UDS bridge** that discovers or on-demand spawns the workspace runtime under a file lock.
   - Inner wire traffic stays 100% pure NDJSON JSON-RPC 2.0 generated from `packages/protocol/src/catalog.ts`.
3. **Fixed remote command + structured startup JSON on stdin (zero shell quoting)**
   - Clients invoke a constant remote command (e.g., `codelia runtime stdio --startup-from-stdin` in Stage 1; `codelia runtime attach --startup-from-stdin` in Stage 2) and send workspace path and runtime startup options as a validated Line-1 JSON startup envelope on stdin.
   - This eliminates POSIX shell-injection/quoting bugs for paths with spaces or metacharacters and satisfies the startup rule in [`runtime-environment-contract.md`](./runtime-environment-contract.md) (effective workspace root and sandbox mode are resolved before any stores, MCP, or resolvers start).
4. **Shared Rust client layer (`codelia-runtime-client`) with `WorkspaceStream` abstraction**
   - The shared Rust client crate owns `ConnectionState`, `WorkspaceStream`,
     and `RuntimeHost` (generation isolation, atomic promotion and reaping).
     The TUI drives the Stage 1 handshake, worktree preflight and verification,
     and session binding. The planned GPUI Desktop client can build on these
     transport primitives.
   - `WorkspaceStream` models a single ordered NDJSON JSON-RPC stream (`LocalSpawn`, `SshExec`, Stage 2 `LocalSocket`, future `docker exec`). If GPUI Desktop later requires single-auth multi-workspace SSH (e.g., Windows OpenSSH without `ControlMaster` or hardware-key 2FA), an optional credit-flow-controlled `SshMux` transport slots underneath `WorkspaceStream` without changing inner RPCs.
5. **Three-way lifecycle separation (first-class client contract)**
   - Clients must distinguish:
     1. **Transport connection state** (`connecting`, `handshaking`, `syncing`, `connected`, `reconnecting`, `disconnected`)
     2. **Runtime process liveness** (`runtime_instance_id` issued per runtime boot; a changed ID means the runtime restarted)
     3. **Run execution state** (`run.status`)
   - Stale EOFs, exits, and notifications from superseded connection generations are ignored.

```mermaid
flowchart LR
  subgraph Client["Local Client (TUI / GPUI Desktop)"]
    UI["TUI / Desktop UI"] --> RC["codelia-runtime-client\nConnectionState · RuntimeHost · WorkspaceStream"]
  end

  RC <-->|"NDJSON JSON-RPC\n(local stdio / ssh -T fixed cmd + stdin startup JSON)"| Entry["Target Host: codelia runtime\nStage 1: stdio | Stage 2: attach proxy"]

  Entry <-->|"Stage 2: 0600 UDS\n(0700 dir, sandbox-blocked)"| RT["Workspace Runtime (1 checkout = 1 proc)\nClientConnection × N  |  RuntimeCore"]
  RT --> WS["Workspace · Sandbox · MCP · Tasks · SQLite"]
```

### 2.2 Runtime Internal Separation (`@codelia/runtime`)

- **`ClientConnection` / `RpcTransport` boundary**:
  - Decouple **responses, live notifications, and server-initiated UI/client-tool requests** from `process.stdin`/`process.stdout`.
  - Bind connection-scoped state (`uiCapabilities`, `lastClientInfo`, `role`, outbound queue, `can_open_local_browser`) per `ClientConnection` so observer connections never bump `approvalConnectionGeneration` or invalidate an active controller's approvals.
  - **Per-connection bounded outbound queue**: Under slow WAN SSH links, coalesce/drop provisional `text.delta` and `reasoning.delta` notifications first while prioritizing RPC responses and authoritative events. If authoritative events still exceed the per-connection cap, disconnect **only that slow connection** (`resync_required`) so the agent loop and other connections never stall or OOM.
- **Explicit lifetime policy**:
  - `connection-bound`: legacy local stdio and Stage 1 direct SSH (`stdin` EOF triggers `shutdownResources`).
  - `leased` (Stage 2+): runtime survives transport disconnects; idle TTL reaps the process only when active connections, active runs, subagents, detached shell tasks, and pending interactions are all zero.

### 2.3 Protocol, Atomic Resync & Ownership (Stage 2 Contract)

- **Atomic `runtime.attach` + runtime-scoped `stream_seq`**:
  - Introduce a runtime-scoped monotonic `stream_seq` covering authoritative `agent.event` notifications, `run.status`, `interaction.*`, `task.progress`, and `goal.*` (never provisional `text.delta`/`reasoning.delta`).
  - On `runtime.attach { client_instance_id, role, takeover?, last_runtime_instance_id?, after_stream_seq? }`, the runtime atomically (within one event-loop turn) registers a paused live subscription and captures `RuntimeSnapshot` (`runtime_instance_id`, canonical workspace identity, `role`, `bound_session_id`, `active_run`, `last_terminal_run`, `pending_interactions`, applied `sandbox`, and `stream_cursor`), then delivers any replay followed by buffered post-cursor live events.
  - **3-tier replay**:
    1. Active run within bounded in-memory authoritative ring → `delta` replay (`after_stream_seq < s <= stream_cursor`).
    2. Completed run or changed `runtime_instance_id` → `RuntimeSnapshot` + `session.history`.
    3. Active run ring overflow → `full_resync_required` (snapshot restores controller role, pending interactions, tasks, and sandbox; conversation view rebuilds from flushed persisted history + live tail from `stream_cursor`).
  - Durable cross-crash replay (`runs`/`run_events` in Postgres) remains scoped to the Managed Agent stage ([`managed-agent-architecture.md`](./managed-agent-architecture.md)).
- **Idempotency for uncertain in-flight mutations**:
  - Mutating RPCs (`run.start`, `shell.exec`, `worktree.create`) carry an optional `client_request_id` (generalizing `run.steer`'s `client_steer_id`). Clients never blindly replay uncertain writes after a disconnect; they reconcile via `RuntimeSnapshot` first.
- **Controller ownership & half-open reconnect safety**:
  - Single active `controller` + `0..N` read-only `observer`s (Stage 2b).
  - **Same `client_instance_id` auto-takeover**: Prevents self-lockout when a dropped SSH link leaves the prior `sshd` connection half-open for minutes before keepalive timeout.
  - Different `client_instance_id`: rejected with `controller_occupied` unless explicit takeover or observer attach is chosen; evicted controllers receive typed `connection.revoked`.
- **Server-owned `Interaction` lifecycle & approval re-verification**:
  - Pending approvals (`ui.confirm.request`, `ui.pick.request`), prompts, OAuth steps, and `request_user_input` are owned by `RuntimeCore` independently of a single transport pipe (`request_id`, `pending | resolved | expired`).
  - **Default unattended policy (approved)**:
    - Interactive runtimes park pending interactions for a bounded grace period (**15–30 minutes default**) and **fail closed (deny)** on expiry.
    - Headless/unattended runtimes fail closed immediately (`on_unattended: "deny"`).
  - On controller change/takeover: invalidate prior approval receipts, **re-verify the execution target, current sandbox mode, and approval authority** before re-presenting, and never re-execute an already-dispatched arbitrary `client.tool.call` on a different client.

### 2.4 Security, Trust Boundaries & Feature Parity

1. **UDS sandbox escape prevention (Stage 2 mandatory ship gate)**:
   - Because sandboxed model commands execute under the same OS UID, a `0600` UDS alone does not stop a sandboxed child from connecting to the runtime and self-approving its own commands.
   - Register the runtime socket directory in Codelia's reserved `protectedPaths` ([`packages/runtime/src/permissions/runtime-resource-policy.ts`](../../packages/runtime/src/permissions/runtime-resource-policy.ts)): deny unix-socket connections in macOS Seatbelt, omit/mask the directory in Linux Bubblewrap, and **never** use Linux abstract namespace sockets.
   - Real-sandbox denial tests are a mandatory Stage 2 release gate. Document explicitly that `full-access` disables OS isolation for same-UID processes.
2. **UDS path length & `systemd-logind` resilience (Stage 2)**:
   - Place sockets under a short `0700` base directory using a short workspace hash so paths always fit within OS `sun_path` limits (104 bytes on macOS, 108 bytes on Linux).
   - Detect Linux `systemd-logind` environments (`KillUserProcesses=yes` / ephemeral `$XDG_RUNTIME_DIR`) on detach/startup and warn with actionable `loginctl enable-linger` guidance.
3. **`nativeClientUi` trust boundary & `request_user_input`**:
   - SSH authenticates only the remote OS user, never the local client binary. Remote connections must **never** receive `nativeClientUi: true` approval bypass from `client.name` or declared capabilities.
   - Retain `CODELIA_NATIVE_TUI_PARENT_PID === String(process.ppid)` strictly for legacy local direct stdio (`LocalSpawn`).
   - Apply normal approval to remote arbitrary `client.tool.call`, and migrate structured user choices (`tui_ask_user_choice`) to a runtime-owned built-in typed interaction (`request_user_input`, Stage 2a) rendered natively by TUI and Desktop.
4. **OAuth browser mode decoupled from `SSH_*` env vars**:
   - Clients declare `ui_capabilities.can_open_local_browser` (`false` for SSH/remote). `resolveOAuthBrowserMode()` forces `"manual"` (and OpenAI device-code priority) whenever `can_open_local_browser === false` or the runtime starts headless, even when a detached daemon lacks `SSH_*` env vars.
5. **Existing features over SSH**:
   - `attachment.upload.*` (`Alt+V`) and `image.artifact.get`: reused as-is; remote paths are never opened on the client OS; incomplete upload lifetimes stay distinct from finalized attachments.
   - `/worktree Open`: removes local `std::fs::canonicalize()` when connected remotely, connects a candidate SSH stream to the remote path returned by `worktree.list`, verifies `initialize` + `worktree.list`, and atomically promotes via `RuntimeHost` (Stage 1 keeps `task.list` preflight; Stage 2 detaches cleanly without killing background tasks in the prior worktree).
   - `!cmd` bang shell executes on the remote runtime under remote sandbox/approval gates with unambiguous remote target visibility in the UI; local `/image <path>` continues rejecting remote paths.
   - Status bar / header surfaces remote host, remote working directory, connection state, and runtime-confirmed applied `sandbox_mode` (`sandbox.get`).
6. **Resident default policy (approved)**:
   - Stage 2 defaults to `leased` (resident) for **remote SSH**, while keeping **local TUI** opt-in initially (with explicit detach/stop choice on exit) before evaluating default-on local residency.
7. **Multi-workspace SSH multiplexing policy (approved)**:
   - Stage 1–2 use 1 SSH exec per workspace (`WorkspaceStream`), benefiting from `~/.ssh/config` `ControlMaster` on POSIX. Single-SSH multi-workspace multiplexing (`SshMux` with frame size caps, credit flow control, and independent bridge/runtime version negotiation) is deferred to Stage 3 (GPUI Desktop) if Windows OpenSSH / 2FA multi-workspace requirements warrant it.


### Stage 0 implementation

- [Runtime startup](./runtime-environment-contract.md) supports stdio startup
  flags or a Line-1 startup envelope. Direct stdio defaults to
  `connection-bound`; SDK hosts can choose `leased`.
- [ClientConnection](../../packages/runtime/src/rpc/connection.ts) owns
  capabilities, pending server requests, and the bounded output queue.
  Provisional deltas use a lower queue threshold than confirmed frames.
  `session.history` waits for each replay write. The connection closes with
  `resync_required` if confirmed frames exceed the safety limit.
  `telemetry.get` reports backpressure and delta drops.
- [The shared Rust client](../../crates/runtime-client/src/lib.rs) owns stdio
  streams and generation promotion and reaping. The TUI drives the local
  handshake and verifies checkout identity before promoting a candidate.

### Stage 1 implementation

- Launch the TUI with `codelia --ssh <host>[:<path>]` or
  `codelia-tui --ssh <host>[:<path>]`. The destination accepts `user@host`
  and bracketed IPv6. An omitted path uses `.` on the remote host.
  Stage 1 targets POSIX hosts. The runtime reports its workspace root as an
  absolute path beginning with `/`.
  `~` and `~/` resolve against the remote account's home directory. The
  optional `--ssh-remote-cmd <cmd>` must accept the same startup envelope as
  `codelia runtime stdio --startup-from-stdin`. SSH requires non-interactive
  authentication and a verified host key in `known_hosts`. The launcher
  checks the selected TUI for SSH support before passing the private JSON
  context and explicit SSH flags ahead of the TUI argument separator. SSH
  launches skip local worktree ownership. Combining SSH with `--worktree`
  or `--prompt` fails at argument validation. Both SSH options must appear before `--`.
  [CLI parsing](../../packages/cli/src/tui/remote-options.ts) ·
  [SSH transport](../../crates/runtime-client/src/ssh.rs)
- The TUI displays the connection state, remote target with its verified
  workspace root, and sandbox values
  confirmed by `sandbox.get`. The TUI refreshes the sandbox values after
  `run.start` is accepted and when the run reaches a terminal state.
  `!cmd` executes on the remote runtime and labels
  its target. `/image <path>` resolves paths on the TUI host. Typed file
  clipboard uploads use `Alt+V` and `attachment.upload.*`.
  [Status rendering](../../crates/tui/src/app/view/ui/status.rs) ·
  [Local image preview](../../crates/tui/src/app/handlers/image_preview.rs)
- SSH writes run on a dedicated thread with a bounded queue. If the writer
  fails or the limit is reached, the TUI disconnects and pauses submissions
  whose delivery is uncertain.
- Transport EOF leaves the TUI and unsent composer draft open. The TUI
  keeps confirmed run results and timings, retires pending approvals, and
  marks an interrupted run's outcome as unconfirmed. Unsent queued prompts
  re-upload staged attachments on the next connection. Submissions with
  uncertain delivery require an explicit retry. The queue remains visible
  and can be cleared or cancelled while disconnected.
- `/reconnect` or F5 can replace a connected or disconnected SSH transport.
  The TUI retires the current generation and opens a new SSH process. It
  checks the protocol version and compares the canonical workspace root
  from `worktree.list` with the
  root recorded on the first connection. A changed root or failed session
  rebind disconnects before it can receive queued submissions. The TUI
  binds the saved session with `session.open` before enabling submissions.
  The existing transcript remains visible. An explicit startup resume
  loads history with `session.history` if the session opens. If the initial
  open fails, the TUI reports it and continues without a session.
  [Connection lifecycle](../../crates/tui/src/entry/remote_connection.rs)
- **Known Stage 1 limitation.** A half-open TCP connection can leave the
  previous `codelia runtime stdio` running until the remote `sshd` detects
  EOF and closes the runtime's stdin. A reconnect after an interrupted run
  warns that the previous runtime may still be shutting down. Both runtimes
  can write to the same session while the previous runtime is shutting down.
  The planned Stage 2a persistent runtime and controller takeover address
  this gap.
- Remote `/worktree Open` checks background tasks with `task.list` and
  validates absolute remote paths as strings. It promotes the candidate
  only when `initialize` and `worktree.list` confirm the expected checkout.
  On verification failure the source connection remains active.
  [Runtime host](../../crates/tui/src/app/runtime/host.rs) ·
  [Checkout validation](../../crates/tui/src/app/runtime/host/checkout.rs)
- SSH connections set `can_open_local_browser: false`. OAuth uses manual
  browser mode and client tools go through ordinary approval.
  [Initialize request](../../crates/tui/src/app/runtime/client.rs) ·
  [Client tool approval](../../packages/runtime/src/tools/client.ts)


---

## 3. Staged Rollout & Acceptance Gates

| Stage | Scope | Acceptance / Ship Gates |
| --- | --- | --- |
| **Stage 0: Boundary Extraction (implemented)** | `ui_capabilities.can_open_local_browser` in `catalog.ts`; `ClientConnection` / `RpcTransport` + bounded outbound queue + `lifetime` policy in `@codelia/runtime`; `codelia runtime stdio [--startup-from-stdin]` in `@codelia/cli`; shared Rust `codelia-runtime-client` crate (`WorkspaceStream`, `ConnectionState`, `RuntimeHost`, reaper) wired into `crates/tui` via `LocalSpawn`. | Zero behavioral regression on local TUI (EOF shutdown, `/worktree Open`, approvals, attachments, `check:deps`, `check:protocol`, full JS + Rust test suites). |
| **Stage 1: Direct SSH Runtime (implemented)** | `SshExec` (`ssh -T`, `BatchMode=yes`, `StrictHostKeyChecking=yes`, keepalive, fixed remote cmd + stdin startup JSON); `codelia --ssh <host>[:<path>]` + `--ssh-remote-cmd` + launch-context handoff; protocol-version skew diagnostics; status bar remote target + applied `sandbox_mode`; `/reconnect` + draft preservation + `session.open` re-bind; remote `/worktree Open`; `can_open_local_browser=false` OAuth manual mode; no `nativeClientUi` bypass over SSH. | End-to-end tests with synthetic `ssh` fixture covering spaces/metacharacters in remote `cwd`, version skew, disconnect → draft preserved → `/reconnect` + `session.open`, stale-generation EOF isolation, remote `/worktree Open` promotion & rollback, OAuth manual mode, and no `nativeClientUi` bypass. |
| **Stage 2a (planned): Resident Daemon + Reattach MVP** | `leased` lifetime + idle TTL; short `0700` dir + `0600` UDS + lockfile + metadata JSON; stateless `codelia runtime attach` + `ls`/`stop`; `runtime.attach` atomic snapshot + `stream_seq` ring replay; `client_request_id` idempotency; `InteractionRegistry` (15–30 min grace → fail closed, approval re-verification on takeover); same-`client_instance_id` auto-takeover; built-in `request_user_input`; `systemd-logind` warning; UDS `protectedPaths` OS blocking. | **6 mandatory gates**: (1) drop right after `run.start` accept never double-runs; (2) run completed while disconnected renders accurately; (3) revoked connection's approval is rejected; (4) slow connection never stalls execution; (5) real sandbox (Seatbelt/bwrap) denies UDS connect; (6) sleep/wake lockfile & stale-socket recovery prevents duplicate spawns. |
| **Stage 2b (planned): Multi-Client & Local Opt-In** | Read-only `observer` role (never advances approval generation); second-client choice UI (takeover / observe / cancel); opt-in local `LocalSocket` residency with explicit detach/stop prompt on TUI exit. | Observer cannot mutate or approve; takeover emits `connection.revoked` and re-verifies pending approvals; local opt-in cleanly detaches/reattaches. |
| **Stage 3 (planned): GPUI Desktop** | Reuse `codelia-runtime-client` for multi-workspace local + remote management; add optional `SshMux` underneath `WorkspaceStream` if Windows/2FA single-auth multi-workspace is required. | Multi-workspace local/remote tabs share one client crate; no HOL blocking across workspaces if muxed. |
| **Stage 4 (planned): Headless Automation & Managed Agent** | Headless `on_unattended: "deny"` scheduled runs; connect the same `runtime.attach` / `Interaction` / `stream_seq` / `client_request_id` contract to durable Postgres `runs`/`run_events` Loop/Sandbox Workers ([`managed-agent-architecture.md`](./managed-agent-architecture.md)). | Client contract unchanged between workstation resident runtime and Managed Agent backend. |

---

## 4. Forward Compatibility & Documentation Hygiene

- The shared Rust runtime client is documented in [Reference architecture](../reference-architecture.md).
- [UI protocol](./ui-protocol.md) documents client-initiated clipboard transfers via `Alt+V` and `attachment.upload.*`.
- Prefer CLI flags and config profiles over new `CODELIA_*` environment variables; register any test hook (`CODELIA_TEST_*`) in [`../environment-variables.md`](../environment-variables.md).

---

## 5. References

- [`ui-protocol.md`](./ui-protocol.md) — JSON-RPC wire contract and capabilities
- [`runtime-environment-contract.md`](./runtime-environment-contract.md) — Runtime host and adapter boundaries
- [`input-attachments.md`](./input-attachments.md) — Chunked attachment transfer over RPC
- [`worktree.md`](./worktree.md) — Worktree RPCs and `/worktree Open`
- [`image-generation.md`](./image-generation.md) — `image.artifact.get` remote-safe inline transfer
- [`desktop/context-and-runtime.md`](./desktop/context-and-runtime.md) — Planned desktop runtime surfaces
- [`managed-agent-architecture.md`](./managed-agent-architecture.md) — Future durable-lite split runtime
- [`agentic-web.md`](./agentic-web.md) — Durable-lite `runs`/`run_events` model
- [`../environment-variables.md`](../environment-variables.md) — `CODELIA_*` environment variable policy
