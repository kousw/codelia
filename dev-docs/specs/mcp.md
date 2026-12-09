# MCP Integration Spec (Codelia as MCP Host)

Status: `Mixed` — Phase 1–3 implemented (`2025-11-25` / `2025-06-18` HTTP+OAuth, sandboxed stdio, Tools, CLI/TUI, deferred tool discovery via `tool_search` + `mcp_call`, dynamic `mcp.reload`/reconnect/`notifications/tools/list_changed`, and server-scoped MCP permission rules); Phase 4–5 roadmap planned (Resources/Prompts, and `2026-07-28` dual-era stateless core & MRTR Elicitation).

Last reviewed: 2026-12-09.

This document defines Codelia's contract as an **MCP Host** consuming external MCP servers. Exposing Codelia itself as an MCP server is out of scope.

---

## 1. Goals & Architectural Boundaries (`Implemented`)

### Goals
- Connect to remote HTTP (Streamable HTTP + OAuth 2.1) and local `stdio` MCP servers under one config and permission model.
- Keep `@codelia/core` transport- and MCP-agnostic: `@codelia/runtime` adapts MCP capabilities into ordinary core tools/context.
- Enforce Codelia's permission, OS sandbox, prompt-cache stability, and secret-redaction invariants across MCP boundaries.

### Package Boundaries
- **`@codelia/core`**: Executes adapted MCP tools via the standard `Tool` contract. Must never depend on MCP transport or connection lifecycle.
- **`@codelia/protocol`**: Owns shared MCP protocol version helpers (`packages/protocol/src/mcp-protocol.ts`) and UI RPC schemas (`packages/protocol/src/mcp.ts`, generated from `packages/protocol/src/catalog.ts`).
- **`@codelia/storage`**: Owns persistent bound OAuth credential storage (`packages/storage/src/mcp-auth-store.ts`, `MCP_AUTH_VERSION = 2`, Keychain/file coordination, cross-process locked updates).
- **`@codelia/runtime`**: Owns `McpManager`, HTTP/stdio clients, sandboxed stdio launch (`packages/runtime/src/mcp/protected-stdio.ts`), OAuth discovery/PKCE/refresh, tool adaptation, and permission gating.
- **`@codelia/cli`**: Thin config/auth/probe management subcommands (`codelia mcp ...` in `packages/cli/src/commands/mcp*.ts`).

---

## 2. MCP Specification Compliance Matrix (`2025-11-25` vs `2026-07-28`)

Current Codelia runtime negotiates `2025-11-25` (with `2025-06-18` compatibility) via `packages/protocol/src/mcp-protocol.ts`. The `2026-07-28` revision (MCP v2) introduces a stateless core (`SEP-2575`), `server/discover`, routing headers, cache hints, `subscriptions/listen`, MRTR Elicitation (`SEP-2322`), an official Extensions framework (graduating `Tasks`), and formally deprecates `Roots`, `Sampling`, and MCP `Logging` (`SEP-2577`).

