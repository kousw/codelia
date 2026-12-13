# UI Protocol Spec（Core ⇄ TUI/Desktop）

Status: `Mixed` (core JSON-RPC v0 methods implemented; reserved future namespaces noted in §8)

This document defines the behavioral contracts of the bidirectional JSON-RPC protocol between UI clients (Rust TUI / future Desktop) and `@codelia/runtime`.

**Single source of truth for wire shapes**:
- Canonical Zod schemas & method registry: `packages/protocol/src/catalog.ts`
- Auto-generated method table (directions, params/result types, capability gates): [`packages/protocol/schema/methods.md`](../../packages/protocol/schema/methods.md)
- Codegen & compatibility pipeline: [`protocol-codegen.md`](./protocol-codegen.md)

Where any summary here differs from `packages/protocol/src/catalog.ts`, the catalog wins.

---

## 0. Purpose & Non-Goals

- Keep UI and execution runtime loosely coupled (TUI / future Desktop / embedded hosts share one wire contract).
- Ensure forward compatibility through `protocol_version`, `ui_capabilities` / `server_capabilities`, and additive-field tolerance.
- Support runtime-initiated interactive dialogs (`confirm`, `prompt`, `pick`) and request-scoped client tools.
- **Non-goals**: delegating UI-local state (key handling, focus, layout) to runtime; transporting provider-native raw payloads on the wire.

---

## 1. Roles

- **UI**: client process (`crates/tui` or future Desktop using `crates/runtime-client`).
- **Runtime**: TypeScript server (`packages/runtime`) wrapping `@codelia/core` + tools/sandbox/storage. (`@codelia/core` is a library and does not speak the protocol directly.)

---

## 2. Transport

- **Transport (v0)**: `stdin`/`stdout` NDJSON (1 UTF-8 JSON object per line, `\n`-terminated). **`stdout` is strictly for protocol frames**; logs go to `stderr`.

---

## 3. Wire Envelope

- **JSON-RPC 2.0**: `RpcRequest` (with string `id`), `RpcResponse` (`result` or `error: { code, message, data? }`), and fire-and-forget `RpcNotification` (without `id`). Receivers ignore unknown additive fields unless a request object is explicitly strict in the catalog.

---

## 4. Versioning & Capabilities (`initialize`)

UI sends `initialize` immediately after connecting (`protocol_version: "0"`, `client`, `client_mode`, `ui_capabilities`). Runtime replies with `server`, `server_capabilities`, `local_host`, and `tui` (compatibility mirror of `local_host` + TUI `theme`).

