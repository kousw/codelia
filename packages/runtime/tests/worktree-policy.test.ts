import { expect, test } from "bun:test";
import {
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProjectsPolicyStore, resolveStoragePaths } from "@codelia/storage";
import { resolveRuntimeEnvironment } from "../src/environment";
import {
	getProjectAllowTrust,
	localAllowStillCurrent,
	localPermissionAllowRevision,
	resolveLocalPermissionAllows,
} from "../src/local-permission-allows";
import {
	buildExactLaunchCandidate,
	LaunchRuleStore,
} from "../src/permissions/launch-rules";
import { LocalAutoReview } from "../src/permissions/local-reviewer";
import { authorizeRuntimeShell } from "../src/permissions/runtime-approval";
import {
	runtimeResourcePolicy,
	runtimeResourceReader,
	resolveWorkspaceProtectedPaths,
} from "../src/permissions/runtime-resource-policy";
import {
	type ShellChild,
	type ShellProtection,
	workspacePathProtection,
} from "../src/permissions/shell-backend";
import { RuntimeState } from "../src/runtime-state";
import { SandboxContext } from "../src/sandbox/context";
import { resolveRuntimeSandboxMode } from "../src/sandbox/mode";
import {
	deriveRepoKey,
	disjointWorktreesDir,
	inspectWorktreeLinkage,
	isManagedWorktreePath,
} from "../src/worktree/identity";
import { WorktreeService } from "../src/worktree/service";
import {
	git,
	initRepo,
	withWorktreeEnv,
	withWorktreeFixture,
} from "./fixtures/worktree";

test.skipIf(process.platform === "win32")(
	"verified authority requires exact containment, matching repo key, and both Git pointers",
	() =>
		withWorktreeFixture(async ({ base, parent, storage, service }) => {
			const entry = await service.create({ workingDir: parent });
			const root = entry.worktreePath;
			const marker = path.join(root, ".git");
			const text = await readFile(marker, "utf8");
			const verified = inspectWorktreeLinkage(root, storage);
			expect(verified.verifiedParentRoot).toBe(parent);
			expect(path.basename(path.dirname(root))).toBe(
				deriveRepoKey(path.join(parent, ".git")),
			);
			expect(
				isManagedWorktreePath(
					`${root}/../${path.basename(root)}`,
					storage.worktreesDir,
				),
			).toBe(false);

			const nested = path.join(root, "nested");
			const wrongKey = path.join(
				storage.worktreesDir,
				"wrong-repo-key",
				"other",
			);
			const spoof = path.join(path.dirname(root), "spoof");
			const outside = path.join(base, "outside");
			for (const directory of [spoof, nested]) {
				await mkdir(directory);
				await writeFile(path.join(directory, ".git"), text);
			}
			git(parent, "worktree", "add", "--detach", wrongKey);
			git(parent, "worktree", "add", "--detach", outside);
			for (const directory of [outside, spoof, nested, wrongKey]) {
				const linkage = inspectWorktreeLinkage(directory, storage);
				expect(linkage.candidateParentRoot).toBe(parent);
				expect(linkage.verifiedParentRoot).toBeUndefined();
			}
			const redirected = path.join(path.dirname(root), "redirected");
			await symlink(outside, redirected);
			expect(isManagedWorktreePath(redirected, storage.worktreesDir)).toBe(
				false,
			);

			await rm(marker);
			const alias = path.join(base, "gitfile");
			await writeFile(alias, text);
			await symlink(alias, marker);
			expect(inspectWorktreeLinkage(root, storage)).toMatchObject({
				candidateParentRoot: parent,
			});
			expect(
				inspectWorktreeLinkage(root, storage).verifiedParentRoot,
			).toBeUndefined();
			await rm(marker);
			await symlink(path.join(parent, ".git"), marker);
			expect(inspectWorktreeLinkage(root, storage)).toEqual({
				candidateParentRoot: parent,
				checkoutRoot: root,
			});
			await rm(marker);
			await writeFile(marker, text);

			for (const [key, value] of [
				["core.bare", "true"],
				["core.worktree", outside],
			]) {
				git(parent, "config", key, value);
				expect(inspectWorktreeLinkage(root, storage).candidateParentRoot).toBe(
					parent,
				);
				expect(
					inspectWorktreeLinkage(root, storage).verifiedParentRoot,
				).toBeUndefined();
				git(parent, "config", "--unset", key);
			}
			const gitDir = verified.gitDir;
			if (!gitDir) throw Error("Expected gitdir");
			git(parent, "config", "extensions.worktreeConfig", "true");
			git(parent, "config", "core.worktree", parent);
			expect(
				inspectWorktreeLinkage(root, storage).verifiedParentRoot,
			).toBeUndefined();
			await expect(
				service.create({ workingDir: parent }),
			).rejects.toMatchObject({
				code: "unsupported_worktree_repository",
			});
			git(parent, "config", "--unset", "core.worktree");
			git(root, "config", "--worktree", "core.worktree", outside);
			expect(
				inspectWorktreeLinkage(root, storage).verifiedParentRoot,
			).toBeUndefined();
			git(root, "config", "--worktree", "--unset", "core.worktree");
			const back = path.join(gitDir, "gitdir");
			const pointer = await readFile(back, "utf8");
			await writeFile(back, path.join(spoof, ".git"));
			expect(
				inspectWorktreeLinkage(root, storage).verifiedParentRoot,
			).toBeUndefined();
			await writeFile(back, pointer);
			expect(inspectWorktreeLinkage(root, storage).verifiedParentRoot).toBe(
				parent,
			);
		}),
);

