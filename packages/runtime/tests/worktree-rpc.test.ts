import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	readFile,
	realpath,
	symlink,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
	type ParamsOf,
	type ResultOf,
	RPC_ERROR_CODE,
	type RpcResponse,
	type UiCapabilities,
	type UiPickRequestParams,
} from "@codelia/protocol";
import {
	ProjectsPolicyStore,
	resolveStoragePaths,
	SessionStateStoreImpl,
} from "@codelia/storage";
import {
	type RuntimeEnvironmentInput,
	type RuntimeHostAdapters,
	runtimeEnvironmentPresets,
} from "../src/environment";
import { LocalAutoReview } from "../src/permissions/local-reviewer";
import type { ShellProtection } from "../src/permissions/shell-backend";
import { createRuntimeHandlers } from "../src/rpc/handlers";
import type { UiRequestMethod } from "../src/rpc/protocol";
import { RuntimeState } from "../src/runtime-state";
import type { AgentTreeCoordinator } from "../src/subagents/coordinator";
import { createTools } from "../src/tools";
import { VolatileSessionStateStore } from "../src/volatile-stores";
import * as worktreeIncludes from "../src/worktree/includes";
import { WorktreeService } from "../src/worktree/service";
import { WorktreeState } from "../src/worktree/state";
import { fixtureShellBackend } from "./fixtures/approval";
import {
	controlledTree,
	owner,
	request as subagentRequest,
} from "./fixtures/subagent-worktree";
import {
	git,
	initRepo,
	withWorktreeEnv,
	withWorktreeFixture,
} from "./fixtures/worktree";

function rpcFixture(
	workspace: string,
	{
		environment,
		adapters,
		pick,
		log = () => {},
		sessions = new VolatileSessionStateStore(),
		subagents,
	}: {
		environment?: RuntimeEnvironmentInput;
		adapters?: RuntimeHostAdapters;
		pick?: (params: UiPickRequestParams) => string[];
		log?: (message: string) => void;
		sessions?: VolatileSessionStateStore | SessionStateStoreImpl;
		subagents?: AgentTreeCoordinator;
	} = {},
) {
	const state = new RuntimeState();
	state.setRuntimeEnvironment({ environment, adapters });
	state.runtimeWorkingDir = workspace;
	state.runtimeSandboxRoot = workspace;
	const { processMessage } = createRuntimeHandlers({
		state,
		log,
		sessionStateStore: sessions,
		subagents,
		getAgent: async () => {
			throw new Error("Worktree RPCs must not initialize an agent");
		},
	});
	const replies = new Map<string, (reply: RpcResponse) => void>();
	const picks: UiPickRequestParams[] = [];
	let sequence = 0;
	const write = process.stdout.write;
	process.stdout.write = ((chunk: string | Uint8Array) => {
		const msg = JSON.parse(String(chunk));
		if (msg.method === "ui.pick.request") {
			picks.push(msg.params);
			queueMicrotask(() =>
				processMessage({
					jsonrpc: "2.0",
					id: msg.id,
					result: { ids: pick?.(msg.params) ?? [] },
				}),
			);
		} else if (msg.id) {
			replies.get(msg.id)?.(msg);
		}
		return true;
	}) as typeof process.stdout.write;

	const request = (method: UiRequestMethod, params?: unknown) => {
		const id = `fixture-${++sequence}`;
		const reply = Promise.withResolvers<RpcResponse>();
		replies.set(id, reply.resolve);
		processMessage({ jsonrpc: "2.0", id, method, params });
		return reply.promise.finally(() => replies.delete(id));
	};
	const call = async <M extends UiRequestMethod>(
		method: M,
		params?: ParamsOf<M>,
	) => {
		const response = await request(method, params);
		if (response.error) throw new Error(JSON.stringify(response.error));
		return response.result as ResultOf<M>;
	};
	return {
		state,
		request,
		call,
		picks,
		initialize: (
			ui_capabilities: UiCapabilities | undefined = pick
				? { supports_pick: true, supports_structured_approval: true }
				: undefined,
		) => call("initialize", { ui_capabilities }),
		close: () => {
			process.stdout.write = write;
		},
	};
}

type Fixture = {
	base: string;
	parent: string;
	baseSha: string;
	service: WorktreeService;
	storage: ReturnType<typeof resolveStoragePaths>;
};

