# Backlog

Deferred work inventory organized by topic. New items do not use numeric `B-NNN` IDs (legacy IDs remain only where existing specs link to them; retired IDs are never reused).

## Runtime & Sandbox

<a id="cloud-gvisor"></a>

- **Hosted Linux workers with gVisor** (legacy `B-043`): Evaluate gVisor (`runsc`) for hosted Linux workers, reusing Codelia's sandbox permission contract and acceptance tests when hosted workers are in scope. [Command approval and local execution](./command-approval-and-auto-review.md)

- **Windows user-shell environment & MXC `ProcessContainer` sandbox**: Add `win32` case-insensitive env-key handling (deduplicating `Path`/`PATH` and preserving `ProgramFiles(x86)`), evaluate verified `pwsh.exe` + UTF-8 console output and `env-only` user environment snapshots (keeping PowerShell function snapshots gated on a PowerShell AST analyzer), and add a Windows `mxc-launcher` / `ProcessContainer` backend once native qualification blockers are resolved. [User-shell and confined sandbox](./user-shell-and-confined-sandbox.md) · [Windows MXC qualification](./windows-mxc-qualification.md)

- **Subagent orchestration & `/tasks` follow-ups** (legacy `B-030`): Shared-workspace and worktree children with bounded execution and parent-mediated collaboration are implemented. Remaining: root+child aggregate token/cost budget enforcement, child `resume`/`fork` context modes, recursive children, interactive `/tasks` inspection (read-only child history viewing and Goal controls), and shell-task process-identity verification during orphan cleanup. [Task orchestration](./task-orchestration.md)

- **Remote runtime over SSH (Stages 2–4)**: Stage 0 (shared `crates/runtime-client` connection boundary and `codelia runtime stdio`) and Stage 1 (`--ssh <host>[:<path>]`, `--ssh-remote-cmd`, `/reconnect` / `F5`, remote-safe attachment/artifact transfer, and local-only guards) are implemented. Remaining: resident per-workspace daemon with `codelia runtime attach` over UDS, generation-scoped reconnect with wire-event replay/status resynchronization, and multi-workspace desktop reuse. [Remote runtime over SSH](./tui-remote-runtime-ssh.md)

- **Provider streaming watchdogs & history/write hardening**: Complete remaining stream-first watchdogs (distinct first-byte and stream-idle timeouts, incomplete tool-call diagnostics, and buffered-delivery replay guards across remaining streaming adapters), bound `session.history` tail buffering during streaming reads (`packages/runtime/src/rpc/history.ts`), and evaluate read-coverage guards before full-file overwrites. [Retry and failures](./providers/retry-and-failures.md)

- **Opt-in heavy CPU/heap profiler snapshots and issue-report export**: Lightweight live Telemetry + TUI Perf (`Alt+P`/`/perf`), `/stats` (`/diag`), and `telemetry.get` runtime memory/phase telemetry are implemented. Remaining: opt-in deep CPU/heap snapshot triggers and export bundles for investigating sustained spikes/leaks.

- **Parallel tool execution follow-ups**: Single-turn parallel execution for read-only built-in tools, `edit`/`apply_patch` `dry_run` previews, and confined `shell` `localRead` commands (bounded concurrency with approval preflight and in-order event release) is implemented in `@codelia/core` and `@codelia/runtime`. Remaining: opt-in interleaved live TUI tool cards while parallel calls are in flight, distinct wall-clock tool-batch telemetry (`tool_wall_ms`), and subagent parallel tool execution. [Agent loop](./agent-loop.md) · [Tools](./tools.md)

- **Shell PTY & large-output follow-ups**: Large-output capture now keeps up to 4 MiB in memory and spills safely to same-FS temp files with monotonic 64 MiB prefix + rolling tail retention (eliminating the 10 MiB forced `SIGTERM` kill) while preserving `tool_output_cache` compatibility, and the `shell` tool supports opt-in sandboxed POSIX PTY (`pty=true` via `codelia-helper pty` on macOS Seatbelt/MXC and POSIX `full-access`, failing closed on Linux MXC/gVisor and Windows). Remaining: Linux MXC PTY CI e2e enablement, Windows ConPTY / gVisor PTY support, terminal resize/raw-byte control, and full TUI interactive PTY attach. [Shell background execution](./shell-background-execution.md)

