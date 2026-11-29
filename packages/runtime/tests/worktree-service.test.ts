import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ProjectsPolicyStore } from "@codelia/storage";
import { confinedWorkspaceConfigName } from "../src/permissions/workspace-config-paths";
import * as gitOperations from "../src/worktree/git";
import { runWorktreeGit } from "../src/worktree/git";
import { inspectWorktreeLinkage } from "../src/worktree/identity";
import { WorktreeError, WorktreeService } from "../src/worktree/service";
import { WorktreeState } from "../src/worktree/state";
import { parseWorktreePorcelain } from "../src/worktree/topology";
import {
	git,
	initRepo,
	withWorktreeEnv,
	withWorktreeFixture,
} from "./fixtures/worktree";

test.skipIf(process.platform === "win32")(
	"remove resolves a unique slug and requires an exact target when the slug is ambiguous",
	() =>
		withWorktreeFixture(async ({ parent, service }) => {
			const first = await service.create({
				workingDir: parent,
				name: "Feature",
			});
			const second = await service.create({
				workingDir: parent,
				name: "feature",
				detach: true,
			});
			const names = [first.worktreePath, second.worktreePath]
				.map((entry) => path.basename(entry))
				.sort();
			await expect(
				service.remove({ workingDir: parent, target: "feature" }),
			).rejects.toMatchObject({
				code: "ambiguous_worktree_target",
				matchingTargets: names,
				message: expect.stringContaining(names.join(", ")),
			});
			expect((await service.list({ workingDir: parent })).length).toBe(3);
			expect(
				await service.remove({
					workingDir: parent,
					target: first.createdBranch ?? "",
				}),
			).toMatchObject({ removedPath: first.worktreePath });
			expect(
				await service.remove({ workingDir: parent, target: "Feature" }),
			).toMatchObject({ removedPath: second.worktreePath });
		}),
);

test.skipIf(process.platform === "win32")(
	"managed lifecycle keeps active or locked checkouts and removes policy with a clean checkout",
	() =>
		withWorktreeFixture(async ({ parent, baseSha, service, storage }) => {
			const entry = await service.create({
				workingDir: parent,
				name: "Feature",
				pid: process.pid,
			});
			expect(path.basename(entry.worktreePath)).toMatch(
				/^feature-[a-f0-9]{16}$/,
			);
			expect(entry.createdBranch).toBe(
				`codelia/${path.basename(entry.worktreePath)}`,
			);
			expect(entry.baseSha).toBe(baseSha);
			expect(await service.list({ workingDir: parent })).toContainEqual(
				expect.objectContaining({
					worktreePath: entry.worktreePath,
					clean: true,
					managed: true,
					active: true,
				}),
			);
			const secondService = new WorktreeService(storage);
			await expect(
				secondService.remove({
					workingDir: parent,
					target: entry.worktreePath,
				}),
			).rejects.toMatchObject({ code: "active_worktree" });
			await service.clearPid(entry.worktreePath, process.pid + 1);
			expect(
				(await new WorktreeState(storage).read(entry.worktreePath))?.pid,
			).toBe(process.pid);
			await service.clearPid(entry.worktreePath);
			git(parent, "worktree", "lock", entry.worktreePath);
			await expect(
				service.remove({
					workingDir: parent,
					target: entry.worktreePath,
					force: true,
				}),
			).rejects.toMatchObject({ code: "worktree_locked" });
			expect(existsSync(entry.worktreePath)).toBe(true);
			git(parent, "worktree", "unlock", entry.worktreePath);
			const store = new ProjectsPolicyStore(storage);
			await store.writeProjectMode(entry.worktreePath, "readonly");
			await service.remove({
				workingDir: entry.worktreePath,
				target: path.basename(entry.worktreePath),
			});
			expect(existsSync(entry.worktreePath)).toBe(false);
			expect(git(parent, "branch", "--list", entry.createdBranch ?? "")).toBe(
				"",
			);
			expect(
				await new WorktreeState(storage).read(entry.worktreePath),
			).toBeUndefined();
			expect(
				(await store.load())?.projects?.[entry.worktreePath],
			).toBeUndefined();
			const recreated = await service.create({
				workingDir: parent,
				name: "Feature",
				detach: true,
			});
			expect(recreated.worktreePath).not.toBe(entry.worktreePath);
			expect(recreated.createdBranch).toBeNull();
		}),
);

