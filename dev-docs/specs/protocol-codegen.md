# Protocol schema and code generation (B-024)

**Status: Implemented** (Phases 0–4 and `crates/protocol` crate extraction complete).
Every protocol method is in `packages/protocol/src/catalog.ts` and runs on the generated pipeline (`bun run check:protocol`).

This document defines how the runtime ⇄ UI protocol (`dev-docs/specs/ui-protocol.md`)
gets a single schema source, runtime validation and generated Rust types for
UI clients. It does not change the wire format or `protocol_version: "0"`.

## 1. Problem and goals

Before codegen, the contract was written three times by hand:

- `@codelia/protocol` / `@codelia/shared-types` hold TypeScript types only. The
  method list (`ProtocolMethod`) is not linked to params or result types and has
  already drifted: `client.tool.cancel` is sent but not listed, and the
  `goal.updated` / `goal.cleared` / `goal.ready` notifications have no types.
- The runtime casts params (`req.params as XxxParams`) and receives UI results
  through generic casts (`waitForUiResponse<ClientToolCallResult>`). Only
  `goal.*`, `sandbox.*` and `auto_review.configure` validate with local Zod
  schemas that duplicate the protocol types.
- The TUI reads `serde_json::Value` by string keys and builds requests with
  `json!`. A renamed or retyped field fails silently at run time.

Goals:

1. One source for each wire shape, from which TS types, runtime validation and
   Rust types are derived.
2. A method catalog that binds method name, direction, params, result and
   capability, for all four JSON-RPC routes.
3. Compatibility rules that are encoded in generated code and checked in CI.
4. Incremental adoption, one vertical slice at a time, with no behavior change
   for unmigrated methods.

Non-goals:

- Typing raw `tool_result.result` or `tool_call.args` payloads (structured UI
  rendering uses the typed optional `tool_call.display` / `tool_result.display`
  fields instead), client tool definitions, or other declared JSON extension
  points. They stay `unknown` / `serde_json::Value`.
- Capability negotiation, ordering, timeouts, retries, replay and UI state
  transitions. Generated code covers structure only.
- Migrating persisted session files.

## 2. Decisions

| Topic | Decision | Not chosen |
| --- | --- | --- |
| Source | Zod 4 schemas in `shared-types` and `protocol` | Reading existing TS types with the Compiler API (cannot carry integer, null or open-enum semantics; needs a second validator generator); Rust as source; TypeSpec / protobuf |
| Intermediate | Official `z.toJSONSchema(..., { io: "input" })` plus `x-codelia-*` metadata, committed as `protocol.schema.json` | Walking Zod internals (`_zod.def`), which is not a stable API |
| Rust emitter | In-repo TS generator over a restricted JSON Schema subset | typify (0.8 misdecodes tagged unions; 0.10 needs rustc 1.97) |
| Rust location | Standalone `crates/protocol` library, consumed as a Cargo path dependency | Separate generated copies per client, Cargo workspace |
| Generated files | Committed; CI regenerates in memory and fails on any difference | Build-time generation (the `tui` CI job and Cargo-only builds have no Bun) |
| Adoption | Vertical slice of nine methods first, then the rest by route | Converting every type at once |

## 3. Schema source

### 3.1 Ownership and naming

- `@codelia/shared-types` owns shapes that are also persisted or replayed
  (`AgentEvent`, `ContentPart`, `RunErrorInfo`, `LlmCallTiming`, `GoalOffer`,
  `TaskSummary`, ...). `@codelia/protocol` owns params, results, notifications
  and the method catalog. Dependency direction stays `protocol → shared-types`.
- `@codelia/protocol` adds `zod` as a runtime dependency. The published
  packages (shared-types, protocol) take a caret range (`^4.4.3`) so installs
  share one Zod with core, runtime and cli; the private `protocol-codegen`
  pins the exact version, and `bun.lock` keeps generated output from drifting.
