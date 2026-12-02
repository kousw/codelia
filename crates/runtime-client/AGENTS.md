# codelia-runtime-client (`crates/runtime-client`)

Shared Rust runtime-connection crate for `crates/tui` and future native clients (including GPUI desktop). Minimum supported Rust `1.93.1`, tested with crate lockfile in CI.

- Keep free of UI frameworks (`ratatui`, `gpui`) and async runtimes (`tokio`, `smol`); expose `std`-only handles (`WorkspaceStream::parts`, `RuntimeTx`, `WakeCallback`, `!Send` `RuntimeHost<T>`).
- `QueuedWriter` (`src/stream/writer.rs`, used by all local and SSH `StdioCommandStream` instances) bounds outbound writes (64 lines / 32 MiB including in-flight bytes) on a dedicated thread; overflow or write failure must permanently retire the writer (`BrokenPipe`) and report disconnect rather than blocking the caller or replaying frames.
- `SshExecConfig::prepare` (`src/ssh.rs`) enforces `BatchMode=yes`, `StrictHostKeyChecking=yes`, keepalives, `-- <host> <cmd>`, strips `CODELIA_NATIVE_TUI_PARENT_PID`, and passes remote `cwd` only via the Line-1 JSON startup envelope (≤64 KiB). Never interpolate `cwd` into shell command strings.
- Keep `RemoteTarget::parse/validate` aligned with `packages/cli/src/tui/remote-options.ts` (ASCII host/user, bracketed IPv6, no leading `-`, no control chars) and sanitize all remote-sourced display strings via `sanitize_remote_display` (strips control chars plus listed bidi/line-separator/zero-width chars).
- Callers must invoke `poll_reapers` periodically, `retire` failed candidates, and `shutdown` on exit. Verify changes with `cargo test --locked --manifest-path crates/runtime-client/Cargo.toml` and `cargo fmt --check --manifest-path crates/runtime-client/Cargo.toml`. Architecture & consumer contract: `dev-docs/specs/runtime-client.md`.
