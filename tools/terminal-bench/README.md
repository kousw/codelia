# Terminal-Bench Helpers (Codelia)

This directory contains benchmark-only helpers for Terminal-Bench style unattended runs.

Important boundaries:

- `codelia -p/--prompt` is a **standard product feature**.
- Scripts in `tools/terminal-bench/` are **benchmark orchestration glue**.
- `tools/terminal-bench/docker/` is for **Codelia-only smoke/artifact runs** (no official score).
- **Official Terminal-Bench scoring is done by Harbor** (`harbor run ...`) using Harbor's own docker environment flow.

## What this provides

- Non-interactive benchmark runner script.
- Artifact layout generation under `tmp/terminal-bench/<timestamp>/`.
- Best-effort ATIF conversion from Codelia session JSONL logs.
- Optional Docker-based execution path.

## Prerequisites

- Docker daemon running.
- Provider API key configured (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
  `OPENROUTER_API_KEY`, `GOOGLE_API_KEY` / `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`,
  `MOONSHOT_API_KEY`, `ZAI_API_KEY`, or `XAI_API_KEY`).
- Dependencies installed (`bun install`).

## Local run (host)

```bash
tools/terminal-bench/scripts/run-local.sh \
  --prompt "Read README.md with the read tool and summarize the project" \
  --sandbox-mode workspace-write \
  --dataset terminal-bench/terminal-bench@4.1.0 \
  --task-id sample-task-1
```

## Docker run (Codelia-only smoke/artifact run; not official scoring)

This path runs Codelia directly and writes local artifacts. It is useful for
startup checks, built-in file reads and trajectory debugging. The local and Docker
smoke runners have no approval UI: in confined modes (`readonly` /
`workspace-write`), operations that require confirmation are denied. With
`--sandbox-mode full-access`, Codelia disables OS isolation and runs non-denied
shell commands, built-in tools, and MCP/client tools without confirmation
(explicit `permissions.deny` rules and hard gates still apply).
The Compose service mounts the working copy and host Docker socket. For
official scoring, use the managed Harbor trial below.

```bash
tools/terminal-bench/scripts/run-docker.sh \
  --prompt "Read README.md with the read tool and summarize the project" \
  --sandbox-mode full-access \
  --dataset terminal-bench/terminal-bench@4.1.0 \
  --task-id sample-task-1
```

### Docker run with OpenAI OAuth credentials (Codelia-only run)

If your target model requires OpenAI OAuth credentials, mount a dedicated
writable credentials directory containing `auth.json` (instead of bind-mounting
a single `auth.json` file or the entire `~/.codelia` directory, because
`AuthStore` persists refreshes via atomic sibling-file rename and uses a
directory-local lockfile, which fails with `EBUSY` on single-file Linux bind
mounts):

```bash
docker compose -f tools/terminal-bench/docker-compose.yml run --rm \
  -v "$HOME/.codelia/credentials:/root/.codelia/credentials:rw" \
  terminal-bench \
  --prompt "Read README.md with the read tool and summarize the project" \
  --sandbox-mode full-access \
  --dataset terminal-bench/terminal-bench@4.1.0 \
  --task-id sample-task-1 \
  --model-provider openai \
  --model-name gpt-5.5
```

Notes:

- `:rw` on the directory is recommended so atomic token refreshes and `.auth-store-lock.sqlite` work cleanly; copy credentials into an isolated directory if you do not want benchmark runs sharing host credential state.
- `:ro` may fail when token refresh is required.

## Scoring (Harbor, official)

`run-local.sh` / `run-docker.sh` produce Codelia run artifacts, but they do not
compute official Terminal-Bench scores.

Terminal-Bench 4.1 (`terminal-bench/terminal-bench@4.1.0`, 66 tasks with
hardened RewardKit verifiers) is distributed via Harbor Hub. Several tasks
require GPU access, so full runs typically use Modal (`uv tool install 'harbor[modal]'`,
`-e modal`), while local CPU-only smoke/subset runs can use `-e docker`.

For submission/leaderboard-style scoring, use Harbor (`harbor run ...`) with the
custom Codelia agent import (do not pass `--official-config` for pinned
`4.1.0`, as Harbor Hub revision 5 does not publish an official config file):

