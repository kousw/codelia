# TUI basics

This page covers the day-to-day interactive workflow in the Codelia TUI.

## The main loop

A typical session looks like this:

1. Start `codelia`
2. Type a request in the composer
3. Press `Enter` to send it
4. Watch the inline log for progress, tool calls, and answers
5. Send follow-up prompts in the same session
6. Resume later with `codelia --resume`

The three-cell indicator next to `running` responds to streaming activity.
When the run finishes, a dot replaces it and the status stays in the same
column. Press `F3` in the composer to toggle motion.

### Customize the run indicator

Open the animated gallery with `F4` or `/indicator`. It previews sample activity
without starting a run. Press `↑` or `↓` to browse, `PgUp` or `PgDn` to jump
eight patterns, `←` or `→` to change the color, and `Tab` to change the layout.
Press `r` to preview the defaults. Press `Enter` to apply or `Esc` to discard.
The selection lasts until the TUI exits, including across worktree switches.

| Layout | What you see |
| --- | --- |
| Classic | The standard run label and stop shortcut |
| Live | `thinking` and `writing` as reasoning and text arrive |
| Timer | Elapsed minutes and seconds beside the shortcut when motion is enabled and space permits |
| Console | Bold uppercase labels and a slash separator |

You can also type `/indicator orbit ocean live` or `/indicator comet rose timer`.
Use `theme` for the current theme's accent or choose a theme name to override
just the indicator. Omitted color and layout settings keep their current values.
Use `/indicator wave theme classic` to restore the defaults.

### Model speed

The status line shows `TPS: 42.1` after a model response finishes. It uses the
provider's output token count and the time from the earlier of observed reasoning
activity or the first output chunk to stream completion, excluding the initial
wait. The latest call's value stays visible
until a replacement measurement arrives or logout clears the session. No diagnostics flag is needed; if
no valid measurement has been recorded yet, TPS is hidden (an unavailable response
does not clear an earlier measurement). Hidden reasoning and stream
buffering can affect comparisons between models. For live telemetry and TUI
rendering metrics, press `Alt+T` to switch between `Info` and `Telemetry`, or
`Alt+P` (or `/perf`) to toggle the one-line live footer bar. It shows speed, cache
read ratio and cost when available and space permits. Run `/stats` (`/diag`)
for a scrollable breakdown, including rendering and memory metrics.

## Writing prompts in the composer

Basic input behavior:
- `Enter` sends the current composer input (or queues/steers when a run is active)
- `Shift+Enter` inserts a newline when supported
- `Ctrl+J` inserts a newline reliably across terminals
- During a run, `Esc` requests a stop and keeps your draft. When idle, `Esc` hides suggestions first, then clears the draft. Press `Ctrl+Z` in the empty composer to restore the last cleared draft, including files that finished loading.
- `Alt+H` opens keyboard shortcuts. Type to filter, press `Tab` for commands, or `Esc` to return to your draft.
- During an active run, press `Alt+Q` (or enter `/queue pick`), use `↑`/`↓` to highlight a queued message, then press `Enter` to steer. `Esc` returns to your draft.
- `Alt+M` toggles whether `Enter` during an active run queues or steers
- `Alt+V` inserts a clipboard image or files copied in your file manager at the cursor.

To ask about a file, copy it, press `Alt+V`, wait for its name to appear in the
composer, then enter your question and press Enter. Codelia keeps the version
you pasted. A copied image can be sent to a vision model. For other files the
agent can read a UTF-8 excerpt or inspect a range of bytes. A PDF or ZIP is
available as bytes. Ordinary terminal paste inserts editable text.

A good first request is short and concrete, for example:

```text
Open the failing test, explain the bug, and propose the smallest fix.
```

## Slash commands

Slash commands are part of the normal TUI workflow.
Type `/` for a short list of commands. Keep typing to narrow the matches.
Use `↑` and `↓` to select a command, then `Tab` to fill it in or `Enter` to run it.
Try `/se` then `Tab` to see session actions. Select `list` with `↓` and `Tab`,
then choose `--all`. When several choices share a prefix, `Tab` fills just
the shared part. Press `Esc` to hide suggestions and browse input history
with the arrow keys. Pressing `Enter` on a highlighted argument fills it in.
Press `Enter` again to run the command.

Common commands:
- `/help` — search commands and press `Enter` for usage and details
- `/steer <text>` — inject a mid-run steer message at the next safe step (falls back to queue if the run ends first)
- `/queue [mode [queue|steer|toggle]|steer [id|index]|...]` — inspect queued prompts, switch active-run `Enter` mode, or promote a queued item to a steer
- `/queue edit` — after a missing-session error, review the oldest unsent message in the composer. Reattach files and rerun any shell commands as needed. Only text is kept, in memory, with no automatic retry. Use `/queue discard` to drop one message.
- `/goal [objective]` — set a session goal or inspect its state
- `/worktree` — list, open, inspect, create, remove, or prune Git worktrees
- `/model [provider/]name` — switch models or open the picker. For example,
  `/model openai/gpt-6.3-astra` selects GPT-6.3 Astra, which supports
  `/fast on` but not `/fast ultrafast` in Codelia.
