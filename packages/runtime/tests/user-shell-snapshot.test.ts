import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { selectProbeExecution } from "../src/permissions/user-shell/confined-probe";
import {
	buildZshDumpScript,
	defaultShellProbeRunner,
	parseBashDeclareFunctions,
	parseEnv0Buffer,
	parsePosixAliases,
	parseRawShellDump,
	type RawShellDump,
	type ShellProbeRunner,
} from "../src/permissions/user-shell/dumper";
import { ShellSnapshotResolver } from "../src/permissions/user-shell/resolver";
import {
	analyzeDefinitionCommands,
	defaultDryRunTester,
	formatAliasDefinition,
	sanitizeShellDump,
} from "../src/permissions/user-shell/sanitizer";
import {
	detectUserShellDialect,
	resolveFallbackSystemShell,
	resolveSystemShell,
} from "../src/permissions/user-shell/system-shell";
import {
	clearRegisteredSnapshotScriptsForTests,
	materializeSnapshotLaunch,
	registerSnapshotScript,
	resolveRegisteredSnapshotScript,
} from "../src/permissions/user-shell/wrapper";
import {
	ensureRuntimeShellSnapshot,
	parseRuntimeEnvOrigin,
} from "../src/rpc/shell-snapshot";
import { RuntimeState } from "../src/runtime-state";
import { spawnRuntimeRpcClient } from "./helpers/runtime-rpc-client";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
	const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
};

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
	clearRegisteredSnapshotScriptsForTests();
});

describe("system-shell detection and verification", () => {
	test("detects POSIX/first-class dialects and routes non-POSIX shells to fallback", () => {
		expect(detectUserShellDialect("/bin/zsh")).toBe("zsh");
		expect(detectUserShellDialect("/usr/local/bin/bash")).toBe("bash");
		expect(detectUserShellDialect("/bin/sh")).toBe("posix");
		expect(detectUserShellDialect("/usr/bin/dash")).toBe("posix");
		expect(detectUserShellDialect("/opt/homebrew/bin/fish")).toBe("non-posix");
		expect(detectUserShellDialect("/usr/local/bin/nu")).toBe("non-posix");
		expect(detectUserShellDialect("")).toBe("non-posix");
	});

	test("resolves verified system bash/posix (and zsh when installed) with identity", () => {
		if (process.platform === "win32") return;
		const bash = resolveSystemShell("bash");
		expect(bash).toBeDefined();
		expect(bash?.dialect).toBe("bash");
		expect(bash?.identity.length).toBeGreaterThan(0);

		const posixSh = resolveSystemShell("posix");
		expect(posixSh).toBeDefined();
		expect(posixSh?.dialect).toBe("posix");

		const fallback = resolveFallbackSystemShell("non-posix");
		expect(fallback).toBeDefined();
		expect(fallback?.dialect).toBe("bash");

		const zsh = resolveSystemShell("zsh");
		if (zsh) {
			expect(zsh.systemConfigIdentity).toContain("/etc/zshenv=");
		}
	});
});

describe("snapshot wrapper execution invariants", () => {
	test("preserves $# == 0, expands aliases and functions, propagates exit codes, and cleans up marker", () => {
		if (process.platform === "win32") return;
		const bash = resolveSystemShell("bash");
		expect(bash).toBeDefined();
		if (!bash) return;

		const dir = makeTempDir("codelia-wrap-bash-");
		const snapshot = [
			"shopt -s expand_aliases",
			"my_greet () {",
			'  printf "fn:%s:%d" "$1" "$#"',
			"}",
			"alias ll='printf alias_ok'",
			"",
		].join("\n");

		const launch = materializeSnapshotLaunch({
			dialect: "bash",
			directory: dir,
			snapshotScript: snapshot,
			userCommand:
				'printf "argc=%d|" "$#"; my_greet world; printf "|"; ll; exit 7',
		});

		const res = spawnSync(bash.executable, [...launch.args], {
			encoding: "utf8",
			env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir },
		});
		expect(res.status).toBe(7);
		expect(res.stdout).toBe("argc=0|fn:world:1|alias_ok");
		expect(existsSync(launch.snapshotFile)).toBe(false);
		expect(existsSync(launch.markerFile)).toBe(false);
	});

	test("aborts with exit 125 and leaves marker when snapshot fails to source (does not run user command)", () => {
		if (process.platform === "win32") return;
		const zsh = resolveSystemShell("zsh");
		const shell = zsh ?? resolveSystemShell("bash");
		expect(shell).toBeDefined();
		if (!shell) return;

		const dir = makeTempDir("codelia-wrap-fail-");
		const launch = materializeSnapshotLaunch({
			dialect: shell.dialect,
			directory: dir,
			snapshotScript: "if then fi ((( broken\n",
			userCommand: 'echo "SHOULD_NOT_RUN"',
		});

		const res = spawnSync(shell.executable, [...launch.args], {
			encoding: "utf8",
			env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir },
		});
		expect(res.status).toBe(125);
		expect(res.stdout).not.toContain("SHOULD_NOT_RUN");
		expect(existsSync(launch.markerFile)).toBe(true);
	});

	test("registered snapshot scripts validate digest and fail closed when missing", () => {
		const digest = registerSnapshotScript("alias hi='echo hi'\n");
		expect(resolveRegisteredSnapshotScript(digest)).toBe(
			"alias hi='echo hi'\n",
		);
		expect(() => resolveRegisteredSnapshotScript("0000")).toThrow(
			"missing_shell_snapshot",
		);
	});
});