```bash
PYTHONPATH=. harbor run --debug \
  -o tmp/terminal-bench/jobs \
  -d terminal-bench/terminal-bench@4.1.0 \
  -e modal \
  -n 4 \
  -k 5 \
  --agent tools.terminal_bench_python_adapter.codelia_agent:CodeliaInstalledAgent \
  --model openai/gpt-5.5 \
  --ak sandbox_mode=full-access \
  --ak auth_file=$PWD/tmp/tb-auth/codelia/credentials/auth.json
```

For local Docker runs (omit `-e modal` or pass `-e docker`):

```bash
PYTHONPATH=. harbor run --debug \
  -o tmp/terminal-bench/jobs \
  -d terminal-bench/terminal-bench@4.1.0 \
  -e docker \
  -n 4 \
  -k 5 \
  --agent tools.terminal_bench_python_adapter.codelia_agent:CodeliaInstalledAgent \
  --model openai/gpt-5.5 \
  --ak sandbox_mode=full-access \
  --ak auth_file=$PWD/tmp/tb-auth/codelia/credentials/auth.json
```

Pass reasoning / websocket experimental overrides to the Harbor adapter (optional):

```bash
PYTHONPATH=. harbor run --debug \
  -o tmp/terminal-bench/jobs \
  -d terminal-bench/terminal-bench@4.1.0 \
  -e modal \
  -n 4 \
  -k 5 \
  --agent tools.terminal_bench_python_adapter.codelia_agent:CodeliaInstalledAgent \
  --model openai/gpt-5.5 \
  --ak sandbox_mode=full-access \
  --ak auth_file=$PWD/tmp/tb-auth/codelia/credentials/auth.json \
  --ak reasoning=high \
  --ak experimental_openai_websocket_mode=on
```

Pin Codelia npm version explicitly (optional):

```bash
PYTHONPATH=. harbor run --debug \
  -o tmp/terminal-bench/jobs \
  -d terminal-bench/terminal-bench@4.1.0 \
  -e modal \
  -n 4 \
  -k 5 \
  --agent tools.terminal_bench_python_adapter.codelia_agent:CodeliaInstalledAgent \
  --model openai/gpt-5.5 \
  --ak sandbox_mode=full-access \
  --ak auth_file=$PWD/tmp/tb-auth/codelia/credentials/auth.json \
  --ak codelia_npm_version=0.1.22
```

Override the shared system prompt for a Harbor run (optional):

```bash
PYTHONPATH=. harbor run --debug \
  -o tmp/terminal-bench/jobs \
  -d terminal-bench/terminal-bench@4.1.0 \
  -e modal \
  -n 4 \
  -k 5 \
  --agent tools.terminal_bench_python_adapter.codelia_agent:CodeliaInstalledAgent \
  --model openai/gpt-5.5 \
  --ak sandbox_mode=full-access \
  --ak auth_file=$PWD/tmp/tb-auth/codelia/credentials/auth.json \
  --ak system_prompt_file=$PWD/tmp/prompts/bench-system.md
```

### Authentication notes (API keys / Infisical vs macOS Keychain OAuth)

