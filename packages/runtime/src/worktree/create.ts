import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { StoragePaths } from "@codelia/core";
import { isWithin } from "../utils/paths";
import { resolveCommit, runWorktreeGit, WorktreeError } from "./git";
import {
	disjointWorktreesDir,
	inspectWorktreeLinkage,
	isManagedWorktreePath,
} from "./identity";
import {
	type WorktreeMetadata,
	type WorktreeState,
	worktreePidIdentity,
} from "./state";
import { requireStandardRepo, resolveWorktreeRepo } from "./topology";

export type CreateInput = {
	workingDir: string;
	name?: string;
	baseRef?: string;
	detach?: boolean;
	pid?: number;
	provisioning?: boolean;
	subagentLease?: true;
	signal?: AbortSignal;
};

export async function provisionWorktree(
	{
		workingDir,
		name = "worktree",
		baseRef,
		detach,
		provisioning,
		subagentLease,
		signal,
		pid = provisioning ? process.pid : undefined,
	}: CreateInput,
	storage: StoragePaths,
	state: WorktreeState,
	base: string,
): Promise<WorktreeMetadata> {
	signal?.throwIfAborted();
	if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/.test(name))
		throw new WorktreeError("invalid_worktree_name");
	if (
		pid !== undefined &&
		(!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff)
	)
		throw new WorktreeError("invalid_worktree_pid");
	const slug = name.toLowerCase();
	const { commonDir, parentRoot, repoKey } = await resolveWorktreeRepo(
		workingDir,
		base,
	);
	requireStandardRepo(commonDir, parentRoot);
	if (isWithin(parentRoot, base))
		throw new WorktreeError("nested_worktree_storage");
	const gitOptions = { excludedDirectories: [base] };
	const baseSha = await resolveCommit(workingDir, baseRef, gitOptions);
	const unique = `${slug}-${randomBytes(8).toString("hex")}`;
	const branch = `codelia/${unique}`;
	const createdBranch = detach ? null : branch;
	const branchFormat = await runWorktreeGit(
		parentRoot,
		["check-ref-format", `refs/heads/${branch}`],
		[1],
		[],
		gitOptions,
	);
	if (branchFormat.code !== 0) throw new WorktreeError("invalid_worktree_name");
	if (createdBranch) {
		const { stdout } = await runWorktreeGit(
			parentRoot,
			["for-each-ref", "--format=%(refname)", "refs/heads/codelia"],
			[],
			[],
			gitOptions,
		);
		if (
			stdout
				.split("\n")
				.some(
					(ref) =>
						ref === "refs/heads/codelia" ||
						ref === `refs/heads/${branch}` ||
						ref.startsWith(`refs/heads/${branch}/`),
				)
		)
			throw new WorktreeError("worktree_branch_conflict");
	}
	const container = path.join(base, repoKey);
	const worktreePath = path.join(container, unique);
	const entry: WorktreeMetadata = {
		version: 1,
		worktreePath,
		baseSha,
		createdBranch,
		pid: pid ?? null,
		pidIdentity:
			pid === undefined
				? undefined
				: ((await worktreePidIdentity(pid)) ?? undefined),
		provisioning,
		subagentLease,
	};
	await state.withLock(async () => {
		signal?.throwIfAborted();
		await fs.mkdir(base, { recursive: true, mode: 0o700 });
		if (disjointWorktreesDir(storage) !== base)
			throw new WorktreeError("unsafe_worktree_container");
		await fs
			.mkdir(container, { mode: 0o700 })
			.catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EEXIST") throw error;
			});
		if (
			!(await fs.lstat(container)).isDirectory() ||
			(await fs.realpath(container)) !== container
		)
			throw new WorktreeError("unsafe_worktree_container");
		// Reserve a never-reused directory before releasing the state lock.
		await fs.mkdir(worktreePath, { mode: 0o700 });
		if (!isManagedWorktreePath(worktreePath, storage.worktreesDir)) {
			await fs.rmdir(worktreePath);
			throw new WorktreeError("unsafe_worktree_container");
		}
	});
	return state.withCheckoutLock(worktreePath, async () => {
		let added = false;
		try {
			signal?.throwIfAborted();
			// Let the mutating Git command settle before attempting rollback.
			await state.withRepoLock(commonDir, () =>
				runWorktreeGit(
					parentRoot,
					[
						"worktree",
						"add",
						...(createdBranch ? ["-b", branch] : ["--detach"]),
						"--",
						worktreePath,
						baseSha,
					],
					[],
					[],
					gitOptions,
				),
			);
			added = true;
			signal?.throwIfAborted();
			if (
				inspectWorktreeLinkage(worktreePath, storage).verifiedParentRoot !==
				parentRoot
			)
				throw new WorktreeError("unverified_created_worktree");
			await state.withLock(() => state.write(entry));
		} catch (error) {
			try {
				if (added) {
					await state.withRepoLock(commonDir, async () => {
						await runWorktreeGit(
							parentRoot,
							["worktree", "remove", "--force", "--", worktreePath],
							[],
							[worktreePath],
							gitOptions,
						);
						if (createdBranch)
							await runWorktreeGit(
								parentRoot,
								[
									"update-ref",
									"--no-deref",
									"-d",
									`refs/heads/${createdBranch}`,
									baseSha,
								],
								[],
								[],
								gitOptions,
							);
					});
				} else {
					await fs.rmdir(worktreePath);
				}
			} catch (rollbackError) {
				if (error instanceof Error)
					Object.assign(error, { rollbackError, worktreePath });
			}
			throw error;
		}
		return entry;
	});
}
