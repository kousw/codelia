import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeExecutionEnvironmentHost } from "../src/execution-environment";
import { ApprovalDispatcher } from "../src/permissions/dispatch";
import { analyzeShell } from "../src/permissions/shell-analysis";
import { createShellAuthorizer } from "../src/permissions/shell-approval";
import type { ProtectedShellBackend } from "../src/permissions/shell-backend";
import {
	evaluateManifestDenyTaint,
	expandSnapshotAliases,
	inspectEscalatedSnapshotFunctions,
	isInvocationBindableWithManifest,
} from "../src/permissions/user-shell/manifest-policy";
import { sanitizeShellDump } from "../src/permissions/user-shell/sanitizer";
import { resolveSystemShell } from "../src/permissions/user-shell/system-shell";
import type {
	EnvironmentEpoch,
	SnapshotManifest,
} from "../src/permissions/user-shell/types";
import { ClientConnection } from "../src/rpc/connection";
import { handleShellSnapshot } from "../src/rpc/shell-snapshot";
import { withRpcConnection } from "../src/rpc/transport";
import { RuntimeState } from "../src/runtime-state";

const makeManifest = (): SnapshotManifest => ({
	dialect: "zsh",
	definedFunctions: {
		safe_fn: {
			name: "safe_fn",
			definition: "function -- 'safe_fn' {\necho ok\n}",
			digest: "digest-safe",
			sourceFile: "/Users/example/.zshrc",
			userOwned: true,
			operations: [["echo", "ok"]],
			staticCommands: ["echo"],
			hasDynamicDispatch: false,
		},
		chain_outer: {
			name: "chain_outer",
			definition: "function -- 'chain_outer' {\nchain_inner\n}",
			digest: "digest-outer",
			sourceFile: "/Users/example/.zshrc",
			userOwned: true,
			operations: [["chain_inner"]],
			staticCommands: ["chain_inner"],
			hasDynamicDispatch: false,
		},
		chain_inner: {
			name: "chain_inner",
			definition: "function -- 'chain_inner' {\nrm -rf build\n}",
			digest: "digest-inner",
			sourceFile: "/Users/example/.zshrc",
			userOwned: true,
			operations: [["rm", "-rf", "build"]],
			staticCommands: ["rm"],
			hasDynamicDispatch: false,
		},
		git_push_fn: {
			name: "git_push_fn",
			definition:
				"function -- 'git_push_fn' {\ngit push --force origin main\n}",
			digest: "digest-gp",
			sourceFile: "/Users/example/.zshrc",
			userOwned: true,
			operations: [["git", "push", "--force", "origin", "main"]],
			staticCommands: ["git"],
			hasDynamicDispatch: false,
		},
		forward_git: {
			name: "forward_git",
			definition: "function -- 'forward_git' {\ngit \"$@\"\n}",
			digest: "digest-fwd",
			sourceFile: "/Users/example/.zshrc",
			userOwned: true,
			operations: [["git", "$@"]],
			staticCommands: ["git"],
			hasDynamicDispatch: true,
		},
		dynamic_fn: {
			name: "dynamic_fn",
			definition: "function -- 'dynamic_fn' {\neval \"$1\"\n}",
			digest: "digest-dyn",
			sourceFile: "/Users/example/.zshrc",
			userOwned: true,
			operations: [["eval", "$1"]],
			staticCommands: ["eval"],
			hasDynamicDispatch: true,
		},
		unverified_fn: {
			name: "unverified_fn",
			definition: "function -- 'unverified_fn' {\necho hi\n}",
			digest: "digest-unverified",
			userOwned: false,
			operations: [["echo", "hi"]],
			staticCommands: ["echo"],
			hasDynamicDispatch: false,
		},
	},
	definedAliases: {
		gs: {
			name: "gs",
			value: "git status -sb",
			simpleWords: ["git", "status", "-sb"],
			digest: "digest-gs",
			operations: [["git", "status", "-sb"]],
			staticCommands: ["git"],
			hasDynamicDispatch: false,
		},
		gs2: {
			name: "gs2",
			value: "gs",
			simpleWords: ["gs"],
			digest: "digest-gs2",
			operations: [["gs"]],
			staticCommands: ["gs"],
			hasDynamicDispatch: false,
		},
		cyc_a: {
			name: "cyc_a",
			value: "cyc_b",
			simpleWords: ["cyc_b"],
			digest: "digest-ca",
			operations: [["cyc_b"]],
			staticCommands: ["cyc_b"],
			hasDynamicDispatch: false,
		},
		cyc_b: {
			name: "cyc_b",
			value: "cyc_a",
			simpleWords: ["cyc_a"],
			digest: "digest-cb",
			operations: [["cyc_a"]],
			staticCommands: ["cyc_a"],
			hasDynamicDispatch: false,
		},
		complex_al: {
			name: "complex_al",
			value: "git log | head -n 5",
			digest: "digest-complex",
			operations: [
				["git", "log"],
				["head", "-n", "5"],
			],
			staticCommands: ["git", "head"],
			hasDynamicDispatch: false,
		},
		alias_to_chain: {
			name: "alias_to_chain",
			value: "chain_outer",
			simpleWords: ["chain_outer"],
			digest: "digest-a2c",
			operations: [["chain_outer"]],
			staticCommands: ["chain_outer"],
			hasDynamicDispatch: false,
		},
	},
	droppedNames: [],
	droppedReasons: {},
});

