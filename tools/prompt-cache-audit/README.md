# Cross-Provider Prompt Cache Audit Harness

Repeatable Terminal-Bench style audit runner for checking multi-turn `thinking`/`reasoning`, `tool_call` replay, prefix stability, cache-chain continuity, and real prompt-cache hits across all 8 built-in Codelia providers inside an isolated Docker container with `--sandbox-mode full-access`.

## Default Curated Model Matrix (`config/providers.json`)

| Target | Provider | Model | Reasoning | Replay Policy |
| --- | --- | --- | --- | --- |
| `openai` | `openai` | `gpt-6.1-terra` | `medium` | `preserve` |
| `anthropic` | `anthropic` | `claude-haiku-5-5` | `medium` | `preserve` |
| `anthropic-legacy` (opt-in) | `anthropic` | `claude-haiku-4-5` | `medium` | `strip` |
| `google` | `google` | `gemini-4-hydrogen` | `medium` | `preserve` |
| `deepseek` | `deepseek` | `deepseek-flash` | `medium` | `preserve` |
| `moonshot` | `moonshot` | `kimi-k3.1-pro` | `medium` | `preserve` |
| `zai` | `zai` | `glm-5.3` | `medium` | `strip` |
| `xai` | `xai` | `grok-4.7` | `medium` | `preserve` |
| `openrouter` | `openrouter` | `openai/gpt-6-luna` | `medium` | `strip` |

## Built-In Scenarios (`--scenario <id>`)

- `mini-bugfix` (default): Read → `bun test` → edit `src/ledger.ts` → `bun test` → follow-up summary in the same runtime session.
- `thinking-parallel`: Explicitly prompts parallel 3-file reads + deeper edge-case analysis before editing to exercise thinking and parallel tool replay.
- `resume-same`: Runs Turn 1, restarts `@codelia/runtime` in the same workdir via `session.open`, and runs Turn 2 to verify cross-process replay and cache continuity.
- `resume-cwd-diff`: Runs Turn 1, restarts `@codelia/runtime` in a different workdir via `session.open`, and runs Turn 2 (exposes resume-diff system-reminder prefix impact).

## What Each Audit Run Exercises

For each selected provider, `scripts/run-audit.mjs`:

1. Copies the compact `fixtures/mini-bugfix/` TypeScript project (~45 lines) into a fresh isolated temp workdir and isolated XDG config/state dir.
2. Starts `@codelia/runtime` with `cwd: workdir`, `--sandbox-mode full-access`, and `CODELIA_DEBUG=provider-log` (under `full-access`, non-denied shell commands and tools execute without interactive approval, and unexpected UI prompts fail closed).
   - **Credential isolation**: `run-docker.sh` forwards only the selected target's API key / base URL env vars into the container (and zero keys for `--verify-only`). Inside the runner, `buildTargetRuntimeEnv` strips all unrelated provider API keys, base URLs, and `CODELIA_SANDBOX_ROOT` before spawning each runtime process; `buildVerifierEnv` strips all provider API keys before running `bun test`.
3. **Turn 1 + Independent Verifier**: Runs the scenario Turn 1 prompt, verifies `src/ledger.test.ts` is unmodified, and runs `bun test` directly with all provider API keys stripped.
4. **Turn 2**: Sends the follow-up prompt in the same session or in a fresh runtime process via `session.open` (`--resume-process` / `resume-*` scenarios).
5. **Automatic Cache Analysis**: Runs `scripts/analyze-cache.mjs` with the target's `replay_policy` and `expect_reasoning` settings on `provider-log/` and writes `audit-report.json` + `audit-report.md` per provider, plus batch `summary.json` + `summary.md`.

## Usage

### 1. Dry-run matrix & key check ($0, no Docker)

```bash
bun run cache:audit --dry-run
```

### 2. Run inside Docker (`full-access`, auto-rebuilds image)

```bash
# Single provider (quick smoke)
bun run cache:audit openai

# Multiple providers with full preset (thinking-parallel + resume-process + OpenAI WS on)
bun run cache:audit openai anthropic google --full

# All configured providers
bun run cache:audit all
```

With Infisical-injected development secrets:

```bash
infisical run --env=dev -- bun run cache:audit openai anthropic google --full
```

Pass `--no-build` to reuse the already-built Docker image without checking build layers, or override models/reasoning/scenarios as needed:

```bash
infisical run --env=dev -- bun run cache:audit openai anthropic anthropic-legacy \
  --model openai=gpt-6.2-sol \
  --reasoning anthropic=high
```

### 3. Analyze any existing `CODELIA_DEBUG=provider-log` dump directory ($0)

```bash
bun run cache:analyze path/to/provider-log-dir
```

## Verdicts & Axes

Each provider report classifies three orthogonal axes (`axes: { prefix, replay, cache }`) and derives a top-level verdict. Both `analyze-cache.mjs` and `run-audit.mjs` exit non-zero for any verdict other than `PASS`:

- `PASS`: 100% stable prefix across turns, output-to-input replay intact, reasoning exercised when required, all requests have paired responses, and turn 2+ cache chain holds.
- `INCOMPLETE_LOGS`: One or more request dumps had no paired response dump (crash, timeout, or truncated capture).
- `CLIENT_PREFIX_DRIFT`: Earlier system/tools/config/messages prefix mutated, or provider `prompt_cache_key` contract (`required` on OpenAI/xAI/OpenRouter, `forbidden` on DeepSeek) was violated.
- `REPLAY_MISMATCH`: Emitted tool call(s) (id/name/canonicalized args/multiplicity), relative event order, tool result(s), assistant output text, or OpenAI WebSocket `previous_response_id` parent/delta chain failed verification.
- `REPLAY_DROPPED`: Reasoning/thinking replay violated the active `replay_policy` (`preserve`: omitted/altered; `strip`: unexpectedly replayed).
- `REPLAY_UNEXERCISED`: `expect_reasoning` was required for a `preserve`-policy target, but 0 reasoning/thinking items were emitted across the run.
- `SINGLE_TURN`: Only 1 request recorded; at least 2 turns are required to measure caching.
- `CACHE_STATS_UNREPORTED`: Prefix and replay were intact, but responses omitted cached-token usage fields (`axes.cache === "UNKNOWN"`).
- `PROVIDER_CACHE_MISS`: Client prefix and replay stayed 100% stable and cache stats were reported, yet `cache_read_tokens` remained 0 on all turn 2+ requests.
- `CACHE_CHAIN_BREAK`: Overall cache hits occurred, but a mid-run turn unexpectedly dropped below the prior turn's cached baseline (e.g., Anthropic `cache_read < prev_read + prev_write` or Google `cache_read` drop).
