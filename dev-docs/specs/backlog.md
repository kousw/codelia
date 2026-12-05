# Backlog

Deferred work inventory organized by topic. New items do not use numeric `B-NNN` IDs (legacy IDs remain only where existing specs link to them; retired IDs are never reused).

## Runtime & Sandbox

<a id="cloud-gvisor"></a>

- **Hosted Linux workers with gVisor** (legacy `B-043`): Evaluate gVisor (`runsc`) for hosted Linux workers, reusing Codelia's sandbox permission contract and acceptance tests when hosted workers are in scope. [Local sandbox design](./command-approval-reference.ja.md#mxc-evaluation)

- **Windows user-shell environment & MXC `ProcessContainer` sandbox**: Add `win32` case-insensitive env-key handling (deduplicating `Path`/`PATH` and preserving `ProgramFiles(x86)`), evaluate verified `pwsh.exe` + UTF-8 console output and `env-only` user environment snapshots (keeping PowerShell function snapshots gated on a PowerShell AST analyzer), and add a Windows `mxc-launcher` / `ProcessContainer` backend once native qualification blockers are resolved. [User-shell and confined sandbox](./user-shell-and-confined-sandbox.md) · [Windows MXC qualification](./windows-mxc-qualification.md)

- **Subagent orchestration & `/tasks` follow-ups** (legacy `B-030`): Shared-workspace and worktree children with bounded execution and parent-mediated collaboration are implemented. Remaining: root+child aggregate token/cost budget enforcement, child `resume`/`fork` context modes, recursive children, interactive `/tasks` inspection (read-only child history viewing and Goal controls), and shell-task process-identity verification during orphan cleanup. [Task orchestration](./task-orchestration.md)

- **Remote runtime over SSH**: Add an SSH transport adapter (`ssh -T`, non-interactive auth, generation-scoped reconnect and status resynchronization) so local clients can drive a remote Codelia runtime while reusing chunked attachment uploads and guarding local-only operations. [Remote runtime over SSH](./tui-remote-runtime-ssh.md)

- **Provider streaming watchdogs & history/write hardening**: Complete remaining stream-first watchdogs (distinct first-byte and stream-idle timeouts, incomplete tool-call diagnostics, and buffered-delivery replay guards across remaining streaming adapters), bound `session.history` tail buffering during streaming reads (`packages/runtime/src/rpc/history.ts`), and evaluate read-coverage guards before full-file overwrites. [Retry and failures](./providers/retry-and-failures.md)

- **Opt-in heavy CPU/heap profiler snapshots and issue-report export**: Lightweight live Telemetry + TUI Perf (`Alt+P`/`/perf`), `/stats` (`/diag`), and `telemetry.get` runtime memory/phase telemetry are implemented. Remaining: opt-in deep CPU/heap snapshot triggers and export bundles for investigating sustained spikes/leaks.

## Providers & Context

- **Cross-provider prompt-cache optimization & prefix-stability testing**: Audit per-provider prompt-cache behavior across built-in connectors (including OpenAI GPT-6.2 leading `developer`-message lowering, Anthropic cache breakpoint stability, and consistent cache-key/hint placement) and add deterministic multi-turn prefix-stability fixture tests so regressions are caught offline without live API calls. [Providers](./providers/README.md)

- **Model-driven context compaction (exploratory)**: Evaluate an opt-in, phase-boundary `context_compact` tool (informed by model-managed context research such as NVIDIA NOOA / `arXiv:2611.34147`) layered over Codelia's append-only conversation archive (`conversation_search` / `conversation_read`). Scope to whole-prefix compaction rather than mid-history edits to preserve commercial API prefix caches, and gate adoption on measured cache-hit and cost telemetry. [Context management](./context-management.md) · [Conversation archive](./conversation-archive.md)

## Tools, MCP & Skills

- **MCP standards evolution, dynamic refresh & deferred discovery**: Evaluate dual-path protocol support beyond `2025-11-25` toward `2026-07-28` (stateless core, `server/discover`, cache hints / opt-in subscriptions, MRTR `elicitation`), add server-driven and manual tool catalog refresh (`list_changed`), and evaluate progressive deferred tool exposure (`tool_search`) alongside planned MCP resource tools. [MCP integration](./mcp.md)

