# Cross-Provider Prompt Caching & Turn Replay Reference

Status: `Mixed` (2026-12-07).  
Code-side wire serialization and offline prefix tests are implemented and verified; provider-side server cache mechanics (minimum thresholds, TTLs, routing affinity, disk-cache warm-up, and preserved-thinking cache effects) are explicitly marked **Assumed (docs/spec)** until replaced with **Live-verified** measurements from `tools/prompt-cache-audit/`.

Related:
- Provider interface overview: [Providers Spec](./README.md)
- Static code audit: [`dev-docs/audits/2026-12-06-prompt-cache-replay-audit.md`](../../audits/2026-12-06-prompt-cache-replay-audit.md)
- Offline adapter prefix & parallel tool-call round-trip tests: `packages/core/tests/prompt-cache-prefix-stability.test.ts` (tests adapter serialization given pre-ordered parallel tool results and JSON round-trip; Agent parallel execution order is covered separately by `packages/core/tests/agent-parallel-tools.test.ts`)
- Audit analyzer & Docker full-access harness: `tools/prompt-cache-audit/README.md`

---

## 1. Cross-Provider Turn Invariants (Runtime & Agent Layer)

Before provider-specific wire formatting, prompt cache preservation depends on three Runtime/Agent turn invariants shared across all eight providers:

1. **Prefix monotonicity (strict append)**: For consecutive requests `N -> N+1` within the same session and call purpose (`main`), `system` + `tools` + `messages[0..prevLen-1]` should remain unchanged unless an explicit reset event occurs (compaction, model switch, or intentional tool/permission change).
2. **Deterministic parallel tool commit**: When a single assistant turn emits multiple parallel tool calls (`packages/core/src/agent/tool-batch.ts`, `packages/core/src/agent/tool-commit.ts`), tool results are committed to history strictly in the original assistant `tool_calls` order, regardless of execution completion order.
3. **Known Runtime/Agent boundary events (not provider bugs)**:
   - **Tool-output trimming** (`packages/core/src/services/tool-output-cache/service.ts`): trimming older tool outputs rewrites early history messages and invalidates prefix caches downstream of the trimmed entry.
   - **Compaction** (`packages/core/src/services/compaction/service.ts`): intentionally resets conversation history; prefix measurement restarts after compaction.
   - **Active session goal `runContext`** (`packages/core/src/agent/agent.ts`, `packages/runtime/src/rpc/run.ts`): currently spliced transiently at `boundary.index` per goal-active run and excluded from durable history per [`goals.md`](../goals.md).
   - **Process resume (`session.open`)**: runtime rebuilds `systemPrompt` and tool definitions on startup (`packages/runtime/src/agent-factory.ts`, `packages/runtime/src/tool-composition.ts`); any environmental or ordering drift breaks cross-process resume caching.

---

## 2. Per-Provider Turn & Cache Contracts

> **Reading the evidence tags**
> - **Implemented**: verified directly in `packages/core/src/llm/*`.
> - **Assumed (docs)**: based on published provider documentation/specs; subject to live calibration.
> - **Live-verified**: measured via `tools/prompt-cache-audit/` (initially `Unverified` for all providers).

---

### 2.1 OpenAI (`openai`)

- **Adapter**: `packages/core/src/llm/openai/chat.ts`, `packages/core/src/llm/openai/serializer.ts`
- **Audit target**: `gpt-6.1-terra` (`reasoning: low`)
- **Wire protocol**: Responses API (`store: false`, HTTP SSE or experimental WebSocket)

