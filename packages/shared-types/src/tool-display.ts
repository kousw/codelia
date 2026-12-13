import { z } from "zod";
import { tagged, wireInt } from "./wire";

export const ToolCallTargetKindSchema = z
	.enum([
		"command",
		"file",
		"url",
		"query",
		"task",
		"mcp",
		"skill",
		"artifact",
		"other",
	])
	.meta({ id: "ToolCallTargetKind" });
export type ToolCallTargetKind = z.infer<typeof ToolCallTargetKindSchema>;

export const ToolCallCategorySchema = z
	.enum([
		"read",
		"write",
		"shell",
		"todo",
		"subagent",
		"web",
		"mcp",
		"skill",
		"image",
		"other",
	])
	.meta({ id: "ToolCallCategory" });
export type ToolCallCategory = z.infer<typeof ToolCallCategorySchema>;

export const ToolCallDisplaySchema = z
	.object({
		/** Human-readable tool label without trailing colon (e.g. "Shell", "Read", "TODO"). */
		label: z.string(),
		/** Compact single-line call detail. */
		summary: z.string().optional(),
		/** Semantic target kind for client icon/monospace styling. */
		target_kind: ToolCallTargetKindSchema.optional(),
		/** Primary target value (command, path, sanitized URL, query, task key, server/tool). */
		target: z.string().optional(),
		/** Optional secondary qualifier chips (e.g. ["detached wait"], ["preview"]). */
		badges: z.array(z.string()).optional(),
		/** Visual grouping hint (e.g. consecutive "read" calls share compact spacing). */
		category: ToolCallCategorySchema.optional(),
		/** When true, clients omit the call line from the transcript (e.g. `done`). */
		silent: z.boolean().optional(),
	})
	.meta({ id: "ToolCallDisplay" });
export type ToolCallDisplay = z.infer<typeof ToolCallDisplaySchema>;

export const ToolDisplayTaskStateSchema = z
	.enum(["queued", "running", "completed", "failed", "cancelled"])
	.meta({ id: "ToolDisplayTaskState" });
export type ToolDisplayTaskState = z.infer<typeof ToolDisplayTaskStateSchema>;

export const ToolResultDisplayShellSchema = z
	.object({
		kind: z.literal("shell"),
		summary: z.string(),
		operation: z.enum([
			"run",
			"status",
			"wait",
			"result",
			"cancel",
			"stdin_write",
		]),
		key: z.string().optional(),
		command: z.string().optional(),
		state: ToolDisplayTaskStateSchema.optional(),
		exit_code: wireInt().optional(),
		duration_ms: wireInt().optional(),
		detached_wait: z.boolean().optional(),
		still_running: z.boolean().optional(),
		aborted: z.boolean().optional(),
		failure_message: z.string().optional(),
		cancellation_reason: z.string().optional(),
		stdout_preview: z.string().optional(),
		stderr_preview: z.string().optional(),
		stdout_truncated: z.boolean().optional(),
		stderr_truncated: z.boolean().optional(),
	})
	.meta({ id: "ToolResultDisplayShell" });
export type ToolResultDisplayShell = z.infer<
	typeof ToolResultDisplayShellSchema
>;

export const ToolResultDisplayShellLogsSchema = z
	.object({
		kind: z.literal("shell_logs"),
		summary: z.string(),
		key: z.string().optional(),
		stream: z.enum(["stdout", "stderr"]),
		source: z.enum(["live", "cached", "retained"]),
		content_preview: z.string().optional(),
		truncated: z.boolean().optional(),
	})
	.meta({ id: "ToolResultDisplayShellLogs" });
export type ToolResultDisplayShellLogs = z.infer<
	typeof ToolResultDisplayShellLogsSchema
>;

export const ToolDisplayShellTaskItemSchema = z
	.object({
		key: z.string(),
		state: ToolDisplayTaskStateSchema,
		label: z.string().optional(),
		command: z.string().optional(),
		failure_message: z.string().optional(),
		cancellation_reason: z.string().optional(),
	})
	.meta({ id: "ToolDisplayShellTaskItem" });
export type ToolDisplayShellTaskItem = z.infer<
	typeof ToolDisplayShellTaskItemSchema
>;

export const ToolResultDisplayShellListSchema = z
	.object({
		kind: z.literal("shell_list"),
		summary: z.string(),
		running_count: wireInt(),
		tasks: z.array(ToolDisplayShellTaskItemSchema),
		truncated: z.boolean().optional(),
	})
	.meta({ id: "ToolResultDisplayShellList" });
