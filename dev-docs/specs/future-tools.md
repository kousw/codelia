# Future Tools Spec

This document records built-in tool candidates that are worth considering for
codelia after comparing the current runtime tool surface with codex and
opencode.

Implementation status (reviewed 2026-12-09):
- Implemented in runtime: `apply_patch` (`packages/runtime/src/tools/apply-patch.ts`), `webfetch` (`packages/runtime/src/tools/webfetch.ts`), and `view_image` (`packages/runtime/src/tools/view-image.ts`); TUI also exposes local `tui_ask_user_choice`.
- Remaining planned candidates: cross-host `request_user_input`, `lsp`, and MCP resource tools.

## 1. Goal

Capture a short future-facing plan for high-value tool additions so the current
gap analysis is actionable later.

## 2. Non-goals

- Replacing the current split todo tool family with a single `update_plan`-only
  interface.
- Specifying subagent/task execution in detail here.
- Turning every codex/opencode tool into a parity target.
- Locking exact JSON schema fields before implementation starts.

Task/subagent orchestration remains covered by
`dev-docs/specs/task-orchestration.md`.

## 3. Current stance

The runtime exposes shell, file read/write/edit/`apply_patch`, `webfetch`, `view_image`,
local search fallback, skills, todo mutation/read, tool output cache, subagent task tools,
and `done`. User-initiated worktree management uses dedicated `worktree.*` RPCs.
[Worktree management](./worktree.md)

Existing tool design:

- Todo tooling stays split (`todo_new` / `todo_append` / `todo_patch` /
  `todo_clear` / `todo_read`). A single whole-plan overwrite tool looks simpler,
  but in practice it increases model ambiguity around partial updates and merge
  behavior.
- Subagent execution uses the task substrate. `task_spawn` selects the live
  workspace by default and accepts `workspace_mode: "worktree"` for a dedicated
  checkout. [Task orchestration](./task-orchestration.md)

## 4. Priority

Priority tiers for future tool work:

### 4.1 Priority 1

- `request_user_input`

### 4.2 Priority 2

- `lsp`
- MCP resource tools (`list_mcp_resources`,
  `list_mcp_resource_templates`, `read_mcp_resource`)

## 5. Implemented tools from this list

- **`apply_patch`** (`packages/runtime/src/tools/apply-patch.ts`): Codex-style patch grammar complementing `write`/`edit`, with diff-oriented permission previews and edit guards (see [`edit-tool.md`](./edit-tool.md)).
- **`webfetch`** (`packages/runtime/src/tools/webfetch.ts`): Text-only HTTP(S) fetcher with bounded response size/timeout and `markdown`/`text`/`html` output formats, excluded from default system allowlists (see [`tools.md`](./tools.md)).
- **`view_image`** (`packages/runtime/src/tools/view-image.ts`): Accepts exactly one of `file_path` or `url`, with optional `detail`. Local PNG/JPEG/WebP/GIF files return inline data URLs with sandbox and byte limits (default 5 MiB, max 10 MiB). HTTP(S) image URLs pass `ContentPart.image_url` directly to providers without runtime download, disk write, or artifact creation (URLs with credentials and `max_bytes` with `url` are rejected; remote URLs require separate permission unless allowed, while `full-access` still honors denies; OpenAI/Anthropic preserve URL images, Moonshot public image URLs remain unsupported; URL inspection does not auto-select a generation reference — pass `image_generate.images` explicitly per [`image-generation.md`](./image-generation.md)).

## 6. Remaining candidate tools

### 6.1 `request_user_input`

Why:
- Approval prompts and normal question/clarification prompts are different
  concepts and should not share the same API surface.
- Clients can render structured questions better than relying on free-form text
  back-and-forth for short decisions (TUI currently provides local
  `tui_ask_user_choice`; this candidate generalizes it across hosts).

Desired shape:
- Ask 1-3 short structured questions with labeled options and optional free-form
  answer path handled by the client.
- Keep the tool distinct from permission approval flow.
- Match collaboration mode policy explicitly (for example, whether it is allowed
  in Default mode only or also in future planning modes).
- If prompt/panel mode already owns the user-input loop, consider not exposing
  `request_user_input` as a normal model-callable tool in that mode at all.

Open questions:
- Whether answers should also be persisted as structured session metadata in
  addition to normal transcript content.
- Whether the first implementation should support only multiple-choice flows.

### 6.2 `lsp`

Why:
- Symbol-aware navigation can reduce repeated grep/read loops for supported
  languages.
- It can improve precision for definition lookup, references, and hover-style
  inspection when an LSP client is already available.

Desired shape:
- Start with read-only navigation/query operations only.
- Fail clearly when no LSP client is active for the file type.
- Keep the first version scoped to a small set of high-signal operations.

Open questions:
- Whether codelia should expose a single multiplexed `lsp` tool or multiple
  narrow tools.
- How much LSP output should be normalized before returning it to the model.

### 6.3 MCP resource tools

Why:
- codelia already supports MCP tools, but MCP resources/templates are another
  important context channel.
- Resource access can be cheaper and more precise than web search for some MCP
  servers.

Desired shape:
- Add `list_mcp_resources`, `list_mcp_resource_templates`, and
  `read_mcp_resource`.
- Keep these as complements to MCP tool adapters rather than mixing them into
  the same tool namespace.
- Reuse existing MCP connection/auth lifecycle from runtime.

Open questions:
- Whether pagination should be exposed in the first user-visible schema.
- How aggressively resource content should be truncated or cached via tool
  output cache.

## 7. Out of scope for this document

These may still be useful later, but they are not the primary next candidates
tracked here:

- `list_dir` / directory tree helpers
- `batch` / explicit parallel tool wrapper
- `js_repl`
- artifact/presentation-generation tools
- external code-search-specific hosted tools

## 8. Suggested rollout order (remaining)

1. `request_user_input`
2. `lsp`
3. MCP resource tools
