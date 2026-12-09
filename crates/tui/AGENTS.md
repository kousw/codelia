# codelia-tui (`crates/tui`)

Ratatui + crossterm TUI client (`dev-docs/specs/tui-architecture.md`, `tui-tea-architecture.md`, `tui-render-state-machine.md`, `tui-terminal-mode.md`, `ui-protocol.md`, `tui-owned-text-selection.md`).

## Commands & Checks

- Build/fmt/test: `cargo run --manifest-path crates/tui/Cargo.toml`, `cargo fmt --manifest-path crates/tui/Cargo.toml`, `cargo test --locked --manifest-path crates/tui/Cargo.toml`
- Light palette tests: `CODELIA_TEST_TUI_COLOR_SCHEME=light cargo test --locked --manifest-path crates/tui/Cargo.toml`
- PTY image preview check: `python3 scripts/check-tui-image-preview.py crates/tui/target/debug/codelia-tui`

## Layer Boundaries (`src/main_tests.rs` enforces production paths)

- `entry/*` (use `ResolvedTerminalMode` `auto|inline|alternate`, never `use_alt_screen: bool`) and `event_loop/*` may use `app/*` public APIs only (never `view/*` internals; use `app::handlers::theme::apply_theme_from_name`).
- `app/state/` & `app/app_state/`: side-effect-free (no `view`, `render`, `handlers`).
- `app/view/`: presentation-only (no `handlers/*`, no terminal side effects).
- `app/render/`: terminal side effects only (no UI composition); `app/frame.rs` coordinates `view` + `render::inline`.
- `app/util/`: never mutate `AppState`.

## Terminal, Inline Scrollback & Selection Invariants

- **Startup & colors**: Never send OSC fg/bg color queries at startup (delayed replies leak into composer). Use `Color::Reset` without `Modifier::DIM` on canvas text; cover gray backgrounds in contrast tests.
- **Inline scrollback**: Ratatui owns `Viewport::Inline` and `Terminal::insert_before`; keep `scrolling-regions` disabled (CSI S drops native scrollback in xterm.js). Bound `app::frame::draw_frame` to <= 1 insertion pass + 2 draws and restore the viewport before polling input. Keep `unicode-width` aligned with Ratatui (`scrollback_tests.rs` + `scrollback_ansi_tests.rs`).
- **`RenderState` & log indices**: Maintain `inserted_until <= visible_start <= visible_end <= wrapped_total`. Advance `committed` `(log_idx, grapheme_offset)` and `inserted_until` only after successful chunks (never rewrap mid-chunk); project `inserted_until` into current wrap cache (never store raw row indices) and stop at rows wider than the viewport. Keep log indices stable until `clear_log`; replace progress rows only before commit.
- **Owned selection (`state/selection.rs`)**: Alternate mode + unmodified primary drag only. Key `SelectionProjectionId` by `(log_version, wrap_width)` (exclude `frame_revision`); hit-test source fragments only; highlight with explicit fg/bg (never `REVERSED`/`DIM`/`HIDDEN`); cancel drag on dirty-frame release.

## TEA, RPC & Local Feature Pitfalls

- **RPC & overlays**: Send tracked RPCs synchronously via `send_tracked_rpc` (`src/app/handlers/mod.rs`), which inserts into `PendingRpcs` only after `send` succeeds so I/O failures never evict an in-flight singleton slot. Route responses `goal -> upload -> rpc_pending.take -> fallback`, applying each line before reading the next (<= 300 lines/tick). 3 overlay tiers: `RuntimeDialogs` (`ConfirmSlot::Pending -> Active` after 1 draw+sync; confirm > prompt > pick), `LocalPanel`, `QueueSteerPicker` (open runtime dialogs block startup `/update` choice validation).
- **Streaming & metrics**: `supports_text_delta` shares `transcript.rs` Markdown and `stream_commit_boundary()`. Update `last_llm_tps` only on non-null active-run metrics; clear only on session change/logout reset. Suppress live `tui_show_progress` success rows; replay reconstructs progress without RPCs.
- **Client tools, queue, clipboard & shutdown**:
  - `tui_ask_user_choice` validates primary choices before appending `None`/`Other`; `client.tool.cancel` dismisses only matching `request_id`. Skip client tools under `CODELIA_BENCHMARK_MODE=1` or `CODELIA_TUI_CLIENT_TOOLS=0`.
  - Queued prompts snapshot final `run.start` payload, retry `busy` <= 5 times, pause without auto-replay on uncertain errors or Steer ID mismatch.
  - `session.open` precedes `session.history` (`max_events: 500`); `/logout [provider]` requires `supports_scoped_logout`.
  - File clipboard (`Alt+V`): typed file selections only (no terminal text paste, no remote URI authorities, never interpolate clipboard text into shell commands — UTF-8 stdin for WSL PowerShell), bounded handle + 128 MiB reservation, marker-bound async `clipboard_import.rs`.
  - Shutdown closes runtime stdin and waits up to 5s before kill/reap (including startup errors).