- **API key env vars / Infisical (recommended)**: Export `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GOOGLE_API_KEY` / `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `MOONSHOT_API_KEY`, `ZAI_API_KEY`, or `XAI_API_KEY` (or wrap `harbor run` with `infisical run --env=dev -- harbor run ...`) and omit `--ak auth_file=...`. When `--model <provider>/<name>` specifies a built-in provider, the Harbor adapter forwards only that provider's API key env var(s) into the trial container so unrelated keys injected by Infisical are not exposed inside the container. This also avoids OAuth refresh token races across concurrent trials (`-n 4`) and works regardless of host Keychain settings.
- **macOS Keychain OAuth**: On macOS with Keychain active (the default), `~/.codelia/credentials/auth.json` is removed after migration into macOS Keychain (`codelia.auth`), so passing `--ak auth_file=$HOME/.codelia/credentials/auth.json` will fail. To run benchmarks with OAuth, create an isolated file-backed profile once and pass its `auth.json`:

```bash
CODELIA_LAYOUT=xdg XDG_CONFIG_HOME="$PWD/tmp/tb-auth" CODELIA_AUTH_STORAGE=file codelia
# Login once, then pass --ak auth_file=$PWD/tmp/tb-auth/codelia/credentials/auth.json
```

Notes:

- Harbor is the source of truth for benchmark score/leaderboard outputs.
- Legacy datasets (`terminal-bench@2.0`, `terminal-bench/terminal-bench-2-1`, `terminal-bench/terminal-bench@4.0.0`) remain supported via `-d <dataset>`; helper scripts and the viewer keep distinct dataset versions separate.
- The custom Harbor adapter is in `tools/terminal_bench_python_adapter/`.
- By default, the adapter installs `@codelia/cli@latest` into a shared `/opt/codelia-nvm` toolchain symlinked under `/usr/local/bin` so both root and non-root `[agent] user` containers can execute `codelia`.
- `auth.json` is uploaded only when `--ak auth_file=...` is explicitly provided (and fails fast if missing), into the agent user's `~/.codelia/credentials/auth.json` with `CODELIA_AUTH_STORAGE=file`.
- By default, the Harbor adapter uploads `tools/terminal_bench_python_adapter/system_terminal_bench.md` and sets `CODELIA_SYSTEM_PROMPT_PATH` inside the container.
- `--ak system_prompt_file=...` overrides that default with a different prompt file.
- The adapter declares ATIF support and writes Harbor's expected `/logs/agent/trajectory.json` through `CODELIA_ATIF_OUT`.
- Optional Harbor adapter args:
  - `--ak system_prompt_file=<path>`
  - `--ak reasoning=<low|medium|high|xhigh|max>`
  - `--ak experimental_openai_websocket_mode=<off|auto|on>` (OpenAI model only)
  - `--ak codelia_npm_package_files=<path>[,<path>...]` to upload and install local npm package tarballs for pre-publish validation
- When Harbor job config has `debug=true` (for example, `harbor run --debug`), the adapter enables `CODELIA_PROMPT_PROGRESS_STDERR=1` and prefixes `/logs/agent/codelia-output.log` lines with UTC timestamps.
- Set `--ak codelia_npm_version=<version>` for reproducible/pinned runs.
- Use `-k 5` for submission-oriented runs (minimum attempts requirement).
- Use `-o tmp/terminal-bench/jobs` (or another fixed path) to keep job outputs organized for packaging/submission.
- Any additional Harbor flags can be passed after `--` unchanged.

### Re-run only failed/timeout tasks from an existing job

Use the helper below to extract task subsets from a previous Harbor job and
generate a filtered rerun config (`harbor run -c ...`).

Dry-run (print selected tasks + command):

```bash
node tools/terminal-bench/scripts/rerun-subset.mjs \
  --job tmp/terminal-bench/jobs/2026-02-26__03-50-12 \
  --scope failed
```

Run timeout-only subset immediately:

```bash
node tools/terminal-bench/scripts/rerun-subset.mjs \
  --job tmp/terminal-bench/jobs/2026-02-26__03-50-12 \
  --scope timeout \
  --execute \
  -- -n 2 -k 5
```

Supported scopes:

- `failed`: reward `0.0` trials
- `timeout`: `AgentTimeoutError` trials
- `error`: all exception trials

### Generate a fast, informative benchmark subset from historical jobs

Use the helper below to pick a smaller Terminal-Bench subset from prior Harbor
jobs. The selector keeps tasks that are historically fast enough, filters out
tasks that are too easy or too timeout-prone, and ranks the remainder near a
target success rate so the subset stays informative for prompt tuning. It only
uses completed Harbor jobs whose dataset config matches the selected base job.

Dry-run (print the selected tasks + generated Harbor config path):

```bash
node tools/terminal-bench/scripts/quick-subset.mjs \
  --jobs-dir tmp/terminal-bench/jobs \
  --limit 10
```

Run the generated quick subset immediately:

```bash
node tools/terminal-bench/scripts/quick-subset.mjs \
  --jobs-dir tmp/terminal-bench/jobs \
  --limit 10 \
  --max-mean-total-sec 300 \
  --n-concurrent-trials 4 \
  --attempts 1 \
  --retries 2 \
  --model openai/gpt-5.5 \
  --sandbox-mode full-access \
  --auth-file tmp/tb-auth/codelia/credentials/auth.json \
  --reasoning high \
  --experimental-openai-websocket-mode on \
  --prompt-progress-stderr on \
  --execute
```

If your usual Harbor run already looks like the following, you can treat this as
the quick-subset equivalent:

```bash
node tools/terminal-bench/scripts/quick-subset.mjs \
  --jobs-dir tmp/terminal-bench/jobs \
  --limit 10 \
  --n-concurrent-trials 4 \
  --attempts 1 \
  --retries 2 \
  --model openai/gpt-5.5 \
  --sandbox-mode full-access \
  --auth-file tmp/tb-auth/codelia/credentials/auth.json \
  --reasoning high \
  --experimental-openai-websocket-mode on \
  --prompt-progress-stderr on \
  --execute
