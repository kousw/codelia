# Remote Runtime over SSH

Status: `Proposed` (2026-11-30, under architectural review; supersedes the 2026-02-15 draft)

This document records the verified current state of Codelia and peer coding agents, outlines a provisional high-level direction for running a Codelia runtime on a remote host over SSH while keeping clients local, and enumerates architectural considerations and open questions to settle before detailed wire-protocol design and implementation.

Nothing in Sections 2–4 describes implemented remote transport behavior yet.

---

## 1. Verified Current State (as of 2026-11-30)

### 1.1 Codelia `main` baseline

The following facts are verified against current `main`:

- **No SSH runtime transport exists on `main`**:
  - [`packages/cli/src/index.ts`](../../packages/cli/src/index.ts) routes interactive sessions (`tui`) through `packages/cli/src/tui/launcher.ts`, passing bundled runtime launch metadata via `--internal-launch-context=<json>` (never via environment variables).
  - There is currently no standalone `codelia runtime` subcommand in `packages/cli/src/index.ts` (current actions are `help`, `version`, `auth`, `mcp`, `session`, `update`, `worktree`, `prompt`, `tui`).
  - [`crates/tui/src/app/runtime/launch.rs`](../../crates/tui/src/app/runtime/launch.rs) (`RuntimeLaunch`) resolves a local child process (bundled runtime, repo dev invocation, or `CODELIA_RUNTIME_CMD`/`CODELIA_RUNTIME_ARGS`), and [`crates/tui/src/app/runtime/client.rs`](../../crates/tui/src/app/runtime/client.rs) communicates over NDJSON JSON-RPC on `stdin`/`stdout`.
- **Existing connection-generation scaffolding in TUI**:
  - [`crates/tui/src/app/runtime/host.rs`](../../crates/tui/src/app/runtime/host.rs) (`RuntimeHost`) already manages a `RuntimeConnection` with monotonic `generation: u64`, preflight validation (`initialize` + `worktree.list`), atomic promotion, and background reaping of superseded child processes (built for in-TUI `/worktree Open`). However, spawning is still coupled to local `RuntimeLaunch` (`initial_command` / `respawn_command(cwd)`).
- **Single-connection lifetime coupling in `@codelia/runtime`**:
  - [`packages/runtime/src/runtime.ts`](../../packages/runtime/src/runtime.ts) reads NDJSON directly from `process.stdin` and registers `process.stdin.once("end", () => shutdownResources("stdin.end"))`, which tears down `taskManager` (shell and subagent tasks), `mcpManager`, `state.attachments`, and managed worktree PID ownership as soon as stdin closes.
  - [`packages/runtime/src/rpc/transport.ts`](../../packages/runtime/src/rpc/transport.ts) writes responses and default live notifications directly to `process.stdout` (only `events.live === "host"` routes notifications to an injected `eventSink`, while request responses still write to `process.stdout`). It tracks `transportBackpressureEvents`.
  - [`packages/runtime/src/runtime-state.ts`](../../packages/runtime/src/runtime-state.ts) already assigns monotonic per-run `seq` numbers (`nextSequence(runId)`) on `agent.event` notifications, tracks `pendingUiRequests` in memory, and increments `approvalConnectionGeneration` (aborting active receipt scopes) inside `setUiCapabilities()` on `initialize`.
  - [`packages/protocol/src/catalog.ts`](../../packages/protocol/src/catalog.ts) currently defines `run.status` as a server-to-client notification only; there is no pull-based runtime/run state snapshot or event replay RPC yet.
