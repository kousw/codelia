# Agent Loop Spec (run/runStream/termination condition)

This document defines the Agent's run loop.
Explicitly separate implemented behavior from future enhancements.

---

## 1. Constructor (configuration)

### 1.1 AgentOptions

Implemented（`packages/core/src/agent/agent.ts`）:

```ts
export type AgentOptions = {
  llm: BaseChatModel;
  tools: Tool[];

  systemPrompt?: string;
  maxIterations?: number;          // default: 200
  toolChoice?: ToolChoice;         // default: undefined

  // context management
  compaction?: CompactionConfig | null;      // default: enabled
  toolOutputCache?: ToolOutputCacheConfig | null; // default: enabled

  // DI
  services?: AgentServices;
  modelRegistry?: ModelRegistry;

  // usage
  enableUsageTracking?: boolean;   // default: true

  // done tool mode
  requireDoneTool?: boolean;       // default: false

  // LLM retry options (interactive model steps)
  llmMaxRetries?: number;          // default: 2 (3 total attempts)
  llmRetryBaseDelayMs?: number;    // default: 1000
  llmRetryMaxDelayMs?: number;     // default: 60000
  llmMaxRetryAfterMs?: number;     // default: 60000
  llmRetryWindowMs?: number;       // default: 1200000

  // tool permission hook
  canExecuteTool?: ToolPermissionHook;

  // single-turn parallel tool execution scheduling (default: serial / omitted)
  toolScheduling?: ToolSchedulingPolicy;
};
```

Implemented:
- The retry options above configure the shared bounded retry coordinator for
  interactive `Agent.runStream()` model steps.
- Provider adapters classify failures; Core owns attempts, backoff/jitter, provider
  wait ceilings, the retry window, cancellation, and `llm.retry` events. Provider
  transports own active-request timeouts.

Planned (not implemented):
- `dependencyOverrides`

### 1.2 Internal state (concept)

Implemented:
- `history: HistoryAdapter` (actual history. Maintain order with `commitModelResponse(response.messages)`)
- `tools: Tool[]`
- `usageService: TokenUsageService`
- `compactionService?: CompactionService | null`
- `toolOutputCacheService?: ToolOutputCacheService | null`

---

## 2. Specification of run()

### 2.1 Handling system prompts

Implemented:
- If `systemPrompt` is specified, call `history.enqueueSystem()` at the start of `runStream()`
- Keep "system only once" on `MessageHistoryAdapter` side

### 2.2 Loop pseudocode

```ts
run(message, { signal, session }) {
  enqueueSystemIfAny()
  enqueueUserMessage(message)

  while (iterations < maxIterations) {
    throwIfAborted(signal)
    trimToolOutputs()

    const input = history.prepareInvokeInput({ tools, toolChoice })
    recordLlmRequest(session, input)

    const response = await llm.ainvoke({ ...input, signal })
    recordLlmResponse(session, response)
    usageService.updateUsageSummary(response.usage)

history.commitModelResponse(response) // Add response.messages as is

    const { reasoningTexts, assistantTexts, toolCalls } = collectModelOutput(response.messages)
    emitReasoningEvents(reasoningTexts)

    const hasToolCalls = toolCalls.length > 0

    if (!hasToolCalls) {
      if (!requireDoneTool) {
        // terminal no-tool response
        yield* checkAndCompact()
        emitFinal(assistantTexts.join("\n").trim())
        return
      }
      // requireDoneTool=true means "no tool call" is not terminal
      yield* checkAndCompact()
      continue
    }

    // Execute toolCalls in maximal contiguous segments:
    // - "shared" runs execute concurrently under bounded concurrency caps,
    //   releasing StepStart/ToolCall/ToolResult/StepComplete strictly in original call order.
    // - "exclusive" calls act as serial barriers; classification of the next segment
    //   is deferred until the preceding segment completes.
    if (yield* executeToolCallBatch(toolCalls, toolScheduling)) {
      return // FinalResponseEvent emitted inside executeToolCallBatch
    }

    yield* checkAndCompact()
  }

  emitFinal(await generateFinalResponse())
}
```

Implemented:
- Add `response.messages` to the history without reconfiguring it on the Agent side.
- At the end without tool call, omit `text` and emit only `final`
- `requireDoneTool=true` keeps looping when there are no tool calls.
- LLM calls within loop currently have no retries (one call)

Planned:
- Implementation of incomplete work hook (prompt for incomplete tasks)

### 2.3 Cancellation / AbortSignal

Implemented:
- `run()` / `runStream()` receive `options.signal`
- Check abort before loop, each iteration, and before tool execution
- Pass `signal` to `llm.ainvoke()` and `ToolContext`
- When canceling, `runStream` can exit without issuing `final`

---

## 3. Specification of runStream()

### 3.1 Event order (1 iteration)

Implemented:
1. `ReasoningEvent` (if there is a reasoning message)
2. `TextEvent` (other than terminal no-tool)
3. For each tool call (strictly in original assistant `tool_calls` order, non-interleaved even when `"shared"` calls execute concurrently):
   - `StepStartEvent`
   - `ToolCallEvent`
   - `ToolResultEvent`
   - `StepCompleteEvent`
4. `FinalResponseEvent` on exit

Implemented:
- Do not issue `TextEvent` at the end where there is no tool call

### 3.2 Relationship with run()

Implemented:
- `run()` consumes `runStream()` and returns the first `final`

---

## 4. Tool call execution specifications

