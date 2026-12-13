# TUI Distribution Spec

This document describes the TUI distribution and startup resolution of `codelia`.
Define it separately into **current implementation (Implemented)** and **target specification (Planned)**.

## 1. Scope

- Target: Path to start Rust TUI (`codelia-tui`) from `@codelia/cli`
- Not covered: UI protocol details, runtime/core internal specifications

## 2. Current Behavior (Implemented)

Basis: `packages/cli/src/tui/launcher.ts` of `resolveTuiCommand()` / `resolveOptionalTuiBinaryPath()` / `runTui()`.

### 2.1 Boot command resolution order

Standalone archives launch the TUI from the version directory's
`libexec/codelia-tui` and start the local runtime with the archive executable's
`runtime stdio` command. The TUI and runtime command and argument environment
overrides apply to the npm and workspace launches below.

1. Use `CODELIA_TUI_CMD` if it exists
2. Resolve bundled binaries from platform package introduced in `optionalDependencies`
- Supported packages:
     - `@codelia/tui-darwin-arm64`
     - `@codelia/tui-darwin-x64`
     - `@codelia/tui-linux-arm64`
     - `@codelia/tui-linux-x64`
     - `@codelia/tui-win32-x64`
3. Explore the following as a development fallback (with executable bit)
   - `target/release/codelia-tui`
   - `target/debug/codelia-tui`
   - `crates/tui/target/release/codelia-tui`
   - `crates/tui/target/debug/codelia-tui`
4. If none, `codelia-tui` (PATH resolution)

### 2.2 Known operational issues

- Partial: In environments where the platform package has not been installed or released, it will be saved to the development fallback / PATH fallback.
- Partial: In environments where there are inaccessible directories in PATH (e.g. WSL + Windows PATH mixed),
May be `spawn codelia-tui EACCES`.

### 2.3 Overwriting method

- `CODELIA_TUI_CMD`: Completely overwrite startup binary
- `CODELIA_TUI_ARGS`: Inject additional arguments to TUI

## 3. Packaging Layout

### 3.1 Implemented

- `@codelia/cli`: Entry point (`codelia`) and startup logic
- `@codelia/tui-<platform>-<arch>`: Only Rust TUI binaries by OS/arch
- Example: `@codelia/tui-linux-x64`, `@codelia/tui-darwin-arm64`
- Package placement: `packages/tui/<platform-arch>/`

### 3.2 Implemented

- Enumerate platform packages in `optionalDependencies` of `@codelia/cli`
- Do not use `postinstall` copy, resolve `package.json` of the corresponding package with `process.platform` / `process.arch` at runtime,
Directly target `<package>/bin/codelia-tui` (`.exe` on Windows).
- Each platform package checks the existence of binary in `bin/` in `prepack`.

### 3.3 Planned

- Incorporate SHA256 verification and signature verification flows into CI/release.
- PATH fallback will remain for the time being to maintain compatibility. Eventually it will be removed or made an opt-in.

### 3.4 Standalone archives (Implemented)

Prepare workspace packages and native release binaries with `bun run build`
(which runs TypeScript package builds and `bun run tui:build` in parallel via
[`scripts/build-workspace.mjs`](../../scripts/build-workspace.mjs)).
[`bun run build:standalone`](../../scripts/build-standalone.mjs) packages the CLI,
TUI, helper, MXC launcher, and MXC license as `codelia-v<version>-<target>.tar.gz`
with a per-archive `.sha256` file and a shared `SHA256SUMS`. The targets are
`darwin-arm64`, `linux-x64`, `linux-x64-baseline`, and `linux-arm64`.
A build targeting another OS or architecture requires explicit paths to all
three native executables. The two Linux x64 variants share Rust companions.
The build validates each executable's binary format and CPU architecture
before signing.

Pass a hook executable with `--sign-cmd <command>`. The builder invokes
`<command> <file> <role>` once per staged executable. The hook signs the file
in place and returns zero on success. The roles run in order `tui`, `helper`,
`mxc`, and `codelia`. The builder embeds the signed helper and MXC SHA-256
digests when compiling the CLI, then invokes the hook for `codelia`.

