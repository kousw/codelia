import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { ProjectsPolicyStore, resolveStoragePaths } from "@codelia/storage";
import { resolveWorktreeConfig } from "../src/config";
import { resolveRuntimeEnvironment } from "../src/environment";
import { LinuxMxcBackend } from "../src/permissions/linux-mxc-backend";
import { LinuxRunscBackend } from "../src/permissions/linux-shell-backend";
import { runRuntimeWorktreeSetup } from "../src/permissions/runtime-approval";
import {
	runtimeReadOnlyPaths,
	type ShellProtection,
	UserShellBackend,
} from "../src/permissions/shell-backend";
import { createToolContext } from "../src/rpc/tool";
import { createSandboxKey, SandboxContext } from "../src/sandbox/context";
import { createEditTool } from "../src/tools/edit";
import { createWriteTool } from "../src/tools/write";
import { WorktreeService } from "../src/worktree/service";
import {
	copyWorktreeIncludes,
	runWorktreeSetupCommand,
} from "../src/worktree/setup";
import { git, withWorktreeEnv, withWorktreeFixture } from "./fixtures/worktree";

test.skipIf(process.platform === "win32")(
	"worktree config keeps project command provenance and takes inclusion policy from the global layer",
	() =>
		withWorktreeFixture(async ({ base, parent }) => {
			const global = path.join(base, "global.json");
			const config = path.join(parent, ".codelia", "config.json");
			await mkdir(path.dirname(config));
			await writeFile(
				global,
				JSON.stringify({
					version: 1,
					worktree: {
						include_files: ["*.local"],
						use_worktreeinclude: true,
						setup_command: "printf global",
					},
				}),
				{ mode: 0o600 },
			);
			await writeFile(
				config,
				JSON.stringify({
					version: 1,
					worktree: {
						include_files: ["*"],
						use_worktreeinclude: false,
						setup_command: "printf project",
					},
				}),
			);
			await withWorktreeEnv({ CODELIA_CONFIG_PATH: global }, async () => {
				expect(await resolveWorktreeConfig(parent)).toEqual({
					include_files: ["*.local"],
					use_worktreeinclude: true,
					ignoredProjectIncludePolicy: true,
					setup_command: { command: "printf project", source: "project" },
				});
				await rm(config);
				expect(
					(await resolveWorktreeConfig(parent)).setup_command?.source,
				).toBe("global");
				await chmod(global, 0o662);
				expect(await resolveWorktreeConfig(parent)).toMatchObject({
					include_files: undefined,
					untrustedGlobalIncludePolicy: true,
				});
			});
			await writeFile(config, await readFile(global, "utf8"));
			await withWorktreeEnv({ CODELIA_CONFIG_PATH: config }, async () => {
				expect(await resolveWorktreeConfig(parent)).toMatchObject({
					include_files: undefined,
					use_worktreeinclude: undefined,
					ignoredProjectIncludePolicy: true,
					setup_command: { command: "printf global", source: "project" },
				});
			});
		}),
);