- **Remote-compatible primitives already implemented on `main`** (superseding parts of the 2026-02-15 draft):
  - **Chunked attachment transfer (`attachment.upload.{begin,chunk,finish,cancel}`)**: Implemented behind `supports_attachment_upload` and `attachment_upload_limits` ([`input-attachments.md`](./input-attachments.md)). The TUI reads local clipboard images or copied files on explicit `Alt+V`, stages immutable bytes locally, and uploads chunks to the runtime on submission. This eliminates the primary need for the 2026-02-15 draft's runtime-initiated `ui.clipboard.read` broker.
  - **Generated image retrieval (`image.artifact.get`)**: Transfers bounded inline PNG `data_url` payloads explicitly over RPC (explicitly designed for local and SSH clients rather than exposing runtime-host paths; [`image-generation.md`](./image-generation.md)). Local `/image <path>` rejects URLs and non-local/SSH paths ([`crates/tui/src/app/handlers/image_preview.rs`](../../crates/tui/src/app/handlers/image_preview.rs)).
  - **Remote-safe worktree RPCs & local-only respawn guards**: `worktree.{list,create,remove,prune}` execute on the runtime host behind `supports_worktree_management` ([`worktree.md`](./worktree.md)). In-TUI `/worktree Open` (local runtime respawn) is already gated off when `CODELIA_RUNTIME_CMD` overrides the runtime, on a remote runtime, or when `CODELIA_SANDBOX_ROOT` is set.
  - **SSH-aware OAuth defaults**: [`packages/runtime/src/auth/oauth-utils.ts`](../../packages/runtime/src/auth/oauth-utils.ts) detects `SSH_CONNECTION`, `SSH_CLIENT`, or `SSH_TTY` and defaults OAuth browser mode to `"manual"`, and OpenAI auth (`packages/runtime/src/auth/resolver.ts`) prioritizes device-code login when browser mode is `"manual"`.
  - **Runtime-confirmed sandbox visibility**: `sandbox.get` and `sandbox.set` expose both effective/configured and currently applied sandbox modes behind `supports_sandbox_mode_management`.
- **Historical context**:
  - An unmerged prototype branch (`origin/codex/implement-tui-remote-runtime-ssh`, commit `ad2ee13a`, 2026-02-23) explored direct `ssh` transport, `ui.clipboard.read`, and conditional remote bootstrap scripts. It predates the TUI TEA refactor, `crates/protocol` codegen, `sandbox_mode`, `worktree.*`, and `attachment.upload.*`, and is treated as historical context only.
  - [`ui-protocol.md`](./ui-protocol.md) still contains two historical planned references to `supports_clipboard_read` / `ui.clipboard.read`; those should be reconciled once the revised direction is finalized.

### 1.2 Observed Peer Coding-Agent Patterns (as of late 2026)

Publicly verifiable patterns across peer tools fall into three architectural families:

| Peer / System | Observed Architecture (fact-based) | Key Operational Takeaways |
| --- | --- | --- |
| **Zed Remote Development** | Local `ssh` binary reading `~/.ssh/config` with `ControlMaster` multiplexing; persistent remote server daemon (`~/.zed_server/`) paired with an SSH-invoked stdio proxy mode that auto-starts or attaches to the daemon. Tracks one active client/reconnect task per remote target (`ActiveRemoteClients`, cancelling superseded reconnect tasks; e.g. `zed-industries/zed` PR `#67336`). | Decoupling SSH pipe lifetime from remote daemon lifetime lets work survive network drops without opening TCP ports; single-owner reconnect tracking prevents racing reconnect loops. |
| **OpenAI Codex (`codex app-server`)** | Backend server (`app-server`) supports `stdio`, WebSockets, and Unix domain sockets (`unix://`), with a daemon mode (`app-server daemon`) on macOS/Linux so clients can attach independently of a single pipe. Cloud/remote reconnect work (`openai/codex` PR `#63211`, PR `#63441`) syncs history on reconnect, deduplicates live items by ID, preserves unsent drafts, and ignores stale `ThreadClosed` notifications from superseded connections. | Transport-agnostic server core plus Unix sockets cleanly unifies local multi-client attach and SSH attach; stale-connection close isolation and state reconciliation are essential to avoid corrupting active UI state. |
| **OpenCode 2.x** | Persistent background service (`opencode serve` / `opencode attach`) backed by SQLite state; native Rust CLI/TUI connects to the TypeScript backend service, starts it on demand, and falls back to full resync when SSE queues overflow (`anomalyco/opencode` PR `#63477`). | Demonstrates Rust-TUI-to-TypeScript-backend persistent service architecture with explicit overflow resynchronization. |
| **Claude Code** | Separates **SSH Remote Sessions** (local desktop UI using `~/.ssh/config` to execute engine/tools remotely) from **Remote Control** (outbound-only HTTPS relay for browser/mobile access without inbound ports). | Distinguishes developer workstation-to-host SSH execution from WAN/mobile relay topologies instead of forcing one mechanism to solve both. |
| **VS Code Remote-SSH / Qwen Code (`qwen serve`)** | Port-forwarded or localhost HTTP/WebSocket backend server (VS Code also uploads a full `~/.vscode-server` runtime bundle; `qwen serve` enforces origin/token checks). | Convenient for browser/webview UIs, but adds local port management, token/origin auth surface, and heavier remote bootstrap/zombie cleanup compared to Unix sockets + SSH stdio proxying for CLI/TUI/native clients. |
| **Cursor SDK (1.5.0)** | Emits connection-level `reconnecting` state with attempt counters separately from terminal `run.status` (release notes 2026-11-24). | Transport interruption should never be conflated with run failure/cancellation. |