test.skipIf(process.platform === "win32")(
	"worktree Git operations bypass repository hooks, monitor programs, and configured filters",
	() =>
		withWorktreeFixture(async ({ base, parent, service }) => {
			await writeFile(
				path.join(parent, ".gitattributes"),
				"tracked.txt filter=fixture.formatter\n",
			);
			git(parent, "add", ".gitattributes");
			git(parent, "commit", "-m", "attributes");
			const log = path.join(base, "git-callbacks");
			const callback = path.join(base, "record-callback");
			await writeFile(
				callback,
				`#!/bin/sh\nprintf '%s\\n' callback >> "${log}"\nexit 1\n`,
				{ mode: 0o700 },
			);
			const hooks = path.join(base, "hooks");
			await mkdir(hooks);
			await writeFile(
				path.join(hooks, "post-checkout"),
				`#!/bin/sh\nexec "${callback}"\n`,
				{ mode: 0o700 },
			);
			for (const [key, value] of [
				["core.hooksPath", hooks],
				["hook.fixture.event", "post-checkout"],
				["hook.fixture.command", callback],
				["core.fsmonitor", callback],
				["submodule.recurse", "true"],
				["filter.fixture.formatter.smudge", callback],
				["filter.fixture.formatter.clean", callback],
				["filter.fixture.formatter.process", callback],
				["filter.fixture.formatter.required", "true"],
			])
				git(parent, "config", key, value);
			const entry = await service.create({ workingDir: parent });
			expect(
				await readFile(path.join(entry.worktreePath, "tracked.txt"), "utf8"),
			).toBe("original\n");
			expect(await service.isClean(entry)).toBe(true);
			await service.remove({ workingDir: parent, target: entry.worktreePath });
			await service.prune({ workingDir: parent });
			expect(existsSync(log)).toBe(false);
		}),
);

test("worktree names and branch namespace conflicts are rejected before checkout", () =>
	withWorktreeFixture(async ({ parent, storage, service, baseSha }) => {
		for (const name of [
			"..",
			"../other",
			"a/b",
			"a\\b",
			"-flag",
			"line\nbreak",
			"a..b",
			"",
		]) {
			await expect(
				service.create({ workingDir: parent, name }),
			).rejects.toBeInstanceOf(WorktreeError);
		}
		await expect(
			service.create({ workingDir: parent, baseRef: "--help" }),
		).rejects.toBeInstanceOf(WorktreeError);
		git(parent, "branch", "codelia");
		await expect(service.create({ workingDir: parent })).rejects.toMatchObject({
			code: "worktree_branch_conflict",
		});
		expect(existsSync(storage.worktreesDir)).toBe(false);
		const detached = await service.create({
			workingDir: parent,
			detach: true,
			baseRef: "main",
		});
		expect(detached.baseSha).toBe(baseSha);
		expect(detached.createdBranch).toBeNull();
	}));

test("live provisioning blocks forced removal and clearing it releases the checkout", () =>
	withWorktreeFixture(async ({ parent, service, storage }) => {
		const { worktreePath } = await service.create({
			workingDir: parent,
			provisioning: true,
		});
		const state = new WorktreeState(storage);
		expect(await state.read(worktreePath)).toMatchObject({
			provisioning: true,
			pid: process.pid,
		});
		await expect(
			service.remove({ workingDir: parent, target: worktreePath, force: true }),
		).rejects.toMatchObject({ code: "active_worktree" });
		await service.clearPid(worktreePath);
		const released = await state.read(worktreePath);
		expect(released?.pid).toBeNull();
		expect(released?.pidIdentity).toBeUndefined();
		expect(released?.provisioning).toBeUndefined();
		await service.remove({
			workingDir: parent,
			target: path.relative(parent, worktreePath),
		});
		expect(existsSync(worktreePath)).toBe(false);
	}));

