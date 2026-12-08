# Specification index

This directory contains maintainer-facing product and architecture contracts.
Use this index to find the canonical document and to distinguish implemented
behavior from proposals before changing code.

Last reviewed: 2026-11-28.

## Status labels

- **Implemented**: the document declares that its main contract is implemented.
- **Partial**: a meaningful subset is implemented and remaining scope is explicit.
- **Mixed**: the document intentionally contains both current and target behavior.
- **Proposed**: design/spec only; do not describe it as current behavior.
- **Experimental**: implemented behind an opt-in or unstable boundary.
- **Backlog**: deferred work inventory rather than an implementation contract.
- **Historical**: completed or dated planning material retained for context.
- **Unstated**: the document has no clear top-level status and needs reconciliation.

Status in the document itself remains authoritative. This table exposes missing or
conflicting declarations; it must not be used to promote an `Unstated` document to
implemented behavior.

## Foundations and cross-cutting architecture

| Document | Status | Purpose |
| --- | --- | --- |
| [`core-types.md`](./core-types.md) | Unstated | Shared Core type contracts |
| [`runtime-environment-contract.md`](./runtime-environment-contract.md) | Partial | Implemented MVP embedding boundary plus future axes |
| [`ui-protocol.md`](./ui-protocol.md) | Mixed | Implemented runtime protocol and planned extensions |
| [`headless-and-acp.md`](./headless-and-acp.md) | Implemented | Headless CLI (`-p`/`--prompt`) stdin/JSON/CI guardrails and Agent Client Protocol (ACP v1) stdio adapter (`codelia acp`) |
| [`protocol-codegen.md`](./protocol-codegen.md) | Implemented | Zod protocol schemas, method catalog, standalone `crates/protocol` crate, method table and shared fixtures (B-024) |
| [`runtime-client.md`](./runtime-client.md) | Partial | Shared Rust runtime-connection crate (`crates/runtime-client`) architecture, invariants, and TUI/GPUI consumer contract |
| [`storage-layout.md`](./storage-layout.md) | Unstated | Local storage layout and ownership |

## Agent, context, and orchestration

| Document | Status | Purpose |
| --- | --- | --- |
| [`agent-loop.md`](./agent-loop.md) | Mixed | Current agent loop and planned retry/termination behavior |
| [`agents-hierarchy-loading.md`](./agents-hierarchy-loading.md) | Mixed | AGENTS hierarchy loading and planned events |
| [`context-management.md`](./context-management.md) | Unstated | Tool-output cache and compaction |
| [`goals.md`](./goals.md) | Implemented | Session goals, bounded continuation and token accounting in the local TUI |
| [`task-orchestration.md`](./task-orchestration.md) | Mixed | Task/shell substrate and fresh subagents in shared workspaces or separate worktrees. Aggregate-budget enforcement is planned. |
| [`subagent-collaboration.md`](./subagent-collaboration.md) | Implemented | Shared writing, parent/child/sibling mailboxes, parent approval and shell execution, safe-boundary context injection |
| [`worktree.md`](./worktree.md) | Mixed | Managed Git worktrees for CLI, TUI, and subagents, with policy inheritance and gated setup. Desktop integration is planned. |
| [`session-resume-semantics.md`](./session-resume-semantics.md) | Implemented | Core session resume semantics |

## Providers and models

Provider-specific transport, serialization, and error contracts live together in
[`providers/`](./providers/).

| Document | Status | Purpose |
| --- | --- | --- |
| [`providers/README.md`](./providers/README.md) | Implemented | Common provider interface (`BaseChatModel`, eight built-in connectors + named Responses endpoints, shared usage/timing and `ProviderFailure` boundary) |
| [`providers/retry-and-failures.md`](./providers/retry-and-failures.md) | Partial | Implemented common classification/retry/redaction policy plus remaining transport watchdogs |
| [`providers/prompt-caching.md`](./providers/prompt-caching.md) | Mixed | Per-provider turn structure, thinking/tool-call replay, assumed cache contracts, and live calibration log |
| [`providers/anthropic-provider.md`](./providers/anthropic-provider.md) | Implemented | Native Claude Messages; Sonnet/Haiku 5.5 effort, admission and durable signed thinking replay |
| [`providers/openrouter.md`](./providers/openrouter.md) | Implemented | OpenRouter provider behavior with planned extensions |
| [`providers/openai-websocket-mode-experimental.md`](./providers/openai-websocket-mode-experimental.md) | Experimental | Opt-in OpenAI Responses WebSocket transport |
| [`providers/codex-backend-metadata.md`](./providers/codex-backend-metadata.md) | Implemented | Selected Codex metadata: per-turn routing, verification/buffering status and bounded diagnostics |
| [`providers/google-provider.md`](./providers/google-provider.md) | Implemented | Native Gemini Interactions chat/tools and custom image generation; live smoke recorded |
| [`providers/deepseek-provider.md`](./providers/deepseek-provider.md) | Implemented | API-key stateless Responses, Flash/V4-Pro, plaintext reasoning/tool replay |
| [`providers/moonshot-provider.md`](./providers/moonshot-provider.md) | Implemented | Native Moonshot/Kimi provider |
| [`providers/xai-provider.md`](./providers/xai-provider.md) | Implemented | Native xAI/Grok provider |
| [`providers/zai-provider.md`](./providers/zai-provider.md) | Implemented | Native Z.ai/GLM provider |
| [`providers/responses-endpoints.md`](./providers/responses-endpoints.md) | Implemented | Configured named HTTP Responses endpoints (config/auth/model/TUI/child integration; live gateway validation pending) |
| [`providers/image-generation.md`](./providers/image-generation.md) | Partial | Public OpenAI/OpenRouter image adapters; dated external matrix and pinned Codex research; paid live access unverified |
| [`model-metadata.md`](./model-metadata.md) | Unstated | Model registry and models.dev metadata |
| [`model-parameter-ui.md`](./model-parameter-ui.md) | Unstated | Cross-provider reasoning parameter mapping |

