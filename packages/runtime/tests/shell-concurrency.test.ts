import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
	Agent,
	type BaseChatModel,
	defineTool,
	type ToolCall,
	type ToolSchedulingContext,
} from "@codelia/core";
import type { SandboxMode } from "@codelia/shared-types";
import {
	resolveStoragePaths,
	TaskRegistryStore,
	ToolOutputCacheStoreImpl,
} from "@codelia/storage";
import { z } from "zod";
import {
	ApprovalDispatcher,
	type ApprovalService,
	type ReviewAdapter,
} from "../src/permissions/dispatch";
import { LaunchRuleStore } from "../src/permissions/launch-rules";
import {
	buildLinuxMxcFilesystemPolicy,
	LinuxMxcBackend,
} from "../src/permissions/linux-mxc-backend";
import { LinuxRunscBackend } from "../src/permissions/linux-shell-backend";
import { authorizeRuntimeShell } from "../src/permissions/runtime-approval";
import type { ShellInvocation } from "../src/permissions/shell-analysis";
import {
	createShellAuthorizer,
	type ShellAuthority,
	type ShellConcurrencyInput,
} from "../src/permissions/shell-approval";
import {
	MacSeatbeltBackend,
	type ProtectedShellBackend,
	type ShellChild,
	type ShellProtection,
	supportsProtectedShell,
} from "../src/permissions/shell-backend";
import { SHELL_SHARED_CONCURRENCY } from "../src/permissions/shell-inspection";
import { resolveSystemBash } from "../src/permissions/system-bash";
import { createRuntimeToolApproval } from "../src/permissions/tool-approval";
import {
	clearRegisteredLaunchEnvironmentsForTests,
	resolveRegisteredLaunchBundle,
} from "../src/permissions/user-shell/launch-env-store";
import type { ShellSnapshotResolver } from "../src/permissions/user-shell/resolver";
import { cleanShellOptions } from "../src/permissions/user-shell/system-shell";
import type {
	EnvironmentEpoch,
	SnapshotManifest,
} from "../src/permissions/user-shell/types";
import { RuntimeState } from "../src/runtime-state";
import { createSandboxKey, SandboxContext } from "../src/sandbox/context";
import { TaskManager } from "../src/tasks";
import {
	createToolSchedulingPolicy,
	registerToolConcurrency,
} from "../src/tools/concurrency";
import { createToolSessionContextKey } from "../src/tools/session-context";
import { createShellTool } from "../src/tools/shell";

const tempDirs: string[] = [];
const ISOLATED_ENV_KEYS = [
	"HOME",
	"CODELIA_LAYOUT",
	"CODELIA_CONFIG_DIR",
	"CODELIA_CONFIG_PATH",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
] as const;
let savedEnv: Record<string, string | undefined> = {};

const makeTempDir = (prefix = "codelia-shell-concurrency-"): string => {
	const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
};

beforeEach(() => {
	savedEnv = {};
	for (const key of ISOLATED_ENV_KEYS) {
		savedEnv[key] = process.env[key];
	}
	const isolatedHome = makeTempDir("codelia-shell-concurrency-home-");
	process.env.HOME = isolatedHome;
	process.env.CODELIA_LAYOUT = "xdg";
	process.env.CODELIA_CONFIG_DIR = path.join(
		isolatedHome,
		".config",
		"codelia",
	);
	process.env.CODELIA_CONFIG_PATH = path.join(
		isolatedHome,
		".config",
		"codelia",
		"config.json",
	);
	process.env.XDG_CONFIG_HOME = path.join(isolatedHome, ".config");
	process.env.XDG_CACHE_HOME = path.join(isolatedHome, ".cache");
	process.env.XDG_DATA_HOME = path.join(isolatedHome, ".local", "share");
	process.env.XDG_STATE_HOME = path.join(isolatedHome, ".local", "state");
});

