# TUI Operation Reference

Status: `Implemented` (current `crates/tui` behavior summary)

This document collects day-to-day operational behavior for the Rust TUI.
Architecture and rendering internals are defined in separate specs:

- `dev-docs/specs/tui-architecture.md`
- `dev-docs/specs/tui-render-state-machine.md`
- `dev-docs/specs/tui-terminal-mode.md`
- `dev-docs/specs/ui-protocol.md`

### Startup confirmations

The CLI launcher selects built-in, local confirmations for this launch. After
runtime initialization and any pending session open or runtime dialog, the TUI
presents them in order before dispatching initial or queued prompts and normal
composer input. A runtime confirmation or prompt that arrives during a startup
picker takes priority; the unanswered startup item can be shown again afterward.

`crates/tui/src/app/startup_confirmations.rs` controls ordering and waits for each
item's local completion. Each feature owns its content and persistence. The
private launcher handoff contains only known confirmation IDs, not dialog text
or executable actions. There is no runtime RPC for these local selections.
The first item is the [CLI update-mode confirmation](self-update.md#startup-confirmation).

## 1. Command Surface

Slash commands available in composer (`crates/tui/src/app/state/ui/composer.rs`):

- `/help` opens a searchable command list. `Enter` shows usage, `Esc` returns, and `Tab` switches to shortcuts. Help leaves the transcript unchanged.
- `/session [list [--repo|--all]|pin|unpin|archive|unarchive [session_id]]`: open the session picker for the current worktree, repository worktrees, or all sessions (`A` cycles scopes when the runtime supports repository listing), or pin/unpin/archive/unarchive a session (`archive` removes diagnostics, compresses unpinned run history, and preserves original messages)
- `/auto-approve [workspace|global|status|ask|auto|off]` (legacy alias `/auto-review`): set workspace Ask/Auto mode or global default mode and review model (see [command approval and Auto approve](./command-approval-and-auto-review.md))
- `/sandbox [status|readonly|workspace-write|full-access]`: inspect or switch the workspace sandbox mode (`sandbox.get` / `sandbox.set`)
- `/reconnect`: reconnect a disconnected SSH runtime (`F5` triggers reconnect while keeping the composer draft)
- `/update`: show the local CLI version and cached update candidate, and choose `notify`, `auto`, or `off`. Enter saves the global preference for later launches; Esc leaves it unchanged. Does not query npm or install updates during the session (see [CLI self-update](self-update.md)).
- `/permissions [list|remove|trust|untrust|run <command>]`: inspect or revoke saved shell/tool rules, manage workspace trust for project `permissions.allow` entries, or run an operator-submitted command
- `/shell snapshot [status|reload|off|on]`: inspect, reload, or toggle the user-shell environment snapshot (`shell.snapshot.*`)
- `/image-model [status|off|builtin [model]|openai <model>|openrouter <model> <endpoint>|google <model> [1K|2K|4K|8K [ratio [png|jpeg]]]]`: select a separate image generation route (`builtin` uses the existing Codex OAuth route when signed in, while `openai`/`openrouter`/`google` use API billing; does not change the chat model; see [`image-generation.md`](./image-generation.md))
- `/image-artifact <artifact-id>`: preview a saved generated image from the runtime (`image.artifact.get`, also works over SSH)
- `/image [local-path]`: open a local image preview, or reopen the last source; quote paths with spaces. This reads on the TUI host, never the SSH runtime host, and does not upload or invoke a model.
- `/compact`: send `run.start(force_compaction=true)`
- `/model [--session] [provider/]name`: set model directly or open provider/model picker; default persists to config, `--session` applies only to the active session and is restored on resume
- `/model-session [provider/]name|reset`: alias for session-local model switching; `reset` clears the session override
- `/fast [on|off|toggle|ultrafast]`: update current model config with `fast`; no argument toggles
- `/context [brief]`: call `context.inspect`
- `/skills [query] [all|repo|user] [--reload] [--scope <all|repo|user>]`: open skills picker
- `/theme [theme-name]`: open the theme picker or save a TUI theme directly
- `/indicator [<pattern> [color [layout]]]`: open the local run-indicator gallery (`F4`) or apply a pattern, accent color (`theme` or theme name), and layout (`classic` / `live` / `timer` / `console`) atomically for this TUI process
- `/mcp [server-id | configured | reload [server-id]]`: call `mcp.list` (`scope="loaded"` by default, or `scope="configured"` with `configured`, optionally showing one server's detail), or call `mcp.reload` to reload all or one MCP server
- `/logout [provider]`: send `auth.logout(clear_session=true, provider?)`; runtime confirms before clearing all saved credentials or only the named entry. A scoped logout preserves sessions using another provider. Named requests require `supports_scoped_logout` to prevent older runtimes from treating them as all-provider logout.
- `/worktree [list|create|remove|prune]`: open the worktree panel to inspect, create, remove, or prune checkouts on the connected runtime. Explicit commands include `/worktree create [name] [--detach] [--base <ref>]`, `/worktree remove <target> [--force]`, and `/worktree prune`. [Worktree RPCs](./ui-protocol.md#524-operator-worktree-management-worktree)
- `/errors [summary|detail|show]`: control error rendering mode and show stored last error detail
- `/queue [pick|mode [queue|steer|toggle]|steer [id|index]|edit|discard|retry|cancel [id|index]|clear]`: inspect/manage queued prompts and switch what plain `Enter` does while a run is active (`queue` vs `steer`).
- `/goal [<objective>|pause|resume|clear|budget <tokens|off>]`: manage the session goal. An empty argument shows the full goal, stop reason, measured tokens and budget. Pending user prompts take precedence over automatic continuation.
- `/steer <text>`: send a mid-run steer via `run.steer` (falls back to `pending_prompt_queue` if unconsumed when the run ends; submits immediately via `run.start` when idle).
- `/tasks [list|show <task_id>|cancel <task_id>]`: list background shell/subagent tasks and inspect or cancel a task
- `/perf [on|off|toggle]`: toggle the one-line live telemetry & TUI perf footer bar (same as `Alt+P`)
- `/stats` (alias `/diag`): open the read-only telemetry panel showing session/run metrics, recent LLM calls, tool timings, context breakdown, TUI perf ring buffers, and runtime perf snapshot (`telemetry.get`)

Composer assistance behavior:

- A slash prefix shows up to six compact suggestions. An exact or unique match also shows its argument syntax. `↑` and `↓` select while the caret is at the end. `Tab` completes the command and shows available fixed arguments. `Enter` executes a selected command but only fills a selected argument. Without a selection, `Enter` submits the typed text as usual. `Tab` expands a shared argument prefix without choosing a branch.
- History traversal keeps slash suggestions hidden. After `Esc` dismisses suggestions, moving the caret or toggling display settings keeps them hidden until an edit.
- If trailing token is `$skill-prefix`, local skill suggestion panel is shown.
- `Tab` tries slash completion first, then `$skill` completion.
- Unknown slash command is not sent as user message; TUI prints `command not found` with `/help` hint.

Implemented extension notes:

- `!<command>` direct shell execution mode is implemented (deferred injection via
  `<shell_result>` blocks). See `dev-docs/specs/tui-bang-shell-mode.md`.
  - Successful shell results keep the detail area output-only where possible; execution time is surfaced in the summary line instead of separate metadata rows.
- Prompt queueing while a run is active (`/queue` + FIFO auto-dispatch) and mid-run steer with queue fallback (`/steer`, `/queue mode|steer`, `Alt+M`) are implemented.
  Failed dispatches retain the input; `/queue retry` resumes the first paused item
  after checking whether an uncertain run already started, and `/queue cancel`
  removes it.
  See `dev-docs/specs/tui-input-queueing.md` and `dev-docs/specs/tui-run-steer.md` for behavior details.
- On TUI exit, the runtime receives stdin EOF and has up to five seconds to
  close its owned tasks and MCP clients before the TUI forcibly stops it.

## 2. Input and Dialog Behavior

- `Enter`: submit composer input (`run.start`) when idle, or queue/steer according to the active-run submit mode (`queue` default, or `steer` when `supports_run_steer` is enabled).
- `Ctrl+J`: insert newline (fallback across terminals/IME).
- `Shift+Enter`: newline when terminal can distinguish modifiers.
- `Alt+Q`: choose a queued prompt for Steer (↑/↓, Enter to send, Esc to return). `/queue pick` opens the same list.
- `Alt+M`: toggle active-run `Enter` mode between `queue` and `steer` (when `supports_run_steer` is enabled).
- `Alt+I`: preview the last composer image without consuming it; otherwise reopen the last preview. In preview, `Enter`/`Space` toggles small/modal, `Esc` returns/closes, and `q`/`v`/`Ctrl+C` closes. Other keys, paste and mouse events do not reach the composer. Runtime dialogs preempt the preview.
- `Esc` priority in main view:
  1. close active panel/dialog handling
  2. clear a transcript selection
  3. reset log scroll offset
  4. interrupt a running goal or cancel an active run while keeping the draft. With an empty composer, also disarm a continuing goal.
  5. hide slash suggestions
  6. clear the idle draft or exit empty shell mode
- `Ctrl+Z` in an empty composer restores one cleared draft with its cursor and ready attachments. Pending imports are cancelled. Submission and session changes invalidate undo.

Confirm/prompt behavior:

- `ui.confirm.request` is staged with `RenderState.confirm_phase=Pending`, then activated as `Active` after draw/sync pass.
- Confirm close forces bottom-aligned scrollback sync (`scroll_from_bottom=0`, `sync_phase=NeedsInsert`).
- `ui.prompt.request(secret=true)` masks displayed input (`*`) while preserving sent value.

## 3. Terminal Rendering and Log UX

- Requested terminal modes are `auto`, `inline`, and `alternate`; the default is `auto`.
- `auto` resolves to alternate screen on native Windows and WSL, and inline mode elsewhere.
- `--tui-mode <auto|inline|alternate>` selects terminal-buffer behavior.
- The run row shows the current goal state and a width-limited objective preview. A restored active goal shows `goal resume required`.
- Inline mode renders in the main buffer and inserts overflowed log lines into native terminal scrollback.
- Alternate mode uses the terminal alternate screen, keeps scrolling inside the TUI, and skips native scrollback insertion.
- A blank row separates the transcript from the run row when space permits. A trailing blank transcript row supplies this gap. The run row pulses during startup and execution. It shows a steady `awaiting input` indicator while the runtime waits for a response.
- Image previews use query-free halfblock text cells by default, including tmux. Native Kitty is explicit opt-in (`--image-protocol kitty` or `tui.image_protocol: "kitty"` with `--tui-mode alternate`), outside multiplexers and with safe OS pixel metrics; unavailable cases show the halfblock fallback reason. Preview graphics are not durable log rows. See [local image preview](tui-image-preview.md) for limits and manual native visual gates.
- With mouse capture enabled in alternate mode, primary drag selects visible
  transcript text and release copies it; wheel scrolling remains available.
- `F3` toggles run motion for the current TUI process. The indicator reserves three cells (one below 32 columns) for both animated and static states. At 22 columns or more, the stop hint and elapsed time share a starting column across completion. The existing spinner clock samples accepted deltas. The Live layout distinguishes reasoning and text, and Timer omits the live clock when motion is off, a goal is present or space is short.
- `F4` or `/indicator` opens the local run indicator gallery. It owns the composer while visible and yields to runtime dialogs. Arrow keys browse patterns and colors, Page Up/Down move eight entries, Tab cycles layouts, and `r` previews defaults. Enter commits, Esc or F4 discards. `/indicator <pattern> [color [layout]]` applies a valid selection atomically. The color follows the theme or overrides only this indicator. Selection and motion survive worktree switches and reset on process exit.
- `F2` disables mouse capture when native terminal selection is preferred.
- Inline scrollback sync is driven by `RenderState.sync_phase` (`Idle`/`NeedsInsert`/`InsertedNeedsRedraw`).
- Visible inline log range starts at or after `inserted_until`; already inserted lines are not re-rendered.
- Layout-only viewport changes (confirm/prompt/input height changes) still request an inline sync pass when needed.

## 4. Attachments and Clipboard

- `Alt+V` inserts images or copied files for the next `run.start` or `run.steer`.
- On WSL, native clipboard failure falls back to Windows clipboard via `powershell.exe`.
- Transcript copy prefers the Windows clipboard bridge on WSL. Text is sent as
  UTF-8 through stdin and is never interpolated into PowerShell source.
- Composer renders image tokens as `[Image N]` labels.
- Copied files are staged at paste and uploaded on submission. See [file input and limits](./input-attachments.md).

## 5. Startup and Resume

- CLI baseline options:
  - `codelia --help` / `codelia -h`: prints top-level usage and common TUI passthrough flags.
  - `codelia --version` / `codelia -V` / `codelia -v`: prints CLI version.
  - `codelia-tui --help` / `codelia-tui -h`: prints direct TUI usage and exits.
  - `codelia-tui --version` / `codelia-tui -V` / `codelia-tui -v`: prints version and exits.
  - `--tui-mode <auto|inline|alternate>`: select terminal-buffer behavior.
  - `--color-scheme <dark|light>`: override `tui.color_scheme` for this launch.
  - `--image-protocol <halfblocks|kitty>`: override `tui.image_protocol` for this launch.
  - `--sandbox-mode <readonly|workspace-write|full-access>`: select the runtime sandbox mode.
  - `--ssh <host>[:<path>]` / `--ssh-remote-cmd <cmd>`: connect the TUI to a runtime over SSH (and optionally override the remote runtime command).
- Startup initializes runtime capabilities and loads current model/provider.
- Startup shows a two-row wordmark beside the build label and composer shortcuts when they fit. Narrow terminals stack them or fall back to text. Local sandbox and Auto approve settings retain their sources and any warnings.
- With resume mode (`--resume`), TUI fetches session list/history and restores log context. Use `--resume --repo` for the repository-wide picker.
- The launcher handles `codelia -w [name]` with optional `--detach` and `--base <ref>` before starting the TUI in the managed checkout.
- With `--initial-message` / `--initial-user-message`, TUI queues and auto-starts first prompt when idle.

## 6. Diagnostics & Telemetry

- `CODELIA_DEBUG=1` or `--debug`: runtime/RPC/WS debug logs.
- `CODELIA_DEBUG=<topic,...>` + `CODELIA_DEBUG_DIR`: unified debug topics (`debug`, `rpc`, `ws`, `perf`, `keys`, `diff`, `diagnostics`, `provider-log`, `session-dump`, `ansi-syntax`, `all`).
- `--debug-perf` or `CODELIA_DEBUG=perf` (or live `Alt+P` / `/perf [on|off|toggle]`): one-line live Telemetry + TUI Perf footer bar.
- `Alt+H` opens keyboard shortcuts in the help panel.
- `Alt+T` toggles between Info and compact Telemetry without changing layout height.
- `/stats` (alias `/diag`): read-only panel showing session/run telemetry, recent LLM calls, tool timings, context breakdown, TUI perf ring buffers, and runtime perf snapshot (`telemetry.get`).
- `--diagnostics` or `CODELIA_DEBUG=diagnostics`: expands always-on `run.metrics` / `run.summary` notifications into transcript status lines.

## 7. Terminal Colors

- TUI does not query terminal colors with OSC sequences, so delayed color responses cannot leak into composer input.
- Primary canvas text uses the terminal's default foreground/background pair.
- Accents default to a dark-background palette, preserving original theme colors when already bright enough and brightening low-contrast colors. This includes dark gray terminals, rather than optimizing only for pure black/white.
- For a light terminal background, set `tui.color_scheme: "light"` in config or launch with `codelia --color-scheme light` (CI tests use `CODELIA_TEST_TUI_COLOR_SCHEME=light`). `dark` is the default; unset or unrecognized values also fall back to dark, independently of theme hue (`/theme`). Background colors are not auto-detected.
- Input, code, and diff regions use explicit dark foreground/background pairs, and canvas hierarchy avoids terminal `DIM` styling.
- The bang-shell input prefix keeps a bright dark-surface accent in either color scheme.
