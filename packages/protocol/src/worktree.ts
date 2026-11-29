import { nullish, wireInt } from "@codelia/shared-types";
import { z } from "zod";

export const WorktreeErrorDataSchema = z
	.object({
		reason: z.enum([
			"active_worktree",
			"ambiguous_worktree_target",
			"dirty_worktree",
			"git_callback_config",
			"git_failed",
			"git_unavailable",
			"invalid_commit",
			"invalid_worktree_name",
			"invalid_worktree_pid",
			"invalid_worktree_state",
			"invalid_worktree_topology",
			"missing_worktree_state",
			"nested_worktree_storage",
			"not_git_repo",
			"overlapping_worktree_storage",
			"runtime_busy",
			"unmanaged_worktree",
			"unsafe_worktree_container",
			"unsafe_worktree_state",
			"unsupported_worktree_repository",
			"unverified_created_worktree",
			"worktree_branch_changed",
			"worktree_branch_checked_out",
			"worktree_branch_conflict",
			"worktree_config_unavailable",
			"worktree_include_path_changed",
			"worktree_include_too_large",
			"worktree_locked",
			"worktree_management_unavailable",
			"worktree_operation_failed",
			"worktree_setup_checkout_changed",
			"worktree_setup_host_escalation_disallowed",
			"worktree_setup_launch_failed",
			"worktree_setup_policy_changed",
			"worktree_setup_sandbox_unavailable",
			"worktree_state_busy",
			"workspace_unavailable",
		]),
		matching_targets: z.array(z.string()).optional(),
	})
	.meta({ id: "WorktreeErrorData" });
export type WorktreeErrorData = z.infer<typeof WorktreeErrorDataSchema>;

export const WorktreeEntrySchema = z
	.object({
		path: z.string(),
		head_sha: z.string().nullable(),
		branch: z.string().nullable(),
		detached: z.boolean(),
		is_main: z.boolean(),
		is_current: z.boolean(),
		managed: z.boolean(),
		active: z.boolean(),
		pid: wireInt().nullable(),
		locked: z.boolean(),
		lock_reason: z.string().optional(),
		prunable: z.boolean(),
		dirty: z.boolean().nullable(),
		base_sha: z.string().nullable(),
		created_branch: z.string().nullable(),
	})
	.meta({ id: "WorktreeEntry" });
export type WorktreeEntry = z.infer<typeof WorktreeEntrySchema>;

export const WorktreeListParamsSchema = z
	.strictObject({})
	.meta({ id: "WorktreeListParams" });
export type WorktreeListParams = z.infer<typeof WorktreeListParamsSchema>;

export const WorktreeListResultSchema = z
	.object({
		worktrees: z.array(WorktreeEntrySchema),
		current_workspace_root: z.string(),
		primary_root: z.string().optional(),
	})
	.meta({ id: "WorktreeListResult" });
export type WorktreeListResult = z.infer<typeof WorktreeListResultSchema>;

export const WorktreeCreateParamsSchema = z
	.strictObject({
		name: z.string().optional(),
		base_ref: z.string().optional(),
		detach: z.boolean().optional(),
	})
	.meta({ id: "WorktreeCreateParams" });
export type WorktreeCreateParams = z.infer<typeof WorktreeCreateParamsSchema>;

export const WorktreeCreateResultSchema = z
	.object({
		worktree: WorktreeEntrySchema,
		base_sha: z.string(),
		copied_files: z.array(z.string()).optional(),
		skipped_files: z
			.array(z.object({ path: z.string(), reason: z.string() }))
			.optional(),
		include_policy_warning: z
			.enum(["project_include_ignored", "global_include_untrusted"])
			.optional(),
		setup_command: z
			.object({
				status: z.enum(["skipped", "completed", "failed", "cancelled"]),
				command: z.string(),
				exit_code: nullish(wireInt()),
				reason: WorktreeErrorDataSchema.shape.reason.optional(),
				output_tail: z.string().optional(),
			})
			.optional(),
	})
	.meta({ id: "WorktreeCreateResult" });
export type WorktreeCreateResult = z.infer<typeof WorktreeCreateResultSchema>;

export const WorktreeRemoveParamsSchema = z
	.strictObject({ target: z.string(), force: z.boolean().optional() })
	.meta({ id: "WorktreeRemoveParams" });
export type WorktreeRemoveParams = z.infer<typeof WorktreeRemoveParamsSchema>;

export const WorktreeRemoveResultSchema = z
	.object({
		removed_path: z.string(),
		deleted_branch: z.string().nullable(),
	})
	.meta({ id: "WorktreeRemoveResult" });
export type WorktreeRemoveResult = z.infer<typeof WorktreeRemoveResultSchema>;

export const WorktreePruneParamsSchema = z
	.strictObject({})
	.meta({ id: "WorktreePruneParams" });
export type WorktreePruneParams = z.infer<typeof WorktreePruneParamsSchema>;

export const WorktreePruneResultSchema = z
	.object({
		pruned_state_count: wireInt(),
		cleared_pid_count: wireInt(),
		removed_empty_containers: wireInt(),
	})
	.meta({ id: "WorktreePruneResult" });
export type WorktreePruneResult = z.infer<typeof WorktreePruneResultSchema>;