function withRepo(run: (fixture: Fixture) => Promise<void>) {
	return withWorktreeFixture(async ({ base, parent, baseSha }) => {
		const home = path.join(base, "home");
		await mkdir(home);
		await withWorktreeEnv(
			{ HOME: home, CODELIA_LAYOUT: "home", CODELIA_CONFIG_PATH: undefined },
			() =>
				run({
					base,
					parent,
					baseSha,
					storage: resolveStoragePaths(),
					service: new WorktreeService(),
				}),
		);
	});
}

async function withRpc(
	root: string,
	options: Parameters<typeof rpcFixture>[1],
	run: (client: ReturnType<typeof rpcFixture>) => Promise<void>,
) {
	const rpc = rpcFixture(root, options);
	try {
		await run(rpc);
	} finally {
		rpc.close();
	}
}

test("workspace verification reports the startup directory independently of Git and sandbox root", async () => {
	await withRepo(async ({ base }) => {
		const workspace = path.join(base, "no-git");
		await mkdir(workspace);
		await withRpc(workspace, {}, async (rpc) => {
			const ordinary = await rpc.request("worktree.list");
			expect(ordinary.error?.data).toMatchObject({ reason: "not_git_repo" });
			rpc.state.setRuntimeEnvironment({ workingDir: workspace });
			rpc.state.runtimeSandboxRoot = base;
			expect(await rpc.call("worktree.list", { workspace_only: true })).toEqual(
				{
					worktrees: [],
					current_workspace_root: await realpath(workspace),
				},
			);
		});
	});
});

test("worktree RPC returns a consistent canonical checkout through a symlink", async () => {
	await withRepo(async ({ base, parent }) => {
		const alias = path.join(base, "link-to-repo");
		await symlink(parent, alias, "dir");
		await withRpc(alias, {}, async (rpc) => {
			const result = await rpc.call("worktree.list");
			const root = await realpath(parent);
			expect(result.current_workspace_root).toBe(root);
			expect(result.primary_root).toBe(root);
			expect(
				result.worktrees.filter((entry) => entry.is_current),
			).toMatchObject([{ path: root, is_main: true }]);
		});
	});
});

async function writeWorktreeConfig(
	file: string,
	worktree: Record<string, unknown>,
) {
	await mkdir(path.dirname(file), { mode: 0o700, recursive: true });
	await writeFile(file, JSON.stringify({ version: 1, worktree }), {
		mode: 0o600,
	});
}

const posixTest = test.skipIf(process.platform === "win32");

posixTest(
	"worktree create reports a global include policy with unsafe ownership",
	() =>
		withRepo(async ({ parent, storage }) => {
			await writeWorktreeConfig(storage.configFile, {
				include_files: ["*.local"],
			});
			await chmod(storage.configFile, 0o662);
			await withRpc(parent, {}, async (rpc) => {
				const result = await rpc.call("worktree.create");
				expect(result.include_policy_warning).toBe("global_include_untrusted");
				expect(result.copied_files).toBeUndefined();
			});
		}),
);

posixTest("initialize mirrors verified confined Auto approve inheritance", () =>
	withRepo(async ({ parent, service }) => {
		const { worktreePath } = await service.create({ workingDir: parent });
		const reviewer = new LocalAutoReview(new RuntimeState());
		reviewer.configuration(parent).select({ mode: "follow" });
		await withRpc(worktreePath, {}, async (rpc) => {
			const result = await rpc.initialize();
			expect(result.server_capabilities).toMatchObject({
				supports_worktree_management: true,
				supports_session_list_repository: true,
			});
			const localHost = {
				auto_review_confined_launch_enabled: true,
				auto_review_confined_launch_inherited: true,
			};
			expect(result.local_host).toMatchObject(localHost);
			expect(result.tui).toMatchObject(localHost);
			expect(
				await rpc.call("auto_review.configure", { action: "status" }),
			).toMatchObject({
				confined_launch_enabled: true,
				confined_launch_inherited: true,
			});
			reviewer.configuration(worktreePath).disable();
			expect(
				(await rpc.call("auto_review.configure", { action: "status" }))
					.confined_launch_inherited,
			).toBeUndefined();
		});
	}),
);