test.skipIf(!["darwin", "linux"].includes(process.platform))(
	"prune clears reused PID ownership even while that process is alive",
	() =>
		withWorktreeFixture(async ({ parent, service, storage }) => {
			const entry = await service.create({
				workingDir: parent,
				provisioning: true,
			});
			const state = new WorktreeState(storage);
			expect((await state.read(entry.worktreePath))?.pidIdentity).toEqual(
				expect.any(String),
			);
			await state.write({
				...entry,
				pidIdentity: "different-process-identity",
			});
			expect(await service.list({ workingDir: parent })).toContainEqual(
				expect.objectContaining({
					worktreePath: entry.worktreePath,
					active: false,
				}),
			);
			expect(await service.prune({ workingDir: parent })).toMatchObject({
				clearedPidCount: 1,
			});
			const released = await state.read(entry.worktreePath);
			expect(released?.pid).toBeNull();
			expect(released?.pidIdentity).toBeUndefined();
			expect(released?.provisioning).toBeUndefined();
			await service.remove({ workingDir: parent, target: entry.worktreePath });
		}),
);

test("worktree management reports non-Git workspaces", () =>
	withWorktreeFixture(async ({ base, service }) => {
		await expect(service.list({ workingDir: base })).rejects.toMatchObject({
			code: "not_git_repo",
		});
		await expect(service.create({ workingDir: base })).rejects.toMatchObject({
			code: "not_git_repo",
		});
		await expect(
			service.remove({ workingDir: base, target: "worktree" }),
		).rejects.toMatchObject({ code: "not_git_repo" });
		await expect(service.prune({ workingDir: base })).rejects.toMatchObject({
			code: "not_git_repo",
		});
	}));

test("cleanliness preserves untracked changes, in-progress operations, initialized modules, and moved branch tips", () =>
	withWorktreeFixture(async ({ base, parent, service, baseSha, storage }) => {
		const entry = await service.create({ workingDir: parent });
		const root = entry.worktreePath;
		const branch = entry.createdBranch ?? "";
		const { gitDir } = inspectWorktreeLinkage(root, storage);
		if (!gitDir) throw Error("Expected a worktree gitdir");
		await writeFile(path.join(root, "new.txt"), "untracked");
		await expect(
			service.remove({ workingDir: parent, target: root }),
		).rejects.toMatchObject({ code: "dirty_worktree" });
		await rm(path.join(root, "new.txt"));
		await mkdir(path.join(gitDir, "rebase-merge"));
		expect(await service.isClean(entry)).toBe(false);
		await rm(path.join(gitDir, "rebase-merge"), { recursive: true });
		git(root, "commit", "--allow-empty", "-m", "advanced");
		expect(await service.isClean(entry)).toBe(false);
		git(root, "checkout", "--detach", baseSha);
		expect(git(root, "rev-parse", "HEAD")).toBe(baseSha);
		expect(await service.isClean(entry)).toBe(false);
		await service.remove({ workingDir: parent, target: root, force: true });
		expect(git(parent, "branch", "--list", branch)).toBe("");

		const moduleRoot = path.join(base, "module");
		await initRepo(moduleRoot);
		git(
			parent,
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"add",
			moduleRoot,
			"module",
		);
		git(parent, "commit", "-m", "submodule");
		const moduleCheckout = await service.create({ workingDir: parent });
		expect(await service.isClean(moduleCheckout)).toBe(true);
		git(
			moduleCheckout.worktreePath,
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"update",
			"--init",
		);
		expect(await service.isClean(moduleCheckout)).toBe(false);
	}));