describe("shell-analysis zsh and posix dialect support", () => {
	test("parses ordinary zsh and posix pipelines/chains", () => {
		const zshOk = analyzeShell({
			kind: "source",
			executable: "/bin/zsh",
			dialect: "zsh",
			options: ["-f", "-c"],
			source: "git status && echo done",
		});
		expect(zshOk.opaque).toBe(false);
		expect(zshOk.operations.map((op) => op.argv)).toEqual([
			["git", "status"],
			["echo", "done"],
		]);

		const posixOk = analyzeShell({
			kind: "source",
			executable: "/bin/sh",
			dialect: "posix",
			options: ["-c"],
			source: "ls -la",
		});
		expect(posixOk.opaque).toBe(false);
		expect(posixOk.operations[0]?.argv).toEqual(["ls", "-la"]);
	});

	test("marks zsh dynamic syntax and prefix modifiers as opaque", () => {
		for (const source of [
			"ls *(e:'echo pwn':)",
			"echo ${(e)x}",
			"cat =(ls)",
			"=ls -la",
			"noglob ls",
			"repeat 2 echo hi",
		]) {
			const res = analyzeShell({
				kind: "source",
				executable: "/bin/zsh",
				dialect: "zsh",
				options: ["-f", "-c"],
				source,
			});
			expect(res.opaque).toBe(true);
		}
	});

	test("marks brace expansion loops opaque in posix dialect", () => {
		const res = analyzeShell({
			kind: "source",
			executable: "/bin/sh",
			dialect: "posix",
			options: ["-c"],
			source: "for x in {a,b}; do echo $x; done",
		});
		expect(res.opaque).toBe(true);
	});
});

