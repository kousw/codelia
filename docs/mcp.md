# MCP

MCP lets Codelia connect to external tool servers.
Use it when you want the TUI coding agent to access tools that are not built into the local runtime.

## What MCP is good for

Common use cases:
- connecting project-specific tool servers
- talking to remote HTTP MCP endpoints
- exposing local stdio-based tools through MCP
- giving the agent access to external systems in a structured way

## Two transport styles

The config/CLI transport names are:
- `http`
- `stdio`

More precisely:
- `http` is the current Streamable HTTP transport
- `stdio` is the local process transport

In practice:
- use `http` for remote/shared servers
- use `stdio` for local tool processes

## Basic workflow

A good first workflow is:

```sh
codelia mcp add my-server --transport stdio --command uvx --arg my-mcp
codelia mcp list
codelia mcp test my-server
```

Then launch the TUI and inspect loaded MCP servers with:

```text
/mcp
```

## Project vs global scope

Most MCP commands accept scopes.

- `project` keeps the server config in the current repo
- `global` makes it available more broadly
- `effective` is the merged view used by listing/testing

A practical rule:
- use `project` for repo-specific servers
- use `global` for personal shared servers

## Common commands

List servers:

```sh
codelia mcp list
codelia mcp list --scope effective
```

Add a stdio server:

```sh
codelia mcp add local-demo --transport stdio --command uvx --arg my-mcp
```

Add an HTTP server:

```sh
codelia mcp add remote-demo --transport http --url https://example.com/mcp --scope global
```

Test a server:

```sh
codelia mcp test local-demo
```

Disable or remove a server:

```sh
codelia mcp disable local-demo
codelia mcp remove local-demo
```

## Auth tokens

If an MCP server needs auth, manage its tokens with:

```sh
codelia mcp auth list
codelia mcp auth set my-server --access-token <token>
codelia mcp auth clear my-server
```

`codelia mcp auth set` reuses the configured HTTP server `url` when `my-server` has one defined; otherwise pass `--url <server-url>` (see [`reference/cli.md#mcp-auth`](./reference/cli.md#mcp-auth)).
For HTTP servers, `codelia mcp test` automatically uses a stored bearer token when one exists for that server id.

## TUI usage

Inside the TUI:
- `/mcp` inspects loaded MCP servers (or `/mcp <server-id>` for details)
- `/mcp configured` inspects all configured servers (including disabled or not-yet-loaded entries)
- `/mcp reload [server-id]` reloads MCP configuration and reconnects one or all servers without restarting the session

Once a server is configured and available, the agent can use the tools exposed by that server during a run. When many MCP tools are configured, Codelia automatically switches to deferred discovery (`tool_search` + `mcp_call`) so tool schemas are fetched on demand without bloating the initial prompt.

## Permissions & Tool Discovery

Configure deferred discovery and server-scoped MCP permissions in `config.json` (see [`reference/config.md`](./reference/config.md)):

```json
{
  "version": 1,
  "mcp": {
    "tool_discovery": {
      "mode": "auto",
      "eager_threshold": 12
    }
  },
  "permissions": {
    "allow": [
      { "tool": "mcp", "mcp_server": "github", "mcp_tool": "list_*" }
    ],
    "deny": [
      { "tool": "mcp", "mcp_server": "github", "mcp_tool": "delete_*" }
    ]
  }
}
```

- Personal `allow` rules apply automatically to global-origin MCP servers; project-defined or project-overridden servers still require confirmation unless the workspace is explicitly trusted.
- Explicit `deny` rules always take precedence (including under `full-access`).

## Related docs

- CLI reference: [`reference/cli.md`](./reference/cli.md)
- Skills: [`skills.md`](./skills.md)
- AGENTS.md: [`agents-md.md`](./agents-md.md)
