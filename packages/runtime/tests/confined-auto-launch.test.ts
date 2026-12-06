import { expect, test } from "bun:test";
import { once } from "node:events";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import type { ToolContext } from "@codelia/core";
import type { SandboxMode } from "@codelia/shared-types";
import { resolveStoragePaths, TaskRegistryStore } from "@codelia/storage";
import type { Confirmation } from "../src/permissions/dispatch";
import { runtimeLocalAutoReview } from "../src/permissions/local-reviewer";
import { authorizeRuntimeShell } from "../src/permissions/runtime-approval";
import type { ShellApprovalInput } from "../src/permissions/shell-approval";
import {
	MacSeatbeltBackend,
	type ProtectedShellBackend,
	type ShellChild,
	type ShellProtection,
} from "../src/permissions/shell-backend";
import { RuntimeState } from "../src/runtime-state";
import { createSandboxKey, SandboxContext } from "../src/sandbox/context";
import { TaskManager } from "../src/tasks";
import { createShellTool } from "../src/tools/shell";
import { fixtureShellBackend } from "./fixtures/approval";
import { workspaceBinding } from "./fixtures/subagent-worktree";

const context: ToolContext = {
	deps: {},
	resolve: async (key) => key.create(),
};

const withShell = async (
	backend: ProtectedShellBackend,
	run: (fixture: Awaited<ReturnType<typeof setupShell>>) => Promise<void>,
) => {
	const root = await realpath(
		await mkdtemp(path.join(tmpdir(), "codelia-in-sandbox-")),
	);
	const layout = process.env.CODELIA_LAYOUT;
	const configHome = process.env.XDG_CONFIG_HOME;
	const fetcher = globalThis.fetch;
	const tasks = new TaskManager({
		registry: new TaskRegistryStore(path.join(root, "tasks")),
	});
	try {
		process.env.CODELIA_LAYOUT = "xdg";
		process.env.XDG_CONFIG_HOME = path.join(root, "config");
		let requests = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requests++;
				throw new Error(
					"Unexpected provider call in the confined launch fixture",
				);
			},
			{ preconnect: fetcher.preconnect },
		);
		await run(await setupShell(root, backend, tasks, () => requests));
	} finally {
		globalThis.fetch = fetcher;
		for (const [key, value] of Object.entries({
			CODELIA_LAYOUT: layout,
			XDG_CONFIG_HOME: configHome,
		})) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await tasks.shutdown();
		await rm(root, { recursive: true, force: true });
	}
};

