import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ProjectsPolicyStore, resolveStoragePaths } from "@codelia/storage";
import { createChildFileReadAdmission } from "../src/permissions/child-file-read";
import { RuntimeState } from "../src/runtime-state";
import { provisionSubagentWorktree } from "../src/subagents/worktree";
import { WorktreeError, WorktreeService } from "../src/worktree/service";
import {
	controlledTree,
	fixture,
	owner,
	request,
} from "./fixtures/subagent-worktree";
import { git } from "./fixtures/worktree";

test.skipIf(process.platform === "win32")(
	"Git failure rejects admission and cancellation rolls back the prepared checkout",
	() =>
		fixture(async ({ base, parent, service }) => {
			const { tree, tasks, prepares } = controlledTree(base, base);
			try {
				await expect(tree.spawn(request, owner)).rejects.toThrow();
				expect(prepares()).toBe(0);
				expect(await tree.list(owner.session_id)).toEqual([]);
				tree.configure({
					workspace_root: parent,
					model: { provider: "openai", name: "gpt-5" },
				});
				// Shutdown before TaskManager owns the prepared executor.
				await tasks.shutdown();
				await expect(tree.spawn(request, owner)).rejects.toThrow(
					"task admission stopped",
				);
				expect(prepares()).toBe(1);
				expect(tree.getPerfStats().active).toBe(0);
				expect(await tree.list(owner.session_id)).toEqual([]);
				expect(await service.list({ workingDir: parent })).toHaveLength(1);
			} finally {
				await tasks.shutdown();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"a verified linked parent spawns from its own HEAD and enforces both checkouts' rules",
	() =>
		fixture(async ({ base, parent, service }) => {
			const linked = await service.create({ workingDir: parent });
			const root = linked.worktreePath;
			const primaryPrivate = path.join(parent, "primary.txt");
			const linkedPrivate = path.join(root, "linked.txt");
			await writeFile(linkedPrivate, "linked repository policy");
			await writeFile(
				path.join(root, "primary.txt"),
				"primary repository policy",
			);
			git(root, "add", ".");
			git(root, "commit", "-m", "new linked parent HEAD");
			const linkedHead = git(root, "rev-parse", "HEAD");
			expect(linkedHead).not.toBe(linked.baseSha);
			await new ProjectsPolicyStore().save({
				version: 1,
				projects: {
					[parent]: { protected_paths: [primaryPrivate] },
					[root]: { protected_paths: [linkedPrivate] },
				},
			});
			for (const [checkout, tool] of [
				[parent, "list_files"],
				[root, "search_files"],
			]) {
				await mkdir(path.join(checkout, ".codelia"));
				await writeFile(
					path.join(checkout, ".codelia/config.json"),
					JSON.stringify({
						version: 1,
						permissions: { deny: [{ tool }] },
					}),
				);
			}
			const state = new RuntimeState();
			state.sessionId = owner.session_id;
			state.runtimeSandboxRoot = root;
			const { tree, tasks, ready, verify } = controlledTree(base, root, state);
			tree.setFileAdmission({
				read: createChildFileReadAdmission(state, () => true, verify),
				dispatch: async () => {
					throw new Error("unexpected write");
				},
			});
			try {
				const task = await tree.spawn(request, owner);
				const { input, channel } = await ready;
				expect(task.result?.base_sha).toBe(linkedHead);
				expect(input.protected_paths).toContain(linkedPrivate);
				expect(
					await channel.request("read", { file_path: "tracked.txt" }),
				).toContain("original");
				for (const file_path of ["primary.txt", linkedPrivate])
					await expect(channel.request("read", { file_path })).rejects.toThrow(
						/protected/i,
					);
				await expect(channel.request("list_files", {})).rejects.toThrow(
					"permission denied",
				);
				await expect(channel.request("search_files", {})).rejects.toThrow(
					"permission denied",
				);
				await tasks.cancel(task.task_id);
				expect(await service.list({ workingDir: parent })).toHaveLength(2);
			} finally {
				await tasks.shutdown();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"primary and verified linked checkout subdirectories reject worktree admission",
	() =>
		fixture(async ({ base, parent, service }) => {
			const linked = await service.create({ workingDir: parent });
			const create = spyOn(WorktreeService.prototype, "create");
			try {
				for (const root of [parent, linked.worktreePath]) {
					const subdirectory = path.join(root, "nested");
					await mkdir(subdirectory);
					const { tree, tasks, prepares } = controlledTree(base, subdirectory);
					await expect(tree.spawn(request, owner)).rejects.toThrow(
						"subagent_worktree_requires_checkout_root",
					);
					expect(prepares()).toBe(0);
					await tasks.shutdown();
				}
				expect(create).not.toHaveBeenCalled();
			} finally {
				create.mockRestore();
			}
		}),
	20000,
);

test("a coordinator without host worktree authorization cannot start Git provisioning", () =>
	fixture(async ({ base, parent, service }) => {
		const { tree, tasks, prepares } = controlledTree(base, parent, undefined, {
			provision: null,
		});
		const create = spyOn(WorktreeService.prototype, "create");
		try {
			await expect(tree.spawn(request, owner)).rejects.toThrow(
				"subagent_worktree_management_unavailable",
			);
			expect(create).not.toHaveBeenCalled();
			expect(prepares()).toBe(0);
			expect(await service.list({ workingDir: parent })).toHaveLength(1);
		} finally {
			create.mockRestore();
			await tasks.shutdown();
		}
	}));

test.skipIf(process.platform === "win32")(
	"slow checkout provisioning reserves name and capacity, permits cancellation and rolls back on abort",
	() =>
		fixture(async ({ base, parent, service }) => {
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const abort = new AbortController();
			const { tree, tasks, prepares } = controlledTree(
				base,
				parent,
				undefined,
				{
					maxConcurrent: 2,
					provision: async (context, name, signal) => {
						expect(signal).toBe(abort.signal);
						const checkout = await provisionSubagentWorktree(
							context,
							name,
							signal,
						);
						entered.resolve();
						await resume.promise;
						return checkout;
					},
				},
			);
			const pending = tree.spawn(request, { ...owner, signal: abort.signal });
			// Observe immediately so an unexpected early failure is not lost.
			void pending.catch(entered.reject);
			try {
				await entered.promise;
				expect(tree.getPerfStats().active).toBe(1);
				await expect(tree.spawn(request, owner)).rejects.toThrow(
					"subagent_name_in_use",
				);
				const other = await tree.spawn(
					{ ...request, name: "Other", workspace_mode: "live_workspace" },
					owner,
				);
				expect(other.subagent?.spawn_index).toBe(2);
				abort.abort();
				expect(await tree.cancelAll(owner.session_id)).toHaveLength(1);
				resume.resolve();
				await expect(pending).rejects.toThrow("task admission stopped");
				expect(prepares()).toBe(1);
				expect(tree.getPerfStats().active).toBe(0);
				expect(await service.list({ workingDir: parent })).toHaveLength(1);
				expect(git(parent, "branch", "--list", "codelia/*")).toBe("");
				await expect(
					tree.spawn({ ...request, workspace_mode: "live_workspace" }, owner),
				).resolves.toMatchObject({
					subagent: { name: request.name },
				});
			} finally {
				resume.resolve();
				await tasks.shutdown();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"readonly worktree admission copies user-approved ignored files and skips setup",
	() =>
		fixture(async ({ base, parent }) => {
			const storage = resolveStoragePaths();
			await mkdir(storage.configDir, { recursive: true });
			await writeFile(
				storage.configFile,
				JSON.stringify({
					version: 1,
					worktree: {
						include_files: ["*.local"],
						setup_command: "printf ran > setup-ran",
					},
				}),
				{ mode: 0o600 },
			);
			await writeFile(path.join(parent, ".gitignore"), "*.local\n");
			git(parent, "add", ".gitignore");
			git(parent, "commit", "-m", "ignore local fixtures");
			await writeFile(path.join(parent, "allowed.local"), "copied");
			await writeFile(path.join(parent, "private.local"), "excluded");
			const { tree, tasks, ready } = controlledTree(base, parent);
			tree.configure({
				workspace_root: parent,
				protected_paths: [path.join(parent, "private.local")],
				model: { provider: "openai", name: "gpt-5" },
				sandbox_mode: "readonly",
			});
			try {
				await expect(
					tree.spawn({ ...request, workspace_access: "read-write" }, owner),
				).rejects.toThrow("readonly");
				const task = await tree.spawn(request, owner);
				const { input, channel } = await ready;
				const root = input.workspace_root;
				expect(input.permission.workspace_access).toBe("read-only");
				expect(await readFile(path.join(root, "allowed.local"), "utf8")).toBe(
					"copied",
				);
				expect(existsSync(path.join(root, "private.local"))).toBe(false);
				expect(existsSync(path.join(root, "setup-ran"))).toBe(false);
				await expect(channel.request("write", {})).rejects.toThrow(
					"permission denied",
				);
				await expect(
					channel.request("shell", { command: "pwd" }),
				).rejects.toThrow("permission denied");
				expect((await tasks.cancel(task.task_id)).result).toMatchObject({
					worktree_path: root,
					termination_reason: "cancelled",
				});
			} finally {
				await tasks.shutdown();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"partial include failure rolls back the checkout and branch under provisioning ownership",
	() =>
		fixture(async ({ base, parent, service }) => {
			const storage = resolveStoragePaths();
			await mkdir(storage.configDir, { recursive: true });
			await writeFile(
				storage.configFile,
				JSON.stringify({
					version: 1,
					worktree: { include_files: ["*.local"] },
				}),
				{ mode: 0o600 },
			);
			await writeFile(path.join(parent, ".gitignore"), "*.local\n");
			git(parent, "add", ".gitignore");
			git(parent, "commit", "-m", "ignore local fixtures");
			await writeFile(path.join(parent, "one.local"), "first");
			await writeFile(path.join(parent, "two.local"), "second");
			const { tree, tasks, prepares } = controlledTree(base, parent);
			const originalOpen = fs.open;
			let attempts = 0;
			const open = spyOn(fs, "open").mockImplementation(
				async (file, flags, mode) => {
					if (
						typeof file === "string" &&
						file.endsWith(".local") &&
						++attempts === 2
					)
						throw new Error("simulated copy error");
					return originalOpen(file, flags, mode);
				},
			);
			const originalRollback = WorktreeService.prototype.rollbackProvisioning;
			const rollback = spyOn(
				WorktreeService.prototype,
				"rollbackProvisioning",
			).mockImplementation(async function (this: WorktreeService, root, pid) {
				expect(
					Number(existsSync(path.join(root, "one.local"))) +
						Number(existsSync(path.join(root, "two.local"))),
				).toBe(1);
				await originalRollback.call(this, root, pid);
			});
			try {
				await expect(tree.spawn(request, owner)).rejects.toThrow(
					"simulated copy error",
				);
				expect(rollback).toHaveBeenCalledTimes(1);
				expect(prepares()).toBe(0);
				expect(await service.list({ workingDir: parent })).toHaveLength(1);
				expect(git(parent, "branch", "--list", "codelia/*")).toBe("");
				expect(await tasks.list()).toEqual([]);
			} finally {
				open.mockRestore();
				rollback.mockRestore();
				await tasks.shutdown();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"cleanup failure preserves a clean checkout with a terminal cleanup note",
	() =>
		fixture(async ({ base, parent, baseSha, service }) => {
			const { tree, tasks, ready, executor } = controlledTree(base, parent);
			const remove = spyOn(
				WorktreeService.prototype,
				"remove",
			).mockRejectedValue(new WorktreeError("git_failed"));
			try {
				const task = await tree.spawn(request, owner);
				const { input } = await ready;
				executor.resolve({ state: "completed", result: { summary: "done" } });
				expect(await tasks.wait(task.task_id)).toMatchObject({
					state: "completed",
					cleanup_reason: expect.stringContaining(
						"The worktree remains on disk (git_failed)",
					),
					result: { summary: "done", head_sha: baseSha, has_changes: false },
				});
				expect(await service.list({ workingDir: parent })).toContainEqual(
					expect.objectContaining({
						worktreePath: input.workspace_root,
						pid: null,
						active: false,
					}),
				);
				expect(tree.getPerfStats().active).toBe(0);
			} finally {
				remove.mockRestore();
				await tasks.shutdown();
			}
		}),
	20000,
);
