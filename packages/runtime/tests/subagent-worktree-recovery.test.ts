import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveStoragePaths, TaskRegistryStore } from "@codelia/storage";
import { reconcileOrphanedSubagentWorktree } from "../src/subagents/worktree";
import { defaultTaskProcessController, TaskManager } from "../src/tasks";
import { WorktreeService } from "../src/worktree/service";
import {
	controlledTree,
	fixture,
	owner,
	request,
} from "./fixtures/subagent-worktree";
import { git } from "./fixtures/worktree";

test.skipIf(process.platform === "win32")(
	"shutdown waits for worktree finalization even after the executor grace period",
	() =>
		fixture(async ({ base, parent, baseSha }) => {
			const { tree, tasks, ready } = controlledTree(base, parent, undefined, {
				gracePeriodMs: 1,
			});
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const originalRemove = WorktreeService.prototype.remove;
			const remove = spyOn(
				WorktreeService.prototype,
				"remove",
			).mockImplementation(async function (this: WorktreeService, input) {
				entered.resolve();
				await resume.promise;
				return originalRemove.call(this, input);
			});
			try {
				const task = await tree.spawn(request, owner);
				const { input } = await ready;
				const shutdown = tasks.shutdown();
				await entered.promise;
				// The result is durable before the checkout can be removed.
				expect(await tasks.status(task.task_id)).toMatchObject({
					state: "running",
					result: { head_sha: baseSha, has_changes: false },
				});
				expect(
					await Promise.race([shutdown, Bun.sleep(15).then(() => "waiting")]),
				).toBe("waiting");
				resume.resolve();
				expect(await shutdown).toEqual({ cancelled: 1, errors: [] });
				expect(await tasks.status(task.task_id)).toMatchObject({
					state: "cancelled",
					result: {
						worktree_path: input.workspace_root,
						head_sha: baseSha,
						has_changes: false,
						termination_reason: "cancelled",
					},
				});
				expect(existsSync(input.workspace_root)).toBe(false);
			} finally {
				resume.resolve();
				await tasks.shutdown();
				remove.mockRestore();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"startup and on-demand recovery reconcile dead worktree owners",
	() =>
		fixture(async ({ parent, baseSha, service }) => {
			const registry = new TaskRegistryStore(
				path.join(resolveStoragePaths().root, "task-fixture"),
			);
			const manager = new TaskManager({
				registry,
				reconcileOrphanedWorktree: reconcileOrphanedSubagentWorktree,
			});
			const pid = 0x7fffffff;
			const checkouts = await Promise.all(
				["clean", "dirty", "committed", "removed"].map(async (name) => {
					const checkout = await service.create({
						workingDir: parent,
						name,
						pid,
						subagentLease: true,
					});
					if (name === "dirty" || name === "committed")
						await writeFile(
							path.join(checkout.worktreePath, "tracked.txt"),
							"recovered changes",
						);
					if (name === "committed") {
						git(checkout.worktreePath, "add", "tracked.txt");
						git(checkout.worktreePath, "commit", "-m", "orphan commit");
					}
					const time = new Date().toISOString();
					await registry.upsert({
						version: 1,
						task_id: name,
						kind: "subagent",
						state: "running",
						workspace_mode: "worktree",
						owner_runtime_id: "crashed-runtime",
						owner_pid: pid,
						created_at: time,
						updated_at: time,
						working_directory: checkout.worktreePath,
						result: {
							worktree_path: checkout.worktreePath,
							base_sha: baseSha,
							branch: checkout.createdBranch,
							...(name === "removed" && {
								head_sha: baseSha,
								has_changes: false,
							}),
						},
					});
					if (name === "removed")
						await service.remove({
							workingDir: parent,
							target: checkout.worktreePath,
						});
					return checkout;
				}),
			);
			try {
				const [clean, dirty, committed] = checkouts;
				const committedHead = git(committed.worktreePath, "rev-parse", "HEAD");
				expect(await manager.status("committed")).toMatchObject({
					state: "cancelled",
					result: { head_sha: committedHead, has_changes: true },
				});
				expect(await manager.recoverOrphanedTasks()).toEqual({
					recovered: 3,
					errors: [],
				});
				for (const [name, changed] of [
					["clean", false],
					["dirty", true],
					["removed", false],
				] as const)
					expect(await registry.get(name)).toMatchObject({
						state: "cancelled",
						result: {
							head_sha: baseSha,
							has_changes: changed,
							termination_reason: "cancelled",
						},
					});
				expect(existsSync(clean.worktreePath)).toBe(false);
				expect(await service.list({ workingDir: parent })).toEqual(
					expect.arrayContaining(
						[dirty, committed].map(({ worktreePath }) =>
							expect.objectContaining({
								worktreePath,
								pid: null,
								active: false,
								clean: false,
							}),
						),
					),
				);
				expect(await manager.recoverOrphanedTasks()).toEqual({
					recovered: 0,
					errors: [],
				});
			} finally {
				await manager.shutdown();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"authorized recovery stops delegated shell processes before inspecting a pending orphan worktree",
	() =>
		fixture(async ({ parent, baseSha, service }) => {
			const registry = new TaskRegistryStore(
				path.join(resolveStoragePaths().root, "task-fixture"),
			);
			const ownerPid = 0x7fffffff;
			const taskId = "orphaned-child";
			const shellId = "delegated-shell";
			const checkout = await service.create({
				workingDir: parent,
				pid: ownerPid,
			});
			const records = {
				version: 1 as const,
				state: "running" as const,
				owner_runtime_id: "crashed-runtime",
				owner_pid: ownerPid,
				parent_session_id: owner.session_id,
				working_directory: checkout.worktreePath,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
			};
			await registry.upsert({
				...records,
				kind: "subagent",
				task_id: taskId,
				workspace_mode: "worktree",
				result: {
					worktree_path: checkout.worktreePath,
					base_sha: baseSha,
					branch: checkout.createdBranch,
				},
			});
			const unauthorized = new TaskManager({ registry });
			try {
				expect(await unauthorized.recoverOrphanedTasks()).toEqual({
					recovered: 0,
					errors: [],
				});
				expect(await unauthorized.status(taskId)).toMatchObject({
					state: "running",
				});
				expect((await registry.get(taskId))?.result?.head_sha).toBeUndefined();
				expect(existsSync(checkout.worktreePath)).toBe(true);
			} finally {
				await unauthorized.shutdown();
			}

			const shell = Bun.spawn(
				[process.execPath, "-e", "setInterval(() => {}, 1000)"],
				{
					cwd: checkout.worktreePath,
					stdout: "ignore",
					stderr: "ignore",
				},
			);
			const manager = new TaskManager({
				registry,
				gracePeriodMs: 50,
				reconcileOrphanedWorktree: async (task, record) => {
					expect(
						await defaultTaskProcessController.isProcessAlive(shell.pid),
					).toBe(false);
					expect((await registry.get(shellId))?.state).toBe("cancelled");
					expect(existsSync(checkout.worktreePath)).toBe(true);
					return reconcileOrphanedSubagentWorktree(task, record);
				},
			});
			try {
				await registry.upsert({
					...records,
					kind: "shell",
					workspace_mode: "live_workspace",
					task_id: shellId,
					parent_tool_call_id: taskId,
					executor_pid: shell.pid,
				});
				expect(
					await defaultTaskProcessController.isProcessAlive(shell.pid),
				).toBe(true);
				expect(await manager.status(taskId)).toMatchObject({
					state: "cancelled",
					result: { head_sha: baseSha, has_changes: false },
				});
				expect(existsSync(checkout.worktreePath)).toBe(false);
			} finally {
				shell.kill("SIGKILL");
				await shell.exited;
				await manager.shutdown();
			}
		}),
);

test.skipIf(process.platform === "win32")(
	"a locked clean child checkout is reported as preserved with no changes",
	() =>
		fixture(async ({ base, parent, baseSha }) => {
			const { tree, tasks, ready, executor } = controlledTree(base, parent);
			try {
				const task = await tree.spawn(request, owner);
				const { input } = await ready;
				git(parent, "worktree", "lock", input.workspace_root);
				executor.resolve({ state: "completed" });
				const done = await tasks.wait(task.task_id);
				expect(done.cleanup_reason).toContain(
					"The worktree remains on disk (worktree_locked)",
				);
				expect(done.result).toMatchObject({
					head_sha: baseSha,
					has_changes: false,
				});
				expect(existsSync(input.workspace_root)).toBe(true);
			} finally {
				await tasks.shutdown();
			}
		}),
);

test.skipIf(process.platform === "win32")(
	"orphan recovery preserves worktree when delegated shell lacked persisted PID and preserves cleanupReason on lock",
	() =>
		fixture(async ({ parent, baseSha, service }) => {
			const registry = new TaskRegistryStore(
				path.join(resolveStoragePaths().root, "task-fixture-preserve"),
			);
			const ownerPid = 0x7fffffff;
			const checkoutNoPid = await service.create({
				workingDir: parent,
				pid: ownerPid,
			});
			const checkoutLocked = await service.create({
				workingDir: parent,
				pid: ownerPid,
			});
			git(parent, "worktree", "lock", checkoutLocked.worktreePath);
			const baseRecord = {
				version: 1 as const,
				state: "running" as const,
				owner_runtime_id: "crashed-runtime",
				owner_pid: ownerPid,
				parent_session_id: owner.session_id,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
			};
			await registry.upsert({
				...baseRecord,
				kind: "subagent",
				task_id: "orphan-unverified-shell",
				workspace_mode: "worktree",
				working_directory: checkoutNoPid.worktreePath,
				result: {
					worktree_path: checkoutNoPid.worktreePath,
					base_sha: baseSha,
					branch: checkoutNoPid.createdBranch,
				},
			});
			await registry.upsert({
				...baseRecord,
				kind: "shell",
				workspace_mode: "live_workspace",
				task_id: "orphan-shell-no-pid",
				parent_tool_call_id: "orphan-unverified-shell",
				working_directory: checkoutNoPid.worktreePath,
			});
			await registry.upsert({
				...baseRecord,
				kind: "subagent",
				task_id: "orphan-locked",
				workspace_mode: "worktree",
				working_directory: checkoutLocked.worktreePath,
				result: {
					worktree_path: checkoutLocked.worktreePath,
					base_sha: baseSha,
					branch: checkoutLocked.createdBranch,
				},
			});
			const manager = new TaskManager({
				registry,
				reconcileOrphanedWorktree: reconcileOrphanedSubagentWorktree,
			});
			try {
				// Even if the PID-less delegated shell is reconciled before its parent,
				// parent recovery must still preserve the checkout fail-closed.
				expect(await manager.status("orphan-shell-no-pid")).toMatchObject({
					state: "cancelled",
				});
				const unverified = await manager.status("orphan-unverified-shell");
				expect(unverified).toMatchObject({
					state: "cancelled",
					result: { head_sha: baseSha, has_changes: true },
				});
				expect(unverified?.cleanup_reason).toContain("missing executor PID");
				expect(existsSync(checkoutNoPid.worktreePath)).toBe(true);

				const locked = await manager.status("orphan-locked");
				expect(locked).toMatchObject({
					state: "cancelled",
					result: { head_sha: baseSha, has_changes: false },
				});
				expect(locked?.cleanup_reason).toContain(
					"The worktree remains on disk (worktree_locked)",
				);
				expect(existsSync(checkoutLocked.worktreePath)).toBe(true);
			} finally {
				await manager.shutdown();
			}
		}),
);

test.skipIf(process.platform === "win32")(
	"timeout retains its reason and the dirty worktree result",
	() =>
		fixture(async ({ base, parent, baseSha }) => {
			const { tree, tasks, ready, executor } = controlledTree(base, parent);
			try {
				const task = await tree.spawn(
					{ ...request, timeout_seconds: 1 },
					owner,
				);
				const { input } = await ready;
				await writeFile(
					path.join(input.workspace_root, "tracked.txt"),
					"partial edits",
				);
				executor.resolve({
					state: "failed",
					result: { termination_reason: "timeout" },
				});
				expect(await tasks.wait(task.task_id)).toMatchObject({
					state: "failed",
					result: {
						worktree_path: input.workspace_root,
						head_sha: baseSha,
						has_changes: true,
						termination_reason: "timeout",
					},
				});
				expect(existsSync(input.workspace_root)).toBe(true);
			} finally {
				await tasks.shutdown();
			}
		}),
	20000,
);