---

## 2. Provisional High-Level Design Direction

> [!NOTE]
> The phased model below is a **working baseline for architectural review**, not a locked specification. Alternative topologies (such as daemon-first vs. direct-stdio-first, transport-level framing, or broader multi-client/desktop unification) remain open for evaluation.

### 2.1 Core Principles

1. **Preserve the runtime/UI boundary**: The remote host remains the single source of truth for workspace access, tools, Git worktrees, sandbox/permission enforcement, auth, and session storage. Local clients own terminal/desktop rendering, local input, and local clipboard/file staging.
2. **Reuse existing NDJSON JSON-RPC semantics**: Avoid inventing a parallel RPC surface for SSH; extend `packages/protocol/src/catalog.ts` only where lifecycle, transport resynchronization, or attach ownership genuinely requires it.
3. **Prefer explicit remote installation over fragile runtime auto-upload**: Do not auto-upload a full Node/Bun runtime bundle over SSH in initial phases. Rely on an installed `codelia` CLI on the remote host (with explicit command override for dev checkouts) and surface clear version/protocol compatibility errors.
4. **Avoid TCP port forwarding when stdio/Unix sockets suffice**: Keeping traffic inside an authenticated `ssh -T` channel (directly or via a remote `0600` Unix domain socket proxy) avoids local port collisions, CORS/origin checks, and exposed loopback listeners.
5. **No ambient local clipboard reads**: Keep user-initiated `Alt+V` staging + `attachment.upload.*` as the transfer path for local images and files rather than adding a runtime-initiated `ui.clipboard.read` RPC.
6. **Keep configuration CLI/config-first**: Prefer explicit CLI flags and config profiles over proliferation of new `CODELIA_*` environment variables (consistent with [`../environment-variables.md`](../environment-variables.md)).

### 2.2 Candidate Two-Phase Evolution

```mermaid
flowchart LR
  subgraph P1["Phase 1: Direct SSH stdio"]
    T1["Local Client (TUI / Desktop)"] <-->|"NDJSON JSON-RPC"| S1["local ssh -T"]
    S1 <-->|"stdin / stdout"| R1["Remote codelia runtime"]
    R1 --> W1["Remote Workspace, Tools & SQLite"]
  end

  subgraph P2["Phase 2: Detached Remote Daemon + Attach Proxy"]
    T2["Local Client (TUI / Desktop)"] <-->|"NDJSON JSON-RPC"| S2["local ssh -T"]
    S2 <-->|"stdin / stdout"| A2["Remote codelia runtime attach"]
    A2 <-->|"0600 Unix Domain Socket"| D2["Remote Runtime Daemon"]
    D2 --> W2["Remote Workspace, Tools & SQLite"]
  end
```