test("submodules and bare repositories supply restrictive candidates without permissive linkage", () =>
	withWorktreeFixture(async ({ base, parent, storage }) => {
		const module = path.join(base, "module");
		await initRepo(module);
		git(
			parent,
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"add",
			module,
			"nested",
		);
		const submodule = path.join(parent, "nested");
		expect(inspectWorktreeLinkage(submodule, storage)).toEqual({
			candidateParentRoot: parent,
			checkoutRoot: submodule,
		});

		const bare = path.join(base, "bare.git");
		git(base, "clone", "--bare", parent, bare);
		const checkout = path.join(
			storage.worktreesDir,
			deriveRepoKey(bare),
			"bare-checkout",
		);
		git(bare, "worktree", "add", "--detach", checkout);
		expect(inspectWorktreeLinkage(checkout, storage).candidateParentRoot).toBe(
			bare,
		);
		expect(
			inspectWorktreeLinkage(checkout, storage).verifiedParentRoot,
		).toBeUndefined();
	}));

test.skipIf(process.platform === "win32")(
	"verified worktrees inherit grants, and unverified worktrees inherit only restrictive sandbox policy",
	() =>
		withWorktreeFixture(async ({ base, parent }) => {
			const home = path.join(base, "home");
			await mkdir(home);
			await withWorktreeEnv(
				{ HOME: home, CODELIA_LAYOUT: "home", CODELIA_CONFIG_PATH: undefined },
				async () => {
					const storage = resolveStoragePaths();
					const store = new ProjectsPolicyStore(storage);
					const service = new WorktreeService(storage);
					const root = (await service.create({ workingDir: parent }))
						.worktreePath;
					const outside = path.join(base, "outside");
					git(parent, "worktree", "add", "--detach", outside);
					const state = new RuntimeState();
					const select = (
						workspace: string,
						args: string[] = [],
						env: NodeJS.ProcessEnv = {},
					) =>
						resolveRuntimeSandboxMode(
							{
								...resolveRuntimeEnvironment(),
								workspace: {
									...resolveRuntimeEnvironment().workspace,
									root: workspace,
								},
							},
							{ args, env, store },
						);
					await store.save({
						version: 1,
						projects: {
							[parent]: {
								sandbox_mode: "full-access",
								trust_project_allows: true,
								remembered_tool_allows: [{ tool: "search" }],
							},
						},
					});
					expect((await select(root)).value).toBe("full-access");
					expect((await select(outside)).value).toBe("workspace-write");
					expect(
						(
							await select(root, ["--sandbox-mode=readonly"], {
								CODELIA_SANDBOX_MODE: "full-access",
							})
						).value,
					).toBe("readonly");
					await mkdir(path.join(root, ".codelia"));
					await writeFile(
						path.join(root, ".codelia", "config.json"),
						JSON.stringify({
							version: 1,
							permissions: { allow: [{ tool: "webfetch" }] },
						}),
					);
					expect(await getProjectAllowTrust(state, root)).toMatchObject({
						trusted: true,
						remembered: [{ tool: "search" }],
					});
					expect(await getProjectAllowTrust(state, outside)).toMatchObject({
						trusted: false,
						remembered: [],
					});
					const [remembered, projectRule] = await resolveLocalPermissionAllows(
						state,
						root,
					);
					const revision = localPermissionAllowRevision(state, root);
					const marker = path.join(root, ".git");
					const original = await readFile(marker, "utf8");
					await rm(marker);
					expect(localPermissionAllowRevision(state, root)).not.toBe(revision);
					expect(localAllowStillCurrent(remembered)).toBe(false);
					expect(localAllowStillCurrent(projectRule)).toBe(false);
					await writeFile(marker, original);

					await store.save({
						version: 1,
						projects: {
							[parent]: {
								approval_mode: "trusted",
								remembered_tool_allows: [{ tool: "search" }],
							},
							[root]: {
								trust_project_allows: false,
								remembered_tool_allows: [{ tool: "webfetch" }],
							},
						},
					});
					expect(await getProjectAllowTrust(state, root)).toMatchObject({
						trusted: false,
						remembered: [{ tool: "webfetch" }, { tool: "search" }],
					});
					await store.deleteProject(root);
					expect((await getProjectAllowTrust(state, root)).trusted).toBe(true);
					expect((await getProjectAllowTrust(state, outside)).trusted).toBe(
						false,
					);
					await store.save({
						version: 1,
						projects: {
							[parent]: { approval_mode: "minimal" },
							[root]: { sandbox_mode: "workspace-write" },
						},
					});
					expect((await select(root)).value).toBe("workspace-write");
					expect(await select(outside)).toMatchObject({
						value: "readonly",
						legacy: "minimal",
						source: "project",
					});
				},
			);
		}),
);