test.skipIf(process.platform === "win32")(
	"includes require opt-in and skip protected, unsafe, tracked, or existing destinations",
	() =>
		withWorktreeFixture(async ({ base, parent, storage, service }) => {
			await writeFile(
				path.join(parent, ".gitignore"),
				"*.local\n.codelia/\nchild-input\nsettings/\n",
			);
			git(parent, "add", ".gitignore");
			git(parent, "commit", "-m", "ignore rules");
			git(parent, "checkout", "-b", "bootstrap");
			await writeFile(
				path.join(parent, "tracked.local"),
				"tracked destination",
			);
			git(parent, "add", "-f", "tracked.local");
			git(parent, "commit", "-m", "tracked bootstrap file");
			git(parent, "checkout", "main");
			for (const name of [
				"copy.local",
				"tracked.local",
				"existing.local",
				"parent.local",
				"global.local",
				"host.local",
				"worktree.local",
				"unignored",
				"child-input",
			])
				await writeFile(path.join(parent, name), name);
			await mkdir(path.join(parent, ".codelia"));
			await writeFile(
				path.join(parent, ".codelia", "config.json"),
				"project authority",
			);
			await mkdir(path.join(parent, "settings"));
			await writeFile(path.join(parent, "settings", "file"), "nested ignored");
			await writeFile(
				path.join(parent, ".worktreeinclude"),
				"*.local\n.codelia/**\nsettings/**\nunignored\n",
			);
			await symlink(
				path.join(base, "outside"),
				path.join(parent, "link.local"),
			);
			await mkdir(path.join(base, "outside"));
			const { worktreePath: root } = await service.create({
				workingDir: parent,
				baseRef: "bootstrap",
			});
			await rm(path.join(root, "tracked.local"));
			await writeFile(path.join(root, "existing.local"), "preserve");
			await writeFile(path.join(root, ".worktreeinclude"), "child-input\n");
			await symlink(path.join(base, "outside"), path.join(root, "settings"));
			const store = new ProjectsPolicyStore(storage);
			await store.save({
				version: 1,
				default: { protected_paths: [path.join(parent, "global.local")] },
				projects: {
					[parent]: { protected_paths: [path.join(parent, "parent.local")] },
					[root]: { protected_paths: [path.join(root, "worktree.local")] },
				},
			});
			const options = {
				parentRoot: parent,
				worktreeRoot: root,
				storage,
				hostProtectedPaths: [path.join(parent, "host.local")],
			};
			expect(await copyWorktreeIncludes({ ...options, config: {} })).toEqual({
				copied: [],
				skipped: [],
			});
			expect(
				await copyWorktreeIncludes({
					...options,
					config: { use_worktreeinclude: true, include_files: ["unignored"] },
				}),
			).toMatchObject({ copied: ["copy.local"] });
			expect(await readFile(path.join(root, "copy.local"), "utf8")).toBe(
				"copy.local",
			);
			expect(await readFile(path.join(root, "existing.local"), "utf8")).toBe(
				"preserve",
			);
			for (const name of [
				"tracked.local",
				"parent.local",
				"global.local",
				"host.local",
				"worktree.local",
				"unignored",
				"child-input",
				".codelia",
				"link.local",
				"settings/file",
			]) {
				expect(existsSync(path.join(root, name))).toBe(false);
			}
			expect(existsSync(path.join(base, "outside", "file"))).toBe(false);
			expect(
				await copyWorktreeIncludes({
					...options,
					config: { include_files: ["child-input"] },
				}),
			).toEqual({ copied: ["child-input"], skipped: [] });
		}),
);

test.skipIf(process.platform === "win32")(
	"include candidates must also be ignored on the destination base branch",
	() =>
		withWorktreeFixture(async ({ parent, storage, service }) => {
			git(parent, "branch", "without-ignore");
			await writeFile(path.join(parent, ".gitignore"), ".env.local\n");
			git(parent, "add", ".gitignore");
			git(parent, "commit", "-m", "ignore local bootstrap");
			await writeFile(path.join(parent, ".worktreeinclude"), ".env.local\n");
			await writeFile(path.join(parent, ".env.local"), "fixture");
			const { worktreePath } = await service.create({
				workingDir: parent,
				baseRef: "without-ignore",
			});
			expect(
				await copyWorktreeIncludes({
					parentRoot: parent,
					worktreeRoot: worktreePath,
					storage,
					config: { use_worktreeinclude: true },
				}),
			).toEqual({
				copied: [],
				skipped: [{ path: ".env.local", reason: "not_ignored_in_destination" }],
			});
			expect(existsSync(path.join(worktreePath, ".env.local"))).toBe(false);
		}),
);