describe("manifest alias expansion, selective binding, deny-taint, and Auto Review eligibility", () => {
	test("expands simple aliases up to depth 4 and flags complex or cyclic aliases", () => {
		const manifest = makeManifest();

		const expanded = expandSnapshotAliases(
			[{ argv: ["gs2", "--porcelain"], span: [0, 15] }],
			manifest,
		);
		expect(expanded.complexOrCyclicAlias).toBe(false);
		expect(expanded.operations[0]?.argv).toEqual([
			"git",
			"status",
			"-sb",
			"--porcelain",
		]);
		expect(expanded.expandedAliases).toEqual(["gs", "gs2"]);

		const cyclic = expandSnapshotAliases(
			[{ argv: ["cyc_a"], span: [0, 5] }],
			manifest,
		);
		expect(cyclic.complexOrCyclicAlias).toBe(true);

		const complex = expandSnapshotAliases(
			[{ argv: ["complex_al"], span: [0, 10] }],
			manifest,
		);
		expect(complex.complexOrCyclicAlias).toBe(true);

		// Quoted command word must NOT be alias-expanded
		const quotedAnalysis = analyzeShell({
			kind: "source",
			executable: "/bin/zsh",
			dialect: "zsh",
			options: ["-f", "-c"],
			source: '"gs" --porcelain',
		});
		expect(quotedAnalysis.operations[0]?.headQuoted).toBe(true);
		const quotedExpanded = expandSnapshotAliases(
			quotedAnalysis.operations,
			manifest,
		);
		expect(quotedExpanded.expandedAliases).toEqual([]);
		expect(quotedExpanded.operations[0]?.argv).toEqual(["gs", "--porcelain"]);
	});

	test("multiline alias is never classified as simpleWords", async () => {
		const sanitized = await sanitizeShellDump({
			dump: {
				dialect: "bash",
				env: {},
				builtins: new Set(),
				hooks: new Set(),
				aliases: { multi: "echo safe\nrm -rf /" },
				functions: {},
				diagnostics: [],
			},
			dialect: "bash",
			shellExecutable: "/bin/bash",
			dryRun: async () => true,
		});
		expect(
			sanitized.manifest.definedAliases.multi?.simpleWords,
		).toBeUndefined();
		const expanded = expandSnapshotAliases(
			[{ argv: ["multi"], span: [0, 5] }],
			sanitized.manifest,
		);
		expect(expanded.complexOrCyclicAlias).toBe(true);
	});

	test("keeps non-shadowed commands bindable while marking shadowed commands non-bindable", () => {
		const manifest = makeManifest();
		expect(
			isInvocationBindableWithManifest(
				[{ argv: ["git", "status"], span: [0, 10] }],
				manifest,
			),
		).toBe(true);
		expect(
			isInvocationBindableWithManifest(
				[{ argv: ["safe_fn"], span: [0, 7] }],
				manifest,
			),
		).toBe(false);
		expect(
			isInvocationBindableWithManifest(
				[{ argv: ["gs"], span: [0, 2] }],
				manifest,
			),
		).toBe(false);
	});

	test("evaluates transitive deny-taint at dispatch time across alias -> fn -> fn and dynamic dispatch", () => {
		const manifest = makeManifest();
		const denyRm = [{ tool: "bash", command: "rm" }] as const;

		// Transitive alias -> chain_outer -> chain_inner -> rm is tainted!
		const transitive = evaluateManifestDenyTaint(
			[{ argv: ["alias_to_chain"], span: [0, 14] }],
			manifest,
			denyRm,
		);
		expect(transitive.tainted).toBe(true);
		expect(transitive.reason).toBe("matches_deny_rule");

		// Dynamic dispatch inside function is tainted whenever any shell deny rule is active!
		const dynamic = evaluateManifestDenyTaint(
			[{ argv: ["dynamic_fn", "echo hi"], span: [0, 18] }],
			manifest,
			denyRm,
		);
		expect(dynamic.tainted).toBe(true);
		expect(dynamic.reason).toBe("dynamic_dispatch_in_snapshot");

		// Unrelated user function remains allowed!
		const safe = evaluateManifestDenyTaint(
			[{ argv: ["safe_fn"], span: [0, 7] }],
			manifest,
			denyRm,
		);
		expect(safe.tainted).toBe(false);

		// Argument-bearing deny rule (`git push`) blocks function invoking `git push --force`!
		const denyGitPush = [{ tool: "bash", command: "git push" }] as const;
		const subcommandBlocked = evaluateManifestDenyTaint(
			[{ argv: ["git_push_fn"], span: [0, 11] }],
			manifest,
			denyGitPush,
		);
		expect(subcommandBlocked.tainted).toBe(true);
		expect(subcommandBlocked.reason).toBe("matches_deny_rule");

		// Forwarding wrapper `forward_git () { git "$@"; }` is also tainted under active deny rule!
		const forwardedBlocked = evaluateManifestDenyTaint(
			[{ argv: ["forward_git", "push", "--force"], span: [0, 25] }],
			manifest,
			denyGitPush,
		);
		expect(forwardedBlocked.tainted).toBe(true);
		expect(forwardedBlocked.reason).toBe("dynamic_dispatch_in_snapshot");

		// With no active deny rules, even dynamic_fn is not tainted.
		const noDeny = evaluateManifestDenyTaint(
			[{ argv: ["dynamic_fn", "echo hi"], span: [0, 18] }],
			manifest,
			[],
		);
		expect(noDeny.tainted).toBe(false);
	});

	test("allows user-owned static snapshot functions for escalated Auto Review, surfaces transitive operations, and blocks unverified/dynamic ones", () => {
		const manifest = makeManifest();
		const ok = inspectEscalatedSnapshotFunctions(
			[{ argv: ["safe_fn"], span: [0, 7] }],
			manifest,
		);
		expect(ok.allEligibleForAutoReview).toBe(true);
		expect(ok.invokedFunctions.map((fn) => fn.name)).toEqual(["safe_fn"]);
		expect(ok.transitiveOperations.map((op) => op.argv)).toEqual([
			["echo", "ok"],
		]);

		const chain = inspectEscalatedSnapshotFunctions(
			[{ argv: ["chain_outer"], span: [0, 11] }],
			manifest,
		);
		expect(chain.allEligibleForAutoReview).toBe(true);
		expect(chain.transitiveOperations.map((op) => op.argv)).toContainEqual([
			"rm",
			"-rf",
			"build",
		]);

		const unverified = inspectEscalatedSnapshotFunctions(
			[{ argv: ["unverified_fn"], span: [0, 13] }],
			manifest,
		);
		expect(unverified.allEligibleForAutoReview).toBe(false);

		const dynamic = inspectEscalatedSnapshotFunctions(
			[{ argv: ["dynamic_fn"], span: [0, 10] }],
			manifest,
		);
		expect(dynamic.allEligibleForAutoReview).toBe(false);
	});

	test("createShellAuthorizer blocks subcommand deny inside snapshot function and blocks Auto Review on transitive destructive function", async () => {
		const workspace = realpathSync(
			mkdtempSync(path.join(os.tmpdir(), "codelia-auth-snap-")),
		);
		const storageRoot = realpathSync(
			mkdtempSync(path.join(os.tmpdir(), "codelia-auth-store-")),
		);
		const fakeHome = realpathSync(
			mkdtempSync(path.join(os.tmpdir(), "codelia-auth-home-")),
		);
		const prevEnv = {
			HOME: process.env.HOME,
			CODELIA_LAYOUT: process.env.CODELIA_LAYOUT,
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
			XDG_DATA_HOME: process.env.XDG_DATA_HOME,
			XDG_STATE_HOME: process.env.XDG_STATE_HOME,
			XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
			CODELIA_CONFIG_PATH: process.env.CODELIA_CONFIG_PATH,
		};
		process.env.HOME = fakeHome;
		process.env.CODELIA_LAYOUT = "xdg";
		process.env.XDG_CONFIG_HOME = path.join(storageRoot, "config");
		process.env.XDG_DATA_HOME = path.join(storageRoot, "data");
		process.env.XDG_STATE_HOME = path.join(storageRoot, "state");
		process.env.XDG_CACHE_HOME = path.join(storageRoot, "cache");
		process.env.CODELIA_CONFIG_PATH = path.join(
			storageRoot,
			"config",
			"codelia",
			"config.json",
		);
		try {
			const bash = resolveSystemShell("bash");
			if (!bash) return;
			const manifest: SnapshotManifest = {
				...makeManifest(),
				dialect: "bash",
			};
			const epoch: EnvironmentEpoch = {
				epochId: 1,
				mode: "user-snapshot",
				state: "full-snapshot",
				shell: bash,
				sourceShell: bash.executable,
				sourceKind: "bash",
				probeMode: "confined",
				env: { LANG: "en_US.UTF-8" },
				pathEnv: "/usr/bin:/bin",
				manifest,
				restoreScript: "git_push_fn ()\n{\n  git push --force\n}\n",
				restoreDigest: "a".repeat(64),
				createdAt: new Date().toISOString(),
				diagnostics: [],
			};
			const fakeBackend: ProtectedShellBackend = {
				supportsReadOnlyPaths: true,
				supportsHomeDotProtection: true,
				supportsCommandBinding: true,
				supports: () => true,
				launch: () => {
					throw new Error("should not launch");
				},
			};
			let reviewCalled = false;
			let confirmCalled = false;
			const dispatcher = new ApprovalDispatcher({
				review: {
					categories: ["local_shell"],
					buildEvidence: async () => "evidence",
					review: async (_packet, _signal, request) => {
						reviewCalled = true;
						return {
							request_id: request.id,
							decision: "allow_once",
							reason: "safe user function",
						};
					},
				},
				confirmation: {
					available: () => true,
					confirm: async ({ requestId }) => {
						confirmCalled = true;
						return { requestId, choice: "deny_stop" };
					},
				},
			});
			const authorizeDeny = createShellAuthorizer({
				root: workspace,
				sandboxMode: "readonly",
				authority: {
					investigation: true,
					workspaceWrite: "forbid",
					stdinPipe: "forbid",
				},
				backend: fakeBackend,
				dispatcher,
				shellEpoch: epoch,
				policy: () => ({
					allow: [],
					deny: [{ tool: "bash", command: "git push" }],
				}),
			});

			// 1) git_push_fn is blocked immediately by deny rule without asking reviewer or user
			let denyErr: unknown;
			try {
				await authorizeDeny(
					{
						cwd: workspace,
						origin: "parent_agent",
						source: "git_push_fn",
					},
					async () => "ok",
				);
			} catch (error) {
				denyErr = error;
			}
			expect(String(denyErr)).toContain("denied");
			expect(reviewCalled).toBe(false);
			expect(confirmCalled).toBe(false);

			const authorizeEscalated = createShellAuthorizer({
				root: workspace,
				sandboxMode: "workspace-write",
				authority: {
					investigation: true,
					workspaceWrite: "granted",
					stdinPipe: "forbid",
				},
				backend: fakeBackend,
				escalationBackend: fakeBackend,
				dispatcher,
				autoReviewEnabled: () => true,
				shellEpoch: epoch,
				policy: () => ({
					allow: [],
					deny: [{ tool: "bash", command: "git push" }],
				}),
			});

			// 2) Escalated chain_outer (calls rm -rf build) must skip Auto Review and go straight to user confirmation!
			let escalateErr: unknown;
			try {
				await authorizeEscalated(
					{
						cwd: workspace,
						origin: "parent_agent",
						source: "chain_outer",
						escalation: "unsandboxed",
					},
					async () => "ok",
				);
			} catch (error) {
				escalateErr = error;
			}
			expect(escalateErr).toBeDefined();
			expect(reviewCalled).toBe(false);
			expect(confirmCalled).toBe(true);

			// 3) Contrast: escalated safe_fn (user-owned, static, non-destructive `echo ok`) IS eligible for Auto Review!
			reviewCalled = false;
			confirmCalled = false;
			const okResult = await authorizeEscalated(
				{
					cwd: workspace,
					origin: "parent_agent",
					source: "safe_fn",
					escalation: "unsandboxed",
				},
				async () => "ran",
			);
			expect(okResult).toBe("ran");
			expect(reviewCalled).toBe(true);
			expect(confirmCalled).toBe(false);
		} finally {
			for (const [key, value] of Object.entries(prevEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(workspace, { recursive: true, force: true });
			rmSync(storageRoot, { recursive: true, force: true });
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	test("createShellAuthorizer handles custom non-standard shell dialects without throwing TypeError", async () => {
		const workspace = realpathSync(
			mkdtempSync(path.join(os.tmpdir(), "codelia-fixture-dialect-")),
		);
		const storageRoot = realpathSync(
			mkdtempSync(path.join(os.tmpdir(), "codelia-fixture-storage-")),
		);
		const prevEnv = {
			CODELIA_LAYOUT: process.env.CODELIA_LAYOUT,
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
			XDG_DATA_HOME: process.env.XDG_DATA_HOME,
			XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
			XDG_STATE_HOME: process.env.XDG_STATE_HOME,
		};
		process.env.CODELIA_LAYOUT = "xdg";
		process.env.XDG_CONFIG_HOME = path.join(storageRoot, "config");
		process.env.XDG_DATA_HOME = path.join(storageRoot, "data");
		process.env.XDG_CACHE_HOME = path.join(storageRoot, "cache");
		process.env.XDG_STATE_HOME = path.join(storageRoot, "state");
		try {
			const refusingBackend: ProtectedShellBackend = {
				supportsReadOnlyPaths: true,
				supports: () => true,
				supportsInvocation: () => false,
				launch: () => {
					throw new Error("should not launch");
				},
			};
			const authorize = createShellAuthorizer({
				root: workspace,
				sandboxMode: "readonly",
				backend: refusingBackend,
				resolveSource: (source) => ({
					kind: "source",
					source,
					executable: realpathSync(process.execPath),
					options: [],
					dialect: "fixture" as unknown as "bash",
				}),
			});
			await expect(
				authorize(
					{
						cwd: workspace,
						origin: "parent_agent",
						source: "printf ok",
					},
					async () => "ok",
				),
			).rejects.toThrow("sandbox_unavailable");
		} finally {
			for (const [key, value] of Object.entries(prevEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(workspace, { recursive: true, force: true });
			rmSync(storageRoot, { recursive: true, force: true });
		}
	});
});

describe("execution environment description and shell.snapshot RPC lifecycle", () => {
	test("reports actual resolved POSIX shell when user shell is fish", () => {
		const epoch: Pick<
			EnvironmentEpoch,
			"shell" | "sourceShell" | "sourceKind" | "state"
		> = {
			shell: {
				dialect: "bash",
				executable: "/bin/bash",
				identity: "1:2:3:4",
			},
			sourceShell: "/opt/homebrew/bin/fish",
			sourceKind: "non-posix",
			state: "env-only",
		};
		const info = describeExecutionEnvironmentHost("workspace-write", epoch);
		expect(info.shellExecution).toContain("/bin/bash --noprofile --norc -c");
		expect(info.shellExecution).toContain(
			"env harvested from /opt/homebrew/bin/fish",
		);
		expect(info.bashSyntaxGuaranteed).toBe(true);

		const zshInfo = describeExecutionEnvironmentHost("workspace-write", {
			...epoch,
			shell: { dialect: "zsh", executable: "/bin/zsh", identity: "1:2:3:4" },
			sourceShell: "/bin/zsh",
			sourceKind: "zsh",
			state: "full-snapshot",
		});
		expect(zshInfo.shellExecution).toContain("/bin/zsh -f -c");
		expect(zshInfo.bashSyntaxGuaranteed).toBe(false);
	});

	test("shell.snapshot.set_mode switches mode and bumps approvalAuthorityGeneration", async () => {
		if (process.platform === "win32") return;
		const dir = realpathSync(
			mkdtempSync(path.join(os.tmpdir(), "codelia-rpc-snap-")),
		);
		const configPath = path.join(dir, "config.json");
		writeFileSync(configPath, JSON.stringify({ version: 1 }));
		const prevConfig = process.env.CODELIA_CONFIG_PATH;
		process.env.CODELIA_CONFIG_PATH = configPath;
		try {
			const sent: string[] = [];
			const connection = new ClientConnection({
				write: (chunk) => {
					sent.push(chunk);
					return true;
				},
			});
			const state = new RuntimeState(connection);
			const initialGen = state.approvalAuthorityGeneration;

			await withRpcConnection(connection, async () => {
				await handleShellSnapshot(state, "req-1", "shell.snapshot.status", {});
				expect(sent.length).toBe(1);

				await handleShellSnapshot(state, "req-2", "shell.snapshot.set_mode", {
					mode: "system-bash",
				});
			});
			expect(state.approvalAuthorityGeneration).toBeGreaterThan(initialGen);
			const last = JSON.parse(sent.at(-1) ?? "{}") as {
				result?: { mode?: string; dialect?: string };
			};
			expect(last.result?.mode).toBe("system-bash");
			expect(last.result?.dialect).toBe("bash");
		} finally {
			if (prevConfig === undefined) delete process.env.CODELIA_CONFIG_PATH;
			else process.env.CODELIA_CONFIG_PATH = prevConfig;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