test.skipIf(process.platform === "win32")(
	"resource policy projects original and aliased rules onto linked checkouts and refreshes after updates",
	() =>
		withWorktreeFixture(async ({ base, parent }) => {
			const home = path.join(base, "home");
			await mkdir(home);
			await withWorktreeEnv(
				{ HOME: home, CODELIA_LAYOUT: "home", CODELIA_CONFIG_PATH: undefined },
				async () => {
					const root = path.join(base, "unmanaged");
					git(parent, "worktree", "add", "--detach", root);
					await mkdir(path.join(parent, "private"));
					const alias = path.join(base, "parent-alias");
					await symlink(parent, alias);
					await symlink(
						path.join(parent, "private", "absent.txt"),
						path.join(parent, "future"),
					);
					const store = new ProjectsPolicyStore();
					const host = path.join(parent, "host-secret");
					const state = new RuntimeState();
					state.effectiveEnvironment = {
						...state.effectiveEnvironment,
						adapters: {
							...state.effectiveEnvironment.adapters,
							approvalProtectedPaths: [host],
						},
					};
					await store.save({
						version: 1,
						default: { protected_paths: [path.join(alias, "global-secret")] },
						projects: {
							[parent]: { protected_paths: [path.join(parent, "future")] },
							[root]: { protected_paths: [path.join(root, "worktree-only")] },
						},
					});
					const resources = await runtimeResourcePolicy(state, root);
					const sandbox = await SandboxContext.create(root, {
						sandboxMode: "workspace-write",
						protectResources: true,
						extraProtectedPaths: resources.protectedPaths,
					});
					for (const target of [
						host,
						path.join(root, "host-secret"),
						path.join(root, "future"),
						path.join(root, "private", "absent.txt"),
						path.join(root, "global-secret"),
						path.join(root, "worktree-only"),
					])
						expect(() => sandbox.resolvePath(target, "read")).toThrow(
							"protected",
						);
					expect(
						(await runtimeResourcePolicy(state, parent)).protectedPaths,
					).not.toContain(path.join(root, "worktree-only"));
					await store.save({
						version: 1,
						default: { protected_paths: [base] },
					});
					const changed = await runtimeResourcePolicy(state, root);
					expect(changed.protectedPaths).toContain(root);
					expect(changed.protectedPaths).not.toContain(
						path.join(root, "worktree-only"),
					);
				},
			);
		}),
);