- **Scoped network egress follow-ups**: Ephemeral per-launch HTTP/HTTPS `CONNECT` domain allowlist proxying (`network_allow_domains` + verified global `shell.network.{allow_domains,deny_domains}`), SSRF/private-IP/DNS-rebinding/TLS-SNI guards, Auto Review integration, and OS proxy-only enforcement are implemented for macOS Seatbelt/MXC and Linux MXC Bubblewrap (gVisor and Windows fail closed). Remaining: Linux MXC live proxy CI e2e, per-launch proxy authentication once `mxc-sdk` supports credentials, Windows/gVisor parity, corporate upstream proxy chaining (`HTTP_PROXY`/`HTTPS_PROXY` forwarding), bound retry-on-observed-proxy-denial, and non-HTTP/TCP protocol support (e.g. raw SSH `git@` over port 22). [Permission model](./permission-model.md) · [Command approval](./command-approval-and-auto-review.md)

- **Cross-platform sandbox parity (Linux & Windows)**: Address remaining platform confinement asymmetries — Windows lacks an OS-enforced sandbox and PowerShell command analysis ([Windows MXC qualification](./windows-mxc-qualification.md)), while Linux confined shells keep `.git` read-only (no absent-path denial) and disable confinement under `uid === 0` (e.g., root Docker/CI containers).

- **Permission rule expressiveness & Auto Review maturity**: Server-scoped MCP permission rules with wildcards are implemented; permission rules still lack an `ask` tier, path globs, and URL/domain scoping, saved launch rules cannot express composite shell pipelines (`&&`/pipes), and Auto Review remains experimental with fixed model IDs and no custom Responses endpoint support. [Permission model](./permission-model.md) · [MCP integration](./mcp.md)

- **Session checkpoints/rewind, forking & storage search/GC**: Session storage is currently strictly linear (permanent deletion via `session.delete` and read-only `session.get` are implemented) with no turn-level file/conversation rewind, conversation branching (`/fork`), cross-session search, or garbage collection for tool-output cache and attachment blobs. [Session store](./session-store.md) · [Conversation archive](./conversation-archive.md)

- **Headless CLI (`-p`), CI automation & SDK ergonomics**: Non-interactive `-p` mode lacks stdin piping, machine-readable JSON/stream-json output, schema constraints, per-run model/budget/tool overrides, and explicit CI approval flags; `@codelia/runtime/sdk` currently exposes only a JSON-RPC server loop with process-level signal hooks rather than a high-level session/lifecycle handle. [Runtime environment contract](./runtime-environment-contract.md)

- **External observability exporters (OTLP / Langfuse)**: Runtime telemetry is currently client-local (`run.metrics`/`run.summary`/`telemetry.get`) with no external exporter (OpenTelemetry/OTLP or Langfuse). [Langfuse observability](./langfuse-observability.md) · [LLM call diagnostics](./llm-call-diagnostics.md)

- **Bun compiled binary distribution follow-ups**: Standalone `bun build --compile` archives (`bun run build:standalone` with unified Rust helper `crates/helper`), GitHub Releases publishing (`darwin-arm64`, `linux-x64`, `linux-x64-baseline`), `install.sh`, and `codelia update` / TUI `/update` standalone self-update are implemented. Remaining: Homebrew / thin npm wrapper distribution, macOS Apple Developer ID signing and notarization, Linux arm64 / Windows release archives, and decoupling internal package publishing from CLI delivery. [TUI distribution](./tui-distribution.md) · [Self-update](./self-update.md) · [npm publish runbook](../npm-publish.md)

## Providers & Context

- **Cross-provider prompt-cache optimization follow-ups**: The cross-provider prompt-cache audit harness (`tools/prompt-cache-audit/`, `bun run cache:audit` / `bun run cache:analyze`, `bun run test:cache-audit`), session-resume cache preservation, and deterministic prefix/replay verification across all 8 built-in providers are implemented (with live calibration recorded in [Prompt caching](./providers/prompt-caching.md)). Remaining: follow-up provider-specific cache-hit tuning (e.g., cross-CWD resume-diff prefix preservation and provider-side cache regressions uncovered by live audits). [Providers](./providers/README.md) · [Prompt caching](./providers/prompt-caching.md)