- Each wire shape is a schema constant named `<Type>Schema` plus a type with the
  existing public name:

  ```ts
  export const RunStatusNotifySchema = z.object({ ... }).meta({ id: "RunStatusNotify" });
  export type RunStatusNotify = z.infer<typeof RunStatusNotifySchema>;
  ```

  Public type names and import paths do not change. Schemas are exported from
  the package entry for runtime use.

### 3.2 Wire subset

The generator accepts only the constructs below and stops with the method name
and JSON path for anything else.

| Need | Write | Notes |
| --- | --- | --- |
| Object | `z.object` | Unknown keys are stripped on TS receive and ignored on Rust receive. |
| Object whose unknown keys must be rejected | `z.strictObject` | Use where an extra key makes the request unsafe or ambiguous, including each `task.spawn` and `permissions.remove` branch and the removal rule. Results keep accepting additive keys. |
| Open extension object | `z.looseObject` | Declared extension points only, e.g. `AgentEventNotify.meta`. |
| Safe integer literal | `z.literal(1)` | Numeric consts must be safe integers. |
| Integer | `wireInt()` (`z.int()`) | Counters, `seq`, sizes, millisecond timestamps, HTTP status. Rates, costs and measured durations stay `z.number()` unless their contract says integer. |
| Optional and nullable | `clearable(T)` or `nullish(T)` | Mandatory; see 3.3. A bare `.nullable().optional()` is a generation error. |
| Required and nullable | `T.nullable()` | The key is always sent; `null` has a meaning (e.g. `run.metrics` clears the rate). |
| String set | `z.enum([...])` | Open on Rust receive (section 5). |
| Tagged union | `tagged(tag, [...])` | Every branch has a required literal at `tag`; values are unique strings or the booleans `true`/`false`. Nested tagged unions are allowed (`llm.status` splits on `kind` inside `type`). |
| Primitive-kind union | `z.union` | Branches have different JSON kinds, e.g. `string \| ContentPart[]`. |
| Key-presence object union | `keyed([...], meta)` | Each branch declares its own required identifying key. Other overlapping untagged unions are limited to send positions. |
| Map | `z.record(z.string(), T)` | |
| Opaque JSON | `z.unknown()` | Declared extension points only. |

Forbidden in wire schemas: `.default()`, `.transform()`, `.preprocess()`,
`z.intersection` (use `.extend()`), recursive `z.lazy`, `z.any`, dates and
bigints. Normalization stays in handlers. In version 0, the runtime normalizes only
the `model.set.reasoning` field before catalog validation as described in §8.

Every exported schema and every tagged-union branch carries
`.meta({ id })`. Ids are unique across both packages and become Rust type names.
`.describe()` text becomes a Rust doc comment.

A union whose branches overlap as supersets is normalized before cataloguing.
`TaskSpawnResult = TaskSummary | TaskInfo` becomes `TaskInfo`, whose extra
fields are already optional. The wire is unchanged and the old and new TS types
are mutually assignable.

### 3.3 Null semantics

| Helper | Meaning | JSON Schema | Rust |
| --- | --- | --- | --- |
| `clearable(T)` | absent = keep, `null` = clear, value = set | `x-codelia-presence: "tri-state"` | `Patch<T>` |
| `nullish(T)` | absent and `null` both mean "not reported" | `x-codelia-presence: "collapse"` | `Option<T>` |

Example: `GoalSetParams.token_budget` is `clearable(wireInt())` because the
runtime keeps the budget when the key is absent and removes it on `null`.
`ToolResultEvent.screenshot_base64` is `nullish(z.string())`. There are 17
optional-and-nullable fields in the two packages today; each needs a decision
when its type is converted.

### 3.4 Helpers

`@codelia/shared-types` exports `wireInt`, `clearable`, `nullish` and `tagged`
from `src/wire.ts`. `tagged(tag, branches, { id })` returns
`z.discriminatedUnion` (Zod 4 accepts string and boolean literals) with
`.meta({ id, "x-codelia-tag": tag })`, so the generator never infers the tag.
JSON Schema output does not keep Zod's discriminator.