test("embedded runtimes disable worktree operations before validating their params", () =>
	withRpc(
		"/unused",
		{
			environment: {
				contract: {
					...runtimeEnvironmentPresets["embedded-no-local-tools"],
					context: {
						...runtimeEnvironmentPresets["embedded-no-local-tools"].context,
						systemPrompt: "runtime-default",
					},
					auth: { model: "runtime-default" },
					config: { source: "disabled" },
					tools: {
						...runtimeEnvironmentPresets["embedded-no-local-tools"].tools,
						host: "disabled",
					},
					events: { live: "json-rpc" },
				},
			},
		},
		async (rpc) => {
			expect((await rpc.initialize()).server_capabilities).toMatchObject({
				supports_worktree_management: false,
				supports_session_list_repository: false,
			});
			expect(
				(await rpc.request("worktree.create", { detach: "invalid" })).error,
			).toMatchObject({
				code: RPC_ERROR_CODE.METHOD_NOT_FOUND,
				data: { reason: "worktree_management_unavailable" },
			});
			expect(
				(await rpc.request("session.list", { scope: "repository" })).error,
			).toMatchObject({ code: RPC_ERROR_CODE.INVALID_PARAMS });
		},
	));

posixTest(
	"worktree setup is skipped without a picker and repo opt-in cannot copy files",
	() =>
		withRepo(async ({ parent, baseSha }) => {
			await writeFile(path.join(parent, ".gitignore"), "*.local\n");
			git(parent, "add", ".gitignore");
			git(parent, "commit", "-m", "ignore local inputs");
			await writeFile(path.join(parent, ".worktreeinclude"), "*.local\n");
			await writeFile(path.join(parent, "settings.local"), "fixture");
			const command = "printf ready > setup-ran";
			await writeWorktreeConfig(path.join(parent, ".codelia", "config.json"), {
				use_worktreeinclude: true,
				include_files: ["*.local"],
				setup_command: command,
			});
			await withRpc(parent, {}, async (rpc) => {
				expect(
					(await rpc.request("worktree.list", { cwd: parent })).error,
				).toMatchObject({
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					data: { issues: expect.any(Array) },
				});
				const created = await rpc.call("worktree.create", {
					detach: true,
					base_ref: baseSha,
				});
				expect(created.base_sha).toBe(baseSha);
				expect(created.worktree).toMatchObject({
					head_sha: baseSha,
					detached: true,
					branch: null,
					active: false,
					dirty: false,
				});
				expect(created.setup_command).toEqual({ status: "skipped", command });
				expect(created.copied_files).toBeUndefined();
				expect(created.include_policy_warning).toBe("project_include_ignored");
				expect(rpc.picks).toHaveLength(0);
				for (const file of ["settings.local", "setup-ran"])
					expect(existsSync(path.join(created.worktree.path, file))).toBe(
						false,
					);
			});
		}),
);

posixTest(
	"the setup picker requires explicit consent and cannot grant disallowed host execution",
	() =>
		withRepo(async ({ parent, storage }) => {
			await writeFile(path.join(parent, ".gitignore"), "*.local\n");
			git(parent, "add", ".gitignore");
			git(parent, "commit", "-m", "ignore local inputs");
			await writeFile(path.join(parent, ".worktreeinclude"), "*.local\n");
			await writeFile(path.join(parent, "settings.local"), "fixture");
			await symlink("settings.local", path.join(parent, "link.local"));
			const command = [
				"printf ready",
				...Array(30).fill("# setup detail"),
				"# final\tline",
			].join("\n");
			await writeWorktreeConfig(storage.configFile, {
				use_worktreeinclude: true,
				setup_command: command,
			});
			const launches: ShellProtection[] = [];
			const backend = {
				...fixtureShellBackend,
				launch: (...args: Parameters<typeof fixtureShellBackend.launch>) => {
					launches.push(args[1]);
					return fixtureShellBackend.launch(...args);
				},
			};
			let selection: string[] = [];
			await withRpc(
				parent,
				{
					adapters: { shellProtectionBackend: backend },
					pick: () => selection,
				},
				async (rpc) => {
					for (const caps of [
						{ supports_pick: true },
						{ supports_structured_approval: true },
					]) {
						await rpc.initialize(caps);
						expect((await rpc.call("worktree.create")).setup_command).toEqual({
							status: "skipped",
							command,
						});
					}
					expect(rpc.picks).toHaveLength(0);
					await rpc.initialize();
					const declined = await rpc.call("worktree.create");
					expect(declined.setup_command).toEqual({
						status: "skipped",
						command,
					});
					expect(declined.copied_files).toEqual(["settings.local"]);
					expect(declined.skipped_files).toEqual([
						{ path: "link.local", reason: "source_unavailable" },
					]);
					expect(
						await readFile(
							path.join(declined.worktree.path, "settings.local"),
							"utf8",
						),
					).toBe("fixture");
					expect(rpc.picks[0]).toMatchObject({
						approval: true,
						message: `Config source: global\nBase commit: ${declined.base_sha}\nWorktree: ${declined.worktree.path}\nCommand:\n${command}`,
						items: [
							{ id: "run_confined", label: "Run confined (no network)" },
							{ id: "skip", label: "Skip" },
						],
					});
					expect(rpc.picks[0]?.escalation).toBeUndefined();
					selection = ["run_host"];
					const refused = await rpc.call("worktree.create");
					expect(refused.setup_command).toEqual({
						status: "failed",
						command,
						reason: "worktree_setup_host_escalation_disallowed",
					});
					expect(launches).toHaveLength(0);
					selection = ["run_confined"];
					const confined = await rpc.call("worktree.create");
					expect(confined.setup_command).toEqual({
						status: "completed",
						command,
						exit_code: 0,
						output_tail: "ready",
					});
					expect(launches).toEqual([
						expect.objectContaining({
							profile: "development",
							cwd: confined.worktree.path,
							writeRoots: [confined.worktree.path],
						}),
					]);
				},
			);
		}),
);

