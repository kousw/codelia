import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
	inspectWorktreeLinkage,
	repositorySessionMatcher,
	type resolveWorktreeRepo,
	WorktreeError,
	type WorktreeMetadata,
	type WorktreeService,
} from "@codelia/runtime/sdk";
import {
	type resolveStoragePaths,
	SessionStateStoreImpl,
} from "@codelia/storage";
import type { WorktreeLaunchOptions } from "./worktree-options";
import { visibleText, type WorktreePrompt } from "./worktree-setup";

export type WorktreeResumeContext = {
	service: WorktreeService;
	storage: ReturnType<typeof resolveStoragePaths>;
	repo: Awaited<ReturnType<typeof resolveWorktreeRepo>>;
	workingDir: string;
	report: (message: string) => void;
};
export type LaunchCheckout = Pick<
	WorktreeMetadata,
	"worktreePath" | "createdBranch"
> & {
	baseSha: string | null;
	cwd?: string;
};

async function resolveExistingDirectory(
	target: string,
): Promise<string | undefined> {
	try {
		const canonical = await realpath(target);
		if ((await stat(canonical)).isDirectory()) return canonical;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
	}
}

async function selectResumeSession(
	{
		storage,
		repo,
		workingDir,
	}: Pick<WorktreeResumeContext, "storage" | "repo" | "workingDir">,
	prompt: WorktreePrompt | null,
	signal: AbortSignal,
): Promise<string | undefined> {
	const hint =
		"Use codelia -w --resume <session_id> to choose a session explicitly.";
	if (!prompt)
		throw new Error(
			`Selecting a worktree session requires a terminal. ${hint}`,
		);
	const match = repositorySessionMatcher(workingDir, storage);
	const sessions = new SessionStateStoreImpl({ paths: storage });
	let listed: Awaited<ReturnType<SessionStateStoreImpl["list"]>>;
	try {
		listed = await sessions.list();
	} finally {
		await sessions.close();
	}
	const choices = listed
		.filter((session) => !session.archived_at)
		.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
		.flatMap((session) => {
			const checkout = session.workspace_root && match(session.workspace_root);
			if (!checkout) return [];
			let label = "main";
			if (checkout !== repo.parentRoot)
				label = existsSync(checkout) ? "preserved" : "cleaned";
			const title =
				session.title?.trim() ||
				session.last_user_message?.slice(0, 100) ||
				"Untitled session";
			const description = visibleText(
				`${session.session_id} · ${title} · ${session.updated_at}`,
			);
			return [{ id: session.session_id, row: `${description} [${label}]` }];
		});
	if (choices.length === 0)
		throw new Error(`No sessions found in this repository. ${hint}`);
	let question = [
		"Resume a repository session",
		...choices.map(({ row }, index) => `${index + 1}. ${row}`),
		`Choose 1–${choices.length} or press Enter to cancel: `,
	].join("\n");
	while (!signal.aborted) {
		const answer = (await prompt(question, signal))?.trim();
		if (!answer) return;
		const choice = /^\d+$/.test(answer) && choices[Number(answer) - 1];
		if (choice) return choice.id;
		question = `Choose 1–${choices.length} or press Enter to cancel: `;
	}
}

export async function reattachWorktree(
	resumeId: string,
	{ name, detach, baseRef }: WorktreeLaunchOptions,
	{ service, storage, repo, workingDir, report }: WorktreeResumeContext,
): Promise<LaunchCheckout | undefined> {
	const sessions = new SessionStateStoreImpl({ paths: storage });
	let session: Awaited<ReturnType<SessionStateStoreImpl["getSummary"]>>;
	try {
		session = await sessions.getSummary(resumeId);
	} finally {
		await sessions.close();
	}
	const savedRoot = session?.workspace_root;
	if (!savedRoot || !path.isAbsolute(savedRoot)) return;
	let { checkoutRoot: worktreePath } = inspectWorktreeLinkage(
		savedRoot,
		storage,
	);
	const savedCwd = await resolveExistingDirectory(savedRoot);
	if (!savedCwd) {
		// A session can outlive its subdirectory while the checkout remains registered.
		let ancestor = path.dirname(path.normalize(savedRoot));
		while (
			ancestor !== path.dirname(ancestor) &&
			!(await resolveExistingDirectory(ancestor))
		)
			ancestor = path.dirname(ancestor);
		({ checkoutRoot: worktreePath } = inspectWorktreeLinkage(
			ancestor,
			storage,
		));
	}
	if (!worktreePath) return;
	const linkage = inspectWorktreeLinkage(worktreePath, storage);
	if (
		linkage.checkoutRoot !== worktreePath ||
		linkage.commonDir !== repo.commonDir ||
		linkage.verifiedParentRoot !== repo.parentRoot
	)
		return;
	const cwd = savedCwd ?? worktreePath;
	const slug = path.basename(worktreePath).replace(/-[a-f0-9]{16}$/, "");
	if (
		detach ||
		baseRef !== undefined ||
		(name !== undefined && name.toLowerCase() !== slug)
	)
		throw new Error(
			`Session ${resumeId} already has a managed worktree at ${worktreePath}. Resume without --base, --detach, or a different worktree name.`,
		);

	const entry = (await service.list({ workingDir })).find(
		(checkout) => checkout.worktreePath === worktreePath && checkout.managed,
	);
	if (!entry) return;
	try {
		await service.setPid(worktreePath, process.pid);
		return {
			worktreePath,
			cwd,
			baseSha: entry.baseSha,
			createdBranch: entry.createdBranch,
		};
	} catch (error) {
		if (
			!(error instanceof WorktreeError) ||
			error.code !== "missing_worktree_state"
		)
			throw error;
		report(
			`Worktree state is missing for ${worktreePath}. It will be preserved on exit.`,
		);
		return { worktreePath, cwd, baseSha: null, createdBranch: null };
	}
}

export async function resolveWorktreeResume(
	resumePickerIndex: number,
	args: string[],
	context: WorktreeResumeContext,
	prompt: WorktreePrompt | null,
	signal: AbortSignal,
): Promise<{ resumeId: string; args: string[] } | undefined> {
	const selected = await selectResumeSession(context, prompt, signal);
	if (!selected) return;
	const forwardedArgs = args.slice();
	const explicitResume = selected.startsWith("-")
		? [`--resume=${selected}`]
		: ["--resume", selected];
	forwardedArgs.splice(resumePickerIndex, 1, ...explicitResume);
	return { resumeId: selected, args: forwardedArgs };
}
