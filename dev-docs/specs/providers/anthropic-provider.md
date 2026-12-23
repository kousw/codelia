# Anthropic / Claude provider

The native Messages adapter supports explicit model selection. The Claude API
contract for Opus and Sonnet 5.6 was checked on 2026-12-21. Live access and
paid calls are unverified.

## Opus and Sonnet 5.6

- Select `claude-opus-5-6` or `claude-sonnet-5-6` under `anthropic`. Both support
  image input and tools, a 1,000,000-token context and up to 128,000 output
  tokens. The provider default remains `claude-sonnet-4-5`.
- Both require adaptive thinking. The runtime defaults to `medium` and sends
  the selected native effort (`low|medium|high|xhigh|max`). The adapter rejects
  disabled or manual thinking, sampling parameters, assistant prefill and
  required or named tool choice before transport. Use auto or omit tools.
- Neither ID enables Fast on the direct Claude API. Opus 5.6 Fast is limited
  to Claude Models on Google Cloud. Codelia does not change providers,
  credentials or billing routes to obtain it.
- **Opus 5.6 requires 30-day data retention** unless the organization is
  eligible for zero data retention on that model. The Claude API can reject
  ineligible requests with HTTP 400. Codelia does not change retention settings.
- Summarized thinking arrives in deltas after each reasoning block finishes.
  Empty deltas and signatures do not count as output. Generation timing starts with the
  first nonempty summary, text or tool input delta and ends at message stop.
  The SDK final message supplies canonical blocks and usage.
- A stream or final message reporting `schema_enforcement_failed` is a terminal
  failure even on HTTP 200. Discard the entire completion, including earlier
  tool calls. Provisional deltas may already have appeared. Never add them to
  history or automatically replay the request.

## Earlier models

- `claude-sonnet-5-5` and `claude-haiku-5-5` are selectable static entries:
  1,000,000 context/input and 128,000 maximum output tokens.
- Both use adaptive thinking and native `low|medium|high|xhigh|max` effort.
  Codelia keeps its existing medium reasoning default and Sonnet 4.5 provider
  default. Neither new entry enables Fast or Ultrafast.
- The adapter defaults adaptive thinking to `display: summarized` so progress
  carried in thinking blocks remains visible. An explicit display setting wins.
- Legacy thinking budgets, sampling parameters, Fast, and assistant prefill are
  rejected locally with safe provider validation failures for these two models.
  Sonnet also rejects disabled thinking and required/named tool choice; Haiku
  retains disabled thinking and forced tool selection. Unsupported selection
  never silently becomes auto or another model.
- Normal requests retain official-SDK streaming, terminal-message restoration,
  cancellation, prompt caching and the common refusal/failure handling.
- `claude-fable-5-2` has the same 1M context/input, 128K output and five native
  adaptive effort levels, plus Claude API Fast mode. Its API default effort is
  high; Codelia's existing runtime default remains medium. Reject legacy or
  disabled thinking, forced tool choice, sampling parameters and prefill locally.
  It defaults to summarized thinking and uses the same prefix-bound replay.
  Anthropic requires 30-day retention and does not allow zero data retention
  unless Anthropic expressly authorizes it;
  API/account availability and Fast execution remain unverified by live calls.

## Thinking replay for Opus/Sonnet 5.6, Sonnet/Haiku 5.5 and Fable 5.2

`packages/core/src/llm/anthropic/thinking.ts` owns conservative prefix checking.

- Preserve signed thinking (including empty text), redacted thinking, text
  metadata/citations and tool blocks in their original order. Contiguous
  canonical assistant/reasoning items become one Messages assistant turn.
  Hosted search use/result blocks also retain their native block shapes.
- Store a local SHA-256 prefix fingerprint alongside each raw thinking block;
  it covers serialized system, tools, message roles and all preceding blocks.
  Sorted object keys tolerate JSON persistence without treating reordered keys
  as edits. Local fingerprints are removed before transport.
- Reuse only blocks whose fingerprint matches the current serialized prefix.
  System/tool changes, shortened tool output, edited content, orphan cleanup,
  compaction or missing earlier thinking invalidate affected later reasoning.
  Invalid or legacy unbound thinking is omitted from that request; text and
  tool history remain available, and newly generated thinking can be reused.
- Fingerprints live in durable history, so resume needs no adapter process state.
  Outbound filtering does not rewrite stored response content or signatures.
  The server still owns account/model readability and signature validation.
- This is scoped to these five models. Older-model serialization keeps its
  existing behavior. It does not enable server `drop_block`, automatic request
  replay, cross-account rebinding or a model fallback.
- Keep valid blocks across explicit model switches. The API can read Sonnet
  5.6 thinking on Opus 5.6 and drops Opus 5.6 thinking on Sonnet 5.6.
  Opus 5.6 can also read Fable 5.2 thinking. Both 5.6 models bind thinking
  to the producing account or a linked one. A local match cannot establish
  server readability.

## Verification

Mocked SDK streams and runtime-factory requests cover these model IDs, native
adaptive efforts, caps, exact signed tool-turn replay after JSON resume, prefix
edits, compaction, fresh reasoning recovery, schema failures, runtime usage
and timing, local validation failures, Fable Fast and Haiku forced tools.
Existing serializer, refusal and cancellation coverage remains active.
No live API acceptance or quality/cost evaluation is implied.

## Primary sources

- [Claude API release notes](https://platform.claude.com/docs/en/release-notes/overview)
- [Models overview](https://platform.claude.com/docs/en/models/overview)
- [Opus 5.6 migration](https://platform.claude.com/docs/en/models/opus-5-6/migration-guide)
- [Sonnet 5.6 migration](https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide)
- [Fast availability](https://platform.claude.com/docs/en/build-with-claude/fast-mode#feature-availability)
- [Stop reasons](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons)
- [Fable 5.2 overview](https://platform.claude.com/docs/en/models/fable-5-2/overview)
- [Fable 5.2 changes](https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2)
- [Sonnet 5.5 overview](https://platform.claude.com/docs/en/models/sonnet-5-5/overview)
- [Sonnet migration](https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide)
- [Haiku 5.5 overview](https://platform.claude.com/docs/en/models/haiku-5-5/overview)
- [Haiku migration](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide)
- [Preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking)