test.skipIf(process.platform === "win32")(
	"Auto approve inherits only verified selections and launch rules stay bound to exact project and cwd",
	() =>
		withWorktreeFixture(async ({ base, parent }) => {
			const home = path.join(base, "home");
			await mkdir(home);
			await withWorktreeEnv(
				{ HOME: home, CODELIA_LAYOUT: "home", CODELIA_CONFIG_PATH: undefined },
				async () => {
					const root = (
						await new WorktreeService().create({ workingDir: parent })
					).worktreePath;
					const outside = path.join(base, "outside");
					git(parent, "worktree", "add", "--detach", outside);
					const reviewer = new LocalAutoReview(new RuntimeState());
					reviewer.configuration(parent).select({ mode: "follow" });
					expect(reviewer.status(root).confined_launch_inherited).toBe(true);
					expect(
						reviewer.status(outside).confined_launch_inherited,
					).toBeUndefined();
					const revision = reviewer.confinedLaunchRevision(root);
					reviewer.configuration(parent).select({ mode: "follow" });
					expect(reviewer.confinedLaunchRevision(root)).not.toBe(revision);
					reviewer.configuration(root).disable();
					expect(
						reviewer.status(root).confined_launch_inherited,
					).toBeUndefined();
					expect(reviewer.confinedLaunchRevision(root)).toBeUndefined();
					reviewer.configuration(root).enable();
					expect(
						reviewer.status(root).confined_launch_inherited,
					).toBeUndefined();
					expect(reviewer.confinedLaunchRevision(root)).toBeDefined();

					const store = new LaunchRuleStore(path.join(home, "launch-rules"));
					const executable = path.join(parent, "tracked.txt");
					const find = (project: string, cwd: string) =>
						buildExactLaunchCandidate(
							{
								project,
								cwd,
								executable,
								argv0: executable,
								args: [],
								origin: "operator",
								profile: "development",
								authority: "fixture",
							},
							{ kind: "argv", executable, args: [] },
						)?.rule;
					const dir = path.join(parent, "subdirectory");
					await mkdir(dir);
					const parentRule = find(parent, parent);
					const differentCwd = find(parent, dir);
					const child = find(root, root);
					if (!parentRule || !differentCwd || !child)
						throw Error("Expected test launch rules");
					store.save(parentRule, "project", "fixture");
					expect(store.match(parentRule, "fixture")).toEqual(parentRule);
					expect(store.match(differentCwd, "fixture")).toBeUndefined();
					expect(store.match(child, "fixture")).toBeUndefined();
				},
			);
		}),
);

test.skipIf(process.platform === "win32")(
	"shell requests revalidate inherited mode after parent policy edits and backlink changes",
	() =>
		withWorktreeFixture(async ({ base, parent, storage, service }) => {
			const root = (await service.create({ workingDir: parent })).worktreePath;
			const launches: ShellProtection[] = [];
			const state = new RuntimeState();
			const environment = {
				...resolveRuntimeEnvironment(),
				workspace: { ...resolveRuntimeEnvironment().workspace, root },
				adapters: {
					shellProtectionBackend: {
						supportsReadOnlyPaths: true as const,
						supports: () => true,
						launch: (_invocation: unknown, protection: ShellProtection) => {
							launches.push(protection);
							return {} as ShellChild;
						},
					},
					approvalService: {
						confirm: async ({ requestId }: { requestId: string }) => ({
							requestId,
							choice: "allow_once" as const,
						}),
					},
				},
			};
			state.effectiveEnvironment = environment;
			state.runtimeSandboxRoot = root;
			const store = new ProjectsPolicyStore(storage);
			const select = () =>
				resolveRuntimeSandboxMode(environment, { store, env: {}, args: [] });
			const run = () =>
				authorizeRuntimeShell(state)(
					{ cwd: root, origin: "operator", source: "bun test" },
					(launch) => launch(),
				);
			const { gitDir } = inspectWorktreeLinkage(root, storage);
			if (!gitDir) throw Error("Expected a worktree gitdir");
			await store.writeProjectMode(parent, "full-access");
			state.sandboxMode = await select();
			await run();
			await store.writeProjectMode(parent, "readonly");
			await run();
			await store.deleteProject(parent);
			await run();
			await store.writeProjectMode(parent, "full-access");
			await writeFile(
				path.join(gitDir, "gitdir"),
				path.join(base, "missing", ".git"),
			);
			await run();
			expect(launches.map(({ profile }) => profile)).toEqual([
				"full-access",
				"investigation",
				"development",
				"development",
			]);
		}),
);

