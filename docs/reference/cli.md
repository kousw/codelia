# CLI reference

This page documents the currently implemented CLI entrypoints.
The main user workflow is the TUI; use this page as a supporting reference.

## Top-level usage

```text
usage: codelia [options] [-- <tui-options>]
```

## Top-level options

| Option | Meaning |
|---|---|
| `-h`, `--help` | Show top-level help |
| `-V`, `-v`, `--version` | Show the CLI version |
| `-p`, `--prompt <text>` | Run one headless prompt and exit |
| `-w`, `--worktree [name]` | Launch the interactive TUI in a managed Git worktree, with an optional name |
| `--ssh <host>[:<path>]` | Connect the interactive TUI to a runtime over SSH (`host`, `user@host`, or `[IPv6]`, with optional remote directory) |
| `--ssh-remote-cmd <cmd>` | Override the remote runtime command launched over SSH (requires `--ssh`) |
| `--base <ref>` | With `--worktree`, create the checkout from this Git ref (default `HEAD`) |
| `--detach` | With `--worktree`, create a detached checkout |
| `--sandbox-mode <mode>` | Select `readonly`, `workspace-write` (default) or `full-access`. `full-access` disables OS isolation and runs non-denied operations without confirmation (Auto approve settings have no effect). |

## TUI startup options

These flags are passed through to the TUI launcher:

| Option | Meaning |
|---|---|
| `-r`, `--resume [session_id]` | Open the current-worktree session picker, or resume a specific session ID |
| `--repo`, `--worktrees` | With bare `--resume`, start the picker in repository scope |
| `--debug[=true\|false]` | Enable debug runtime/RPC log lines |
| `--diagnostics[=true\|false]` | Expand per-call LLM telemetry into transcript lines |
| `--initial-message <text>` | Queue an initial prompt |
| `--initial-user-message <text>` | Alias of `--initial-message` |
| `--tui-mode <auto\|inline\|alternate>` | Select terminal buffer mode (`auto` default, `inline`, or `alternate`) |
| `--color-scheme <dark\|light>` | Select accent palette (`dark` or `light`, overrides `tui.color_scheme`) |
| `--image-protocol <halfblocks\|kitty>` | Select local image preview protocol (`halfblocks` default, or `kitty`) |
| `--debug-perf[=true\|false]` | Enable the live perf footer bar |
| `--sandbox-mode <mode>` | Select `readonly`, `workspace-write` (default) or `full-access`. `full-access` disables OS isolation and runs non-denied operations without confirmation (Auto approve settings have no effect). |

Examples:

```sh
codelia
codelia --resume
codelia --resume --repo
codelia --resume 2026-03-07-example-session
codelia --initial-message "Review the latest changes"
codelia --diagnostics
```

Press `A` in the picker to cycle **current worktree → repository worktrees → all
sessions** when the runtime supports repository listing. Inside the TUI,
`/session list --repo` opens the repository picker directly.

## Worktree commands

Run these commands from a Git repository.

```sh
codelia -w
codelia --worktree review --base main
codelia -w --detach --base HEAD
codelia worktree list
codelia worktree remove review
codelia worktree prune
```

`-w` creates a unique `codelia/<slug>-<shortId>` branch by default. On exit,
Codelia removes clean checkouts that still match their base and reports the
path and branch for checkouts it preserves. Use
`codelia -w --resume <session_id>` to reopen an eligible preserved checkout.
Bare `codelia -w --resume` prompts for a repository session.

