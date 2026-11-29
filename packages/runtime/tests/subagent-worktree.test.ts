import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	mkdir,
	readFile,
	rename,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { ProjectsPolicyStore } from "@codelia/storage";
import { createChildFileReadAdmission } from "../src/permissions/child-file-read";
import {
	authorizeRuntimeShell,
	runtimeFileMutations,
} from "../src/permissions/runtime-approval";
import type { ShellProtection } from "../src/permissions/shell-backend";
import { createRuntimeToolApproval } from "../src/permissions/tool-approval";
import { createToolContext } from "../src/rpc/tool";
import { RuntimeState } from "../src/runtime-state";
import { SandboxContext } from "../src/sandbox/context";
import { createChildRun } from "../src/subagents/child-runtime";
import { subagentTaskInfo } from "../src/subagents/projection";
import { VolatileSessionStateStore } from "../src/volatile-stores";
import { WorktreeService } from "../src/worktree/service";
import { approveFixture, fixtureShellBackend } from "./fixtures/approval";
import {
	controlledTree,
	fixture,
	owner,
	request,
	workspaceBinding,
} from "./fixtures/subagent-worktree";
import { git } from "./fixtures/worktree";

test.skipIf(process.platform === "win32")(
	"a clean worktree keeps the lease and slot until removal finishes",
	() =>
		fixture(async ({ base, parent, baseSha, service }) => {
			const { tree, tasks, ready, executor, verify } = controlledTree(
				base,
				parent,
			);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const originalRemove = WorktreeService.prototype.remove;
			const remove = spyOn(
				WorktreeService.prototype,
				"remove",
			).mockImplementation(async function (this: WorktreeService, input) {
				entered.resolve();
				await release.promise;
				return originalRemove.call(this, input);
			});
			try {
				const queued = await tree.spawn(request, owner);
				const { input } = await ready;
				const root = input.workspace_root;
				const binding = workspaceBinding(input.task_id, root);
				expect(queued.working_directory).toBe(root);
				expect(input.workspace_mode).toBe("worktree");
				expect(await service.list({ workingDir: parent })).toContainEqual(
					expect.objectContaining({
						worktreePath: root,
						active: true,
						pid: process.pid,
					}),
				);
				expect(verify("other-session", binding)).toBe(false);
				executor.resolve({ state: "completed", result: { summary: "done" } });
				await entered.promise;
				expect(verify(owner.session_id, binding)).toBe(true);
				expect((await tasks.status(queued.task_id))?.state).toBe("running");
				await expect(
					tree.spawn({ ...request, name: "Other" }, owner),
				).rejects.toThrow("task_capacity_exceeded");
				release.resolve();
				const completed = await tasks.wait(queued.task_id);
				const expectedWorktree = {
					worktree_path: root,
					branch: queued.result?.branch,
					base_sha: baseSha,
					head_sha: baseSha,
					has_changes: false,
					summary: "done",
				};
				expect(queued.result?.branch).toMatch(/^codelia\//);
				expect(completed.result).toMatchObject(expectedWorktree);
				expect(subagentTaskInfo(completed)).toMatchObject(expectedWorktree);
				expect(existsSync(root)).toBe(false);
				expect(
					git(parent, "branch", "--list", completed.result?.branch ?? ""),
				).toBe("");
				expect(verify(owner.session_id, binding)).toBe(false);
				expect(tree.getPerfStats().active).toBe(0);
			} finally {
				release.resolve();
				await tasks.shutdown();
				remove.mockRestore();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"worktree child I/O uses delegated protection and preserves changed checkout",
	() =>
		fixture(async ({ base, parent, baseSha, service }) => {
			const state = new RuntimeState();
			const launches: ShellProtection[] = [];
			state.setRuntimeEnvironment({
				adapters: {
					approvalService: approveFixture,
					shellProtectionBackend: {
						...fixtureShellBackend,
						launch(invocation, protection) {
							launches.push(protection);
							return fixtureShellBackend.launch(invocation, protection);
						},
					},
				},
			});
			state.sessionId = owner.session_id;
			state.sandboxMode = { value: "full-access", source: "sdk" };
			await writeFile(path.join(parent, "private.txt"), "private");
			await writeFile(path.join(parent, "linked.txt"), "W1 policy fixture");
			await writeFile(
				path.join(parent, "live-linked.txt"),
				"live policy fixture",
			);
			git(parent, "add", "private.txt", "linked.txt", "live-linked.txt");
			git(parent, "commit", "-m", "fixture policy file");
			const { worktreePath: delegatingRoot } = await service.create({
				workingDir: parent,
			});
			state.runtimeSandboxRoot = delegatingRoot;
			const privatePath = path.join(parent, "private.txt");
			const store = new ProjectsPolicyStore();
			const savePolicy = (paths: string[]) =>
				store.save({
					version: 1,
					projects: {
						[parent]: { protected_paths: [privatePath] },
						[delegatingRoot]: {
							protected_paths: paths.map((file) =>
								path.join(delegatingRoot, file),
							),
						},
					},
				});
			await savePolicy(["linked.txt"]);
			const { tree, tasks, ready, executor, verify } = controlledTree(
				base,
				delegatingRoot,
				state,
			);
			const approvals = createRuntimeToolApproval({
				state,
				builtinNames: new Set(["write", "edit"]),
				verifyWorktreeLease: verify,
			});
			const read = createChildFileReadAdmission(state, () => true, verify);
			tree.setFileAdmission({
				mutations: (root) =>
					runtimeFileMutations(state, root, "workspace-write"),
				read,
				dispatch: (
					{ owner, workspace, operation, rawArgs, sandbox, selected, signal },
					execute,
				) =>
					approvals.dispatchChildFile(
						owner,
						workspace,
						operation,
						rawArgs,
						{ ...createToolContext(), signal },
						sandbox,
						selected,
						execute,
					),
			});
			try {
				const task = await tree.spawn(request, owner);
				const { input, channel } = await ready;
				const root = input.workspace_root;
				expect(input.permission.sandbox_mode).toBe("workspace-write");
				expect(input.protected_paths).toContain(path.join(root, "linked.txt"));
				await expect(
					channel.request("read", { file_path: "linked.txt" }),
				).rejects.toThrow(/protected/i);
				expect(
					await channel.request("read", { file_path: "live-linked.txt" }),
				).toContain("live policy fixture");
				await savePolicy(["linked.txt", "live-linked.txt"]);
				await expect(
					channel.request("read", { file_path: "live-linked.txt" }),
				).rejects.toThrow(/protected/i);
				await expect(
					channel.request("write", {
						file_path: "live-linked.txt",
						content: "blocked",
						expected_hash: createHash("sha256")
							.update("live policy fixture")
							.digest("hex"),
					}),
				).rejects.toThrow(/protected/i);
				const sessions = new VolatileSessionStateStore();
				const child = await createChildRun(
					input,
					{
						provider: "openai",
						model: "gpt-5",
						async ainvoke() {
							throw new Error("model should not be invoked during bootstrap");
						},
					},
					{ sessions, append: async () => {}, channel },
				);
				expect(
					(await sessions.load(child.session_id))?.meta?.codelia_workspace_root,
				).toBe(root);
				const readTracked = await channel.request("read", {
					file_path: "tracked.txt",
				});
				expect(readTracked).toContain("original");
				const hash = createHash("sha256").update("original\n").digest("hex");
				await channel.request("edit", {
					file_path: "tracked.txt",
					old_string: "original",
					new_string: "child",
					expected_hash: hash,
				});
				await channel.request("write", {
					file_path: "new.txt",
					content: "created",
					expected_hash: "missing",
				});
				expect(await readFile(path.join(root, "new.txt"), "utf8")).toBe(
					"created",
				);
				expect(await readFile(path.join(parent, "tracked.txt"), "utf8")).toBe(
					"original\n",
				);
				expect(existsSync(path.join(parent, "new.txt"))).toBe(false);
				await expect(
					channel.request("read", { file_path: "private.txt" }),
				).rejects.toThrow(/protected/i);
				await expect(
					channel.request("write", {
						file_path: "private.txt",
						content: "overwrite",
						expected_hash: "missing",
					}),
				).rejects.toThrow(/protected/i);
				await expect(
					channel.request("write", {
						file_path: path.join(parent, "tracked.txt"),
						content: "overwrite",
						expected_hash: hash,
					}),
				).rejects.toThrow();
				const beforeShell = launches.length;
				expect(
					await channel.request("shell", {
						command: "printf shell > shell.txt",
					}),
				).toMatchObject({ exit_code: 0 });
				expect(await readFile(path.join(root, "shell.txt"), "utf8")).toBe(
					"shell",
				);
				expect(existsSync(path.join(parent, "shell.txt"))).toBe(false);
				expect(launches).toHaveLength(beforeShell + 1);
				const shellProtection = launches[beforeShell];
				expect(shellProtection.protectedPaths).toContain(
					path.join(root, "linked.txt"),
				);
				expect(shellProtection.protectedPaths).toContain(
					path.join(root, "live-linked.txt"),
				);
				expect(shellProtection.gitWriteRoots ?? []).toEqual([]);
				for (const protection of launches)
					expect(protection).toMatchObject({
						cwd: root,
						root,
						profile: "development",
						writeRoots: [root],
						protectedPaths: expect.arrayContaining([
							privatePath,
							path.join(root, "private.txt"),
						]),
					});
				// A new parent deny must apply to an already-launched child.
				await mkdir(path.join(parent, ".codelia"));
				await writeFile(
					path.join(parent, ".codelia/config.json"),
					JSON.stringify({
						version: 1,
						permissions: {
							deny: [
								{ tool: "read" },
								{ tool: "write" },
								{ tool: "shell", command: "pwd" },
							],
						},
					}),
				);
				await expect(
					channel.request("read", { file_path: "tracked.txt" }),
				).rejects.toThrow("permission denied");
				await expect(
					channel.request("write", {
						file_path: "denied.txt",
						content: "x",
						expected_hash: "missing",
					}),
				).rejects.toThrow("permission denied");
				await expect(
					channel.request("shell", { command: "pwd" }),
				).rejects.toThrow(/deny/i);
				state.sandboxMode = { value: "readonly", source: "sdk" };
				await expect(
					channel.request("edit", {
						file_path: "tracked.txt",
						old_string: "child",
						new_string: "denied",
						expected_hash: createHash("sha256").update("child\n").digest("hex"),
					}),
				).rejects.toThrow("permission denied");
				expect(
					await channel.request("shell", { command: "printf readonly" }),
				).toMatchObject({ exit_code: 0 });
				expect(launches.at(-1)).toMatchObject({
					root,
					profile: "investigation",
					writeRoots: [],
				});
				// Commit through the test operator to exercise the committed-result path.
				git(root, "add", ".");
				git(root, "commit", "-m", "child work");
				const headSha = git(root, "rev-parse", "HEAD");
				expect(headSha).not.toBe(baseSha);
				executor.resolve({
					state: "completed",
					result: { summary: "changed" },
				});
				const completed = await tasks.wait(task.task_id);
				expect(completed.result).toMatchObject({
					worktree_path: root,
					branch: git(root, "branch", "--show-current"),
					base_sha: git(parent, "rev-parse", "HEAD"),
					head_sha: headSha,
					has_changes: true,
				});
				expect(await service.list({ workingDir: parent })).toContainEqual(
					expect.objectContaining({
						worktreePath: root,
						active: false,
						pid: null,
					}),
				);
			} finally {
				await tasks.shutdown();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"read, write and shell admission reject an unleased or spoofed worktree",
	() =>
		fixture(async ({ parent, service }) => {
			const entry = await service.create({ workingDir: parent });
			const root = entry.worktreePath;
			const spoof = path.join(path.dirname(root), "spoofed");
			await mkdir(spoof);
			await writeFile(
				path.join(spoof, ".git"),
				await readFile(path.join(root, ".git")),
			);
			const state = new RuntimeState();
			state.runtimeSandboxRoot = parent;
			state.sessionId = owner.session_id;
			const claimsLease: import("../src/permissions/child-workspace").VerifyWorktreeLease =
				(_owner, lease) => lease.canonicalRoot === spoof;
			const read = createChildFileReadAdmission(state, () => true, claimsLease);
			const tool = createRuntimeToolApproval({
				state,
				builtinNames: new Set(),
				verifyWorktreeLease: claimsLease,
			});
			const shell = authorizeRuntimeShell(state, claimsLease);
			for (const target of [root, spoof]) {
				const binding = workspaceBinding("unleased-task", target);
				const rawArgs = JSON.stringify({ file_path: "file.txt" });
				const sandbox = await SandboxContext.create(target, {
					protectResources: true,
				});
				const selected = sandbox.selectFile("file.txt", "write");
				await expect(
					read({
						owner: owner.session_id,
						workspace: binding,
						operation: "read",
						rawArgs,
					}),
				).rejects.toThrow("unverified_child_workspace");
				await expect(
					tool.dispatchChildFile(
						owner.session_id,
						binding,
						"write",
						rawArgs,
						createToolContext(),
						sandbox.bindFiles([selected]),
						selected,
						() => {
							throw new Error("unexpected execution");
						},
					),
				).rejects.toThrow("unverified_child_workspace");
				await expect(
					shell(
						{
							owner: owner.session_id,
							childWorkspace: binding,
							cwd: target,
							source: "pwd",
							origin: "child_agent",
						},
						() => {
							throw new Error("unexpected execution");
						},
					),
				).rejects.toThrow("unverified_child_workspace");
			}
		}),
	20000,
);

test.skipIf(
	process.platform !== "darwin" ||
		process.env.CODELIA_TEST_APPROVAL_MAC_LIVE !== "1",
)(
	"native Seatbelt child shell writes only to its worktree and masks projected private files",
	() =>
		fixture(async ({ base, parent, service }) => {
			const state = new RuntimeState();
			state.setRuntimeEnvironment({
				adapters: { approvalService: approveFixture },
			});
			state.sessionId = owner.session_id;
			const privatePath = path.join(parent, "private.txt");
			await writeFile(privatePath, "private fixture");
			git(parent, "add", "private.txt");
			git(parent, "commit", "-m", "private fixture");
			const { worktreePath: delegatingRoot } = await service.create({
				workingDir: parent,
			});
			state.runtimeSandboxRoot = delegatingRoot;
			const { tree, tasks, ready } = controlledTree(
				base,
				delegatingRoot,
				state,
			);
			try {
				await tree.spawn(request, owner);
				const { input, channel } = await ready;
				const root = input.workspace_root;
				expect(
					await channel.request("shell", {
						command: "printf local > inside.txt",
					}),
				).toMatchObject({ exit_code: 0 });
				expect(await readFile(path.join(root, "inside.txt"), "utf8")).toBe(
					"local",
				);
				expect(
					await channel.request("shell", {
						command: `printf forbidden > '${path.join(parent, "outside.txt")}'`,
					}),
				).toMatchObject({ exit_code: expect.any(Number) });
				expect(existsSync(path.join(parent, "outside.txt"))).toBe(false);
				expect(
					await channel.request("shell", { command: "cat private.txt" }),
				).toMatchObject({ exit_code: 0, stdout: "private fixture" });
				await new ProjectsPolicyStore().save({
					version: 1,
					projects: {
						[delegatingRoot]: {
							protected_paths: [path.join(delegatingRoot, "private.txt")],
						},
					},
				});
				expect(
					await channel.request("shell", { command: "cat private.txt" }),
				).toMatchObject({ exit_code: 1, stdout: "" });
			} finally {
				await tasks.shutdown();
			}
		}),
	20000,
);

test.skipIf(process.platform === "win32")(
	"the launch lease rejects another child's checkout and a redirect to the parent",
	() =>
		fixture(async ({ base, parent }) => {
			const state = new RuntimeState();
			state.runtimeSandboxRoot = parent;
			state.sessionId = owner.session_id;
			const { tree, tasks, ready, verify } = controlledTree(
				base,
				parent,
				state,
				{ maxConcurrent: 2 },
			);
			const read = createChildFileReadAdmission(state, () => true, verify);
			tree.setFileAdmission({
				read,
				dispatch: async () => {
					throw new Error("write reached dispatch");
				},
			});
			try {
				const first = await tree.spawn(request, owner);
				const { input, channel } = await ready;
				const second = await tree.spawn({ ...request, name: "Second" }, owner);
				const firstRoot = input.workspace_root;
				const secondRoot = second.working_directory ?? "";
				const raw = { file_path: "tracked.txt" };
				await expect(
					read({
						owner: owner.session_id,
						workspace: workspaceBinding(first.task_id, secondRoot),
						operation: "read",
						rawArgs: JSON.stringify(raw),
					}),
				).rejects.toThrow("unverified_child_workspace");
				expect(await channel.request("read", raw)).toContain("original");
				const backup = `${firstRoot}-original`;
				await rename(firstRoot, backup);
				try {
					await symlink(parent, firstRoot, "dir");
					for (const operation of ["read", "write", "edit", "shell"] as const)
						await expect(channel.request(operation, raw)).rejects.toThrow(
							"unverified_child_workspace",
						);
					await unlink(firstRoot);
					await mkdir(firstRoot);
					await writeFile(
						path.join(firstRoot, ".git"),
						await readFile(path.join(backup, ".git")),
					);
					await expect(channel.request("read", raw)).rejects.toThrow(
						"unverified_child_workspace",
					);
					await unlink(path.join(firstRoot, ".git"));
				} finally {
					// Restore the actual lease before asking the ordinary cleanup path to remove it.
					await rm(firstRoot, { recursive: true, force: true });
					await rename(backup, firstRoot);
				}
			} finally {
				await tasks.shutdown();
			}
		}),
	20000,
);
