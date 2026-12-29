# Model Reasoning Mapping Spec

Status: `Implemented`

## 1. Goal

- Keep one user-facing reasoning control: `model.reasoning`.
- Absorb provider/model differences in runtime mapping.
- Keep UI simple while allowing provider-native tuning internally.

## 2. User-facing contract

- `model.reasoning` is the only reasoning knob.
- Allowed values: `low | medium | high | xhigh | max`.
- No reasoning off toggle in this phase.
- No user-facing `thinking.budget_tokens` field.
- No user-facing per-model parameter map for reasoning.

## 3. Runtime mapping

### 3.1 Common flow

1. Read `model.provider`, `model.name`, `model.reasoning`.
2. Validate reasoning value (`low|medium|high|xhigh|max`).
3. Resolve provider/model capability.
4. Apply provider-specific mapping.
5. If unsupported, fallback to nearest-lower supported level.
6. Emit both `requested` and `applied` levels in diagnostics metadata.

### 3.2 OpenAI and OpenRouter

- Map canonical level directly to `request.reasoning.effort`.
- Capability-gate `xhigh` and `max` by model and fallback to the nearest lower supported level.
- GPT-6 Astra, Sol, and Luna and the GPT-5.6 family send `max` directly; older Responses models fall back from `max` to `xhigh` or `high` according to their capability profile.

#### GPT-6.3 Astra

Select `gpt-6.3-astra` explicitly under OpenAI. Both API-key and Codex OAuth
use the existing streaming Responses adapter for text, images and function
calls. All five fixed efforts pass through directly. Codelia defaults to
`medium` when unset. Fast sends `service_tier: "priority"` on the selected
route. Explicit Ultrafast fails during model selection.