| Aspect | Current / Expected Behavior | Evidence |
| --- | --- | --- |
| **Cache activation & affinity** | Automatic prefix caching; sends `prompt_cache_key: sessionKey` in request body and `session_id: sessionKey` HTTP header | Implemented (`openai/chat.ts`) |
| **Assumed threshold & TTL** | ~1,024 input tokens minimum; in-memory prefix cache (typically minutes of inactivity, routing-sticky via `prompt_cache_key`) | Assumed (docs) |
| **Turn 1 -> Turn 2 (tool loop)** | `instructions` + `tools` + `input: [user, reasoning(id + encrypted_content), message(output_text), function_call(s), function_call_output(s)]`. Requests `include: ["reasoning.encrypted_content"]`. | Implemented (`openai/serializer.ts`) |
| **Turn 2 -> Turn 3 (cross-turn & resume)** | Retains all prior `reasoning`, `message`, `function_call`, and `function_call_output` items monotonically across turns and JSONL reload. In WS mode, strict append uses `previous_response_id`; compaction/reset recreates the chain. | Implemented (`openai/serializer.ts`, `openai/websocket-transport.ts`) |
| **Known replay gap** | `case "message"` drops `phase` (`commentary` / `final_answer`), `id`, `status`, and `annotations` when converting to `BaseMessage`. OpenAI Responses docs require preserving `phase` on manual history replay; planned fix must gate by provider capability and never fabricate `phase` for legacy history. | Implemented gap / Assumed (docs) |
| **Usage normalization** | `usage.input_tokens_details.cached_tokens` -> `input_cached_tokens` | Implemented |
| **Live calibration** | Unverified | Pending P1 |

---

### 2.2 Anthropic (`anthropic`)

- **Adapter**: `packages/core/src/llm/anthropic/chat.ts`, `packages/core/src/llm/anthropic/serializer.ts`, `packages/core/src/llm/anthropic/thinking.ts`
- **Audit targets**: `claude-haiku-5-5` (`reasoning: low`), optional legacy `claude-haiku-4-5` (`reasoning: low`)
- **Wire protocol**: Messages API (`messages.stream()`)

| Aspect | Current / Expected Behavior | Evidence |
| --- | --- | --- |
| **Cache activation & affinity** | Sets top-level `cache_control: { type: "ephemeral" }` by default (Anthropic automatic prompt caching). | Implemented (`anthropic/chat.ts`) |
| **Assumed threshold & TTL** | Model-dependent minimum cacheable prefix (published minimum is **512 tokens** for `claude-haiku-5-5`, higher on some other Claude models such as 1,024–4,096 tokens); default ephemeral TTL ~5 minutes (1-hour TTL is opt-in and currently unused). | Assumed (docs) |
| **Turn 1 -> Turn 2 (bound-thinking models: Opus/Sonnet 5.6, Sonnet/Haiku 5.5, Fable 5.2)** | With a `boundThinkingProfile()` match, the adapter coalesces contiguous `assistant`/`reasoning` items into one `assistant` turn preserving original block order `[thinking / redacted_thinking, text, tool_use...]`, followed by one `user` turn containing all `tool_result` blocks. Local `codelia_anthropic_prefix_sha256` fingerprint is stripped before transport. | Implemented (`anthropic/thinking.ts`, `anthropic/serializer.ts`) |
| **Turn 2 -> Turn 3 (bound-thinking models & resume)** | Replays prior signed `thinking` / `redacted_thinking` blocks only when the canonical SHA-256 prefix fingerprint (covering `system`, `tools`, and all preceding blocks with sorted object keys) matches after reload. Stale blocks after edits/compaction are omitted rather than failing the request. | Implemented (`anthropic/thinking.ts`) |
| **Turn structure (other Anthropic models, including `claude-opus-5-5`, `claude-fable-5-1`, Claude 4.x)** | Without a `boundThinkingProfile()` match, `thinking`/`redacted_thinking` blocks are omitted on replay, and contiguous `assistant(text)` + `assistant(tool_use)` items are not coalesced (only consecutive `tool_use`-bearing assistant messages are coalesced). Deterministic across turns, so prefix stays consistent, but intra-turn thinking continuity is lost. | Implemented gap |
| **Open question for live calibration** | Whether top-level automatic `cache_control` alone suffices under large parallel tool bursts (>20 blocks) or whether an explicit static breakpoint at the end of `system`/`tools` improves hit stability. | Assumed / Pending live test |
| **Usage normalization** | `cache_read_input_tokens` -> `input_cached_tokens`; `cache_creation_input_tokens` -> `input_cache_creation_tokens`; total `input_tokens = base + cache_creation + cache_read`. | Implemented |
| **Live calibration** | Unverified | Pending P1 |

---

