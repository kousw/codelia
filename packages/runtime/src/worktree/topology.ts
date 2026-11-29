import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { StoragePaths } from "@codelia/core";
import {
	isCommitSha,
	resolveCommit,
	runWorktreeGit,
	WorktreeError,
} from "./git";
import { hasStandardPrimaryGitConfig } from "./git-config";
import {
	deriveRepoKey,
	disjointWorktreesDir,
	inspectWorktreeLinkage,
} from "./identity";
import type { WorktreeMetadata } from "./state";

export type WorktreeCheckout = {
	worktreePath: string;
	head: string | null;
	branch: string | null;
	bare: boolean;
	detached: boolean;
	locked: boolean;
	lockReason?: string;
	prunable: boolean;
};

export async function readWorktreeHead(
	worktreePath: string,
	worktreesDir: string,
) {
	const { stdout } = await runWorktreeGit(
		worktreePath,
		["status", "--porcelain=v2", "--branch", "--untracked-files=no", "-z"],
		[],
		[],
		{ excludedDirectories: [worktreesDir] },
	);
	const fields = stdout.split("\0");
	const sha = fields
		.find((field) => field.startsWith("# branch.oid "))
		?.slice(13);
	const branch = fields
		.find((field) => field.startsWith("# branch.head "))
		?.slice(14);
	return {
		sha: isCommitSha(sha) ? sha : null,
		branch: branch && branch !== "(detached)" ? branch : null,
	};
}

export async function readWorktrees(
	cwd: string,
	worktreesDir?: string,
): Promise<WorktreeCheckout[]> {
	const { stdout } = await runWorktreeGit(
		cwd,
		["worktree", "list", "--porcelain", "-z"],
		[],
		[],
		{ excludedDirectories: worktreesDir ? [worktreesDir] : [] },
	);
	return parseWorktreePorcelain(stdout);
}