## Tools, permissions, and isolation

| Document | Status | Purpose |
| --- | --- | --- |
| [`tools.md`](./tools.md) | Unstated | Tool definition, validation, DI, and serialization |
| [`edit-tool.md`](./edit-tool.md) | Mixed | Current and target edit/write guards |
| [`future-tools.md`](./future-tools.md) | Partial | Implemented and deferred built-in tool candidates |
| [`search-tool.md`](./search-tool.md) | Proposed | Native and local-fallback search policy |
| [`image-generation.md`](./image-generation.md) | Partial | Implemented `/image-model` public API, Codex OAuth, and Google custom routes, immutable PNG/JPEG references, v2 stored auth coexistence, edit/inspect/export and artifact preview; native/hosted output and image-key entry UI remain planned |
| [`decisions.md`](./decisions.md) | Implemented | OpenAI and Google API-key decisions on shared text/images, permissions and bounded one-shot transport; live access unverified |
| [`mcp.md`](./mcp.md) | Mixed | MCP host integration: implemented `2025-11-25` HTTP/OAuth, sandboxed stdio & Tools baseline plus Phase 3–5 roadmap (`tool_search`, dynamic refresh, Resources/Prompts, `2026-07-28` dual-era stateless core & MRTR Elicitation) |
| [`skills.md`](./skills.md) | Partial | Implemented skills phases and follow-ups |
| [Command approval and local execution](./command-approval-and-auto-review.md) · [Illustrated guide](./command-approval-implementation.html) · [Illustrated guide (Japanese)](./command-approval-implementation.ja.html) · [Engineering notes and test evidence (Japanese)](./command-approval-reference.ja.md) | Implemented | Current local admission, OS protections, saved rules, migration and platform coverage |
| [`user-shell-and-confined-sandbox.md`](./user-shell-and-confined-sandbox.md) | Partial | Language-agnostic user-shell snapshot, confined env delivery (`mxc-launcher` v4), `shell.snapshot.*` RPCs, and manifest deny-taint / Auto Review contracts (POSIX implemented; Windows follow-ups tracked) |
| [`permission-model.md`](./permission-model.md) | Partial | Permission model for sandbox-first Auto approve: the sandbox mode as the delegated scope, OS-enforced boundaries for everything outside it, one-time permission requests reviewed at that boundary, deny handling, evaluation gates, and residual risks |
| [`sandbox-isolation.md`](./sandbox-isolation.md) | Proposed | Worker isolation design and platform constraints |
| [`windows-mxc-qualification.md`](./windows-mxc-qualification.md) | Partial | Pinned Windows ProcessContainer qualification harness, observed ACL/IPC scope, and outstanding native acceptance |

## Runtime, sessions, and observability

| Document | Status | Purpose |
| --- | --- | --- |
| [`auth.md`](./auth.md) | Mixed | Implemented auth flows and planned work |
| [`session-store.md`](./session-store.md) | Implemented | Original messages, active context, event compression, opt-in dumps and independent usage |
| [`conversation-archive.md`](./conversation-archive.md) | Implemented | Original-message journal, active checkpoints and autonomous retrieval |
| [`run-visibility.md`](./run-visibility.md) | Unstated | Run/tool progress projection |
| [`llm-call-diagnostics.md`](./llm-call-diagnostics.md) | Implemented | Always-on `run.metrics`/`run.summary`, `telemetry.get`, `Alt+H`/`Alt+P`/`/stats` telemetry UI, and `--diagnostics` transcript expansion |
| [`langfuse-observability.md`](./langfuse-observability.md) | Proposed | Optional Langfuse tracing |
| [`startup-execution-environment-meta.md`](./startup-execution-environment-meta.md) | Implemented | Startup environment metadata |
| [`shell-background-execution.md`](./shell-background-execution.md) | Implemented | Background shell task behavior |
| [`agentic-web.md`](./agentic-web.md) | Proposed | Durable-lite multi-instance web execution |
| [`managed-agent-architecture.md`](./managed-agent-architecture.md) | Proposed | Durable-lite Loop Worker / Sandbox Worker split runtime for hosted managed agents |
| [`terminal-bench.md`](./terminal-bench.md) | Partial | Core benchmark support plus deferred hardening |

