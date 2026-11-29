import { promises as fs } from "node:fs";
import path from "node:path";
import type { StoragePaths } from "@codelia/core";
import { ProjectsPolicyStore, resolveStoragePaths } from "@codelia/storage";
import { type CreateInput, provisionWorktree } from "./create";
import { runWorktreeGit, WorktreeError } from "./git";
import { inspectWorktreeLinkage, isManagedWorktreeLocation } from "./identity";
import { type RemoveInput, type RemoveResult, WorktreeRemoval } from "./remove";
import {
	liveWorktreeOwners,
	type WorktreeMetadata,
	WorktreeState,
	withWorktreeOwners,
	worktreeOwners,
	worktreePidIdentity,
} from "./state";
import {
	type CleanInput,
	isManagedCheckoutClean,
	readWorktrees,
	requireWorktreesDirectory,
	resolveWorktreeRepo,
} from "./topology";

export { WorktreeError } from "./git";

type RepoInput = { workingDir: string };

export class WorktreeService {
	private readonly state: WorktreeState;
	private readonly projects: ProjectsPolicyStore;
	private readonly removal: WorktreeRemoval;

	constructor(private readonly storage: StoragePaths = resolveStoragePaths()) {
		this.state = new WorktreeState(storage);
		this.projects = new ProjectsPolicyStore(storage);
		this.removal = new WorktreeRemoval(
			storage,
			this.state,
			this.projects,
			(checkout) => this.isClean(checkout),
		);
	}

	async create(input: CreateInput): Promise<WorktreeMetadata> {
		return provisionWorktree(
			input,
			this.storage,
			this.state,
			requireWorktreesDirectory(this.storage),
		);
	}

	async list({ workingDir }: RepoInput) {
		const checkouts = await readWorktrees(
			workingDir,
			this.storage.worktreesDir,
		);
		const describe = async (checkout: (typeof checkouts)[number]) => {
			const linkage = inspectWorktreeLinkage(
				checkout.worktreePath,
				this.storage,
			);
			const managed = linkage.verifiedParentRoot !== undefined;
			const entry = managed
				? await this.state.read(await fs.realpath(checkout.worktreePath))
				: undefined;
			const { baseSha, createdBranch } = entry ?? {};
			const owners = entry ? await liveWorktreeOwners(entry) : [];
			return {
				...checkout,
				managed,
				baseSha: baseSha ?? null,
				createdBranch: createdBranch ?? null,
				pid: owners[0]?.pid ?? null,
				active: owners.length > 0,
				clean: entry ? await this.isClean(entry) : null,
			};
		};
		const results = [];
		for (let offset = 0; offset < checkouts.length; offset += 4)
			results.push(
				...(await Promise.all(
					checkouts.slice(offset, offset + 4).map(describe),
				)),
			);
		return results;
	}

	async isClean(checkout: CleanInput): Promise<boolean> {
		return isManagedCheckoutClean(checkout, this.storage);
	}

	async remove(input: RemoveInput): Promise<RemoveResult> {
		return this.removal.remove(input);
	}

	async rollbackProvisioning(
		worktreePath: string,
		expectedPid: number,
	): Promise<void> {
		return this.removal.rollbackProvisioning(worktreePath, expectedPid);
	}

