# Headless CLI (`-p`) and Agent Client Protocol (ACP) Support

Status: Implemented (2026-12-09)

This specification defines Codelia's outward-facing non-TUI execution surfaces:

1. **Headless CLI (`codelia -p` / `--prompt`)** for CI pipelines, shell scripts, and automation.
2. **ACP stdio server (`codelia acp`)** implementing Agent Client Protocol (ACP v1) over JSON-RPC 2.0 stdio for Zed, JetBrains, and external orchestrators.

Both surfaces run cleanly from the `bun compile` standalone binary as well as npm and workspace installations without weakening Codelia's sandbox, permission, or package-boundary invariants.

---

## 1. Architecture & Package Boundaries

```mermaid
flowchart LR
  CI["CI / Shell Scripts"] --> CLI_P["@codelia/cli\nprompt-mode (-p)"]
  IDE["Zed / JetBrains / ACP Client"] --> CLI_ACP["@codelia/cli\ncommands/acp.ts (thin entrypoint)"]
  CLI_ACP --> ACP["@codelia/runtime/sdk\npackages/runtime/src/acp/"]
  ACP --> RT_IN["@codelia/runtime\nin-process startRuntime()"]
  CLI_P -. "stdio NDJSON" .-> RT_PROC["codelia runtime stdio"]
  RT_PROC --> RT_IN
```

- `@codelia/cli` remains a thin product entrypoint. It owns CLI argument parsing, stdin reading, headless output formatting, JSON Schema validation for `-p`, and launching the runtime or `startAcpServer()`. It never imports `@codelia/core` or implements agent/tool domain logic.
- `@codelia/runtime` owns the ACP protocol adapter (`packages/runtime/src/acp/`), exported through the side-effect-free `@codelia/runtime/sdk` subpath (`startAcpServer`, `createAcpServer`).
- Each ACP session binds an isolated in-process `startRuntime()` connection to that session's validated `cwd` using an in-memory stream/transport pair, avoiding process-wide `chdir` conflicts and subprocess overhead inside the standalone executable.

---

## 2. Headless CLI (`codelia -p` / `--prompt`)

### 2.1 Prompt Input & Stdin Piping

- Inline prompt: `codelia -p "Summarize changes"` or `codelia --prompt="Summarize changes"`.
- Stdin-only prompt: `echo "Explain this" | codelia -p`, `echo "Explain this" | codelia -p - --output-format json`, or `codelia --prompt="" < prompt.txt`.
- Combined prompt + piped stdin: `git diff | codelia -p "Review this diff"` combines them as `<inline prompt>\n\n<stdin text>`.
- Security/parsing invariant: when `-p` / `--prompt` is followed by a token other than `-` or `--`, that token is consumed as the prompt text so arbitrary prompt strings starting with `--` cannot accidentally enable flags such as `--sandbox-mode` or `--harbor-shell-approval`.
- When stdin is a TTY, stdin is not read. When stdin is piped and non-empty, UTF-8 input is read up to 10 MiB; empty/whitespace-only piped stdin is ignored when inline prompt text is present. If both are empty, the command exits with code `1`.

### 2.2 Output Formats (`--output-format <text|json|stream-json>`)

| Format | Stdout behavior | Stderr behavior |
| --- | --- | --- |
| `text` (default) | Final assistant response (or validated JSON when `--json-schema` is set) | Runtime stderr + optional progress when `CODELIA_PROMPT_PROGRESS_STDERR=1` |
| `json` | Single JSON result object (`schema_version: 1`, `type: "result"`) on success, error, or cancellation | Runtime stderr (machine output stays clean on stdout) |
| `stream-json` | NDJSON stream (`init`, `delta`, `event`, `metrics`, `approval`, terminal `result`) | Runtime stderr |

- `stream-json` opts into `ui_capabilities.supports_text_delta: true` to emit provisional `delta` frames alongside authoritative `event` frames.
- Terminal `result` payload fields:
  - `schema_version`: `1`
  - `type`: `"result"`
  - `status`: `"completed" | "error" | "cancelled"`
  - `is_error`: boolean
  - `exit_code`: number (`0`, `1`, or `130`)
  - `session_id`, `run_id`
  - `model`: `{ provider?, name?, reasoning? }`
  - `sandbox_mode`: `{ requested?, applied? }`
  - `approval_policy`: `"deny" | "approve-once"`
  - `result`: final text (or canonical validated JSON string when `--json-schema` succeeds)
  - `structured_output`: parsed JSON value when `--json-schema` succeeds
  - `termination_reason`: `"normal" | "max_steps" | "permission_denied" | "budget_exceeded" | "schema_validation_failed"`
  - `duration_ms`, `usage` (`TelemetrySummary`), `cost_usd`, `session_usage` (`TelemetrySummary`)
  - `error`: `{ message, info? }` on failure

### 2.3 Overrides & Guardrails

- `--model <[provider/]name>`: applied via `model.set` with `scope: "session"` before `run.start`. If prefixed with a configured provider ID from `initialize.model_providers`, splits into `provider` and `name`; otherwise keeps the active provider (preserving OpenRouter `vendor/model` names).
- `--reasoning <low|medium|high|xhigh>`: applied via `model.set` with `scope: "session"`. When `--model` is omitted, resolves the active provider and model via `model.list` first.
- `--cwd <path>`: validated as an accessible directory and passed to runtime startup (`--cwd <realpath>`).
- `-r, --resume <session_id>`: binds the existing session via `session.open` before any session-scope `model.set` (preserving the session-override invariant in `ui-protocol.md §5.5.1`). Omitting the ID fails cleanly in headless mode.
- `--max-turns <n>`: positive integer passed as `run.start.max_steps`, enforced by `Agent.runStream` (`termination_reason: "max_steps"`).
- `--max-budget-usd <amount>`: positive finite USD cap passed as `run.start.max_budget_usd`, enforced by runtime after each LLM call before continuing to tool execution or the next model step (terminating with safe `BudgetExceededError` / `code: "budget_exceeded"`).
- `--json-schema <json|@file>`: loads and validates a JSON Schema object upfront, instructs the model to emit schema-compliant JSON only, validates the output locally, performs up to 2 bounded repair follow-up turns in the same session if validation fails (within turn/budget caps), and fails with exit code `1` (`termination_reason: "schema_validation_failed"`) if still invalid.