### 2.3 Google / Gemini (`google`)

- **Adapter**: `packages/core/src/llm/google/chat.ts`, `packages/core/src/llm/google/serializer.ts`, `packages/core/src/llm/google/stream.ts`
- **Audit target**: `gemini-4-hydrogen` (`reasoning: low`)
- **Wire protocol**: `@google/genai` Interactions API (`store: false`, `automatic_continuation: false`)

| Aspect | Current / Expected Behavior | Evidence |
| --- | --- | --- |
| **Cache activation & affinity** | Implicit prefix caching only (no explicit `cached_content` resource; `store: false` rules out `previous_interaction_id`). | Implemented (`google/chat.ts`, [`google-provider.md`](./google-provider.md)) |
| **Assumed threshold & TTL** | Implicit caching activates automatically on repeated exact prefixes above Gemini's model-specific minimum token threshold (published minimum is **4,096 tokens** for `gemini-4-hydrogen`; best-effort). | Assumed (docs) |
| **Turn 1 -> Turn 2 (tool loop)** | `system_instruction` + `tools` + `input: [user_input, thought(verbatim + signature), function_call(verbatim), ..., function_result(s)]`. Preserves `thought`, `function_call`, and `model_output` steps verbatim via `structuredClone(raw)`. | Implemented (`google/serializer.ts`) |
| **Turn 2 -> Turn 3 (cross-turn & resume)** | Retains all verbatim signed `thought` / `function_call` / `model_output` steps monotonically in durable `BaseMessage` history across JSONL reload. | Implemented (`google/serializer.ts`) |
| **Usage normalization** | `usage.total_cached_tokens` -> `input_cached_tokens` | Implemented |
| **Live calibration** | Unverified (confirm whether `store: false` stateless full-history replay consistently triggers `total_cached_tokens > 0` on Turn 2 & Turn 3) | Pending P1 |

---

### 2.4 DeepSeek (`deepseek`)

- **Adapter**: `packages/core/src/llm/deepseek/chat.ts` -> `packages/core/src/llm/responses/chat.ts` -> `packages/core/src/llm/openai/serializer.ts`
- **Audit target**: `deepseek-flash` (`reasoning: medium` -> applied `high`)
- **Wire protocol**: Stateless HTTP Responses (`https://api.deepseek.com/responses`, `store: false`)

| Aspect | Current / Expected Behavior | Evidence |
| --- | --- | --- |
| **Cache activation & affinity** | Automatic server-side disk caching; Codelia sends no `prompt_cache_key`, no `session_id` header, and no `encrypted_reasoning` include flag. | Implemented (`deepseek/chat.ts`, [`deepseek-provider.md`](./deepseek-provider.md)) |
| **Assumed threshold & TTL** | Automatic disk-backed prefix cache stored at request boundaries, shared prefixes, and periodic checkpoints on long prompts; persists hours to days, though cold cache write-to-read visibility can require brief warm-up across closely spaced calls. | Assumed (docs) |
| **Turn 1 -> Turn 2 (tool loop)** | Shares `toResponsesInput()`: replays plaintext `reasoning` items (when string `id` present), `message`, `function_call(s)`, and `function_call_output(s)`. `medium` maps to `high` so reasoning items are emitted (docs note `low` may omit reasoning items). | Implemented (`deepseek/chat.ts`, `openai/serializer.ts`) |
| **Turn 2 -> Turn 3 (cross-turn & resume)** | Monotonic full-history replay through `toResponsesInput()`. Note: verify live whether DeepSeek Responses reasoning items always carry string `id` (required by `isReplayableOpenAIHistoryItem`) and whether server strips/ignores older-turn reasoning without breaking prefix hits. | Implemented / Pending live check |
| **Usage normalization** | `usage.input_tokens_details.cached_tokens` -> `input_cached_tokens` | Implemented |
| **Live calibration** | Unverified | Pending P1 |

---

### 2.5 Moonshot / Kimi (`moonshot`)

- **Adapter**: `packages/core/src/llm/moonshot/chat.ts`, `packages/core/src/llm/moonshot/serializer.ts`
- **Audit target**: `kimi-k3.1-pro` (`reasoning: low`)
- **Wire protocol**: OpenAI-compatible Chat Completions (`POST /chat/completions`, `stream_options.include_usage: true`)