const setupShell = async (
	root: string,
	backend: ProtectedShellBackend,
	tasks: TaskManager,
	requests: () => number,
) => {
	const workspace = path.join(root, "workspace");
	const external = path.join(root, "external");
	const bin = path.join(root, "bin");
	const config = resolveStoragePaths().configDir;
	for (const directory of [workspace, external, bin, config])
		await mkdir(directory, { mode: 0o700, recursive: true });
	for (const command of ["cargo", "rg"])
		await writeFile(
			path.join(bin, command),
			`#!/bin/sh\nprintf '%s\\n' '${command}' "$@"\n`,
			{ mode: 0o700 },
		);
	const prompts: Confirmation[] = [];
	const launches: ShellProtection[] = [];
	const state = new RuntimeState();
	const select = (enabled: boolean) => {
		const selection = runtimeLocalAutoReview(state).configuration(workspace);
		if (enabled) selection.enable();
		else selection.disable();
	};
	select(true);
	let supported = true;
	state.setRuntimeEnvironment({
		environment: { preset: "tui-local" },
		adapters: {
			shellPath: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`,
			approvalShellAuthority: {
				investigation: true,
				workspaceWrite: "granted",
				stdinPipe: "forbid",
				extraWriteCeiling: [external],
			},
			shellProtectionBackend: {
				supportsReadOnlyPaths: backend.supportsReadOnlyPaths,
				supportsHomeDotProtection: backend.supportsHomeDotProtection,
				supportsCommandBinding: backend.supportsCommandBinding,
				supports: (protection) => supported && backend.supports(protection),
				supportsInvocation: backend.supportsInvocation?.bind(backend),
				launch(invocation, protection) {
					launches.push(protection);
					return backend.launch(invocation, protection);
				},
			},
			approvalService: {
				confirm: async (request) => {
					prompts.push(request);
					return { requestId: request.requestId, choice: "deny_continue" };
				},
			},
		},
	});
	state.runtimeSandboxRoot = workspace;
	state.runtimeWorkingDir = workspace;
	state.sessionId = state.nextSessionId();
	state.beginRun("run", null, "Run the local test.");
	const authorize = authorizeRuntimeShell(state);
	const mode = (value: SandboxMode) => {
		state.sandboxMode = { value, source: "cli" };
	};
	const shell = async (command: string) => {
		const sandbox = await SandboxContext.create(workspace, {
			sandboxMode: state.sandboxMode.value,
		});
		const tool = createShellTool(createSandboxKey(sandbox), {
			authorizeShell: authorize,
			taskManager: tasks,
			outputCacheStore: null,
		});
		return tool.executeRaw(JSON.stringify({ command }), context);
	};
	return {
		authorize,
		external,
		launches,
		mode,
		prompts,
		requests,
		select,
		shell,
		state,
		workspace,
		setSupported: (value: boolean) => {
			supported = value;
		},
	};
};

const expectOrdinaryLaunches = async (
	fixture: Awaited<ReturnType<typeof setupShell>>,
) => {
	const { authorize, launches, mode, prompts, requests, shell, workspace } =
		fixture;
	for (const sandbox of ["readonly", "workspace-write"] as const) {
		mode(sandbox);
		const before = launches.length;
		expect(await shell("cargo test")).toMatchObject({
			value: { exit_code: 0, stdout: "cargo\ntest" },
		});
		expect(launches).toHaveLength(before + 1);
		await authorize(
			{
				cwd: workspace,
				origin: "parent_agent",
				argv: ["rg", "-e", "TODO", "src"],
			},
			async (admit) => {
				const child = admit();
				const stdout = text(child.stdout);
				child.stderr.resume();
				expect((await once(child, "close"))[0]).toBe(0);
				expect(await stdout).toBe("rg\n-e\nTODO\nsrc\n");
				expect(() => admit()).toThrow("approval_already_consumed");
			},
		);
		expect(launches).toHaveLength(before + 2);
		expect(
			launches
				.slice(before)
				.map(({ profile, writeRoots }) => [profile, writeRoots]),
		).toEqual(
			Array.from({ length: 2 }, () =>
				sandbox === "readonly"
					? ["investigation", []]
					: ["development", [workspace]],
			),
		);
	}
	expect(prompts).toHaveLength(0);
	expect(requests()).toBe(0);
};

test.skipIf(typeof process.geteuid !== "function")(
	"selected Auto approve launches unlisted source and argv once without a reviewer or prompt",
	() => withShell(fixtureShellBackend, expectOrdinaryLaunches),
);

test.skipIf(typeof process.geteuid !== "function")(
	"confined launch settings persist for the chosen workspace only",
	() =>
		withShell(
			fixtureShellBackend,
			async ({ external, select, state, workspace }) => {
				const status = runtimeLocalAutoReview(new RuntimeState());
				expect(status.status(workspace)).toMatchObject({
					state: "off",
					confined_launch_enabled: true,
				});
				expect(status.status(external).confined_launch_enabled).toBe(false);
				runtimeLocalAutoReview(state).configuration(external).enable();
				select(false);
				expect(status.status(workspace).confined_launch_enabled).toBe(false);
				expect(status.status(external).confined_launch_enabled).toBe(true);
			},
		),
);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
	"bound find inspection is checked against deny rules without invoking a reviewer",
	() =>
		withShell(
			fixtureShellBackend,
			async ({ authorize, launches, prompts, requests, workspace }) => {
				const input = {
					cwd: workspace,
					origin: "parent_agent",
					source: "find . -name fixture",
				} as const;
				await authorize(
					{ ...input, deny: [{ tool: "shell", command: "git push" }] },
					async (admit) => {
						const child = admit();
						child.stdout.resume();
						child.stderr.resume();
						expect((await once(child, "close"))[0]).toBe(0);
					},
				);
				await expect(
					authorize(
						{
							...input,
							deny: [
								{
									tool: "shell",
									command: `${await realpath("/usr/bin/find")} .`,
								},
							],
						},
						() => {
							throw new Error("Unexpected denied launch");
						},
					),
				).rejects.toThrow("legacy_deny_rule");
				expect(launches).toHaveLength(1);
				expect(prompts).toHaveLength(0);
				expect(requests()).toBe(0);
			},
		),
);

test.skipIf(typeof process.geteuid !== "function")(
	"confined auto launch preserves denies, host limits, manual routes and expiration",
	() =>
		withShell(fixtureShellBackend, async (fixture) => {
			const {
				authorize,
				external,
				launches,
				mode,
				prompts,
				requests,
				select,
				setSupported,
				state,
				workspace,
			} = fixture;
			const parent = {
				cwd: workspace,
				origin: "parent_agent",
				source: "cargo test",
			} as const;
			const reject = (input: ShellApprovalInput, reason: string) =>
				expect(
					authorize(input, () => {
						throw new Error("Unexpected shell admission");
					}),
				).rejects.toThrow(reason);
			await reject(
				{ ...parent, deny: [{ tool: "shell", command: "cargo test" }] },
				"legacy_deny_rule",
			);
			await reject(
				{
					cwd: workspace,
					origin: "parent_agent",
					argv: ["rg", "-e", "TODO", "src"],
					deny: [{ tool: "shell", command: "rg -e TODO" }],
				},
				"legacy_deny_rule",
			);
			await reject(
				{
					...parent,
					source: "timeout 30 env FOO=1 cargo test",
					deny: [{ tool: "shell", command: "cargo test" }],
				},
				"legacy_deny_rule",
			);
			await reject(
				{
					...parent,
					source: "bash -c 'cargo test'",
					deny: [{ tool: "shell", command: "cargo test" }],
				},
				"legacy_deny_rule",
			);
			await reject({ ...parent, cwd: external }, "outside_authority_ceiling");
			await reject({ ...parent, owner: "other-session" }, "owner_mismatch");
			await reject({ ...parent, stdin: "pipe" }, "outside_authority_ceiling");
			setSupported(false);
			await reject(parent, "sandbox_unavailable");
			setSupported(true);
			expect(prompts).toHaveLength(0);

			await reject(
				{ ...parent, additionalWriteRoots: [external] },
				"user_denied",
			);
			expect(prompts.at(-1)?.route).toMatchObject({
				kind: "human",
				reason: "additional_resources",
			});
			await reject(
				{
					...parent,
					origin: "child_agent",
					childWorkspace: workspaceBinding(
						"child",
						workspace,
						"live_workspace",
					),
					owner: state.sessionId ?? undefined,
					childSandboxCeiling: "readonly",
				},
				"user_denied",
			);
			expect(prompts.at(-1)).toMatchObject({
				origin: "child_agent",
				route: { profile: "investigation" },
			});
			mode("full-access");
			const fullAccessPromptsBefore = prompts.length;
			await authorize(parent, async (admit) => {
				const child = admit();
				child.stdout.resume();
				child.stderr.resume();
				expect((await once(child, "close"))[0]).toBe(0);
			});
			expect(prompts).toHaveLength(fullAccessPromptsBefore);
			mode("workspace-write");
			await expect(
				authorize(parent, async (admit) => {
					select(false);
					await Promise.resolve();
					admit();
				}),
			).rejects.toThrow("approval_expired");
			await reject(parent, "user_denied");
			expect(prompts.at(-1)?.route).toMatchObject({
				kind: "human",
				reason: "no_launch_rule",
			});
			expect(prompts).toHaveLength(3);
			expect(launches).toHaveLength(1);
			expect(requests()).toBe(0);
		}),
);

for (const backend of ["seatbelt", "mxc"] as const) {
	const enabled =
		backend === "mxc"
			? process.arch === "arm64" &&
				process.env.CODELIA_TEST_APPROVAL_MXC_LIVE === "1"
			: process.env.CODELIA_TEST_APPROVAL_MAC_LIVE === "1";
	test.skipIf(process.platform !== "darwin" || !enabled)(
		`confined Auto approve executes normal commands under native ${backend}`,
		() => withShell(new MacSeatbeltBackend(backend), expectOrdinaryLaunches),
	);
}

test.skipIf(typeof process.geteuid !== "function")(
	"home workspace persists Auto approve with home warning, isolates child repos, blocks agent writes and rejects symlinks",
	async () => {
		const home = await realpath(
			await mkdtemp(path.join(tmpdir(), "codelia-home-auto-approve-")),
		);
		const nestedRepo = path.join(home, "work", "repo");
		const redirectTarget = path.join(home, "elsewhere");
		try {
			await mkdir(nestedRepo, { recursive: true, mode: 0o700 });
			await mkdir(redirectTarget, { recursive: true, mode: 0o700 });
			const check = Bun.spawnSync({
				cwd: path.resolve(import.meta.dir, ".."),
				env: {
					PATH: process.env.PATH ?? "",
					HOME: home,
					USERPROFILE: home,
					CODELIA_LAYOUT: "home",
					CODELIA_SANDBOX_ROOT: home,
				},
				cmd: [
					process.execPath,
					"-e",
					`import { promises as fs } from "node:fs";
					import path from "node:path";
					import { confinedWorkspaceConfigName, runtimeLocalAutoReview } from "./src/permissions/local-reviewer";
					import { confinedAutoLaunchDirectoryName } from "./src/permissions/workspace-config-paths";
					import { createRuntimeHandlers } from "./src/rpc/handlers";
					import { RuntimeState } from "./src/runtime-state";
					import { SandboxContext } from "./src/sandbox/context";
					const home = process.argv[1];
					const nestedRepo = process.argv[2];
					const redirectTarget = process.argv[3];

					const state = new RuntimeState();
					state.runtimeWorkingDir = home;
					state.runtimeSandboxRoot = home;
					state.setUiCapabilities({ supports_pick: true });
					const messages = [];
					const pickPrompts = [];
					const origWrite = process.stdout.write.bind(process.stdout);
					const handlers = createRuntimeHandlers({
						state,
						log: () => {},
						getAgent: async () => { throw new Error("unexpected"); },
					});
					process.stdout.write = (chunk) => {
						for (const line of String(chunk).trim().split("\\n")) {
							if (!line) continue;
							const msg = JSON.parse(line);
							messages.push(msg);
							if (msg.method === "ui.pick.request") {
								pickPrompts.push(msg.params);
								const ids =
									msg.params.title === "Auto approve (this workspace)"
										? ["auto"]
										: [];
								queueMicrotask(() => {
									handlers.processMessage({
										jsonrpc: "2.0",
										id: msg.id,
										result: { ids },
									});
								});
							}
						}
						return true;
					};
					const call = async (method, params) => {
						const id = "rpc-" + messages.length + "-" + method;
						handlers.processMessage({ jsonrpc: "2.0", id, method, params });
						const deadline = Date.now() + 3000;
						while (Date.now() < deadline) {
							const found = messages.find((m) => m.id === id && !m.method);
							if (found) return found;
							await Bun.sleep(5);
						}
						throw new Error("timeout: " + method);
					};
					try {
						// Non-interactive auto shortcut rejects home directory without picker confirmation.
						const shortcutErr = await call("auto_review.configure", { action: "auto" });
						if (!shortcutErr.error?.message?.includes("interactive confirmation"))
							throw new Error("expected interactive confirmation error for home: " + JSON.stringify(shortcutErr));

						// Global default Auto must NEVER auto-enable home directory (~).
						runtimeLocalAutoReview(state).configuration(home).setGlobalDefault("auto");
						if (runtimeLocalAutoReview(new RuntimeState()).status(home).confined_launch_enabled !== false)
							throw new Error("home directory must not inherit global default Auto");
						if (runtimeLocalAutoReview(new RuntimeState()).status(nestedRepo).confined_launch_enabled !== true)
							throw new Error("nested repo should inherit global default Auto");
						runtimeLocalAutoReview(state).configuration(home).setGlobalDefault("ask");

						const enabled = await call("auto_review.configure", {});
						if (enabled.error) throw new Error("enable failed: " + JSON.stringify(enabled.error));
						if (enabled.result?.confined_launch_enabled !== true)
							throw new Error("expected confined_launch_enabled true");
						const promptMessage = pickPrompts[0]?.message ?? "";
						if (!promptMessage.includes("covers your entire home directory"))
							throw new Error("expected home warning in picker: " + promptMessage);

						// Reload in a fresh RuntimeState: home stays enabled, nested repo stays off.
						const reopened = runtimeLocalAutoReview(new RuntimeState());
						if (reopened.status(home).confined_launch_enabled !== true)
							throw new Error("expected persisted home setting");
						if (reopened.status(nestedRepo).confined_launch_enabled !== false)
							throw new Error("home setting must not inherit into nested repo");

						// Built-in SandboxContext still blocks agent writes to ~/.codelia settings.
						const sandbox = await SandboxContext.create(home, {
							protectResources: true,
							sandboxMode: "workspace-write",
						});
						const launchFile = path.join(
							home,
							".codelia",
							confinedAutoLaunchDirectoryName,
							confinedWorkspaceConfigName(home),
						);
						for (const target of [launchFile, path.join(home, ".codelia", "auto-review.json")]) {
							let blocked = false;
							try {
								sandbox.resolvePath(target, "write");
							} catch (error) {
								blocked = String(error).includes("Path is read-only");
							}
							if (!blocked) throw new Error("expected read-only protection for " + target);
						}

						// Disable works in home workspace.
						const disabled = await call("auto_review.configure", { action: "off" });
						if (disabled.error || disabled.result?.confined_launch_enabled !== false)
							throw new Error("disable failed: " + JSON.stringify(disabled));

						// Corrupted workspace launch file is reported even in a fresh RuntimeState
						// while auto-review.json itself is healthy or absent.
						await fs.writeFile(launchFile, "{ broken json", { mode: 0o600 });
						const corruptedStatus = runtimeLocalAutoReview(new RuntimeState()).status(home);
						if (
							corruptedStatus.confined_launch_enabled !== false ||
							corruptedStatus.confined_launch_issue !== "confined_launch_config_unavailable"
						)
							throw new Error(
								"expected fresh RuntimeState to report confined_launch_config_unavailable: " +
									JSON.stringify(corruptedStatus),
							);
						const corruptedStartup = runtimeLocalAutoReview(new RuntimeState()).startupStatus(home);
						if (corruptedStartup.auto_review_confined_launch_issue !== "confined_launch_config_unavailable")
							throw new Error(
								"expected startupStatus to report confined_launch_config_unavailable: " +
									JSON.stringify(corruptedStartup),
							);
						await fs.rm(launchFile, { force: true });

						// Non-default XDG_CONFIG_HOME pointing inside ~ (e.g. a checkout) must be rejected.
						process.env.CODELIA_LAYOUT = "xdg";
						process.env.XDG_CONFIG_HOME = path.join(nestedRepo, ".config");
						const nonDefaultXdgErr = await call("auto_review.configure", {});
						if (!nonDefaultXdgErr.error?.message?.includes("inside this workspace"))
							throw new Error(
								"expected non-default XDG inside ~ rejection: " +
									JSON.stringify(nonDefaultXdgErr),
							);
						process.env.CODELIA_LAYOUT = "home";
						delete process.env.XDG_CONFIG_HOME;

						// Symlinked confined-auto-launch directory reports symbolic link reason.
						await fs.rm(path.join(home, ".codelia", confinedAutoLaunchDirectoryName), {
							recursive: true,
							force: true,
						});
						await fs.symlink(
							redirectTarget,
							path.join(home, ".codelia", confinedAutoLaunchDirectoryName),
						);
						const symlinkErr = await call("auto_review.configure", {});
						if (!symlinkErr.error?.message?.includes("symbolic link"))
							throw new Error("expected symbolic link error: " + JSON.stringify(symlinkErr));

						// Symlinked ~/.codelia itself reports symbolic link reason instead of generic inside-workspace hint.
						await fs.rm(path.join(home, ".codelia"), { recursive: true, force: true });
						await fs.symlink(redirectTarget, path.join(home, ".codelia"));
						const rootSymlinkErr = await call("auto_review.configure", {});
						if (!rootSymlinkErr.error?.message?.includes("symbolic link"))
							throw new Error("expected symbolic link error: " + JSON.stringify(rootSymlinkErr));

						// Non-home workspace outside configDir keeps working even if an outer
						// parent directory (e.g. ~/.config under umask 002) is 0775.
						const xdgParent = path.join(home, "xdg-0775");
						await fs.mkdir(xdgParent, { recursive: true });
						await fs.chmod(xdgParent, 0o775);
						process.env.CODELIA_LAYOUT = "xdg";
						process.env.XDG_CONFIG_HOME = xdgParent;
						runtimeLocalAutoReview(new RuntimeState()).configuration(nestedRepo).enable();
						if (
							runtimeLocalAutoReview(new RuntimeState()).status(nestedRepo)
								.confined_launch_enabled !== true
						)
							throw new Error("expected non-home workspace under 0775 XDG parent to succeed");
					} finally {
						process.stdout.write = origWrite;
					}`,
					home,
					nestedRepo,
					redirectTarget,
				],
			});
			expect(check.stderr.toString()).toBe("");
			expect(check.exitCode).toBe(0);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	},
	10_000,
);

test.skipIf(typeof process.geteuid !== "function")(
	"workspace and global auto-approve scopes separate mode overrides, global default, and review model",
	async () => {
		const root = await realpath(
			await mkdtemp(path.join(tmpdir(), "codelia-approval-ux-")),
		);
		const layout = process.env.CODELIA_LAYOUT;
		const configHome = process.env.XDG_CONFIG_HOME;
		const cacheHome = process.env.XDG_CACHE_HOME;
		const stateHome = process.env.XDG_STATE_HOME;
		const openAiKey = process.env.OPENAI_API_KEY;
		const origWrite = process.stdout.write.bind(process.stdout);
		const origFetch = globalThis.fetch;
		try {
			process.env.CODELIA_LAYOUT = "xdg";
			process.env.XDG_CONFIG_HOME = path.join(root, "config");
			process.env.XDG_CACHE_HOME = path.join(root, "cache");
			process.env.XDG_STATE_HOME = path.join(root, "state");
			process.env.OPENAI_API_KEY = "fixture-openai-key";
			const wsA = path.join(root, "ws-a");
			const wsB = path.join(root, "ws-b");
			await mkdir(wsA, { recursive: true });
			await mkdir(wsB, { recursive: true });

			let fetchCalls = 0;
			let allowSuggestionFetch = false;
			globalThis.fetch = Object.assign(
				async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
					fetchCalls += 1;
					if (!allowSuggestionFetch) {
						throw new Error("Unexpected review model call");
					}
					const body = JSON.parse(String(init?.body ?? "{}"));
					const packet = JSON.parse(String(body.input ?? "{}"));
					return Response.json({
						status: "completed",
						output: [
							{
								type: "message",
								role: "assistant",
								content: [
									{
										type: "output_text",
										text: JSON.stringify({
											request_id: packet.request_id,
											kind: "exact",
											argv_prefix: [],
										}),
									},
								],
							},
						],
					});
				},
				{ preconnect: origFetch.preconnect },
			);

			const state = new RuntimeState();
			state.setRuntimeEnvironment({ environment: { preset: "tui-local" } });
			const fakeAgent = {} as unknown as import("@codelia/core").Agent;
			state.agent = fakeAgent;
			state.recordAgentChatRoute(fakeAgent, {
				kind: "builtin",
				provider: "openai",
			});
			state.runtimeWorkingDir = wsA;
			state.runtimeSandboxRoot = wsA;
			state.sandboxMode = { value: "workspace-write", source: "project" };
			state.setUiCapabilities({ supports_pick: true });

			const { createRuntimeHandlers } = await import("../src/rpc/handlers");
			const handlers = createRuntimeHandlers({
				state,
				log: () => {},
				getAgent: async () => {
					throw new Error("unexpected");
				},
			});

			const responses = new Map<
				string,
				{ result?: unknown; error?: unknown }
			>();
			const pickPrompts: Array<{
				title?: string;
				message?: string;
				items?: Array<{ id: string; label: string }>;
			}> = [];
			let queuedPicks: string[][] = [];
			process.stdout.write = ((chunk: string | Uint8Array) => {
				for (const line of String(chunk).trim().split("\n")) {
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "ui.pick.request") {
						pickPrompts.push(msg.params);
						const ids = queuedPicks.shift() ?? [];
						queueMicrotask(() =>
							handlers.processMessage({
								jsonrpc: "2.0",
								id: msg.id,
								result: { ids },
							}),
						);
					} else if (!msg.method && msg.id) {
						responses.set(msg.id, msg);
					}
				}
				return true;
			}) as typeof process.stdout.write;

			let seq = 0;
			const call = async (method: string, params: unknown) => {
				const id = `ux-${++seq}`;
				handlers.processMessage({ jsonrpc: "2.0", id, method, params });
				const deadline = Date.now() + 3000;
				while (!responses.has(id)) {
					if (Date.now() >= deadline) throw new Error(`timeout: ${method}`);
					await Bun.sleep(5);
				}
				return responses.get(id)!;
			};

			// 1. Fresh workspace picker shows Ask/Auto (no reset yet) and seeds Follow chat provider on Auto.
			queuedPicks = [["auto"]];
			const aAuto = await call("auto_review.configure", {});
			expect(aAuto.error).toBeUndefined();
			expect(pickPrompts[0]?.title).toBe("Auto approve (this workspace)");
			expect(pickPrompts[0]?.items?.map((item) => item.id)).toEqual([
				"ask",
				"auto",
			]);
			expect(pickPrompts[0]?.message).toContain(
				"Review model: Follow chat provider",
			);
			expect(aAuto.result).toMatchObject({
				confined_launch_enabled: true,
				confined_launch_source: "workspace",
				default_launch_mode: "ask",
				mode: "follow",
				state: "active",
			});
			expect(runtimeLocalAutoReview(state).isEnabled(wsA)).toBe(true);
			expect(runtimeLocalAutoReview(state).isEnabled(wsB)).toBe(false);

			// 2. Global review model = Off disables review calls and rule suggestions without disabling wsA confined launch.
			const { shellPolicyVersion } = await import(
				"../src/permissions/policy-index"
			);
			const buildSuggestionRequest = (workspace: string) => ({
				id: `req-suggest-${workspace}`,
				owner: state.sessionId ?? "operator",
				origin: "parent_agent" as const,
				subject: "shell" as const,
				registration: "builtin.shell/1" as const,
				authorityVersion: shellPolicyVersion(state, workspace),
				intentVersion: state.approvalContext(),
				connectionGeneration: String(state.approvalConnectionGeneration),
				runId: "run-suggest",
				input: JSON.stringify({
					invocation: {
						kind: "source",
						dialect: "bash",
						executable: "/bin/bash",
						options: ["-c"],
						source: "cargo test",
					},
					protection: {
						profile: "development",
						root: workspace,
						cwd: workspace,
						stdin: "closed",
						writeRoots: [workspace],
						protectedPaths: [],
					},
					analysis: {
						opaque: false,
						compound: false,
						operations: [{ argv: ["cargo", "test"] }],
					},
				}),
			});
			state.sessionId = state.nextSessionId();
			state.beginRun("run-suggest", null, "Suggest rule", fakeAgent);
			allowSuggestionFetch = true;
			expect(
				await runtimeLocalAutoReview(state).proposeLaunchRule(
					buildSuggestionRequest(wsA),
					["cargo", "test"],
					new AbortController().signal,
				),
			).toEqual({ kind: "exact" });
			expect(fetchCalls).toBe(1);
			state.finishRun("run-suggest");

			queuedPicks = [["review_model"], ["off"]];
			const globalOff = await call("auto_review.configure", {
				action: "global",
			});
			expect(globalOff.error).toBeUndefined();
			expect(globalOff.result).toMatchObject({
				confined_launch_enabled: true,
				confined_launch_source: "workspace",
				state: "off",
			});
			expect(runtimeLocalAutoReview(state).isEnabled(wsA)).toBe(false);
			state.beginRun("run-suggest", null, "Suggest rule", fakeAgent);
			allowSuggestionFetch = false;
			expect(
				await runtimeLocalAutoReview(state).proposeLaunchRule(
					buildSuggestionRequest(wsA),
					["cargo", "test"],
					new AbortController().signal,
				),
			).toBeUndefined();
			expect(fetchCalls).toBe(1);
			state.finishRun("run-suggest");

			// 3. Global default mode = Auto applies to wsB without clobbering Review model = Off.
			queuedPicks = [["default_mode"], ["auto"]];
			const globalAuto = await call("auto_review.configure", {
				action: "global",
			});
			expect(globalAuto.error).toBeUndefined();
			expect(runtimeLocalAutoReview(state).status(wsB)).toMatchObject({
				confined_launch_enabled: true,
				confined_launch_source: "global_default",
				default_launch_mode: "auto",
				state: "off",
			});

			// 4. Workspace B overrides to Ask; global review model & wsA stay unchanged.
			state.runtimeWorkingDir = wsB;
			state.runtimeSandboxRoot = wsB;
			state.sandboxMode = { value: "full-access", source: "project" };
			pickPrompts.length = 0;
			queuedPicks = [["ask"]];
			const bAsk = await call("auto_review.configure", {});
			expect(bAsk.error).toBeUndefined();
			expect(pickPrompts[0]?.message).toContain("Sandbox: full-access");
			expect(pickPrompts[0]?.message).toContain(
				"Auto approve settings have no effect",
			);
			expect(bAsk.result).toMatchObject({
				confined_launch_enabled: false,
				confined_launch_source: "workspace",
				default_launch_mode: "auto",
			});
			expect(
				runtimeLocalAutoReview(state).confinedLaunchRevision(wsA),
			).toBeDefined();

			// 5. Workspace B picker now offers reset ("Use global default (Auto)") and restores global default.
			state.sandboxMode = { value: "workspace-write", source: "project" };
			pickPrompts.length = 0;
			queuedPicks = [["reset"]];
			const bReset = await call("auto_review.configure", {});
			expect(bReset.error).toBeUndefined();
			expect(pickPrompts[0]?.items?.map((item) => item.id)).toEqual([
				"ask",
				"auto",
				"reset",
			]);
			expect(pickPrompts[0]?.items?.[2]?.label).toBe(
				"Use global default (Auto)",
			);
			expect(bReset.result).toMatchObject({
				confined_launch_enabled: true,
				confined_launch_source: "global_default",
				default_launch_mode: "auto",
			});

			// 5b. Cross-process reset: another runtime resets wsA (observed enabled by `state`)
			//     while global default is Ask -> `state` follows global_default Ask without fail-closed error.
			runtimeLocalAutoReview(state).configuration(wsA).setGlobalDefault("ask");
			const otherRuntime = new RuntimeState();
			runtimeLocalAutoReview(otherRuntime).configuration(wsA).resetToDefault();
			expect(runtimeLocalAutoReview(state).confinedLaunchUnavailable(wsA)).toBe(
				false,
			);
			expect(runtimeLocalAutoReview(state).status(wsA)).toMatchObject({
				confined_launch_enabled: false,
				confined_launch_source: "global_default",
				default_launch_mode: "ask",
			});
			expect(
				runtimeLocalAutoReview(state).status(wsA).confined_launch_issue,
			).toBeUndefined();
			// Restore global default = auto for step 6.
			runtimeLocalAutoReview(state).configuration(wsB).setGlobalDefault("auto");
			expect(
				runtimeLocalAutoReview(state).confinedLaunchRevision(wsB),
			).toBeDefined();

			// 5c. Corrupted workspace override file does NOT block /auto-approve global.
			const { confinedAutoLaunchDirectoryName, confinedWorkspaceConfigName } =
				await import("../src/permissions/workspace-config-paths");
			const wsALaunchPath = path.join(
				resolveStoragePaths().configDir,
				confinedAutoLaunchDirectoryName,
				confinedWorkspaceConfigName(wsA),
			);
			await writeFile(wsALaunchPath, "{corrupt-ws", { mode: 0o600 });
			state.runtimeWorkingDir = wsA;
			state.runtimeSandboxRoot = wsA;
			queuedPicks = [["review_model"], ["off"]];
			expect(
				(await call("auto_review.configure", { action: "global" })).error,
			).toBeUndefined();
			await rm(wsALaunchPath, { force: true });
			state.runtimeWorkingDir = wsB;
			state.runtimeSandboxRoot = wsB;

			// 6. Corrupted global default.json fails closed for observed global-default workspace.
			const defaultLaunchPath = path.join(
				resolveStoragePaths().configDir,
				confinedAutoLaunchDirectoryName,
				"default.json",
			);
			await writeFile(defaultLaunchPath, "{broken", { mode: 0o600 });
			expect(
				runtimeLocalAutoReview(state).confinedLaunchRevision(wsB),
			).toBeUndefined();
			expect(runtimeLocalAutoReview(state).confinedLaunchUnavailable(wsB)).toBe(
				true,
			);
			expect(runtimeLocalAutoReview(state).status(wsB)).toMatchObject({
				confined_launch_enabled: false,
				confined_launch_issue: "confined_launch_config_unavailable",
			});

			// 7. Corrupted global auto-review.json shows Review model: Unavailable in picker.
			const globalReviewPath = path.join(
				resolveStoragePaths().configDir,
				"auto-review.json",
			);
			await writeFile(globalReviewPath, "{not-json", { mode: 0o600 });
			pickPrompts.length = 0;
			queuedPicks = [[]];
			await call("auto_review.configure", {});
			expect(pickPrompts[0]?.message).toContain("Review model: Unavailable");
		} finally {
			process.stdout.write = origWrite;
			globalThis.fetch = origFetch;
			for (const [key, value] of Object.entries({
				CODELIA_LAYOUT: layout,
				XDG_CONFIG_HOME: configHome,
				XDG_CACHE_HOME: cacheHome,
				XDG_STATE_HOME: stateHome,
				OPENAI_API_KEY: openAiKey,
			})) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(typeof process.geteuid !== "function")(
	"local TUI full-access supersedes approval for shell and tools while enforcing deny rules, and worktree inherits workspace Auto",
	async () => {
		const root = await realpath(
			await mkdtemp(path.join(tmpdir(), "codelia-full-access-ux-")),
		);
		const layout = process.env.CODELIA_LAYOUT;
		const configHome = process.env.XDG_CONFIG_HOME;
		const dataHome = process.env.XDG_DATA_HOME;
		const cacheHome = process.env.XDG_CACHE_HOME;
		const stateHome = process.env.XDG_STATE_HOME;
		const openAiKey = process.env.OPENAI_API_KEY;
		const origFetch = globalThis.fetch;
		try {
			process.env.CODELIA_LAYOUT = "xdg";
			process.env.XDG_CONFIG_HOME = path.join(root, "config");
			process.env.XDG_DATA_HOME = path.join(root, "data");
			process.env.XDG_CACHE_HOME = path.join(root, "cache");
			process.env.XDG_STATE_HOME = path.join(root, "state");
			process.env.OPENAI_API_KEY = "fixture-openai-key";
			const wsOther = path.join(root, "other");
			const wsTarget = path.join(root, "target");
			await mkdir(wsOther, { recursive: true });
			await mkdir(wsTarget, { recursive: true });

			let fetchCalls = 0;
			globalThis.fetch = Object.assign(
				async () => {
					fetchCalls += 1;
					throw new Error("Unexpected reviewer call in full-access");
				},
				{ preconnect: origFetch.preconnect },
			);

			// Enable global reviewer via another workspace first.
			const otherState = new RuntimeState();
			otherState.setRuntimeEnvironment({
				environment: { preset: "tui-local" },
			});
			runtimeLocalAutoReview(otherState)
				.configuration(wsOther)
				.select({ mode: "follow" });

			const prompts: Confirmation[] = [];
			const audits: Array<{ actor: string; reason: string; subject: string }> =
				[];
			const state = new RuntimeState();
			const fakeAgent = {} as unknown as import("@codelia/core").Agent;
			state.agent = fakeAgent;
			state.recordAgentChatRoute(fakeAgent, {
				kind: "builtin",
				provider: "openai",
			});
			state.setRuntimeEnvironment({
				environment: { preset: "tui-local" },
				adapters: {
					shellPath: "/usr/bin:/bin",
					approvalAudit: (entry) => {
						audits.push({
							actor: entry.actor,
							reason: entry.reason,
							subject: entry.subject,
						});
					},
					approvalService: {
						confirm: async (request) => {
							prompts.push(request);
							return { requestId: request.requestId, choice: "deny_continue" };
						},
					},
				},
			});
			state.runtimeSandboxRoot = wsTarget;
			state.runtimeWorkingDir = wsTarget;
			state.sandboxMode = { value: "full-access", source: "project" };
			state.sessionId = state.nextSessionId();
			state.beginRun("run-fa", null, "Check uname");

			const authorize = authorizeRuntimeShell(state);
			// Ask mode in local TUI full-access: runs immediately with 0 prompts and 0 reviewer calls.
			runtimeLocalAutoReview(state).configuration(wsTarget).disable();
			const askResult = await authorize(
				{ source: "uname -s", cwd: wsTarget, origin: "parent_agent" },
				async (admit) => {
					const child = admit();
					const stdout = text(child.stdout);
					child.stderr.resume();
					expect((await once(child, "close"))[0]).toBe(0);
					return (await stdout).trim();
				},
			);
			expect(askResult.length).toBeGreaterThan(0);
			expect(prompts).toHaveLength(0);
			expect(fetchCalls).toBe(0);
			expect(audits.at(-1)).toMatchObject({
				actor: "sandbox",
				reason: "full_access_auto_allow",
			});

			// Auto mode in local TUI full-access: also runs immediately with 0 prompts and 0 reviewer calls.
			runtimeLocalAutoReview(state)
				.configuration(wsTarget)
				.select({ mode: "follow" });
			const autoResult = await authorize(
				{ source: "uname -m", cwd: wsTarget, origin: "parent_agent" },
				async (admit) => {
					const child = admit();
					const stdout = text(child.stdout);
					child.stderr.resume();
					expect((await once(child, "close"))[0]).toBe(0);
					return (await stdout).trim();
				},
			);
			expect(autoResult.length).toBeGreaterThan(0);
			expect(prompts).toHaveLength(0);
			expect(fetchCalls).toBe(0);

			// Unrelated shell deny rules (e.g. `git push`) do NOT block normal, wrapped, or indirect commands
			// like `echo`, `find`, `env`, or `bash -c 'echo inline'`.
			for (const [cmd, expectedOut] of [
				["echo ok", "ok"],
				["find . -name '*.txt'", ""],
				["env FOO=1 echo wrapped", "wrapped"],
				["bash -c 'echo inline'", "inline"],
			] as const) {
				const out = await authorize(
					{
						source: cmd,
						cwd: wsTarget,
						origin: "parent_agent",
						deny: [{ tool: "shell", command: "git push" }],
					},
					async (admit) => {
						const child = admit();
						const stdout = text(child.stdout);
						child.stderr.resume();
						expect((await once(child, "close"))[0]).toBe(0);
						return (await stdout).trim();
					},
				);
				expect(out).toBe(expectedOut);
			}
			expect(prompts).toHaveLength(0);
			expect(fetchCalls).toBe(0);

			// Explicit shell deny rules block direct, wrapper-prefixed, and inline `bash -c` invocations.
			for (const deniedCmd of [
				"git push origin main",
				"timeout 30 env FOO=1 git push origin main",
				"bash -c 'git push origin main'",
			]) {
				await expect(
					authorize(
						{
							source: deniedCmd,
							cwd: wsTarget,
							origin: "parent_agent",
							deny: [{ tool: "shell", command: "git push" }],
						},
						() => {
							throw new Error("denied command should not launch");
						},
					),
				).rejects.toThrow("legacy_deny_rule");
			}
			expect(prompts).toHaveLength(0);
			expect(fetchCalls).toBe(0);

			// Built-in tools (write with SandboxContext, webfetch, paidExternal decision) and MCP tools
			// run without confirmation in full-access, while SandboxContext workspace bounds and explicit deny rules hold.
			const { createRuntimeToolApproval } = await import(
				"../src/permissions/tool-approval"
			);
			const { SandboxContext, createSandboxKey } = await import(
				"../src/sandbox/context"
			);
			const { createWriteTool } = await import("../src/tools/write");
			const { createHash } = await import("node:crypto");
			const { defineTool } = await import("@codelia/core");
			const { z } = await import("zod");
			const targetFile = path.join(wsTarget, "note.txt");
			await writeFile(targetFile, "before");
			const sandbox = await SandboxContext.create(wsTarget, {
				sandboxMode: "full-access",
				protectResources: true,
			});
			const sandboxKey = createSandboxKey(sandbox);
			const writeTool = createWriteTool(sandboxKey);
			const webfetchTool = defineTool({
				name: "webfetch",
				description: "fixture webfetch",
				input: z.object({ url: z.string() }),
				execute: async () => "fetched",
			});
			const mcpTool = defineTool({
				name: "mcp__fixture__op",
				description: "fixture mcp",
				input: z.object({ value: z.string() }),
				execute: async () => "mcp-ok",
			});
			const deniedMcpTool = defineTool({
				name: "mcp__fixture__blocked",
				description: "fixture denied mcp",
				input: z.object({ value: z.string() }),
				execute: async () => "should-not-run",
			});
			let decisionAuthorized: unknown;
			const decisionTool = defineTool({
				name: "decision",
				description: "fixture paid external decision",
				input: z.object({ provider: z.string(), prompt: z.string() }),
				execute: async (input, ctx) => {
					const raw = JSON.stringify(input);
					decisionAuthorized = await toolApproval(
						"parent_agent",
						{
							id: "call-decision",
							type: "function",
							function: { name: "decision", arguments: raw },
						},
						raw,
						ctx,
					);
					return "decided";
				},
			});
			const toolApproval = createRuntimeToolApproval({
				state,
				sandboxKey,
				builtinNames: new Set(["write", "webfetch", "decision"]),
				deny: [{ tool: "mcp__fixture__blocked" }],
			});
			const wrappedWrite = toolApproval.wrap(writeTool, "builtin");
			const wrappedWebfetch = toolApproval.wrap(webfetchTool, "builtin");
			const wrappedMcp = toolApproval.wrap(mcpTool, "mcp");
			const wrappedBlocked = toolApproval.wrap(deniedMcpTool, "mcp");
			const wrappedDecision = toolApproval.wrap(decisionTool, "builtin", true);
			expect(
				await wrappedWrite.executeRaw(
					JSON.stringify({
						file_path: "note.txt",
						content: "after",
						expected_hash: createHash("sha256").update("before").digest("hex"),
					}),
					context,
				),
			).toMatchObject({ type: "json" });
			expect(await readFile(targetFile, "utf8")).toBe("after");
			const outsideFile = path.join(wsOther, "outside-full-access.txt");
			expect(
				await wrappedWrite.executeRaw(
					JSON.stringify({
						file_path: outsideFile,
						content: "outside-ok",
					}),
					context,
				),
			).toMatchObject({ type: "json" });
			expect(await readFile(outsideFile, "utf8")).toBe("outside-ok");
			expect(
				await wrappedWebfetch.executeRaw(
					JSON.stringify({ url: "https://example.invalid" }),
					context,
				),
			).toMatchObject({ type: "text", text: "fetched" });
			expect(
				await wrappedMcp.executeRaw(JSON.stringify({ value: "ok" }), context),
			).toMatchObject({ type: "text", text: "mcp-ok" });
			expect(
				await wrappedDecision.executeRaw(
					JSON.stringify({ provider: "openai", prompt: "choose" }),
					context,
				),
			).toMatchObject({ type: "text", text: "decided" });
			expect(decisionAuthorized).toEqual({ decision: "allow" });
			await expect(
				wrappedBlocked.executeRaw(JSON.stringify({ value: "no" }), context),
			).rejects.toThrow("legacy_deny_rule");
			expect(prompts).toHaveLength(0);
			expect(fetchCalls).toBe(0);
			state.finishRun("run-fa");

			// Worktree inheritance: Codelia-managed worktree inherits parent workspace Auto
			// even when global review model is Off; outside worktrees do not; explicit Ask overrides.
			const { execFileSync } = await import("node:child_process");
			const { WorktreeService } = await import("../src/worktree/service");
			const repo = path.join(root, "repo");
			const outsideWt = path.join(root, "repo-outside");
			await mkdir(repo, { recursive: true });
			execFileSync("git", ["init", "-q", repo]);
			execFileSync("git", [
				"-C",
				repo,
				"config",
				"user.email",
				"test@example.com",
			]);
			execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
			await writeFile(path.join(repo, "README.md"), "hello\n");
			execFileSync("git", ["-C", repo, "add", "README.md"]);
			execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
			const managed = await new WorktreeService().create({ workingDir: repo });
			const wt = managed.worktreePath;
			execFileSync("git", [
				"-C",
				repo,
				"worktree",
				"add",
				"-q",
				"--detach",
				outsideWt,
			]);

			const wtState = new RuntimeState();
			wtState.setRuntimeEnvironment({ environment: { preset: "tui-local" } });
			const local = runtimeLocalAutoReview(wtState);
			local.configuration(repo).setReviewModel({ mode: "off" });
			local.configuration(repo).enable();
			expect(local.confinedLaunchRevision(wt)).toBeDefined();
			expect(local.confinedLaunchRevision(outsideWt)).toBeUndefined();
			expect(local.isEnabled(wt)).toBe(false);
			expect(local.status(wt)).toMatchObject({
				confined_launch_enabled: true,
				confined_launch_inherited: true,
				confined_launch_source: "inherited",
				state: "off",
			});
			// Explicit Ask in child worktree overrides parent Auto, and picker fallback reports parent worktree (Auto).
			local.configuration(wt).disable();
			expect(local.confinedLaunchRevision(wt)).toBeUndefined();
			expect(local.status(wt)).toMatchObject({
				confined_launch_enabled: false,
				confined_launch_source: "workspace",
			});
			const wtConfig = local.configuration(wt);
			expect(wtConfig.fallbackMode).toBe("auto");
			expect(wtConfig.fallbackSource).toBe("inherited");
			// Stale expectedFallbackMode ("ask" when parent is actually "auto") rejects reset.
			expect(() => wtConfig.resetToDefault("ask")).toThrow(
				"review_config_changed",
			);
			// Explicit Ask on primary checkout is inherited by linked worktree even when global default is Auto.
			local.configuration(repo).setGlobalDefault("auto");
			local.configuration(repo).disable();
			local.configuration(wt).resetToDefault("ask");
			expect(local.confinedLaunchRevision(wt)).toBeUndefined();
			expect(local.status(wt)).toMatchObject({
				confined_launch_enabled: false,
				confined_launch_inherited: true,
				confined_launch_source: "inherited",
				default_launch_mode: "auto",
			});
		} finally {
			globalThis.fetch = origFetch;
			for (const [key, value] of Object.entries({
				CODELIA_LAYOUT: layout,
				XDG_CONFIG_HOME: configHome,
				XDG_DATA_HOME: dataHome,
				XDG_CACHE_HOME: cacheHome,
				XDG_STATE_HOME: stateHome,
				OPENAI_API_KEY: openAiKey,
			})) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"full-access inherits to child_agent (clamping readonly children) while keeping one-command escalation confirmed",
	async () => {
		const root = await mkdtemp(path.join(tmpdir(), "codelia-fa-bounds-"));
		try {
			const wsDir = path.join(root, "ws");
			await mkdir(wsDir, { recursive: true });
			const workspace = await realpath(wsDir);
			const launches: ShellProtection[] = [];
			const noopBackend: ProtectedShellBackend = {
				supportsReadOnlyPaths: true,
				supports: () => true,
				launch: (_, protection) => {
					launches.push(protection);
					return {} as ShellChild;
				},
			};

			// 1. child_agent inherits full-access from parent with 0 prompts, while readonly ceiling stays investigation.
			{
				const prompts: Confirmation[] = [];
				const state = new RuntimeState();
				state.setRuntimeEnvironment({
					environment: { preset: "tui-local" },
					adapters: {
						shellPath: "/usr/bin:/bin",
						shellProtectionBackend: noopBackend,
						approvalService: {
							confirm: async (request) => {
								prompts.push(request);
								return {
									requestId: request.requestId,
									choice: "deny_continue",
								};
							},
						},
					},
				});
				state.runtimeSandboxRoot = workspace;
				state.runtimeWorkingDir = workspace;
				state.sandboxMode = { value: "full-access", source: "project" };
				state.sessionId = "parent-session";
				const childWorkspace = workspaceBinding(
					"child-1",
					workspace,
					"live_workspace",
				);
				await authorizeRuntimeShell(state)(
					{
						source: "bun test",
						cwd: workspace,
						origin: "child_agent",
						owner: state.sessionId,
						childWorkspace,
					},
					(admit) => admit(),
				);
				expect(prompts).toHaveLength(0);
				expect(launches.at(-1)?.profile).toBe("full-access");

				await authorizeRuntimeShell(state)(
					{
						source: "git status",
						cwd: workspace,
						origin: "child_agent",
						owner: state.sessionId,
						childWorkspace,
						childSandboxCeiling: "readonly",
					},
					(admit) => admit(),
				);
				expect(prompts).toHaveLength(0);
				expect(launches.at(-1)?.profile).toBe("investigation");

				// A child spawned with a workspace-write ceiling never widens to full-access.
				await authorizeRuntimeShell(state)(
					{
						source: "bun test",
						cwd: workspace,
						origin: "child_agent",
						owner: state.sessionId,
						childWorkspace,
						childSandboxCeiling: "workspace-write",
					},
					(admit) => admit(),
				);
				expect(prompts).toHaveLength(0);
				expect(launches.at(-1)?.profile).toBe("development");
			}

			// 2. One-command escalation from workspace-write still requires confirmation
			// even if fullAccessAutoAllow is set on the authorizer.
			{
				const { ApprovalDispatcher } = await import(
					"../src/permissions/dispatch"
				);
				const { createShellAuthorizer } = await import(
					"../src/permissions/shell-approval"
				);
				const prompts: Confirmation[] = [];
				const dispatcher = new ApprovalDispatcher({
					confirmation: {
						confirm: async (request) => {
							prompts.push(request);
							return {
								requestId: request.requestId,
								choice: "deny_continue",
							};
						},
					},
				});
				const authorizeEscalation = createShellAuthorizer({
					root: workspace,
					backend: noopBackend,
					escalationBackend: noopBackend,
					dispatcher,
					sandboxMode: "workspace-write",
					fullAccessAutoAllow: true,
					shellPath: "/usr/bin:/bin",
				});
				await expect(
					authorizeEscalation(
						{
							source: "uname -s",
							cwd: workspace,
							origin: "parent_agent",
							escalation: "unsandboxed",
						},
						(admit) => admit(),
					),
				).rejects.toThrow("user_denied");
				expect(prompts).toHaveLength(1);
				expect(prompts[0]?.route.profile).toBe("full-access");
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"full-access deny matching handles wrapper flags, inline shell options, and skips command -v lookup",
	async () => {
		const root = await mkdtemp(path.join(tmpdir(), "codelia-fa-deny-"));
		try {
			const wsDir = path.join(root, "ws");
			await mkdir(wsDir, { recursive: true });
			const workspace = await realpath(wsDir);
			const noopBackend: ProtectedShellBackend = {
				supportsReadOnlyPaths: true,
				supports: () => true,
				launch: () => ({}) as ShellChild,
			};
			const { ApprovalDispatcher } = await import(
				"../src/permissions/dispatch"
			);
			const { createShellAuthorizer } = await import(
				"../src/permissions/shell-approval"
			);
			const makeAuthorizer = (denyCommand: string) =>
				createShellAuthorizer({
					root: workspace,
					backend: noopBackend,
					dispatcher: new ApprovalDispatcher({}),
					sandboxMode: "full-access",
					fullAccessAutoAllow: true,
					shellPath: "/usr/bin:/bin",
					policy: () => ({
						allow: [],
						deny: [{ tool: "shell", command: denyCommand }],
					}),
				});

			// `command -v git` is lookup-only and must not trigger a deny rule for `git`.
			const denyGit = makeAuthorizer("git");
			await expect(
				denyGit(
					{
						source: "command -v git",
						cwd: workspace,
						origin: "parent_agent",
					},
					(admit) => admit(),
				),
			).resolves.toBeDefined();
			await expect(
				denyGit(
					{
						source: "command -V git",
						cwd: workspace,
						origin: "parent_agent",
					},
					(admit) => admit(),
				),
			).resolves.toBeDefined();

			// Wrapper options and inline shell flags still match `deny: "git push"`.
			const denyGitPush = makeAuthorizer("git push");
			for (const source of [
				'env -S "git push origin main"',
				'env --split-string="FOO=1 git push origin main"',
				"bash -c -- 'git push origin main'",
				"bash -O extglob -c 'git push origin main'",
				"bash --rcfile /dev/null -c 'git push origin main'",
				"exec -a fake git push origin main",
				"sudo -D /tmp git push origin main",
				"/usr/bin/time -f %e git push origin main",
			]) {
				await expect(
					denyGitPush(
						{ source, cwd: workspace, origin: "parent_agent" },
						(admit) => admit(),
					),
				).rejects.toThrow("legacy_deny_rule");
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"full-access apply_patch dry_run/apply works outside workspace and SandboxContext enforces exclusive create and mode",
	async () => {
		const root = await mkdtemp(path.join(tmpdir(), "codelia-fa-patch-"));
		try {
			const wsDir = path.join(root, "ws");
			const extDir = path.join(root, "outside");
			await mkdir(wsDir, { recursive: true });
			await mkdir(extDir, { recursive: true });
			const workspace = await realpath(wsDir);
			const outside = await realpath(extDir);

			// 1. apply_patch with dry_run: true and dry_run: false succeeds outside workspace in full-access.
			const { createApplyPatchTool } = await import("../src/tools/apply-patch");
			const sandbox = await SandboxContext.create(workspace, {
				sandboxMode: "full-access",
				protectResources: true,
			});
			const outsideTarget = path.join(outside, "hello.txt");
			const patch = [
				"*** Begin Patch",
				`*** Add File: ${outsideTarget}`,
				"+hello outside",
				"*** End Patch",
			].join("\n");
			const patchTool = createApplyPatchTool(createSandboxKey(sandbox), null);
			const preview = await patchTool.executeRaw(
				JSON.stringify({ patch, dry_run: true }),
				context,
			);
			expect(preview).toMatchObject({ value: { file_count: 1 } });
			await expect(readFile(outsideTarget, "utf8")).rejects.toThrow();

			const applied = await patchTool.executeRaw(
				JSON.stringify({ patch, dry_run: false }),
				context,
			);
			expect(applied).toMatchObject({ value: { file_count: 1 } });
			expect(await readFile(outsideTarget, "utf8")).toBe("hello outside\n");

			// 2. SandboxContext full-access createSelectedFile rejects pre-existing targets and moveSelectedFile preserves mode.
			const { stat } = await import("node:fs/promises");
			const racePath = path.join(outside, "race.txt");
			const selectedMissing = sandbox.selectFile(racePath, "write");
			const boundCreate = sandbox.bindFiles([selectedMissing]);
			await writeFile(racePath, "already-there", "utf8");
			await expect(
				boundCreate.createSelectedFile(racePath, Buffer.from("new"), 0o644),
			).rejects.toThrow(
				/EEXIST|File selection changed after approval|Destination exists/u,
			);

			const srcPath = path.join(outside, "script.sh");
			const dstPath = path.join(outside, "moved-script.sh");
			await writeFile(srcPath, "#!/bin/sh\necho hi\n", { mode: 0o755 });
			const boundMove = sandbox.bindFiles([
				sandbox.selectFile(srcPath, "write", true),
				sandbox.selectFile(dstPath, "write", true),
			]);
			await boundMove.moveSelectedFile(
				srcPath,
				dstPath,
				"#!/bin/sh\necho moved\n",
				0o755,
			);
			const movedStat = await stat(dstPath);
			expect(movedStat.mode & 0o777).toBe(0o755);
			expect(await readFile(dstPath, "utf8")).toBe("#!/bin/sh\necho moved\n");
			await expect(readFile(srcPath, "utf8")).rejects.toThrow();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);