describe("sanitizer and per-item binary-split dry-run", () => {
	test("drops builtins, hooks, unresolved autoloads, and credential-bearing definitions while keeping _helpers and normal functions", async () => {
		if (process.platform === "win32") return;
		const shell = resolveSystemShell("bash");
		expect(shell).toBeDefined();
		if (!shell) return;

		const homeFile = path.join(makeTempDir("codelia-fn-src-"), "rc.sh");
		writeFileSync(homeFile, "# user rc\n", { mode: 0o600 });

		const dump: RawShellDump = {
			dialect: "bash",
			env: { PATH: "/usr/bin:/bin" },
			builtins: new Set(["cd", "echo", "if"]),
			hooks: new Set(["_comp_helper", "my_widget"]),
			aliases: {
				cd: "zoxide_cd",
				gs: "git status -sb",
				secret_al: "curl -H 'Authorization: Bearer abcdef1234567890' https://x",
			},
			functions: {
				cd: { body: 'cd ()\n{\n  builtin cd "$@"\n}' },
				precmd: { body: "precmd ()\n{\n  true\n}" },
				TRAPEXIT: { body: "TRAPEXIT ()\n{\n  true\n}" },
				command_not_found_handle: {
					body: "command_not_found_handle ()\n{\n  return 127\n}",
				},
				_comp_helper: { body: "_comp_helper ()\n{\n  true\n}" },
				_helper_ok: {
					body: "_helper_ok ()\n{\n  echo helper\n}",
					sourceFile: homeFile,
				},
				my_build: {
					body: "my_build ()\n{\n  _helper_ok && make test\n}",
					sourceFile: homeFile,
				},
				broken_fn: {
					body: "broken_fn ()\n{\n  if then fi (((\n}",
				},
				secret_fn: {
					body: "secret_fn ()\n{\n  echo 'sk-1234567890abcdef1234'\n}",
				},
			},
			diagnostics: [],
		};

		const result = await sanitizeShellDump({
			dump,
			dialect: "bash",
			shellExecutable: shell.executable,
			dryRun: defaultDryRunTester,
		});

		// Healthy functions and aliases survive binary-split dry-run even with broken_fn present!
		expect(Object.keys(result.manifest.definedFunctions).sort()).toEqual([
			"_helper_ok",
			"my_build",
		]);
		expect(Object.keys(result.manifest.definedAliases)).toEqual(["gs"]);
		expect(result.manifest.definedAliases.gs.simpleWords).toEqual([
			"git",
			"status",
			"-sb",
		]);
		expect(result.manifest.definedFunctions._helper_ok.userOwned).toBe(true);
		expect(result.manifest.definedFunctions.my_build.staticCommands).toEqual([
			"_helper_ok",
			"make",
		]);
		expect(result.manifest.definedFunctions.my_build.hasDynamicDispatch).toBe(
			false,
		);

		expect(result.manifest.droppedReasons.cd).toBe(
			"shadows_builtin_or_keyword",
		);
		expect(result.manifest.droppedReasons.precmd).toBe(
			"shell_hook_or_completion",
		);
		expect(result.manifest.droppedReasons.TRAPEXIT).toBe(
			"shell_hook_or_completion",
		);
		expect(result.manifest.droppedReasons.command_not_found_handle).toBe(
			"shell_hook_or_completion",
		);
		expect(result.manifest.droppedReasons._comp_helper).toBe(
			"shell_hook_or_completion",
		);
		expect(result.manifest.droppedReasons.secret_fn).toBe(
			"contains_credential_material",
		);
		expect(result.manifest.droppedReasons.secret_al).toBe(
			"contains_credential_material",
		);
		expect(result.manifest.droppedReasons.broken_fn).toBe(
			"dry_run_load_failed",
		);
		expect(result.restoreScript).toBeDefined();
	});

	test("detects dynamic dispatch, positional forwarding, and static argv operations in function bodies", () => {
		expect(analyzeDefinitionCommands('git status && echo "hi"')).toEqual({
			operations: [
				["git", "status"],
				["echo", "hi"],
			],
			staticCommands: ["echo", "git"],
			hasDynamicDispatch: false,
		});
		expect(analyzeDefinitionCommands('eval "$1"')).toEqual({
			operations: [["eval"]],
			staticCommands: ["eval"],
			hasDynamicDispatch: true,
		});
		expect(analyzeDefinitionCommands('git "$@"')).toEqual({
			operations: [["git"]],
			staticCommands: ["git"],
			hasDynamicDispatch: true,
		});
		expect(analyzeDefinitionCommands('"$@"')).toEqual({
			operations: [],
			staticCommands: [],
			hasDynamicDispatch: true,
		});
		expect(formatAliasDefinition("ll", "ls -la")).toBe("alias ll='ls -la'");
	});
});