| Area / Feature | `2025-11-25` Spec | `2026-07-28` Spec (MCP v2) | Codelia Status | Evidence / Roadmap Target |
| --- | --- | --- | --- | --- |
| **Streamable HTTP POST + inline SSE** | Core | Core (+ `Mcp-Method` / `Mcp-Name` headers) | `Implemented` (`2025-11-25`) / `Planned` (`2026-07-28` headers) | `packages/runtime/src/mcp/http-client.ts`, `sse.ts`; Phase 5 |
| **Sandboxed `stdio` transport** | Core | Core | `Implemented` | `packages/runtime/src/mcp/stdio-client.ts`, `protected-stdio.ts` |
| **Session handshake (`initialize` / `MCP-Session-Id`)** | Required core | Legacy dual-era fallback (removed from core via `SEP-2575`) | `Implemented` | `packages/runtime/src/mcp/manager.ts:266-297`, `http-client.ts:68-71` |
| **Stateless core (`_meta` per-request envelope)** | N/A | Core (`SEP-2575`) | `Planned` | Phase 5 (`io.modelcontextprotocol/protocolVersion`, `clientInfo`, `clientCapabilities`) |
| **Server discovery (`server/discover`)** | N/A | Required core | `Planned` | Phase 5 (single-roundtrip version/capability probe + dual-era fallback) |
| **List/discovery caching (`ttlMs`, `cacheScope`)** | N/A | Core | `Planned` | Phase 5 |
| **Request cancellation (`notifications/cancelled`)** | Core | Core | `Implemented` | `packages/runtime/src/mcp/http-client.ts`, `stdio-client.ts`, `jsonrpc.ts` |
| **Tools (`tools/list`, `tools/call`)** | Core | Core | `Implemented` (text results; multimodal tracked in `#45`) | `packages/runtime/src/mcp/tooling.ts` |
| **Resources (`resources/list`, `templates/list`, `read`)** | Core | Core (+ `ttlMs` / `cacheScope`) | `Planned` | Phase 4 ([`future-tools.md`](./future-tools.md)) |
| **Prompts (`prompts/list`, `prompts/get`)** | Core | Core (+ `ttlMs` / `cacheScope`) | `Planned` | Phase 4 |
| **Elicitation (structured user input)** | Stateful server→client request | Core via **MRTR (`SEP-2322`)** (`input_required` + `requestState`) | `Planned` | Phase 5 (target MRTR path; map onto cross-host `request_user_input` / `InteractionRegistry`) |
| **Dynamic refresh & `list_changed`** | Server push (`notifications/*/list_changed`) | Opt-in **`subscriptions/listen`** | `Implemented` (`2025-11-25` tools + `mcp.reload` + reconnect) / `Planned` (`subscriptions/listen`) | `packages/runtime/src/mcp/reconnect.ts`, `manager.ts`, `stdio-client.ts`, `http-client.ts`; Phase 5 (`subscriptions/listen`) |
| **Standalone HTTP GET SSE stream** | Optional | Replaced by `subscriptions/listen` | `Not Implemented` | Skip legacy standalone GET SSE where possible; converge on Phase 3/5 |
| **OAuth 2.1 + PKCE + RFC 9728 / 8414 + DCR** | Core HTTP auth | Core (+ RFC 9207 issuer hardening) | `Implemented` (baseline) / `Planned` (RFC 9207 hardening) | `packages/runtime/src/mcp/oauth*.ts`, `packages/storage/src/mcp-auth-store.ts`; Phase 5 |
| **Tasks (long-running async jobs)** | Experimental | Official Extension (`io.modelcontextprotocol/tasks`) | `Deferred` | Evaluate only when real server demand justifies extension state machine |
| **MCP Apps (server-rendered UI)** | N/A | Extension | `Deferred` | Out of scope for TUI; revisit with GPUI Desktop |
| **Roots (`roots/list`)** | Client capability | **Deprecated (`SEP-2577`)** | `Not Planned` | Deprecated; pass explicit paths via tool args / resource URIs instead |
| **Sampling (`sampling/createMessage`)** | Client capability | **Deprecated (`SEP-2577`)** | `Not Planned` | Deprecated; official spec advises new implementations not to adopt |
| **Logging (`notifications/message`)** | Utility | **Deprecated (`SEP-2577`)** | `Not Planned` | Deprecated; rely on `stderr` for local stdio and OpenTelemetry for remote |
| **Host: Deferred tool discovery (`tool_search`)** | Host feature | Host feature | `Implemented` | `packages/runtime/src/mcp/catalog.ts`, `discovery-tools.ts` |
| **Host: Server-scoped permission wildcards** | Host feature | Host feature | `Implemented` | `packages/config/src/index.ts`, `packages/runtime/src/permissions/utils.ts`, `tool-approval.ts` |

---

## 3. Current Implemented Behavior (`Implemented`)

### 3.1 Config Schema & Merge Rules
Implemented in `packages/config/src/index.ts` (`McpConfig`, `McpServerConfig`) and loaded by `packages/runtime/src/config.ts` (`resolveMcpServers`).

