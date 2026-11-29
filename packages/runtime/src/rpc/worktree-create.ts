import type {
	UiPickRequestParams,
	UiPickResult,
	WorktreeCreateParams,
	WorktreeCreateResult,
} from "@codelia/protocol";
import type { resolveStoragePaths } from "@codelia/storage";
import { resolveWorktreeConfig } from "../config";
import type { EffectiveRuntimeEnvironment } from "../environment";
import {
	runRuntimeWorktreeSetup,
	supportsRuntimeShellEscalation,
} from "../permissions/runtime-approval";
import { resolveWorkspaceProtectedPaths } from "../permissions/runtime-resource-policy";
import { WorktreeError, worktreeErrorReason } from "../worktree/git";
import { copyWorktreeIncludes } from "../worktree/includes";
import type { WorktreeService } from "../worktree/service";
import { readWorktreeHead, resolveWorktreeRepo } from "../worktree/topology";

type SetupResult = NonNullable<WorktreeCreateResult["setup_command"]>;

type RequestPick = (
	params: UiPickRequestParams,
	signal?: AbortSignal,
) => Promise<UiPickResult | null>;

export type WorktreeCreateContext = {
	environment: EffectiveRuntimeEnvironment;
	requestPick?: RequestPick;
	signal: AbortSignal;
	log: (message: string) => void;
};

async function runSetup(
	{ environment, requestPick, signal, log }: WorktreeCreateContext,
	options: {
		worktreeRoot: string;
		baseSha: string;
		setupCommand: NonNullable<
			Awaited<ReturnType<typeof resolveWorktreeConfig>>["setup_command"]
		>;
		storage: ReturnType<typeof resolveStoragePaths>;
	},
): Promise<SetupResult> {
	const { command } = options.setupCommand;
	if (!requestPick) return { status: "skipped", command };
	if (signal.aborted) return { status: "cancelled", command };
	const hostProtectedPaths = environment.adapters.approvalProtectedPaths ?? [];
	const allowHost = supportsRuntimeShellEscalation(
		environment,
		false,
		hostProtectedPaths,
	);
	try {
		const outcome = await runRuntimeWorktreeSetup(environment, {
			...options,
			signal,
			confirm: async (request, consentSignal) => {
				const warnUnprotected =
					allowHost &&
					(
						await resolveWorkspaceProtectedPaths(request.worktreeRoot, {
							storage: options.storage,
							hostProtectedPaths,
						})
					).length > 0;
				const items: UiPickRequestParams["items"] = [
					{ id: "run_confined", label: "Run confined (no network)" },
				];
				if (allowHost)
					items.push({
						id: "run_host",
						label: "Run on host (unconfined)",
						...(warnUnprotected
							? { detail: "Protected paths are not enforced" }
							: {}),
					});
				items.push({ id: "skip", label: "Skip" });
				const reply = await requestPick(
					{
						title: "Run worktree setup?",
						message: [
							`Config source: ${request.source}`,
							`Base commit: ${request.baseSha}`,
							`Worktree: ${request.worktreeRoot}`,
							"Command:",
							request.command,
						].join("\n"),
						approval: true,
						...(allowHost ? { escalation: "unsandboxed" as const } : {}),
						...(warnUnprotected ? { protected_paths_enforced: false } : {}),
						items,
						multi: false,
					},
					consentSignal,
				);
				const choice = reply?.ids.length === 1 ? reply.ids[0] : undefined;
				if (choice === "run_confined" || choice === "run_host") return choice;
				return "cancel";
			},
		});
		if (!("stdoutTail" in outcome))
			return { status: signal.aborted ? "cancelled" : "skipped", command };
		const output = [outcome.stdoutTail, outcome.stderrTail]
			.filter(Boolean)
			.join("\n");
		const exitCode = outcome.status === "completed" ? outcome.exitCode : null;
		let status: SetupResult["status"] = "cancelled";
		if (outcome.status === "completed")
			status = exitCode === 0 ? "completed" : "failed";
		return {
			status,
			command,
			exit_code: exitCode,
			output_tail: output || undefined,
		};
	} catch (error) {
		if (!(error instanceof WorktreeError))
			log("worktree setup failed unexpectedly");
		return { status: "failed", command, reason: worktreeErrorReason(error) };
	}
}

export async function createWorktree(
	context: WorktreeCreateContext,
	workingDir: string,
	service: WorktreeService,
	storage: ReturnType<typeof resolveStoragePaths>,
	{ name, base_ref, detach }: WorktreeCreateParams,
): Promise<WorktreeCreateResult> {
	const { parentRoot } = await resolveWorktreeRepo(
		workingDir,
		storage.worktreesDir,
	);
	const config = await resolveWorktreeConfig(parentRoot).catch(() => {
		context.log("worktree config resolution failed");
		throw new WorktreeError("worktree_config_unavailable");
	});
	const checkout = await service.create({
		workingDir,
		name,
		baseRef: base_ref,
		detach,
		provisioning: true,
		signal: context.signal,
	});
	const { worktreePath, baseSha, createdBranch } = checkout;
	let includes: Awaited<ReturnType<typeof copyWorktreeIncludes>> | undefined;
	let setup: WorktreeCreateResult["setup_command"];
	try {
		try {
			if (
				!context.signal.aborted &&
				(config.use_worktreeinclude || config.include_files?.length)
			)
				includes = await copyWorktreeIncludes({
					parentRoot,
					worktreeRoot: worktreePath,
					config,
					storage,
					signal: context.signal,
					hostProtectedPaths:
						context.environment.adapters.approvalProtectedPaths,
				});
			if (config.setup_command)
				setup = await runSetup(context, {
					worktreeRoot: worktreePath,
					baseSha,
					setupCommand: config.setup_command,
					storage,
				});
		} finally {
			try {
				await service.clearPid(worktreePath);
			} catch (error) {
				// Prune can reclaim stale ownership after exit. Preserve the provisioning outcome.
				context.log(
					`worktree PID cleanup failed (${worktreeErrorReason(error)})`,
				);
			}
		}
	} catch (error) {
		try {
			await service.remove({ workingDir, target: worktreePath });
		} catch (rollbackError) {
			context.log(
				`worktree creation rollback failed (${worktreeErrorReason(rollbackError)})`,
			);
		}
		throw error;
	}
	const clean = await service.isClean(checkout);
	const head = clean
		? { sha: baseSha, branch: createdBranch }
		: await readWorktreeHead(worktreePath, storage.worktreesDir);
	let includeWarning: WorktreeCreateResult["include_policy_warning"];
	if (config.untrustedGlobalIncludePolicy)
		includeWarning = "global_include_untrusted";
	else if (config.ignoredProjectIncludePolicy)
		includeWarning = "project_include_ignored";

	return {
		worktree: {
			path: worktreePath,
			head_sha: head.sha,
			branch: head.branch,
			detached: head.branch === null,
			is_main: false,
			is_current: false,
			managed: true,
			active: false,
			pid: null,
			locked: false,
			prunable: false,
			dirty: !clean,
			base_sha: baseSha,
			created_branch: createdBranch,
		},
		base_sha: baseSha,
		copied_files: includes?.copied,
		skipped_files: includes?.skipped.length ? includes.skipped : undefined,
		include_policy_warning: includeWarning,
		setup_command: setup,
	};
}