## 4. Method catalog

### 4.1 Shape

`packages/protocol/src/catalog.ts` lists every method:

```ts
export const protocolMethods = defineMethods({
  "theme.set": request({
    from: "ui",
    params: ThemeSetParamsSchema,
    result: ThemeSetResultSchema,
    capability: "supports_theme_set", // keyof ServerCapabilities
  }),
  "client.tool.call": request({
    from: "runtime",
    params: ClientToolCallRequestParamsSchema,
    result: ClientToolCallResultSchema,
  }),
  "ui.confirm.request": request({
    from: "runtime",
    params: UiConfirmRequestParamsSchema,
    result: UiConfirmResultSchema,
    uiCapability: "supports_confirm", // keyof UiCapabilities
  }),
  "run.status": notification({ from: "runtime", params: RunStatusNotifySchema }),
  "ui.context.update": notification({ from: "ui", params: UiContextUpdateParamsSchema }),
});
```

`capability` is type-checked against `keyof ServerCapabilities` for UI-originated
requests and `uiCapability` against `keyof UiCapabilities` for runtime-originated
ones. The catalog records gating only; enforcement stays where it is today.

The four routes:

| Route | Examples | TS side | Rust side |
| --- | --- | --- | --- |
| UI → runtime request | `initialize`, `run.start`, `theme.set` | validate params, typed reply | `ClientRequest` marker, typed result decode |
| UI → runtime notification | `ui.context.update` | validate params | `ClientNotification` marker |
| Runtime → UI notification | `run.*`, `agent.event`, `goal.*`, `client.tool.cancel` | typed send | `ServerNotification` enum |
| Runtime → UI request | `ui.confirm.request`, `ui.pick.request`, `client.tool.call` | typed send, validate UI result | `ServerRequest` enum, typed reply |

### 4.2 Derived types

- `ParamsOf<M>`, `ResultOf<M>` and `MethodsFrom<"ui" | "runtime">` are derived
  from the catalog in TS.
- During migration `ProtocolMethod = keyof typeof protocolMethods | LegacyMethod`,
  and a method moves out of `LegacyMethod` in the same change that catalogues it.
  After migration `ProtocolMethod` is derived from the catalog alone.
- Cataloguing fixes the known gaps: `client.tool.cancel` gets listed, and
  `ui.pick.cancelled` and the `goal.*` notifications get params types.

## 5. Generation pipeline

`tools/protocol-codegen/` (with its own `AGENTS.md`) provides:

- `bun run generate:protocol`: writes all outputs.
- `bun run check:protocol`: regenerates in memory and fails on any missing,
  extra or different file. Part of the `js` CI job.

Steps:

1. **JSON Schema.** Import the catalog (which registers every `id`), call
   `z.toJSONSchema(registry, { target: "draft-2020-12", io: "input" })` and add
   `x-codelia-protocol-version` and `x-codelia-methods` (kind, from, params,
   result, optional error data, and capability). Shared error data is
   referenced by code in `x-codelia-error-data`. Write
   `packages/protocol/schema/protocol.schema.json`. Input mode is required:
   output mode adds `additionalProperties: false` to every object, which would
   reject additive fields.
2. **Subset and direction checks.** Enforce section 3.2 on the JSON Schema,
   including presence metadata, tagged branch constraints and supported
   keywords. Build the type dependency graph in `model.ts`. Its decode roots
   are runtime-originated params and results of UI-originated requests.
   Its encode roots are UI-originated params and results of runtime-originated
   requests. Structured error data follows the response direction. Check
   their reachable nodes before writing artifacts.
3. **Rust.** Emit `crates/protocol/src/generated.rs` (section 6). Output is
   deterministic: definitions sorted by id, fields in declaration order, no
   timestamps or absolute paths.