`codelia worktree remove <name|path> [--force]` accepts a managed checkout name
or path. Use `--force` to remove an active session checkout or a checkout with changes.
Git worktree locks and active provisioning block removal even with `--force`.
`prune` clears stale Git and Codelia worktree records. The TUI offers the same
management operations through `/worktree`.
[Worktree configuration](./config.md#worktree)

## Remote runtime over SSH

Connect the local TUI to a runtime on another host over SSH:

```sh
codelia --ssh devbox
codelia --ssh user@devbox:/path/to/repo
codelia --ssh '[2001:db8::1]:~/repo' --ssh-remote-cmd "/usr/local/bin/codelia runtime stdio --startup-from-stdin"
```

- `--ssh` cannot be combined with `-w`/`--worktree` or `-p`/`--prompt`.
- `--ssh-remote-cmd` requires `--ssh` and overrides the default remote runtime invocation (`codelia runtime stdio --startup-from-stdin`).
- If the SSH connection drops, press `F5` or run `/reconnect` in the TUI to reconnect while keeping your composer draft.

## `runtime` command

Start the JSON-RPC runtime directly over `stdio` (used by standalone launches, SSH remote targets, and custom JSON-RPC clients):

```text
codelia runtime stdio [--startup-from-stdin] [--cwd <path>] [--sandbox-mode <readonly|workspace-write|full-access>]
```

- `--startup-from-stdin`: read the Line-1 JSON startup envelope (e.g. `{"type":"runtime.startup","cwd":".","sandbox_mode":"workspace-write"}`, with `sandbox_mode` optional) from `stdin` before starting the runtime; cannot be combined with `--cwd` or `--sandbox-mode`.
- `--cwd <path>`: resolve and change into an accessible working directory before starting the runtime.
- `--sandbox-mode <mode>`: set the runtime sandbox mode (`readonly`, `workspace-write`, or `full-access`).

## Prompt mode

Run a single headless request:

```sh
codelia --prompt "Summarize the current branch"
```

See [tool approval and local execution](../command-approval.md) for the current approval flow.

## macOS Keychain access after an update

If Codelia reports `macOS Keychain operation timed out` or denies access to saved credentials, open a local terminal on the Mac and run the following command with the same Codelia configuration. If the Keychain is locked, unlock it first.

```sh
codelia auth authorize-keychain
```

macOS may ask whether `/usr/bin/security` can read a Codelia item, particularly after an upgrade from the bundled helper. Choose **Allow** for this request or **Always Allow** to remember that choice for the item.

The command reports a result for each credential store. `access granted` means the saved credentials are readable. `no item found` means that store has no saved item for this configuration, which is normal if you have never signed into an MCP server or provider. Retry the original operation after granting access.

## MCP commands

The MCP command group currently supports config management and auth token management.

### Overview

```text
codelia mcp <add|list|remove|enable|disable|test|auth> ...
```

### `mcp list`

List configured servers.

```sh
codelia mcp list
codelia mcp list --scope effective
codelia mcp list --scope project
codelia mcp list --scope global
```

Supported scopes:
- `effective` (default)
- `project`
- `global`

### `mcp add`

Add or replace an MCP server config.

```text
codelia mcp add <server-id> --transport <http|stdio> ...
```

Common flags:
- `--scope <project|global>`
- `--replace`
- `--enabled true|false`
- `--request-timeout-ms <ms>`

HTTP transport flags:
- The CLI/config value is `http`; the current implementation behind it is Streamable HTTP.
- `--url <url>`
- `--header key=value` (repeatable)
- `--oauth-authorization-url <url>`
- `--oauth-token-url <url>`
- `--oauth-registration-url <url>`
- `--oauth-client-id <value>`
- `--oauth-client-secret <value>`
- `--oauth-scope <value>`

stdio transport flags:
- `--command <path-or-command>`
- `--arg <value>` (repeatable)
- `--cwd <path>`
- `--env key=value` (repeatable)

Examples:

```sh
codelia mcp add local-demo --transport stdio --command uvx --arg my-mcp
codelia mcp add remote-demo --transport http --url https://example.com/mcp --scope global
```

### `mcp remove`, `mcp enable`, `mcp disable`

```text
codelia mcp remove <server-id> [--scope project|global]
codelia mcp enable <server-id> [--scope project|global]
codelia mcp disable <server-id> [--scope project|global]
```

### `mcp test`

Probe a configured MCP server.

```text
codelia mcp test <server-id> [--scope effective|project|global]
```

The HTTP probe attaches a saved bearer token after confirming its destination and OAuth binding.
Stdio probes use the runtime's confined launcher and pass the configured environment only to the service. A probe therefore also checks whether the runtime can launch the server with its configured sandbox.

### `mcp auth`

Manage MCP auth tokens in the configured credential store.

```text
codelia mcp auth <list|set|clear> ...
```

Commands:

```text
codelia mcp auth list
codelia mcp auth set <server-id> --access-token <token> [--url <server-url>] [--issuer <issuer>] [--token-url <url>] [--client-id <id>] [--refresh-token <token>] [--expires-at <epoch_ms>] [--expires-in <sec>] [--scope <scope>] [--token-type <type>]
codelia mcp auth clear <server-id>
```

`codelia mcp auth set` reuses the configured HTTP server `url` when present; pass `--url <server-url>` to override it or when no URL is configured (for example, undefined or stdio server IDs). A refresh token also needs a token endpoint, supplied by OAuth discovery, configuration, or `--token-url`.

## `update` command

Check for a newer Codelia release or apply an update for supported global npm and installer-managed standalone installations:

```sh
codelia update --check
codelia update
```

External package-manager installations (such as Homebrew, Nix, pnpm, Bun, Yarn, Volta, mise, or source checkouts) and manually extracted standalone archives print the appropriate manual update hint instead of modifying files automatically.

Installer-managed standalone installations check `SHA256SUMS` from GitHub Releases (or `CODELIA_RELEASE_BASE_URL`), verify the archive SHA-256 and staged `--version`, install into an immutable `versions/.releases/` tree, and switch symlinks atomically. They support the same `update.mode` (`notify`, `auto`, `off`), `CODELIA_AUTO_UPDATE`, startup notices, and TUI `/update` controls as global npm installations (channel is currently `latest` only).

## `session` commands

Manage saved session lifecycle and run-log retention from the terminal:

```sh
codelia session list
codelia session pin <session_id>
codelia session unpin <session_id>
codelia session archive <session_id>
codelia session unarchive <session_id>
codelia session cleanup
```

See [`../session-storage.md`](../session-storage.md) for retention and compression rules.

## Related docs

- Getting started: [`../getting-started.md`](../getting-started.md)
- Config reference: [`config.md`](./config.md)
- Environment variables: [`env-vars.md`](./env-vars.md)
- User docs index: [`../README.md`](../README.md)
- Developer/internal docs: [`../../dev-docs/README.md`](../../dev-docs/README.md)
