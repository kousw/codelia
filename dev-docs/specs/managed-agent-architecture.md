# Managed Agent Architecture (Durable-Lite Split Runtime)

Status: Proposed (2026-11-29)

This document captures a target architecture concept for running Codelia as a
**managed agent runtime**—a server-side execution platform where many isolated
agent loops run concurrently with durable suspend/resume—rather than only as a
single-session local TUI coding agent.

Nothing in this document describes implemented server behavior yet. It builds on
and connects three existing specs:

- [`runtime-environment-contract.md`](./runtime-environment-contract.md) — host-owned authority and adapter boundaries
- [`agentic-web.md`](./agentic-web.md) — Postgres durable-lite (`runs`, `run_events`, leases, cooperative cancel)
- [`sandbox-isolation.md`](./sandbox-isolation.md) — OS/container isolation and threat model for worker execution

---

## 1. Motivation & Strategic Positioning

In local interactive coding, provider-bundled harnesses and meta-orchestrators
enjoy structural advantages (subscription subsidies and harness–model
co-training). Managed, server-side, or product-embedded agent workloads have a
different set of constraints:

1. **API-metered & multi-model by default**: Production backends cannot rely on
   consumer subscription OAuth; they need explicit model routing, cost tiers,
   and vendor portability across frontier, budget, and custom endpoints.
2. **State and authority ownership**: Applications embedding agents need full
   ownership of session state, tool permissions, approval workflows, audit logs,
   and network boundaries inside their own infrastructure.
3. **High-density concurrency across long waits**: Most of an agent's wall-clock
   lifetime is idle wait—LLM streaming, external jobs, webhooks, or human
   approval lasting minutes to days. Keeping one long-lived container/process
   per session (the "wrap a CLI in a container" pattern) wastes compute and
   breaks on rolling deploys or scale-in.

Under this positioning, the local TUI remains a valid host preset and reference
client, while `@codelia/core` and the runtime environment contract serve as the
shared engine for hosted/managed execution.

---

## 2. Core Split: Loop Worker vs. Sandbox Worker

An agent workload mixes two incompatible resource profiles:

| Plane | Workload profile | Scaling & isolation goal |
| --- | --- | --- |
| **Loop Worker** (Control Plane) | I/O-bound (LLM API calls, DB reads/writes, SSE fan-out, state transitions) | Stateless, high-density multiplexing (tens to hundreds of concurrent sessions per instance) |
| **Sandbox Worker** (Execution Plane) | Bursty CPU / memory / disk I/O (builds, tests, scripts, file mutations) | Hard OS/container/VM isolation, strict resource quotas, blast-radius containment |

Co-locating many agent loops with heavy untrusted execution inside the same
container causes noisy-neighbor failures: a single runaway build or OOM kills
unrelated sessions, and CPU starvation stalls DB lease heartbeats, triggering
duplicate execution.

Therefore, the target architecture splits execution at the **tool boundary**:

```mermaid
flowchart TB
  Client["Web / API / Webhook / TUI"] --> API["API Service (stateless)"]
  API --> DB[("Postgres\n(sessions / runs / steps / events / tool_calls)")]

  subgraph Control["Control Plane (Cloud Run Service / Worker Pool / Knative)"]
    Loop["Loop Worker Pool\n(stateless, high-density @codelia/core)"]
    Trusted["Trusted Tool Execution\n(host APIs, auth MCP, subagent control)"]
  end

  subgraph Execution["Execution Plane (isolated compute)"]
    Tier1["Tier 1: Lightweight Sandbox\n(e.g. Cloud Run Sandboxes / bwrap / gVisor\nstrictly bounded short-lived calls)"]
    Tier2["Tier 2: Dedicated Sandbox Worker Pool\n(sticky workspace containers / Jobs / microVMs)"]
    Snap[("Workspace Snapshot / Artifact Store")]
  end

  DB <--> Loop
  Loop --> Trusted
  Loop -->|fast-path RPC or async job| Tier1
  Loop -->|sticky RPC or async job| Tier2
  Tier2 <--> Snap
```

- **Loop Worker** advances agent state one step at a time, invokes LLMs, runs
  trusted control-plane tools, dispatches untrusted workspace tools, and
  persists checkpoints.
- **Sandbox Worker** executes untrusted filesystem/shell/code tools inside an
  isolated environment, streams progress, honors cancellation, and snapshots
  workspace state when evicted.

