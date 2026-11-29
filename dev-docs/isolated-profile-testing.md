# Isolated-Profile Local Testing

Use an isolated profile when manually testing local builds, CLI/TUI flows,
worktrees, permissions, or live provider calls without mutating your real
`~/.codelia`, `~/.codelia-worktrees`, or macOS Keychain entries.

## 1. Build the local artifacts

Build the workspace packages and release TUI binary first:

```sh
bun run build
```

Running `node packages/cli/dist/index.cjs` from the repository automatically
resolves the bundled `@codelia/runtime` and `crates/tui/target/release/codelia-tui`.
Set `CODELIA_TUI_CMD` or `CODELIA_RUNTIME_CMD` only when you explicitly want to
override those paths.

## 2. Create an isolated profile

Always set `CODELIA_AUTH_STORAGE=file` (and `CODELIA_AUTO_UPDATE=off`) for
disposable runs. On macOS, Codelia already scopes Keychain accounts by the
canonical `configDir` hash (`codelia-<hash>`), so an isolated profile will not
overwrite your primary Keychain entry, but `file` prevents stray disposable
entries from being created in Keychain and ensures `rm -rf` removes all state.

### Option A: XDG layout (recommended for most manual runs)

Keeps your existing `HOME` (such as `~/.gitconfig` and shell configuration)
while isolating all Codelia config, cache, sessions, and managed worktrees.

Set **all four** `XDG_*_HOME` variables to **absolute** paths; any unset or
relative XDG variable falls back to the default under `$HOME`:

```sh
PROFILE="$(mktemp -d "${TMPDIR:-/tmp}/codelia-profile.XXXXXX")"
mkdir -p "$PROFILE"/{config,cache,state,data}

export CODELIA_LAYOUT=xdg
export XDG_CONFIG_HOME="$PROFILE/config"
export XDG_CACHE_HOME="$PROFILE/cache"
export XDG_STATE_HOME="$PROFILE/state"
export XDG_DATA_HOME="$PROFILE/data"
export CODELIA_AUTH_STORAGE=file
export CODELIA_AUTO_UPDATE=off
```

In this layout:
- Config & credentials: `$XDG_CONFIG_HOME/codelia`
- Sessions & state: `$XDG_STATE_HOME/codelia`
- Cache: `$XDG_CACHE_HOME/codelia`
- Managed worktrees: `$XDG_DATA_HOME/codelia/worktrees`

### Option B: Home layout (default `~/.codelia` + `~/.codelia-worktrees`)

Use this when verifying the default home layout and sibling worktree root:

```sh
PROFILE="$(mktemp -d "${TMPDIR:-/tmp}/codelia-home.XXXXXX")"

export HOME="$PROFILE"
export CODELIA_AUTH_STORAGE=file
export CODELIA_AUTO_UPDATE=off
```

In this layout, config/sessions live in `$HOME/.codelia` and managed worktrees
live in `$HOME/.codelia-worktrees`. Configure disposable Git author metadata
(`git config user.name` / `git config user.email`) inside the test repository when
`HOME` is overridden.

> **macOS note:** `/tmp` is a symlink to `/private/tmp`. Codelia canonicalizes
> workspace and worktree paths with `realpath`, so paths printed by Codelia may
> start with `/private/tmp` even if `PROFILE` was set under `/tmp`.

## 3. Choose an authentication mode

1. **No credentials (offline CLI / TUI / worktree checks)**
   - `codelia -w`, `codelia worktree list/remove/prune`, TUI launch,
     `/worktree`, `/session`, and policy/sandbox inspection work without API
     keys or login.
2. **Environment-variable API keys (recommended for live LLM smoke tests)**
   - Keep `CODELIA_AUTH_STORAGE=file` and inject provider API keys into the
     process environment (for example `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`,
     `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or `OPENROUTER_API_KEY`).
   - Environment keys are used in memory and are not written to disk.
   - Select the model in the isolated global `config.json` (or interactively via
     `/model`). For low-cost live checks, DeepSeek `deepseek-flash` works well
     (see [`../docs/deepseek.md`](../docs/deepseek.md)):
     ```sh
     mkdir -p "$XDG_CONFIG_HOME/codelia"
     cat <<'EOF' > "$XDG_CONFIG_HOME/codelia/config.json"
     {
       "version": 1,
       "model": {
         "provider": "deepseek",
         "name": "deepseek-flash",
         "reasoning": "low"
       }
     }
     EOF

     # Example with an external secret manager injecting DEEPSEEK_API_KEY
     infisical run --env=dev -- \
       node /path/to/codelia/packages/cli/dist/index.cjs -w
     ```
3. **Interactive OAuth / saved credentials**
   - Launch with `CODELIA_AUTH_STORAGE=file` and run `/login` inside the
     isolated profile. Credentials are stored only under the isolated config
     directory and removed when you delete `$PROFILE`.

## 4. Disposable Git repository & worktree smoke checklist

```sh
REPO="$(mktemp -d "${TMPDIR:-/tmp}/codelia-repo.XXXXXX")"
git -C "$REPO" init
git -C "$REPO" config user.name "Test User"
git -C "$REPO" config user.email "test@example.com"
printf 'hello\n' > "$REPO/README.md"
git -C "$REPO" add README.md
git -C "$REPO" commit -m "initial"

CLI="/path/to/codelia/packages/cli/dist/index.cjs"

# 1. Launch TUI in a fresh managed worktree (interactive terminal)
(cd "$REPO" && node "$CLI" -w smoke-wt)

# 2. Inspect, clean up, and prune worktrees from the primary repo
(cd "$REPO" && node "$CLI" worktree list)
(cd "$REPO" && node "$CLI" worktree list --json)
(cd "$REPO" && node "$CLI" worktree remove smoke-wt)
(cd "$REPO" && node "$CLI" worktree prune)

# 3. Live headless prompt check (requires provider API key + config.json)
(cd "$REPO" && node "$CLI" \
  -p "Reply with OK and the current git branch name." \
  --sandbox-mode workspace-write)
```

Things worth verifying interactively in the TUI:
- `/worktree` panel lists active worktrees, supports creating/removing/pruning,
  and blocks non-force removal while another session is active.
- Policy inheritance shows `Auto approve (inherited)` in the status bar when the
  primary repository has confined auto-approve enabled and the managed worktree
  is verified.
- `.worktreeinclude` copies allowed untracked files while excluding
  `protected_paths`.
- Subagent `workspace_mode: "worktree"` isolates child edits onto its own
  checkout and cleans up or preserves uncommitted changes cleanly on exit.

## 5. Cleanup

Remove any remaining test worktrees and delete the temporary directories:

```sh
git -C "$REPO" worktree prune
rm -rf "$PROFILE" "$REPO"
```
