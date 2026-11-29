import { group, invalid, type Sample, typed } from "./helpers";

const base = "a".repeat(40);
const worktree = {
	path: "/worktrees/project/example",
	head_sha: base,
	branch: null,
	detached: true,
	is_main: false,
	is_current: false,
	managed: true,
	active: false,
	pid: null,
	locked: false,
	prunable: false,
	dirty: false,
	base_sha: base,
	created_branch: null,
};

export const worktreeSamples: Sample[] = [
	...group("ui_to_runtime_request", "worktree.list", [
		typed("list the current repository", {}),
		{
			...invalid(
				"unexpected workspace override",
				{ cwd: "/elsewhere" },
				"typed",
			),
			lossy: true,
		},
	]),
	...group("runtime_to_ui_response", "worktree.list", [
		typed("managed and locked checkouts", {
			worktrees: [
				worktree,
				{
					...worktree,
					path: "/project/locked",
					locked: true,
					lock_reason: "In use",
				},
			],
			current_workspace_root: "/project",
			primary_root: "/project",
		}),
		invalid("fractional process id", {
			worktrees: [{ ...worktree, pid: 1.5 }],
			current_workspace_root: "/project",
		}),
	]),
	...group("ui_to_runtime_request", "worktree.create", [
		typed("create a detached checkout", {
			name: "example",
			base_ref: "main",
			detach: true,
		}),
		invalid("detach must be boolean", { detach: "true" }),
	]),
	...group("runtime_to_ui_response", "worktree.create", [
		typed("creation with setup and copying", {
			worktree,
			base_sha: base,
			copied_files: [".env.local.example"],
			skipped_files: [{ path: "existing", reason: "destination_exists" }],
			include_policy_warning: "project_include_ignored",
			setup_command: {
				status: "completed",
				command: "printf ready",
				exit_code: 0,
				output_tail: "ready",
			},
		}),
		typed("setup skipped", {
			worktree,
			base_sha: base,
			setup_command: { status: "skipped", command: "printf ready" },
		}),
		{
			...typed("interrupted setup has no exit code", {
				worktree,
				base_sha: base,
				setup_command: {
					status: "cancelled",
					command: "printf ready",
					exit_code: null,
				},
			}),
			lossy: true,
		},
		typed("setup failure has a structured reason", {
			worktree,
			base_sha: base,
			setup_command: {
				status: "failed",
				command: "printf ready",
				reason: "worktree_setup_launch_failed",
			},
		}),
		invalid("missing resolved base", { worktree }),
	]),
	...group("ui_to_runtime_request", "worktree.remove", [
		typed("remove a forced target", { target: "example", force: true }),
		invalid("missing target", { force: true }),
	]),
	...group("runtime_to_ui_response", "worktree.remove", [
		typed("remove a detached checkout", {
			removed_path: worktree.path,
			deleted_branch: null,
		}),
		invalid("missing branch result", { removed_path: worktree.path }),
	]),
	...group("ui_to_runtime_request", "worktree.prune", [
		typed("prune the current repository", {}),
		{
			...invalid("unexpected force", { force: true }, "typed"),
			lossy: true,
		},
	]),
	...group("runtime_to_ui_response", "worktree.prune", [
		typed("prune counts", {
			pruned_state_count: 2,
			cleared_pid_count: 1,
			removed_empty_containers: 0,
		}),
		invalid("fractional prune count", {
			pruned_state_count: 1.5,
			cleared_pid_count: 0,
			removed_empty_containers: 1,
		}),
	]),
];