- **Model-driven context compaction (exploratory)**: Evaluate an opt-in, phase-boundary `context_compact` tool (informed by model-managed context research such as NVIDIA NOOA / `arXiv:2611.34147`) layered over Codelia's append-only conversation archive (`conversation_search` / `conversation_read`). Scope to whole-prefix compaction rather than mid-history edits to preserve commercial API prefix caches, and gate adoption on measured cache-hit and cost telemetry. [Context management](./context-management.md) · [Conversation archive](./conversation-archive.md)

- **Loop-health guardrails & compaction fidelity**: Long runs currently have no doom-loop/oscillation/stall detection before hitting `maxIterations`, and compaction/context management still faces fidelity gaps (mid-turn tool-state loss in retained tails, `totalBudgetTrim` vs prompt-cache tradeoffs, and byte-ratio token heuristics). [Agent loop](./agent-loop.md) · [Context management](./context-management.md)

- **File, web, multimodal & provider parity gaps**: Address remaining capability gaps across non-text file reading (`read` UTF-8-only, `attachment_read` 1 KiB fixed excerpt bottleneck, atomic rollback for multi-file `apply_patch`), web research (`ddg` Instant Answer limits, static/regex `webfetch`), multimodal coverage (PDF across non-OpenAI/Anthropic providers, audio/video), and provider API parity (rate-limit reset header parsing, provider-neutral structured outputs, hosted tools). [Providers](./providers/README.md) · [Tools](./tools.md)

## Tools, MCP & Skills

- **MCP standards evolution (Phases 4–5)**: Phases 1–3 are implemented (`2025-11-25`/`2025-06-18` HTTP+OAuth, sandboxed stdio, Tools with multimodal budgets, cache-safe deferred discovery via `tool_search` + `mcp_call`, dynamic `mcp.reload`/reconnect/`notifications/tools/list_changed`, and server-scoped MCP permissions). Remaining: Resources & user-driven Prompts (Phase 4), and `2026-07-28` dual-era support (Phase 5: stateless core `SEP-2575`, `server/discover`, `Mcp-Method`/`Mcp-Name` headers, `ttlMs`/`cacheScope`, `subscriptions/listen`, MRTR `elicitation` `SEP-2322`; skipping `Roots`/`Sampling`/`Logging` deprecated by `SEP-2577`). [MCP integration](./mcp.md)

- **Agent Skills & `AGENTS.md` hierarchy gaps**: Align `SKILL.md` parsing with `agentskills.io` (full YAML frontmatter including multiline values, `compatibility`, `license`, `metadata`, `allowed-tools`, and richer invocation/isolation metadata), bound recursive catalog discovery, add cache-safe mid-session refresh (`skill_search`/`skill_load` + `<system-reminder>`), and evaluate `AGENTS.md` gaps (user-global/local overrides, path/glob-scoped rules, and automatic nested `AGENTS.md` loading on file access). [Skills](./skills.md) · [AGENTS hierarchy loading](./agents-hierarchy-loading.md)

- **Main-agent workspace search/listing tool tradeoff (clarification only)**: Clarify whether the main agent should stay `shell`-backed for codebase search and directory listing or gain dedicated read-only `grep`/`glob`/`list_dir` tools, weighing shell approval/sandbox friction and OS-tool variability against tool-surface size and schema budget (noting subagents already expose minimal `list_files`/`search_files`). [Tools](./tools.md) · [Future tools](./future-tools.md)

- **Future built-in tool additions**: `apply_patch`, `webfetch`, `view_image`, and TUI-local `tui_ask_user_choice` are implemented. Remaining: `lsp`, MCP resource tools, and cross-host `request_user_input` (generalizing interactive user questions beyond TUI-local client tools; keep split todo tools as-is unless evidence changes). [`future-tools.md`](./future-tools.md)

