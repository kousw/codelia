import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { StoragePaths } from "@codelia/core";
import type { ProjectsPolicyStore } from "@codelia/storage";
import {
	confinedAutoLaunchDirectoryName,
	confinedWorkspaceConfigName,
} from "../permissions/workspace-config-paths";
import { isWithin } from "../utils/paths";
import {
	AmbiguousWorktreeTargetError,
	runWorktreeGit,
	WorktreeError,
} from "./git";
import {
	inspectWorktreeLinkage,
	isManagedWorktreeLocation,
	isManagedWorktreePath,
} from "./identity";
import {
	liveWorktreeOwners,
	type WorktreeMetadata,
	type WorktreeState,
} from "./state";
import {
	type CleanInput,
	deleteWorktreeBranch,
	readWorktrees,
	requireWorktreesDirectory,
	resolveWorktreeRepo,
} from "./topology";

export type RemoveInput = {
	workingDir: string;
	target: string;
	force?: boolean;
	excludePaths?: readonly string[];
};

export type RemoveResult = {
	removedPath: string;
	deletedBranch: string | null;
};

async function lstatIfPresent(target: string) {
	try {
		return await fs.lstat(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

function activeWorktreeMessage(entry: WorktreeMetadata, pid: number): string {
	if (entry.subagentLease) return "Worktree is leased to an active subagent.";
	if (entry.provisioning)
		return `Worktree setup is in progress (PID ${pid}). Wait for setup to finish.`;
	return `Worktree is in use (PID ${pid}). Use --force to remove it while active.`;
}

export class WorktreeRemoval {
	constructor(
		private readonly storage: StoragePaths,
		private readonly state: WorktreeState,
		private readonly projects: ProjectsPolicyStore,
		private readonly isClean: (checkout: CleanInput) => Promise<boolean>,
	) {}

	async remove({
		workingDir,
		target,
		force = false,
		excludePaths = [],
	}: RemoveInput): Promise<RemoveResult> {
		const { worktreesDir } = this.storage;
		const { repoKey, parentRoot, commonDir } = await resolveWorktreeRepo(
			workingDir,
			worktreesDir,
		);
		const base = requireWorktreesDirectory(this.storage);
		const requested = await this.resolveRemovalTarget(
			workingDir,
			target,
			base,
			repoKey,
			parentRoot,
		);
		const worktreePath = await fs
			.realpath(requested)
			.catch((error: unknown) => {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				return requested;
			});
		if (excludePaths.some((excluded) => isWithin(worktreePath, excluded)))
			throw new WorktreeError(
				"active_worktree",
				"Cannot remove the current checkout.",
			);
		if (
			!isManagedWorktreeLocation(worktreePath, base, repoKey) ||
			(requested !== worktreePath &&
				!isManagedWorktreePath(requested, worktreesDir))
		)
			throw new WorktreeError("unmanaged_worktree");
		return this.state.withCheckoutLock(worktreePath, () =>
			this.removeCheckout(parentRoot, commonDir, worktreePath, base, force),
		);
	}

	async rollbackProvisioning(
		worktreePath: string,
		expectedPid: number,
	): Promise<void> {
		const base = requireWorktreesDirectory(this.storage);
		await this.state.withCheckoutLock(worktreePath, async () => {
			const { verifiedParentRoot, commonDir } = inspectWorktreeLinkage(
				worktreePath,
				this.storage,
			);
			if (
				!verifiedParentRoot ||
				!commonDir ||
				!(await this.state.read(worktreePath))
			)
				throw new WorktreeError("unmanaged_worktree");
			await this.removeCheckout(
				verifiedParentRoot,
				commonDir,
				worktreePath,
				base,
				true,
				expectedPid,
			);
		});
	}

	private async removeCheckout(
		parentRoot: string,
		commonDir: string,
		worktreePath: string,
		base: string,
		force: boolean,
		rollbackPid?: number,
	): Promise<RemoveResult> {
		const { worktreesDir } = this.storage;
		const entry = await this.state.read(worktreePath);
		if (
			rollbackPid !== undefined &&
			(!entry?.provisioning || entry.pid !== rollbackPid)
		)
			throw new WorktreeError(
				"active_worktree",
				"Worktree provisioning ownership changed.",
			);
		const checkouts = await readWorktrees(parentRoot, worktreesDir);
		const checkout = checkouts.find(
			(item) => item.worktreePath === worktreePath,
		);
		const pendingCleanup =
			!checkout &&
			entry?.removalPending &&
			!(await lstatIfPresent(worktreePath));
		if (!pendingCleanup) {
			if (
				!checkout ||
				checkout.bare ||
				inspectWorktreeLinkage(worktreePath, this.storage)
					.verifiedParentRoot !== parentRoot
			)
				throw new WorktreeError("unmanaged_worktree");
			if (checkout.locked) throw new WorktreeError("worktree_locked");
			if (
				entry &&
				rollbackPid === undefined &&
				(!force || entry.provisioning || entry.subagentLease)
			) {
				const [owner] = await liveWorktreeOwners(entry);
				if (owner)
					throw new WorktreeError(
						"active_worktree",
						activeWorktreeMessage(entry, owner.pid),
					);
			}
			if (!force && (!entry || !(await this.isClean(entry))))
				throw new WorktreeError("dirty_worktree");
			if (entry)
				await this.state.withLock(() =>
					this.state.write({ ...entry, removalPending: true }),
				);
			const args = ["worktree", "remove"];
			if (force) args.push("--force");
			args.push("--", worktreePath);
			const remove = () =>
				this.state.withRepoLock(commonDir, () =>
					runWorktreeGit(parentRoot, args, [], [worktreePath], {
						excludedDirectories: [base],
					}),
				);
			try {
				try {
					await remove();
				} catch (error) {
					if (!(error instanceof WorktreeError) || error.code !== "git_failed")
						throw error;
					await delay(125);
					const current = (await readWorktrees(parentRoot, worktreesDir)).find(
						(item) => item.worktreePath === worktreePath,
					);
					if (current?.locked) throw new WorktreeError("worktree_locked");
					if (!current || (!force && (!entry || !(await this.isClean(entry)))))
						throw error;
					await remove();
				}
			} catch (error) {
				if (entry)
					await this.state.withLock(() =>
						this.state.write({ ...entry, removalPending: undefined }),
					);
				throw error;
			}
		}
		const deletedBranch = entry
			? await this.state.withRepoLock(commonDir, () =>
					deleteWorktreeBranch(
						parentRoot,
						entry,
						force && rollbackPid === undefined,
						worktreesDir,
					),
				)
			: null;
		await this.projects.deleteProject(worktreePath);
		await this.deleteConfinedReceipt(worktreePath);
		await this.state.withLock(() => this.state.delete(worktreePath));
		return { removedPath: worktreePath, deletedBranch };
	}

	private async resolveRemovalTarget(
		workingDir: string,
		target: string,
		base: string,
		repoKey: string,
		parentRoot: string,
	): Promise<string> {
		const exact =
			path.isAbsolute(target) ||
			target.includes("/") ||
			target.includes(path.sep)
				? path.resolve(workingDir, target)
				: path.join(base, repoKey, target);
		if (
			isManagedWorktreeLocation(exact, base, repoKey) &&
			((await lstatIfPresent(exact)) ||
				(await this.state.read(exact))?.removalPending)
		)
			return exact;
		const slug = target.replace(/^codelia\//, "").toLowerCase();
		if (!/^[a-z0-9_][a-z0-9_-]{0,80}$/.test(slug)) return exact;
		const matches: string[] = [];
		for (const { worktreePath } of await readWorktrees(
			parentRoot,
			this.storage.worktreesDir,
		)) {
			if (
				!isManagedWorktreeLocation(worktreePath, base, repoKey) ||
				inspectWorktreeLinkage(worktreePath, this.storage)
					.verifiedParentRoot !== parentRoot
			)
				continue;
			const name = path.basename(worktreePath);
			if (
				name.slice(0, -17) === slug ||
				(target === `codelia/${name}` &&
					(await this.state.read(worktreePath))?.createdBranch === target)
			)
				matches.push(worktreePath);
		}
		if (matches.length > 1)
			throw new AmbiguousWorktreeTargetError(
				matches.map((entry) => path.basename(entry)).sort(),
			);
		return matches[0] ?? exact;
	}

	private async deleteConfinedReceipt(worktreePath: string): Promise<void> {
		try {
			const config = await fs.realpath(this.storage.configDir);
			const directory = path.join(config, confinedAutoLaunchDirectoryName);
			if (
				!(await fs.lstat(directory)).isDirectory() ||
				(await fs.realpath(directory)) !== directory
			)
				return;
			await fs.unlink(
				path.join(directory, confinedWorkspaceConfigName(worktreePath)),
			);
		} catch {
			// The receipt binds the deleted checkout's inode, so leftover files grant nothing.
		}
	}
}