export type ToolResultDisplayShellList = z.infer<
	typeof ToolResultDisplayShellListSchema
>;

export const ToolResultDisplayPermissionDeniedSchema = z
	.object({
		kind: z.literal("permission_denied"),
		summary: z.string(),
		reason: z.string().optional(),
		category: z.enum(["denied", "review_held", "clarification_required"]),
		/** When true, keep the original tool_call summary line and attach denial details below. */
		preserve_call_summary: z.boolean().optional(),
	})
	.meta({ id: "ToolResultDisplayPermissionDenied" });
export type ToolResultDisplayPermissionDenied = z.infer<
	typeof ToolResultDisplayPermissionDeniedSchema
>;

export const ToolDisplayPatchFileSchema = z
	.object({
		action: z.enum(["add", "delete", "update", "move"]),
		file_path: z.string(),
		move_to: z.string().optional(),
	})
	.meta({ id: "ToolDisplayPatchFile" });
export type ToolDisplayPatchFile = z.infer<typeof ToolDisplayPatchFileSchema>;

export const ToolResultDisplayDiffSchema = z
	.object({
		kind: z.literal("diff"),
		summary: z.string(),
		file_path: z.string().optional(),
		language: z.string().optional(),
		diff: z.string().optional(),
		truncated: z.boolean().optional(),
		dry_run: z.boolean().optional(),
		files: z.array(ToolDisplayPatchFileSchema).optional(),
	})
	.meta({ id: "ToolResultDisplayDiff" });
export type ToolResultDisplayDiff = z.infer<typeof ToolResultDisplayDiffSchema>;

export const ToolDisplayTodoStatusSchema = z
	.enum(["pending", "in_progress", "completed"])
	.meta({ id: "ToolDisplayTodoStatus" });
export type ToolDisplayTodoStatus = z.infer<typeof ToolDisplayTodoStatusSchema>;

export const ToolDisplayTodoItemSchema = z
	.object({
		id: z.string(),
		content: z.string(),
		active_form: z.string().optional(),
		status: ToolDisplayTodoStatusSchema,
		priority: wireInt(),
	})
	.meta({ id: "ToolDisplayTodoItem" });
export type ToolDisplayTodoItem = z.infer<typeof ToolDisplayTodoItemSchema>;

export const ToolDisplayTodoStatsSchema = z
	.object({
		pending: wireInt(),
		in_progress: wireInt(),
		completed: wireInt(),
	})
	.meta({ id: "ToolDisplayTodoStats" });
export type ToolDisplayTodoStats = z.infer<typeof ToolDisplayTodoStatsSchema>;

export const ToolResultDisplayTodoSchema = z
	.object({
		kind: z.literal("todo"),
		summary: z.string(),
		operation: z.enum(["read", "new", "append", "patch", "clear"]),
		items: z.array(ToolDisplayTodoItemSchema).optional(),
		stats: ToolDisplayTodoStatsSchema.optional(),
		next_id: z.string().optional(),
		warning: z.string().optional(),
		error_detail: z.string().optional(),
	})
	.meta({ id: "ToolResultDisplayTodo" });
export type ToolResultDisplayTodo = z.infer<typeof ToolResultDisplayTodoSchema>;

export const ToolResultDisplaySubagentSchema = z
	.object({
		kind: z.literal("subagent"),
		summary: z.string(),
		task_id: z.string(),
		name: z.string().optional(),
		state: ToolDisplayTaskStateSchema,
		termination_reason: z.string().optional(),
		title: z.string().optional(),
		failure_message: z.string().optional(),
		result_preview: z.string().optional(),
		result_truncated: z.boolean().optional(),
	})
	.meta({ id: "ToolResultDisplaySubagent" });
export type ToolResultDisplaySubagent = z.infer<
	typeof ToolResultDisplaySubagentSchema
>;

export const ToolDisplaySubagentItemSchema = z
	.object({
		task_id: z.string(),
		name: z.string().optional(),
		state: ToolDisplayTaskStateSchema,
		termination_reason: z.string().optional(),
		title: z.string().optional(),
		failure_message: z.string().optional(),
		is_error: z.boolean(),
	})
	.meta({ id: "ToolDisplaySubagentItem" });
export type ToolDisplaySubagentItem = z.infer<
	typeof ToolDisplaySubagentItemSchema
>;