posixTest(
	"worktree mutations queued behind run admission report runtime_busy",
	() =>
		withRepo(async ({ parent, service }) => {
			const checkout = await service.create({ workingDir: parent });
			await withRpc(parent, {}, async (rpc) => {
				const admit = Promise.withResolvers<void>();
				const admission = rpc.state.withAdmissionLock(async () => {
					await admit.promise;
					rpc.state.beginRun("active");
				});
				const mutations = [
					rpc.request("worktree.remove", {
						target: checkout.worktreePath,
						force: true,
					}),
					rpc.request("worktree.create"),
					rpc.request("worktree.prune"),
				];
				admit.resolve();
				await admission;
				for (const reply of await Promise.all(mutations))
					expect(reply.error).toMatchObject({
						code: RPC_ERROR_CODE.RUNTIME_BUSY,
						data: { reason: "runtime_busy" },
					});
				expect((await rpc.call("worktree.list")).worktrees).toHaveLength(2);
				rpc.state.finishRun("active");
			});
		}),
);

posixTest(
	"worktree remove protects the runtime checkout without PID metadata",
	() =>
		withRepo(async ({ parent, service, storage }) => {
			const { worktreePath } = await service.create({ workingDir: parent });
			const subdir = path.join(worktreePath, "subdir");
			await mkdir(subdir);
			await new WorktreeState(storage).delete(worktreePath);
			await withRpc(subdir, {}, async (rpc) => {
				expect(
					(
						await rpc.request("worktree.remove", {
							target: worktreePath,
							force: true,
						})
					).error,
				).toMatchObject({ data: { reason: "active_worktree" } });
				expect(existsSync(worktreePath)).toBe(true);
			});
		}),
);

posixTest("worktree setup signals host escalation and unprotected paths", () =>
	withRepo(async ({ parent, storage }) => {
		const command = "printf ready";
		await writeWorktreeConfig(storage.configFile, { setup_command: command });
		await new ProjectsPolicyStore(storage).save({
			version: 1,
			default: { protected_paths: [path.join(parent, "private")] },
		});
		await withRpc(parent, { pick: () => ["skip"] }, async (rpc) => {
			await rpc.initialize();
			await rpc.call("worktree.create");
			expect(rpc.picks[0]).toMatchObject({
				approval: true,
				escalation: "unsandboxed",
				protected_paths_enforced: false,
				items: expect.arrayContaining([
					expect.objectContaining({
						id: "run_host",
						detail: "Protected paths are not enforced",
					}),
				]),
			});
		});
	}),
);