test.skipIf(process.platform === "win32")(
	"setup displays its checkout and command, requires consent, and only uses host access for run_host",
	() =>
		withWorktreeFixture(async ({ base, parent, storage, service, baseSha }) => {
			const { worktreePath: root } = await service.create({
				workingDir: parent,
			});
			await new ProjectsPolicyStore(storage).writeProjectAllowTrust(
				root,
				true,
				() => undefined,
			);
			const outside = path.join(base, "host-output");
			const command = `printf 'approved' > "${outside}"`;
			const options = {
				worktreeRoot: root,
				baseSha,
				storage,
				setupCommand: { command, source: "project" as const },
			};
			const approvals: unknown[] = [];
			expect(
				await runWorktreeSetupCommand({
					...options,
					backend: null,
					confirm: (request) => {
						approvals.push(request);
						return "cancel";
					},
				}),
			).toEqual({ status: "cancelled" });
			expect(approvals).toEqual([
				{ command, baseSha, worktreeRoot: root, source: "project" },
			]);
			expect(existsSync(outside)).toBe(false);
			await expect(
				runWorktreeSetupCommand({
					...options,
					backend: null,
					confirm: () => "run_confined",
				}),
			).rejects.toMatchObject({
				code: "worktree_setup_sandbox_unavailable",
			});
			expect(existsSync(outside)).toBe(false);
			const launches: ShellProtection[] = [];
			expect(
				await runWorktreeSetupCommand({
					...options,
					confirm: () => "run_confined",
					backend: {
						supportsReadOnlyPaths: true as const,
						supports: () => true,
						launch: (invocation, protection) => {
							expect(invocation).toMatchObject({
								kind: "source",
								source: command,
							});
							launches.push(protection);
							return spawn("/usr/bin/true", [], {
								stdio: ["ignore", "pipe", "pipe"],
							});
						},
					},
				}),
			).toMatchObject({ status: "completed", exitCode: 0 });
			expect(launches).toEqual([
				expect.objectContaining({
					profile: "development",
					root,
					writeRoots: [root],
				}),
			]);
			expect(existsSync(outside)).toBe(false);
			const environment = resolveRuntimeEnvironment();
			for (const adapters of [
				{ approvalProtectedPaths: [outside] },
				{ approvalRequireAnalysis: true },
			]) {
				await expect(
					runRuntimeWorktreeSetup(
						{ ...environment, adapters },
						{ ...options, confirm: () => "run_host" },
					),
				).rejects.toMatchObject({
					code: "worktree_setup_host_escalation_disallowed",
				});
				expect(existsSync(outside)).toBe(false);
			}
			expect(
				await runRuntimeWorktreeSetup(environment, {
					...options,
					confirm: () => "run_host",
				}),
			).toMatchObject({ status: "completed", exitCode: 0 });
			expect(await readFile(outside, "utf8")).toBe("approved");
			await expect(
				runWorktreeSetupCommand({
					...options,
					allowHostEscalation: true,
					hostEscalationBackend: new UserShellBackend(),
					confirm: () => {
						git(
							root,
							"commit",
							"--allow-empty",
							"-m",
							"checkout moved during confirmation",
						);
						return "run_host";
					},
				}),
			).rejects.toMatchObject({ code: "worktree_setup_checkout_changed" });
		}),
);

const liveBackends = [
	...(process.platform === "darwin" &&
	process.env.CODELIA_TEST_APPROVAL_MAC_LIVE === "1"
		? ["Seatbelt"]
		: []),
	...(process.platform === "linux" &&
	process.env.CODELIA_TEST_APPROVAL_LINUX_MXC_LIVE === "1"
		? ["MXC"]
		: []),
	...(process.platform === "linux" &&
	process.env.CODELIA_TEST_APPROVAL_LINUX_LIVE === "1"
		? ["gVisor"]
		: []),
];
const liveLayouts = (["home", "xdg"] as const).flatMap((layout) =>
	(liveBackends.length ? liveBackends : ["disabled"]).map((backend) => ({
		layout,
		backend,
	})),
);