[`scripts/install.sh`](../../scripts/install.sh) verifies the selected archive
against `SHA256SUMS` and requires the MXC launcher and its license before
preparing the installation. Remote assets require HTTPS. Local paths and
`file://` URLs support offline installs. It selects the x64 baseline archive
on Linux hosts without AVX2 and requires glibc 2.35 or later. On macOS it
selects the arm64 archive when launched under Rosetta. An explicit `--target`
must be one of the three release targets and match the host OS. Use
`--force` to replace a command from outside this standalone installation.
The command symlink points to `versions/<version>/bin/codelia` under the
install root. Each version points to an immutable tree under
`versions/.releases/`. Both `versions/` and `versions/.releases/` must be real
directories. The installer checks the staged CLI reports the expected version
before it switches links atomically. It retains
previous trees so running processes can still access their original companion
binaries. A pre-existing physical directory at `versions/<version>` is reserved
for manual installations. Confined operations treat the entire installer-managed
`versions/` directory as read-only.

To reclaim an old tree, stop any Codelia CLI, TUI, runtime, or child processes
using it. Check the command symlink and all `versions/<version>` symlinks with
`readlink`. To retire a version whose link still points to the tree, first
install the version that should become active, then remove the retired version's
symlink when the command no longer points to it. Delete the individual
`versions/.releases/<version>.<suffix>` directory only after all links and
processes have stopped using it.

### 3.5 Local zero-build CLI dev & Bun isolation (Implemented)

For zero-build local CLI development against workspace TypeScript sources and a
debug TUI binary, run `bun run cli:dev` from the repository root (or invoke
[`scripts/run-cli-dev.mjs`](../../scripts/run-cli-dev.mjs) directly from another
working directory to preserve caller `cwd`). Existing `codelia-dev`
([`scripts/setup-codelia-dev-alias.sh`](../../scripts/setup-codelia-dev-alias.sh))
continues to exercise the built Node `dist/index.cjs` and release binary order.

Non-standalone Bun self-invocations managed by Codelia (`cli:dev`, bundled
runtime launch, subagent child launch, `update_control`, and `reexecLauncher`)
pass `--no-env-file` and `--config=<packages/storage/bunfig.empty.toml>` so cwd
`.env` files and repository `bunfig.toml` preload hooks do not run outside the
sandbox (explicit developer `CODELIA_RUNTIME_CMD`/`_ARGS` overrides and
standalone `bun run tui` source defaults are outside this isolation scope).
The CLI also strips `CODELIA_TUI_CMD` and `CODELIA_TUI_ARGS` before launching
the TUI, prompt-mode runtime, or `runtime stdio` so launcher overrides do not
leak into agent shells.

## 4. Failure Handling

### 4.1 Implemented

- `spawn` Display the failure reason on error,
Guide the use of `CODELIA_TUI_CMD/CODELIA_TUI_ARGS`.
- For `ENOENT`, include the target platform package name (e.g. `@codelia/tui-linux-x64`) in the error statement.

### 4.2 Planned

- More detailed diagnosis when PATH fallback fails (`ENOENT`/`EACCES`).

## 5. CI / Release

### 5.1 Implemented

1. Place the binary in `bin/` of the target package with `scripts/stage-tui-binary.mjs`.
2. In `scripts/release-smoke.mjs`, pack and install the npm artifacts, verify the installed helper version, and run `node .../cli/dist/index.cjs mcp list`.
3. Run smoke on Linux/macOS/Windows matrix with GitHub Actions `release-smoke.yml`.

### 5.2 Implemented

- Automated publishing of each `@codelia/tui-*` package (including version consistency).

### 5.3 Standalone (Implemented)

- [Release standalone](../../.github/workflows/release-standalone.yml) builds both
  Linux x64 variants and macOS arm64. Each archive must pass the installed smoke
  test with native MXC before publication. Linux executables are checked for
  glibc requirements at or below 2.35.
- The publish job verifies the aggregate SHA-256 manifest before uploading it
  with the archives and installer. Publishing macOS archives requires Developer ID
  signatures and notarization unless explicitly configured to allow unsigned
  publication. See the [release runbook](../npm-publish.md#standalone-公開github-releases).
- Planned availability begins with the first standalone-enabled tag published
  to GitHub Releases. That release run will confirm the full GitHub Actions
  runner matrix and macOS Developer ID signing.

## 7. Status Table

- Implemented: `CODELIA_TUI_CMD` override, platform package resolution, development fallback, PATH fallback, release smoke, platform-package publishing, standalone release checks
- Partial: PATH fallback diagnostic granularity is limited
- Planned: reduced PATH fallback dependence