posixTest(
	"cancelling launched worktree setup clears provisioning and reports cancellation",
	() =>
		withRepo(async ({ parent, storage }) => {
			const command = "sleep 30";
			await writeWorktreeConfig(storage.configFile, { setup_command: command });
			const backend = {
				...fixtureShellBackend,
				launch: (...args: Parameters<typeof fixtureShellBackend.launch>) => {
					const child = fixtureShellBackend.launch(...args);
					queueMicrotask(() => cancel());
					return child;
				},
			};
			let cancel: () => void;
			await withRpc(
				parent,
				{
					pick: () => ["run_confined"],
					adapters: { shellProtectionBackend: backend },
				},
				async (rpc) => {
					cancel = () => rpc.state.reviseApprovalAuthority();
					await rpc.initialize();
					const result = await rpc.call("worktree.create");
					expect(result.setup_command).toEqual({
						status: "cancelled",
						command,
						exit_code: null,
					});
					expect(
						await new WorktreeState(storage).read(result.worktree.path),
					).toMatchObject({ pid: null });
				},
			);
		}),
);

posixTest(
	"the worktree create RPC propagates cancellation to Git provisioning and file inclusion",
	() =>
		withRepo(async ({ parent, storage, service }) => {
			await writeWorktreeConfig(storage.configFile, {
				use_worktreeinclude: true,
			});
			await withRpc(parent, {}, async (rpc) => {
				await rpc.initialize();
				const create = WorktreeService.prototype.create;
				const copy = worktreeIncludes.copyWorktreeIncludes;
				let createSignal: AbortSignal | undefined;
				const capturedCreate = spyOn(
					WorktreeService.prototype,
					"create",
				).mockImplementation(async function (this: WorktreeService, input) {
					createSignal = input.signal;
					return create.call(this, input);
				});
				const cancelledCopy = spyOn(
					worktreeIncludes,
					"copyWorktreeIncludes",
				).mockImplementation(async (input) => {
					rpc.state.reviseApprovalAuthority();
					expect(input.signal).toBe(createSignal);
					expect(input.signal?.aborted).toBe(true);
					return copy(input);
				});
				try {
					const result = await rpc.request("worktree.create");
					expect(result).toHaveProperty("error");
					expect(cancelledCopy).toHaveBeenCalledTimes(1);
					expect(createSignal?.aborted).toBe(true);
					expect(await service.list({ workingDir: parent })).toHaveLength(1);
				} finally {
					cancelledCopy.mockRestore();
					capturedCreate.mockRestore();
				}
			});
		}),
);

posixTest(
	"worktree create rolls back clean includes failures and preserves their error",
	() =>
		withRepo(async ({ parent, storage, service }) => {
			await writeWorktreeConfig(storage.configFile, {
				use_worktreeinclude: true,
			});
			await writeFile(
				path.join(parent, ".worktreeinclude"),
				"x".repeat(128 * 1024 + 1),
			);
			const logs: string[] = [];
			await withRpc(
				parent,
				{ log: (message) => logs.push(message) },
				async (rpc) => {
					const create = () => rpc.request("worktree.create");
					expect((await create()).error?.data).toEqual({
						reason: "worktree_include_too_large",
					});
					expect(await service.list({ workingDir: parent })).toHaveLength(1);
					expect(await new WorktreeState(storage).list()).toEqual([]);
					expect(git(parent, "branch", "--list", "codelia/*")).toBe("");

					const clear = spyOn(
						WorktreeService.prototype,
						"clearPid",
					).mockRejectedValueOnce(new Error("private cleanup detail"));
					const remove = spyOn(
						WorktreeService.prototype,
						"remove",
					).mockRejectedValueOnce(new Error("private rollback detail"));
					try {
						expect((await create()).error?.data).toEqual({
							reason: "worktree_include_too_large",
						});
					} finally {
						clear.mockRestore();
						remove.mockRestore();
					}
					expect(logs).toEqual([
						"worktree PID cleanup failed (worktree_operation_failed)",
						"worktree creation rollback failed (worktree_operation_failed)",
					]);
				},
			);
		}),
);