---

## 3. Durable-Lite Execution Model (Without Temporal)

Heavy external workflow engines (such as Temporal) introduce high operational
complexity and determinism constraints that are disproportionate for coarse
agent steps. This architecture extends the Postgres durable-lite model from
[`agentic-web.md`](./agentic-web.md):

- **State machine in Postgres**: `runs`, step checkpoints, `tool_calls`, and
  append-only `run_events`.
- **Cooperative worker claims**: `SKIP LOCKED` + time-bounded leases +
  heartbeat renewal + DB-backed cancel flags.

### 3.1 Step-Based Suspend / Resume

Instead of requiring a single worker process to stay alive for an entire turn,
every run progresses through explicit durable states:

- `queued` — ready for any Loop Worker to claim
- `running_model` — active LLM step
- `waiting_approval` — parked awaiting human/policy approval
- `waiting_tool_execution` — parked awaiting an async Sandbox Worker or external job
- `waiting_input` — parked awaiting user follow-up or external webhook
- `completed` / `failed` / `cancelled` — terminal states

A key simplification is **unifying all waits under one Suspend/Resume contract**:
a tool invocation may either return a synchronous result or return a durable
`pending` handle (`external_ref`). When pending, the Loop Worker persists the
checkpoint and releases all in-memory session state. When approval arrives or
the external/sandbox job finishes, its result is recorded against the
`tool_call_id` and the run transitions back to `queued` for any available Loop
Worker to resume.

### 3.2 Idempotency & Provider Replay Integrity

- **Tool execution journal**: Track each `tool_call_id` through
  `requested -> running -> committed` with idempotency keys so read-only tools
  can retry safely while side-effecting tools avoid duplicate execution after a
  worker crash.
- **Deterministic context restoration**: Persisted history, tool call/result
  pairs, compaction checkpoints, and provider-specific artifacts (such as
  signed thinking blocks) must rehydrate identically across workers to preserve
  prompt-cache hits and provider API validity.

---

## 4. Compute Placement & Cloud Run / Knative Fit

Designing for **Cloud Run / Knative** (Services, Worker Pools, Jobs) enforces
portable constraints—stateless processes, `SIGTERM` tolerance, scale-to-zero,
and bounded memory—that also work cleanly on Kubernetes or single-host VPS
deployments.

To prevent compute contention while keeping latency low, untrusted execution
can be tiered:

1. **Tier 1 — Bounded Lightweight Sandbox (optional fast lane)**
   - For short, low-memory, stateless code/script checks (milliseconds startup,
     e.g., Cloud Run Sandboxes `--sandbox-launcher`, or local Seatbelt /
     Bubblewrap / gVisor).
   - Must enforce strict per-instance concurrency caps, memory limits, and
     short timeouts so Loop Worker stability and DB lease heartbeats are never
     jeopardized.
2. **Tier 2 — Dedicated Sandbox Compute (workspace & heavy jobs)**
   - For repository builds, test suites, dependency installs, and long-running
     shells.
   - Runs in a separate Sandbox Worker Pool, Cloud Run Jobs, or microVM pool
     (e.g., GKE Agent Sandbox / Firecracker-class providers).
   - Loop Workers park the run (`waiting_tool_execution`) while Tier 2 executes,
     eliminating resource contention between orchestration and compute.

---

## 5. Boundary Constraints & Edge Cases to Design Upfront

Splitting into Loop Worker and Sandbox Worker is clean in principle, but five
practical constraints must be handled explicitly:

1. **Trusted vs. Untrusted Tool Separation**
   - Credentials, user OAuth tokens, provider API keys, and internal service
     secrets must **never** enter the Sandbox Worker.
   - Untrusted workspace tools (`read`, `edit`, `write`, `shell`, code
     execution) run in the Sandbox Worker with no host secrets.
   - Trusted tools (internal APIs, authenticated MCP servers, approval/policy
     control, subagent orchestration, memory/archive lookups) run in the Loop
     Worker or a dedicated Trusted Tool Gateway.
2. **Sticky Workspace Affinity & Rehydration**
   - Coding loops issue many sequential edits and test commands against the
     same repository and build cache. Recreating a fresh sandbox per tool call
     is prohibitively slow.
   - Active sessions should route to a **warm, sticky Sandbox Worker** keyed by
     `workspace_id` with an idle TTL.
   - After long suspensions (e.g., hours in `waiting_approval`), the warm
     sandbox may have been evicted; the Execution Plane must rehydrate a new
     sandbox from workspace snapshots / git state + artifact storage.
   - Background processes started inside a sandbox are ephemeral and tied to
     sandbox lifetime, not guaranteed across suspend/rehydrate boundaries.