test.skipIf(process.platform === "win32")(
	"prune clears dead PIDs and orphan metadata without touching a live checkout",
	() =>
		withWorktreeFixture(async ({ parent, service, storage }) => {
			const live = await service.create({
				workingDir: parent,
				pid: 0x7fffffff,
			});
			const orphan = await service.create({ workingDir: parent });
			const store = new ProjectsPolicyStore(storage);
			await store.writeProjectMode(orphan.worktreePath, "readonly");
			git(parent, "worktree", "remove", orphan.worktreePath);
			await service.prune({ workingDir: parent });
			const state = new WorktreeState(storage);
			expect((await state.read(live.worktreePath))?.pid).toBeNull();
			expect(await state.read(orphan.worktreePath)).toBeUndefined();
			expect(
				(await store.load())?.projects?.[orphan.worktreePath],
			).toBeUndefined();
			expect(
				(await stat(path.join(storage.root, "worktree-state"))).mode & 0o777,
			).toBe(0o700);
			await service.remove({ workingDir: parent, target: live.worktreePath });
			await service.prune({ workingDir: parent });
			expect(existsSync(path.dirname(live.worktreePath))).toBe(false);
		}),
);

test("assume-unchanged and skip-worktree index entries prevent automatic removal", () =>
	withWorktreeFixture(async ({ parent, service }) => {
		for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
			const entry = await service.create({ workingDir: parent });
			const root = entry.worktreePath;
			git(root, "update-index", flag, "tracked.txt");
			const file = path.join(root, "tracked.txt");
			await writeFile(file, "preserve");
			expect(await service.isClean(entry)).toBe(false);
			await expect(
				service.remove({ workingDir: parent, target: root }),
			).rejects.toMatchObject({ code: "dirty_worktree" });
			expect(await readFile(file, "utf8")).toBe("preserve");
			await service.remove({ workingDir: parent, target: root, force: true });
			expect(existsSync(root)).toBe(false);
		}
	}));

test("post-add state publication failure rolls back the worktree and branch", () =>
	withWorktreeFixture(async ({ parent, storage, service }) => {
		const failure = new Error("fixture state write failure");
		const write = spyOn(WorktreeState.prototype, "write").mockRejectedValueOnce(
			failure,
		);
		try {
			await expect(service.create({ workingDir: parent })).rejects.toBe(
				failure,
			);
		} finally {
			write.mockRestore();
		}
		expect(await service.list({ workingDir: parent })).toHaveLength(1);
		expect(git(parent, "branch", "--list", "codelia/*")).toBe("");
		expect(await new WorktreeState(storage).list()).toEqual([]);
	}));

test("branch cleanup failure keeps state and can be retried after checkout removal", () =>
	withWorktreeFixture(async ({ parent, storage, service }) => {
		const entry = await service.create({ workingDir: parent });
		const root = entry.worktreePath;
		const branch = entry.createdBranch;
		if (!branch) throw new Error("expected branch");
		const lock = path.join(parent, ".git", "refs", "heads", `${branch}.lock`);
		const receiptDir = path.join(storage.configDir, "confined-auto-launch");
		await mkdir(receiptDir);
		const receipt = path.join(receiptDir, confinedWorkspaceConfigName(root));
		await writeFile(receipt, "fixture");
		await writeFile(lock, "");
		const remove = () => service.remove({ workingDir: parent, target: root });
		await expect(remove()).rejects.toMatchObject({ code: "git_failed" });
		expect(existsSync(root)).toBe(false);
		const state = new WorktreeState(storage);
		expect(await state.read(root)).toMatchObject({ removalPending: true });
		expect(existsSync(receipt)).toBe(true);
		// Prune must retain removalPending state while the created branch still exists.
		expect(await service.prune({ workingDir: parent })).toMatchObject({
			prunedStateCount: 0,
		});
		expect(await state.read(root)).toMatchObject({ removalPending: true });
		await rm(lock);
		await remove();
		expect(await state.read(root)).toBeUndefined();
		expect(git(parent, "branch", "--list", branch)).toBe("");
		expect(existsSync(receipt)).toBe(false);
	}));

