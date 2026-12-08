#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -- "${SCRIPT_DIR}/../../.." && pwd)"

cd "${ROOT_DIR}"

has_artifacts_flag=0
local_only=0
no_build=0
all_selected=0
selected_providers=""
forward_args=()

args=()
if [[ $# -gt 0 ]]; then
  args=("$@")
fi

expect_value_for=""
for ((i = 0; i < ${#args[@]}; i++)); do
  arg="${args[$i]}"
  if [[ -n "$expect_value_for" ]]; then
    if [[ "$expect_value_for" == "--providers" ]]; then
      if [[ -n "$selected_providers" ]]; then
        selected_providers="${selected_providers},${arg}"
      else
        selected_providers="${arg}"
      fi
    fi
    forward_args+=("$arg")
    expect_value_for=""
    continue
  fi

  case "$arg" in
    --no-build)
      no_build=1
      continue
      ;;
    --dry-run|-h|--help)
      local_only=1
      forward_args+=("$arg")
      ;;
    --verify-only)
      local_only=1
      expect_value_for="--verify-only"
      forward_args+=("$arg")
      ;;
    --verify-only=*)
      local_only=1
      forward_args+=("$arg")
      ;;
    --artifacts-root)
      has_artifacts_flag=1
      expect_value_for="--artifacts-root"
      forward_args+=("$arg")
      ;;
    --artifacts-root=*)
      has_artifacts_flag=1
      forward_args+=("$arg")
      ;;
    --providers)
      expect_value_for="--providers"
      forward_args+=("$arg")
      ;;
    --providers=*)
      val="${arg#--providers=}"
      if [[ -n "$selected_providers" ]]; then
        selected_providers="${selected_providers},${val}"
      else
        selected_providers="${val}"
      fi
      forward_args+=("$arg")
      ;;
    --all-configured)
      all_selected=1
      forward_args+=("$arg")
      ;;
    --scenario|--websocket-mode|--model|--reasoning|--timeout-ms|--config)
      expect_value_for="$arg"
      forward_args+=("$arg")
      ;;
    -*)
      forward_args+=("$arg")
      ;;
    *)
      IFS=',' read -r -a parts <<< "$arg"
      for part in "${parts[@]}"; do
        if [[ "$part" == "all" ]]; then
          all_selected=1
        elif [[ -n "$part" ]]; then
          if [[ -n "$selected_providers" ]]; then
            selected_providers="${selected_providers},${part}"
          else
            selected_providers="${part}"
          fi
        fi
      done
      forward_args+=("$arg")
      ;;
  esac
done

# Instant local execution for zero-cost inspection flags (no Docker overhead).
if [[ "$local_only" -eq 1 ]]; then
  if [[ ${#forward_args[@]} -gt 0 ]]; then
    exec bun tools/prompt-cache-audit/scripts/run-audit.mjs "${forward_args[@]}"
  else
    exec bun tools/prompt-cache-audit/scripts/run-audit.mjs
  fi
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "docker command not found" >&2
  exit 2
fi

if ! docker info >/dev/null 2>&1; then
  echo "docker daemon is not running" >&2
  exit 2
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "docker compose plugin not found" >&2
  exit 2
fi

mkdir -p "${ROOT_DIR}/tmp/prompt-cache-audit"

candidate_vars=()
if [[ "$all_selected" -eq 0 && -n "$selected_providers" ]]; then
  IFS=',' read -r -a target_ids <<< "$selected_providers"
  for target in "${target_ids[@]}"; do
    case "$target" in
      openai)
        candidate_vars+=(OPENAI_API_KEY OPENAI_BASE_URL)
        ;;
      anthropic|anthropic-legacy)
        candidate_vars+=(ANTHROPIC_API_KEY ANTHROPIC_BASE_URL)
        ;;
      google)
        candidate_vars+=(GOOGLE_API_KEY GEMINI_API_KEY GOOGLE_BASE_URL)
        ;;
      deepseek)
        candidate_vars+=(DEEPSEEK_API_KEY DEEPSEEK_BASE_URL)
        ;;
      moonshot)
        candidate_vars+=(MOONSHOT_API_KEY MOONSHOT_BASE_URL)
        ;;
      zai)
        candidate_vars+=(ZAI_API_KEY ZAI_BASE_URL)
        ;;
      xai)
        candidate_vars+=(XAI_API_KEY XAI_BASE_URL)
        ;;
      openrouter)
        candidate_vars+=(OPENROUTER_API_KEY OPENROUTER_BASE_URL)
        ;;
    esac
  done
else
  candidate_vars=(
    OPENAI_API_KEY OPENAI_BASE_URL
    ANTHROPIC_API_KEY ANTHROPIC_BASE_URL
    GOOGLE_API_KEY GEMINI_API_KEY GOOGLE_BASE_URL
    DEEPSEEK_API_KEY DEEPSEEK_BASE_URL
    MOONSHOT_API_KEY MOONSHOT_BASE_URL
    ZAI_API_KEY ZAI_BASE_URL
    XAI_API_KEY XAI_BASE_URL
    OPENROUTER_API_KEY OPENROUTER_BASE_URL
  )
fi

# Forward only non-empty, deduplicated env var names (values stay out of argv).
env_flags=()
seen_vars=" "
if [[ ${#candidate_vars[@]} -gt 0 ]]; then
  for var_name in "${candidate_vars[@]}"; do
    if [[ "$seen_vars" == *" ${var_name} "* ]]; then
      continue
    fi
    if [[ -n "${!var_name:-}" ]]; then
      env_flags+=(-e "$var_name")
      seen_vars="${seen_vars}${var_name} "
    fi
  done
fi

compose_cmd=(
  docker compose -f tools/prompt-cache-audit/docker-compose.yml run --rm
)
if [[ "$no_build" -eq 0 ]]; then
  compose_cmd+=(--build)
fi
if [[ ${#env_flags[@]} -gt 0 ]]; then
  compose_cmd+=("${env_flags[@]}")
fi
compose_cmd+=(prompt-cache-audit)
if [[ "$has_artifacts_flag" -eq 0 ]]; then
  compose_cmd+=(--artifacts-root /artifacts)
fi
if [[ ${#forward_args[@]} -gt 0 ]]; then
  compose_cmd+=("${forward_args[@]}")
fi

"${compose_cmd[@]}"
