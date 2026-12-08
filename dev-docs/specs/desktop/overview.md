# Desktop Product Overview

Status: `Proposed` (`crates/desktop` is not implemented yet)

This document consolidates the product-level desktop specification (layout, workspaces, chat, file/git/shell surfaces, and MVP slice). It is intentionally UI-framework-agnostic; GPUI-specific architecture lives in [`gpui-shell.md`](./gpui-shell.md) and runtime/protocol integration lives in [`context-and-runtime.md`](./context-and-runtime.md).

The desktop app is an **agent-centered IDE-lite**:
- Conversation with the coding agent remains the primary workflow.
- Workspace state, files, git, and shell are first-class supporting surfaces with clear paths back into the active session.
- `@codelia/runtime` and `@codelia/protocol` remain the single execution and control plane shared with the TUI so execution semantics do not diverge by client.

---

## 1. Goals & Shared Principles

1. **Centralized runtime authority**: sandbox, permissions, model execution, tool execution, and session state remain in `@codelia/runtime`. Desktop UI renders state and sends requests; it never reimplements agent or sandbox policy.
2. **Session-centric supporting surfaces**: files, diffs, selections, and shell output attach cleanly back into the active conversation.
3. **Workspace-first organization**: a workspace (repo root, worktree root, or non-git directory) is the unit of session grouping, file tree root, git state, and shell `cwd`.
4. **Final-state product, strict-subset MVP**: define the intended layout first and ship MVP as a strict subset.
5. **Multi-agent orchestration** is out of scope for the initial desktop product.

---

## 2. Information Architecture & Layout

Single-window layout with four stable regions:

- **Left sidebar**: global actions (`New workspace`, `Open workspace`, `New session`), persistent workspace list, session list for the selected workspace, and secondary entries (settings/help).
- **Top bar**: high-signal state only — workspace display name, path/worktree hint, current branch or detached HEAD, active run state, current model/reasoning selection, and contextual actions (refresh, open in editor, view toggles).
- **Center pane (primary)**: active session transcript, inline run-status markers, composer, attached context chips, and runtime approval/prompt/pick flows. Must remain usable with the auxiliary panel closed.
- **Auxiliary panel**: tabbed supporting surface hosting `Files`, `Git`, `Shell` (and optional future `Context` / `Diagnostics` tabs); only one primary auxiliary view needs to be visible at a time.

Navigation & transitional rules:
- Switching workspaces replaces the visible session list and repo context; switching sessions preserves the workspace and updates transcript/run state; auxiliary panel state persists per workspace when reasonable.
- Keyboard navigation supports sidebar focus, session switching, panel switching, and returning focus to the composer.
- Empty/disconnected states: no workspace → open-workspace onboarding with auxiliary surfaces disabled; no sessions → new-session empty state; runtime disconnected → keep navigation available, block execution, and surface reconnect controls clearly.

---

## 3. Workspace and Session Management

### 3.1 Workspaces
- Maintain a persistent list of recently opened workspaces (display name, absolute path, repo/worktree status, last opened timestamp, last active session).
- Support opening an existing directory, reopening recent workspaces, and removing stale entries (missing/inaccessible paths are marked invalid rather than silently dropped).
- Refresh branch/HEAD state, repo cleanliness summary, workspace root, and runtime `cwd` alignment.
- Future: pinning/favoriting workspaces, grouping worktrees by repository, workspace-scoped preferences.

### 3.2 Sessions & Chat (TUI Parity)
- Sessions are strictly workspace-scoped (no mixed global stream). Support create, resume, rename, archive, delete, and quick search within the current workspace (branching/forking is deferred).
- Drive runs directly via the shared wire contract (`run.start`, `run.cancel`, `agent.event`, `run.status`, `run.context`, `run.metrics`, `run.summary`, `ui.{confirm,prompt,pick}.request`): one send = one run; best-effort idempotent cancel; terminal states end spinners and unblock input.
- Transcript renders user/assistant messages, collapsible reasoning/progress events, tool summaries, approval states, and errors/recovery hints.
- Composer supports single-line and multiline IME-safe input, send/stop, draft preservation across panel switches, model/reasoning selection, and visible context chips (file, diff, shell output, selection, image).
- Preserve TUI feature parity for resume, confirm/prompt/pick dialogs, model selection, MCP/skills/context inspection, and run-state visibility.

