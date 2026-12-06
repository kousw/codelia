# codelia Architecture Overview

This document summarizes the core architecture of codelia and the package
boundaries used in this monorepo. For an illustrated walkthrough (open locally
in a browser), see [`architecture.html`](./architecture.html).

Image generation follows the existing dependency arrows: shared-types owns
`ImageArtifactRef`/metadata; core owns reference ContentParts, request-only
materialization and compaction references; storage validates/persists immutable
originals and fixed model-view sidecars. Storage verifies the platform's
`codelia-helper` binary and uses it to prepare eligible views. Runtime reuses
the resolver for sandboxed directory mutations and stdio MCP environment
delivery. Runtime also composes API auth, routes, tools, config and RPC. Protocol
owns the image settings and artifact transport contracts, and TUI owns display.
See [implemented image slice](specs/image-generation.md#11-implemented-public-api-slice).

---

## 1. Core loop (mental model)

The agent is a simple loop:

```
User
  │
  ▼
Agent.run/runStream
  │  (messages + tools)
  ▼
LLM (BaseChatModel.ainvoke)
  │  └─ messages[] (assistant/reasoning/tool_calls in sequence)
  ▼
Tool execution
  │  └─ ToolMessage
  ▼
Agent loop (repeat)
  │
  └─ Final response or done signal
```

---

## 2. Package responsibilities

- `@codelia/core`
  - Agent loop, message history, tools, context management, and provider adapters.
- `@codelia/shared-types`
  - Cross-boundary stable types shared by core/protocol/runtime.
- `@codelia/protocol`
  - Core-independent UI/runtime wire protocol: Zod schemas and the method
    catalog (`src/catalog.ts`). The runtime validates params against the
    catalog at run time; `tools/protocol-codegen` (`bun run generate:protocol`)
    derives the committed JSON Schema, method table, shared fixtures and
    `crates/protocol/src/generated.rs`. See
    [protocol-codegen.md](specs/protocol-codegen.md).
- `@codelia/config`
  - Config schema, parsing, and defaults.
- `@codelia/config-loader`
  - Config file discovery/load/merge helpers.
- `@codelia/logger`
  - Shared logging helpers (stderr logger and `CODELIA_DEBUG=<topics>` /
    `CODELIA_DEBUG_DIR` helpers). It has no workspace dependencies, so core and
    storage may use it.
- `@codelia/runtime`
  - JSON-RPC runtime server that connects UI/TUI to core tools and agents.
- `@codelia/storage`
  - Session logs and resume state persistence.
- `@codelia/model-metadata`
  - Model metadata resolution and registry helpers.
- `@codelia/cli`
  - Product entrypoint that launches TUI/runtime paths (no core/tool implementation).
- `crates/protocol`
  - Shared Rust wire types generated from `@codelia/protocol` and JSON-RPC envelope helpers.
- `crates/runtime-client`
  - Shared NDJSON client for stdio commands, typed RPC sends, connection
    generations, candidate promotion, and child reaping.
- `crates/tui`
  - Rust TUI client that drives the runtime. It follows a pragmatic TEA loop
    (`Msg` -> `update` -> `AppState`, with `RuntimeTx` sends and `Effect`
    side effects; see [tui-tea-architecture.md](specs/tui-tea-architecture.md))
    and uses `crates/runtime-client` for transport and process ownership.
    Checkout verification and UI message handling stay in the TUI.
- `crates/helper`
  - Native `codelia-helper` executable used for sandboxed file mutations,
    stdio MCP environment delivery, and model-facing JPEG conversion.
- `crates/mxc-launcher`
  - Native supervisor for the macOS and Linux MXC shell sandbox backends.

---

## 3. Context management

- Tool output cache trims large tool outputs and keeps references for replay.
- Compaction summarizes history when context usage is high.
- Usage tracking aggregates token usage across runs.

---

## 4. Module dependency diagram

Dependency direction:
- `A --> B` means "A depends on B".
- `A -.-> B` means "A spawns/calls B as a process" (not a build-time dependency).
- `A ==> B` means "B contains committed code generated from A".

Workspace edges match each package's `package.json`; `bun run check:deps`
checks declared dependencies and deep imports in CI.

```mermaid
graph TD
  core["@codelia/core"]
  shared["@codelia/shared-types"]
  storage["@codelia/storage"]
  protocol["@codelia/protocol"]
  config["@codelia/config"]
  configloader["@codelia/config-loader"]
  runtime["@codelia/runtime"]
  logger["@codelia/logger"]
  cli["@codelia/cli"]
  modelmeta["@codelia/model-metadata"]
  tui["crates/tui"]
  helper["crates/helper"]
  runtime_client["crates/runtime-client"]
  rust_protocol["crates/protocol"]
  codegen["tools/protocol-codegen"]

  core --> shared
  core --> config
  core --> logger
  protocol --> shared
  configloader --> config
  configloader --> storage
  storage --> core
  storage --> shared
  storage --> logger
  runtime --> core
  runtime --> logger
  runtime --> protocol
  runtime --> shared
  runtime --> config
  runtime --> configloader
  cli --> runtime
  cli --> configloader
  cli --> storage
  cli --> protocol
  cli --> shared
  cli -.-> tui
  runtime --> modelmeta
  runtime --> storage
  runtime -.-> helper
  storage -.-> helper
  modelmeta --> core
  modelmeta --> storage
  tui --> runtime_client
  runtime_client --> rust_protocol
  tui --> rust_protocol
  tui -.-> runtime
  codegen --> protocol
  codegen ==> rust_protocol
```

`storage` and `model-metadata` depend on `core` for its storage and metadata
service interfaces (`src/di/`, `src/types/`), which they implement.

## 5. Distribution

The npm CLI uses platform packages for the TUI and helper, plus the MXC
launcher on supported platforms. Standalone archives bundle the CLI, runtime,
and subagent child in one compiled executable, with the TUI, helper, and MXC
launcher in the same version directory. The GitHub Release targets Linux x64
(including baseline) and macOS arm64. See the
[standalone layout and installer contract](specs/tui-distribution.md#34-standalone-archives-implemented).