### 4.1 unknown tool

Implemented:
- generate `ToolMessage(is_error=true, content="Error: Unknown tool '...'")`
- loop continues

### 4.2 JSON parse failure for arguments

Implemented:
- If parse fails, emit `ToolCallEvent` as `args = { _raw: <raw arguments> }`
- tool execution itself continues (pass raw arguments string to `executeRaw`)

### 4.3 tool execution exception

Implemented:
- tool execution exceptions are converted to `ToolMessage(is_error=true, content="Error: ...")`
- emit `ToolResultEvent(is_error=true)` and `StepCompleteEvent(status="error")`

### 4.4 done Tools (finished)

Implemented:
- When a `TaskComplete` exception is received from the tool layer, it becomes `execution.done=true` and ends with `final`.
- Leave the done side tool message in the history
- TUI hides `done` tool-call arguments and successful tool results, including
  history replay, and renders the completion message through the normal `final`
  event. Failed `done` results remain visible as tool errors.

Planned:
- Support for `DoneSignal` return value method

### 4.5 Single-turn parallel tool execution (`toolScheduling`)

Implemented (`packages/core/src/tools/scheduling.ts`, `packages/core/src/agent/tool-batch.ts`, `packages/core/src/agent/concurrency-gate.ts`, `packages/core/src/agent/tool-commit.ts`):

- When `AgentOptions.toolScheduling` is omitted, all tool calls in a turn execute strictly serially (equivalent to `"exclusive"`).
- When `toolScheduling` is supplied, `executeToolCallBatch` plans one maximal contiguous segment at a time from the remaining `tool_calls`:
  - Each call is classified via `toolScheduling.classify(call, tool, ctx)` where `ctx` provides `{ signal, precedingToolCallIds }`. Unknown tools, classifier errors, and invalid concurrency shapes fail closed to `"exclusive"`.
  - A boundary `"exclusive"` call that terminated a `"shared"` segment is carried over without re-classification so transient classifier errors cannot upgrade it.
  - Classification of subsequent segments is deferred until the current segment finishes (so stateful/mutating barriers take effect before downstream classification).
- Concurrency caps:
  - Overall cap defaults to `DEFAULT_MAX_PARALLEL_TOOLS` (`4`) and is clamped to `[1, HARD_MAX_PARALLEL_TOOLS]` (`8`).
  - Shared calls may specify `{ mode: "shared", group, maxParallel }` (both `group` and positive integer `maxParallel` are required; specifying only one or an invalid value fails closed to `"exclusive"`). Conflicting per-group caps within a segment resolve conservatively via `Math.min`, clamped to the overall cap.
- Ordering and history contract:
  - Shared calls in a segment run concurrently, but each call's `StepStartEvent` -> `ToolCallEvent` -> `ToolResultEvent` -> `StepCompleteEvent` and `history.enqueueToolResult(...)` are committed strictly in original `tool_calls` order (non-interleaved).
  - `StepCompleteEvent.duration_ms` records each tool's actual execution duration (from work start to completion, excluding gate wait and in-order release wait).
- Termination, cancellation, and cleanup:
  - `done` / `deny_stop` (`execution.done === true`): once observed, cancels queued unstarted calls after the stopping index, aborts already-started later siblings, commits all earlier calls in order followed by the stopping call, drains started siblings before emitting `FinalResponseEvent` (unless parent abort supersedes it), and never commits calls after the stopping index.
  - Parent `AbortSignal` abort: takes precedence over `FinalResponseEvent` emission; cancels unstarted queued calls, aborts active siblings, commits started results in order, drains all active siblings, and rethrows `AbortError`.
  - Early consumer termination (`generator.return()` / `break`): aborts and drains all active siblings in `finally`.

Planned:
- Opt-in interleaved live tool streaming events for clients that support concurrent in-flight tool cards.
- Distinct wall-clock vs sum-of-durations tool batch telemetry (`tool_wall_ms`).
- Subagent parallel tool execution.

---

## 5. LLM retry

Implemented:
- Interactive model steps use the common abortable retry and structured failure
  contract in `dev-docs/specs/providers/retry-and-failures.md`.
- Defaults are 2 retries (3 total attempts), 1-second base delay, 60-second
  backoff/provider-wait ceilings, and one 20-minute window for starting another
  retry. The window does not abort an active provider request.
- Codelia-constructed provider SDK clients disable their implicit retries so Core
  owns the visible attempt count. Provider-specific classifiers preserve hard quota,
  auth, permission, validation, overload, timeout, network, and conservative unknown
  failure categories.
- Retry waits emit safe `llm.retry` progress. Classified terminal failures cross the
  runtime/session boundary as bounded safe messages and structured fields.

Partial / not implemented:
- Compaction and max-iteration summary helper calls do not use the interactive retry
  path or emit retry progress.
- Provider first-byte/stream-idle watchdogs and buffered-delivery replay guards
  remain provider-specific follow-up work as recorded in the common provider spec.

---

## 6. When maxIterations is reached

Implemented:
- Temporarily assemble the input with "summary user message" added using `generateFinalResponse()` and call LLM
- Summary calls are `tools: null`, `toolChoice: "none"`
- Do not change history directly, process with temporary array of `[...history, summaryMessage]`
- Return fixed fallback statement on failure

---

## 7. Hooks just before termination (incomplete todos, etc.)

Planned:
- hook equivalent to `getIncompleteWorkPrompt`
- Currently only TODO comments, no execution logic implemented