test.skipIf(liveBackends.length === 0).each(liveLayouts)(
	"managed $layout worktrees admit built-in and $backend shell writes while protecting storage and siblings",
	({ layout, backend }) =>
		withWorktreeFixture(async ({ base, parent }) => {
			const home = path.join(base, "home");
			await mkdir(home);
			await withWorktreeEnv(
				{
					HOME: home,
					CODELIA_LAYOUT: layout,
					CODELIA_CONFIG_PATH: undefined,
					XDG_CONFIG_HOME: path.join(home, "config"),
					XDG_CACHE_HOME: path.join(home, "cache"),
					XDG_STATE_HOME: path.join(home, "state"),
					XDG_DATA_HOME: path.join(home, "data"),
				},
				async () => {
					const storage = resolveStoragePaths();
					const service = new WorktreeService(storage);
					const { worktreePath: root, baseSha } = await service.create({
						workingDir: parent,
					});
					// Rootless Linux MXC and gVisor require an existing `.codelia`
					// read-only mountpoint inside a writable workspace root, matching
					// sandbox-git-writes.test.ts and command-approval-platform.test.ts.
					if (backend !== "Seatbelt") {
						await mkdir(path.join(root, ".codelia"));
					}
					const sibling = (await service.create({ workingDir: parent }))
						.worktreePath;
					const blocked = [
						path.join(storage.root, "state"),
						path.join(storage.configDir, "policy"),
						path.join(storage.credentialsDir, "private"),
						path.join(sibling, "sibling"),
					];
					for (const file of blocked) {
						await mkdir(path.dirname(file), { recursive: true });
						await writeFile(file, "preserved");
					}
					expect(runtimeReadOnlyPaths()).not.toContain(storage.worktreesDir);
					const ctx = await SandboxContext.create(root, {
						sandboxMode: "workspace-write",
						protectResources: true,
					});
					const key = createSandboxKey(ctx);
					const write = createWriteTool(key);
					const edit = createEditTool(key);
					const context = createToolContext();
					const writeFileWithTool = (file_path: string, content: string) =>
						write.executeRaw(JSON.stringify({ file_path, content }), context);
					const editFileWithTool = (file_path: string, old_string: string) =>
						edit.executeRaw(
							JSON.stringify({
								file_path,
								old_string,
								new_string: "built-in edit",
							}),
							context,
						);
					expect(
						await writeFileWithTool("tracked.txt", "built-in write"),
					).toMatchObject({ type: "json" });
					expect(
						await editFileWithTool("tracked.txt", "built-in write"),
					).toMatchObject({ type: "json" });
					expect(await readFile(path.join(root, "tracked.txt"), "utf8")).toBe(
						"built-in edit",
					);
					for (const file of blocked) {
						await expect(writeFileWithTool(file, "changed")).rejects.toThrow();
						await expect(editFileWithTool(file, "preserved")).rejects.toThrow();
					}
					const command = [
						"printf shell > shell-output",
						...blocked.map(
							(file) =>
								`if { printf changed > "${file}"; } 2>/dev/null; then exit 41; fi`,
						),
					].join("\n");
					const shellProtectionBackend =
						backend === "MXC"
							? new LinuxMxcBackend()
							: backend === "gVisor"
								? new LinuxRunscBackend()
								: undefined;
					expect(
						await runRuntimeWorktreeSetup(
							resolveRuntimeEnvironment({
								adapters: { shellProtectionBackend },
							}),
							{
								worktreeRoot: root,
								baseSha,
								storage,
								confirm: () => "run_confined",
								setupCommand: { command, source: "global" },
							},
						),
					).toMatchObject({ status: "completed", exitCode: 0 });
					expect(await readFile(path.join(root, "shell-output"), "utf8")).toBe(
						"shell",
					);
					for (const file of blocked)
						expect(await readFile(file, "utf8")).toBe("preserved");
				},
			);
		}),
);

test.skipIf(process.platform === "win32")(
	"broad include patterns never copy Codelia authority from storage inside the source checkout",
	() =>
		withWorktreeFixture(
			async ({ parent, storage, service }) => {
				await writeFile(
					path.join(parent, ".gitignore"),
					"settings/\n*.local\n",
				);
				git(parent, "add", ".gitignore");
				git(parent, "commit", "-m", "ignored settings");
				await mkdir(storage.credentialsDir, { recursive: true, mode: 0o700 });
				await writeFile(storage.authFile, "fixture credential");
				await writeFile(storage.configFile, "fixture authority");
				await writeFile(path.join(parent, "copy.local"), "fixture");
				const { worktreePath } = await service.create({ workingDir: parent });
				expect(
					await copyWorktreeIncludes({
						parentRoot: parent,
						worktreeRoot: worktreePath,
						storage,
						config: { include_files: ["**/*"] },
					}),
				).toMatchObject({ copied: ["copy.local"] });
				expect(existsSync(path.join(worktreePath, "settings"))).toBe(false);
			},
			(base) => {
				const storage = resolveStoragePaths({
					rootOverride: path.join(base, "parent", "settings"),
				});
				return {
					...storage,
					worktreesDir: path.join(base, "managed-checkouts"),
				};
			},
		),
);