```ts
type McpToolLoadingMode = "auto" | "eager" | "deferred";

type McpServerConfig = {
  transport: "stdio" | "http";
  enabled?: boolean;              // default true
  tool_loading?: McpToolLoadingMode; // optional per-server override
  command?: string;               // stdio required
  args?: string[];                // stdio optional
  cwd?: string;                   // stdio optional
  env?: Record<string, string>;   // stdio/http optional
  url?: string;                   // http required
  headers?: Record<string, string>; // http optional static headers
  request_timeout_ms?: number;    // default 30000
  oauth?: {                       // http optional
    authorization_url?: string;
    token_url?: string;
    registration_url?: string;
    client_id?: string;
    client_secret?: string;
    scope?: string;
  };
};

type McpToolDiscoveryConfig = {
  mode?: McpToolLoadingMode;      // default "auto"
  eager_threshold?: number;       // default 12
  catalog?: {
    max_entries?: number;         // default 100
    max_bytes?: number;           // default 16384
  };
  search?: {
    default_limit?: number;       // default 8
    max_limit?: number;           // default 20
  };
};

type McpConfig = {
  servers: Record<string, McpServerConfig>;
  tool_discovery?: McpToolDiscoveryConfig;
};
```

- **Server ID validation**: `^[a-zA-Z0-9_-]{1,64}$`.
- **Merge precedence**: Global config (`CODELIA_CONFIG_PATH` or storage default) merged with project config (`<cwd>/.codelia/config.json`); project overrides global by `server-id`. Setting `enabled: false` in project disables a global server.
- **Secret warnings**: `packages/runtime/src/mcp/config-secret-warnings.ts` warns on plaintext credentials in config; `${...}` interpolation is not expanded at runtime.

### 3.2 CLI Management Surface
Implemented in `packages/cli/src/commands/mcp.ts`, `mcp-config.ts`, `mcp-auth.ts`, and `packages/cli/src/mcp/probe.ts`:

```bash
codelia mcp add <server-id> --transport http --url <mcp-endpoint> [options]
codelia mcp add <server-id> --transport stdio --command <cmd> [options]
codelia mcp list [--scope effective|project|global]
codelia mcp remove <server-id> [--scope project|global]
codelia mcp enable <server-id> [--scope project|global]
codelia mcp disable <server-id> [--scope project|global]
codelia mcp test <server-id> [--scope effective|project|global]
codelia mcp auth <list|set|clear> ...
```

### 3.3 Runtime Connection, Sandboxing & Shutdown
- **Startup & Handshake** (`packages/runtime/src/mcp/manager.ts`):
  - Connects enabled servers concurrently with `initialize` (`protocolVersion: "2025-11-25"`, `capabilities: {}`), validates compatible negotiated version (`2025-11-25` or `2025-06-18`), sends `notifications/initialized`, and paginates `tools/list` (up to 100 pages).
  - Remote HTTP (`http-client.ts`) sends `MCP-Protocol-Version` and tracks `MCP-Session-Id`; redirects fail closed (`redirect: "error"`) when auth/session/custom headers are attached.
  - Local `stdio` (`protected-stdio.ts`, `stdio-client.ts`) spawns through `authorizeRuntimeShell` (`origin: "mcp_service"`), inheriting Codelia's OS sandbox and private env delivery.
- **OAuth 2.1 & Bound Token Store** (`oauth.ts`, `oauth-helpers.ts`, `packages/storage/src/mcp-auth-store.ts`):
  - Supports RFC 9728 Protected Resource Metadata + RFC 8414 Auth Server Metadata discovery, PKCE S256, Dynamic Client Registration, local callback server with manual paste fallback, and multi-process locked token refresh on 401.
  - Persists bound records (`MCP_AUTH_VERSION = 2`) keyed by server ID with `{ binding: { resource_uri, issuer?, token_endpoint?, client_id? }, tokens }` coordinated across Keychain/file storage.
