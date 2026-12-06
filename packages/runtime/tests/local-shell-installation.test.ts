import { expect, test } from "bun:test";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApprovalDispatcher } from "../src/permissions/dispatch";
import {
	localShellInstallPaths,
	protectsAdditionalWritePaths,
} from "../src/permissions/local-shell-installation";
import { createShellAuthorizer } from "../src/permissions/shell-approval";
import {
	protectedSeatbeltAncestors,
	runtimeReadOnlyPaths,
	type ShellChild,
	type ShellProtection,
	workspacePathProtection,
} from "../src/permissions/shell-backend";
import { SandboxContext } from "../src/sandbox/context";
import { createDirectoryMutationBroker } from "../src/sandbox/file-mutations";

test.skipIf(process.platform === "win32")(
	"standalone reserves its version tree inside the workspace and fails closed if libexec cannot be verified",
	async () => {
		const root = realpathSync(
			mkdtempSync(path.join(tmpdir(), "codelia-standalone-policy-")),
		);
		const version = path.join(root, "versions", "1.2.3");
		const executable = path.join(version, "bin", "codelia");
		const libexec = path.join(version, "libexec");
		const alias = path.join(root, "codelia");
		const original = process.execPath;
		const constants = globalThis as typeof globalThis & {
			__CODELIA_INSTALL_LAYOUT__?: string;
		};
		const layout = constants.__CODELIA_INSTALL_LAYOUT__;
		try {
			mkdirSync(path.dirname(executable), { recursive: true });
			mkdirSync(libexec);
			writeFileSync(executable, "fixture");
			symlinkSync(executable, alias);
			process.execPath = alias;
			constants.__CODELIA_INSTALL_LAYOUT__ = "standalone";

			expect(localShellInstallPaths()).toEqual([version]);
			expect(
				protectsAdditionalWritePaths([root], localShellInstallPaths()),
			).toBe(false);
			expect(
				protectsAdditionalWritePaths([libexec], localShellInstallPaths()),
			).toBe(false);
			expect(runtimeReadOnlyPaths()).toContain(version);
			const protection = (): ShellProtection => ({
				profile: "development",
				root,
				cwd: root,
				stdin: "pipe",
				writeRoots: [root],
				...workspacePathProtection(root),
			});
			expect(protection().readOnlyPaths).toContain(version);
			expect(protection().readOnlyAliasPaths).toContain(version);
			expect(protectedSeatbeltAncestors(protection())).toContain(
				path.dirname(version),
			);
			const ctx = await SandboxContext.create(root, {
				protectResources: true,
				sandboxMode: "workspace-write",
			});
			expect(ctx.resolvePath(executable, "read")).toBe(executable);
			expect(() => ctx.resolvePath(executable, "write")).toThrow();
			expect(() =>
				ctx.resolvePath(path.join(libexec, "replacement"), "write"),
			).toThrow();
			expect(ctx.resolvePath(path.join(root, "output.txt"), "write")).toBe(
				path.join(root, "output.txt"),
			);
			const linked = path.join(root, "linked-executable");
			linkSync(executable, linked);
			await expect(
				ctx.writeSelectedFile(linked, "replacement"),
			).rejects.toThrow("Path aliases a read-only file");
			expect(readFileSync(executable, "utf8")).toBe("fixture");
			rmSync(linked);

			const output = path.join(root, "output.txt");
			writeFileSync(output, "original");
			const approved = ctx.bindFiles([ctx.selectFile(output, "write")]);

			const unexpectedLaunch = () => {
				throw new Error("unexpected backend launch");
			};
			const backend = { supports: () => true, launch: unexpectedLaunch };
			const authorize = createShellAuthorizer({
				root,
				backend,
				dispatcher: new ApprovalDispatcher({}),
			});
			const broker = createDirectoryMutationBroker({
				backend,
				resolveProtection: protection,
			});
			const pendingWrite = approved.writeSelectedFile(output, "in-flight");
			rmSync(libexec, { recursive: true });
			await expect(pendingWrite).rejects.toThrow(
				"Invalid standalone Codelia installation",
			);
			await expect(
				approved.writeSelectedFile(output, "updated"),
			).rejects.toThrow("Invalid standalone Codelia installation");
			expect(readFileSync(output, "utf8")).toBe("original");
			for (const resolve of [
				localShellInstallPaths,
				runtimeReadOnlyPaths,
				broker.supports,
			])
				expect(() => resolve()).toThrow(
					"Invalid standalone Codelia installation",
				);
			await expect(
				authorize(
					{ argv: ["/bin/echo", "fixture"], cwd: root, origin: "parent_agent" },
					(admit) => admit(),
				),
			).rejects.toThrow("Invalid standalone Codelia installation");
			symlinkSync(root, libexec);
			await expect(
				SandboxContext.create(root, { protectResources: true }),
			).rejects.toThrow("Invalid standalone Codelia installation");
		} finally {
			process.execPath = original;
			constants.__CODELIA_INSTALL_LAYOUT__ = layout;
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"confined operations reserve the installer-managed versions directory",
	async () => {
		const root = realpathSync(
			mkdtempSync(path.join(tmpdir(), "codelia-installed-policy-")),
		);
		const versions = path.join(root, "custom-install", "versions");
		const releases = path.join(versions, ".releases");
		const release = path.join(releases, "1.2.3.AbCd1234");
		const published = path.join(versions, "1.2.3");
		const executable = path.join(published, "bin", "codelia");
		const constants = globalThis as typeof globalThis & {
			__CODELIA_INSTALL_LAYOUT__?: string;
		};
		const original = process.execPath;
		const layout = constants.__CODELIA_INSTALL_LAYOUT__;
		try {
			mkdirSync(path.join(release, "bin"), { recursive: true });
			mkdirSync(path.join(release, "libexec"));
			writeFileSync(path.join(release, "bin", "codelia"), "fixture");
			symlinkSync(".releases/1.2.3.AbCd1234", published);
			process.execPath = executable;
			constants.__CODELIA_INSTALL_LAYOUT__ = "standalone";

			const installPaths = localShellInstallPaths();
			expect(installPaths).toEqual([release, versions]);
			expect(runtimeReadOnlyPaths()).toContain(versions);
			expect(protectsAdditionalWritePaths([releases], installPaths)).toBe(
				false,
			);
			const protection = workspacePathProtection(root);
			expect(protection.readOnlyPaths).toContain(versions);
			expect(protection.readOnlyAliasPaths).toContain(versions);

			const context = await SandboxContext.create(root, {
				protectResources: true,
				sandboxMode: "workspace-write",
			});
			expect(context.resolvePath(executable, "read")).toBe(
				path.join(release, "bin", "codelia"),
			);
			for (const target of [
				published,
				path.join(versions, "1.2.4"),
				path.join(releases, "1.2.4.AbCd1234"),
			]) {
				expect(() => context.resolvePath(target, "write")).toThrow(
					"Path is read-only under the resource policy",
				);
			}
			const sibling = path.join(path.dirname(versions), "notes.txt");
			expect(context.resolvePath(sibling, "write")).toBe(sibling);
		} finally {
			process.execPath = original;
			constants.__CODELIA_INSTALL_LAYOUT__ = layout;
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"extra writes reserve installed release paths and the MXC launcher before approval",
	async () => {
		const root = realpathSync(
			mkdtempSync(path.join(tmpdir(), "codelia-release-write-")),
		);
		try {
			const workspace = path.join(root, "workspace");
			const checkout = path.join(
				workspace,
				"packages",
				"runtime",
				"src",
				"permissions",
			);
			const prefix = path.join(root, "prefix");
			const packageScope = path.join(prefix, "node_modules", "@codelia");
			const cli = path.join(packageScope, "cli");
			const runtime = path.join(cli, "node_modules", "@codelia", "runtime");
			const dist = path.join(runtime, "dist");
			const storage = path.join(cli, "node_modules", "@codelia", "storage");
			const thirdParty = path.join(cli, "node_modules", "third-party");
			const alias = path.join(root, "release-link");
			const launcherDir = path.join(root, "local-build", "release");
			const launcher = path.join(launcherDir, "codelia-mxc-launcher");
			const unrelated = path.join(root, "notes");
			for (const directory of [
				checkout,
				dist,
				storage,
				thirdParty,
				launcherDir,
				unrelated,
			])
				mkdirSync(directory, { recursive: true });
			writeFileSync(
				path.join(runtime, "package.json"),
				JSON.stringify({ dependencies: { "@codelia/storage": "1.0.0" } }),
			);
			writeFileSync(path.join(storage, "package.json"), "{}");
			writeFileSync(path.join(thirdParty, "package.json"), "{}");
			writeFileSync(launcher, "fixture");
			symlinkSync(dist, alias);
			expect(localShellInstallPaths(dist)).toEqual([cli]);
			expect(localShellInstallPaths(checkout)).toEqual([]);

			let confirmations = 0;
			let reviews = 0;
			let autoReview = true;
			const launches: (readonly string[])[] = [];
			const authorize = createShellAuthorizer({
				root: workspace,
				autoReviewEnabled: () => autoReview,
				allowsAdditionalWrite: (_protection, additional) =>
					protectsAdditionalWritePaths(additional, [
						...localShellInstallPaths(dist),
						launcher,
					]),
				authority: {
					investigation: true,
					workspaceWrite: "granted",
					stdinPipe: "forbid",
					extraWriteCeiling: [root],
				},
				backend: {
					supportsReadOnlyPaths: true,
					supportsHomeDotProtection: true,
					supports: () => true,
					launch: (_invocation, protection) => {
						launches.push(protection.writeRoots);
						return {} as ShellChild;
					},
				},
				dispatcher: new ApprovalDispatcher({
					confirmation: {
						confirm: async ({ requestId }) => {
							confirmations++;
							return { requestId, choice: "allow_once" };
						},
					},
					review: {
						categories: ["local_shell"],
						buildEvidence: async () => {
							reviews++;
							return "Allow the notes fixture.";
						},
						review: async (_packet, _signal, { id }) => ({
							request_id: id,
							decision: "allow_once",
							reason: "Matches the notes fixture.",
						}),
					},
				}),
			});
			const request = (additional: string) =>
				authorize(
					{
						argv: [process.execPath, "--version"],
						cwd: workspace,
						origin: "parent_agent",
						additionalWriteRoots: [additional],
					},
					(admit) => admit(),
				);
			for (const additional of [
				runtime,
				dist,
				prefix,
				storage,
				thirdParty,
				alias,
				launcherDir,
			])
				await expect(request(additional)).rejects.toThrow(
					"outside_authority_ceiling",
				);
			expect({ confirmations, reviews, launches }).toEqual({
				confirmations: 0,
				reviews: 0,
				launches: [],
			});

			await request(unrelated);
			expect(reviews).toBe(1);
			expect(confirmations).toBe(0);
			autoReview = false;
			await request(unrelated);
			expect(confirmations).toBe(1);
			expect(launches).toEqual([
				[workspace, unrelated],
				[workspace, unrelated],
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a flat pnpm installation covers both dependency names and their store paths",
	() => {
		const root = realpathSync(
			mkdtempSync(path.join(tmpdir(), "codelia-flat-install-")),
		);
		try {
			const modules = path.join(root, "node_modules");
			const store = path.join(modules, ".pnpm");
			const runtime = path.join(
				store,
				"@codelia+runtime@1.0.0",
				"node_modules",
				"@codelia",
				"runtime",
			);
			const dist = path.join(runtime, "dist");
			const dependency = path.join(
				store,
				"third-party@1.0.0",
				"node_modules",
				"third-party",
			);
			const alias = path.join(modules, "third-party");
			mkdirSync(dist, { recursive: true });
			mkdirSync(dependency, { recursive: true });
			writeFileSync(path.join(runtime, "package.json"), "{}");
			symlinkSync(dependency, alias);
			const reserved = localShellInstallPaths(dist);
			expect(reserved).toEqual([modules]);
			expect(
				protectsAdditionalWritePaths([realpathSync(alias)], reserved),
			).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);