test("Git porcelain uses native separators even for missing Windows worktrees", () => {
	const checkouts = parseWorktreePorcelain(
		"worktree C:/managed/fixture\0prunable gitdir file points to non-existent location\0\0" +
			"worktree C:\\managed\\fixture\0detached\0\0",
		path.win32,
	);
	expect(checkouts.map(({ worktreePath }) => worktreePath)).toEqual([
		path.win32.resolve("C:/managed/fixture"),
		path.win32.resolve("C:/managed/fixture"),
	]);
	expect(checkouts[0].prunable).toBe(true);
});

test("failed Git removal releases removalPending and prune reclaims abandoned removal state", () =>
	withWorktreeFixture(async ({ parent, storage, service }) => {
		const entry = await service.create({ workingDir: parent, detach: true });
		const root = entry.worktreePath;
		const state = new WorktreeState(storage);
		const originalRun = gitOperations.runWorktreeGit;
		const run = spyOn(gitOperations, "runWorktreeGit").mockImplementation(
			async (...args) => {
				if (args[1][0] === "worktree" && args[1][1] === "remove")
					throw new WorktreeError("git_failed");
				return originalRun(...args);
			},
		);
		try {
			await expect(
				service.remove({ workingDir: parent, target: root }),
			).rejects.toMatchObject({ code: "git_failed" });
			expect((await state.read(root))?.removalPending).toBeUndefined();
			expect(existsSync(root)).toBe(true);
		} finally {
			run.mockRestore();
		}
		await state.write({ ...entry, removalPending: true });
		git(parent, "worktree", "remove", root);
		expect(await service.prune({ workingDir: parent })).toMatchObject({
			prunedStateCount: 1,
		});
		expect(await state.read(root)).toBeUndefined();
	}));

test("prune only deletes policy for paths matching the repository's storage layout", () =>
	withWorktreeFixture(async ({ base, parent, baseSha, storage, service }) => {
		const outside = path.join(base, "unrelated");
		const entry = await service.create({ workingDir: parent });
		const nested = path.join(entry.worktreePath, "nested-0000000000000000");
		const state = new WorktreeState(storage);
		const store = new ProjectsPolicyStore(storage);
		for (const worktreePath of [outside, nested]) {
			await state.write({
				version: 1,
				worktreePath,
				baseSha,
				createdBranch: null,
				pid: null,
			});
			await store.writeProjectMode(worktreePath, "readonly");
		}
		await service.prune({ workingDir: parent });
		for (const worktreePath of [outside, nested])
			expect((await store.load())?.projects?.[worktreePath]?.sandbox_mode).toBe(
				"readonly",
			);
	}));

test("a stale mutation lock cannot wedge operations when its PID is still live", () =>
	withWorktreeFixture(async ({ storage, parent, service }) => {
		const lock = path.join(storage.root, "worktree-state", "mutation.lock");
		await mkdir(lock, { recursive: true, mode: 0o700 });
		await writeFile(
			path.join(lock, `${process.pid}-${randomUUID()}`),
			JSON.stringify({ createdAt: Date.now() - 60_000, identity: null }),
			{ mode: 0o600 },
		);
		const entry = await service.create({ workingDir: parent });
		expect(existsSync(entry.worktreePath)).toBe(true);
		expect(existsSync(lock)).toBe(false);
	}));