- **Phase 1 — Direct `ssh -T` transport + explicit `codelia runtime` entrypoint**:
  - Introduce a client-side `RuntimeTransport` abstraction (`local` vs. `ssh`) beneath `RuntimeHost`, invoking the local `ssh` binary (`-T`, `BatchMode=yes`, `StrictHostKeyChecking=yes` default, keepalive options, honoring `~/.ssh/config`).
  - Add an explicit `codelia runtime [--cwd <path>]` CLI entrypoint on `@codelia/cli` so clients do not need to know remote script paths.
  - Reuse `RuntimeHost`'s connection-generation isolation so stale EOF/exit events never disrupt a newer connection, preserve unsent composer drafts across disconnects, and support explicit reconnect (`/reconnect`) and session re-binding (`session.open`).
  - Keep Phase 1's lifecycle limitation explicit: because the remote runtime's lifetime is tied to SSH `stdin`, a network drop terminates the in-flight run and child tasks (while committed remote session history remains resumable).

- **Phase 2 — Detached remote daemon + Unix Domain Socket + `attach` stdio proxy**:
  - Decouple **transport lifetime** from **runtime/execution lifetime** inside `@codelia/runtime` by separating RPC I/O transport from `process.stdin`/`process.stdout` and from `stdin.end` resource teardown.
  - Run a headless remote runtime daemon listening on a `0600` Unix domain socket (located outside workspaces, e.g., under `$XDG_RUNTIME_DIR` or Codelia's runtime directory).
  - Have the client run `ssh -T <host> -- codelia runtime attach [--cwd <path>]`, which starts the daemon if needed and bridges `stdin`/`stdout` bidirectionally to the socket (optionally aided by SSH `ControlMaster` reuse).
  - Support disconnect survival for active runs, subagents, background shell tasks, MCP connections, and pending approvals, plus explicit **reattach resynchronization** (current run/session state, bounded per-run event replay via `seq`, pending UI/approval requests by exact `request_id`, and confirmed `sandbox_mode`).
  - Align the daemon/attach core so the same abstraction also serves future **GPUI Desktop** multi-surface clients ([`desktop/context-and-runtime.md`](./desktop/context-and-runtime.md)), **scheduled/headless automation**, and **long-lived orchestrator/super-agent** topologies ([`managed-agent-architecture.md`](./managed-agent-architecture.md)) — with optional HTTP/SSE/WebSocket listeners deferred to a later phase if browser/mobile clients require them.

---

## 3. Key Design Considerations & Risks

### 3.1 Connection Lifecycle vs. Execution Lifecycle

- **Separate transport status from `run.status`**: Clients must represent `connecting` / `connected` / `reconnecting` / `disconnected` distinctly from active or terminal run states so a dropped SSH pipe is not misreported as a model or tool failure.
- **Stale connection isolation**: Disconnect/EOF/close events and delayed RPC notifications from a replaced connection generation must be ignored once a newer connection is active (extending `RuntimeHost`'s existing `generation` guard to reconnects and detach/reattach).
- **Uncertain in-flight requests**: Consistent with `RuntimeTx` semantics, a write error or abrupt pipe drop leaves the last sent request's delivery outcome unknown; clients must not blindly replay mutating RPCs (`run.start`, `run.steer`, `shell.exec`, `worktree.create`) without reconciling state from the server.
- **Pending UI/approval requests across disconnects**: Today `RuntimeState.setUiCapabilities()` increments `approvalConnectionGeneration` and aborts receipt scopes on every `initialize`, while `pendingUiRequests` are held in-memory per process. A reattachable daemon must explicitly decide whether pending `ui.confirm`/`ui.pick`/`ui.prompt` requests park for re-delivery on reattach (preserving exact `request_id` and escalation metadata) or fail closed after a bounded timeout.

### 3.2 Authentication, Credentials & Trust Boundaries

- **Remote host authority**: API keys, OAuth tokens, config, sandbox rules, project trust, and session SQLite storage reside on the remote host under its own OS account. Local credentials are never forwarded into remote CLI arguments or environment dumps.
- **SSH authentication & host verification**: Use `BatchMode=yes` and strict host-key checking by default (no hidden interactive password prompts corrupting the JSON-RPC stream; no automatic `StrictHostKeyChecking=no`). Any user-managed SSH agent forwarding or `ProxyJump` comes from `~/.ssh/config`.
- **OAuth inside remote sessions**: Under `ssh -T`, `SSH_TTY` is unset while `SSH_CONNECTION`/`SSH_CLIENT` remain set, so existing `resolveOAuthBrowserMode()` already defaults to `"manual"` (and device-code login for OpenAI). Detached daemons started via systemd/nohup/setsid must NOT lose that headless/remote hint if inherited env vars are stripped.
- **Unix socket isolation (Phase 2)**: Socket directories must be `0700`, socket files `0600`, placed outside workspaces (never inside Git checkouts or shared `/tmp` paths without safe ownership checks), and must avoid symlink/race vulnerabilities.
- **Shell-injection safety**: Remote command construction over SSH must safely quote arguments (POSIX single-quote escaping or `argv`-safe framing) and never interpolate untrusted workspace paths or flags directly into a remote shell string.

### 3.3 Protocol, State Resynchronization & Version Skew

- **Explicit resync contract (Phase 2)**: Because `run.status` is currently notification-only and `text.delta`/`reasoning.delta` are provisional and never persisted, reattaching clients need an authoritative snapshot/replay mechanism: active session binding, active run status, monotonic `seq` replay from a bounded ring buffer (falling back to `session.history` on ring overflow), active tasks (`task.list`), pending UI requests, and confirmed `sandbox.get`.
- **`session.open` ordering invariant**: Clients resuming or reattaching must bind the session before issuing session-scoped `model.set`; otherwise `run.start` overwrites the choice with the session's saved override.
- **Client/server version skew**: Local CLI/TUI and remote `codelia` installations will routinely drift in version. `initialize` already exchanges `protocol_version`, `server` peer info, and granular `server_capabilities` / `ui_capabilities`; remote connect should detect incompatible protocol versions early and report actionable upgrade instructions rather than failing mid-run.
- **Interactive client tools (`tui_ask_user_choice`)**: Client tools registered by the local UI remain valid across SSH because they execute via JSON-RPC requests to the connected client, but a detached daemon must cleanly handle client-tool availability changes when no interactive client (or a different client type) is attached.

### 3.4 Resource Ownership, Concurrency & Cleanup

- **Multi-client / controller ownership (Phase 2)**: Decide how a second client attaching to the same remote daemon behaves (single active controller with explicit takeover/detach vs. read-only observer/`watch` mode vs. rejection). Concurrent unconstrained writers would race on `run.start`, `model.set`, and `ui.pick` replies.
- **Worktree PID ownership and subagents**: Today managed worktree ownership and orphan cleanup rely on local runtime PID checks and `stdin.end` teardown. A detached daemon needs explicit lifecycle ownership, heartbeat/idle-TTL policy (never terminating while a run, subagent, detached shell task, or pending approval is active), and clean manual shutdown (`codelia daemon stop` / `status`).
- **Backpressure & slow links**: Over high-latency or lossy WAN SSH links, verbose tool outputs or `text.delta` streams can trigger backpressure (`transportBackpressureEvents`). Reattachable designs should bound per-client outbound queues and coalesce/drop provisional deltas rather than stalling the agent loop or OOMing the daemon.

### 3.5 Feature Parity & Explicit Local-Only Boundaries

| Feature / Surface | Expected Behavior over SSH |
| --- | --- |
| Core runs, streaming, tools, MCP, skills, telemetry | Runs on remote host; unchanged JSON-RPC stream. |
| Clipboard image & file paste (`Alt+V`) | Staged locally by client, uploaded in bounded chunks via `attachment.upload.*`. |
| Generated image preview (`image.artifact.get`) | Fetched over RPC as bounded inline PNG bytes. |
| Local file preview (`/image <path>`) | Local-only; continues rejecting remote/SSH paths explicitly. |
| Worktree inspection & management (`/worktree` list/create/remove/prune) | Runs on remote host via `worktree.*` RPCs; setup consent stays explicit in local UI. |
| In-TUI checkout switch (`/worktree Open`) | Local-only respawn initially; remote workspace switching requires explicit remote target/daemon switching semantics rather than local child respawn. |
| Local bang shell (`!cmd`) | Executes via `shell.exec` on the connected (remote) runtime with remote sandbox/approval gates; UI must make remote execution target unmistakable. |
| Status bar / target visibility | Must clearly indicate remote host, remote working directory, connection state, and runtime-confirmed applied `sandbox_mode`. |

### 3.6 Forward Compatibility with Future Codelia Capabilities

The SSH remote runtime architecture directly intersects several roadmap directions:

- **GPUI Desktop ([`desktop/context-and-runtime.md`](./desktop/context-and-runtime.md))**: Desktop will likely manage multiple workspaces and potentially mix local and remote targets; a shared transport + daemon/attach model avoids implementing SSH and lifecycle management twice (once in TUI, once in Desktop).
- **Local persistence & multi-view attach**: Even on a single local machine, decoupling runtime lifetime from a single TUI pipe allows closing/reopening a TUI or attaching both Desktop and TUI to an active workspace runtime.
- **Scheduled automation & headless orchestrator/super-agent**: A clean headless runtime/daemon boundary with structured attach, event replay, and explicit client-absence semantics provides a natural stepping stone toward always-on or externally triggered workflows without rewriting `@codelia/runtime` internals.

---

## 4. Open Questions to Resolve in Design Review

1. **Direct-first vs. Daemon-first (or unified transport core)**: Should Phase 1 ship a thin `ssh -T` -> `codelia runtime` path first and add the Unix-socket daemon in Phase 2, or should `@codelia/runtime` decouple transport/lifecycle up front so local, Desktop, and SSH share one session-host architecture from the start?
2. **Daemon scoping (per-workspace vs. per-user multiplexer)**: Codelia's current `RuntimeState` is strongly single-workspace. Should a remote daemon be **one process per workspace/checkout** (simpler isolation, sandbox/env fidelity, crash containment) or **one user daemon multiplexing multiple workspaces/sessions** (lower memory footprint, easier workspace switching and cross-workspace `/worktree Open`)?
3. **Resynchronization & replay architecture**: Should event replay rely on a bounded in-memory ring buffer keyed by `run_id` + `seq`, directly on durable `run_events` storage, or a hybrid? How should pending approvals and in-flight tool outputs reconcile on reconnect?
4. **Controller ownership & multi-client model**: When a second client connects to an occupied remote session/workspace, should it default to takeover (detaching the prior controller with a typed notice), read-only observe mode, or explicit user choice?
5. **Client UX & CLI/config surface**: What is the cleanest ergonomic UX across TUI and Desktop (e.g., `codelia --ssh <host>[:<path>]` vs. named remote profiles in config vs. `codelia attach <target>`)? How should SSH `ControlMaster` be handled (managed by Codelia vs. delegated to `~/.ssh/config`)?
6. **Approval & `tui_ask_user_choice` behavior while detached**: Should pending approvals and user questions park indefinitely until a client reattaches, expire after a configurable grace period, or support explicit out-of-band cancellation/notification?
7. **Remote workspace switching (`/worktree Open`) & environment identity**: How should remote clients switch between managed worktrees or directories on the same SSH host cleanly without leaking stale local path assumptions?

---

## 5. References

- [`ui-protocol.md`](./ui-protocol.md) — JSON-RPC wire contract and capabilities
- [`runtime-environment-contract.md`](./runtime-environment-contract.md) — Runtime host and adapter boundaries
- [`input-attachments.md`](./input-attachments.md) — Chunked attachment transfer over RPC
- [`worktree.md`](./worktree.md) — Worktree RPCs and `/worktree Open` guards
- [`image-generation.md`](./image-generation.md) — `image.artifact.get` remote-safe inline transfer
- [`desktop/context-and-runtime.md`](./desktop/context-and-runtime.md) — Planned desktop runtime surfaces
- [`managed-agent-architecture.md`](./managed-agent-architecture.md) — Future split/managed runtime direction
- [`../environment-variables.md`](../environment-variables.md) — `CODELIA_*` environment variable policy
- [`crates/tui/src/app/runtime/host.rs`](../../crates/tui/src/app/runtime/host.rs) — Current TUI `RuntimeHost` and connection generations
- [`packages/runtime/src/runtime.ts`](../../packages/runtime/src/runtime.ts) — Current stdio runtime entrypoint and shutdown lifecycle