- **Agent Skills standards compliance, cache-safe refresh & built-in skills**: Align `SKILL.md` parsing with the current `agentskills.io` specification (full YAML frontmatter including multiline values, `compatibility`, `license`, `metadata`, and `allowed-tools`), bound recursive catalog discovery, add mid-session refresh without mutating the initial system-prompt prefix (refreshing `skill_search`/`skill_load` and surfacing deltas via `<system-reminder>`), and evaluate overridable built-in skills. [Skills](./skills.md)

- **Future built-in tool additions**: `apply_patch`, `webfetch`, `view_image`, and TUI-local `tui_ask_user_choice` are implemented. Remaining: `lsp`, MCP resource tools, and cross-host `request_user_input` (generalizing interactive user questions beyond TUI-local client tools; keep split todo tools as-is unless evidence changes). [`future-tools.md`](./future-tools.md)

## Automation & Super-agent (Exploratory)

- **Scheduled automation & quiet inbox triage (exploratory)**: Explore headless scheduled runs over existing primitives (non-interactive execution, `WorktreeService` isolation with clean-checkout auto-removal, OS sandbox modes, and token budgets): declarative Markdown/frontmatter definitions, upfront scope approval, OS-scheduler integration (`launchd` / `systemd` / `cron`) without requiring a resident daemon initially, and Heartbeat/Inbox triage that surfaces only actionable findings or diffs. [Worktree management](./worktree.md) · [Goals](./goals.md)

- **Headless Super-agent control plane (Router / Worker / Watchdog, exploratory)**: Explore a UI-agnostic, always-on control plane above `@codelia/core` and `@codelia/runtime/sdk` combining a Router–Worker topology with Codelia's durable-lite split runtime: unified Event Ingress (timers, webhooks, external chat) with two-level filtering (deterministic fast path + lightweight decision/semantic slow path), a long-lived Router delegating to isolated suspend/resume Workers, and a Watchdog loop for stall/failure recovery. Keep orchestration state headless so clients stay thin views (TUI `attach` for single-thread Router interaction plus `/inbox` and `/tasks`, with optional Web/IM or GPUI Desktop views for broader multi-worker oversight). [Managed agent architecture](./managed-agent-architecture.md) · [Agentic web](./agentic-web.md)

## TUI & UX

- **TUI applied sandbox-mode visibility**: Surface the runtime-confirmed applied sandbox mode in the TUI status bar separately from approval/auto-review state (using `sandbox.get` and avoiding unconfirmed values across reconnects). [Command approval](./command-approval-and-auto-review.md)

- **Clipboard file and image attachments follow-ups**: `Alt+V` copied file-list/image paste, immutable originals, bounded transfers, and session-owned reads are implemented. Remaining: native clipboard acceptance across target platforms, format-specific readers, and long-term blob garbage collection. [`input-attachments.md`](./input-attachments.md)

- **TUI multiline input key portability (`Shift+Enter`)**: Investigate Windows Terminal and embedded terminal hosts (such as Cursor on macOS), validate keyboard protocol coverage, and evaluate explicit configuration/fallbacks beyond `Ctrl+J` and backslash+`Enter`.

- **TUI live run elapsed timing**: `crates/tui/src/app/app_state/methods.rs` tracks duration and `crates/tui/src/app/handlers/runtime_response/apply.rs` / `status.rs` display it on completion. Remaining: show live elapsed time while a run is active and assess terminal error/cancellation display.

- **Fuzzy picker filtering (`nucleo-matcher`)**: Evaluate fast fuzzy filtering for large model/session/tool pickers at scale.

## Release & Distribution

- **Nightly / prerelease npm channel (`@nightly`)**: Add an automated nightly (or opt-in prerelease) publish flow on top of `.github/workflows/publish-npm.yml` using prerelease semver versions (e.g. `X.Y.Z-nightly.YYYYMMDD.<sha>`) and the `nightly` npm dist-tag without moving `latest`, covering all 5 platform TUI packages + TS packages in dependency order, clean-install verification, and opt-in channel awareness in `codelia update`. [npm publish runbook](../npm-publish.md) · [Self-update](./self-update.md)

## Architecture & Refactoring (Optional)

- **Optional architecture refactoring candidates (2026-11-28 review)**: Non-mandatory triage of cross-package design improvements (Tier A/B/C with decision criteria, GPUI-only desktop stance, and thin CLI launcher boundary). [`../audits/2026-11-28-architecture-refactor-candidates.md`](../audits/2026-11-28-architecture-refactor-candidates.md)