4. **Fixtures.** Write `packages/protocol/tests/fixtures/protocol/*.jsonl` from
   TS sample definitions after validating each sample with its Zod schema
   (section 10).

## 6. Rust mapping

| Schema | Rust |
| --- | --- |
| `string` / `integer` / `number` / `boolean` | `String` / `i64` / `f64` / `bool` |
| String or integer literal outside a tag | Validated unit type, with a `String` alias for the protocol version |
| Opaque value / open object | `serde_json::Value` / `serde_json::Map<String, Value>` |
| Record | `BTreeMap<String, T>` |
| Object | Struct decoded from a map only. Unknown fields are ignored. A loose object keeps extra keys with `#[serde(flatten)]`. |
| Optional | `Option<T>`. An absent key defaults to `None`. A present value is decoded as `T`, including `null` only if `T` admits it. |
| Required nullable | `Option<T>`, serialized as `null` |
| Tri-state / collapse | `Patch<T>` / `Option<T>` |
| String enum | Open enum with `Unknown(String)`, via `#[serde(from = "String", into = "String")]` |
| Tagged union, string tag | Enum whose variant structs omit the tag. `Serialize` is derived with `#[serde(tag = ...)]`. `Deserialize` is generated: a known tag decodes strictly and returns its error, and an unknown tag becomes `Unknown(serde_json::Value)` with the raw value kept. |
| Tagged union, boolean tag | Enum with exactly two variants named by branch ids. No `Unknown`; a missing or non-boolean tag is an error. |
| Primitive-kind union | `#[serde(untagged)]` enum |
| Encode-only object union | `#[serde(untagged)]` enum deriving `Serialize` only |
| `RpcErrorCode` | `i64` plus constants generated from `RPC_ERROR_CODE` |

Safe integers decode by numeric value. For example, `1`, `1.0`, and `1e0` all
serialize back as `1`. Values outside the JS safe integer range and
fractional values fail to decode.

All generated wire items are public. Rust keywords become raw identifiers
(`r#type`).

The tagged-union `Deserialize` is generated rather than derived. A derived
`#[serde(untagged)] Unknown` catch-all also captures malformed known variants
(`{"type":"text","content":5}` became `Unknown` in the spike), which hides real
contract breaks.

## 7. Rust method layer and TUI integration

Handwritten `crates/protocol/src/lib.rs` holds:

- `#[rustfmt::skip] mod generated;`, so a local `cargo fmt` never creates
  regeneration diffs.
- `Patch<T>` (`Absent | Null | Value(T)`) with its serde impls.
- `DecodeError { method: String, source: serde_json::Error }`.
- `IncomingMessage::classify(value)`: `id` + `method` → request, `method` only →
  notification, `id` + `result`/`error` → response.
- `request_line`, `notification_line`, `reply_line` and `error_reply_line` for
  newline-delimited JSON-RPC, and `decode_result` for a correlated response.

`generated.rs` adds:

```rust
pub trait ClientRequest {
    const METHOD: &'static str;
    const CAPABILITY: Option<&'static str>;
    type Params: Serialize;
    type Result: DeserializeOwned;
}
pub trait ClientNotification { const METHOD: &'static str; type Params: Serialize; }

pub enum ServerNotification { RunStatus(RunStatusNotify), /* ... */ Unknown { method: String, params: Value } }
pub enum ServerRequest { ClientToolCall(ClientToolCallRequestParams), /* ... */ Unknown { method: String, params: Value } }
pub trait ServerRequestReply { const METHOD: &'static str; type Result: Serialize; }
```

`ServerNotification::decode` and `ServerRequest::decode` take the method and
params and return `Result<Self, DecodeError>`.

TUI usage:

- Sending: `send_request::<R: ClientRequest>(params)` writes the envelope and
  registers the pending id. `PendingRpcMatch` variants carry the request marker,
  so the response is decoded with `R::Result`. This also gives `initialize` a
  pending match (it currently reruns capability parsing on every response).