```

Useful knobs:

- `--min-success-rate` / `--max-success-rate`: keep only tasks in a target
  difficulty band
- `--target-success-rate`: rank tasks near a preferred difficulty level
- `--max-mean-total-sec`: exclude historically slow tasks
- `--max-timeouts`: exclude tasks with repeated historical timeouts
- `--base-job`: choose which prior Harbor config to clone when generating the
  filtered run config
- `--n-concurrent-trials`, `--attempts`, `--retries`: mirror the common
  `harbor run -n/-k/-r` tuning knobs directly in the generated config
- `--model`, `--sandbox-mode`, `--auth-file`, `--reasoning`,
  `--experimental-openai-websocket-mode`, `--prompt-progress-stderr`: override
  the common adapter/model settings without editing JSON by hand

## Submission packaging helper

To make Harbor jobs easier to submit, package completed jobs into a
submission-friendly directory layout:

```bash
node tools/terminal-bench/scripts/package-submission.mjs \
  --job jobs/2026-02-24__01-50-35 \
  --agent-url https://github.com/kousw/codelia \
  --agent-name Codelia \
  --model-name openai/gpt-5.5
```

Output root:

- `tmp/terminal-bench/submissions/submissions/terminal-bench/<version>/<agent>__<model>/` (auto-detected when `config.json` has a public version such as `4.1.0` or `2.0`; for Harbor Hub runs that record only a content-hash `ref`, pass `--version 4.1.0` explicitly)
- includes copied job directories + `metadata.yaml` + `packaging-summary.json`

Optional: combine multiple jobs (for retries/chunks):

```bash
node tools/terminal-bench/scripts/package-submission.mjs \
  --job jobs/2026-02-24__01-50-35 \
  --job jobs/2026-02-24__02-10-12 \
  --version 4.1.0 \
  --agent-url https://github.com/kousw/codelia \
  --agent-name Codelia \
  --model-name openai/gpt-5.5
```

The helper emits warnings for common submission footguns (e.g. unfinished job,
`n_attempts < 5`, resource/GPU/timeout multiplier overrides, or mixing multiple
dataset versions), but still packages outputs for inspection.

## Submission checklist (Terminal-Bench 4.1)

Before final submission packaging, confirm at least:

- Run targets `terminal-bench/terminal-bench@4.1.0` (all 66 tasks) without mixing jobs from another dataset version (such as `4.0.0` or `2.0`).
- Run is finished (`<job_dir>/result.json` has non-null `finished_at`).
- Attempts are set for submission (`-k 5` on `harbor run`).
- No timeout multiplier (`timeout_multiplier`, `agent_timeout_multiplier`, `verifier_timeout_multiplier`) or resource/GPU override flags are used for the scored run.
- Job outputs are stored in a stable location (e.g. `-o tmp/terminal-bench/jobs`).
- `metadata.yaml` is present in the packaged submission directory and includes
  valid `agent_url` and model info.

## Output contract

Each run writes:

- `raw/runtime-stdout.ndjson`
- `raw/runtime-stderr.log`
- `raw/<run_id>.jsonl` (copied session log when available)
- `atif/trajectory.json` (best-effort conversion)
- `summary.json`
- `run-metadata.json`

## Model selection

The benchmark runner can force runtime model selection with:

- `--model-provider <openai|anthropic|openrouter|moonshot|zai>`
- `--model-name <model-id>`
- `--reasoning <low|medium|high|xhigh|max>`
- `--experimental-openai-websocket-mode <off|auto|on>`

`--reasoning` and `--experimental-openai-websocket-mode` require both
`--model-provider` and `--model-name`.

When both model fields are provided, the runner writes a temporary benchmark
config file and sets `CODELIA_CONFIG_PATH` for that run, so host/docker path
differences do not depend on existing `~/.codelia/config.json` state.

## Notes

- The local runner defaults to `workspace-write`. In confined modes (`readonly` / `workspace-write`), sandbox enforcement and headless confirmation handling are separate. An explicit `--sandbox-mode full-access` disables OS isolation and supersedes confirmation for non-denied shell commands and tools (running shell commands with the authority of the current OS user). Harbor selects `full-access` inside supported managed trial environments.
- Explicit deny rules in project permissions still apply.
- ATIF output currently uses best-effort mapping from session records.
