# @codelia/runtime

JSON-RPC runtime server (`src/index.ts` stdio auto-start; side-effect-free `@codelia/runtime/sdk` for embedded hosts). Local subsystem rules live in `src/permissions/AGENTS.md`, `src/rpc/AGENTS.md`, `src/subagents/AGENTS.md`, and `src/image-generation/AGENTS.md`.

## Embedding & Composition

- Resolve `src/environment.ts` (`dev-docs/specs/runtime-environment-contract.md`) before any startup side effects (config, stores, task recovery, MCP, AGENTS/skills, models.dev). Default omitted `environment` to `tui-local`; `embedded-no-local-tools` disables local FS/process/MCP/search/context. Never fall back to `process.cwd()` for `session.list` when workspace identity is absent.
- Serialize host event-sink delivery per `RuntimeState` so async sinks stay ordered and sink errors never drop later notifications.
- `src/agent-factory.ts` is the singleflight composition root (`src/model-factory.ts`, `src/tool-composition.ts`). Pass narrow typed inputs and explicit callbacks — never pass aggregate `RuntimeState` into leaf modules or policy flows.
- `model-factory.ts` / `responses-provider.ts`: preserve `ModelSpec.providerModelId` separately from configured `id`; clear inherited `fast` (`false`) and reject explicit `fast` for Google/DeepSeek; named Responses endpoints use config-owned limits/credentials only (never models.dev or OpenAI auth fallback).

## Built-in Tools, Paths & Tasks

- **`defineTool` & client tools**: Keep `description` self-sufficient (one clear sentence + non-obvious bounds/distinctions); wire `approval` grants no permission; client tool names must not collide with built-in or MCP tools. Return actionable, agent-readable tool errors (specific rejection/failure reason without raw stacks/secrets; explicit per-file `applied`/`failed`/`remaining` breakdown on partial multi-file failures such as `apply_patch`).
- **Hashes & edits (`src/tools/content-hash.ts`)**: `read`/`read_line` append `[read_metadata] content_sha256=<64-hex>`; `write`/`edit` validate `expected_hash` without normalizing line endings or caching hashes, and reject hashes for missing files. Non-empty `edit` `old_string === new_string` is no-op success; diff-cache failures are non-fatal.
- **Paths & sandbox**: Use `isWithin` (`src/utils/paths.ts`) for component containment and resolve symlinks separately for identity. Built-in FS tools enforce resource protection (allowing OS-account reads outside workspace while rejecting `protected_paths` and Codelia credentials/authority files): confined modes enforce workspace write containment and read-only `.codelia/`/Git/install/home-dot paths, while `full-access` allows outside-workspace edits while still protecting credentials and `protected_paths`.
- **Web, media & todos**: Keep `webfetch` and local `search` out of default system allowlists. `view_image` URL inputs pass directly to providers (no download; `max_bytes` local-only) with URL permission separate from local files. `todo_*` allows at most one `in_progress` item per `session_id`.
- **Shell & `TaskManager` (`src/tasks/`)**: `shell` and `shell.*`/`task.*` share `TaskManager` (serialized mutations, orphan reconciliation, shutdown cleanup). `detached_wait=true` is runtime-owned only; `stdin_mode=pipe` requires `detached_wait=true` + originating live runtime/session; `ShellOutputCollector` spills 4 MiB -> 64 MiB same-FS -> prefix + rolling tail (no forced 10 MiB kill). Never let late completion overwrite terminal records or blank whitespace-only cache outputs.

## Sessions, MCP, Auth, Attachments & Decisions

- **Sessions & history**: Strip startup system messages on save; `session.open` precedes `model.set` (`afterSessionOpen`); delegated sessions (`meta.codelia_subagent`) cannot be resumed via root RPCs. `session.history` uses `state.db` `session_runs` index, streams headers read-only (no agent init), applies `max_events` as a tail limit, and omits `text.delta`/`reasoning.delta`. Await `AgentSession.recordMessages` before trimming/compaction; archive text never authorizes actions.
- **MCP (`src/mcp/`)**: Resolve workspace/cwd before async policy reads; invalidate service approvals on workspace/connection/policy change; `oauth-prompt.ts` takes explicit callbacks (no `RuntimeState`). Shutdown cancels prompts/network and terminates stdio process groups.
- **Auth (`src/auth/`)**: Strict v2; env API keys stay strictly in memory. `AuthResolver.getOpenAiAccessToken()` reloads inside `AuthStore.updateV2()` (35s SQLite lock, 30s refresh timeout independent of caller cancel — finish exchange & save once started without resurrecting deleted entries). `loadForApprovalV2()` enforces synchronous 2s Keychain deadline and fails closed.
- **Attachments & Decisions (`src/attachments/`, `src/decisions/`)**: Verify canonical base64, ordered offsets, size, and SHA-256 before attachment admission; discard unbound draft uploads on `session.open`/switch/reset. `decision` uses explicit API-key auth only (no fallback), gates permissions before reading images, and keeps base64 out of args/logs.

## Debug & Test Pitfalls

- Debug: `CODELIA_DEBUG=<topics>` + `CODELIA_DEBUG_DIR`.
- Shut down `TaskManager` before removing temp storage dirs; never call `expect()` inside a global `fetch` mock.
- Live stream-delta smoke (paid, opt-in): `INTEGRATION=1 CODELIA_TEST_STREAM_DELTA_LIVE=1 bun test packages/runtime/tests/stream-deltas-live.test.ts`.