---

## 4. Supporting Auxiliary Surfaces

### 4.1 File Tree & Read-First Viewer
- Workspace-rooted lazy-loaded file tree (handles large trees without freezing, clear file/dir indicators, hidden-file toggle, git-changed indicators when available).
- Read-first file viewer supporting source/config/docs previews, large-file safeguards, binary fallbacks, and straightforward image previews (no full editor or LSP required).
- Session integration: set active file (`ui.context.update`), send file path or highlighted selection to the active session, jump from git diff into file viewer.
- Future direct-read RPCs (sandbox-bounded, size-limited): `workspace.tree`, `workspace.read`.

### 4.2 Git Viewer
- Repo status summary (branch/detached HEAD, upstream hint, clean/dirty, staged/unstaged/untracked counts; disabled state for non-git directories).
- Changed-file sections (staged / unstaged / untracked) with unified diff viewer (color coding, large-diff truncation safeguards, jump to file viewer, send diff context to session).
- Light direct actions: stage, unstage, discard with explicit confirmation, refresh.
- Deferred: commit creation, stash, branch create/switch, rebase/cherry-pick/merge conflicts, PR integrations.
- Future direct-read RPC (explicit truncation): `workspace.diff`.

### 4.3 Shell Integration
- Workspace-bound `Shell` auxiliary pane providing cwd awareness, interactive terminal/command visibility, stdout/stderr, exit status, and rerun/cancel.
- Session integration: attach shell output or cwd directly into the active session.
- Implementation-agnostic at the product layer (`libghostty` is the preferred first integration direction if it fits GPUI).
- Coexists with (and remains distinct from) runtime `shell.*` / `task.*` RPCs.
- Deferred: multiple terminal tabs, detached job manager, advanced terminal search/history.

---

## 5. MVP Slice (First Delivery)

Strict subset to validate the desktop product with minimal moving parts:

- **In scope**: single-window shell (left sidebar, center chat/composer, minimal top bar); open/reopen workspace with workspace-scoped sessions; full session chat + runtime dialogs (`run.start`/`cancel`, `agent.event`, `run.status`/`context`, `ui.{confirm,prompt,pick}.request`, `session.{list,history}`, `model.{list,set}`, `mcp.list`, `skills.list`, `context.inspect`); optional lightweight file tree/preview if no protocol expansion is required.
- **Out of scope for MVP**: multi-agent orchestration, embedded interactive shell, git diff viewer & git write actions, new `workspace.*` RPCs, heavy diagnostics UI, updater/tray/deep-link/global shortcuts.
- **Post-MVP expansion order**: (1) file tree + viewer → (2) git viewer with diff & light actions → (3) shell pane → (4) richer native shell integration.

---

## 6. Non-Goals

- Full IDE replacement (heavy editing, LSP/code intelligence, multi-window orchestration)
- Real-time collaborative editing or browser extension ecosystems
- Full graphical Git client or power-user terminal emulator replacement

---

## 7. Related Specs

- [`context-and-runtime.md`](./context-and-runtime.md) — Runtime connection, UI request handling, telemetry, and workspace sandbox menu
- [`gpui-shell.md`](./gpui-shell.md) — GPUI-oriented implementation strategy (`crates/desktop`)
- [`../runtime-client.md`](../runtime-client.md) — Shared Rust runtime-connection crate (`crates/runtime-client`)
- [`../ui-protocol.md`](../ui-protocol.md) — Bidirectional JSON-RPC wire contract