posixTest(
	"worktree create returns the new checkout without listing sibling worktrees",
	() =>
		withRepo(async ({ parent, storage }) => {
			const command =
				"git checkout --detach HEAD && printf changed > tracked.txt";
			await writeWorktreeConfig(storage.configFile, { setup_command: command });
			const list = spyOn(WorktreeService.prototype, "list").mockRejectedValue(
				new Error("unexpected list"),
			);
			try {
				await withRpc(
					parent,
					{
						pick: () => ["run_confined"],
						adapters: { shellProtectionBackend: fixtureShellBackend },
					},
					async (rpc) => {
						await rpc.initialize();
						const { worktree, base_sha, setup_command } =
							await rpc.call("worktree.create");
						expect(setup_command?.status).toBe("completed");
						expect(worktree).toMatchObject({
							head_sha: base_sha,
							branch: null,
							detached: true,
							dirty: true,
							created_branch: expect.stringMatching(/^codelia\//),
						});
						expect(list).not.toHaveBeenCalled();
					},
				);
			} finally {
				list.mockRestore();
			}
		}),
);

posixTest(
	"worktree list, remove and prune report service results and safety gates",
	() =>
		withRepo(async ({ base, parent, baseSha, service }) => {
			const external = path.join(base, "external");
			git(parent, "worktree", "add", "--detach", external);
			await withRpc(parent, {}, async (rpc) => {
				const created = await rpc.call("worktree.create", { name: "Feature" });
				const target = created.worktree.path;
				const remove = (target: string, force?: boolean) =>
					rpc.request("worktree.remove", { target, force });
				git(parent, "worktree", "lock", "--reason", "fixture lock", target);
				const listed = await rpc.call("worktree.list");
				expect(listed.current_workspace_root).toBe(parent);
				expect(listed.primary_root).toBe(parent);
				expect(listed.worktrees).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							path: parent,
							is_main: true,
							is_current: true,
							managed: false,
							head_sha: baseSha,
						}),
						expect.objectContaining({
							path: external,
							detached: true,
							managed: false,
							dirty: null,
						}),
						expect.objectContaining({
							path: target,
							managed: true,
							dirty: false,
							locked: true,
							lock_reason: "fixture lock",
						}),
					]),
				);
				expect((await remove(external, true)).error?.data).toEqual({
					reason: "unmanaged_worktree",
				});
				expect((await remove(target, true)).error?.data).toEqual({
					reason: "worktree_locked",
				});
				git(parent, "worktree", "unlock", target);

				await service.setPid(target, process.pid);
				expect((await remove(target)).error?.data).toEqual({
					reason: "active_worktree",
				});
				await service.clearPid(target);
				await writeFile(path.join(target, "tracked.txt"), "changed");
				expect((await remove(target)).error?.data).toEqual({
					reason: "dirty_worktree",
				});
				await service.setPid(target, process.pid);
				expect(
					await rpc.call("worktree.remove", {
						target: path.basename(target),
						force: true,
					}),
				).toEqual({
					removed_path: target,
					deleted_branch: created.worktree.created_branch,
				});
				expect(existsSync(target)).toBe(false);
				expect(existsSync(external)).toBe(true);

				const dead = await service.create({
					workingDir: parent,
					pid: 0x7fffffff,
					detach: true,
				});
				const orphan = await service.create({
					workingDir: parent,
					detach: true,
				});
				git(parent, "worktree", "remove", orphan.worktreePath);
				expect(await rpc.call("worktree.prune")).toEqual({
					pruned_state_count: 1,
					cleared_pid_count: 1,
					removed_empty_containers: 0,
				});
				expect((await rpc.call("worktree.list")).worktrees).toContainEqual(
					expect.objectContaining({
						path: dead.worktreePath,
						active: false,
						pid: null,
					}),
				);
				expect(
					await rpc.call("worktree.remove", { target: dead.worktreePath }),
				).toEqual({
					removed_path: dead.worktreePath,
					deleted_branch: null,
				});
				expect(await rpc.call("worktree.prune")).toEqual({
					pruned_state_count: 0,
					cleared_pid_count: 0,
					removed_empty_containers: 1,
				});
			});
		}),
);

test("worktree management and retired lane tools are absent from the built-in toolbox", () =>
	withRpc("/unused", {}, async (rpc) => {
		const key = {
			id: "unused",
			create: () => {
				throw new Error("unexpected tool dependency");
			},
		};
		rpc.state.tools = createTools(key, key, key);
		const names = rpc.state.tools.map(({ name }) => name);
		expect(names).toContain("todo_read");
		expect(names.filter((name) => /^(worktree[._]|lane_)/.test(name))).toEqual(
			[],
		);
		for (const name of [
			"worktree.list",
			"worktree.create",
			"worktree.remove",
			"worktree.prune",
			"lane_list",
		]) {
			expect((await rpc.request("tool.call", { name })).error).toMatchObject({
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: `unknown tool: ${name}`,
			});
		}
	}));