- **Tool Adaptation, Deferred Discovery & Permissions** (`packages/runtime/src/mcp/tooling.ts`, `catalog.ts`, `discovery-tools.ts`, `packages/runtime/src/permissions/utils.ts`, `tool-approval.ts`):
  - Public tool name: `mcp_<serverId>_<toolSlug>_<hash8>` (max 63 chars, collision-free reverse lookup).
  - Untrusted `inputSchema` capped at 64 KiB with safe permissive object fallback.
  - `isError`/`is_error` propagated as tool execution errors; text output capped at 100k chars.
  - **Deferred tool discovery**: `mcp.tool_discovery.mode` (`auto | eager | deferred`, default `auto` with `eager_threshold: 12`) plus per-server `tool_loading` decide whether servers expose direct schemas or static `tool_search` + `mcp_call`. When deferred servers exist, a bounded deterministic `<mcp_context>` summary is appended once to the initial system prompt and `tools[]` stays static across turns (preserving prompt-cache prefixes and Anthropic bound thinking).
  - **Server-scoped permissions**: `PermissionRule` supports structured `{ tool: "mcp", mcp_server, mcp_tool? }` rules (with glob matching on `mcp_tool`). For `allow`, only structured rules (or exact canonical tool names) match — ambiguous string shorthands like `mcp_<server>_*` and bare `mcp` fail closed — and personal global `allow` rules apply automatically only to global-origin servers (`source === "global"`), never to untrusted project overrides of the same server ID until `trust_project_allows` is enabled. For `deny`, explicit `deny` always wins across eager adapters, deferred `mcp_call`, and `{ tool: "mcp_call" }`, and broad rules (`{ tool: "mcp" }`, `{ tool: "mcp_*" }`, `mcp_<prefix>*`) match conservatively fail-safe. Untrusted `annotations.readOnlyHint` remains advisory only.
- **Dynamic Lifecycle, Reconnect & UI Visibility** (`packages/protocol/src/mcp.ts`, `packages/runtime/src/mcp/reconnect.ts`, TUI `/mcp [server-id | reload [server-id] | configured]`):
  - `mcp.list` honors `scope: "loaded" | "configured"` and returns `id`, `transport`, `source`, `enabled`, `state` (`disabled | unloaded | connecting | auth_required | ready | error`), `tools`, `last_error`, and `last_connected_at`.
  - `mcp.reload` (advertised via `supports_mcp_reload`) reloads one or all configured MCP servers at runtime.
  - `stdio` unexpected exits trigger bounded reconnect backoff (3 attempts: 1s → 2s → 4s, re-invoking sandboxed `spawnStdio`), HTTP `404` with an active `MCP-Session-Id` triggers singleflight session re-initialization + 1x retry, and `notifications/tools/list_changed` triggers debounced catalog refresh (injecting `<system-reminder type="mcp.tools.changed">` on the next turn for deferred servers and invalidating the agent for the next run for eager servers).
- **Shutdown**:
  - Runtime stdin EOF, signals, and `beforeExit` idempotently close MCP clients, abort in-flight HTTP/OAuth requests, and terminate POSIX `stdio` process groups (TERM → bounded KILL) or Windows trees (`taskkill /T /F`).

### 3.4 Current Limitations & Tracked Defects
- **Tracked bugs** (being fixed in `#36` and `#45`):
  - `#36`: `McpManager.start()` OAuth-capable re-start can leak existing clients without closing them; `clientInfo.version` is hardcoded `"0.1.0"`.
  - `#45`: `toolResultToText()` stringifies multimodal MCP tool results (`image`, `audio`, embedded `resource`) via `JSON.stringify` instead of preserving supported multimodal `ContentPart`s.
- **Architectural limits** (addressed in Phase 4–5 below):
  - Tools-only client (`capabilities: {}`); no Resources, Prompts, or Elicitation.
  - Subagents exclude all MCP tools by default.

---

## 4. Update Roadmap (`Planned`)

Sequencing prioritizes **immediate everyday value** (context/cache efficiency + runtime reliability) before expanding protocol surface and adding `2026-07-28` dual-era support.

