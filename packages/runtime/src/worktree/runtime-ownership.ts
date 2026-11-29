import type { StoragePaths } from "@codelia/core";
import { resolveStoragePaths } from "@codelia/storage";
import type { RuntimeEnvironmentPreset } from "../environment";
import { log } from "../logger";
import { worktreeErrorReason } from "./git";
import { findVerifiedManagedCheckoutRoot } from "./identity";
import { WorktreeService } from "./service";

export async function claimRuntimeWorktreeOwnership(
	sourcePreset: RuntimeEnvironmentPreset | undefined,
	workingDir: string | undefined,
	storageOverride?: StoragePaths,
): Promise<(() => Promise<void>) | undefined> {
	if (sourcePreset !== "tui-local" || !workingDir) return;
	const storage = storageOverride ?? resolveStoragePaths();
	const checkoutRoot = findVerifiedManagedCheckoutRoot(workingDir, storage);
	if (!checkoutRoot) return;

	const service = new WorktreeService(storage);
	try {
		await service.setPid(checkoutRoot, process.pid);
	} catch (error) {
		const reason = worktreeErrorReason(error);
		if (reason === "missing_worktree_state" || reason === "unmanaged_worktree")
			return;
		throw error;
	}

	let releasePromise: Promise<void> | undefined;
	return () => {
		releasePromise ??= service.clearPid(checkoutRoot, process.pid).then(
			() => undefined,
			(error: unknown) => {
				// Worktree operations ignore dead owners, so preserve the original shutdown outcome.
				log(`worktree PID release failed: ${worktreeErrorReason(error)}`);
			},
		);
		return releasePromise;
	};
}