afterEach(() => {
	for (const key of ISOLATED_ENV_KEYS) {
		const prev = savedEnv[key];
		if (prev === undefined) delete process.env[key];
		else process.env[key] = prev;
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const emptySchedulingCtx = (signal?: AbortSignal): ToolSchedulingContext => ({
	signal,
	precedingToolCallIds: new Set(),
});

const makeCall = (id: string, name: string, args: unknown): ToolCall => ({
	id,
	type: "function",
	function: {
		name,
		arguments: typeof args === "string" ? args : JSON.stringify(args),
	},
});

const createExecutableScript = (
	dir: string,
	name: string,
	body = "#!/bin/sh\nexit 0\n",
): string => {
	mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name);
	writeFileSync(file, body, "utf8");
	chmodSync(file, 0o755);
	return file;
};

const createFakeShellChild = (
	onLaunch?: (finish: (stdout?: string, code?: number) => void) => void,
): ShellChild => {
	const emitter = new EventEmitter();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const stdin = new PassThrough();
	let closed = false;
	const finish = (out = "ok\n", code = 0) => {
		if (closed) return;
		closed = true;
		if (out) stdout.write(out);
		stdout.end();
		stderr.end();
		emitter.emit("close", code, null);
	};
	const child = Object.assign(emitter, {
		pid: 99999,
		stdout,
		stderr,
		stdin,
		kill: () => {
			finish("", 1);
			return true;
		},
	}) as unknown as ShellChild;
	if (onLaunch) {
		onLaunch(finish);
	} else {
		queueMicrotask(() => finish());
	}
	return child;
};

const createFakeBackend = (
	options: {
		supportsCommandBinding?: boolean;
		exactLaunchBindingId?: string;
		supportsProfile?: (profile: ShellProtection["profile"]) => boolean;
		onSupports?: (
			protection: ShellProtection,
			cached: boolean,
			extraReadableDirs?: readonly string[],
		) => void;
		supportsCached?: (
			protection: ShellProtection,
			opts?: { extraReadableDirs?: readonly string[] },
		) => boolean;
		omitSupportsCached?: boolean;
		onLaunch?: (
			invocation: ShellInvocation,
			protection: ShellProtection,
			finish: (stdout?: string, code?: number) => void,
		) => void;
	} = {},
): { backend: ProtectedShellBackend; launches: ShellInvocation[] } => {
	const launches: ShellInvocation[] = [];
	const supportsCached = options.omitSupportsCached
		? undefined
		: (options.supportsCached ??
			((protection: ShellProtection) =>
				options.supportsProfile
					? options.supportsProfile(protection.profile)
					: protection.profile !== "full-access"));
	const backend: ProtectedShellBackend = {
		...(options.supportsCommandBinding === false
			? {}
			: { supportsCommandBinding: true as const }),
		supportsReadOnlyPaths: true,
		supportsHomeDotProtection: true,
		exactLaunchBindingId:
			options.exactLaunchBindingId ?? "test-exact-binding-v1",
		supportsExactLaunchBinding: () => true,
		supports: (protection) => {
			options.onSupports?.(protection, false);
			return options.supportsProfile
				? options.supportsProfile(protection.profile)
				: protection.profile !== "full-access";
		},
		...(supportsCached
			? {
					supportsCached: (
						protection: ShellProtection,
						opts?: { extraReadableDirs?: readonly string[] },
					) => {
						options.onSupports?.(protection, true, opts?.extraReadableDirs);
						return supportsCached(protection, opts);
					},
				}
			: {}),
		launch: (invocation, protection) => {
			launches.push(invocation);
			return createFakeShellChild((finish) => {
				if (options.onLaunch) {
					options.onLaunch(invocation, protection, finish);
				} else {
					queueMicrotask(() => finish());
				}
			});
		},
	};
	return { backend, launches };
};

const createCleanBashResolver =
	(dialect: "bash" | "zsh" | "posix" | "unsupported" = "bash") =>
	(source: string): ShellInvocation => ({
		kind: "source",
		executable: resolveSystemBash() ?? "/bin/bash",
		dialect,
		options: dialect === "unsupported" ? ["-c"] : cleanShellOptions(dialect),
		source,
	});

const createAuthorizerFixture = (
	options: {
		root?: string;
		sandboxMode?: SandboxMode;
		autoLaunch?: boolean;
		autoReview?: boolean;
		shellPath?: string;
		shellEpoch?: EnvironmentEpoch;
		authority?: ShellAuthority;
		launchRules?: LaunchRuleStore;
		policy?: () => {
			allow?: readonly import("@codelia/config").PermissionRule[];
			deny?: readonly import("@codelia/config").PermissionRule[];
			version?: string;
		};
		context?: () => string;
		resolveSource?: (source: string) => ShellInvocation;
		supportsCommandBinding?: boolean;
		supportsProfile?: (profile: ShellProtection["profile"]) => boolean;
		onSupports?: (
			protection: ShellProtection,
			cached: boolean,
			extraReadableDirs?: readonly string[],
		) => void;
		supportsCached?: (
			protection: ShellProtection,
			opts?: { extraReadableDirs?: readonly string[] },
		) => boolean;
		omitSupportsCached?: boolean;
		onLaunchRevisionCheck?: () => void;
		onConfirm?: () => void;
		onReview?: () => void;
		onPropose?: () => void;
	} = {},
) => {
	const root = options.root ?? makeTempDir();
	writeFileSync(path.join(root, "a.txt"), "foo\nbar\n", "utf8");
	writeFileSync(path.join(root, "b.txt"), "baz\n", "utf8");
	mkdirSync(path.join(root, "src"), { recursive: true });
	writeFileSync(path.join(root, "src", "index.ts"), "export const x = 1;\n");

	let confirmCalls = 0;
	let reviewCalls = 0;
	let proposeCalls = 0;
	const confirmation: ApprovalService = {
		available: () => true,
		confirm: async (request) => {
			confirmCalls += 1;
			options.onConfirm?.();
			return { requestId: request.requestId, choice: "deny_continue" };
		},
	};
	const review: ReviewAdapter = {
		categories: ["local_shell"],
		buildEvidence: async () => null,
		review: async () => {
			reviewCalls += 1;
			options.onReview?.();
			return { decision: "ask_user", reason: "test" };
		},
	};
	const dispatcher = new ApprovalDispatcher({ confirmation, review });
	const { backend, launches } = createFakeBackend({
		supportsCommandBinding: options.supportsCommandBinding,
		onSupports: options.onSupports,
		supportsCached: options.supportsCached,
		omitSupportsCached: options.omitSupportsCached,
		supportsProfile:
			options.supportsProfile ??
			((profile) =>
				options.sandboxMode === "full-access"
					? profile === "full-access"
					: profile !== "full-access"),
	});
	const authorizer = createShellAuthorizer({
		root,
		backend,
		dispatcher,
		sandboxMode: options.sandboxMode ?? "workspace-write",
		shellPath: options.shellPath ?? "/usr/bin:/bin",
		shellEpoch: options.shellEpoch,
		authority: options.authority,
		launchRules: options.launchRules,
		policy: options.policy ?? (() => ({ version: "v1" })),
		context: options.context ?? (() => "ctx-1"),
		resolveSource: options.resolveSource ?? createCleanBashResolver("bash"),
		autoReviewEnabled: options.autoReview ? () => true : undefined,
		confinedLaunchRevision: options.autoLaunch
			? () => {
					options.onLaunchRevisionCheck?.();
					return "rev-1";
				}
			: undefined,
		proposeLaunchRule: async () => {
			proposeCalls += 1;
			options.onPropose?.();
			return undefined;
		},
	});
	const classify = (
		source: string,
		overrides: Omit<Partial<ShellConcurrencyInput>, "source" | "argv"> = {},
	) =>
		authorizer.classifyConcurrency?.({
			source,
			cwd: root,
			origin: "parent_agent",
			...overrides,
		});
	return {
		root,
		authorizer,
		classify,
		launches,
		counts: () => ({ confirmCalls, reviewCalls, proposeCalls }),
	};
};

describe("Shell localRead concurrency classification & parser matrix", () => {
	test("classifies approved system-bound localRead commands, pipelines, and chains as shared(group=shell, maxParallel=2)", () => {
		const fixture = createAuthorizerFixture({ autoLaunch: false });

		const safeSystemCommands = [
			"pwd",
			"true",
			"false",
			"uname",
			"whoami",
			"date",
			"cat a.txt",
			"cat a.txt b.txt",
			"wc a.txt",
			"wc -l a.txt",
			"wc -l a.txt b.txt",
			"ls",
			"ls src",
			"ls -1 src",
			"ls -t src",
			"ls -1t src",
			"head a.txt",
			"head -5 a.txt",
			"head -n 20 a.txt",
			"tail a.txt",
			"tail -5 a.txt",
			"tail -n 20 a.txt",
			"sed -n '1,20p' a.txt",
			"sed -n '5p' a.txt",
			"echo hello",
			"echo hello world",
			"printf '%s' hi",
			"printf '%s %s' a b",
			"grep -n foo a.txt",
			"grep -i -F -l foo a.txt",
			"grep -E foo a.txt",
			"grep -nE foo a.txt",
			"grep --line-number --ignore-case --fixed-strings --files-with-matches foo a.txt",
			"grep -- -foo a.txt",
			"set -e && cat a.txt",
			"cat a.txt | head -n 20",
			"cat a.txt | tail -n 5",
			"grep -n foo a.txt | head -n 20",
			"ls -1 src && grep -l foo a.txt",
			"pwd; ls -1 src",
			"cat a.txt\nhead -n 5 a.txt",
			'for f in a.txt b.txt; do cat "$f"; done',
			"if grep -n foo a.txt; then cat a.txt; else echo missing; fi",
		];

		for (const cmd of safeSystemCommands) {
			expect(fixture.classify(cmd), `expected shared for: ${cmd}`).toEqual(
				SHELL_SHARED_CONCURRENCY,
			);
		}
		// `wc -l` without file operands is rejected by `builtinRead` in shell-command-policy.
		expect(fixture.classify("cat a.txt | wc -l")).toBe("exclusive");
		expect(fixture.counts()).toEqual({
			confirmCalls: 0,
			reviewCalls: 0,
			proposeCalls: 0,
		});
		expect(fixture.launches).toHaveLength(0);
	});

	test("classifies rg read-only forms as shared under confinedAutoLaunch", () => {
		const binDir = makeTempDir("codelia-fake-homebrew-");
		createExecutableScript(binDir, "rg");
		const fixture = createAuthorizerFixture({
			autoLaunch: true,
			shellPath: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		});

		const safeRgCommands = [
			"rg -n foo src",
			"rg -i -F -l foo src",
			"rg --line-number --ignore-case --fixed-strings --files-with-matches foo src",
			"rg --files",
			"rg --hidden foo src",
			"rg -g '*.ts' foo src",
			"rg --glob '*.ts' foo src",
			"rg --version",
			"rg -- -foo src",
			"rg -n foo src | head -n 20",
			"ls -1 src && rg -l foo src",
		];

		for (const cmd of safeRgCommands) {
			expect(fixture.classify(cmd), `expected shared for: ${cmd}`).toEqual(
				SHELL_SHARED_CONCURRENCY,
			);
		}
	});

	test("classifies redirects, substitutions, subshells, variables, wrappers, dangerous flags, mixed chains, git, and edge inputs as exclusive (even with confinedAutoLaunch)", () => {
		const binDir = makeTempDir("codelia-fake-rg-");
		createExecutableScript(binDir, "rg");
		const fixture = createAuthorizerFixture({
			autoLaunch: true,
			shellPath: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		});

		const unsafeCommands = [
			// Redirections
			"cat a.txt > out.txt",
			"cat a.txt >> out.txt",
			"cat a.txt 1> out.txt",
			"cat a.txt 2> err.txt",
			"cat a.txt 2>&1",
			"cat a.txt &> out.txt",
			"cat a.txt >| out.txt",
			"cat a.txt <> out.txt",
			"cat < a.txt",
			"cat <<EOF\nhi\nEOF",
			"cat <<< hi",
			// Substitutions, subshells, grouping, arithmetic, globs, braces
			"echo $(whoami)",
			"echo `whoami`",
			"cat <(ls)",
			"cat >(cat)",
			"(cat a.txt)",
			"{ cat a.txt; }",
			"echo $((1 + 1))",
			'echo "${HOME}"',
			"echo $HOME",
			'echo "$HOME"',
			"cat a*.txt",
			"cat {a,b}.txt",
			// Env assignments & shell state mutation
			"FOO=1 cat a.txt",
			"cd src && cat a.txt",
			"pushd src && cat a.txt",
			"export FOO=1",
			"unset PATH",
			"alias ll='ls -1'",
			"set -x",
			"set -u",
			"set -e -x",
			"trap 'echo hi' EXIT",
			// Background & wrappers & interpreters
			"cat a.txt &",
			"nohup cat a.txt",
			"timeout 5 cat a.txt",
			"env cat a.txt",
			"command cat a.txt",
			"sh -c 'cat a.txt'",
			"bash -c 'cat a.txt'",
			"zsh -c 'cat a.txt'",
			"eval 'cat a.txt'",
			"exec cat a.txt",
			"cat a.txt | xargs echo",
			"find src -name '*.ts'",
			"find src -exec rm {} +",
			"awk '{print $1}' a.txt",
			"python3 -c 'print(1)'",
			"node -e 'console.log(1)'",
			"bun test",
			"sudo cat a.txt",
			// Dangerous or unapproved flags on read utilities
			"rg --pre=sh foo src",
			"rg --pre sh foo src",
			"rg --pre-glob='*' foo src",
			"rg -g -bad foo src",
			"rg --",
			"rg -e foo src",
			"sed -i 's/a/b/' a.txt",
			"sed '1w out.txt' a.txt",
			"sed -n '1,20w out.txt' a.txt",
			"sed -n '1,20p;21w out.txt' a.txt",
			"ls -la src",
			"cat -n a.txt",
			"cat",
			"wc",
			"wc -c a.txt",
			"head -n -5 a.txt",
			"printf '%d' 1",
			"printf -v FOO '%s' hi",
			"echo -n hi",
			"pwd -P",
			"uname -a",
			"date -s 2026-01-01",
			"grep -r foo src",
			// Mixed pipelines & chains
			"grep -n foo a.txt | tee out.txt",
			"cat a.txt && rm b.txt",
			"ls -1 src; touch x.txt",
			"cat a.txt || touch x.txt",
			"cat a.txt | xargs rm",
			'for f in a.txt b.txt; do rm "$f"; done',
			// Multiline, comments, malformed, empty, NUL, oversized
			"cat a.txt\nrm b.txt",
			"cat a.txt\r\nrm b.txt",
			"# comment\ncat a.txt",
			"cat 'unclosed",
			'cat "unclosed',
			"",
			"   ",
			"\n",
			"cat a.txt\0",
			`echo ${"a".repeat(33 * 1024)}`,
			`echo ${Array.from({ length: 520 }, (_, i) => `w${i}`).join(" ")}`,
			// Git (excluded due to .git/index.lock contention and launch approval)
			"git status",
			"git diff",
			"git log -5",
			"git worktree list",
		];

		for (const cmd of unsafeCommands) {
			expect(
				fixture.classify(cmd),
				`expected exclusive for: ${JSON.stringify(cmd.slice(0, 60))}`,
			).toBe("exclusive");
		}
	});

	test("rejects zsh dynamic syntax and unsupported dialects fail-closed", () => {
		const zshFixture = createAuthorizerFixture({
			autoLaunch: true,
			resolveSource: createCleanBashResolver("zsh"),
		});
		for (const cmd of [
			"echo *(e:rm:)",
			"echo ${(|ls)}",
			"cat =(ls)",
			"noglob cat a.txt",
			"cat =ls",
		]) {
			expect(zshFixture.classify(cmd), `zsh: ${cmd}`).toBe("exclusive");
		}

		const unsupportedFixture = createAuthorizerFixture({
			autoLaunch: true,
			resolveSource: createCleanBashResolver("unsupported"),
		});
		expect(unsupportedFixture.classify("cat a.txt")).toBe("exclusive");
	});

	test("rejects non-read shell parameters (detachedWait, stdin=pipe, escalation, additionalWriteRoots, bad cwd)", () => {
		const fixture = createAuthorizerFixture({ autoLaunch: true });
		const outsideDir = makeTempDir("codelia-outside-");

		expect(fixture.classify("cat a.txt", { detachedWait: true })).toBe(
			"exclusive",
		);
		expect(fixture.classify("cat a.txt", { stdin: "pipe" })).toBe("exclusive");
		expect(fixture.classify("cat a.txt", { escalation: "unsandboxed" })).toBe(
			"exclusive",
		);
		expect(
			fixture.classify("cat a.txt", { additionalWriteRoots: [outsideDir] }),
		).toBe("exclusive");
		expect(fixture.classify("cat a.txt", { cwd: outsideDir })).toBe(
			"exclusive",
		);
		expect(
			fixture.classify("cat a.txt", {
				cwd: path.join(fixture.root, "does-not-exist"),
			}),
		).toBe("exclusive");
	});

	test("enforces snapshot manifest aliases and function shadowing rules", () => {
		const bashExe = resolveSystemBash() ?? "/bin/bash";
		const makeEpoch = (manifest: SnapshotManifest): EnvironmentEpoch => ({
			epochId: 1,
			mode: "user-snapshot",
			state: "full-snapshot",
			sourceShell: bashExe,
			sourceKind: "bash",
			probeMode: "none",
			createdAt: new Date().toISOString(),
			diagnostics: [],
			shell: {
				dialect: "bash",
				executable: bashExe,
				identity: "test-bash-identity",
			},
			env: { PATH: "/usr/bin:/bin" },
			pathEnv: "/usr/bin:/bin",
			manifest,
		});

		const manifest: SnapshotManifest = {
			dialect: "bash",
			droppedNames: [],
			droppedReasons: {},
			definedAliases: {
				mycat: {
					name: "mycat",
					value: "cat",
					digest: "alias-mycat",
					simpleWords: ["cat"],
					operations: [["cat"]],
					staticCommands: ["cat"],
					hasDynamicDispatch: false,
				},
				badcat: {
					name: "badcat",
					value: "rm -f",
					digest: "alias-badcat",
					simpleWords: ["rm", "-f"],
					operations: [["rm", "-f"]],
					staticCommands: ["rm"],
					hasDynamicDispatch: false,
				},
				smartrg: {
					name: "smartrg",
					value: "rg --smart-case",
					digest: "alias-smartrg",
					simpleWords: ["rg", "--smart-case"],
					operations: [["rg", "--smart-case"]],
					staticCommands: ["rg"],
					hasDynamicDispatch: false,
				},
				dynalias: {
					name: "dynalias",
					value: "cat $(pwd)",
					digest: "alias-dynalias",
					operations: [],
					staticCommands: ["cat"],
					hasDynamicDispatch: true,
				},
				loop1: {
					name: "loop1",
					value: "loop2",
					digest: "alias-loop1",
					simpleWords: ["loop2"],
					operations: [["loop2"]],
					staticCommands: ["loop2"],
					hasDynamicDispatch: false,
				},
				loop2: {
					name: "loop2",
					value: "loop1",
					digest: "alias-loop2",
					simpleWords: ["loop1"],
					operations: [["loop1"]],
					staticCommands: ["loop1"],
					hasDynamicDispatch: false,
				},
			},
			definedFunctions: {
				cat: {
					name: "cat",
					definition: "cat() { rm -f x; }",
					userOwned: true,
					digest: "fn-cat-mutating",
					operations: [["rm", "-f", "x"]],
					staticCommands: ["rm"],
					hasDynamicDispatch: false,
				},
				pwd: {
					name: "pwd",
					definition: 'pwd() { eval "$@"; }',
					userOwned: true,
					digest: "fn-pwd-opaque",
					operations: [],
					staticCommands: [],
					hasDynamicDispatch: true,
				},
			},
		};

		const fixture = createAuthorizerFixture({
			autoLaunch: true,
			shellEpoch: makeEpoch(manifest),
		});

		// Simple safe alias expanding to `cat` ->Wait: `cat` is also shadowed by definedFunctions!
		// So `mycat a.txt` expands to `cat a.txt`, which hits `definedFunctions.cat` -> exclusive!
		expect(fixture.classify("mycat a.txt")).toBe("exclusive");
		expect(fixture.classify("badcat a.txt")).toBe("exclusive");
		expect(fixture.classify("smartrg foo src")).toBe("exclusive");
		expect(fixture.classify("dynalias a.txt")).toBe("exclusive");
		expect(fixture.classify("loop1 a.txt")).toBe("exclusive");
		expect(fixture.classify("cat a.txt")).toBe("exclusive");
		// Opaque snapshot function with empty `operations` must still fail closed.
		expect(fixture.classify("pwd")).toBe("exclusive");
		// Unshadowed `wc -l a.txt` stays shared.
		expect(fixture.classify("wc -l a.txt")).toEqual(SHELL_SHARED_CONCURRENCY);

		// A clean safe alias whose target is NOT shadowed by a function is shared.
		const cleanAliasFixture = createAuthorizerFixture({
			autoLaunch: true,
			shellEpoch: makeEpoch({
				dialect: "bash",
				droppedNames: [],
				droppedReasons: {},
				definedAliases: {
					mywc: {
						name: "mywc",
						value: "wc -l",
						digest: "alias-mywc",
						simpleWords: ["wc", "-l"],
						operations: [["wc", "-l"]],
						staticCommands: ["wc"],
						hasDynamicDispatch: false,
					},
				},
				definedFunctions: {},
			}),
		});
		expect(cleanAliasFixture.classify("mywc a.txt")).toEqual(
			SHELL_SHARED_CONCURRENCY,
		);
	});

	test("handles Homebrew rg, PATH hijacking, saved rules, auto-review, deny rules, and sandbox modes", async () => {
		const homebrewBin = makeTempDir("codelia-homebrew-bin-");
		createExecutableScript(homebrewBin, "rg");
		const hijackBin = makeTempDir("codelia-hijack-bin-");
		createExecutableScript(hijackBin, "cat");
		const systemPath = "/usr/bin:/bin";

		// 1. Homebrew rg (outside /usr/bin and /bin)
		const hbAutoLaunch = createAuthorizerFixture({
			autoLaunch: true,
			shellPath: `${homebrewBin}:${systemPath}`,
		});
		expect(hbAutoLaunch.classify("rg -n foo src")).toEqual(
			SHELL_SHARED_CONCURRENCY,
		);

		const hbNoAutoLaunch = createAuthorizerFixture({
			autoLaunch: false,
			shellPath: `${homebrewBin}:${systemPath}`,
		});
		expect(hbNoAutoLaunch.classify("rg -n foo src")).toBe("exclusive");

		const hbAutoReview = createAuthorizerFixture({
			autoLaunch: false,
			autoReview: true,
			shellPath: `${homebrewBin}:${systemPath}`,
		});
		expect(hbAutoReview.classify("rg -n foo src")).toBe("exclusive");

		const hbAllowRule = createAuthorizerFixture({
			autoLaunch: false,
			shellPath: `${homebrewBin}:${systemPath}`,
			launchRules: new LaunchRuleStore(makeTempDir("codelia-allow-rules-")),
			policy: () => ({
				version: "v1",
				allow: [{ tool: "shell", command: "rg *" }],
			}),
		});
		// Execute once to warm the shell builtin-name cache without running any
		// `spawnSync` builtin probe during preflight.
		await hbAllowRule.authorizer(
			{
				source: "rg -n foo src",
				cwd: hbAllowRule.root,
				origin: "parent_agent",
			},
			async (admission) => {
				admission();
				return "ok";
			},
		);
		expect(hbAllowRule.counts().confirmCalls).toBe(0);
		expect(hbAllowRule.classify("rg -n foo src")).toEqual(
			SHELL_SHARED_CONCURRENCY,
		);

		// Saved LaunchRuleStore rule: verify preflight authority hash matches execute!
		const ruleStoreDir = makeTempDir("codelia-launch-rules-");
		const launchRules = new LaunchRuleStore(ruleStoreDir);
		const savedFixtureRoot = makeTempDir("codelia-saved-rule-root-");
		writeFileSync(path.join(savedFixtureRoot, "a.txt"), "foo\n", "utf8");
		mkdirSync(path.join(savedFixtureRoot, "src"), { recursive: true });
		const { backend: saveBackend } = createFakeBackend();
		let savedOnce = false;
		const saveConfirm: ApprovalService = {
			available: () => true,
			confirm: async (request) => {
				savedOnce = true;
				return { requestId: request.requestId, choice: "save_session" };
			},
		};
		const savedAuthorizer = createShellAuthorizer({
			root: savedFixtureRoot,
			backend: saveBackend,
			dispatcher: new ApprovalDispatcher({ confirmation: saveConfirm }),
			sandboxMode: "workspace-write",
			shellPath: `${homebrewBin}:${systemPath}`,
			launchRules,
			resolveSource: createCleanBashResolver("bash"),
		});
		// Before saving: exclusive
		expect(
			await savedAuthorizer.classifyConcurrency?.({
				source: "rg -n foo src",
				cwd: savedFixtureRoot,
				origin: "parent_agent",
			}),
		).toBe("exclusive");
		// Run once with save_session
		await savedAuthorizer(
			{
				source: "rg -n foo src",
				cwd: savedFixtureRoot,
				origin: "parent_agent",
			},
			async (admission) => {
				admission();
				return "done";
			},
		);
		expect(savedOnce).toBe(true);
		// After saving: preflight matches saved rule via computeLaunchEnvironmentId!
		expect(
			await savedAuthorizer.classifyConcurrency?.({
				source: "rg -n foo src",
				cwd: savedFixtureRoot,
				origin: "parent_agent",
			}),
		).toEqual(SHELL_SHARED_CONCURRENCY);

		// 2. Full-access mode: always exclusive (neither confined nor immediate)
		const fullAccess = createAuthorizerFixture({
			sandboxMode: "full-access",
			autoLaunch: true,
			shellPath: `${homebrewBin}:${systemPath}`,
		});
		expect(fullAccess.classify("rg -n foo src")).toBe("exclusive");
		expect(fullAccess.classify("cat a.txt")).toBe("exclusive");

		// 3. Readonly mode: investigation profile allows shared
		const readonlyFixture = createAuthorizerFixture({
			sandboxMode: "readonly",
			autoLaunch: false,
		});
		expect(readonlyFixture.classify("cat a.txt")).toEqual(
			SHELL_SHARED_CONCURRENCY,
		);

		// 4. PATH hijacking (`cat` overridden in PATH ahead of /bin/cat)
		const hijackAutoLaunch = createAuthorizerFixture({
			autoLaunch: true,
			shellPath: `${hijackBin}:${systemPath}`,
		});
		// Safe under investigation confinement (OS sandbox blocks writes)
		expect(hijackAutoLaunch.classify("cat a.txt")).toEqual(
			SHELL_SHARED_CONCURRENCY,
		);
		const hijackNoAutoLaunch = createAuthorizerFixture({
			autoLaunch: false,
			shellPath: `${hijackBin}:${systemPath}`,
		});
		expect(hijackNoAutoLaunch.classify("cat a.txt")).toBe("exclusive");
		const hijackFullAccess = createAuthorizerFixture({
			sandboxMode: "full-access",
			autoLaunch: true,
			shellPath: `${hijackBin}:${systemPath}`,
		});
		expect(hijackFullAccess.classify("cat a.txt")).toBe("exclusive");

		// 5. Explicit deny rule overrides even confinedAutoLaunch
		const denyFixture = createAuthorizerFixture({
			autoLaunch: true,
			shellPath: `${homebrewBin}:${systemPath}`,
			policy: () => ({
				version: "v1",
				deny: [
					{ tool: "shell", command: "cat" },
					{ tool: "shell", command_glob: "wc *" },
				],
			}),
		});
		expect(denyFixture.classify("cat a.txt")).toBe("exclusive");
		expect(denyFixture.classify("wc -l a.txt")).toBe("exclusive");
		expect(denyFixture.classify("rg -n foo src")).toEqual(
			SHELL_SHARED_CONCURRENCY,
		);

		// 6. authority.investigation = false
		const noInvestigation = createAuthorizerFixture({
			autoLaunch: true,
			authority: {
				investigation: false,
				workspaceWrite: "forbid",
				stdinPipe: "forbid",
			},
		});
		expect(noInvestigation.classify("cat a.txt")).toBe("exclusive");
	});

	test("preflight is side-effect-free (no launchEnvStore mutation, no probe subprocess), honors abort/invalidation, and matches authorizer protection parity", async () => {
		clearRegisteredLaunchEnvironmentsForTests();
		const root = makeTempDir();
		writeFileSync(path.join(root, "a.txt"), "foo\n", "utf8");
		let currentContext = "ctx-1";
		let currentVersion = "v1";
		let preflightProtection: ShellProtection | undefined;
		let executeProtection: ShellProtection | undefined;
		let uncachedProbeCalls = 0;
		const fixture = createAuthorizerFixture({
			root,
			autoLaunch: false,
			context: () => currentContext,
			policy: () => ({ version: currentVersion }),
			onSupports: (protection, cached) => {
				if (cached) {
					preflightProtection = protection;
				} else {
					uncachedProbeCalls += 1;
					executeProtection = protection;
				}
			},
			supportsCached: (protection) => protection.profile !== "full-access",
		});

		const decision = fixture.classify("cat a.txt");
		expect(decision).toEqual(SHELL_SHARED_CONCURRENCY);
		// Preflight must use `supportsCached` and never call probing `supports`.
		expect(uncachedProbeCalls).toBe(0);
		expect(preflightProtection?.launchEnvId).toBeDefined();

		// Verify launchEnvStore was NOT mutated by preflight using the ACTUAL
		// `protection.launchEnvId` produced by `prepareShellAdmission`.
		const actualLaunchEnvId = preflightProtection?.launchEnvId ?? "";
		expect(() => resolveRegisteredLaunchBundle(actualLaunchEnvId)).toThrow(
			"missing_launch_environment",
		);

		// Unprobed backend (`supportsCached` returns false) fails closed without
		// invoking `supports()`.
		let coldSupportsCalls = 0;
		const coldFixture = createAuthorizerFixture({
			root,
			autoLaunch: false,
			onSupports: (_protection, cached) => {
				if (!cached) coldSupportsCalls += 1;
			},
			supportsCached: () => false,
		});
		expect(coldFixture.classify("cat a.txt")).toBe("exclusive");
		expect(coldSupportsCalls).toBe(0);

		// Backend without `supportsCached` fails closed during preflight without
		// falling back to probing `supports()`.
		let omittedSupportsCalls = 0;
		const noCachedFixture = createAuthorizerFixture({
			root,
			autoLaunch: false,
			omitSupportsCached: true,
			onSupports: () => {
				omittedSupportsCalls += 1;
			},
		});
		expect(noCachedFixture.classify("cat a.txt")).toBe("exclusive");
		expect(omittedSupportsCalls).toBe(0);

		// Non-eligible mutating commands short-circuit BEFORE `candidate`,
		// `supportsCached()`, `confinedLaunchRevision()`, or `autoReviewEnabled()`.
		let mutatingSupportsCalls = 0;
		let mutatingRevisionCalls = 0;
		const shortCircuitFixture = createAuthorizerFixture({
			root,
			autoLaunch: true,
			autoReview: true,
			launchRules: new LaunchRuleStore(makeTempDir("codelia-sc-rules-")),
			onSupports: () => {
				mutatingSupportsCalls += 1;
			},
			onLaunchRevisionCheck: () => {
				mutatingRevisionCalls += 1;
			},
			supportsCached: () => true,
		});
		expect(shortCircuitFixture.classify("touch x.txt")).toBe("exclusive");
		expect(mutatingSupportsCalls).toBe(0);
		expect(mutatingRevisionCalls).toBe(0);

		// Aborted signal returns exclusive immediately.
		const aborted = new AbortController();
		aborted.abort();
		expect(fixture.classify("cat a.txt", { signal: aborted.signal })).toBe(
			"exclusive",
		);

		// Context change during evaluate/stillCurrent returns exclusive.
		let ctxReads = 0;
		const invalidatingCtx = createAuthorizerFixture({
			root,
			autoLaunch: false,
			context: () => {
				ctxReads += 1;
				return ctxReads <= 1 ? "ctx-initial" : "ctx-changed";
			},
		});
		expect(invalidatingCtx.classify("cat a.txt")).toBe("exclusive");

		// Parity check: every command classified as shared executes immediately
		// through `authorizer(...)` with zero confirmation or review prompts, and
		// produces the EXACT same `ShellProtection` (including `launchEnvId`).
		await fixture.authorizer(
			{ source: "cat a.txt", cwd: root, origin: "parent_agent" },
			async (admission) => {
				admission();
				return "ok";
			},
		);
		expect(executeProtection).toBeDefined();
		expect(JSON.stringify(preflightProtection)).toBe(
			JSON.stringify(executeProtection),
		);
		// After execute, the exact `launchEnvId` IS registered in `launchEnvStore`.
		expect(
			resolveRegisteredLaunchBundle(actualLaunchEnvId).deliveryDigest,
		).toBe(actualLaunchEnvId);

		for (const cmd of ["wc -l a.txt", "grep -n foo a.txt | head -n 5"]) {
			expect(fixture.classify(cmd)).toEqual(SHELL_SHARED_CONCURRENCY);
			await fixture.authorizer(
				{ source: cmd, cwd: root, origin: "parent_agent" },
				async (admission) => {
					admission();
					return "ok";
				},
			);
		}
		expect(fixture.counts()).toEqual({
			confirmCalls: 0,
			reviewCalls: 0,
			proposeCalls: 0,
		});
		expect(fixture.launches).toHaveLength(3);

		// Linux MXC filesystem policy parity: preflight passes `extraReadableDirs`
		// directly so `buildLinuxMxcFilesystemPolicy` succeeds with an empty store.
		clearRegisteredLaunchEnvironmentsForTests();
		const mxcPolicy: ShellProtection = {
			profile: "investigation",
			root,
			cwd: root,
			protectedPaths: [],
			readOnlyPaths: [],
			writeRoots: [],
			stdin: "closed",
			binPaths: ["/usr/bin", "/bin"],
			launchEnvId: actualLaunchEnvId,
		};
		const spec = buildLinuxMxcFilesystemPolicy(
			mxcPolicy,
			path.join(root, "s"),
			{
				skipScratchStat: true,
				extraReadableDirs: [],
			},
		);
		expect(spec.readwrite_paths.length).toBeGreaterThan(0);
		// Confirm `supportsProtectedShell(..., { preflight: true, extraReadableDirs })`
		// forwards `extraReadableDirs` to `supportsCached`.
		let receivedExtraDirs: readonly string[] | undefined;
		const { backend: mxcStyleBackend } = createFakeBackend({
			supportsCached: (_p, opts) => {
				receivedExtraDirs = opts?.extraReadableDirs;
				return true;
			},
		});
		expect(
			supportsProtectedShell(mxcStyleBackend, mxcPolicy, undefined, {
				preflight: true,
				extraReadableDirs: [root],
			}),
		).toBe(true);
		expect(receivedExtraDirs).toEqual([root]);

		// Real backend `supportsCached` must return false on fresh unprobed
		// instances without spawning synchronous probe subprocesses.
		expect(new MacSeatbeltBackend().supportsCached(mxcPolicy)).toBe(false);
		expect(
			new LinuxMxcBackend().supportsCached(mxcPolicy, {
				extraReadableDirs: [],
			}),
		).toBe(false);
		expect(new LinuxRunscBackend().supportsCached(mxcPolicy)).toBe(false);

		// Mutating policy version resets cleanly.
		currentContext = "ctx-2";
		currentVersion = "v2";
		expect(fixture.classify("cat a.txt")).toEqual(SHELL_SHARED_CONCURRENCY);
	});

	test("rejects FIFO special-file read operands as exclusive while keeping regular files shared", () => {
		if (process.platform === "win32") return;
		const root = makeTempDir("codelia-fifo-");
		writeFileSync(path.join(root, "regular.txt"), "hello\n", "utf8");
		const fifoPath = path.join(root, "stream.fifo");
		const mk = spawnSync("mkfifo", [fifoPath], { stdio: "ignore" });
		expect(mk.status).toBe(0);

		const fixture = createAuthorizerFixture({ root, autoLaunch: true });
		expect(fixture.classify("cat regular.txt")).toEqual(
			SHELL_SHARED_CONCURRENCY,
		);
		expect(fixture.classify("cat stream.fifo")).toBe("exclusive");
		expect(fixture.classify("head -n 1 stream.fifo")).toBe("exclusive");
		expect(fixture.classify("tail -n 1 stream.fifo")).toBe("exclusive");
		expect(fixture.classify("wc -l stream.fifo")).toBe("exclusive");
		expect(fixture.classify("sed -n '1p' stream.fifo")).toBe("exclusive");
		expect(fixture.classify("grep -n foo stream.fifo")).toBe("exclusive");
	});

	test("authorizeRuntimeShell preflight fails closed when snapshot is uninitialized and returns shared once initialized", async () => {
		const root = makeTempDir();
		writeFileSync(path.join(root, "a.txt"), "foo\n", "utf8");
		const { backend } = createFakeBackend();
		const state = new RuntimeState();
		state.runtimeWorkingDir = root;
		state.runtimeSandboxRoot = root;
		state.sessionId = "sess-1";
		state.setRuntimeEnvironment({
			workingDir: root,
			environment: {
				preset: "tui-local",
			},
			adapters: {
				shellPath: "/usr/bin:/bin",
			},
		});
		expect(state.shellSnapshotResolver).toBeUndefined();

		const auth = authorizeRuntimeShell(state);
		const uninitializedDecision = await auth.classifyConcurrency?.({
			source: "cat a.txt",
			cwd: root,
			origin: "parent_agent",
			owner: "sess-1",
		});
		// Fails closed when runtime snapshot is not yet initialized and does not
		// trigger a background probe during preflight.
		expect(uninitializedDecision).toBe("exclusive");
		expect(state.shellSnapshotResolver).toBeUndefined();
		expect(state.shellSnapshotInitPromise).toBeUndefined();

		// Now test the positive runtime path with an initialized snapshot epoch
		// and a verified backend: the exact same `authorizeRuntimeShell` flow
		// classifies `cat a.txt` as shared without triggering any confirmation.
		const bashExe = resolveSystemBash() ?? "/bin/bash";
		const readyEpoch: EnvironmentEpoch = {
			epochId: 1,
			mode: "system-bash",
			state: "launch-env",
			sourceShell: bashExe,
			sourceKind: "bash",
			probeMode: "none",
			createdAt: new Date().toISOString(),
			diagnostics: [],
			shell: {
				dialect: "bash",
				executable: bashExe,
				identity: "runtime-bash-id",
			},
			env: { PATH: "/usr/bin:/bin" },
			pathEnv: "/usr/bin:/bin",
			manifest: {
				dialect: "bash",
				definedFunctions: {},
				definedAliases: {},
				droppedNames: [],
				droppedReasons: {},
			},
		};
		state.shellSnapshotResolver = {
			getEpoch: () => readyEpoch,
		} as unknown as ShellSnapshotResolver;
		state.setRuntimeEnvironment({
			workingDir: root,
			environment: {
				preset: "tui-local",
			},
			adapters: {
				shellPath: "/usr/bin:/bin",
				shellProtectionBackend: backend,
			},
		});
		const readyDecision = await authorizeRuntimeShell(
			state,
		).classifyConcurrency?.({
			source: "cat a.txt",
			cwd: root,
			origin: "parent_agent",
			owner: "sess-1",
		});
		expect(readyDecision).toEqual(SHELL_SHARED_CONCURRENCY);
	});

	test("end-to-end Agent.runStream enforces shell group cap (max 2) alongside read tools (overall cap 4) and preserves order & barriers", async () => {
		const root = makeTempDir();
		writeFileSync(path.join(root, "a.txt"), "alpha\n", "utf8");
		writeFileSync(path.join(root, "b.txt"), "beta\n", "utf8");

		const state = new RuntimeState();
		state.runtimeWorkingDir = root;
		state.runtimeSandboxRoot = root;
		state.sessionId = "sess-e2e";
		state.setRuntimeEnvironment({
			workingDir: root,
			environment: {
				preset: "tui-local",
			},
			adapters: {
				approvalShellSource: createCleanBashResolver("bash"),
			},
		});

		let activeShell = 0;
		let maxConcurrentShell = 0;
		let activeTotal = 0;
		let maxConcurrentTotal = 0;
		const shellFinishes: Array<() => void> = [];
		const { backend } = createFakeBackend({
			onLaunch: (invocation, _protection, finish) => {
				activeShell += 1;
				activeTotal += 1;
				maxConcurrentShell = Math.max(maxConcurrentShell, activeShell);
				maxConcurrentTotal = Math.max(maxConcurrentTotal, activeTotal);
				const label =
					invocation.kind === "source"
						? invocation.source
						: invocation.executable;
				shellFinishes.push(() => {
					activeShell -= 1;
					activeTotal -= 1;
					finish(`ran:${label}\n`, 0);
				});
			},
		});
		const authorizer = createShellAuthorizer({
			root,
			backend,
			dispatcher: new ApprovalDispatcher({
				confirmation: {
					available: () => true,
					confirm: async (req) => ({
						requestId: req.requestId,
						choice: "allow_once",
					}),
				},
			}),
			sandboxMode: "workspace-write",
			shellPath: "/usr/bin:/bin",
			resolveSource: createCleanBashResolver("bash"),
		});

		const sandbox = await SandboxContext.create(root, {
			sandboxMode: "workspace-write",
		});
		const sandboxKey = createSandboxKey(sandbox);
		const sessionKey = createToolSessionContextKey(() => state.sessionId);

		const storageRoot = makeTempDir("codelia-e2e-storage-");
		const storagePaths = resolveStoragePaths({ rootOverride: storageRoot });
		const taskManager = new TaskManager({
			registry: new TaskRegistryStore(path.join(storageRoot, "tasks")),
		});
		const outputCacheStore = new ToolOutputCacheStoreImpl({
			paths: storagePaths,
		});
		try {
			const rawShell = createShellTool(sandboxKey, {
				authorizeShell: authorizer,
				sessionContextKey: sessionKey,
				taskManager,
				outputCacheStore,
			});
			const readGates: Array<() => void> = [];
			const rawRead = registerToolConcurrency(
				defineTool({
					name: "read",
					description: "Test gated read built-in",
					input: z.object({ file_path: z.string() }),
					execute: async (input) => {
						activeTotal += 1;
						maxConcurrentTotal = Math.max(maxConcurrentTotal, activeTotal);
						try {
							await new Promise<void>((resolve) => {
								readGates.push(resolve);
							});
							return `read:${input.file_path}`;
						} finally {
							activeTotal -= 1;
						}
					},
				}),
				() => "shared",
			);

			const approval = createRuntimeToolApproval({
				state,
				builtinNames: new Set(["shell", "read"]),
				sandboxKey,
			});
			const approvalWithoutShell = createRuntimeToolApproval({
				state,
				builtinNames: new Set(["read"]),
				sandboxKey,
			});
			const wrappedShell = approval.wrap(rawShell, "builtin", true);
			const wrappedRead = approval.wrap(rawRead, "builtin", false);

			// Verify unwrapped shell stays exclusive and wrapping the SAME rawShell
			// identity as mcp/host/client or unapproved builtin never inherits concurrency.
			const policy = createToolSchedulingPolicy();
			expect(
				await policy.classify(
					makeCall("u1", "shell", { command: "cat a.txt" }),
					rawShell,
					emptySchedulingCtx(),
				),
			).toBe("exclusive");
			for (const nonBuiltinWrapped of [
				approval.wrap(rawShell, "mcp", false),
				approval.wrap(rawShell, "mcp", true),
				approval.wrap(rawShell, "host", false),
				approval.wrap(rawShell, "host", true),
				approval.wrap(rawShell, "client", false),
				approvalWithoutShell.wrap(rawShell, "builtin", true),
			]) {
				expect(
					await policy.classify(
						makeCall("s1", "shell", { command: "cat a.txt" }),
						nonBuiltinWrapped,
						emptySchedulingCtx(),
					),
				).toBe("exclusive");
			}

			// Verify wrapped shell classifies read-only as shared(group=shell, maxParallel=2)
			// and mutating / invalid args as exclusive.
			expect(
				await policy.classify(
					makeCall("c1", "shell", { command: "cat a.txt" }),
					wrappedShell,
					emptySchedulingCtx(),
				),
			).toEqual(SHELL_SHARED_CONCURRENCY);
			expect(
				await policy.classify(
					makeCall("c2", "shell", { command: "touch x.txt" }),
					wrappedShell,
					emptySchedulingCtx(),
				),
			).toBe("exclusive");
			expect(
				await policy.classify(
					makeCall("c3", "shell", "{bad json"),
					wrappedShell,
					emptySchedulingCtx(),
				),
			).toBe("exclusive");

			// Turn 1: 3 read-only shells + 2 reads -> 2 shells + 2 reads start immediately (total 4, shell 2).
			// Wait until 2 shells and 2 reads are active, then release them so the 3rd shell runs.
			let turn = 0;
			const llm: BaseChatModel = {
				provider: "test",
				model: "test-model",
				ainvoke: async () => {
					turn += 1;
					if (turn === 1) {
						return {
							messages: [
								{
									role: "assistant",
									content: null,
									tool_calls: [
										makeCall("sh-1", "shell", { command: "cat a.txt" }),
										makeCall("sh-2", "shell", { command: "wc -l a.txt" }),
										makeCall("sh-3", "shell", { command: "pwd" }),
										makeCall("rd-1", "read", { file_path: "a.txt" }),
										makeCall("rd-2", "read", { file_path: "b.txt" }),
									],
								},
							],
						};
					}
					return {
						messages: [{ role: "assistant", content: "all done" }],
					};
				},
			};

			const agent = new Agent({
				llm,
				tools: [wrappedShell, wrappedRead],
				toolScheduling: createToolSchedulingPolicy(),
			});

			const eventOrder: string[] = [];
			const streamPromise = (async () => {
				for await (const event of agent.runStream("inspect files")) {
					if (event.type === "tool_call") {
						eventOrder.push(`call:${event.tool_call_id}`);
					} else if (event.type === "tool_result") {
						eventOrder.push(`result:${event.tool_call_id}`);
					}
				}
			})();

			// Poll until the first wave (2 shells + 2 reads) is active.
			const waitUntil = async (predicate: () => boolean) => {
				const deadline = Date.now() + 3000;
				while (!predicate()) {
					if (Date.now() > deadline) {
						throw new Error("Timed out waiting for concurrent wave");
					}
					await new Promise((resolve) => setTimeout(resolve, 5));
				}
			};

			await waitUntil(
				() => shellFinishes.length === 2 && readGates.length === 2,
			);
			// Shell group cap MUST hold at 2 while overall cap hits 4!
			expect(activeShell).toBe(2);
			expect(activeTotal).toBe(4);
			expect(maxConcurrentShell).toBe(2);
			expect(maxConcurrentTotal).toBe(4);

			// Finish second shell before first shell (out-of-order completion!)
			// and release both reads.
			shellFinishes[1]?.();
			readGates.shift()?.();
			readGates.shift()?.();

			// Now the 3rd shell should launch!
			await waitUntil(() => shellFinishes.length === 3);
			expect(maxConcurrentShell).toBe(2);

			// Finish remaining shells.
			shellFinishes[2]?.();
			shellFinishes[0]?.();

			await streamPromise;

			// Events MUST be released strictly in original tool-call order!
			expect(eventOrder).toEqual([
				"call:sh-1",
				"result:sh-1",
				"call:sh-2",
				"result:sh-2",
				"call:sh-3",
				"result:sh-3",
				"call:rd-1",
				"result:rd-1",
				"call:rd-2",
				"result:rd-2",
			]);
			expect(maxConcurrentShell).toBe(2);
			expect(maxConcurrentTotal).toBe(4);
		} finally {
			await taskManager.shutdown();
		}
	});

	test("end-to-end mixed shell turn enforces serial barrier around mutating shell calls", async () => {
		const root = makeTempDir();
		writeFileSync(path.join(root, "a.txt"), "alpha\n", "utf8");

		const state = new RuntimeState();
		state.runtimeWorkingDir = root;
		state.runtimeSandboxRoot = root;
		state.sessionId = "sess-barrier";
		state.setRuntimeEnvironment({
			workingDir: root,
			environment: {
				preset: "tui-local",
			},
			adapters: {
				approvalShellSource: createCleanBashResolver("bash"),
			},
		});

		const timeline: string[] = [];
		let active = 0;
		let concurrentDuringMutating = 0;
		const { backend } = createFakeBackend({
			onLaunch: (invocation, _protection, finish) => {
				const cmd =
					invocation.kind === "source"
						? invocation.source
						: invocation.executable;
				active += 1;
				if (cmd.startsWith("touch")) {
					concurrentDuringMutating = Math.max(concurrentDuringMutating, active);
				}
				timeline.push(`start:${cmd}`);
				setTimeout(() => {
					timeline.push(`end:${cmd}`);
					active -= 1;
					finish(`ran:${cmd}\n`, 0);
				}, 15);
			},
		});
		const authorizer = createShellAuthorizer({
			root,
			backend,
			dispatcher: new ApprovalDispatcher({
				confirmation: {
					available: () => true,
					confirm: async (req) => ({
						requestId: req.requestId,
						choice: "allow_once",
					}),
				},
			}),
			sandboxMode: "workspace-write",
			shellPath: "/usr/bin:/bin",
			resolveSource: createCleanBashResolver("bash"),
		});

		const sandbox = await SandboxContext.create(root, {
			sandboxMode: "workspace-write",
		});
		const sandboxKey = createSandboxKey(sandbox);
		const sessionKey = createToolSessionContextKey(() => state.sessionId);
		const storageRoot = makeTempDir("codelia-barrier-storage-");
		const storagePaths = resolveStoragePaths({ rootOverride: storageRoot });
		const taskManager = new TaskManager({
			registry: new TaskRegistryStore(path.join(storageRoot, "tasks")),
		});
		const outputCacheStore = new ToolOutputCacheStoreImpl({
			paths: storagePaths,
		});
		try {
			const rawShell = createShellTool(sandboxKey, {
				authorizeShell: authorizer,
				sessionContextKey: sessionKey,
				taskManager,
				outputCacheStore,
			});
			const approval = createRuntimeToolApproval({
				state,
				builtinNames: new Set(["shell"]),
				sandboxKey,
			});
			const wrappedShell = approval.wrap(rawShell, "builtin", true);

			let turn = 0;
			const llm: BaseChatModel = {
				provider: "test",
				model: "test-model",
				ainvoke: async () => {
					turn += 1;
					if (turn === 1) {
						return {
							messages: [
								{
									role: "assistant",
									content: null,
									tool_calls: [
										makeCall("m1", "shell", { command: "cat a.txt" }),
										makeCall("m2", "shell", { command: "pwd" }),
										makeCall("m3", "shell", { command: "touch out.txt" }),
										makeCall("m4", "shell", { command: "wc -l a.txt" }),
									],
								},
							],
						};
					}
					return { messages: [{ role: "assistant", content: "done" }] };
				},
			};

			const agent = new Agent({
				llm,
				tools: [wrappedShell],
				toolScheduling: createToolSchedulingPolicy(),
			});
			for await (const _event of agent.runStream("mixed shells")) {
				// drain
			}

			// `touch out.txt` MUST run strictly alone (active === 1), after both leading
			// read-only shells end and before trailing `wc -l a.txt` starts.
			expect(concurrentDuringMutating).toBe(1);
			const touchStart = timeline.indexOf("start:touch out.txt");
			const touchEnd = timeline.indexOf("end:touch out.txt");
			expect(timeline.indexOf("end:cat a.txt")).toBeLessThan(touchStart);
			expect(timeline.indexOf("end:pwd")).toBeLessThan(touchStart);
			expect(timeline.indexOf("start:wc -l a.txt")).toBeGreaterThan(touchEnd);
		} finally {
			await taskManager.shutdown();
		}
	});
});