## TUI

| Document | Status | Purpose |
| --- | --- | --- |
| [`tui-architecture.md`](./tui-architecture.md) | Implemented | TUI module boundaries and interaction loop |
| [`tui-tea-architecture.md`](./tui-tea-architecture.md) | Implemented | TEA messages, effects, overlays and RPC contracts |
| [`tui-operation-reference.md`](./tui-operation-reference.md) | Implemented | Current user-visible TUI behavior |
| [`tui-image-preview.md`](./tui-image-preview.md) | Implemented | Local file/composer-image preview, bounded worker, query-free halfblocks, opt-in alternate Kitty, and manual native visual gates |
| [`tui-terminal-mode.md`](./tui-terminal-mode.md) | Mixed | Implemented startup mode selection plus deferred live switching and split-footer work |
| [`tui-owned-text-selection.md`](./tui-owned-text-selection.md) | Partial | Implemented visible-log drag selection/native+WSL copy, with OSC 52 and auto-scroll deferred |
| [`tui-render-state-machine.md`](./tui-render-state-machine.md) | Mixed | Rendering state and migration target |
| [`tui-log-component-projection.md`](./tui-log-component-projection.md) | Unstated | Log component projection design |
| [`tui-distribution.md`](./tui-distribution.md) | Mixed | Current and planned TUI packaging |
| [`self-update.md`](./self-update.md) | Implemented | Background npm dist-tag checks, in-place global npm self-update, `codelia update [--check]`, and TUI startup notices |
| [`tui-bang-shell-mode.md`](./tui-bang-shell-mode.md) | Partial | Implemented phase-1 bang shell mode |
| [`tui-clipboard-image-paste.md`](./tui-clipboard-image-paste.md) | Unstated | Clipboard image input behavior |
| [`input-attachments.md`](./input-attachments.md) | Partial | Clipboard file import, transfer, session-owned originals and bounded reads. Native platform acceptance and format-specific readers remain open |
| [`tui-inline-scrollback-validation.md`](./tui-inline-scrollback-validation.md) | Implemented | Inline scrollback validation record |
| [`tui-input-queueing.md`](./tui-input-queueing.md) | Implemented | Local in-memory prompt FIFO and queue commands |
| [`tui-run-steer.md`](./tui-run-steer.md) | Implemented | Mid-run steer injection at safe step boundaries with queue fallback |
| [`tui-remote-runtime-ssh.md`](./tui-remote-runtime-ssh.md) | Partial | Remote runtime over SSH (Stage 0 + Stage 1 implemented; Stage 2+ resident attach/resync planned) |
| [`tui-wrap-indent-continuation.md`](./tui-wrap-indent-continuation.md) | Proposed | Wrapped-line indentation |

## Desktop

The product-first desktop family is under [`desktop/`](./desktop/). These are target
contracts unless a document explicitly records implemented behavior.

| Document | Status | Purpose |
| --- | --- | --- |
| [`desktop/overview.md`](./desktop/overview.md) | Proposed | Product shape and shared principles |
| [`desktop/information-architecture.md`](./desktop/information-architecture.md) | Proposed | Main desktop regions and navigation |
| [`desktop/workspace-management.md`](./desktop/workspace-management.md) | Proposed | Workspace/session ownership |
| [`desktop/session-chat.md`](./desktop/session-chat.md) | Proposed | Conversation and run interaction |
| [`desktop/context-and-runtime.md`](./desktop/context-and-runtime.md) | Proposed | Runtime/protocol integration |
| [`desktop/file-tree-viewer.md`](./desktop/file-tree-viewer.md) | Proposed | File inspection surface |
| [`desktop/git-viewer.md`](./desktop/git-viewer.md) | Proposed | Git status/diff surface |
| [`desktop/shell-integration.md`](./desktop/shell-integration.md) | Proposed | Shell surface and context handoff |
| [`desktop/mvp.md`](./desktop/mvp.md) | Proposed | First delivery subset |
| [`desktop/gpui-shell.md`](./desktop/gpui-shell.md) | Partial | GPUI desktop shell implementation strategy and prototype record |

## Planning, deferred work, and archive

| Document | Status | Purpose |
| --- | --- | --- |
| [`backlog.md`](./backlog.md) | Backlog | Canonical deferred work inventory |
| [`../archive/README.md`](../archive/README.md) | Historical | Retired lane specs, superseded bootstrap architecture, and implementation plans |

## Placement rule

- Put stable behavior and target contracts under the relevant subsystem here; keep specs compact and contract-focused rather than duplicating code-owned model tables or step-by-step implementation diaries.
- Move superseded or completed bootstrap planning documents into `dev-docs/archive/`.
- Put temporary execution checklists in ignored `plan/`, not in this directory.
- Put operator procedures in `dev-docs/` runbooks, not in specs.
- Put audit evidence in `dev-docs/audits/`.
- Add new provider-specific documents under `dev-docs/specs/providers/` and link
  them from both this index and `providers/README.md`.
