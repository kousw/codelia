import { existsSync, lstatSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import {
	resolveStoragePaths,
	type TaskRecord,
	type TaskResult,
} from "@codelia/storage";
import { resolveWorktreeConfig } from "../config";
import { log } from "../logger";
import { resolveWorkspaceProtectedPaths } from "../permissions/runtime-resource-policy";
import { directoryIdentity } from "../permissions/shell-backend";
import type {
	RecordWorktreeFinalization,
	TaskExecutionResult,
	WorktreeFinalization,
} from "../tasks/types";
import { resolveCommit } from "../worktree/git";
import { inspectWorktreeLinkage } from "../worktree/identity";
import { copyWorktreeIncludes } from "../worktree/includes";
import { WorktreeError, WorktreeService } from "../worktree/service";
import type { SubagentParentContext } from "./contracts";

type WorktreeResult = Required<
	Pick<TaskResult, "worktree_path" | "branch" | "base_sha">
>;

export type SubagentWorktreeProvisioner = (
	parent: SubagentParentContext,
	name: string,
	signal?: AbortSignal,
) => Promise<{
	result: WorktreeResult;
	rootIdentity: string;
	protectedPaths: string[];
	activate(): Promise<void>;
	rollback(): Promise<void>;
	finalize(
		outcome: TaskExecutionResult,
		recordWorktree: RecordWorktreeFinalization,
	): Promise<TaskExecutionResult>;
}>;

const cleanupNote = "Subagent worktree cleanup could not be completed";

async function finalizeSubagentWorktree(
	result: WorktreeResult,
	ownerPid: number,
	recordWorktree: RecordWorktreeFinalization,
	rootIdentity?: string,
): Promise<{ result: WorktreeFinalization; cleanupReason?: string }> {
	const storage = resolveStoragePaths();
	const service = new WorktreeService(storage);
	const { worktree_path: worktreePath, base_sha: baseSha, branch } = result;
	let headSha: string | null = null;
	let hasChanges = true;
	let cleanupReason: string | undefined;
	try {
		const { verifiedParentRoot } = inspectWorktreeLinkage(
			worktreePath,
			storage,
		);
		if (
			!verifiedParentRoot ||
			realpathSync(worktreePath) !== worktreePath ||
			(rootIdentity !== undefined &&
				directoryIdentity(worktreePath) !== rootIdentity)
		)
			throw new Error("unverified_subagent_worktree");
		headSha = await resolveCommit(worktreePath, "HEAD", {
			excludedDirectories: [storage.worktreesDir],
		}).catch(() => null); // An unreadable HEAD must not authorize removal.
		hasChanges =
			headSha !== baseSha ||
			!(await service.isClean({
				worktreePath,
				baseSha,
				createdBranch: branch,
			}));
		await recordWorktree({
			...result,
			head_sha: headSha,
			has_changes: hasChanges,
		});
		if (!(await service.clearPid(worktreePath, ownerPid)))
			throw new Error("Worktree ownership changed");
		if (!hasChanges)
			await service.remove({
				workingDir: verifiedParentRoot,
				target: worktreePath,
				force: false,
			});
	} catch (error) {
		if (
			error instanceof WorktreeError &&
			(error.code === "dirty_worktree" ||
				error.code === "worktree_branch_changed")
		)
			hasChanges = true;
		cleanupReason = existsSync(worktreePath)
			? `${cleanupNote}. The worktree remains on disk${error instanceof WorktreeError ? ` (${error.code})` : ""}`
			: cleanupNote;
		log(cleanupNote);
	}
	return {
		result: { ...result, head_sha: headSha, has_changes: hasChanges },
		cleanupReason,
	};
}

export async function reconcileOrphanedSubagentWorktree(
	task: TaskRecord,
	recordWorktree: RecordWorktreeFinalization,
	options?: { preserveReason?: string },
): Promise<
	{ result: Partial<TaskResult>; cleanupReason?: string } | undefined
> {
	const { worktree_path, base_sha, branch, head_sha, has_changes } =
		task.result ?? {};
	if (!worktree_path || !base_sha || branch === undefined) return;
	const result = { worktree_path, base_sha, branch };
	if (
		head_sha !== undefined &&
		has_changes !== undefined &&
		!lstatSync(worktree_path, { throwIfNoEntry: false })
	)
		return { result: { ...result, head_sha, has_changes } };
	if (options?.preserveReason) {
		const storage = resolveStoragePaths();
		const service = new WorktreeService(storage);
		const preservedHead = await resolveCommit(worktree_path, "HEAD", {
			excludedDirectories: [storage.worktreesDir],
		}).catch(() => null); // Preserve checkout even if HEAD cannot be read.
		await recordWorktree({
			...result,
			head_sha: preservedHead,
			has_changes: true,
		});
		try {
			await service.clearPid(worktree_path, task.owner_pid);
		} catch {
			// Best-effort dead-owner PID cleanup while preserving checkout.
		}
		return {
			result: {
				...result,
				head_sha: preservedHead,
				has_changes: true,
			},
			cleanupReason: options.preserveReason,
		};
	}
	return finalizeSubagentWorktree(result, task.owner_pid, recordWorktree);
}

export const provisionSubagentWorktree: SubagentWorktreeProvisioner = async (
	parent,
	name,
	signal,
) => {
	signal?.throwIfAborted();
	const storage = resolveStoragePaths();
	const service = new WorktreeService(storage);
	const workingDir = await realpath(parent.workspace_root);
	const parentLink = inspectWorktreeLinkage(workingDir, storage);
	if (parentLink.checkoutRoot && parentLink.checkoutRoot !== workingDir)
		throw new Error(
			'subagent_worktree_requires_checkout_root: workspace_mode="worktree" requires starting at the repository or worktree root. The session started in a subdirectory.',
		);
	if (
		(parentLink.candidateParentRoot || parentLink.gitDir) &&
		!parentLink.verifiedParentRoot
	)
		throw new Error("unverified_subagent_worktree");
	const primaryRoot = parentLink.verifiedParentRoot ?? workingDir;
	// Display names may contain Unicode, spaces and punctuation that Git names cannot use.
	const slug = name.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
	const { worktreePath, baseSha, createdBranch } = await service.create({
		workingDir,
		baseRef: "HEAD",
		name: slug || "subagent",
		pid: process.pid,
		provisioning: true,
		subagentLease: true,
		signal,
	});
	const rollback = () =>
		service.rollbackProvisioning(worktreePath, process.pid);
	let protectedPaths: readonly string[];
	let rootIdentity: string;
	try {
		signal?.throwIfAborted();
		const child = inspectWorktreeLinkage(worktreePath, storage);
		const currentParent = inspectWorktreeLinkage(workingDir, storage);
		if (
			child.verifiedParentRoot !== primaryRoot ||
			child.commonDir !== parentLink.commonDir ||
			currentParent.commonDir !== parentLink.commonDir ||
			currentParent.revision !== parentLink.revision
		)
			throw new Error("unverified_subagent_worktree");
		rootIdentity = directoryIdentity(worktreePath);
		const readLocalPolicy = parent.read_local_worktree_policy ?? true;
		const options = {
			storage,
			hostProtectedPaths: parent.protected_paths,
			readLocalPolicy,
		};
		const policies = await Promise.all(
			[...new Set([workingDir, primaryRoot, worktreePath])].map((root) =>
				resolveWorkspaceProtectedPaths(root, {
					...options,
					delegatingRoot:
						root === worktreePath && workingDir !== primaryRoot
							? workingDir
							: undefined,
				}),
			),
		);
		protectedPaths = [...new Set(policies.flat())];
		const config =
			readLocalPolicy && (await resolveWorktreeConfig(primaryRoot));
		signal?.throwIfAborted();
		if (config && (config.use_worktreeinclude || config.include_files?.length))
			await copyWorktreeIncludes({
				parentRoot: primaryRoot,
				worktreeRoot: worktreePath,
				config,
				storage,
				hostProtectedPaths: protectedPaths,
				signal,
			});
		signal?.throwIfAborted();
	} catch (error) {
		try {
			await rollback();
		} catch {
			// Preserve the admission error and leave the checkout for later management.
			log("Subagent worktree provisioning rollback failed");
		}
		throw error;
	}

	const result = {
		worktree_path: worktreePath,
		branch: createdBranch,
		base_sha: baseSha,
	};
	return {
		result,
		rootIdentity,
		protectedPaths: [...protectedPaths],
		activate: () =>
			service.setPid(worktreePath, process.pid, { expectedPid: process.pid }),
		rollback,
		async finalize(outcome, recordWorktree) {
			const finalized = await finalizeSubagentWorktree(
				result,
				process.pid,
				recordWorktree,
				rootIdentity,
			);
			return {
				...outcome,
				cleanup_reason:
					[outcome.cleanup_reason, finalized.cleanupReason]
						.filter(Boolean)
						.join(". ") || undefined,
				result: {
					termination_reason:
						outcome.state === "completed"
							? "normal"
							: outcome.state === "cancelled"
								? "cancelled"
								: "execution_error",
					...outcome.result,
					...finalized.result,
				},
			};
		},
	};
};