describe("dumper parsers and ShellSnapshotResolver lifecycle", () => {
	test("parses env -0, POSIX aliases, NUL-delimited bash functions with heredoc braces, and zsh compinit exclusion script", () => {
		const env = parseEnv0Buffer(
			Buffer.from("FOO=bar\0CODELIA_SHELL_SNAPSHOT=1\0MULTI=a\nb\0"),
		);
		expect(env).toEqual({ FOO: "bar", MULTI: "a\nb" });

		expect(
			parsePosixAliases("alias ll='ls -la'\nalias q='echo '\\''hi'\\'''\n"),
		).toEqual({
			ll: "ls -la",
			q: "echo 'hi'",
		});

		const fns = parseBashDeclareFunctions(
			"foo ()\n{\n    echo ok\n}\nbar ()\n{\n    echo two\n}\n",
		);
		expect(Object.keys(fns)).toEqual(["foo", "bar"]);

		const nulFns = parseBashDeclareFunctions(
			Buffer.from(
				"with_heredoc\0with_heredoc ()\n{\n    cat <<'EOF'\n}\nEOF\n}\0second\0second ()\n{\n    echo ok\n}\0",
			),
		);
		expect(Object.keys(nulFns)).toEqual(["with_heredoc", "second"]);
		expect(nulFns.with_heredoc?.body).toContain("cat <<'EOF'");

		const zshScript = buildZshDumpScript("deadbeef");
		expect(zshScript).toContain("${(v)_comps}");
		expect(zshScript).not.toContain("${(k)_comps}");
		expect(zshScript).toContain("user:*");
		expect(zshScript).toContain("64");
	});

	test("parses structured zsh dump sections and ignores rc banner noise", () => {
		const nonce = "abc123";
		const payload = Buffer.concat([
			Buffer.from("noisy banner from zshrc\n"),
			Buffer.from(`__CODELIA_SNAP_${nonce}_ENV0_START__\n`),
			Buffer.from("PATH=/custom/bin:/usr/bin\0CUSTOM=1\0"),
			Buffer.from(`\n__CODELIA_SNAP_${nonce}_ENV0_END__\n`),
			Buffer.from(`__CODELIA_SNAP_${nonce}_BUILTINS_START__\n`),
			Buffer.from("cd\necho\n"),
			Buffer.from(`__CODELIA_SNAP_${nonce}_BUILTINS_END__\n`),
			Buffer.from(`__CODELIA_SNAP_${nonce}_HOOKS_START__\n`),
			Buffer.from("precmd\n"),
			Buffer.from(`__CODELIA_SNAP_${nonce}_HOOKS_END__\n`),
			Buffer.from(`__CODELIA_SNAP_${nonce}_ALIASES_START__\n`),
			Buffer.from("gs\0git status\0"),
			Buffer.from(`\n__CODELIA_SNAP_${nonce}_ALIASES_END__\n`),
			Buffer.from(`__CODELIA_SNAP_${nonce}_FUNCTIONS_START__\n`),
			Buffer.from("greet\0/etc/zshrc\0echo hi\0"),
			Buffer.from(`\n__CODELIA_SNAP_${nonce}_FUNCTIONS_END__\n`),
		]);
		const parsed = parseRawShellDump(payload, nonce, "zsh");
		expect(parsed).toBeDefined();
		expect(parsed?.env.CUSTOM).toBe("1");
		expect(parsed?.builtins.has("cd")).toBe(true);
		expect(parsed?.hooks.has("precmd")).toBe(true);
		expect(parsed?.aliases.gs).toBe("git status");
		expect(parsed?.functions.greet).toEqual({
			body: "echo hi",
			sourceFile: "/etc/zshrc",
		});
	});

	test("handles fish env-only fallback, reload preservation on failure, and system-bash escape hatch", async () => {
		if (process.platform === "win32") return;

		// 1) Non-POSIX (fish) harvests env-only and selects POSIX bash fallback.
		const fishRunner: ShellProbeRunner = async () => ({
			status: 0,
			stdout: Buffer.from("PATH=/fish/bin:/usr/bin\0FISH_CUSTOM=yes\0"),
			timedOut: false,
		});
		const fishResolver = new ShellSnapshotResolver(
			{ userShell: "/opt/homebrew/bin/fish", launchEnv: { PATH: "/usr/bin" } },
			{ runner: fishRunner },
		);
		const fishEpoch = await fishResolver.initialize();
		expect(fishEpoch.state).toBe("env-only");
		expect(fishEpoch.sourceKind).toBe("non-posix");
		expect(fishEpoch.shell.dialect).toBe("bash");
		expect(fishEpoch.env.FISH_CUSTOM).toBe("yes");
		expect(fishEpoch.pathEnv).toBe("/fish/bin:/usr/bin");

		// 2) Healthy bash snapshot preserves prior epoch when reload fails.
		let shouldFail = false;
		const bashRunner: ShellProbeRunner = async ({ args }) => {
			if (shouldFail) {
				return { status: 1, stdout: Buffer.alloc(0), timedOut: true };
			}
			const script = args[args.length - 1] ?? "";
			const nonceMatch = /__CODELIA_SNAP_([0-9a-f]+)_ENV0_START__/u.exec(
				script,
			);
			const nonce = nonceMatch?.[1] ?? "none";
			return {
				status: 0,
				stdout: Buffer.from(
					[
						`__CODELIA_SNAP_${nonce}_ENV0_START__`,
						"PATH=/custom/bin:/usr/bin\0MY_ENV=ok\0",
						`__CODELIA_SNAP_${nonce}_ENV0_END__`,
						`__CODELIA_SNAP_${nonce}_BUILTINS_START__`,
						"cd",
						`__CODELIA_SNAP_${nonce}_BUILTINS_END__`,
						`__CODELIA_SNAP_${nonce}_ALIASES_START__`,
						"alias ll='ls -la'",
						`__CODELIA_SNAP_${nonce}_ALIASES_END__`,
						`__CODELIA_SNAP_${nonce}_FUNCTIONS_START__`,
						"hello ()\n{\n  echo hi\n}",
						`__CODELIA_SNAP_${nonce}_FUNCTIONS_END__`,
					].join("\n"),
				),
				timedOut: false,
			};
		};
		const resolver = new ShellSnapshotResolver(
			{ userShell: "/bin/bash", launchEnv: { PATH: "/usr/bin" } },
			{ runner: bashRunner, dryRun: defaultDryRunTester },
		);
		const first = await resolver.initialize();
		expect(first.state).toBe("full-snapshot");
		expect(first.epochId).toBe(1);
		expect(Object.keys(first.manifest.definedFunctions)).toEqual(["hello"]);
		expect(Object.keys(first.manifest.definedAliases)).toEqual(["ll"]);

		shouldFail = true;
		const failedReload = await resolver.reload();
		expect(failedReload.reloaded).toBe(false);
		expect(failedReload.epoch.epochId).toBe(1);
		expect(resolver.getEpoch()?.epochId).toBe(1);

		// 3) system-bash escape hatch disables snapshot and pins bash.
		const escapeEpoch = await resolver.setMode("system-bash");
		expect(escapeEpoch.mode).toBe("system-bash");
		expect(escapeEpoch.state).toBe("launch-env");
		expect(escapeEpoch.shell.dialect).toBe("bash");
	});

	test("strips probe synthetic env, honors source=inherit precedence, rejects truncated dumps, and degrades without confined dry-run", async () => {
		if (process.platform === "win32") return;

		const runnerWithSynthetic: ShellProbeRunner = async ({ args }) => {
			const script = args[args.length - 1] ?? "";
			const nonceMatch = /__CODELIA_SNAP_([0-9a-f]+)_ENV0_START__/u.exec(
				script,
			);
			const nonce = nonceMatch?.[1] ?? "none";
			return {
				status: 0,
				stdout: Buffer.from(
					[
						`__CODELIA_SNAP_${nonce}_ENV0_START__`,
						"PATH=/probe/bin:/usr/bin\0TMPDIR=/scratch/probe-tmp\0XDG_CACHE_HOME=/scratch/probe-cache\0TERM=dumb\0SHARED_VAR=from-probe\0PROBE_ONLY=yes\0",
						`__CODELIA_SNAP_${nonce}_ENV0_END__`,
						`__CODELIA_SNAP_${nonce}_BUILTINS_START__`,
						"cd",
						`__CODELIA_SNAP_${nonce}_BUILTINS_END__`,
						`__CODELIA_SNAP_${nonce}_ALIASES_START__`,
						"alias ll='ls -la'",
						`__CODELIA_SNAP_${nonce}_ALIASES_END__`,
						`__CODELIA_SNAP_${nonce}_FUNCTIONS_START__`,
						"hi\0hi ()\n{\n  echo hi\n}\0",
						`__CODELIA_SNAP_${nonce}_FUNCTIONS_END__`,
					].join("\n"),
				),
				timedOut: false,
			};
		};

		// 1) source=inherit keeps launchEnv values over probe values and strips probe scratch vars
		const inheritResolver = new ShellSnapshotResolver(
			{
				userShell: "/bin/bash",
				mode: "user-snapshot",
				source: "inherit",
				probe: "user",
				timeoutMs: 2_000,
				launchEnv: {
					PATH: "/terminal/bin:/usr/bin",
					TERM: "xterm-256color",
					SHARED_VAR: "from-terminal",
				},
			},
			{ runner: runnerWithSynthetic, dryRun: defaultDryRunTester },
		);
		const inheritEpoch = await inheritResolver.initialize();
		expect(inheritEpoch.state).toBe("full-snapshot");
		expect(inheritEpoch.env.TERM).toBe("xterm-256color");
		expect(inheritEpoch.env.SHARED_VAR).toBe("from-terminal");
		expect(inheritEpoch.env.PROBE_ONLY).toBe("yes");
		expect(inheritEpoch.env.TMPDIR).toBeUndefined();
		expect(inheritEpoch.env.XDG_CACHE_HOME).toBeUndefined();
		expect(inheritEpoch.pathEnv).toBe("/terminal/bin:/usr/bin:/probe/bin");

		// 2) Truncated probe dump is rejected (degrades to launch-env)
		const truncatedResolver = new ShellSnapshotResolver(
			{ userShell: "/bin/bash", launchEnv: { PATH: "/usr/bin" } },
			{
				runner: async (req) => ({
					...(await runnerWithSynthetic(req)),
					truncated: true,
				}),
				dryRun: defaultDryRunTester,
			},
		);
		const truncatedEpoch = await truncatedResolver.initialize();
		expect(truncatedEpoch.state).toBe("launch-env");

		// 3) Under probe=confined without an available backend for dry-run, never executes host dry-run; degrades to env-only
		const noBackendConfinedResolver = new ShellSnapshotResolver(
			{
				userShell: "/bin/bash",
				mode: "user-snapshot",
				source: "login",
				probe: "confined",
				timeoutMs: 2_000,
				launchEnv: { PATH: "/usr/bin" },
			},
			{
				runner: runnerWithSynthetic,
				confinedBackend: {
					supports: () => false,
					launch: () => {
						throw new Error("should not launch");
					},
				},
			},
		);
		const envOnlyEpoch = await noBackendConfinedResolver.initialize();
		expect(envOnlyEpoch.state).toBe("env-only");
		expect(envOnlyEpoch.env.PROBE_ONLY).toBe("yes");
		expect(envOnlyEpoch.manifest.definedFunctions).toEqual({});
	});

	test("confined probe refuses unconfined fallback when no sandbox backend is available", () => {
		const unavailableBackend = {
			supports: () => false,
			launch: () => {
				throw new Error("should not launch");
			},
		};
		const selection = selectProbeExecution({
			probe: "confined",
			backend: unavailableBackend,
		});
		expect(selection.runner).toBeUndefined();
		expect(selection.effectiveProbe).toBe("confined");

		// Even explicit `probe: "user"` is forced to confined if workspace contains HOME.
		const forcedConfined = selectProbeExecution({
			probe: "user",
			workspaceRoot: path.parse(os.homedir()).root,
			backend: unavailableBackend,
		});
		expect(forcedConfined.runner).toBeUndefined();
		expect(forcedConfined.effectiveProbe).toBe("confined");
	});

	test("defaultShellProbeRunner runs real /bin/bash cleanly with timeout protection", async () => {
		if (process.platform === "win32") return;
		const bash = resolveSystemShell("bash");
		if (!bash) return;
		const res = await defaultShellProbeRunner({
			executable: bash.executable,
			args: ["--noprofile", "--norc", "-c", "printf ok"],
			cwd: os.tmpdir(),
			env: { PATH: "/usr/bin:/bin" },
			timeoutMs: 2_000,
			maxBytes: 1024,
		});
		expect(res.status).toBe(0);
		expect(res.stdout.toString("utf8")).toBe("ok");
		expect(res.timedOut).toBe(false);
	});

	test("alias changes in user rc take effect only after reload()", async () => {
		if (process.platform === "win32") return;
		const shell = resolveSystemShell("zsh") ?? resolveSystemShell("bash");
		if (!shell) return;

		const fakeHome = makeTempDir("codelia-reload-home-");
		if (shell.dialect === "bash") {
			writeFileSync(
				path.join(fakeHome, ".bash_profile"),
				'[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n',
			);
		}
		const rcFile =
			shell.dialect === "zsh"
				? path.join(fakeHome, ".zshrc")
				: path.join(fakeHome, ".bashrc");
		writeFileSync(rcFile, "alias codeliamarker='printf old-output'\n");

		const resolver = new ShellSnapshotResolver(
			{
				userShell: shell.executable,
				probe: "user",
				source: "login",
				launchEnv: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
			},
			{ runner: defaultShellProbeRunner, dryRun: defaultDryRunTester },
		);

		const runMarker = (restoreScript: string): string => {
			const dir = makeTempDir("codelia-reload-run-");
			const launch = materializeSnapshotLaunch({
				dialect: shell.dialect,
				directory: dir,
				snapshotScript: restoreScript,
				userCommand: "codeliamarker",
			});
			const res = spawnSync(shell.executable, [...launch.args], {
				encoding: "utf8",
				env: { HOME: fakeHome, PATH: "/usr/bin:/bin", TMPDIR: dir },
			});
			expect(res.status).toBe(0);
			return res.stdout;
		};

		const first = await resolver.initialize();
		expect(first.state).toBe("full-snapshot");
		expect(first.restoreScript).toBeDefined();
		expect(runMarker(first.restoreScript ?? "")).toBe("old-output");

		// Update rc file on disk: existing epoch still executes old snapshot until reload().
		writeFileSync(rcFile, "alias codeliamarker='printf new-output'\n");
		expect(runMarker(resolver.getEpoch()?.restoreScript ?? "")).toBe(
			"old-output",
		);

		const reloaded = await resolver.reload();
		expect(reloaded.reloaded).toBe(true);
		expect(reloaded.epoch.epochId).toBe(2);
		expect(runMarker(reloaded.epoch.restoreScript ?? "")).toBe("new-output");
	});

	test("fails closed without invoking shell startup files when protected paths resolution fails, unlike empty protected paths", async () => {
		if (process.platform === "win32") return;
		const bash = resolveSystemShell("bash");
		if (!bash) return;

		const okDryRun = async () => true;
		const makeOkDump = (
			args: readonly string[],
			env0: string,
			aliases: string,
		) => {
			const script = args[args.length - 1] ?? "";
			const nonceMatch = /__CODELIA_SNAP_([0-9a-f]+)_ENV0_START__/u.exec(
				script,
			);
			const nonce = nonceMatch?.[1] ?? "none";
			return {
				status: 0,
				stdout: Buffer.from(
					[
						`__CODELIA_SNAP_${nonce}_ENV0_START__`,
						env0,
						`__CODELIA_SNAP_${nonce}_ENV0_END__`,
						`__CODELIA_SNAP_${nonce}_BUILTINS_START__`,
						"cd",
						`__CODELIA_SNAP_${nonce}_BUILTINS_END__`,
						`__CODELIA_SNAP_${nonce}_ALIASES_START__`,
						aliases,
						`__CODELIA_SNAP_${nonce}_ALIASES_END__`,
						`__CODELIA_SNAP_${nonce}_FUNCTIONS_START__`,
						"",
						`__CODELIA_SNAP_${nonce}_FUNCTIONS_END__`,
					].join("\n"),
				),
				timedOut: false,
			};
		};

		let failingRunnerCalls = 0;
		let shouldFailPolicy = true;
		const failingRunner: ShellProbeRunner = async ({ args }) => {
			failingRunnerCalls += 1;
			return makeOkDump(args, "PATH=/usr/bin:/bin\0", "alias ok='echo ok'");
		};

		const failedResolver = new ShellSnapshotResolver(
			{
				userShell: bash.executable,
				probe: "user",
				source: "login",
				launchEnv: { HOME: "/tmp/codelia-home", PATH: "/usr/bin:/bin" },
			},
			{
				runner: failingRunner,
				dryRun: okDryRun,
				resolveExtraProtectedPaths: async () => {
					if (shouldFailPolicy) {
						throw new Error("corrupt projects.json");
					}
					return [];
				},
			},
		);

		const degraded = await failedResolver.initialize();
		expect(failingRunnerCalls).toBe(0);
		expect(degraded.state).toBe("launch-env");
		expect(degraded.diagnostics.join("\n")).toContain(
			"failed to resolve protected paths",
		);
		expect(degraded.diagnostics.join("\n")).toContain("corrupt projects.json");

		// Once protected-path resolution recovers with an empty list, reload() runs
		// the probe normally and upgrades to full-snapshot.
		shouldFailPolicy = false;
		const recovered = await failedResolver.reload();
		expect(failingRunnerCalls).toBe(1);
		expect(recovered.reloaded).toBe(true);
		expect(recovered.epoch.state).toBe("full-snapshot");

		// Control: resolving an empty protected-paths list succeeds immediately.
		let emptyPolicyRunnerCalls = 0;
		const emptyPolicyResolver = new ShellSnapshotResolver(
			{
				userShell: bash.executable,
				probe: "user",
				source: "login",
				launchEnv: { HOME: "/tmp/codelia-home", PATH: "/usr/bin:/bin" },
			},
			{
				runner: async ({ args }) => {
					emptyPolicyRunnerCalls += 1;
					return makeOkDump(args, "PATH=/usr/bin:/bin\0", "alias ok='echo ok'");
				},
				dryRun: okDryRun,
				resolveExtraProtectedPaths: async () => [],
			},
		);
		const controlEpoch = await emptyPolicyResolver.initialize();
		expect(emptyPolicyRunnerCalls).toBe(1);
		expect(controlEpoch.state).toBe("full-snapshot");
	});

	test("ensureRuntimeShellSnapshot deduplicates concurrent callers and allows retry after an initial failure", async () => {
		if (process.platform === "win32") return;
		const bash = resolveSystemShell("bash");
		if (!bash) return;

		const okDryRun = async () => true;
		const state = new RuntimeState();
		const workDir = makeTempDir("codelia-snapshot-retry-");
		state.runtimeWorkingDir = workDir;
		state.runtimeSandboxRoot = workDir;

		let createCount = 0;
		let shouldReject = true;
		const createResolver: NonNullable<
			Parameters<typeof ensureRuntimeShellSnapshot>[1]
		>["createResolver"] = (resolverOptions, deps) => {
			createCount += 1;
			const resolver = new ShellSnapshotResolver(
				{
					...resolverOptions,
					userShell: bash.executable,
					probe: "user",
					source: "login",
					launchEnv: { HOME: workDir, PATH: "/usr/bin:/bin" },
				},
				{
					...deps,
					runner: async ({ args }) => {
						const script = args[args.length - 1] ?? "";
						const nonceMatch = /__CODELIA_SNAP_([0-9a-f]+)_ENV0_START__/u.exec(
							script,
						);
						const nonce = nonceMatch?.[1] ?? "none";
						return {
							status: 0,
							stdout: Buffer.from(
								[
									`__CODELIA_SNAP_${nonce}_ENV0_START__`,
									"PATH=/usr/bin:/bin\0",
									`__CODELIA_SNAP_${nonce}_ENV0_END__`,
									`__CODELIA_SNAP_${nonce}_BUILTINS_START__`,
									"cd",
									`__CODELIA_SNAP_${nonce}_BUILTINS_END__`,
									`__CODELIA_SNAP_${nonce}_ALIASES_START__`,
									"alias hi='echo hi'",
									`__CODELIA_SNAP_${nonce}_ALIASES_END__`,
									`__CODELIA_SNAP_${nonce}_FUNCTIONS_START__`,
									"",
									`__CODELIA_SNAP_${nonce}_FUNCTIONS_END__`,
								].join("\n"),
							),
							timedOut: false,
						};
					},
					dryRun: okDryRun,
				},
			);
			if (shouldReject) {
				resolver.initialize = async () => {
					await new Promise((resolve) => setTimeout(resolve, 20));
					throw new Error("transient init failure");
				};
			}
			return resolver;
		};

		// Two concurrent callers share a single initialization attempt.
		const [firstResult, secondResult] = await Promise.allSettled([
			ensureRuntimeShellSnapshot(state, {
				extraProtectedPaths: [],
				createResolver,
			}),
			ensureRuntimeShellSnapshot(state, {
				extraProtectedPaths: [],
				createResolver,
			}),
		]);
		expect(createCount).toBe(1);
		expect(firstResult.status).toBe("rejected");
		expect(secondResult.status).toBe("rejected");
		expect(state.shellSnapshotInitPromise).toBeUndefined();
		expect(state.shellSnapshotResolver).toBeUndefined();

		// Third call after failure retries cleanly without restarting the runtime.
		shouldReject = false;
		const recovered = await ensureRuntimeShellSnapshot(state, {
			extraProtectedPaths: [],
			createResolver,
		});
		expect(createCount).toBe(2);
		expect(recovered?.getEpoch()?.state).toBe("full-snapshot");
		expect(state.shellSnapshotInitPromise).toBeUndefined();
	});

	test("parseRuntimeEnvOrigin parses --internal-env-origin flags safely", () => {
		expect(parseRuntimeEnvOrigin(["--internal-env-origin=terminal"])).toBe(
			"terminal",
		);
		expect(parseRuntimeEnvOrigin(["--internal-env-origin", "headless"])).toBe(
			"headless",
		);
		expect(
			parseRuntimeEnvOrigin(["--internal-env-origin=other"]),
		).toBeUndefined();
		expect(
			parseRuntimeEnvOrigin(["--", "--internal-env-origin=terminal"]),
		).toBeUndefined();
	});

	test("runtime --internal-env-origin controls source=auto precedence between parent env and rc file in shell.exec", async () => {
		if (process.platform === "win32") return;
		const bash = resolveSystemShell("bash");
		if (!bash) return;

		const root = makeTempDir("codelia-env-origin-e2e-");
		const fakeHome = path.join(root, "home");
		const workDir = path.join(root, "work");
		const xdgConfig = path.join(root, "xdg-config");
		const xdgData = path.join(root, "xdg-data");
		const xdgState = path.join(root, "xdg-state");
		const xdgCache = path.join(root, "xdg-cache");
		for (const dir of [
			fakeHome,
			workDir,
			path.join(xdgConfig, "codelia"),
			xdgData,
			xdgState,
			xdgCache,
		]) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		// Keep shell.snapshot.source at its default ("auto"); only set probe="user"
		// so this E2E runs identically even on CI runners without bwrap/gvisor.
		const configFile = path.join(xdgConfig, "codelia", "config.json");
		writeFileSync(
			configFile,
			JSON.stringify({ version: 1, shell: { snapshot: { probe: "user" } } }),
			{ mode: 0o600 },
		);
		chmodSync(xdgConfig, 0o700);
		chmodSync(path.join(xdgConfig, "codelia"), 0o700);
		chmodSync(configFile, 0o600);
		writeFileSync(
			path.join(fakeHome, ".bash_profile"),
			'[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n',
		);
		writeFileSync(
			path.join(fakeHome, ".bashrc"),
			"export CODELIA_ENV_ORIGIN_TEST=from_rc\n",
		);

		const runForOrigin = async (
			origin: "terminal" | "headless",
		): Promise<string> => {
			const client = spawnRuntimeRpcClient({
				cwd: workDir,
				args: [
					"--sandbox-mode",
					"full-access",
					`--internal-env-origin=${origin}`,
				],
				env: {
					HOME: fakeHome,
					SHELL: bash.executable,
					PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
					CODELIA_LAYOUT: "xdg",
					XDG_CONFIG_HOME: xdgConfig,
					XDG_DATA_HOME: xdgData,
					XDG_STATE_HOME: xdgState,
					XDG_CACHE_HOME: xdgCache,
					CODELIA_AUTH_STORAGE: "file",
					CODELIA_ENV_ORIGIN_TEST: "from_parent",
				},
			});
			try {
				await client.request("initialize", {
					protocol_version: "0",
					client: { name: "test", version: "0.0.0" },
					ui_capabilities: { supports_structured_approval: true },
				});
				const status = await client.request<{
					state: string;
					probe_mode: string;
					diagnostics: string[];
				}>("shell.snapshot.status");
				expect(
					status.state,
					`unexpected snapshot status: ${JSON.stringify(status)}`,
				).not.toBe("launch-env");
				const exec = await client.request<{
					exit_code: number | null;
					stdout: string;
					stderr: string;
				}>("shell.exec", {
					command: 'printf %s "$CODELIA_ENV_ORIGIN_TEST"',
				});
				expect(exec.exit_code).toBe(0);
				expect(exec.stderr).toBe("");
				return exec.stdout;
			} finally {
				await client.close();
			}
		};

		expect(await runForOrigin("terminal")).toBe("from_parent");
		expect(await runForOrigin("headless")).toBe("from_rc");
	}, 30_000);
});