- Receiving: the parser classifies the line, decodes it into
  `ServerNotification` / `ServerRequest`, and hands typed values to the existing
  presentation code. Wire decoding and display formatting are separated in
  `parser.rs` as methods migrate.
- Errors: report known malformed payloads as protocol mismatches and keep
  processing the stream. Display the redacted `DecodeError`. A replayed
  history event that fails to decode has a diagnostic naming its event type.
- `Unknown` notifications and events keep today's behavior: ignored, or shown
  through the existing generic fallback.

## 8. Runtime integration

- **Request dispatch.** Order: unknown method (`METHOD_NOT_FOUND`), then the
  existing per-method gates (capability, busy), then `safeParse` of params, then
  the handler. A parse failure answers once with `INVALID_PARAMS` (-32602) and
  `error.data = { issues: [{ path, code, message }] }`, bounded to 10 issues and
  never echoing input values. Handlers receive the parsed params typed as
  `ParamsOf<M>` and a reply function bound to the request id that accepts only
  `ResultOf<M>`.
- **Structured error data.** `protocolErrorData` catalogs the
  `InvalidParamsErrorData` sent on catalog validation failures. The
  `sandbox.set` entry also declares `SandboxSetErrorData` with an open Rust
  reason enum. Clients use the pending method and the data shape to decode
  the relevant type. The `INVALID_PARAMS` code alone can accompany either
  shape or an error without data. The envelope still accepts opaque data.
  Method-specific error data is not keyed by code: a `reason` is the
  contract, and the accompanying code is advisory (`sandbox.set` sends some
  reasons with `RUNTIME_BUSY`, others with `INVALID_PARAMS`).
- **Structural and semantic checks.** Strict catalog request objects cover
  `task.spawn`, `permissions.remove`, `sandbox.get/set`,
  `auto_review.configure`, `image.model.configure`, `image.artifact.get`,
  and `goal.*`. Unknown keys in those objects fail with `INVALID_PARAMS`
  before handler logic. Keep provider/field combinations, authorization,
  goal identity and revision matching, and semantic bounds in handlers.
  Derive request-only shapes when the same fields are used by a result or
  notification, as `GoalContinueParams` does with `GoalOffer`.
- **Version 0 model selection.** After the busy gate, `model.set` trims and
  lowercases a string `reasoning` before catalog validation. An empty string
  still acts as omitted. The request and result schemas retain the canonical
  reasoning enum. All other fields pass through this step untouched.
- **Outgoing messages.** Typed helpers (`notify<M>`, `requestUi<M>`, typed
  `reply`) send the caller's object unchanged. Zod `parse` strips unknown keys,
  so its output is never sent. Outgoing payloads are checked against the schema
  only when `CODELIA_TEST_PROTOCOL_ASSERT=1`, which the runtime test preload sets.
  Production skips the check; it costs about 0.18 µs per message, so the reason
  is to avoid new failure modes, not cost.
- **UI results.** Results of runtime-originated requests (`client.tool.call`,
  `ui.*.request`) arrive as unvalidated data from
  `RuntimeState.waitForUiResponse`. `parseUiResult` validates the reply and
  reports schema issues on failure. A mismatch logs those issues.
  `client.tool.call` returns `{ ok: false, error }` to the model and dialog
  requests treat the reply as declined.

## 9. Compatibility rules

Within `protocol_version: "0"`:

- Receivers accept additive result and notification fields. Rust ignores
  unknown fields and preserves unknown string enum values and tags. Zod
  strips unknown keys in ordinary result and notification objects.
- Add an optional field to a strict request with an explicit server
  capability for that extension. The UI sends the field only after
  `initialize` advertises support. An older runtime rejects the extra key
  even when the field is optional in the new schema.
- Negotiate new authority or changed behavior on both strict and stripping
  requests. The capability must cover the new semantics. If authorization
  or scope depends on a new field, a client without the capability must
  stop before sending the request. Dropping the field could invoke the
  older, broader operation. Existing clients keep the behavior they get
  from the old request shape.