test.skipIf(process.platform === "win32")(
	"linked worktrees re-resolve inherited full-access for tool approval when parent mode changes or linkage breaks",
	() =>
		withWorktreeFixture(async ({ base, parent, storage, service }) => {
			const { createRuntimeToolApproval } = await import(
				"../src/permissions/tool-approval"
			);
			const { defineTool } = await import("@codelia/core");
			const { z } = await import("zod");
			const root = (await service.create({ workingDir: parent })).worktreePath;
			let prompts = 0;
			const state = new RuntimeState();
			const environment = {
				...resolveRuntimeEnvironment(),
				workspace: { ...resolveRuntimeEnvironment().workspace, root },
				adapters: {
					approvalService: {
						confirm: async ({ requestId }: { requestId: string }) => {
							prompts += 1;
							return {
								requestId,
								choice: "allow_once" as const,
							};
						},
					},
				},
			};
			state.effectiveEnvironment = environment;
			state.runtimeSandboxRoot = root;
			const store = new ProjectsPolicyStore(storage);
			const select = () =>
				resolveRuntimeSandboxMode(environment, { store, env: {}, args: [] });
			const mcpTool = defineTool({
				name: "mcp__fixture__op",
				description: "fixture mcp",
				input: z.object({ value: z.string() }),
				execute: async () => "ok",
			});
			const toolApproval = createRuntimeToolApproval({
				state,
				builtinNames: new Set(),
			});
			const wrapped = toolApproval.wrap(mcpTool, "mcp");
			const ctx: import("@codelia/core").ToolContext = {
				deps: {},
				resolve: async (key) => key.create(),
			};
			const { gitDir } = inspectWorktreeLinkage(root, storage);
			if (!gitDir) throw Error("Expected a worktree gitdir");

			// Inherited full-access auto-allows tool invocation with 0 prompts.
			await store.writeProjectMode(parent, "full-access");
			state.sandboxMode = await select();
			expect(
				await wrapped.executeRaw(JSON.stringify({ value: "1" }), ctx),
			).toMatchObject({ type: "text", text: "ok" });
			expect(prompts).toBe(0);

			// Switching parent checkout to readonly revokes full-access auto-allow immediately.
			await store.writeProjectMode(parent, "readonly");
			expect(
				await wrapped.executeRaw(JSON.stringify({ value: "2" }), ctx),
			).toMatchObject({ type: "text", text: "ok" });
			expect(prompts).toBe(1);

			// Re-enabling full-access on parent while breaking worktree linkage falls back to workspace-write (prompts).
			await store.writeProjectMode(parent, "full-access");
			await writeFile(
				path.join(gitDir, "gitdir"),
				path.join(base, "missing", ".git"),
			);
			expect(
				await wrapped.executeRaw(JSON.stringify({ value: "3" }), ctx),
			).toMatchObject({ type: "text", text: "ok" });
			expect(prompts).toBe(2);
		}),
);

test.skipIf(process.platform === "win32")(
	"worktree storage and repo containers require safe ownership modes",
	() =>
		withWorktreeFixture(async ({ base, parent, storage, service }) => {
			const root = (await service.create({ workingDir: parent })).worktreePath;
			for (const directory of [
				storage.worktreesDir,
				path.dirname(root),
				base,
			]) {
				await chmod(directory, 0o770);
				expect(
					inspectWorktreeLinkage(root, storage).verifiedParentRoot,
				).toBeUndefined();
				await chmod(directory, 0o700);
				expect(inspectWorktreeLinkage(root, storage).verifiedParentRoot).toBe(
					parent,
				);
			}
			expect(
				disjointWorktreesDir({ ...storage, worktreesDir: os.tmpdir() }),
			).toBeUndefined();
			const paths = (workspace: string, writeRoots = [workspace]) =>
				workspacePathProtection(
					workspace,
					[],
					[],
					"workspace-write",
					false,
					[],
					{ storage, writeRoots },
				);
			expect(paths(base).readOnlyPaths).toContain(storage.worktreesDir);
			expect(paths(path.dirname(root)).readOnlyPaths).toContain(
				storage.worktreesDir,
			);
			expect(paths(root).readOnlyPaths).not.toContain(storage.worktreesDir);
			expect(paths(root, [root, base]).readOnlyPaths).toContain(
				storage.worktreesDir,
			);
		}),
);