- `/auto-approve [workspace|global|status|ask|auto|off]` — set Ask / Auto for this workspace, configure global default mode and review model, or check status (applies to confined `readonly` / `workspace-write` sandboxes; has no effect in `full-access`)
- `/sandbox [status|readonly|workspace-write|full-access]` — inspect or switch the workspace sandbox mode (`full-access` disables OS isolation and runs non-denied operations without confirmation)
- `/fast [on|off|toggle|ultrafast]` — select model speed. Ultrafast uses the
  current OpenAI sign-in or API key. With ChatGPT sign-in, GPT-6.2 Sol
  Ultrafast is available on Pro $200 and $500, and GPT-6.2 Astra Ultrafast
  requires Pro $500 on individual plans. API-key usage follows the
  [Ultrafast API pricing and limits](https://developers.openai.com/api/docs/guides/ultrafast-mode).
  `/fast` toggles acceleration.
- `/theme [theme-name]` — open the theme picker or set a theme directly
- `/update` — see the installed CLI version and cached update candidate, or change how updates are handled on future launches
- `/context [brief]` — inspect current context state
- `/skills [query]` — browse skills
- `/mcp [server-id | configured | reload [server-id]]` — inspect loaded or configured MCP servers, or reload servers at runtime
- `/logout [provider]` — sign out of all providers, or only the named provider, after confirmation

Type `/theme` with no argument to open the picker, or use a name such as `/theme rose` to apply and save a theme directly.

If you have not set an update preference, Codelia asks on an interactive launch.
Choose **Notify only**, **Automatically update**, or **Off**. Press Esc to decide
later. This choice does not install anything on the current launch.

In `/update`, use the arrow keys to choose `notify` (default), `auto`, or `off`. Press Enter to save the global preference or Esc to cancel. If the selected option is not visible, enlarge the terminal before pressing Enter. This also applies to the startup update prompt. The picker does not check npm or install anything. With `auto`, supported installations can apply a cached update when you next launch Codelia. Run `codelia update --check` for a fresh check.

There are more commands than the list above; `/help` is the fastest way to discover the current surface.

## Session goals

Enter `/goal Fix the failing tests and verify the full suite` to start working
toward an objective. The run row shows the goal's state and a short preview.
Use `/goal` to see the full objective, stop reason and measured token usage.

- The local TUI yields to queued prompts before continuing. Each activation
  allows up to three automatic starts, including the initial start.
- `/goal pause` lets the current run finish. During a goal run, `Esc`
  pauses the goal and interrupts the run while preserving the draft.
- `/goal resume` starts another activation. Reopening a session displays the
  saved goal and waits for this command.
- `/goal budget 50000` sets a threshold for subsequent runs. It counts
  uncached input and output from the main agent's model calls. A run already
  underway can exceed it. `/goal budget off` removes the threshold.
- `/goal clear` removes the goal and keeps the conversation. Run it before
  setting a new goal after completion.

## Useful interaction patterns

### Ask for scoped work

The TUI works best when you tell it what to inspect and what output you want.
Examples:

```text
Check the last changes in packages/runtime and tell me if there is a regression.
```

```text
Update the README for the new MCP flow and keep the diff minimal.
```

### Iterate in the same session

After the first answer, keep going in the same conversation:
- ask for a smaller diff
- ask for a test
- ask for a review
- ask it to explain the change before editing

## Session resume

Resume commands:

```sh
codelia --resume
codelia --resume --repo
codelia --resume <session_id>
```

Use resume when you want to continue the same thread of work instead of starting from scratch.
The picker defaults to **current worktree**. Press `A` to cycle **current
worktree → repository worktrees → all sessions**. Older runtimes without
repository listing cycle between current worktree and all sessions. Use
`/session list --repo` in a running TUI to open the repository picker.

## Working in a separate checkout

Start with `codelia -w` or `codelia --worktree [name]`. The base defaults to
`HEAD` and the launcher creates a unique branch. Add `--base <ref>` to start
elsewhere or `--detach` for detached HEAD.

In `/worktree`, select **Open** on a local managed checkout or on `[main]` to
start a fresh session there. Finish any active run or background task before
switching, including tasks from a session you switched away from with
`/resume`. **Open** is unavailable when `CODELIA_RUNTIME_CMD` overrides the
runtime or `CODELIA_SANDBOX_ROOT` fixes the workspace. When you exit
`codelia -w`, its clean-checkout auto-removal rule applies to the checkout
it launched in, even if you opened another checkout in the TUI.

You can also inspect a checkout, remove a managed checkout, use
**+ New worktree** to create one, or select **Prune stale worktrees** to clean up
stale records. To reopen a saved session in its preserved managed checkout,
run `codelia -w --resume <session_id>` from the repository.
[CLI worktree reference](./reference/cli.md#worktree-commands)

## Startup flags worth remembering

```sh
codelia --diagnostics
codelia --initial-message "Review the latest diff"
codelia --tui-mode alternate
codelia --color-scheme light
codelia --sandbox-mode readonly
```

What they do:
- `--diagnostics` expands per-call LLM telemetry into transcript lines
- `--initial-message` queues the first prompt immediately at startup
- `--tui-mode` selects `auto` (default), `inline`, or `alternate`
- `--color-scheme` selects `dark` or `light` accent palette
- `--sandbox-mode` selects `readonly`, `workspace-write`, or `full-access`

See [`reference/cli.md`](./reference/cli.md) for the full option list.

## Related docs

- Tool approval and shell profiles: [`command-approval.md`](./command-approval.md)
- Getting started: [`getting-started.md`](./getting-started.md)
- Themes: [`themes.md`](./themes.md)
- AGENTS.md: [`agents-md.md`](./agents-md.md)
- Skills: [`skills.md`](./skills.md)
- MCP: [`mcp.md`](./mcp.md)
- CLI reference: [`reference/cli.md`](./reference/cli.md)
- User docs index: [`README.md`](./README.md)
