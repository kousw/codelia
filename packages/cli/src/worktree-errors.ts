import { WorktreeError } from "@codelia/runtime/sdk";

const labels: Partial<Record<WorktreeError["code"], string>> = {
	active_worktree: "The worktree is already in use by another process.",
	dirty_worktree:
		"Worktree has changes, commits, or no recorded base. Use --force to remove it.",
	git_unavailable: "Git is unavailable.",
	invalid_commit: "The base reference could not be resolved to a commit.",
	invalid_worktree_name:
		"Use 1–64 letters, digits, underscores, or hyphens for the worktree name. Start with a letter, digit, or underscore.",
	not_git_repo: "The current directory is outside a Git repository.",
	unmanaged_worktree: "Target is not a managed worktree in this repository.",
	worktree_include_too_large:
		"The worktree include file exceeds the size limit.",
	worktree_locked: "Worktree is locked by Git.",
	worktree_state_busy:
		"The worktree is busy. Retry after the current operation finishes.",
};

export function formatWorktreeError(error: unknown): string {
	if (error instanceof WorktreeError && error.message === error.code) {
		const words = error.code.replaceAll("_", " ");
		return labels[error.code] ?? `${words[0].toUpperCase()}${words.slice(1)}.`;
	}
	return error instanceof Error ? error.message : String(error);
}