### 2.4 Non-Interactive Approval Policy (`--approval-policy <deny|approve-once>`)

- Default is `deny`: headless mode declares `supports_confirm: false`, `supports_prompt: false`, `supports_pick: false` (unless Harbor mode is explicitly active). Confined sandbox modes fail closed on interactive confirmations; `--sandbox-mode full-access` continues to use runtime's own `full_access_auto_allow` (explicit `permissions.deny` rules and protected paths still apply).
- `--approval-policy approve-once`: opt-in CI policy for confined sandboxes (`readonly` / `workspace-write`) that keeps OS isolation, `permissions.deny`, and `protected_paths` enforced while auto-approving runtime `ui.pick.request` items strictly matching:
  - `approval === true`
  - `run_id === activeRunId`
  - `multi !== true`
  - `escalation !== "unsandboxed"` (unsandboxed escalations are **never** auto-approved)
  - exact `<uuid>/allow_once` choice ID (**never** saves session/project/workspace rules)
- Existing `--harbor-shell-approval` + `CODELIA_HARBOR_SHELL_APPROVAL=1` + `--sandbox-mode full-access` behavior remains unchanged.

### 2.5 Incompatibility with `-w` / `--ssh`

- `-w` / `--worktree` and `--ssh` remain TUI-only and are explicitly rejected with `-p` / `--prompt` (use `--cwd <path>` for local directory selection, or invoke `ssh <host> codelia -p ...` for remote headless execution).

---

## 3. Agent Client Protocol (`codelia acp`)

### 3.1 Command & Transport

- Command: `codelia acp [--sandbox-mode <readonly|workspace-write|full-access>] [--cwd <path>]`
- Transport: JSON-RPC 2.0 NDJSON over `stdin`/`stdout`. `stdout` carries ACP frames exclusively; diagnostics and runtime logs go to `stderr`.
- Preserves JSON-RPC `id` types (`string | number`) per JSON-RPC 2.0 / ACP v1.

### 3.2 Supported ACP v1 Methods & Runtime Mapping

| ACP Method | Direction | Codelia Runtime Mapping |
| --- | --- | --- |
| `initialize` | Client → Agent | Negotiates `protocolVersion: 1`; advertises `loadSession: true`, `promptCapabilities: { image: true, audio: false, embeddedContext: true }`, `sessionCapabilities: { list: {} }`. |
| `authenticate` | Client → Agent | No-op acknowledgement (`{}`); credentials come from Codelia auth/env. |
| `session/new` | Client → Agent | Validates `cwd`, starts an isolated in-process runtime with a pre-bound `sessionId`, initializes runtime (`supports_text_delta`, `supports_structured_approval`, `supports_pick`, `supports_confirm`, `supports_auth_management`), and returns `{ sessionId, modes, models }`. |
| `session/load` | Client → Agent | Validates `sessionId` and `cwd`, binds via `session.open`, replays persisted history via `session.history` as ACP `session/update` notifications (`user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`), and returns `{ modes, models }`. |
| `session/list` | Client → Agent | Lists Codelia sessions via `session.list` (optionally scoped by `cwd`). |
| `session/set_mode` | Client → Agent | Maps ACP mode IDs (`readonly`, `workspace-write`, `full-access`) to runtime `sandbox.set`, respecting CLI/env override locks and idle-only admission. Emits `current_mode_update` on change. |
| `session/set_model` | Client → Agent | Maps `<provider>/<name>` or `<name>` to session-scope `model.set`. |
| `session/prompt` | Client → Agent | Maps ACP `ContentBlock[]` (`text`, `image`, `resource`, `resource_link`) to `run.start`, streams `session/update` notifications, bridges permissions via `session/request_permission`, and resolves with `stopReason` (`end_turn`, `max_turn_requests`, `refusal`, `cancelled`) plus `_meta.codelia` usage summary. |
| `session/cancel` | Client → Agent (notif) | Cancels pending permission waits and sends `run.cancel` for the session's active run. |
| `session/update` | Agent → Client (notif) | Streams `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `user_message_chunk`, and `current_mode_update`. Deduplicates provisional `text.delta`/`reasoning.delta` against authoritative `text`/`reasoning`/`final`. |
| `session/request_permission` | Agent → Client | Maps runtime `ui.pick.request` (structured approval) and `ui.confirm.request` to ACP `PermissionOption[]` (`allow_once`, `allow_always`, `reject_once`, `reject_always`). Cancelled/invalid responses fail closed. |

### 3.3 Security & Lifecycle Invariants

- All sandbox modes, explicit `permissions.deny` rules, `protected_paths`, and unsandboxed escalation guards remain enforced by `@codelia/runtime`.
- `session/new` rejects non-absolute or inaccessible `cwd`.
- `ui.prompt.request` fails closed (`{ value: null }`) because ACP does not expose free-text prompts.
- On `stdin` EOF or `SIGINT`/`SIGTERM`, the ACP server cancels active runs and closes every in-process runtime connection cleanly so tasks, MCP clients, attachments, and worktree ownership are released.
