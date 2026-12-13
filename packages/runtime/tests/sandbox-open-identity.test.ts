import { describe, expect, spyOn, test } from "bun:test";
import { type BigIntStats, constants, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { createToolContext } from "../src/rpc/tool";
import {
	createSandboxKey,
	fileIdentity,
	SandboxContext,
} from "../src/sandbox/context";
import { createWorkspaceFiles } from "../src/subagents/workspace-files";
import { createApplyPatchTool } from "../src/tools/apply-patch";
import { hashUtf8Content } from "../src/tools/content-hash";
import { createEditTool } from "../src/tools/edit";
import { createReadTool } from "../src/tools/read";
import { createReadLineTool } from "../src/tools/read-line";

const withWorkspace = async (
	run: (workspace: string, root: string) => Promise<void>,
) => {
	const root = await realpath(
		await mkdtemp(path.join(tmpdir(), "codelia-open-identity-")),
	);
	const home = path.join(root, "home");
	await mkdir(home);
	const homedirSpy = spyOn(os, "homedir").mockReturnValue(home);
	const previousHome = process.env.HOME;
	process.env.HOME = home;
	try {
		const workspace = path.join(root, "workspace");
		await mkdir(workspace);
		await run(workspace, root);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		homedirSpy.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
};

const makeBigIntStats = (overrides: Partial<BigIntStats> = {}): BigIntStats =>
	({
		dev: 16777232n,
		ino: 223930718n,
		size: 163n,
		mtimeNs: 1_796_831_417_527_467_909n,
		ctimeNs: 1_796_831_417_527_467_909n,
		isFile: () => true,
		...overrides,
	}) as BigIntStats;

const wrapHandleStat = (
	handle: FileHandle,
	mutateStat: (stat: BigIntStats) => BigIntStats,
): FileHandle => {
	const originalStat = handle.stat.bind(handle);
	return new Proxy(handle, {
		get(target, prop, receiver) {
			if (prop === "stat") {
				return async (options?: { bigint?: boolean }) => {
					const stat = await originalStat(options as { bigint: true });
					return options?.bigint ? mutateStat(stat) : stat;
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
};

describe("fileIdentity", () => {
	test("ignores ctimeNs churn while detecting inode, size, and mtimeNs changes", () => {
		const baseline = makeBigIntStats();
		const ctimeChanged = makeBigIntStats({
			ctimeNs: baseline.ctimeNs + 50_000_000n,
		});
		expect(fileIdentity(ctimeChanged)).toBe(fileIdentity(baseline));

		for (const change of [
			{ dev: baseline.dev + 1n },
			{ ino: baseline.ino + 1n },
			{ size: baseline.size + 1n },
			{ mtimeNs: baseline.mtimeNs + 1n },
		] satisfies Array<Partial<BigIntStats>>) {
			expect(fileIdentity(makeBigIntStats(change))).not.toBe(
				fileIdentity(baseline),
			);
		}
	});
});

describe("SandboxContext practical file mutation and identity checks", () => {
	test("allows first-attempt edit, apply_patch, and subagent update even when O_RDWR or metadata bumps ctimeNs", () =>
		withWorkspace(async (workspace) => {
			const editTarget = path.join(workspace, "config.ts");
			const patchTarget = path.join(workspace, "patch.ts");
			const childTarget = path.join(workspace, "child.txt");
			await writeFile(editTarget, "export const value = 1;\n", "utf8");
			await writeFile(patchTarget, "export const patched = false;\n", "utf8");
			await writeFile(childTarget, "v1\n", "utf8");

			const realOpen = fs.open.bind(fs);
			const openSpy = spyOn(fs, "open").mockImplementation((async (
				target,
				flags,
				mode,
			) => {
				const handle = await realOpen(target, flags, mode);
				if (
					typeof flags === "number" &&
					(flags & constants.O_RDWR) === constants.O_RDWR
				) {
					return wrapHandleStat(handle, (stat) =>
						Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
							ctimeNs: stat.ctimeNs + 123_456_789n,
						}),
					);
				}
				return handle;
			}) as typeof fs.open);

			try {
				const sandbox = await SandboxContext.create(workspace, {
					sandboxMode: "workspace-write",
					protectResources: true,
				});

				// ctimeNs change (e.g. chmod / macOS provenance xattr) does not break edit.
				const editSelection = sandbox.selectFile("config.ts", "write");
				await chmod(editTarget, 0o600);
				const editSandbox = sandbox.bindFiles([editSelection]);
				const editTool = createEditTool(createSandboxKey(editSandbox));
				await editTool.executeRaw(
					JSON.stringify({
						file_path: "config.ts",
						old_string: "value = 1",
						new_string: "value = 2",
					}),
					createToolContext(),
				);
				expect(await readFile(editTarget, "utf8")).toBe(
					"export const value = 2;\n",
				);

				const patchSelection = sandbox.selectFile("patch.ts", "write");
				const patchSandbox = sandbox.bindFiles([patchSelection]);
				const patchTool = createApplyPatchTool(createSandboxKey(patchSandbox));
				await patchTool.executeRaw(
					JSON.stringify({
						patch: [
							"*** Begin Patch",
							"*** Update File: patch.ts",
							"@@",
							"-export const patched = false;",
							"+export const patched = true;",
							"*** End Patch",
						].join("\n"),
					}),
					createToolContext(),
				);
				expect(await readFile(patchTarget, "utf8")).toBe(
					"export const patched = true;\n",
				);

				// Subagent workspace-files shares the same identity check.
				const files = createWorkspaceFiles(workspace);
				const childSelection = sandbox.selectFile("child.txt", "write");
				const childBound = sandbox.bindFiles([childSelection]);
				let consumed = false;
				const nextHash = await files.update(
					"child.txt",
					hashUtf8Content("v1\n"),
					() => "v2\n",
					undefined,
					{
						selection: childSelection,
						bound: childBound,
						consume: () => {
							consumed = true;
						},
					},
				);
				expect(consumed).toBe(true);
				expect(nextHash).toBe(hashUtf8Content("v2\n"));
				expect(await readFile(childTarget, "utf8")).toBe("v2\n");
			} finally {
				openSpy.mockRestore();
			}
		}));

	test("still rejects content modifications, post-open swaps, workspace escapes, protected paths, and readonly paths", () =>
		withWorkspace(async (workspace, root) => {
			const modifiedTarget = path.join(workspace, "modified.txt");
			const raceTarget = path.join(workspace, "race.txt");
			const protectedFile = path.join(root, "secret.txt");
			const protectedLink = path.join(workspace, "secret-link.txt");
			const readonlyDir = path.join(workspace, "readonly");
			const readonlyFile = path.join(readonlyDir, "locked.txt");

			await mkdir(readonlyDir);
			await writeFile(modifiedTarget, "before\n", "utf8");
			await writeFile(raceTarget, "before\n", "utf8");
			await writeFile(protectedFile, "secret\n", "utf8");
			await writeFile(readonlyFile, "locked\n", "utf8");
			await symlink(protectedFile, protectedLink);

			const sandbox = await SandboxContext.create(workspace, {
				sandboxMode: "workspace-write",
				protectResources: true,
				extraProtectedPaths: [protectedFile],
				extraReadOnlyPaths: [readonlyDir],
			});

			// 1. Concurrent content change between approval and open is still rejected.
			const boundModified = sandbox.bindFiles([
				sandbox.selectFile("modified.txt", "write"),
			]);
			await writeFile(modifiedTarget, "changed externally\n", "utf8");
			await expect(
				boundModified.writeSelectedFile("modified.txt", "after\n"),
			).rejects.toThrow("File selection changed after approval");

			// 2. Post-open content/inode swap is rejected with identity_mismatch.
			const boundRace = sandbox.bindFiles([
				sandbox.selectFile("race.txt", "write"),
			]);
			const realOpen = fs.open.bind(fs);
			const raceSpy = spyOn(fs, "open").mockImplementation((async (
				target,
				flags,
				mode,
			) => {
				const handle = await realOpen(target, flags, mode);
				if (
					typeof flags === "number" &&
					(flags & constants.O_RDWR) === constants.O_RDWR
				) {
					return wrapHandleStat(handle, (stat) =>
						Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
							size: stat.size + 10n,
							mtimeNs: stat.mtimeNs + 10n,
						}),
					);
				}
				return handle;
			}) as typeof fs.open);
			try {
				await expect(
					boundRace.writeSelectedFile("race.txt", "after\n"),
				).rejects.toThrow(
					"Opened file does not match approved target (identity_mismatch)",
				);
			} finally {
				raceSpy.mockRestore();
			}

			// 3. Symlink into protected file, outside workspace, and readonly paths are rejected.
			await expect(
				sandbox.writeSelectedFile("secret-link.txt", "overwrite\n"),
			).rejects.toThrow("Path is protected by the resource policy");
			await expect(
				sandbox.writeSelectedFile("../escape.txt", "overwrite\n"),
			).rejects.toThrow("Write path escapes the workspace");
			await expect(
				sandbox.writeSelectedFile("readonly/locked.txt", "overwrite\n"),
			).rejects.toThrow("Path is read-only under the resource policy");

			// 4. moveSelectedFile rolls back destination and preserves source if source changes before unlink.
			const moveSource = path.join(workspace, "move-src.txt");
			const moveDest = path.join(workspace, "move-dst.txt");
			await writeFile(moveSource, "before\n", "utf8");
			const boundMove = sandbox.bindFiles([
				sandbox.selectFile("move-src.txt", "write", true),
				sandbox.selectFile("move-dst.txt", "write", true),
			]);
			const realWriteFile = fs.writeFile.bind(fs);
			const moveOpenSpy = spyOn(fs, "open").mockImplementation((async (
				filePath,
				flags,
				mode,
			) => {
				const handle = await realOpen(filePath, flags, mode);
				if (filePath === moveDest) {
					const origWriteFile = handle.writeFile.bind(handle);
					handle.writeFile = (async (data, options) => {
						const result = await origWriteFile(data, options);
						await realWriteFile(moveSource, "saved-by-other-editor\n", "utf8");
						return result;
					}) as typeof handle.writeFile;
				}
				return handle;
			}) as typeof fs.open);
			try {
				await expect(
					boundMove.moveSelectedFile("move-src.txt", "move-dst.txt", "moved\n"),
				).rejects.toThrow("File selection changed after approval");
			} finally {
				moveOpenSpy.mockRestore();
			}
			expect(await readFile(moveSource, "utf8")).toBe(
				"saved-by-other-editor\n",
			);
			await expect(readFile(moveDest, "utf8")).rejects.toThrow();

			// 5. moveSelectedFile removes partially created destination if writing fails mid-move.
			const boundMoveRetry = sandbox.bindFiles([
				sandbox.selectFile("move-src.txt", "write", true),
				sandbox.selectFile("move-dst.txt", "write", true),
			]);
			const failWriteSpy = spyOn(fs, "open").mockImplementation((async (
				filePath,
				flags,
				mode,
			) => {
				const handle = await realOpen(filePath, flags, mode);
				if (filePath === moveDest) {
					handle.writeFile = (async () => {
						const err = new Error("simulated ENOSPC") as NodeJS.ErrnoException;
						err.code = "ENOSPC";
						throw err;
					}) as typeof handle.writeFile;
				}
				return handle;
			}) as typeof fs.open);
			try {
				await expect(
					boundMoveRetry.moveSelectedFile(
						"move-src.txt",
						"move-dst.txt",
						"moved\n",
					),
				).rejects.toThrow("simulated ENOSPC");
			} finally {
				failWriteSpy.mockRestore();
			}
			expect(await readFile(moveSource, "utf8")).toBe(
				"saved-by-other-editor\n",
			);
			await expect(readFile(moveDest, "utf8")).rejects.toThrow();
			// Because the partial destination was rolled back, retrying succeeds cleanly.
			await boundMoveRetry.moveSelectedFile(
				"move-src.txt",
				"move-dst.txt",
				"moved-on-retry\n",
			);
			expect(await readFile(moveDest, "utf8")).toBe("moved-on-retry\n");
			await expect(readFile(moveSource, "utf8")).rejects.toThrow();
		}));
});

describe("file tools preserve non-ENOENT errors without swallowing", () => {
	test("edit propagates directory and SecurityError instead of reporting File not found", () =>
		withWorkspace(async (workspace) => {
			const dirPath = path.join(workspace, "subdir");
			const target = path.join(workspace, "guarded.txt");
			await mkdir(dirPath);
			await writeFile(target, "before\n", "utf8");

			const plainSandbox = await SandboxContext.create(workspace);
			const plainEdit = createEditTool(createSandboxKey(plainSandbox));
			await expect(
				plainEdit.executeRaw(
					JSON.stringify({
						file_path: "subdir",
						old_string: "x",
						new_string: "y",
					}),
					createToolContext(),
				),
			).rejects.toThrow("Path is a directory: subdir");
			await expect(
				plainEdit.executeRaw(
					JSON.stringify({
						file_path: "subdir",
						old_string: "",
						new_string: "y",
					}),
					createToolContext(),
				),
			).rejects.toThrow("Path is a directory: subdir");

			const protectedSandbox = await SandboxContext.create(workspace, {
				sandboxMode: "workspace-write",
				protectResources: true,
			});
			const bound = protectedSandbox.bindFiles([
				protectedSandbox.selectFile("guarded.txt", "write"),
			]);
			await writeFile(target, "externally updated\n", "utf8");
			const protectedEdit = createEditTool(createSandboxKey(bound));
			await expect(
				protectedEdit.executeRaw(
					JSON.stringify({
						file_path: "guarded.txt",
						old_string: "before",
						new_string: "after",
					}),
					createToolContext(),
				),
			).rejects.toThrow("File selection changed after approval");
			await expect(
				protectedEdit.executeRaw(
					JSON.stringify({
						file_path: "guarded.txt",
						old_string: "",
						new_string: "after",
					}),
					createToolContext(),
				),
			).rejects.toThrow("File selection changed after approval");
		}));

	test("read and read_line report non-ENOENT stat errors instead of File not found", () =>
		withWorkspace(async (workspace) => {
			const target = path.join(workspace, "secret.txt");
			await writeFile(target, "line1\n", "utf8");
			const sandbox = await SandboxContext.create(workspace);
			const readTool = createReadTool(createSandboxKey(sandbox));
			const readLineTool = createReadLineTool(createSandboxKey(sandbox));

			const missingRead = await readTool.executeRaw(
				JSON.stringify({ file_path: "missing.txt" }),
				createToolContext(),
			);
			expect(missingRead).toMatchObject({
				type: "text",
				text: "File not found: missing.txt",
				display_is_error: true,
			});

			const missingReadLine = await readLineTool.executeRaw(
				JSON.stringify({ file_path: "missing.txt", line_number: 1 }),
				createToolContext(),
			);
			expect(missingReadLine).toMatchObject({
				type: "text",
				text: "File not found: missing.txt",
				display_is_error: true,
			});

			const realStat = fs.stat.bind(fs);
			const statSpy = spyOn(fs, "stat").mockImplementation((async (
				filePath,
				options,
			) => {
				if (filePath === target) {
					const err = new Error("permission denied") as NodeJS.ErrnoException;
					err.code = "EACCES";
					throw err;
				}
				return realStat(filePath, options);
			}) as typeof fs.stat);

			try {
				const readResult = await readTool.executeRaw(
					JSON.stringify({ file_path: "secret.txt" }),
					createToolContext(),
				);
				expect(readResult.type).toBe("text");
				if (readResult.type !== "text") throw new Error("unexpected result");
				expect(readResult.text).toContain("Error reading file:");
				expect(readResult.text).toContain("permission denied");

				const readLineResult = await readLineTool.executeRaw(
					JSON.stringify({ file_path: "secret.txt", line_number: 1 }),
					createToolContext(),
				);
				expect(readLineResult.type).toBe("text");
				if (readLineResult.type !== "text")
					throw new Error("unexpected result");
				expect(readLineResult.text).toContain("Error reading file:");
				expect(readLineResult.text).toContain("permission denied");
			} finally {
				statSpy.mockRestore();
			}
		}));
});
