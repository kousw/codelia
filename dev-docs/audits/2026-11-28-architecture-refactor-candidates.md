# Architecture Review & Optional Refactoring Candidates (2026-11-28)

## Status & Scope

- **Status**: `Advisory / Optional Candidates` (**not a mandatory implementation contract or committed roadmap**)
- **Baseline**: Reviewed against `2c2abc11` (`v0.1.92` codebase + 2026-11-28 docs cleanup) and aligned with `d611d915` (`v0.1.93`, Electrobun spec removed, managed Git worktrees replacing legacy lane)
- **Purpose**: Record verified architectural observations and optional refactoring candidates together with concrete decision criteria (what is worth doing now, what to fold into related feature work, and what to defer until explicit requirements or measurements justify it).
- **Separation from bugs**: Verified bugs (19 items) from the same review were tracked separately as GitHub Issues [#34](https://github.com/kousw/codelia/issues/34)–[#38](https://github.com/kousw/codelia/issues/38) and are outside the optional scope of this document.
- **Status update (2026-12-13)**: All five bug issues (`#34`–`#38`, including Tier A `send_tracked_rpc` in `#37`) have been resolved and closed (`#61`, `#63`, `#66`, `#68`, `#78`), standalone `bun build --compile` distribution with unified `crates/helper` (`#48`, `#55`) is implemented alongside npm distribution, and Tier A `crates/protocol` hardening plus structured `tool_call.display` / `tool_result.display` unification (removing TUI tool-output reverse parsers) are now implemented. Remaining Tier A candidate is breaking the 1-function `storage -> core` runtime edge.

### Maintainer Stance (as of 2026-11-28)

1. **Distribution**: Keep `npm install -g @codelia/cli` (platform-specific Rust TUI binaries in `optionalDependencies` and bundled `@codelia/runtime` in `dependencies`).
2. **Headless `-p` / Terminal-Bench**: Keep existing compatibility and ATIF output paths in maintenance mode (bug fixes rather than major feature expansion).
3. **Desktop**: Desktop targets **GPUI (Rust)**; an Electrobun (TypeScript) desktop shell is not planned. Interactive UI clients converge on Rust (TUI + GPUI).
4. **`@codelia/cli` role**: Treat `@codelia/cli` as a **thin npm distribution/TUI launcher plus batch/benchmark `-p` runner**, not a broad management CLI. Freeze low-usage management subcommands (`mcp`, `session`, etc.) and consolidate management workflows on `@codelia/runtime` JSON-RPC.

---

## 1. Decision Criteria (When to Refactor vs. Defer)

Avoid purely aesthetic rewrites that stall feature work and risk regressions in working code. Evaluate candidates against four filters:

1. **Active harm**: Is the current structure causing real bugs, security gaps, or measured performance issues? Defer optimizations that lack profiling evidence.
2. **Change hotspot**: Will the code be touched repeatedly over the next 3–6 months (e.g., GPUI integration, new models/providers, new RPCs)? Stable, rarely modified code rarely pays back rewrite cost.
3. **Compounding maintenance tax**: Does every small feature require editing multiple files in lockstep, copy-pasting boilerplate, or duplicating logic across TUI and GPUI?
4. **Incremental delivery**: Can it land in 1–2 small PRs and remain safe if paused midway? Avoid big-bang rewrites until an explicit product requirement demands them.

---

## 2. Priority Triage (Tier A / B / C)

### Tier A: Small Scope, High ROI (Worth Considering as Standalone PRs)

| Candidate | Target | Rationale |
| --- | --- | --- |
| **Harden `crates/protocol` (typed errors, capability check, zero intermediate `Value`)** | [`crates/protocol/src/lib.rs`](../../crates/protocol/src/lib.rs), `tools/protocol-codegen` | Type `IncomingMessage::Response.error` as `Option<RpcError>`, generate `ServerCapabilities::supports<R>()`, consume owned `Value` in `classify`, and serialize requests via borrowed envelopes. **Immediately benefits both TUI and GPUI.** |
| **Unify `send_tracked_rpc` (send-then-insert)** | [`crates/tui/src/app/app_state/pending_rpcs.rs`](../../crates/tui/src/app/app_state/pending_rpcs.rs) and callers | Register into `PendingRpcs` only after `send_line` succeeds so failed sends cannot leave stale entries or evict active RPCs prematurely. |
| **Break the single-function `storage -> core` runtime edge** | [`packages/storage/package.json`](../../packages/storage/package.json) | Move pure `stringifyContent` into `@codelia/shared-types` so `@codelia/storage` no longer pulls `@codelia/core` (and LLM SDKs) into its runtime dependency graph. |

> Confirmed bug fixes (Issues `#34`–`#38`) take priority over all optional tiers above.

### Tier B: Incremental / Opportunistic (Apply When Touching Adjacent Features or When Pain Appears)

| Candidate | Target | Trigger Condition |
| --- | --- | --- |
| **Axis 2: Split `permissions/` pipeline** | [`packages/runtime/src/permissions/`](../../packages/runtime/src/permissions/) | When modifying sandbox or approval rules, peel off evaluation stages, `LinuxMountPolicy`, and declarative `ToolApprovalSpec` incrementally (avoid a single risky security rewrite). |
| **Axis 3: Break `rpc/` internal cycles & extract `ShellTaskService`** | [`packages/runtime/src/rpc/`](../../packages/runtime/src/rpc/) | When adding RPCs or changing shell/subagent plumbing, untangle the 4 internal SCC cycles, adopt a declarative command table, and unify shell task operations. |
| **Axis 4: Declarative `ModelSpec` & shared Responses codec** | [`packages/core/src/models/registry.ts`](../../packages/core/src/models/registry.ts), [`packages/core/src/llm/openai/chat.ts`](../../packages/core/src/llm/openai/chat.ts), [`packages/core/src/llm/xai/serializer.ts`](../../packages/core/src/llm/xai/serializer.ts) | **When adding the next model or Responses-compatible provider**, migrate to `(provider, modelId)` composite keys, declarative `ModelSpec`, and a shared Responses serializer one provider at a time. |
| **Axis 5: Gradual `crates/client-core` extraction** | `crates/tui`, GPUI Desktop | Extract shared Rust client pieces (`PendingRpcs`, capability state, streaming accumulation, legacy history decoding) **only as concrete duplication hurts between TUI and GPUI**, rather than designing a full shared crate up front. |
| **Slim down / freeze `@codelia/cli` subcommands** | [`packages/cli/src/mcp/probe.ts`](../../packages/cli/src/mcp/probe.ts), [`packages/cli/src/atif.ts`](../../packages/cli/src/atif.ts) | Avoid extending `codelia mcp` (especially `probe.ts`, which duplicates runtime MCP probing) and `codelia session`. Optionally move `atif.ts` under `tools/terminal-bench/` or simplify `src/update/` if maintenance cost becomes noticeable. |

### Tier C: Defer / Skip Until Explicit Requirements or Measurements Appear

| Candidate | Target | Reason to Defer / Re-evaluation Trigger |
| --- | --- | --- |
| **Axis 1: Full `RuntimeState` redesign / multi-instance `RuntimeHandle`** | [`packages/runtime/src/runtime-state.ts`](../../packages/runtime/src/runtime-state.ts), [`packages/runtime/src/agent-factory.ts`](../../packages/runtime/src/agent-factory.ts) | Current single-process / single-workspace execution works reliably. Revisit only when a concrete requirement lands (e.g., driving multiple workspaces/sessions concurrently inside one shared runtime process from GPUI). |
| **Axis 5: `GraphemeCell` (6B/char) rewrite & `theme` Mutex removal** | [`crates/tui/src/app/log_wrap.rs`](../../crates/tui/src/app/log_wrap.rs) | Revisit only after `/perf` or profiling on long sessions confirms wrapping allocations or theme locking as an actual bottleneck. |
| **Axis 6: New TS `StdioRuntimeClient` (`@codelia/protocol/client`)** | [`packages/cli/src/prompt-mode.ts`](../../packages/cli/src/prompt-mode.ts) | Without Electrobun, the only TS stdio RPC consumers are `prompt-mode.ts` and tests. Fixing the specific `prompt-mode.ts` bugs (Issue `#38`) is sufficient. |
| **Axis 7: Broad `@codelia/storage/*` subpath split & separate `mxc-launcher-*` packages** | [`packages/storage/package.json`](../../packages/storage/package.json), [`packages/cli/package.json`](../../packages/cli/package.json) | Adds npm publish and version-sync overhead. Defer unless install size or native packaging friction becomes an operational problem. |

---

## 3. Execution Flow, Packaging Dependencies, and Client/Runtime Boundaries

Key architectural distinctions aligned with [`dev-docs/reference-architecture.md`](../reference-architecture.md):

### 3.1 Runtime Process Flow vs. npm Packaging Dependencies

```text
[Runtime process flow]
- Interactive launch (codelia):
    @codelia/cli (Node) --spawn(passes bundled runtime path)--> crates/tui (Rust) ==stdio JSON-RPC==> @codelia/runtime (Node)
- Headless (-p / Terminal-Bench):
    @codelia/cli (Node) =================stdio JSON-RPC=================> @codelia/runtime (Node)
- Desktop (GPUI):
    crates/desktop (Rust) ===============stdio JSON-RPC=================> @codelia/runtime (Node)

[npm package dependencies (packages/cli/package.json)]
  @codelia/cli
   ├── optionalDependencies -> @codelia/tui-<os>-<arch>  (bundles platform Rust TUI binary)
   └── dependencies         -> @codelia/runtime          (bundled for TUI handoff + direct -p execution)
```

- Normal interactive launch follows **`cli -> tui -> runtime`**: [`packages/cli/src/tui/launcher.ts`](../../packages/cli/src/tui/launcher.ts) passes the bundled `@codelia/runtime` entry to `codelia-tui` via `--internal-launch-context`.
- [`packages/cli/package.json`](../../packages/cli/package.json) depends directly on `@codelia/runtime` both to bundle the runtime for TUI handoff on `npm install -g @codelia/cli` and to support direct headless `-p` execution ([`packages/cli/src/prompt-mode.ts`](../../packages/cli/src/prompt-mode.ts)).

### 3.2 Boundary Between `@codelia/runtime` and a Potential `crates/client-core`

When maintaining both TUI and GPUI in Rust:

- **Belongs in `@codelia/runtime` (TypeScript server)**:
  - Single source of truth for LLM execution, tools, sandbox/permissions, auth, session persistence, and cumulative telemetry (required for UI crash isolation and remote runtime execution such as [`tui-remote-runtime-ssh.md`](../specs/tui-remote-runtime-ssh.md)).
  - **Structured display payloads**: Runtime tools emit typed `ToolCallDisplay` / `ToolResultDisplay` payloads and authoritative UI `is_error` flags via `@codelia/shared-types` -> `crates/protocol`; TUI renders directly from those enums in [`crates/tui/src/app/runtime/parser/tool_render.rs`](../../crates/tui/src/app/runtime/parser/tool_render.rs) with only a minimal fallback for legacy logs lacking `display`.
- **Belongs in a shared Rust client layer (`crates/client-core` candidate)**:
  - Asynchronous client-only state machines that cannot live on the server: in-flight RPC tracking and session-switch generation guards (`PendingRpcs`), `ServerCapabilities` state, ephemeral streaming buffers (`text.delta` / `reasoning.delta`) replaced by authoritative final events, local submit/steer queues, and minimal legacy log decoding.
- **Why keep pure state separate from stdio process I/O in Rust**:
  - TUI runs a synchronous loop (`std::thread` + `mpsc` + `WakeHub`), whereas GPUI drives updates via `AsyncApp` / `Entity`. Keeping client state transitions free of OS threads and `std::process::Child` lets both shells plug into the same state machine and enables fast unit tests without spawning child processes.

---

## 4. Summary Notes by Design Axis (Reference Only)

Short reference for future work; apply Sections 1 and 2 before acting on any item.

1. **Axis 1 (Runtime state & lifecycle)** — *Tier C*  
   [`packages/runtime/src/runtime-state.ts`](../../packages/runtime/src/runtime-state.ts) and [`packages/runtime/src/agent-factory.ts`](../../packages/runtime/src/agent-factory.ts) centralize mutable state, 8 `WeakMap` tables, and invalidation flags. If multi-workspace / multi-instance runtime hosting becomes a requirement, split into state slices, epoch snapshots, and an explicit `RuntimeHandle`.
2. **Axis 2 (Permissions & sandbox)** — *Tier B*  
   [`packages/runtime/src/permissions/`](../../packages/runtime/src/permissions/) couples rule evaluation, OS isolation setup, and approval prompt construction. Incrementally split evaluation stages, centralize `LinuxMountPolicy`, and move toward declarative `ToolApprovalSpec` when editing this area.
3. **Axis 3 (RPC dispatch & shell orchestration)** — *Tier B*  
   [`packages/runtime/src/rpc/`](../../packages/runtime/src/rpc/) contains 4 internal circular dependency clusters (SCCs) and large imperative handlers. Break cycles incrementally via a declarative RPC command table and a unified `ShellTaskService`.
4. **Axis 4 (Core model registry & provider reuse)** — *Tier B*  
   [`packages/core/src/models/registry.ts`](../../packages/core/src/models/registry.ts) keys models without provider qualification, and Responses-based providers duplicate serialization and string-matched error handling. Consolidate incrementally when adding new models or providers.
5. **Axis 5 (TUI TEA phase 2 & GPUI sharing)** — *Tier A (`send_tracked_rpc`) / Tier B (`client-core` extraction) / Tier C (`GraphemeCell` optimization)*  
   Continue narrowing `AppState`, separate `prepare_for_render` from pure drawing, unify `send_tracked_rpc`, and extract only proven shared parts for GPUI. Gate memory/Mutex rewrites on measured `/perf` data.
6. **Axis 6 (Protocol codegen & client symmetry)** — *Tier A (`crates/protocol`) / Tier C (skip TS client)*  
   Split [`packages/protocol/src/catalog.ts`](../../packages/protocol/src/catalog.ts) by domain, replace `z.globalRegistry` with a dedicated registry, align Zod versions, and harden [`crates/protocol/src/lib.rs`](../../crates/protocol/src/lib.rs). Do not build a new TS `StdioRuntimeClient`.
7. **Axis 7 (Config, storage, and package boundaries)** — *Tier A (`storage -> core` cut) / Tier C (defer major splits)*  
   Remove the 1-function `storage -> core` runtime dependency first. Consolidating `@codelia/config` with [`packages/config-loader/package.json`](../../packages/config-loader/package.json), snapshotting config reads, and deduplicating SQLite lock helpers can wait for related edits.

---

## 5. Related Bug Issues (Tracked Separately)

Verified defects filed independently from optional refactoring work:

- [#34](https://github.com/kousw/codelia/issues/34) — `packages/core`: abort propagation, compaction `lastUsage` corruption, tool-output trim, WS terminal/abort handling, and model fallbacks
- [#35](https://github.com/kousw/codelia/issues/35) — `packages/runtime` (Auto Review): inspector privacy fallback, `clipUtf8` surrogate safety, and privacy-check parity
- [#36](https://github.com/kousw/codelia/issues/36) — `packages/runtime`: MCP restart client leak, skills snapshot clobber, attachment serialization races, and cache/lock bypasses
- [#37](https://github.com/kousw/codelia/issues/37) — `crates/tui`: stale `/stats` pulled snapshot, session-switch TPS reset, lane wizard overlay collision *(legacy lane subsequently removed in `cda1df17`)*, and `PendingRpcs` pre-insert eviction
- [#38](https://github.com/kousw/codelia/issues/38) — `config-loader` / `cli` / `storage`: validate-before-write config corruption, CLI prompt-mode shutdown/protocol drift, and dead storage `optionalDependencies`