The API model supports structured outputs and has a 1,050,000-token context
window, 922,000 maximum input and 128,000 maximum output. API long-context
pricing applies to the entire request above 272,000 input tokens. Codelia
uses its existing GPT-6 input budget of 270,000 for context management on
both routes. Compaction uses this budget. API pricing uses actual input tokens. [OpenAI model specification](https://developers.openai.com/api/docs/models/gpt-6.3-astra).

The Codex 0.177.3 catalog lists a 272,000 default context window, an 872,000
maximum window and the priority tier. It also advertises Responses Lite.
Codelia registers the base ID on its existing Codex Responses endpoint.
Account entitlement and live endpoint compatibility require a live request.
Both routes use the
reported input, cached input, output and reasoning usage. Reasoning tokens
are included in the output total used for generation speed.
[Tagged Codex catalog](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/models-manager/models.json).

### 3.3 Google model-specific mapping

- Preserve explicit `low|medium|high` as `thinking_level` for all registered Google models.
- Hydrogen, Neon, and Helium accept native `xhigh`. Canonical `max` maps to `xhigh`. Helium also supports native `minimal` in the Gemini API, which is not exposed in Codelia's canonical `model.reasoning` enum (`low|medium|high|xhigh|max`).
- Carbon and Argon map `xhigh|max` to `high` with fallback logging.
- Unset reasoning omits the API field so model defaults remain effective (Carbon and Argon `medium`, Hydrogen, Neon, and Helium `high`).

### 3.4 Anthropic model-specific mapping

Anthropic is handled by a model capability table keyed by model id.

Each entry must define:

- `supportedLevels`: subset of `low|medium|high|xhigh|max`
- `budgetPresetByLevel`: mapping from level to an internal preset id
- optional provider `output_config.effort` mapping for models that expose native effort levels
- optional model-specific overrides

Runtime maps preset ids to `thinking.budget_tokens` for manual-thinking models. Adaptive-thinking models use `thinking: { type: "adaptive" }` and their native `output_config.effort` values.

### 3.5 Required Anthropic table coverage

The Anthropic table must include all ids from `packages/core/src/models/anthropic.ts`:

- `claude-fable-5-1`
- `claude-fable-5-2`
- `claude-fable-5`
- `claude-opus-5-6`
- `claude-opus-5-5`
- `claude-opus-5`
- `claude-opus-4-8`
- `claude-opus-4-7`
- `claude-opus-4-6`
- `claude-opus-4-5`
- `claude-opus-4-5-20251201`
- `claude-sonnet-5-6`
- `claude-sonnet-5-5`
- `claude-sonnet-5`
- `claude-sonnet-4-6`
- `claude-sonnet-4-5`
- `claude-sonnet-4-5-20250929`
- `claude-haiku-5-5`
- `claude-haiku-4-5`
- `claude-haiku-4-5-20250929`

Default behavior for unknown Anthropic ids:

- use conservative support (`low|medium|high`)
- treat `xhigh` and `max` as unsupported and fallback to `high`
- log missing explicit model entry

## 4. Budget preset policy (internal only)

- Presets are runtime-owned (not config-owned).
- Preset names are stable; token counts can be tuned without config migration.
- Example preset classes:
  - `reasoning_low`
  - `reasoning_medium`
  - `reasoning_high`
  - `reasoning_xhigh`

Anthropic model entries select preset ids per level. This is where model-by-model tuning happens.
Adaptive-thinking models with native support keep provider `xhigh` and `max` distinct. Claude Opus 4.5 uses manual extended thinking, so canonical `max` falls back to `xhigh` and does not emit `output_config.effort`.
Claude Fable 5 supports all five effort levels and uses adaptive thinking for every request; Codelia sends the selected native effort and never falls it back.
Claude Fable 5.2 / 5.1, Opus 5.6 / 5.5, Sonnet 5.6 / 5.5 / 5, and Haiku 5.5 also support all five levels with native adaptive thinking in Codelia.

## 5. TUI behavior

- Status area shows current reasoning with model:
  - `model: anthropic/claude-sonnet-4-5 [high]`
- `/model` picker flow:
  1. provider
  2. model
  3. reasoning (`low|medium|high|xhigh|max`)

## 6. Non-goals

- Adding reasoning off toggle.
- Exposing raw provider-specific reasoning fields in baseline UI.
- Blocking runs when requested level is unsupported (fallback is preferred).


## 7. Explicit speed selection (implemented 2026-10-24)

`model.fast` accepts `false | true | "ultrafast"`. Booleans retain their existing
meaning: false disables acceleration; true selects OpenAI priority or supported
Anthropic fast mode. Explicit Ultrafast sends OpenAI `service_tier: "ultrafast"`
for `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra`, and `gpt-6.1-sol`. The
runtime uses the active API-key or Codex OAuth route. Invalid provider/model
combinations and missing credentials fail before selection. The adapter
extends the SDK service-tier type at the request boundary.

As of 2026-11-17, personal Codex subscriptions include GPT-6.2 Sol Ultrafast
on Pro $200 and $500, and GPT-6.2 Astra Ultrafast on Pro $500. OpenAI determines
eligibility for the active account and workspace. Codelia sends the requested
tier on the existing route and surfaces provider errors.
[OpenAI's announcement](https://openai.com/index/introducing-gpt-6-2-astra-sol/)
and [Codex request construction](https://github.com/openai/codex/blob/d32063f96c2dff1dc96af839b3952abb6acfeda4/codex-rs/core/src/client.rs#L1278-L1306).

TUI `/fast ultrafast` requires `supports_model_ultrafast`; `/fast on|off|toggle`
retains boolean behavior and toggle disables an active Ultrafast selection.
Config writes, session overrides/resume and child bootstrap preserve the exact
selection. A switch away from a supported model requires disabling Ultrafast
explicitly first. Existing default models are unchanged.
When selecting a Google model, an inherited boolean Fast setting from the prior
provider is saved as `false`, matching the TUI's `fast:off` status. Explicit
Google Fast requests fail before selection writes. Previously saved Google
configurations with `fast: true` run with Fast off; Ultrafast still fails.

The public API applies separate Ultrafast rate limits and pricing. The
runtime factory tests cover the request field and Codex OAuth routing with
mocked responses. Live Codelia OAuth entitlement and performance are unverified.
[Official Ultrafast guide](https://developers.openai.com/api/docs/guides/ultrafast-mode).

### 7.1 Current native reasoning additions

- Grok 4.7: low/medium/high/xhigh; max falls back to xhigh. Grok 4.5 remains
  low/medium/high with xhigh/max falling back to high.
- Kimi K3.2 Flash passes all five levels through unchanged. When no level is
  configured or inherited, the runtime uses the API default `max`.
- Kimi K3.1 Pro/Highspeed and GLM-5.3: low/high/max; medium falls back to low and
  xhigh to high. Kimi K3 remains max-only; GLM-5.2 keeps its prior mapping.