### Phase 3: Context Efficiency, Dynamic Lifecycle & Permissions (`Implemented`)

**Goal**: Make multi-server MCP setups fast, cache-friendly, recoverable, and ergonomically governable without breaking `2025-11-25` compatibility.

1. **Deferred Tool Discovery (`tool_search`)**
   - Avoid injecting all MCP tool schemas upfront when configured tool count exceeds a threshold (or when deferred mode is enabled per server/globally).
   - Expose a compact server/tool index or search tool (`mcp_tool_search` / unified `tool_search`) that resolves and activates full JSON schemas on demand.
   - **Prompt-cache invariant**: Never mutate the initial system prompt prefix mid-session when loading or refreshing MCP tools; surface newly discovered schemas or catalog deltas through tool results / `<system-reminder>` or deterministic append-only tool registration verified by `tools/prompt-cache-audit`.
2. **Dynamic Reload, Reconnect & `list_changed`**
   - Add `mcp.reload` RPC (via `packages/protocol/src/catalog.ts` + `bun run generate:protocol`) and TUI `/mcp reload [server-id]`, plus honor `mcp.list(scope="loaded" | "configured")`.
   - Handle `stdio` process exit with bounded restart/backoff (re-checking runtime sandbox/policy) and HTTP `404` expired `MCP-Session-Id` with clean re-initialization.
   - Stop dropping server-initiated JSON-RPC notifications in `StdioMcpClient` and handle `notifications/tools/list_changed` (marking catalog dirty and refreshing safely at turn boundaries without breaking active runs or prompt-cache prefixes).
3. **Server-Scoped Permission Rules**
   - Extend `PermissionRule` (`packages/config/src/index.ts`) to support server-level MCP wildcards (e.g., matching by MCP `server_id` or `mcp_<server>_*`) and explicit `allow`/`ask`/`deny` scoping, while keeping untrusted MCP tool annotations advisory only (never auto-allowing purely because a server claims `readOnlyHint: true`).

**Phase 3 Acceptance Gates**:
- Configuring 50+ MCP tools in deferred mode keeps initial tool-definition tokens bounded and passes offline prompt-cache prefix-stability tests.
- Killing a `stdio` MCP child or expiring an HTTP session recovers cleanly on next call or `/mcp reload` with zero leaked processes.
- `notifications/tools/list_changed` updates available tools by the next turn without mutating the initial system prompt prefix.

---

### Phase 4: Resources & Prompts (`Planned`)

**Goal**: Unlock read-only server context (`Resources`) and user-driven templates (`Prompts`) that remain first-class core features in both `2025-11-25` and `2026-07-28`.

1. **MCP Resource Tools** (aligns with [`future-tools.md`](./future-tools.md))
   - Detect server `capabilities.resources` and expose dedicated runtime tools:
     - `list_mcp_resources` (paginated, server filter)
     - `list_mcp_resource_templates`
     - `read_mcp_resource` (bounded bytes/chars, spillover to `ToolOutputCacheStore`, multimodal image support matching `#45` policy, untrusted data framing)
   - Keep resource reads subject to Codelia permission policy (distinct from local filesystem reads because remote/external servers cross trust boundaries).
2. **MCP Prompts (User-Driven)**
   - Detect server `capabilities.prompts` and expose `prompts/list` + `prompts/get` via runtime RPCs so TUI/Desktop/CLI users can discover and explicitly insert server prompts (e.g., via picker or slash invocation) rather than letting the model blindly auto-execute untrusted prompt templates.
   - Respect `notifications/resources/list_changed` and `notifications/prompts/list_changed` on `2025-11-25` servers.

**Phase 4 Acceptance Gates**:
- End-to-end tests with fixture MCP servers exposing resources, resource templates, and prompts (both HTTP and stdio).
- Large resource payloads spill to `ToolOutputCacheStore` without exceeding message byte caps.

---

### Phase 5: MCP `2026-07-28` Dual-Era Stateless Core, Subscriptions & MRTR Elicitation (`Planned`)

