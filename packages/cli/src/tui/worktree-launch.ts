import { realpath } from "node:fs/promises";
import { constants } from "node:os";
import {
	inspectWorktreeLinkage,
	readWorktreeHead,
	resolveRuntimeEnvironment,
	resolveWorktreeConfig,
	resolveWorktreeRepo,
	WorktreeError,
	WorktreeService,
} from "@codelia/runtime/sdk";
import { resolveStoragePaths } from "@codelia/storage";
import { formatWorktreeError } from "../worktree-errors";
import type { TuiRunOptions } from "./launcher";
import type { WorktreeLaunchOptions } from "./worktree-options";
import {
	type LaunchCheckout,
	reattachWorktree,
	resolveWorktreeResume,
	type WorktreeResumeContext,
} from "./worktree-resume";
import {
	promptForWorktree,
	provisionWorktreeForLaunch,
	visibleText,
	type WorktreePrompt,
} from "./worktree-setup";

const inheritedSandboxRootMessage =
	"--worktree cannot be used while CODELIA_SANDBOX_ROOT is set because that variable overrides the managed checkout's working directory.";

async function finishWorktree(
	{ worktreePath, baseSha, createdBranch }: LaunchCheckout,
	{ service, storage, repo, workingDir, report }: WorktreeResumeContext,
	resumeId?: string,
): Promise<void> {
	if (baseSha) {
		try {
			await service.clearPid(worktreePath, process.pid);
			if (
				!(await service.hasLiveOwners(worktreePath)) &&
				(await service.isClean({ worktreePath, baseSha, createdBranch }))
			) {
				const { removedPath } = await service.remove({
					workingDir: repo.parentRoot,
					target: worktreePath,
					force: false,
					excludePaths: [workingDir],
				});
				report(`Removed clean worktree ${removedPath}`);
				return;
			}
		} catch (error) {
			report(`Worktree cleanup failed: ${formatWorktreeError(error)}`);
		}
	}
	let branch = createdBranch;
	try {
		({ branch } = await readWorktreeHead(worktreePath, storage.worktreesDir));
	} catch {
		// Keep the checkout path and recorded branch visible even if Git status is unavailable.
	}
	report(
		[
			`Preserved worktree ${worktreePath} (${branch ?? "detached HEAD"})`,
			resumeId
				? `From the repository, run codelia -w --resume ${visibleText(resumeId)}`
				: "From the worktree, run codelia --resume.",
			"To remove it, use codelia worktree remove <path> from another checkout.",
		].join("\n"),
	);
}

const launchSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

async function withLaunchSignals(
	run: (signal: AbortSignal) => Promise<number>,
): Promise<number> {
	const controller = new AbortController();
	const { signal } = controller;
	const handlers = launchSignals.map((name) => {
		const abort = () => controller.abort(name);
		process.on(name, abort);
		return { name, abort };
	});
	try {
		const code = await run(signal);
		if (!signal.aborted) return code;
	} catch (error) {
		if (!signal.aborted) throw error;
	} finally {
		for (const { name, abort } of handlers) process.off(name, abort);
	}
	return (
		128 + constants.signals[signal.reason as (typeof launchSignals)[number]]
	);
}

export async function launchWithWorktreeOwnership(
	args: string[],
	runTui: (args: string[], options?: TuiRunOptions) => Promise<number>,
	cwd = process.cwd(),
	storage = resolveStoragePaths(),
): Promise<number> {
	const linkage = inspectWorktreeLinkage(cwd, storage);
	const managedCheckoutRoot = [
		linkage.checkoutRoot,
		...(linkage.restrictiveCandidateRoots ?? []),
	].find(
		(candidate): candidate is string =>
			typeof candidate === "string" &&
			Boolean(inspectWorktreeLinkage(candidate, storage).verifiedParentRoot),
	);
	if (!managedCheckoutRoot) return runTui(args);
	return withLaunchSignals(async (signal) => {
		const service = new WorktreeService(storage);
		let claimed = false;
		try {
			await service.setPid(managedCheckoutRoot, process.pid);
			claimed = true;
		} catch (error) {
			if (
				!(
					error instanceof WorktreeError &&
					error.code === "missing_worktree_state"
				)
			)
				throw error;
		}
		try {
			signal.throwIfAborted();
			return await runTui(args, { signal });
		} finally {
			if (claimed) {
				try {
					await service.clearPid(managedCheckoutRoot, process.pid);
				} catch (error) {
					console.error(
						`Could not release worktree PID: ${formatWorktreeError(error)}`,
					);
				}
			}
		}
	});
}

export async function launchManagedWorktree(
	options: WorktreeLaunchOptions,
	forwardedArgs: string[],
	runTui: (args: string[], options: TuiRunOptions) => Promise<number>,
	{
		cwd = process.cwd(),
		storage = resolveStoragePaths(),
		loadConfig = resolveWorktreeConfig,
		environment,
		env = process.env,
		prompt = process.stdin.isTTY && process.stdout.isTTY
			? promptForWorktree
			: null,
		report = console.error,
	}: {
		cwd?: string;
		storage?: ReturnType<typeof resolveStoragePaths>;
		loadConfig?: typeof resolveWorktreeConfig;
		environment?: ReturnType<typeof resolveRuntimeEnvironment>;
		env?: NodeJS.ProcessEnv;
		prompt?: WorktreePrompt | null;
		report?: (message: string) => void;
	} = {},
): Promise<number> {
	if (env.CODELIA_SANDBOX_ROOT?.trim())
		throw new Error(inheritedSandboxRootMessage);
	return withLaunchSignals(async (signal) => {
		const workingDir = await realpath(cwd);
		const repo = await resolveWorktreeRepo(workingDir, storage.worktreesDir);
		const service = new WorktreeService(storage);
		const deps = { service, storage, repo, workingDir, report };
		const { name, baseRef, detach, resumePickerIndex } = options;
		let { resumeId } = options;
		if (resumePickerIndex !== undefined) {
			const resume = await resolveWorktreeResume(
				resumePickerIndex,
				forwardedArgs,
				deps,
				prompt,
				signal,
			);
			if (!resume) return 0;
			resumeId = resume.resumeId;
			forwardedArgs = resume.args;
		}
		let checkout: LaunchCheckout | undefined;
		let startupNotices: string[] = [];
		try {
			signal.throwIfAborted();
			if (resumeId) checkout = await reattachWorktree(resumeId, options, deps);
			signal.throwIfAborted();
			if (!checkout) {
				const created = await service.create({
					workingDir,
					name,
					baseRef,
					detach,
					pid: process.pid,
					provisioning: true,
				});
				checkout = created;
				signal.throwIfAborted();
				const config = await loadConfig(repo.parentRoot);
				startupNotices = await provisionWorktreeForLaunch({
					parentRoot: repo.parentRoot,
					checkout: created,
					storage,
					environment: environment ?? resolveRuntimeEnvironment(),
					config,
					prompt: prompt ?? undefined,
					signal,
					report,
				});
				signal.throwIfAborted();
				await service.setPid(created.worktreePath, process.pid);
			}
			signal.throwIfAborted();
			return await runTui(forwardedArgs, {
				cwd: checkout.cwd ?? checkout.worktreePath,
				signal,
				...(startupNotices.length ? { startupNotices } : {}),
			});
		} finally {
			if (checkout) await finishWorktree(checkout, deps, resumeId);
		}
	});
}
