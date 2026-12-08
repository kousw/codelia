# LLM Adapters (`packages/core/src/llm/`)

Provider specs: `dev-docs/specs/providers/README.md` and per-provider docs under `dev-docs/specs/providers/`.

## Cross-Provider Invariants

- **Stream timing (`stream-timing.ts`)**: Create a fresh monotonic tracker per attempt *before* transport setup; freeze on terminal event. Track reasoning activity (`reasoning_item`, `thought_step`) separately from first nonempty output; never infer tokens from unknown metadata, treat lifecycle/signature events as output, substitute total request latency, or reuse timing across retries/fallbacks. Keep every builtin provider covered in `packages/runtime/tests/provider-metrics.test.ts`.
- **Live deltas (`ChatInvokeInput.onDelta`)**: Emit in the same stream loop as `LlmStreamTiming` (zero work when absent); canonical completion events remain authoritative.
- **Errors & debug**: `error-diagnostics.ts` allows static causes and allowlisted transport codes only (extract HTTP `statusCode` and `status`; never surface raw bodies/headers/stacks). Preserve trusted same-provider `ProviderFailureError` across cycle-safe SDK `cause` chains. Debug dumps: `CODELIA_DEBUG=provider-log` + `CODELIA_DEBUG_DIR`.

## Non-Obvious Provider Footguns

- **OpenAI / Codex (`openai/`)**: `store=false`, aggregated `instructions`, `sessionKey` -> `prompt_cache_key` + `session_id` header, strip `parsed_arguments`/`parsed` on replay. `ResponsesWS`: wait for `OPEN` before `response.create`; use `previous_response_id` on strict append only (recreate on compaction); reject immediately on `AbortSignal` and watch native `ws.socket` `close`; Close `1009` falls back to HTTP in `auto` (TTL latch) or fails non-retryably in `on`. Codex HTTP backend uses raw `responses.create({ stream: true })` + `response-accumulator.ts` (`response.metadata` is not output/TPS; `codex-metadata.ts` never auto-switches models/auth).
- **Anthropic (`anthropic/`)**: `messages.stream()` + `finalMessage()`, 20m SDK timeout, coalesce consecutive `tool_use` turns before orphan filtering. `thinking.ts` binds raw signed/empty/redacted thinking to canonical prefix fingerprints (omits stale reasoning if prefix changed; never silently downgrades forced tool choice or switches models/auth); `stop_reason=refusal` discards partial content.
- **Google (`google/`)**: Interactions API with `store=false`; replay raw `function_call` only if its ID remains in canonical `assistant.tool_calls`; require `interaction.completed` and all `step.stop` events; omit unset `thinking_level`.
- **Named Responses (`responses/`) & DeepSeek (`deepseek/`)**: Stateless full-history HTTP (`store=false`, SDK retries=0, no replay after stream start); check vision before HTTP; DeepSeek rejects Pro images, hosted tools, and forced named tool choice in thinking mode locally.
- **Moonshot (`moonshot/`)**: Replay `reasoning_content` (never send K2.x `thinking` param); inline base64 or `ms://` only; defer tool-result images to one multimodal user turn; treat quota/TPD, unknown 429, and post-buffer `delivery=buffered` as non-retryable.
- **Z.ai (`zai/`)**: Keep raw chunks out of `provider_meta`; send `reasoning_effort` only for supporting models (others send `thinking: { type: "enabled" }`).
- **xAI (`xai/`)**: `store=false`, PNG/JPEG only, `web_search` max 5 `allowed_domains` (omit `search_context_size`/`user_location`), `x_search` max 20 handles (strip `@`, allow/exclude mutually exclusive, replay `x_search_call`), preserve `provider_meta.citations`.
- **OpenRouter (`openrouter/`)**: Keep image-bearing tool outputs inside `function_call_output.output` content array (never stringify or synthesize a user turn).
