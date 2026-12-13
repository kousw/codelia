# Lifecycle Hooks (v1 Minimal Core)

**Status:** Implemented (v1 minimal core).

This specification defines Codelia's minimal v1 lifecycle hooks contract: user-configured external command hooks bound to Codelia's existing trust and permission boundaries without modifying `@codelia/core` or the wire protocol.

## 0. Threat Model & Responsibility Boundary (Core Premise)

Lifecycle hooks execute commands explicitly configured by the user in their own global config. Codelia separates **runtime-enforced trust boundaries** from **user responsibility**:

1. **Core runtime boundaries (must always be enforced; never delegated to the user)**:
   - **Never auto-execute repository-provided hooks**: `.codelia/config.json` inside a cloned repository is ignored in v1; hooks load exclusively from verified global `config.json`.
   - **Protect global config from model tampering**: confined tools cannot modify `~/.codelia/config.json` (already enforced by Codelia's existing authority-file protection).
2. **User responsibility (explicit non-goals for hardening)**:
   - Choosing safe, non-tamperable locations for hook commands/scripts written into global `config.json` is the user's responsibility.
   - As with other coding agents (which execute user-configured hooks directly on the host), Codelia does not sandbox user-authored global hook commands separately or layer disproportionate TOCTOU/hardlink/`PATH` hardening beyond the core boundaries above.

## 1. Events & Scope (v1)

| Event | Trigger point | Effect |
| --- | --- | --- |
| `PreToolUse` | Inside `authorize.wrap()`, after arg validation & explicit `permissions.deny`, before file binding / approval / execution | May block (`ToolPermissionDenied`) via exit `2` or stdout JSON `decision: "block"` / `continue: false`. Never grants permission or bypasses approval. |
| `PostToolUse` | After a tool actually executes (not on denial, `PreToolUse` block, pre-admission error, or abort) | May append bounded redacted feedback (`[hook:PostToolUse]`) via exit `2` or stdout JSON `additionalContext`. |
| `Stop` | Parent run terminal state (`completed` / `cancelled` / `error`) | Observe-only (no loop re-entry). `matcher` is forbidden. |
| `Notification` | `permission_prompt` (parent/operator only), `auth_prompt`, `run_error` | Observe-only. UI prompt notifications run asynchronously; excess concurrent notifications beyond cap `4` are dropped (logged under `CODELIA_DEBUG=hooks`) so approval UIs are never blocked. |

For `initialize.client_mode: "headless"` (including `-p`), the runtime waits up to
5 seconds each for `Notification(run_error)` and `Stop` before terminal status.
Interactive clients and clients that omit the mode run these hooks in the
background with a shutdown drain.

### Non-Goals (Deferred to Phase 2+)
- `SessionStart`, `UserPromptSubmit`, `PreCompact`, `SubagentStart`, `SubagentStop`
- Blocking `Stop` (loop re-entry)
- Project `.codelia/config.json` automatic execution (future phase requires digest-pinned `ProjectsPolicyStore` consent)
- `PreToolUse` argument rewriting (`updatedInput`) or approval bypass (`permissionDecision: "allow"` / `"ask"`)
- Subagent internal or parent-brokered child-channel hooks (parent `task_spawn` is covered)
- Protocol / `/stats` telemetry extensions (observability uses `CODELIA_DEBUG=hooks` and runtime logs)

## 2. Configuration & Trust Boundary

- Hooks are read **exclusively from verified global `config.json`** via `isTrustedGlobalConfigLocationSync` + `ProjectsPolicyStore.readUserConfig` (the same private-file boundary used by `resolveShellConfig`).
- Project `.codelia/config.json` `hooks` entries are ignored with a one-time runtime warning; `trust_project_allows` and `worktree.setup_command` consent are never reused.
- Other config reads/writes ignore project-level `hooks` (`ignoreHooks: true`) so unsupported repository hooks never break unrelated settings or permission rules.
- `ConfigRegistry.resolve` does not merge `hooks` across layers.
- Embedded / host-managed runtimes (`workspace.process !== "runtime"` or `config.source !== "runtime-default"`) disable local command hooks completely.
- Hooks configuration is resolved at runtime startup and re-resolved when the agent cache is invalidated (e.g. config updates or restart).

### Schema (`CodeliaConfig.hooks`)
```jsonc
{
  "version": 1,
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "shell",
        "hooks": [
          {
            "type": "command",
            "command": "~/.config/codelia/hooks/guard.sh",
            "timeout_ms": 10000,
            "on_error": "deny"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "write|edit|apply_patch",
        "hooks": [{ "type": "command", "command": "biome format --write" }]
      }
    ],
    "Notification": [
      {
        "matcher": "permission_prompt|auth_prompt",
        "hooks": [
          {
            "type": "command",
            "command": "~/.config/codelia/hooks/notify.sh"
          }
        ]
      }
    ]
  }
}
```

- **Matcher**: omitted / `""` / `"*"` matches all targets (`tool_name` for tool events, `notification_type` for `Notification`). Otherwise `|`-separated full-string globs supporting `*` only (no regular expressions, zero ReDoS risk). `matcher` is rejected on `Stop`.
- **Handler options**:
  - `type`: `"command"` (only supported type in v1)
  - `command`: non-empty string without NUL bytes
  - `enabled`: optional boolean (default `true`)
  - `timeout_ms`: optional integer `100..120000` (default `10000`)
  - `on_error`: `"ignore"` (default, fail-open) or `"deny"` (fail-closed; allowed on `PreToolUse` only)

## 3. Execution Environment & Security Invariants

1. **Direct host execution via clean platform shell**:
   - Hook commands run directly on the host as the current user via `platformShellSource(command)` (`bash --noprofile --norc -c <command>` on POSIX, `powershell.exe -NoLogo -NoProfile -NonInteractive -Command <command>` on Windows), with `cwd` set to the workspace root and one-shot `stdin: "pipe"` written once and closed immediately.
   - Hooks do not go through `ApprovalDispatcher` (avoiding Auto Review recursion) and are not separately sandboxed. Users who require full containment of hooks should run Codelia itself inside a container or VM.
2. **Environment scrubbing**:
   - Inherited environment variables are filtered through `env-filter.ts` (stripping provider secrets and loader/shell injection variables), preserving standard host essentials (`PATH`, `HOME`, `TMPDIR`, `USERPROFILE`, `SystemRoot`) and injecting `CODELIA_PROJECT_DIR` and `CODELIA_HOOK_EVENT`.
3. **Non-relaxation & pipeline order**:
   - Inside `authorize.wrap()`: schema validation → fast explicit `permissions.deny` → `PreToolUse` → existing `approvalContext` / policy-version TOCTOU check & `resolveInvocationFiles` → Codelia approval / OS sandbox → tool execution → `PostToolUse`.
   - Parallel tool execution (`#50`): only tools matching an enabled `PreToolUse` or `PostToolUse` hook downgrade to `"exclusive"`; unmatched tools preserve their existing classification.
   - Direct `tool.call` RPC runs through the same `authorize.wrap()` inside `receipts.run` (`codelia.actor: "operator"`). Direct `!cmd` (`shell.exec`) is a user command outside tool hooks.
   - Formatter writes in `PostToolUse` may change file `content_sha256`; no auto-retry occurs and existing optimistic edit guards require re-reading.

## 4. I/O Contract

- **stdin**: UTF-8 JSON object (capped at 128 KiB) + EOF:
  - Common: `schema_version: 1`, `hook_event_name`, `session_id: string | null`, `run_id: string | null` (`null` for direct `tool.call` outside an active run), `cwd`, `timestamp`, `codelia: { actor, sandbox_mode, tool_kind? }`.
  - `PreToolUse`: `tool_name`, `tool_use_id` (runtime-generated UUID per `authorize.wrap()` invocation, shared with its matching `PostToolUse` without modifying `@codelia/core`), `tool_input`, optional `tool_input_truncated: true`.
  - `PostToolUse`: `tool_name`, `tool_use_id`, `tool_input`, optional `tool_input_truncated: true`, `tool_response` (display-safe, credential-redacted, capped at 64 KiB), `is_error`, `duration_ms`.
  - `Stop`: `stop_hook_active: false`, `outcome`, `termination_reason` (`"normal" | "max_steps" | "permission_stop_turn" | "cancelled" | "error"`, no `last_assistant_message`).
  - `Notification`: `notification_type`, `title`, `message` (redacted, capped at 4 KiB), optional `tool_name`.
  - **128 KiB overflow handling**: Runtime never truncates JSON mid-stream. If `tool_input` (or `tool_response`) pushes the serialized payload past 128 KiB, runtime compacts `tool_response` to at most 8 KiB and replaces oversized string leaf values inside `tool_input` with bounded previews + `"[truncated]"` (setting `tool_input_truncated: true`) so valid JSON and path metadata remain intact. If even the compacted payload exceeds 128 KiB, the invocation fails as a hook error routed through `on_error` (preserving fail-closed semantics when `PreToolUse` sets `on_error: "deny"`).
- **Exit codes**:
  - `0`: continue; if stdout exceeds 64 KiB, treated as a hook error (`stdout_exceeded_limit`) routed through `on_error`. Otherwise, if stdout parses as a JSON object, honor `decision: "block"` + `reason` (`PreToolUse`), `continue: false` (`PreToolUse` `stop_turn`), and `additionalContext` (`PostToolUse`). Ignore `permissionDecision: "allow"` / `"ask"` and `updatedInput`.
  - `2`: intentional block (`PreToolUse`) or feedback (`PostToolUse`) using bounded redacted stderr (or stdout JSON `reason`). Ignored with warning on `Stop` / `Notification`.
  - Any other exit code, signal, timeout, or spawn failure: handled by `on_error` (`"ignore"` default, `"deny"` on `PreToolUse`).
- **Caps & redaction**: `stdout` 64 KiB, `stderr` 16 KiB; model-facing feedback capped at 4 KiB per hook (8 KiB per tool call), scrubbed for control characters and credentials, tagged `[hook:<event>]`, and never placed in Auto Review evidence or debug log bodies.