**Goal**: Adopt MCP `2026-07-28` cleanly while preserving full backward compatibility with `2025-11-25` / `2025-06-18` servers.

1. **Dual-Era Negotiation & Stateless Core (`SEP-2575`)**
   - Probe `server/discover` (or configured protocol mode `auto | 2026-07-28 | 2025-11-25`):
     - If the server advertises `2026-07-28`, run stateless mode: omit `initialize`/`MCP-Session-Id`, attach `_meta` envelope (`io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientInfo`, `io.modelcontextprotocol/clientCapabilities`) to every request, and send `Mcp-Method` + `Mcp-Name` HTTP routing headers.
     - Otherwise fall back cleanly to the `2025-11-25` stateful `initialize` handshake (no silent error masking; record negotiated era in `mcp.list` diagnostics).
   - Honor `ttlMs` and `cacheScope` hints from `server/discover`, `tools/list`, `resources/list`, and `prompts/list` in an in-memory per-runtime cache (respecting private vs public scope and manual `/mcp reload` invalidation).
2. **Opt-In Subscriptions (`subscriptions/listen`)**
   - Support `2026-07-28` `subscriptions/listen` for servers advertising subscription support so dynamic list/resource updates work cleanly without legacy standalone GET SSE streams.
3. **MRTR Elicitation (`SEP-2322`)**
   - Implement `2026-07-28` Multi Round-Trip Request Elicitation: when a server returns `input_required` with an opaque `requestState`, present the structured form through Codelia's cross-host interaction layer (`request_user_input` / `ui.prompt.request` / `ui.pick.request` / planned `InteractionRegistry` from [`tui-remote-runtime-ssh.md`](./tui-remote-runtime-ssh.md)), then resubmit the user's response + `requestState`.
   - Enforce fail-closed behavior in unattended/headless runs (`-p`) and treat all server-supplied elicitation text/schemas as untrusted UI input (never granting local permissions or leaking secrets).
   - Evaluate whether legacy `2025-11-25` server→client `elicitation/create` is needed based on real-world server adoption; prioritize MRTR.
4. **OAuth Hardening**
   - Add RFC 9207 `iss` parameter verification on authorization callbacks and align strict Resource Server audience/token validation with `2026-07-28` authorization guidance.

**Phase 5 Acceptance Gates**:
- Dual-era fixture test suite verifying identical tool/resource/prompt behavior against both a `2025-11-25` stateful server and a `2026-07-28` stateless server (including `Mcp-Method`/`Mcp-Name` headers, `_meta` envelope, and `ttlMs` cache expiry).
- MRTR Elicitation fixture test covering multi-roundtrip completion, user cancel, timeout, and headless fail-closed denial.

---

### Explicit Non-Goals & Deferred Extensions
- **Do not implement `Roots`, `Sampling`, or MCP `Logging`** — deprecated by `SEP-2577` in `2026-07-28`.
- **Defer `io.modelcontextprotocol/tasks` extension & MCP Apps** — revisit only after Phase 3–5 if concrete server workflows require long-running MCP task polling or desktop-hosted UI extensions.
- **Subagent MCP access** — remains disabled by default (per `packages/runtime/src/subagents/AGENTS.md`); any future opt-in must preserve delegated sandbox/permission ceilings.

---

## 5. References

- MCP Specification `2025-11-25`: https://modelcontextprotocol.io/specification/2025-11-25
- MCP Specification `2026-07-28` (stateless core `SEP-2575`, MRTR `SEP-2322`, deprecations `SEP-2577`, lifecycle `SEP-2596`): https://modelcontextprotocol.io/specification/2026-07-28
- Related Codelia specs: [`future-tools.md`](./future-tools.md), [`backlog.md`](./backlog.md), [`permission-model.md`](./permission-model.md), [`tui-remote-runtime-ssh.md`](./tui-remote-runtime-ssh.md), [`providers/prompt-caching.md`](./providers/prompt-caching.md)