test.skipIf(process.platform === "win32")(
	"include discovery stays scoped when a large unrelated directory is ignored",
	() =>
		withWorktreeFixture(async ({ parent, storage, service }) => {
			await writeFile(
				path.join(parent, ".gitignore"),
				"node_modules/\n*.local\n",
			);
			git(parent, "add", ".gitignore");
			git(parent, "commit", "-m", "ignore dependencies");
			// A single ignored inventory of these path names would exceed Git's 16 MiB capture limit.
			const dependencies = path.join(
				parent,
				"node_modules",
				...["a", "b", "c"].map((letter) => letter.repeat(210)),
			);
			await mkdir(dependencies, { recursive: true });
			for (let group = 0; group < 160; group++) {
				const folder = path.join(dependencies, `package-${group}`);
				await mkdir(folder);
				await Promise.all(
					Array.from({ length: 128 }, (_, index) =>
						writeFile(
							path.join(folder, `file-${index}-${"x".repeat(205)}`),
							"",
						),
					),
				);
			}
			await writeFile(path.join(parent, "copy.local"), "fixture");
			const { worktreePath } = await service.create({ workingDir: parent });
			expect(
				await copyWorktreeIncludes({
					parentRoot: parent,
					worktreeRoot: worktreePath,
					storage,
					config: { include_files: ["copy.local"] },
				}),
			).toMatchObject({ copied: ["copy.local"] });
			expect(existsSync(path.join(worktreePath, "node_modules"))).toBe(false);
		}),
	15_000,
);

test.skipIf(process.platform === "win32")(
	"setup returns bounded stdout and stderr tails and cancels the process group",
	() =>
		withWorktreeFixture(async ({ base, parent, storage, service, baseSha }) => {
			const { worktreePath } = await service.create({ workingDir: parent });
			const options = {
				worktreeRoot: worktreePath,
				baseSha,
				storage,
				setupCommand: { command: "printf fixture", source: "project" as const },
				confirm: () => "run_confined" as const,
			};
			const launch = {
				supportsReadOnlyPaths: true as const,
				supports: () => true,
			};
			const result = await runWorktreeSetupCommand({
				...options,
				backend: {
					...launch,
					launch: () =>
						spawn(
							process.execPath,
							[
								"-e",
								'process.stdout.write("x".repeat(70000) + "out"); process.stderr.write("y".repeat(70000) + "err"); process.exitCode = 7;',
							],
							{ stdio: ["ignore", "pipe", "pipe"], detached: true },
						),
				},
			});
			expect(result).toMatchObject({
				status: "completed",
				exitCode: 7,
				stdoutTail: `${"x".repeat(32 * 1024 - 3)}out`,
				stderrTail: `${"y".repeat(32 * 1024 - 3)}err`,
			});

			const controller = new AbortController();
			const survivor = path.join(base, "child-survived");
			const cancelled = await runWorktreeSetupCommand({
				...options,
				signal: controller.signal,
				backend: {
					...launch,
					launch: () => {
						const child = spawn(
							"/bin/sh",
							[
								"-c",
								'(sleep 1; printf survived > "$1") & printf ready; wait',
								"fixture",
								survivor,
							],
							{ stdio: ["ignore", "pipe", "pipe"], detached: true },
						);
						child.stdout.once("data", () => controller.abort());
						return child;
					},
				},
			});
			expect(cancelled).toEqual({
				status: "cancelled",
				stdoutTail: "ready",
				stderrTail: "",
			});
			expect(existsSync(survivor)).toBe(false);
		}),
);