test.skipIf(process.platform === "win32")(
	"primary and linked workspaces hide parent-private files in newly registered sibling checkouts",
	() =>
		withWorktreeFixture(async ({ base, parent }) => {
			const home = path.join(base, "home");
			await mkdir(home);
			await withWorktreeEnv(
				{ HOME: home, CODELIA_LAYOUT: "home" },
				async () => {
					const service = new WorktreeService();
					const privateFile = "private.txt";
					const first = (await service.create({ workingDir: parent }))
						.worktreePath;
					const readerAt = (root: string) => {
						const state = new RuntimeState();
						state.runtimeSandboxRoot = root;
						return runtimeResourceReader(state, root);
					};
					const primaryReader = await readerAt(parent);
					const linkedReader = await readerAt(first);
					const second = (await service.create({ workingDir: parent }))
						.worktreePath;
					const privateSibling = path.join(second, privateFile);
					await writeFile(privateSibling, "fixture");
					expect(await primaryReader.readText(privateSibling)).toBe("fixture");
					expect(await linkedReader.allows(privateSibling)).toBe(true);
					await new ProjectsPolicyStore().save({
						version: 1,
						projects: {
							[parent]: { protected_paths: [path.join(parent, privateFile)] },
						},
					});
					for (const reader of [primaryReader, linkedReader]) {
						expect(await reader.allows(privateSibling)).toBe(false);
						await expect(reader.readText(privateSibling)).rejects.toThrow(
							"Path is protected",
						);
					}
					const third = (await service.create({ workingDir: parent }))
						.worktreePath;
					expect(await linkedReader.allows(path.join(third, privateFile))).toBe(
						false,
					);
				},
			);
		}),
);

test.skipIf(process.platform === "win32")(
	"linked subdirectories and separate Git directories inherit only restrictive parent policy",
	() =>
		withWorktreeFixture(async ({ base, parent, storage, service }) => {
			const root = (await service.create({ workingDir: parent })).worktreePath;
			const child = path.join(root, "subdir");
			await mkdir(child);
			const store = new ProjectsPolicyStore(storage);
			const select = (workspace: string) =>
				resolveRuntimeSandboxMode(
					{
						...resolveRuntimeEnvironment(),
						workspace: {
							...resolveRuntimeEnvironment().workspace,
							root: workspace,
						},
					},
					{ store, env: {}, args: [] },
				);
			await store.writeProjectMode(parent, "full-access");
			expect((await select(child)).value).toBe("workspace-write");
			await store.save({
				version: 1,
				projects: {
					[parent]: {
						sandbox_mode: "readonly",
						protected_paths: [path.join(parent, "private")],
					},
				},
			});
			expect((await select(child)).value).toBe("readonly");
			expect(inspectWorktreeLinkage(child, storage)).toMatchObject({
				candidateParentRoot: parent,
				checkoutRoot: root,
			});
			expect(
				inspectWorktreeLinkage(child, storage).verifiedParentRoot,
			).toBeUndefined();
			const { resolveWorkspaceProtectedPaths } = await import(
				"../src/permissions/runtime-resource-policy"
			);
			expect(
				await resolveWorkspaceProtectedPaths(child, { storage }),
			).toContain(path.join(root, "private"));

			const separate = path.join(base, "separate-admin");
			git(parent, "init", "--separate-git-dir", separate);
			git(parent, "config", "core.worktree", path.relative(separate, parent));
			const separateChild = path.join(base, "separate-checkout");
			git(parent, "worktree", "add", "--detach", separateChild);
			const linkage = inspectWorktreeLinkage(separateChild, storage);
			expect(linkage.candidateParentRoot).toBe(parent);
			expect(linkage.verifiedParentRoot).toBeUndefined();
			expect((await select(separateChild)).value).toBe("readonly");
			expect(
				await resolveWorkspaceProtectedPaths(separateChild, { storage }),
			).toContain(path.join(separateChild, "private"));
		}),
);