posixTest(
	"session list discovers live repository siblings and cleaned managed worktrees of this repository",
	() =>
		withRepo(async ({ base, parent, service, storage }) => {
			const sibling = (await service.create({ workingDir: parent }))
				.worktreePath;
			const external = path.join(base, "external");
			git(parent, "worktree", "add", "--detach", external);
			const alias = path.join(base, "checkout-alias");
			await symlink(external, alias);
			const unrelated = path.join(base, "unrelated");
			await initRepo(unrelated);
			const parentSubdir = path.join(parent, "subdir");
			const siblingSubdir = path.join(sibling, "subdir");
			await mkdir(parentSubdir);
			await mkdir(siblingSubdir);
			const nested = path.join(sibling, "independent");
			await initRepo(nested);
			const nonGit = path.join(base, "plain");
			await mkdir(nonGit);
			const removed = path.join(base, "removed");
			git(parent, "worktree", "add", "--detach", removed);
			git(parent, "worktree", "remove", removed);
			const cleaned = (await service.create({ workingDir: parent }))
				.worktreePath;
			const otherCleaned = (await service.create({ workingDir: unrelated }))
				.worktreePath;
			await service.remove({ workingDir: parent, target: cleaned });
			await service.remove({ workingDir: unrelated, target: otherCleaned });
			const sessions = new SessionStateStoreImpl({ paths: storage });
			for (const [session_id, workspace] of [
				["primary", parent],
				["primary-subdir", parentSubdir],
				["sibling", sibling],
				["sibling-subdir", siblingSubdir],
				["sibling-missing-subdir", path.join(sibling, "missing", "subdir")],
				["nested", nested],
				["nested-missing-subdir", path.join(nested, "missing")],
				["external", alias],
				["unrelated", unrelated],
				["plain", nonGit],
				["removed", removed],
				["cleaned", cleaned],
				["cleaned-subdir", path.join(cleaned, "subdir")],
				["unrelated-cleaned", otherCleaned],
			]) {
				await sessions.save({
					schema_version: 1,
					session_id,
					messages: [],
					updated_at: "2026-01-01T00:00:00.000Z",
					meta: { codelia_workspace_root: workspace },
				});
			}
			await withRpc(sibling, { sessions }, async (rpc) => {
				const ids = (result: ResultOf<"session.list">) =>
					result.sessions.map(({ session_id }) => session_id).sort();
				expect(ids(await rpc.call("session.list"))).toEqual(["sibling"]);
				const repository = await rpc.call("session.list", {
					scope: "repository",
				});
				expect(ids(repository)).toEqual([
					"cleaned",
					"cleaned-subdir",
					"external",
					"primary",
					"primary-subdir",
					"sibling",
					"sibling-missing-subdir",
					"sibling-subdir",
				]);
				expect(repository.current_workspace_root).toBe(sibling);
				for (const workspace_root of ["", "  \t"]) {
					expect(
						(
							await rpc.request("session.list", {
								scope: "repository",
								workspace_root,
							})
						).error,
					).toMatchObject({ code: RPC_ERROR_CODE.INVALID_PARAMS });
				}
				expect(
					ids(
						await rpc.call("session.list", {
							scope: "repository",
							workspace_root: nonGit,
						}),
					),
				).toEqual(["plain"]);
				expect(ids(await rpc.call("session.list", { scope: "all" }))).toEqual([
					"cleaned",
					"cleaned-subdir",
					"external",
					"nested",
					"nested-missing-subdir",
					"plain",
					"primary",
					"primary-subdir",
					"removed",
					"sibling",
					"sibling-missing-subdir",
					"sibling-subdir",
					"unrelated",
					"unrelated-cleaned",
				]);
			});
		}),
);

test.skipIf(process.platform === "win32")(
	"forced removal rejects a live background subagent lease",
	() =>
		withRepo(async ({ base, parent, service }) => {
			const { tree, tasks, ready } = controlledTree(base, parent);
			const client = rpcFixture(parent, { subagents: tree });
			try {
				await client.initialize();
				const task = await tree.spawn(subagentRequest, owner);
				const { input } = await ready;
				const target = input.workspace_root;
				const reply = await client.request("worktree.remove", {
					target,
					force: true,
				});
				expect(reply.error?.data).toMatchObject({ reason: "active_worktree" });
				await expect(
					service.remove({ workingDir: parent, target, force: true }),
				).rejects.toMatchObject({
					code: "active_worktree",
				});
				expect(existsSync(target)).toBe(true);
				await tasks.cancel(task.task_id);
			} finally {
				client.close();
				await tasks.shutdown();
			}
		}),
	20000,
);