test.skipIf(process.platform === "win32")(
	"hardened Git ignores checkout PATH entries and global or conditional config callbacks",
	() =>
		withWorktreeFixture(async ({ base, parent, baseSha }) => {
			const bin = path.join(parent, "bin");
			await mkdir(bin);
			const log = path.join(base, "executed");
			const callback = path.join(base, "callback");
			await writeFile(
				callback,
				`#!/bin/sh\nprintf 'fixture' > "${log}"\ncat\n`,
				{ mode: 0o700 },
			);
			await writeFile(
				path.join(bin, "git"),
				`#!/bin/sh\nprintf 'planted Git' > "${log}"\nexit 1\n`,
				{ mode: 0o700 },
			);
			await withWorktreeEnv(
				{ PATH: `${bin}${path.delimiter}${process.env.PATH}` },
				async () => {
					expect(
						(await runWorktreeGit(parent, ["rev-parse", "HEAD"])).stdout.trim(),
					).toBe(baseSha);
				},
			);
			expect(existsSync(log)).toBe(false);
			await writeFile(
				path.join(parent, ".gitattributes"),
				"tracked.txt filter=conditional\n",
			);
			git(parent, "add", ".gitattributes");
			git(parent, "commit", "-m", "attributes");
			const root = path.join(base, "new-checkout");
			const include = path.join(base, "include-config");
			const nested = path.join(base, "callback-config");
			const home = path.join(base, "home");
			await mkdir(home);
			await writeFile(include, "[include]\n\tpath = callback-config\n");
			await writeFile(
				nested,
				`[filter "conditional"]\n\tsmudge = "${callback}"\n\trequired = true\n`,
			);
			await writeFile(
				path.join(home, ".gitconfig"),
				`[include]\n\tpath = ${nested}\n`,
			);
			await withWorktreeEnv({ HOME: home }, async () => {
				await runWorktreeGit(parent, [
					"worktree",
					"add",
					"--detach",
					"--",
					root,
				]);
			});
			expect(existsSync(log)).toBe(false);
			git(
				parent,
				"config",
				`includeIf.gitdir:${parent}/.git/worktrees/new-checkout.path`,
				include,
			);
			const command = ["checkout", "--", "tracked.txt"];
			await rm(path.join(root, "tracked.txt"));
			await runWorktreeGit(parent, [
				"--git-dir",
				path.join(parent, ".git", "worktrees", "new-checkout"),
				"--work-tree",
				root,
				...command,
			]);
			expect(existsSync(log)).toBe(false);
			expect(await readFile(path.join(root, "tracked.txt"), "utf8")).toBe(
				"original\n",
			);
		}),
);

test("an in-progress cleanliness check leaves other checkout state updates available", () =>
	withWorktreeFixture(async ({ parent, service, storage }) => {
		const first = await service.create({ workingDir: parent });
		const second = await service.create({ workingDir: parent });
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const clean = service.isClean.bind(service);
		const pause = spyOn(service, "isClean").mockImplementation(
			async (entry) => {
				entered.resolve();
				await resume.promise;
				return clean(entry);
			},
		);
		const removal = service.remove({
			workingDir: parent,
			target: first.worktreePath,
		});
		try {
			await entered.promise;
			await service.setPid(second.worktreePath, process.pid);
			expect(
				(await new WorktreeState(storage).read(second.worktreePath))?.pid,
			).toBe(process.pid);
		} finally {
			resume.resolve();
			await removal;
			pause.mockRestore();
		}
	}));

test("concurrent worktree create and remove on one repository serialize Git ref updates", () =>
	withWorktreeFixture(async ({ parent, service }) => {
		const created = await Promise.all(
			["alpha", "beta", "gamma", "delta"].map(async (name, index) => {
				const checkout = await service.create({ workingDir: parent, name });
				if (index % 2 === 0) {
					await service.remove({
						workingDir: parent,
						target: checkout.worktreePath,
					});
					return null;
				}
				return checkout;
			}),
		);
		const remaining = created.filter((entry) => entry !== null);
		expect(remaining).toHaveLength(2);
		for (const entry of remaining) {
			expect(existsSync(entry.worktreePath)).toBe(true);
		}
		await Promise.all(
			remaining.map((entry) =>
				service.remove({ workingDir: parent, target: entry.worktreePath }),
			),
		);
		expect(
			(await service.list({ workingDir: parent })).filter((e) => e.managed),
		).toEqual([]);
	}));
