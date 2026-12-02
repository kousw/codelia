import { realpath, stat } from "node:fs/promises";
import {
	type ParamsOf,
	RPC_ERROR_CODE,
	type RpcErrorCode,
	type WorktreeEntry,
	type WorktreeErrorData,
} from "@codelia/protocol";
import { resolveStoragePaths } from "@codelia/storage";
import type { EffectiveRuntimeEnvironment } from "../environment";
import {
	AmbiguousWorktreeTargetError,
	WorktreeError,
	worktreeErrorReason,
} from "../worktree/git";
import { inspectWorktreeLinkage } from "../worktree/identity";
import { WorktreeService } from "../worktree/service";
import { parseRequestParams, sendRequestResult } from "./protocol";
import { sendError } from "./transport";
import { createWorktree, type WorktreeCreateContext } from "./worktree-create";

type WorktreeMethod =
	| "worktree.list"
	| "worktree.create"
	| "worktree.remove"
	| "worktree.prune";

type WorktreeContext = WorktreeCreateContext & {
	workingDir: string | undefined;
	currentWorkingDir?: string | null;
	activeWorktreeRoots?: () => readonly string[];
};

export const supportsWorktreeManagement = (
	environment: EffectiveRuntimeEnvironment,
): boolean =>
	environment.sourcePreset === "tui-local" &&
	environment.workspace.filesystem === "enabled" &&
	environment.workspace.process === "runtime";

function worktreeEntry(
	checkout: Awaited<ReturnType<WorktreeService["list"]>>[number],
	isMain: boolean,
	currentCheckout?: string,
): WorktreeEntry {
	return {
		path: checkout.worktreePath,
		head_sha: checkout.head,
		branch: checkout.branch,
		detached: checkout.detached,
		is_main: isMain,
		is_current: checkout.worktreePath === currentCheckout,
		managed: checkout.managed,
		active: checkout.active,
		pid: checkout.pid,
		locked: checkout.locked,
		lock_reason: checkout.lockReason,
		prunable: checkout.prunable,
		dirty: checkout.clean === null ? null : !checkout.clean,
		base_sha: checkout.baseSha,
		created_branch: checkout.createdBranch,
	};
}

export async function handleWorktree(
	context: WorktreeContext,
	id: string,
	method: WorktreeMethod,
	raw: unknown,
): Promise<void> {
	const fail = (
		reason: WorktreeErrorData["reason"],
		code: RpcErrorCode = RPC_ERROR_CODE.INVALID_PARAMS,
		matching_targets?: string[],
	) =>
		sendError(id, {
			code,
			message: `Worktree operation failed (${reason}).`,
			data: {
				reason,
				...(matching_targets && { matching_targets }),
			} satisfies WorktreeErrorData,
		});

	if (!supportsWorktreeManagement(context.environment))
		return fail(
			"worktree_management_unavailable",
			RPC_ERROR_CODE.METHOD_NOT_FOUND,
		);
	const run = async <M extends WorktreeMethod>(
		method: M,
		operation: (
			params: ParamsOf<M>,
			workingDir: string,
			service: WorktreeService,
			storage: ReturnType<typeof resolveStoragePaths>,
		) => Promise<void>,
		workspace: (params: ParamsOf<M>) => string | undefined = () =>
			context.workingDir,
	): Promise<void> => {
		const parsed = parseRequestParams(method, raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		const workingDir = await resolveWorkingDir(workspace(parsed.params));
		if (!workingDir) return fail("workspace_unavailable");
		try {
			const storage = resolveStoragePaths();
			await operation(
				parsed.params,
				workingDir,
				new WorktreeService(storage),
				storage,
			);
		} catch (error) {
			if (!(error instanceof WorktreeError))
				context.log(`${method} failed unexpectedly`);
			const reason = worktreeErrorReason(error);
			const code =
				reason === "worktree_operation_failed"
					? RPC_ERROR_CODE.RUNTIME_INTERNAL
					: RPC_ERROR_CODE.INVALID_PARAMS;
			const matchingTargets =
				error instanceof AmbiguousWorktreeTargetError
					? error.matchingTargets
					: undefined;
			return fail(reason, code, matchingTargets);
		}
	};
	switch (method) {
		case "worktree.list":
			return run(
				method,
				async (params, workingDir, service, storage) => {
					if (params.workspace_only) {
						return sendRequestResult(method, id, {
							worktrees: [],
							current_workspace_root: workingDir,
						});
					}
					const checkouts = await service.list({ workingDir });
					const current = inspectWorktreeLinkage(
						workingDir,
						storage,
					).checkoutRoot;
					const canonical = await Promise.all(
						checkouts.map(async (checkout) => {
							try {
								return {
									...checkout,
									worktreePath: await realpath(checkout.worktreePath),
								};
							} catch (error) {
								// Keep stale registrations visible so they can still be pruned.
								const code = (error as NodeJS.ErrnoException).code;
								if (
									checkout.prunable ||
									code === "ENOENT" ||
									code === "ENOTDIR"
								)
									return checkout;
								throw error;
							}
						}),
					);
					const first = canonical[0];
					return sendRequestResult(method, id, {
						worktrees: canonical.map((checkout, index) =>
							worktreeEntry(checkout, index === 0 && !checkout.bare, current),
						),
						current_workspace_root: workingDir,
						primary_root: first?.bare ? undefined : first?.worktreePath,
					});
				},
				(params) =>
					params.workspace_only
						? context.environment.workspace.root
						: context.workingDir,
			);
		case "worktree.create":
			return run(method, async (params, workingDir, service, storage) =>
				sendRequestResult(
					method,
					id,
					await createWorktree(context, workingDir, service, storage, params),
				),
			);
		case "worktree.remove":
			return run(
				method,
				async ({ target, force }, workingDir, service, storage) => {
					const checkoutRoot = inspectWorktreeLinkage(
						context.currentWorkingDir ?? workingDir,
						storage,
					).checkoutRoot;
					const { removedPath, deletedBranch } = await service.remove({
						workingDir,
						target,
						force,
						excludePaths: [
							workingDir,
							...(checkoutRoot ? [checkoutRoot] : []),
							...(context.activeWorktreeRoots?.() ?? []),
						],
					});
					return sendRequestResult(method, id, {
						removed_path: removedPath,
						deleted_branch: deletedBranch,
					});
				},
			);
		case "worktree.prune":
			return run(method, async (_params, workingDir, service) => {
				const counts = await service.prune({ workingDir });
				return sendRequestResult(method, id, {
					pruned_state_count: counts.prunedStateCount,
					cleared_pid_count: counts.clearedPidCount,
					removed_empty_containers: counts.removedEmptyContainers,
				});
			});
	}
}

async function resolveWorkingDir(
	root: string | undefined,
): Promise<string | undefined> {
	if (!root) return undefined;
	try {
		const canonical = await realpath(root);
		return (await stat(canonical)).isDirectory() ? canonical : undefined;
	} catch {
		// A vanished or inaccessible workspace cannot be used for management calls.
		return undefined;
	}
}