	async prune({ workingDir }: RepoInput) {
		const base = requireWorktreesDirectory(this.storage);
		const { repoKey, commonDir } = await resolveWorktreeRepo(workingDir, base);
		let prunedStateCount = 0;
		let clearedPidCount = 0;
		let removedEmptyContainers = 0;
		await this.state.withRepoLock(commonDir, () =>
			runWorktreeGit(workingDir, ["worktree", "prune"], [], [], {
				excludedDirectories: [base],
			}),
		);
		for (const candidate of await this.state.list()) {
			const { worktreePath } = candidate;
			if (!isManagedWorktreeLocation(worktreePath, base, repoKey)) continue;
			await this.state.withCheckoutLock(worktreePath, async () => {
				const entry = await this.state.read(worktreePath);
				if (!entry) return;
				const present = await fs.lstat(worktreePath).catch((error: unknown) => {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					return undefined;
				});
				if (!present) {
					if (
						(await readWorktrees(workingDir, base)).some(
							(checkout) => checkout.worktreePath === worktreePath,
						)
					)
						return;
					if (entry.removalPending && entry.createdBranch) {
						try {
							const existing = await runWorktreeGit(
								workingDir,
								[
									"for-each-ref",
									"--format=%(refname)",
									"--",
									`refs/heads/${entry.createdBranch}`,
								],
								[],
								[],
								{ excludedDirectories: [base] },
							);
							if (existing.stdout.trim().length > 0) return;
						} catch {
							// Fail closed on Git/I/O errors: retain pending state for retry.
							return;
						}
					}
					if (!isManagedWorktreeLocation(worktreePath, base, repoKey)) return;
					await this.projects.deleteProject(worktreePath);
					await this.state.withLock(() => this.state.delete(worktreePath));
					prunedStateCount++;
					return;
				}
				const owners = await liveWorktreeOwners(entry);
				const cleared = worktreeOwners(entry).length - owners.length;
				if (!cleared) return;
				await this.state.withLock(() =>
					this.state.write(
						withWorktreeOwners(
							{
								...entry,
								provisioning: owners.length ? entry.provisioning : undefined,
								subagentLease: owners.length ? entry.subagentLease : undefined,
							},
							owners,
						),
					),
				);
				clearedPidCount += cleared;
			});
		}
		await this.state.withLock(async () => {
			try {
				await fs.rmdir(path.join(base, repoKey));
				removedEmptyContainers++;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "ENOTEMPTY" && code !== "ENOENT") throw error;
			}
		});
		return { prunedStateCount, clearedPidCount, removedEmptyContainers };
	}

	async setPid(
		worktreePath: string,
		pid: number,
		options?: { provisioning?: boolean; expectedPid?: number },
	): Promise<void> {
		await this.updatePid(
			worktreePath,
			pid,
			options?.expectedPid,
			options?.provisioning,
		);
	}

	async clearPid(
		worktreePath: string,
		expectedPid = process.pid,
	): Promise<boolean> {
		return this.updatePid(worktreePath, null, expectedPid, false);
	}

	private async updatePid(
		worktreePath: string,
		pid: number | null,
		expectedPid?: number,
		provisioning?: boolean,
	): Promise<boolean> {
		const canonical = await fs.realpath(worktreePath);
		if (canonical !== worktreePath && expectedPid !== undefined)
			throw new WorktreeError("unmanaged_worktree");
		return this.state.withCheckoutLock(canonical, async () => {
			const { verifiedParentRoot } = inspectWorktreeLinkage(
				worktreePath,
				this.storage,
			);
			if (!verifiedParentRoot) throw new WorktreeError("unmanaged_worktree");
			const entry = await this.state.read(canonical);
			if (!entry) throw new WorktreeError("missing_worktree_state");
			const previousOwners = worktreeOwners(entry);
			if (
				expectedPid !== undefined &&
				!previousOwners.some((owner) => owner.pid === expectedPid)
			) {
				if (pid !== null) throw new WorktreeError("active_worktree");
				return previousOwners.length === 0;
			}
			const owners = await liveWorktreeOwners(entry);
			if (pid === null) {
				const remaining = owners.filter((owner) => owner.pid !== expectedPid);
				await this.state.withLock(() =>
					this.state.write(
						withWorktreeOwners(
							{
								...entry,
								provisioning: remaining.length ? entry.provisioning : undefined,
								subagentLease: remaining.length
									? entry.subagentLease
									: undefined,
							},
							remaining,
						),
					),
				);
				return true;
			}
			if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff)
				throw new WorktreeError("invalid_worktree_pid");
			if (
				(entry.provisioning || entry.subagentLease || provisioning) &&
				owners.some((owner) => owner.pid !== pid)
			)
				throw new WorktreeError("active_worktree");
			const owner = owners.find((owner) => owner.pid === pid);
			const pidIdentity = (await worktreePidIdentity(pid)) ?? undefined;
			if (owner) owner.pidIdentity = pidIdentity;
			else owners.push({ pid, pidIdentity });
			await this.state.withLock(() =>
				this.state.write(
					withWorktreeOwners(
						{
							...entry,
							subagentLease: entry.subagentLease,
							provisioning: provisioning === true ? true : undefined,
						},
						owners,
					),
				),
			);
			return true;
		});
	}

	async hasLiveOwners(worktreePath: string): Promise<boolean> {
		const entry = await this.state.read(worktreePath);
		return entry !== undefined && (await liveWorktreeOwners(entry)).length > 0;
	}
}