test("resource policy cache invalidates on directory identity changes", () =>
	withWorktreeFixture(async ({ base }) => {
		const root = path.join(base, "workspace");
		await mkdir(root);
		const state = new RuntimeState();
		const initial = await runtimeResourcePolicy(state, root);
		expect(await runtimeResourcePolicy(state, root)).toBe(initial);
		await rename(root, path.join(base, "old-workspace"));
		await mkdir(root);
		expect(await runtimeResourcePolicy(state, root)).not.toBe(initial);
	}));

test.skipIf(process.platform === "win32")(
	"a nested Git repository retains enclosing restrictions without inheriting grants",
	() =>
		withWorktreeFixture(async ({ parent, storage, service }) => {
			const { worktreePath } = await service.create({ workingDir: parent });
			const nested = path.join(worktreePath, "nested");
			await mkdir(nested);
			git(nested, "init");
			const store = new ProjectsPolicyStore(storage);
			const environment = resolveRuntimeEnvironment();
			const select = () =>
				resolveRuntimeSandboxMode(
					{
						...environment,
						workspace: { ...environment.workspace, root: nested },
					},
					{ args: [], env: {}, store },
				);
			expect(inspectWorktreeLinkage(nested, storage)).toEqual({
				checkoutRoot: nested,
				commonDir: path.join(nested, ".git"),
				restrictiveCandidateRoots: [worktreePath, parent],
			});
			await store.save({
				version: 1,
				projects: {
					[parent]: { sandbox_mode: "full-access", trust_project_allows: true },
					[worktreePath]: {
						sandbox_mode: "full-access",
						trust_project_allows: true,
					},
				},
			});
			expect((await select()).value).toBe("workspace-write");
			for (const restricted of [parent, worktreePath]) {
				await store.save({
					version: 1,
					projects: {
						[parent]: {
							protected_paths: [path.join(parent, "nested", "projected.txt")],
						},
						[worktreePath]: {
							protected_paths: [path.join(nested, "local.txt")],
						},
						[nested]: { sandbox_mode: "workspace-write" },
					},
				});
				if (restricted === parent)
					await store.writeProjectMode(parent, "readonly");
				else {
					const policy = await store.load();
					if (!policy?.projects) throw new Error("Missing fixture projects");
					policy.projects[worktreePath].approval_mode = "minimal";
					await store.save(policy);
				}
				expect((await select()).value).toBe("readonly");
				expect(
					await resolveWorkspaceProtectedPaths(nested, { storage }),
				).toEqual(
					expect.arrayContaining([
						path.join(nested, "projected.txt"),
						path.join(nested, "local.txt"),
					]),
				);
			}
		}),
);

test.skipIf(process.platform === "win32")(
	"an active resource reader follows protected symlink retargets across checkouts",
	() =>
		withWorktreeFixture(async ({ base, parent }) => {
			const home = path.join(base, "home");
			await mkdir(home);
			await withWorktreeEnv(
				{ HOME: home, CODELIA_LAYOUT: "home" },
				async () => {
					const state = new RuntimeState();
					const service = new WorktreeService();
					const { worktreePath } = await service.create({ workingDir: parent });
					state.runtimeSandboxRoot = worktreePath;
					const first = "tracked.txt";
					const second = "next.txt";
					await writeFile(path.join(parent, second), "primary");
					await writeFile(path.join(worktreePath, second), "sibling");
					const alias = path.join(parent, "protected-link");
					await symlink(first, alias);
					await new ProjectsPolicyStore().save({
						version: 1,
						projects: { [parent]: { protected_paths: [alias] } },
					});
					const reader = await runtimeResourceReader(state, worktreePath);
					expect(await reader.allows(path.join(worktreePath, first))).toBe(
						false,
					);
					expect(await reader.readText(path.join(worktreePath, second))).toBe(
						"sibling",
					);
					await rm(alias);
					await symlink(second, alias);
					expect(await reader.allows(path.join(worktreePath, second))).toBe(
						false,
					);
					await expect(
						reader.readText(path.join(worktreePath, second)),
					).rejects.toThrow();
					expect(await reader.allows(path.join(worktreePath, first))).toBe(
						true,
					);
				},
			);
		}),
);