| Aspect | Current / Expected Behavior | Evidence |
| --- | --- | --- |
| **Cache activation & affinity** | Automatic server-side prefix caching; no explicit cache-key header or parameter sent. | Implemented (`moonshot/chat.ts`, [`moonshot-provider.md`](./moonshot-provider.md)) |
| **Assumed threshold & TTL** | Automatic prefix caching on stable `messages` + `tools` prefix; warm-up latency may occur on first write. | Assumed (docs) |
| **Turn 1 -> Turn 2 (tool loop)** | Reattaches Moonshot-owned `reasoning_content` onto the immediately following `assistant` message alongside `tool_calls`, followed by `role: "tool"` messages (image-bearing tool outputs are deferred into one trailing multimodal `user` message after all consecutive `tool` results). | Implemented (`moonshot/serializer.ts`) |
| **Turn 2 -> Turn 3 (cross-turn & resume)** | Keeps `reasoning_content` on all prior Moonshot assistant turns monotonically. Client-side stripping of older turns is intentionally avoided because mutating earlier turns invalidates prefix caches. | Implemented (`moonshot/serializer.ts`) |
| **Usage normalization** | `usage.cached_tokens ?? usage.prompt_tokens_details.cached_tokens` -> `input_cached_tokens` | Implemented |
| **Live calibration** | Unverified | Pending P1 |

---

### 2.6 Z.ai / GLM (`zai`)

- **Adapter**: `packages/core/src/llm/zai/chat.ts`, `packages/core/src/llm/zai/serializer.ts`
- **Audit target**: `glm-5.3` (`reasoning: low`)
- **Wire protocol**: Native Fetch Chat Completions