3. **Fast-Path RPC vs. Durable Log (Avoiding Queue Latency)**
   - Agents frequently execute bursts of cheap reads (`glob`, `grep`, `read`).
     Routing every small read through a DB polling queue adds unacceptable
     per-call latency.
   - Separate **transport** from **durability**: Loop Workers invoke warm
     Sandbox Workers directly over low-latency RPC (HTTP/gRPC) for fast-path
     tools and persist the result to Postgres; DB-queued async execution and
     crash recovery handle long-running jobs and worker failures.
4. **Streaming Output & Cancellation Propagation**
   - Long-running sandbox commands need incremental `stdout`/`stderr` streaming
     into the run event log and explicit cancellation propagation keyed by
     `tool_call_id` so cancelling a run never leaves orphan sandbox processes
     running.
5. **Workspace Bootstrap Without Local FS in Loop Worker**
   - Startup metadata (`AGENTS.md` hierarchy, repo-local skills, git status)
     must be fetched through the Sandbox Worker (bootstrap RPC/tool) rather
     than direct local filesystem reads inside the Loop Worker.

---

## 6. Current Codebase Alignment & Gap Analysis

### 6.1 What is already lightweight and reusable

- **`@codelia/core` (`packages/core/src/agent/agent.ts`)**: Already free of
  local filesystem assumptions, OS sandboxes, stdio RPC, MCP subprocesses, and
  worktree management. Its dependencies (`BaseChatModel`, `Tool[]`,
  `HistoryAdapter`, `CompactionService`, `ToolOutputCacheService`,
  `TokenUsageService`, `AgentServices`) are clean abstractions suitable as the
  core of a Loop Worker.
- **Contracts & specs**: `RuntimeEnvironmentContract` and the durable-lite
  Postgres schema in `agentic-web.md` already outline the host-owned boundary.

### 6.2 Gaps to close for Managed Agent execution

1. **Step-level suspend/resume in `@codelia/core`**:
   - `Agent.runStream()` currently runs a single turn-to-completion `while`
     loop and awaits tool execution inline.
   - To support durable parking across processes, the loop needs a step-level
     boundary where pending tool calls or approval waits can yield a
     serializable suspension state and resume later once tool results are
     supplied.
   - Instead of holding long-lived `Agent` instances (with full history and
     materialized image payloads) resident in memory per session, Loop Workers
     should hydrate an `Agent` per claimed step, persist updates, and discard
     it on park/completion.
2. **Local single-session weight in `@codelia/runtime`**:
   - `startRuntime()` (`packages/runtime/src/runtime.ts`) and `RuntimeState`
     (`packages/runtime/src/runtime-state.ts`) are currently shaped for a
     single local session with direct ownership of `AgentsResolver`,
     `SkillsResolver`, `WorktreeService`, `McpManager` (stdio children),
     `TaskManager` (shell children), `AgentTreeCoordinator` (process children),
     and local SQLite/file stores.
   - Rather than overloading the local TUI runtime composition into a
     multi-tenant server, managed execution should introduce a **thin server
     Loop Worker composition** directly over `@codelia/core` (sharing only
     stateless helpers and contracts), while workspace/shell execution moves
     behind the Sandbox Worker boundary.

---

## 7. Open Questions

- **Workspace persistence format**: How should warm sandboxes snapshot and
  rehydrate workspace state across evictions (git diff + object storage cache,
  compressed overlay tar/zstd snapshots, or attached network volumes)?
- **Sticky routing topology**: On Cloud Run / Knative, how should Loop Workers
  discover and address a warm Sandbox Worker for a given `workspace_id`
  (session-affinity proxy, lease registry table, or external sandbox provider)?
- **Subagent workspace & budget boundaries**: When a managed run spawns
  subagents, how are workspace leases (shared vs. branched) and aggregate token
  / compute budgets enforced across Loop and Sandbox pools?
- **Trusted tool isolation**: Should authenticated MCP / external HTTP tools
  execute in-process inside the Loop Worker or behind a separate Trusted Tool
  Gateway to further isolate outbound network access and secrets?