export function parseWorktreePorcelain(
	stdout: string,
	paths: Pick<typeof path, "isAbsolute" | "normalize"> = path,
): WorktreeCheckout[] {
	return stdout
		.split("\0\0")
		.filter(Boolean)
		.map((record) => {
			const fields = new Map(
				record.split("\0").map((line) => {
					const space = line.indexOf(" ");
					return space === -1
						? [line, ""]
						: [line.slice(0, space), line.slice(space + 1)];
				}),
			);
			const worktreePath = fields.get("worktree");
			if (!worktreePath || !paths.isAbsolute(worktreePath))
				throw new WorktreeError("invalid_worktree_topology");
			const head = fields.get("HEAD");
			const lockReason = fields.get("locked");
			return {
				worktreePath: paths.normalize(worktreePath),
				head: isCommitSha(head) ? head : null,
				branch: fields.get("branch")?.replace(/^refs\/heads\//, "") ?? null,
				bare: fields.has("bare"),
				detached: fields.has("detached"),
				locked: fields.has("locked"),
				...(lockReason ? { lockReason } : {}),
				prunable: fields.has("prunable"),
			};
		});
}

export async function resolveWorktreeRepo(
	workingDir: string,
	worktreesDir?: string,
) {
	const { stdout } = await runWorktreeGit(
		workingDir,
		["rev-parse", "--path-format=absolute", "--git-common-dir"],
		[],
		[],
		{ excludedDirectories: worktreesDir ? [worktreesDir] : [] },
	);
	const commonDir = realpathSync(stdout.replace(/\r?\n$/, ""));
	const parentRoot = path.dirname(commonDir);
	return { commonDir, parentRoot, repoKey: deriveRepoKey(commonDir) };
}

export function requireStandardRepo(
	commonDir: string,
	parentRoot: string,
): void {
	if (
		commonDir !== path.join(parentRoot, ".git") ||
		!lstatSync(commonDir, { throwIfNoEntry: false })?.isDirectory() ||
		!hasStandardPrimaryGitConfig(commonDir, parentRoot)
	)
		throw new WorktreeError("unsupported_worktree_repository");
}

const inProgress = [
	"MERGE_HEAD",
	"rebase-merge",
	"rebase-apply",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"sequencer",
	"BISECT_START",
	"BISECT_LOG",
];

function hasOperationInProgress(gitDir: string): boolean {
	return inProgress.some((entry) =>
		lstatSync(path.join(gitDir, entry), { throwIfNoEntry: false }),
	);
}

async function hasCleanCheckout(
	root: string,
	gitDir: string,
	baseSha: string,
	createdBranch: string | null,
	worktreesDir?: string,
): Promise<boolean> {
	if (hasOperationInProgress(gitDir)) return false;
	const options = { excludedDirectories: worktreesDir ? [worktreesDir] : [] };
	if ((await resolveCommit(root, undefined, options)) !== baseSha) return false;
	if (
		createdBranch &&
		(await resolveCommit(root, `refs/heads/${createdBranch}`, options)) !==
			baseSha
	)
		return false;
	const { stdout: flags } = await runWorktreeGit(
		root,
		["ls-files", "-v", "-z"],
		[],
		[],
		options,
	);
	if (/(?:^|\0)[a-zS] /.test(flags)) return false;
	const { stdout: staged } = await runWorktreeGit(
		root,
		["ls-files", "--stage", "-z"],
		[],
		[],
		options,
	);
	for (const entry of staged.split("\0")) {
		if (!entry.startsWith("160000 ")) continue;
		const tab = entry.indexOf("\t");
		if (
			tab === -1 ||
			lstatSync(path.join(root, entry.slice(tab + 1), ".git"), {
				throwIfNoEntry: false,
			})
		)
			return false;
	}
	const { stdout } = await runWorktreeGit(
		root,
		[
			"-c",
			"status.showUntrackedFiles=all",
			"status",
			"--porcelain",
			"--untracked-files=all",
			"--ignore-submodules=none",
		],
		[],
		[],
		options,
	);
	// Check after status too, so an operation that started during the scan also preserves it.
	return stdout === "" && !hasOperationInProgress(gitDir);
}

export function requireWorktreesDirectory(storage: StoragePaths): string {
	const base = disjointWorktreesDir(storage);
	if (!base) throw new WorktreeError("overlapping_worktree_storage");
	return base;
}

export type CleanInput = Pick<
	WorktreeMetadata,
	"worktreePath" | "baseSha" | "createdBranch"
>;

export async function isManagedCheckoutClean(
	{ worktreePath, baseSha, createdBranch }: CleanInput,
	storage: StoragePaths,
): Promise<boolean> {
	try {
		const { gitDir, verifiedParentRoot } = inspectWorktreeLinkage(
			worktreePath,
			storage,
		);
		if (!verifiedParentRoot || !gitDir || !isCommitSha(baseSha)) return false;
		return await hasCleanCheckout(
			worktreePath,
			gitDir,
			baseSha,
			createdBranch,
			storage.worktreesDir,
		);
	} catch {
		// Preserve checkouts when linkage or Git status cannot be verified.
		return false;
	}
}

export async function deleteWorktreeBranch(
	cwd: string,
	entry: WorktreeMetadata,
	force: boolean,
	worktreesDir: string,
): Promise<string | null> {
	if (!entry.createdBranch) return null;
	const options = { excludedDirectories: [worktreesDir] };
	const ref = `refs/heads/${entry.createdBranch}`;
	const { stdout, code } = await runWorktreeGit(
		cwd,
		["rev-parse", "--verify", "--quiet", "--end-of-options", ref],
		[1],
		[],
		options,
	);
	if (code === 1) return null;
	const tip = stdout.trim();
	if (!isCommitSha(tip) || (!force && tip !== entry.baseSha))
		throw new WorktreeError("worktree_branch_changed");
	if (
		(await readWorktrees(cwd, worktreesDir)).some(
			(worktree) => worktree.branch === entry.createdBranch,
		)
	)
		throw new WorktreeError("worktree_branch_checked_out");
	// Compare-and-delete preserves a ref moved since the tip was observed.
	await runWorktreeGit(
		cwd,
		["update-ref", "--no-deref", "-d", ref, tip],
		[],
		[],
		options,
	);
	return entry.createdBranch;
}