- Optional `client_mode` describes how the connection runs. It grants no permissions. The runtime captures it at run start, independently of client name and UI capabilities.
  - `interactive` (local or SSH TUI) enables [automatic session titles](session-store.md#automatic-titles) subject to global config. Terminal hooks run in the background.
  - `headless` (`-p`, benchmarks and cache audits) skips titles and waits up to five seconds per terminal hook event before reporting terminal status.
  - Omission skips titles and runs terminal hooks in the background. Reinitializing without the field clears any previous mode.
- `local_host` reports `tui-local` Auto approve startup state (`auto_review`, `auto_review_confined_launch_enabled`, `auto_review_confined_launch_inherited`, issues) regardless of connected UI; older runtimes expose the same fields under `tui`.
- `ui_capabilities.can_open_local_browser: false` forces manual sign-in (and offers OpenAI device code first) even if config requests automatic browser launch.
- `ui_capabilities.supports_auth_management: true` suppresses `initialize`-time onboarding picks (lazy `run.start` prompts remain the fallback).
- `server_capabilities.supported_task_kinds` lists actually executable task kinds (`["shell"]`, plus `"subagent"` only when a usable executor factory, workspace, task manager, and delegation gates are active, accompanied by `max_subagent_depth=1`). Omission means shell-only; clients must never infer subagent support from the TS union.
- For the full capability-to-method matrix, see [`packages/protocol/schema/methods.md`](../../packages/protocol/schema/methods.md).

---

## 5. Method Behavioral Contracts

All method params/results are defined in [`packages/protocol/schema/methods.md`](../../packages/protocol/schema/methods.md). The subsections below document non-obvious runtime/client semantics.

### 5.1 `run.start` (required)

One user utterance = one `run`.

- **Session binding**: Runtime resolves the target session as `requestedSessionId ?? state.sessionId ?? state.nextSessionId()` (`packages/runtime/src/rpc/run.ts`):
  - Omitting `session_id` when no session is bound yet creates a new session and returns `{ run_id, session_id }`.
  - Omitting `session_id` after `session.open` or a previous run continues that already-bound session and its history.
  - Supplying an unknown `session_id` fails with `SESSION_NOT_FOUND` (`-32004`) rather than implicitly creating a session. Dedicated child runtimes persist the new session before replying.
- **Subagent internal launch**: Process-backed subagent bootstrap manifests and the private `subagent.request` bridge are internal runtime contracts, not public UI RPCs. Subagent spawn requires unique `name` per owner session and optional `label`, `profile` or `model` (mutually exclusive; explicit selection beats `subagent.default_profile`, otherwise inherits full parent model settings). See [`subagent-collaboration.md`](./subagent-collaboration.md) and [`task-orchestration.md`](./task-orchestration.md).
- **Client-provided tools (`run.start.params.tools`)**:
  - Mapped to the same core `Tool` surface; names must be unique and must not collide with built-in or MCP tools.
  - Runtime requires trusted registration and applies runtime permission checks before proxying; wire `approval` grants no authority.
  - Execution proxies via `client.tool.call` (results: plain text, `{ type: "text" }`, `{ type: "json" }`, or `{ type: "parts" }` using bounded inline base64 `image_url` data URLs; `{ ok: false, error }` surfaces a tool error to the model).
  - On `timeout_ms` expiry, runtime emits `client.tool.cancel { request_id, run_id, name, reason: "timeout" }`. Clients must dismiss only state matching `request_id`; late replies are ignored as orphans.
  - TUI injects UI-only client tools (`tui_ask_user_choice` [15 min timeout; validates unique primary choice IDs before appending `__none_of_these__`/`__other__`], `tui_open_selector`, `tui_preview_artifact`, `tui_focus_context`, `tui_show_progress`) and skips them when `CODELIA_BENCHMARK_MODE=1` or `CODELIA_TUI_CLIENT_TOOLS=0`. All client tool descriptions/parameter schemas must be self-sufficient for model use.

### 5.2 `agent.event` (required)

Runtime → UI notification carrying `{ run_id, seq, event: AgentEvent, meta? }`.

- **History replay**: Events emitted by `session.history` set `meta.replayed: true` so clients restore display state without repeating client-tool actions (TUI also tolerates unmarked replay from older runtimes while a history request is pending).
- **`llm.status`**: Informational display event (e.g., OpenAI verification/buffering status); never enters assistant history or triggers retry/model switching.
- **`text` vs `final`**: `text` is a complete assistant text block in a non-terminal step; `final` marks turn completion with body text. Clients must not require both.
- **Opt-in incremental deltas (`text.delta` / `reasoning.delta`)**:
  - Sent only when `ui_capabilities.supports_text_delta: true`. Provisional and ephemeral: never persisted to session logs or replayed by `session.history`; complete `text`/`reasoning`/`final` events remain authoritative.
  - `stream_id` identifies one model call attempt; `index` numbers provisional blocks per kind from `0` for display only and does **not** map 1:1 to complete events (which may include unstreamed blocks such as `redacted_thinking`, hosted-tool placeholders, or initial Google `step.start` text).
  - Lifecycle per `stream_id`: all deltas arrive before any `agent.event` other than `text.delta`, `reasoning.delta`, and `llm.status` (so `llm.status` may arrive mid-stream without closing `stream_id`); `llm.retry` discards provisional text and starts a new `stream_id`; complete events replace provisional text; terminal `run.status` (`error`/`cancelled`) discards it. On OpenAI WebSocket→HTTP fallback within one call, further deltas are suppressed once emitted while complete events still arrive.
  - Runtime coalesces consecutive same-key deltas (~40 ms flush window, always flushed before any other `agent.event`) preserving contiguous `seq`; on cancel/abort/error, buffered deltas are dropped immediately.
  - **TUI live transcript**: Projects live reasoning/assistant segments through the same Markdown/highlight/wrap/selection pipeline as canonical output. Stable lines/graphemes enter inline scrollback before `final`; canonical events confirm matching segments in place (or append an explicit correction if already committed to immutable scrollback); retry/cancel retains observed attempt text.

See [`tui-operation-reference.md`](./tui-operation-reference.md) and [`llm-call-diagnostics.md`](./llm-call-diagnostics.md) for TUI display and telemetry details.

### 5.3 `run.cancel` & `run.steer`

- **`run.cancel`**: Best-effort and idempotent; attempts to stop LLM/tool work and emits terminal `run.status` (`cancelled`). No further `agent.event` notifications follow a terminal status.
- **`run.steer`** (`supports_run_steer`): Injects user input into active `run_id` at the next safe step boundary without aborting in-flight model/tool calls (`-32002` if `run_id` is not active; `-32602` on invalid input; ignored by compaction runs). Applied steers emit `steer_applied` and persist as user messages; unconsumed steers at run termination are returned in `run.status.unconsumed_steer_ids`. See [`tui-run-steer.md`](./tui-run-steer.md).

### 5.4 `session.list` (recommended)

- `scope: "current_workspace"` (default) filters by exact workspace/worktree match; `scope: "repository"` (gated by `supports_session_list_repository`) matches checkouts sharing the same common Git dir (including removed managed checkouts); `scope: "all"` returns cross-workspace and legacy unscoped sessions.
- `SessionStateSummary.title` is optional in `session.list`, `session.get` and `session.update`. It can contain the first prompt preview while background generation is pending or unavailable. Prefer a nonblank title for display and fall back to `last_user_message`. A fresh query picks up later changes. Generation emits no transcript events.
- `include_archived` is independent of `scope`.
- **`session.update`** (`supports_session_lifecycle`): Toggles `pinned` / `archived`. Pinning prevents automatic compression/diagnostic expiry; archiving hides from default list and makes unpinned run logs eligible for gzip archival while preserving original messages, active context, and indexes. Active-session archive is rejected; explicit resume unarchives.
- **`session.delete`** (`supports_session_delete`): User-initiated permanent deletion `{ session_id, confirmed: true }` → `{ deleted_session_ids, session_cleared, failed_file_count }`; never a model-callable tool. Removes the session and its delegated (subagent) child sessions (`deleted_session_ids` lists the target first, then the children) with everything the local store keeps for them ([session store §10](./session-store.md#10-permanent-deletion-sessiondelete)). The store retains only an ID tombstone for each deleted session to prevent stale writers from recreating it. A peer runtime still bound to a deleted ID rejects its next `run.start` or same-ID `session.open` with `SESSION_NOT_FOUND` (`-32004`) and clears that binding. A storage failure checking admission or a same-ID binding returns `SESSION_LOAD_FAILED` without starting inference or clearing the binding. Never touches git worktrees or workspace files; the client cleans up its own worktree and lists. Deleting the session bound to an idle runtime unbinds it (`session_cleared: true`; the next `run.start` starts a fresh session). Refusals remove nothing and carry `SessionDeleteErrorData.reason`: `confirmation_required` / `invalid_session_id` / `delegated_session` (`-32602`, delete the owner instead), `session_not_found` (`-32004`), `session_running` (active run in this runtime) / `session_in_use` (active task or subagent in the shared task registry, or a live run-log writer in another runtime process) (`-32001`); `delete_failed` (`-32000`) for unexpected store errors. A non-zero `failed_file_count` means the session is already gone from `session.list` but some stored files could not be removed.

### 5.5 `session.get`, `session.history` & `session.open`

- **`session.get`** (`supports_session_get`): Stateless, read-only snapshot `{ session_id }` → `{ session, context_usage?, model_override?, last_run_model? }`. Safe mid-run, works on archived/pinned/delegated sessions, and never binds the runtime, constructs an Agent, triggers onboarding, or performs backfill writes/log scans. Returns typed projections only (never raw `SessionState.meta`): `session` (`SessionStateSummary`), `context_usage` (saved provider-backed `codelia_context_usage` snapshot when present), `model_override` (explicit session-scope override `codelia_model_override`, applied when the session is bound and resumed via `run.start`), and `last_run_model` (historical model recorded in the session's newest readable already-indexed run header, distinct from `model_override`; omitted when unindexed or when the newest valid header records no model). Rejects invalid `session_id` (`-32602`), missing/deleted sessions (`-32004`), and storage load failures (`-32005`).
- **`session.history`**: Streams stored `agent.event` history (bounded by `max_runs` / `max_events`) without triggering onboarding or agent initialization. Populates optional `resume_diff` only when structured resume metadata reveals material differences.
- **User input images** (`supports_session_history_user_images`): Each replayed `run.start` input becomes a `hidden_user_message` whose `content` renders images as `[image]` and files as `[File: name]`. With `include_user_images: true`, the event also carries `images`: the persisted images of that input, in input order, as `image_ref` (an artifact saved at run admission or an uploaded image attachment; fetch its bytes with `image.artifact.get` after binding the session with `session.open`, since uploaded attachments are session-owned) or `image_url` (an inline PNG/JPEG/WebP/GIF base64 data URL kept in the run log when no image store admitted the image, e.g. embedded hosts). Remote or other URLs, malformed parts, and inline data beyond an 8 MiB per-message budget are not replayed (their placeholders remain), so clients must not assume one entry per placeholder. `image.artifact.get` reads the runtime's current workspace image store; for a session from another workspace/worktree, pass that session's `session_id` (gated by `supports_image_artifact_session_scope`) to read from its recorded workspace root, with typed refusals (`ImageArtifactGetErrorData.reason`) when the session or ownership does not match (see [`image-generation.md`](./image-generation.md#11-implemented-public-api-slice)). Without the opt-in (or on older runtimes, which ignore the param), only the placeholders are sent. Applied steers already replay their content parts (including images) in `steer_applied.content`. No image bytes are stored beyond what `run.start` admission already persists.

### 5.5.1 `session.open` (recommended)

- Advertised by `supports_session_open`. Binds the runtime to an existing session without starting a run so a subsequent session-scope `model.set` persists to that session instead of being overwritten on the first `run.start`.
- Runtime orders `session.open` ahead of subsequent `model.set` and `run.start` admission. Opening the already-bound session is a no-op; switching drops the cached Agent.
- Rejects delegated (subagent) sessions (`-32602`), missing sessions (`-32004`), load failures (`-32005`), and active runs (`-32001`), leaving previous binding intact on error.

### 5.6 `run.status` & `run.context`

- **`run.status`**: `completed`, `error`, and `cancelled` are terminal (clients must stop spinners and must not wait for `final` after terminal `run.status`). On `error`, optional `error: RunErrorInfo` carries redacted failure metadata and next-step hints (never raw responses, credentials, or stacks; see [`providers/retry-and-failures.md`](./providers/retry-and-failures.md#error-only-safe-context-implemented)).
- **`run.context`**: Emits `context_left_percent` (0–100).

### 5.7 Telemetry (`run.metrics`, `run.summary`, `telemetry.get`)

- **`run.metrics`** (always-on, per completed model call): Carries observed streaming TPS (`null` when unavailable or generation < 250 ms), latency/timing, usage, cache, cost, retries, scalar context, and cumulative `session: TelemetrySummary`. Clients retain last TPS/context % until replaced; call starts never emit resets.
- **`run.summary`** (always-on, on run termination): Carries `duration_ms`, per-run delta `run`, and session-cumulative `session` (surviving agent cache invalidation within the same session). Replaces legacy `run.diagnostics`.
- **`telemetry.get`** (`supports_telemetry`): Read-only pull RPC safe mid-run (never builds an agent or prompts for auth); returns context breakdown, summaries, bounded `recent_calls`/`recent_tools` (64), and runtime perf/memory/backpressure snapshot.
- Telemetry never modifies LLM `messages` history and is not written to session transcripts.

### 5.8 Models (`model.list`, `model.set`)

- **`model.list`**: Returns models ordered newest-first when `release_date` exists (unknown dates last, stable fallback order) with optional token limits and normalized USD/1M token costs.
- **`model.set`**: `scope: "config"` (default) writes via config write policy; `scope: "session"` writes `SessionState.meta.codelia_model_override` (`reset: true` clears it). Clients changing the model of a resumed session must bind it first with [`session.open`](#551-sessionopen-recommended).
- `fast: boolean | "ultrafast"` requires `supports_model_ultrafast` before sending `"ultrafast"`. See [`model-parameter-ui.md`](./model-parameter-ui.md#7-explicit-speed-selection-implemented-2026-10-24).

### 5.10 Tools, MCP, Skills, Context & Bang Shell

- **`tool.call`** (`supports_tool_call`): Direct UI-driven runtime tool invocation with same permission gates as model calls. Uses fresh request ID per call (identical in-flight retry by same owner joins; completed/reowned IDs cannot replay). Worktree ops use §5.24 instead.
- **`mcp.list`** (`supports_mcp_list`): Safe during active runs; `/mcp` queries `scope: "loaded"`.
- **`skills.list`** (`supports_skills_list`): Populates local `/skills` picker.
- **`context.inspect`** (`supports_context_inspect`): Inspects resolved working dir, sandbox root, execution environment, `ui_context`, agents, and skills.
- **`shell.exec`** (`supports_shell_exec`): Dedicated user-initiated bang-shell route (`!<command>`), separate from model tool calls. See [`tui-bang-shell-mode.md`](./tui-bang-shell-mode.md).

### 5.13 Auth (`auth.logout`, `auth.status`, `auth.login*`)

- **`auth.logout`**: `provider` requires `supports_scoped_logout` (omitted clears all saved providers). Scoped `clear_session` only resets sessions using that provider. Host-owned auth requires explicit `CredentialProvider.clearProviderAuth(provider)` (never falls back to `clearAuth()`). `confirmed: true` (only with `supports_auth_management`) skips `ui.confirm.request`. Never clears remote keys or env-var credentials.
- **`auth.status` / `auth.login` / `auth.login.complete` / `auth.login.cancel` / `auth.login.status`** (`supports_auth_management`, runtime-owned auth only; host-owned rejects with `-32602`):
  - `auth.status` never returns secret material and is allowed mid-run.
  - `auth.login` is idle-only (`-32001` mid-run); one pending OAuth/device-code login per runtime. `open_browser` defaults to `false` and is ignored when `can_open_local_browser: false`. Completion emits `auth.login.status` once and invalidates cached agent for the current provider (deferred until an active run finishes) while keeping the session.

### 5.17 Config & Permissions (`config.*`, `permissions.*`)

- **`config.get` / `config.set`** (`supports_config_rw`, runtime-owned config only): Exposes scalar registry keys only (`packages/runtime/src/config-keys.ts`; never permission rules, `providers.*`, `mcp.*`, startup commands, or API-key env names; model/theme keys are read-only here). `config.set` requires explicit `scope`, is idle-only (`-32001`), and invalidates the cached agent (`applies: "next_run"`).
- **`permissions.list` / `permissions.remove` / `permissions.projectTrust.set`** (`supports_permissions_rw`, `supports_project_allow_trust`):
  - `permissions.list` reports effective `sandbox_mode`, file/system rules, `launch_rules` (`exact-argv/v2`, `argv-prefix/v1`), `remembered_tools`, and `project_allow_trust` (with opaque `revision`). Local `initialize` also reports `sandbox_mode` and `shell_sandbox_issue` (e.g., `windows_native_unqualified`).
  - `permissions.remove` (idle-only) removes exact structural config rules, `launch_rule_id`, `remembered_tool`, or `{ resource: "workspace_write", scope: "session" }`, dropping the cached agent. Removing a `deny` rule loosens policy and should be confirmed by clients.
  - `permissions.projectTrust.set` requires idle runtime and matching `expected_revision`.

### 5.19 Context Usage (`context.usage`, `run.context.usage`)

- Advertised by `supports_context_usage`. `used_tokens`/`input_tokens`/`left_percent` are provider-reported only; `breakdown` is a client-labeled estimate (`serialized bytes / 3`, images via model estimate).
- `context.usage` is safe any time and serialized behind any pending `session.open` (never builds an agent or prompts for auth). When the live agent has no provider-reported usage yet (or no agent is built, such as right after `session.open` or `model.set`), it returns the bound session's last persisted provider-reported snapshot (`SessionState.meta.codelia_context_usage`) if present; it returns `basis: "none"` only when both live agent usage and a persisted snapshot are absent. To read a persisted session's saved usage without binding a runtime via `session.open`, use [`session.get`](#55-sessionget-sessionhistory--sessionopen).
- `run.context.usage` is opt-in (`ui_capabilities.supports_context_usage`), derived-only (not logged or replayed), emitted after each completed model call and compaction.

### 5.20 Subagent Progress (`TaskSummary.progress`, `task.progress`)

- Advertised by `supports_task_progress` when subagent execution is available.
- Only counts, phase, and capped tool names (128 chars) cross to the parent; tool args/results/text stay in `child_session_id`. Kept in memory only (not persisted) and frozen once terminal.
- `task.progress` (opt-in via `ui_capabilities.supports_task_progress`) fires immediately on state changes and coalesces progress updates at ≤ 1 per 250 ms per task, only while the subagent's owner session is the active session. Shell tasks do not emit it.

### 5.21 Session Goals (`goal.*`)

- Gated by `supports_goals` on both ends (`goal.get`, `goal.set`, `goal.pause`, `goal.resume`, `goal.clear`, `goal.ready`, `goal.continue`). Runtime offers automatic continuation via `goal.ready` after releasing the previous run; client prioritizes queued user input and echoes the offer once in `goal.continue`. See [`goals.md`](./goals.md).

### 5.22 Local Approval Reviewer (`auto_review.configure`)

- Gated by `supports_auto_review_configure` on POSIX `tui-local` runtimes. Operator action supporting:
  - `pick` (default; idle + picker required): workspace picker (`Ask`, `Auto`, or `Use global default` / `Use parent worktree` reset with commit-time re-verification; warns on `~` and notes Auto approve has no effect in `full-access`).
  - `global` (idle + picker required): global `Default mode` (`ask`/`auto` in `confined-auto-launch/default.json`; `~` never inherits `auto`) and shared `Review model` (`follow`, `off`, or pinned route in `auto-review.json`).
  - `auto` (idle only; rejected for `~`): directly enables workspace Auto approve.
  - `status` (allowed mid-run): returns `AutoReviewStatus` (`confined_launch_enabled`, `confined_launch_source`, `default_launch_mode`, `confined_launch_inherited`, global reviewer state/route/disclosures; never credentials).
  - `off` (allowed mid-run): disables workspace confined launches and cancels pending review decisions.

<a id="workspace-sandbox-rpc"></a>

### 5.23 Workspace Sandbox Menu (`sandbox.get`, `sandbox.set`)

- Gated by `supports_sandbox_mode_management`. Operates on the runtime's bound workspace (client never supplies a path).
- `sandbox.get` returns `effective` (`value`, `source`, optional `legacy`), `applied` (active `run` or `agent` mode, or `null`), `project` (`writable`, optional lock `reason` such as `cli_override`, `env_override`, `sdk_managed`, `runtime_busy`, `policy_store_unavailable`, `policy_acl_unverified`), and `choices[]`.
- `sandbox.set { scope: "project", mode }` writes the workspace project entry while idle and invalidates the cached agent for the next run (in-flight commands retain their launch OS permissions; surviving subagents apply the parent's updated mode subject to their delegated confinement ceiling). Errors carry typed `error.data.reason` (`SandboxSetErrorData`) or `error.data.issues` (`InvalidParamsErrorData`); clients must branch on `reason` rather than the advisory numeric code. See [`desktop/context-and-runtime.md#workspace-sandbox-menu`](./desktop/context-and-runtime.md#workspace-sandbox-menu).

### 5.24 Operator Worktree Management (`worktree.*`)

- Gated by `supports_worktree_management`. Backs `/worktree` on the connected runtime's repository:
  - `worktree.list` (`workspace_only: true` returns canonical startup root without consulting Git).
  - `worktree.create`, `worktree.remove`, `worktree.prune`: idle-only; create uses a separate approval picker for configured setup; remove excludes current checkout and blocks on Git locks or active provisioning even with `force: true`. Clients branch on `error.data.reason`. See [`worktree.md`](./worktree.md).

### 5.25 Image Generation & Copied-File Uploads (`image.*`, `attachment.upload.*`)

- **Image (`supports_image_generation`)**: `image.model.get` returns requested mode and effective availability (not billing/account verification); `image.model.configure` is idle-only, confirms enabled modes, preserves previous config on cancel, and leaves chat credentials untouched; `image.artifact.get` validates workspace-scoped artifact IDs (optionally scoped to a recorded session's workspace with `session_id` under `supports_image_artifact_session_scope`) and returns metadata plus a bounded inline data URL using the stored artifact's `media_type` (`image/png` or `image/jpeg`, never a runtime-host path). See [`image-generation.md`](./image-generation.md#11-implemented-public-api-slice).
- **Attachments (`supports_attachment_upload`, `attachment_upload_limits`)**: Client runs `attachment.upload.{begin,chunk,finish,cancel}` with retry key, byte length, SHA-256, and ordered base64 chunks; `finish` returns an `attachment_id` referenced via `{ type: "attachment_ref", attachment_id }` in `run.start` or `run.steer`. Works over SSH. See [`input-attachments.md`](./input-attachments.md).

---

## 6. UI → Runtime Context (`ui.context.update`)

UI shares workspace/editor context (`cwd`, `workspace_root`, `active_file`, 0-based `selection` with optional `selected_text`, `extensions`) via `ui.context.update` (debounced on high-frequency selection changes) and/or `run.start.params.ui_context`. Raw key events are never sent.

---

## 7. Runtime → UI Dialog Requests (`ui.{confirm,prompt,pick}.request`)

- **`ui.confirm.request`**: Blocking approval/confirmation (`{ ok, remember?, reason? }`).
- **`ui.prompt.request`**: Blocking text input (`secret: true` masks display; cancel returns `{ value: null }`).
- **`ui.pick.request`**: Blocking single/multi selection (cancel returns `{ ids: [] }`).
  - Structured approvals (`approval: true`, when `ui_capabilities.supports_structured_approval`) use item IDs `<request_id>/<choice>`.
  - One-command parent shell `escalation: "unsandboxed"` sets `escalation: "unsandboxed"` (and `protected_paths_enforced: false` only when configured protected paths exist and are unenforced for that launch), including on human fallback after Auto Review declines. Ordinary shell/edit/host-tool approvals never set these fields. Clients must branch on these structured fields rather than parsing `title`/`message` text; Rust hosts decode unknown escalation strings via `Unknown`.

---

## 8. Reserved Future Namespaces & Error Codes

Reserved namespaces for planned extensions (e.g., Desktop): `artifact.*`, `workspace.*` (`tree`/`read`/`diff`), `history.*`, `todos.*`.

Standard JSON-RPC / runtime error codes (`RPC_ERROR_CODE` in `packages/protocol`):
- `-32601` method not found · `-32602` invalid params
- `-32000` internal error · `-32001` runtime busy · `-32002` run not found · `-32003` user cancelled
- `-32004` session not found · `-32005` session load failed · `-32006` session list failed
