# Moonshot Native Provider Spec

Status: Implemented
Updated 2026-12-29

## Goal

Provide native Moonshot API access for the Kimi K3 family without routing through
OpenRouter. Core owns the Chat Completions adapter; runtime owns auth, config,
model selection, onboarding, and static model listing.

## Provider contract

- Provider id: `moonshot`
- Default model: `kimi-k3`
- Base URL: `https://api.moonshot.ai/v1`
- Endpoint: `POST /chat/completions`
- Auth: `Authorization: Bearer <MOONSHOT_API_KEY>`
- Context window: 1,048,576 tokens
- Maximum `max_completion_tokens`: 1,048,576 (server default: 131,072)
- All K3 models always think. Send top-level `reasoning_effort` and omit `thinking`.
- Streaming requests set `stream_options.include_usage=true`. Read the final
  usage chunk even when `choices` is empty. Cache reads can appear in
  `usage.cached_tokens` or `usage.prompt_tokens_details.cached_tokens`.
- Vision input supports `png`, `jpeg`, `webp`, and `gif` images supplied as
  base64 `data:image/...` URLs or existing `ms://<file-id>` references. Public
  HTTP(S) image URLs are not supported.

## Model selection and reasoning

Select `kimi-k3.2-flash` explicitly in `/model moonshot` or set
`model.provider=moonshot` and `model.name=kimi-k3.2-flash`. All four IDs
have static 1,048,576-token context, input and maximum output limits.
The API reduces the completion budget to fit the remaining context.

| Model | Efforts sent by Codelia | Mapping |
| --- | --- | --- |
| `kimi-k3.2-flash` | low, medium, high, xhigh, max | Preserve configured or inherited effort. Default to max when unset. |
| `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed` | low, high, max | Map medium to low and xhigh to high. |
| `kimi-k3` (default) | max | Keep Codelia’s existing max-only behavior. |

When a call overrides an older model with Flash, the adapter uses the original
requested level or the Flash default. Subsequent calls retain the configured
model and its usual reasoning mapping.

For Flash, the adapter accepts `response_format` (including `json_schema`)
and optional `max_completion_tokens`. It rejects values above 1,048,576 locally
and leaves the default to the API. It omits fixed fields `temperature` (1),
`top_p` (0.95), `n` (1), and both presence and frequency penalties (0).

Flash usage includes cache writes from `prompt_tokens_details.cache_write_tokens`
and reasoning from `completion_tokens_details.reasoning_tokens` when reported.
These are subsets of the input and output totals respectively. The first
nonempty reasoning delta marks reasoning activity. Generation timing ends at
`finish_reason` so waiting for usage does not affect tokens per second.

## Core behavior

`packages/core/src/llm/moonshot/` implements `ChatMoonshot` with the OpenAI SDK
pointed at Moonshot's Chat Completions API. It:

- streams by default;
- maps shared function tools and `tool_choice`;
- preserves user image parts as a real multimodal array (never a serialized
  JSON string), accepts supported base64 and `ms://` image references, and
  rejects public/malformed image URLs before network I/O;
- converts image-bearing tool results into normal tool result messages followed
  by one deferred multimodal user message after all consecutive tool results,
  so `view_image` output reaches Kimi K3 without breaking tool-call ordering;
- accumulates reasoning, content, tool calls, and usage;
- normalizes cache hits to `input_cached_tokens`;
- emits compact Moonshot tool-call metadata;
- applies a two-hour client timeout by default, matching Moonshot's documented
  gateway timeout;
- supports `CODELIA_DEBUG=provider-log` (and optional `CODELIA_DEBUG_DIR`) diagnostics without logging API keys.

Retry/error handling is implemented on the common Core boundary (`maxRetries: 0`,
`classifyMoonshotFailure`, and `delivery="buffered"` non-retryable guards after
partial SSE buffering). The classifier distinguishes `engine_overloaded_error`,
`exceeded_current_quota_error`, and the concurrency/RPM/TPM/TPD forms of
`rate_limit_reached_error` (stopping immediately on TPD as `hard_quota`), and unknown
429 variants fail conservatively (non-retryable). See
[`dev-docs/specs/providers/retry-and-failures.md`](./retry-and-failures.md).

Moonshot requires the complete assistant response in later turns. Codelia keeps
reasoning as a separate `ReasoningMessage` for events/history, then
`toMoonshotMessages()` reattaches Moonshot-owned `reasoning_content` to the
immediately following assistant message. Reasoning from other providers is not
replayed into Moonshot requests.

## Runtime behavior

- `model.provider=moonshot`
- `MOONSHOT_API_KEY` or saved api-key auth
- optional `MOONSHOT_BASE_URL`
- `/model moonshot` and onboarding provider selection
- static model listing and token limits when models.dev has no Moonshot entry
- provider metadata records requested and applied effort and any fallback
- `search.mode=auto` uses the local search tool; Moonshot Formula/web-search is
  not exposed as a hosted tool
- TUI `Alt+V` clipboard images arrive as inline PNG data URLs (up to three
  images per turn, 5 MiB each); `view_image` supports png/jpeg/webp/gif and
  defaults to a 5 MiB file limit

Moonshot documents a 100 MB request-body ceiling and recommends image
resolution at or below 4096x2160. Codelia's TUI/view-image defaults stay well
below the body ceiling, but the adapter does not rescale images automatically.

## Deferred

- authenticated dynamic `/models` fetching
- Formula official tools and hosted web search
- video upload/File API support
- opt-in live integration tests

## Official references

- [Model list](https://platform.kimi.ai/docs/models)
- [K3.2 Flash quickstart](https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart)
- [K3.1 Pro quickstart](https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart)
- [Pricing and context limits](https://platform.kimi.ai/docs/pricing/chat)
- [Structured output](https://platform.kimi.ai/docs/guide/response_format)
- `https://platform.kimi.ai/docs/guide/kimi-k3-quickstart`
- `https://platform.kimi.ai/docs/api/chat`
- `https://platform.kimi.ai/docs/api/list-models`
- `https://platform.kimi.ai/docs/guide/use-kimi-vision-model`