| Aspect | Current / Expected Behavior | Evidence |
| --- | --- | --- |
| **Cache activation & affinity** | Automatic server-side caching; phase 1 ignores `sessionKey` and sends no custom cache headers. | Implemented (`zai/chat.ts`, [`zai-provider.md`](./zai-provider.md)) |
| **Assumed threshold & TTL** | Automatic prefix caching; Z.ai thinking docs require replaying `reasoning_content` during tool-result loops, while cross-user-turn preserved thinking defaults differ between Standard API and Coding Plan endpoints. | Assumed (docs) |
| **Turn 1 -> Turn 2 (tool loop)** | **Known gap**: `case "reasoning": break;` in `zai/serializer.ts` currently drops `reasoning_content` on replay, sending only `assistant(content, tool_calls)` + `tool` messages. | Implemented gap |
| **Turn 2 -> Turn 3 (cross-turn & resume)** | Currently deterministic (always omits `reasoning_content`). Any future `reasoning_content` replay fix must preserve prefix monotonicity (do not replay intra-turn and then strip client-side on the next user turn unless verified against Z.ai's server template). | Implemented / Design constraint |
| **Usage normalization** | `usage.prompt_tokens_details.cached_tokens` -> `input_cached_tokens` | Implemented |
| **Live calibration** | Unverified | Pending P1 |

---

### 2.7 xAI / Grok (`xai`)

- **Adapter**: `packages/core/src/llm/xai/chat.ts`, `packages/core/src/llm/xai/serializer.ts`
- **Audit target**: `grok-4.7` (`reasoning: low`)
- **Wire protocol**: HTTP Responses (`https://api.x.ai/v1/responses`, `store: false`)

| Aspect | Current / Expected Behavior | Evidence |
| --- | --- | --- |
| **Cache activation & affinity** | Sends `prompt_cache_key: sessionKey` for cache affinity. | Implemented (`xai/chat.ts`, [`xai-provider.md`](./xai-provider.md)) |
| **Assumed threshold & TTL** | Automatic prefix caching routed by `prompt_cache_key`; cache hits reported in `usage.input_tokens_details.cached_tokens`. | Assumed (docs) |
| **Turn 1 -> Turn 2 (tool loop)** | Requests `include: ["reasoning.encrypted_content"]`; replays `reasoning` (encrypted) and `x_search_call` items plus `function_call` / `function_call_output` via `openai/serializer.ts`. | Implemented (`xai/chat.ts`, `xai/serializer.ts`) |
| **Turn 2 -> Turn 3 (cross-turn & resume)** | Monotonic full-history replay across JSONL reload. Note: inherits `openai/serializer.ts` (`fc*` ID filter and `message` reconstruction); any OpenAI-specific `phase` replay change must be capability-gated so xAI does not receive unsupported fields. | Implemented / Compatibility constraint |
| **Usage normalization** | `usage.input_tokens_details.cached_tokens` -> `input_cached_tokens` | Implemented |
| **Live calibration** | Unverified | Pending P1 |

---

### 2.8 OpenRouter (`openrouter`)

- **Adapter**: `packages/core/src/llm/openrouter/chat.ts`, `packages/core/src/llm/openrouter/serializer.ts`
- **Audit target**: `openai/gpt-6-luna` (`reasoning: low`); optional upstream check `anthropic/claude-haiku-5-5`
- **Wire protocol**: HTTP Responses (`https://openrouter.ai/api/v1/responses`, `store: false`)

| Aspect | Current / Expected Behavior | Evidence |
| --- | --- | --- |
| **Cache activation & affinity** | Sends `prompt_cache_key: sessionKey` and `session_id: sessionKey` header. Does not inject upstream-specific Anthropic `cache_control` breakpoints. | Implemented (`openrouter/chat.ts`) |
| **Assumed upstream variance** | Caching depends on the routed upstream provider (OpenAI-upstream uses automatic prefix caching; Anthropic-upstream through OpenRouter may require explicit `cache_control` markers to trigger hits). | Assumed (docs) |
| **Turn 1 -> Turn 2 (tool loop)** | **Known gap**: requests `include: ["reasoning.encrypted_content"]` (`openrouter/chat.ts`), but `openrouter/serializer.ts` unconditionally skips `message.role === "reasoning"`, dropping all reasoning items even within an active tool loop. | Implemented gap |
| **Turn 2 -> Turn 3 (cross-turn & resume)** | Deterministic user/assistant/tool-call replay across reload. Planned fix: replay OpenRouter-owned reasoning items verbatim only when bound to the same upstream model, keeping cross-model/cross-provider restore safe. | Implemented / Planned fix |
| **Usage normalization** | `usage.input_tokens_details.cached_tokens` -> `input_cached_tokens` | Implemented |
| **Live calibration** | Unverified | Pending P1 |

---

## 3. Live Calibration Log

Record real measurements here after running `tools/prompt-cache-audit/scripts/run-docker.sh` so assumed thresholds, warm-up delays, and replay requirements are progressively replaced with observed facts. Never include raw prompts, workspace paths, or credentials—record aggregate metrics and verdicts only.

| Date (UTC) | Provider | Model (`reasoning`) | Turn 1 Input | Turn 2+ Cache Hit % | Prefix Axis | Replay Axis | Cache Axis | Notes / Adjustments |
| --- | --- | --- | ---: | ---: | --- | --- | --- | --- |
| *(pending)* | `openai` | `gpt-6.1-terra` (`low`) | - | - | - | - | - | Baseline not yet executed |
| *(pending)* | `anthropic` | `claude-haiku-5-5` (`low`) | - | - | - | - | - | Baseline not yet executed |
| *(pending)* | `google` | `gemini-4-hydrogen` (`low`) | - | - | - | - | - | Baseline not yet executed |
| *(pending)* | `deepseek` | `deepseek-flash` (`medium`) | - | - | - | - | - | Baseline not yet executed |
| *(pending)* | `moonshot` | `kimi-k3.1-pro` (`low`) | - | - | - | - | - | Baseline not yet executed |
| *(pending)* | `zai` | `glm-5.3` (`low`) | - | - | - | - | - | Baseline not yet executed |
| *(pending)* | `xai` | `grok-4.7` (`low`) | - | - | - | - | - | Baseline not yet executed |
| *(pending)* | `openrouter` | `openai/gpt-6-luna` (`low`) | - | - | - | - | - | Baseline not yet executed |