- Removing or renaming fields, narrowing value types, adding required fields
  and removing enum variants are breaking wire changes.
- The optional Steer client IDs extend version 0. Older runtimes may
  return only the server ID. Clients use the echoed ID for correlation
  when present and the version-0 server ID when absent. See
  [TUI mid-run Steer](tui-run-steer.md#52-runsteer-rpc).

### 9.1 Stored history and live wire versions

`packages/storage` owns the persisted formats and their version markers.
The [conversation archive](conversation-archive.md) retains original messages
and active resume checkpoints under their storage contracts. The catalog
defines the live RPC payloads and uses the negotiated `protocol_version`.
Changing that version does not migrate original messages, checkpoints, or
run logs.

When an older stored record needs adaptation, the runtime projects it at
the `session.history` boundary in `packages/runtime/src/rpc/history.ts`.
For example, legacy non-object `tool_call.args` are represented as
`{ "_raw": ... }` on the current wire, using saved string `raw_args` when
available. Projection leaves stored bytes untouched. Live event schemas
retain compatible optional fields where possible. If a storage format
needs to evolve, version and read it at the storage boundary with legacy
coverage. Keep replay projection independently tested against the current
catalog.

## 10. Testing and CI

- **`js` job.** `bun run check:protocol`, plus schema tests per method: valid
  and invalid samples, strict params rejecting extra keys, and the
  `INVALID_PARAMS` shape.
- **`tui` job.** Runs the standalone crate’s contract tests on Rust 1.93.1
  and builds and tests the TUI on stable. The release pipeline also builds
  the TUI with the committed lockfile, which includes the path dependency.
  Each positive sample decodes to a non-`Unknown` value and re-serializes
  to the same JSON. Numbers are compared numerically because
  `f64` writes `1900` as `1900.0`, and `null` equals absent only for collapse
  fields. Each negative sample produces its declared outcome.
- **Fixture format** (one JSON object per line):

  ```json
  {"case":"unknown event type","route":"runtime_to_ui_notification","message":{...},"expect":"unknown"}
  ```

  `expect` is `typed`, `unknown` or `error`. The existing
  `steer-cancel.jsonl` trace stays and is also decoded through the typed path.
- **TS type parity.** A change that converts an existing type adds a
  compile-time assertion that `z.infer` equals the old hand-written type
  (mutual assignability for intersection types), then deletes the old type in
  the same change.

## 11. Migration status & wire edge cases

Phases 0–4 and the standalone `crates/protocol` crate extraction are complete: every wire method is registered in `packages/protocol/src/catalog.ts`, `LegacyMethod` is removed, `packages/protocol/schema/methods.md` is generated from the catalog, and CI enforces parity via `bun run check:protocol` and crate tests.

To add or change a method: define Zod schemas in `packages/protocol/src/`, register it in `packages/protocol/src/catalog.ts`, add positive/negative samples under `tools/protocol-codegen/src/samples/`, run `bun run generate:protocol`, and wire the runtime handler (`packages/runtime/src/rpc/`) and Rust client (`crates/runtime-client` / `crates/tui`).

Durable TUI wire edge-case behavior:
- A runtime -> UI request that fails to decode is answered immediately with that method's declined reply (`{ok:false}`, `{value:null}`, `{ids:[]}`, or a client-tool failure).
- Opt-in notifications the TUI does not request (`run.context.usage`, `task.progress`, `auth.login.status`) decode to empty output.
- A replayed `agent.event` that fails strict decoding is shown as one status line naming its event type; legacy non-object `tool_call.args` are projected to `{ "_raw": ... }` at the `session.history` boundary.
- A live `steer_applied` that fails to decode pauses that run's in-flight steers so an already-applied steer is not replayed; see [TUI mid-run Steer](tui-run-steer.md#55-unconsumed-steer-reporting-and-queue-fallback).