- **Extensibility primitives (Hooks follow-ups, Custom Commands/Agents, Plugins & Cross-Session Memory)**: Minimal v1 lifecycle hooks (`PreToolUse`, `PostToolUse`, `Stop`, `Notification`, global-only trust) are implemented ([`hooks.md`](./hooks.md)). Remaining: richer hook capabilities, user-defined slash commands and declarative custom agent profiles, bundleable plugins, and persistent cross-session memory beyond static `AGENTS.md`.

## Automation & Super-agent (Exploratory)

- **Scheduled automation & quiet inbox triage (exploratory)**: Explore headless scheduled runs over existing primitives (non-interactive execution, `WorktreeService` isolation with clean-checkout auto-removal, OS sandbox modes, and token budgets): declarative Markdown/frontmatter definitions, upfront scope approval, OS-scheduler integration (`launchd` / `systemd` / `cron`) without requiring a resident daemon initially, and Heartbeat/Inbox triage that surfaces only actionable findings or diffs. [Worktree management](./worktree.md) · [Goals](./goals.md)

- **Headless Super-agent control plane (Router / Worker / Watchdog, exploratory)**: Explore a UI-agnostic, always-on control plane above `@codelia/core` and `@codelia/runtime/sdk` combining a Router–Worker topology with Codelia's durable-lite split runtime: unified Event Ingress (timers, webhooks, external chat) with two-level filtering (deterministic fast path + lightweight decision/semantic slow path), a long-lived Router delegating to isolated suspend/resume Workers, and a Watchdog loop for stall/failure recovery. Keep orchestration state headless so clients stay thin views (TUI `attach` for single-thread Router interaction plus `/inbox` and `/tasks`, with optional Web/IM or GPUI Desktop views for broader multi-worker oversight). [Managed agent architecture](./managed-agent-architecture.md)

- **ACP (Agent Client Protocol) interoperability**: Evaluate an ACP adapter alongside Codelia's native JSON-RPC protocol so ACP-capable editors and orchestrators (e.g., Zed, JetBrains, external agent hosts) can drive Codelia directly without custom client wiring. [UI protocol](./ui-protocol.md)

## TUI & UX

- **Clipboard file and image attachments follow-ups**: `Alt+V` copied file-list/image paste, immutable originals, bounded transfers, and session-owned reads are implemented. Remaining: native clipboard acceptance across target platforms, format-specific readers, and long-term blob garbage collection. [`input-attachments.md`](./input-attachments.md)

- **TUI multiline input key portability (`Shift+Enter`)**: Investigate Windows Terminal and embedded terminal hosts (such as Cursor on macOS), validate keyboard protocol coverage, and evaluate explicit configuration/fallbacks beyond `Ctrl+J` and backslash+`Enter`.

- **TUI live run elapsed timing**: The `Timer` run-indicator layout (`F4` / `/indicator`) displays live elapsed minutes and seconds while a run is active (when motion is enabled and space permits), and completion duration is shown across layouts. Remaining: evaluate whether non-`Timer` layouts should surface live elapsed time and assess terminal error/cancellation timing display.

- **Fuzzy picker filtering (`nucleo-matcher`)**: Evaluate fast fuzzy filtering for large model/session/tool pickers at scale.

## Release & Distribution

- **Nightly / prerelease npm channel (`@nightly`)**: Add an automated nightly (or opt-in prerelease) publish flow on top of `.github/workflows/publish-npm.yml` using prerelease semver versions (e.g. `X.Y.Z-nightly.YYYYMMDD.<sha>`) and the `nightly` npm dist-tag without moving `latest`, covering all 5 platform TUI packages + TS packages in dependency order, clean-install verification, and opt-in channel awareness in `codelia update`. [npm publish runbook](../npm-publish.md) · [Self-update](./self-update.md)

## Architecture & Refactoring (Optional)

- **Optional architecture refactoring candidates (2026-11-28 review)**: Non-mandatory triage of cross-package design improvements (Tier A/B/C with decision criteria, GPUI-only desktop stance, and thin CLI launcher boundary). [`../audits/2026-11-28-architecture-refactor-candidates.md`](../audits/2026-11-28-architecture-refactor-candidates.md)