export const ToolResultDisplaySubagentListSchema = z
	.object({
		kind: z.literal("subagent_list"),
		summary: z.string(),
		tasks: z.array(ToolDisplaySubagentItemSchema),
	})
	.meta({ id: "ToolResultDisplaySubagentList" });
export type ToolResultDisplaySubagentList = z.infer<
	typeof ToolResultDisplaySubagentListSchema
>;

export const ToolDisplaySubagentMessageSchema = z
	.object({
		message_id: z.string(),
		sender: z.string(),
		sender_name: z.string().optional(),
		recipient: z.string(),
		recipient_name: z.string().optional(),
		content_preview: z.string(),
		truncated: z.boolean().optional(),
	})
	.meta({ id: "ToolDisplaySubagentMessage" });
export type ToolDisplaySubagentMessage = z.infer<
	typeof ToolDisplaySubagentMessageSchema
>;

export const ToolResultDisplaySubagentMessagesSchema = z
	.object({
		kind: z.literal("subagent_messages"),
		summary: z.string(),
		direction: z.enum(["sent", "received"]),
		messages: z.array(ToolDisplaySubagentMessageSchema),
	})
	.meta({ id: "ToolResultDisplaySubagentMessages" });
export type ToolResultDisplaySubagentMessages = z.infer<
	typeof ToolResultDisplaySubagentMessagesSchema
>;

export const ToolResultDisplayWebSearchSchema = z
	.object({
		kind: z.literal("web_search"),
		summary: z.string(),
		search_kind: z.enum(["web", "x"]),
		queries: z.array(z.string()),
		sources_count: wireInt().optional(),
		backend: z.string().optional(),
		status: z.string().optional(),
	})
	.meta({ id: "ToolResultDisplayWebSearch" });
export type ToolResultDisplayWebSearch = z.infer<
	typeof ToolResultDisplayWebSearchSchema
>;

export const ToolResultDisplayWebfetchSchema = z
	.object({
		kind: z.literal("webfetch"),
		summary: z.string(),
		url: z.string(),
		status: wireInt().optional(),
		byte_size: wireInt().optional(),
		duration_ms: wireInt().optional(),
		truncated: z.boolean().optional(),
		title: z.string().optional(),
	})
	.meta({ id: "ToolResultDisplayWebfetch" });
export type ToolResultDisplayWebfetch = z.infer<
	typeof ToolResultDisplayWebfetchSchema
>;

export const ToolDisplayAgentsFileSchema = z
	.object({
		path: z.string(),
		reason: z.string(),
	})
	.meta({ id: "ToolDisplayAgentsFile" });
export type ToolDisplayAgentsFile = z.infer<typeof ToolDisplayAgentsFileSchema>;

export const ToolResultDisplayAgentsResolveSchema = z
	.object({
		kind: z.literal("agents_resolve"),
		summary: z.string(),
		target_path: z.string().optional(),
		count: wireInt(),
		files: z.array(ToolDisplayAgentsFileSchema),
		error_message: z.string().optional(),
	})
	.meta({ id: "ToolResultDisplayAgentsResolve" });
export type ToolResultDisplayAgentsResolve = z.infer<
	typeof ToolResultDisplayAgentsResolveSchema
>;

export const ToolResultDisplayGenericSchema = z
	.object({
		kind: z.literal("generic"),
		summary: z.string(),
		detail_lines: z.array(z.string()).optional(),
		truncated: z.boolean().optional(),
		silent: z.boolean().optional(),
	})
	.meta({ id: "ToolResultDisplayGeneric" });
export type ToolResultDisplayGeneric = z.infer<
	typeof ToolResultDisplayGenericSchema
>;

export const ToolResultDisplaySchema = tagged(
	"kind",
	[
		ToolResultDisplayShellSchema,
		ToolResultDisplayShellLogsSchema,
		ToolResultDisplayShellListSchema,
		ToolResultDisplayPermissionDeniedSchema,
		ToolResultDisplayDiffSchema,
		ToolResultDisplayTodoSchema,
		ToolResultDisplaySubagentSchema,
		ToolResultDisplaySubagentListSchema,
		ToolResultDisplaySubagentMessagesSchema,
		ToolResultDisplayWebSearchSchema,
		ToolResultDisplayWebfetchSchema,
		ToolResultDisplayAgentsResolveSchema,
		ToolResultDisplayGenericSchema,
	],
	{
		id: "ToolResultDisplay",
		description:
			"Structured UI presentation payload for a tool_result event. Absent on legacy history logs.",
	},
);
export type ToolResultDisplay = z.infer<typeof ToolResultDisplaySchema>;
