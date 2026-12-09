# Codelia helper

- Keep dependencies free of native build requirements. Run `cargo test --locked --manifest-path crates/helper/Cargo.toml` from the repository root. The subprocess tests use Node and Bun to check the runtime's file identities and stdio contract.
- The MCP environment reader must consume exactly one newline-terminated frame from fd 0. Buffered reads can consume bytes belonging to the launched service.
- File mutation executes inside the caller's sandbox. Keep operand revalidation and exclusive creation, and preserve the error that reports a move whose destination was created before source removal failed.
- An image model view exit status of 2 means the caller should retain the original image. Write only complete, smaller JPEGs to stdout.
- `pty` (`src/pty.rs`) executes inside the caller's sandbox via `posix_openpt`/`setsid`/`TIOCSCTTY`. Keep I/O multiplexed in a single `poll` loop with bounded per-tick drains and outbound queue, bind child stdin to `/dev/null` (+ `GIT_TERMINAL_PROMPT=0` if unset) under `--stdin-closed`, escalate `SIGTERM` to child-group `SIGKILL` within 800ms, reap the child group on parent death (`EPIPE`/`getppid`), and re-raise terminating signals to preserve signal metadata.
