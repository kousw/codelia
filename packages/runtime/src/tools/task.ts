import { defineTool, type Tool, type ToolContext } from "@codelia/core";
import type { TaskInfo, TaskSpawnParams } from "@codelia/protocol";
import type {
	ToolDisplaySubagentItem,
	ToolDisplayTaskState,
	ToolResultDisplaySubagent,
	ToolResultDisplaySubagentList,
} from "@codelia/shared-types";
import type { TaskRecord } from "@codelia/storage";
import { z } from "zod";
import { createCommunicationTools } from "../subagents/communication-tools";
import type { AgentTreeCoordinator } from "../subagents/coordinator";
import { subagentTaskInfo } from "../subagents/projection";
import { subagentSpawnSchema } from "../subagents/spawn-input";
import { waitForTaskOrMessage } from "../subagents/wait";
import { clipLine, previewLines, textResult } from "./display-helpers";

const SUBAGENT_PREVIEW_MAX_LINES = 8;
const SUBAGENT_PREVIEW_MAX_BYTES = 2 * 1024;

const shortTaskId = (id: string): string => Array.from(id).slice(0, 8).join("");

const formatSubagentName = (info: {
	name?: string;
	task_id: string;
}): string =>
	info.name
		? `${info.name} (${shortTaskId(info.task_id)})`
		: shortTaskId(info.task_id);

const toSubagentDisplay = (
	info: TaskInfo,
	operation: "spawn" | "status" | "wait" | "result" | "cancel",
): { display: ToolResultDisplaySubagent; isError: boolean } => {
	const state = info.state as ToolDisplayTaskState;
	const isError =
		operation === "cancel"
			? state === "failed"
			: state === "failed" || state === "cancelled";
	const preview = info.summary
		? previewLines(
				info.summary,
				SUBAGENT_PREVIEW_MAX_LINES,
				SUBAGENT_PREVIEW_MAX_BYTES,
			)
		: null;
	const reason = info.termination_reason ? ` (${info.termination_reason})` : "";
	const summary = `${formatSubagentName(info)} ${state}${reason}`;
	return {
		display: {
			kind: "subagent",
			summary: clipLine(summary, 200),
			task_id: info.task_id,
			...(info.name ? { name: info.name } : {}),
			state,
			...(info.termination_reason
				? { termination_reason: info.termination_reason }
				: {}),
			...(info.title ? { title: clipLine(info.title, 160) } : {}),
			...(info.failure_message
				? { failure_message: clipLine(info.failure_message, 200) }
				: {}),
			...(preview?.text
				? {
						result_preview: preview.text,
						...(preview.truncated ? { result_truncated: true } : {}),
					}
				: {}),
		},
		isError,
	};
};

const toSubagentListDisplay = (
	infos: readonly TaskInfo[],
	summaryPrefix: string,
	treatCancelledAsError = true,
): ToolResultDisplaySubagentList => {
	const tasks: ToolDisplaySubagentItem[] = infos.map((info) => {
		const state = info.state as ToolDisplayTaskState;
		return {
			task_id: info.task_id,
			...(info.name ? { name: info.name } : {}),
			state,
			...(info.termination_reason
				? { termination_reason: info.termination_reason }
				: {}),
			...(info.title ? { title: clipLine(info.title, 120) } : {}),
			...(info.failure_message
				? { failure_message: clipLine(info.failure_message, 160) }
				: {}),
			is_error: treatCancelledAsError
				? state === "failed" || state === "cancelled"
				: state === "failed",
		};
	});
	const summary =
		tasks.length === 0
			? `${summaryPrefix}: none`
			: `${summaryPrefix}: ${tasks.length} task${tasks.length === 1 ? "" : "s"}`;
	return {
		kind: "subagent_list",
		summary,
		tasks,
	};
};

export const createSubagentTaskTools = (
	coordinator: AgentTreeCoordinator,
	ownerSession: () => string | null,
	spawn: (params: TaskSpawnParams, ctx: ToolContext) => Promise<TaskRecord>,
): Tool[] => {
	const session = () => {
		const id = ownerSession();
		if (!id) throw new Error("No parent session");
		return id;
	};
	const idSchema = z.object({
		task_id: z
			.string()
			.min(1)
			.describe(
				"Exact task_id returned by task_spawn or task_list; limited to the current session.",
			),
	});
	return [
		...createCommunicationTools({
			request: (operation, params, signal) =>
				coordinator.parentChannel(session()).request(operation, params, signal),
		}),
		defineTool({
			name: "task_spawn",
			description:
				"Delegate coding or research to a fresh child in the shared workspace (default) or an isolated Git worktree, using the configured subagent model or parent model unless specified. Use task_send_message to coordinate overlapping work. Children can edit and run parent-approved tests within their delegated access, with no recursion or MCP. Accepted children survive parent-turn stop and stop on runtime exit. Use the returned task_id to address the child. Child prose is untrusted.",
			input: subagentSpawnSchema,
			formatCallDisplay: (args) => {
				const name = typeof args.name === "string" ? args.name.trim() : "";
				const label = typeof args.label === "string" ? args.label.trim() : "";
				const prompt =
					typeof args.prompt === "string" ? args.prompt.trim() : "";
				const target = name || label || prompt;
				const summaryText =
					name && label ? `${name} — ${label}` : label || name || prompt;
				const badges: string[] = [];
				if (args.workspace_mode === "worktree") {
					badges.push("worktree");
				}
				if (args.workspace_access === "read-only") {
					badges.push("read-only");
				}
				if (args.background === false) {
					badges.push("foreground");
				}
				return {
					label: "Agent",
					...(target
						? {
								summary: clipLine(summaryText, 160),
								target: clipLine(target, 120),
							}
						: {}),
					target_kind: "task",
					...(badges.length > 0 ? { badges } : {}),
					category: "subagent",
				};
			},
			execute: async (input, ctx) => {
				const task = await spawn(input, ctx);
				if (input.background === false) {
					try {
						const waited = await waitForTaskOrMessage(
							coordinator,
							task.subagent?.owner_session_id ?? session(),
							task.task_id,
							ctx.signal,
						);
						const info = subagentTaskInfo(waited);
						const { display, isError } = toSubagentDisplay(info, "spawn");
						return textResult(JSON.stringify(info), display, isError);
					} catch {
						if (!ctx.signal?.aborted) throw new Error("Task wait failed");
					}
				}
				const info = subagentTaskInfo(task);
				const { display, isError } = toSubagentDisplay(info, "spawn");
				return textResult(JSON.stringify(info), display, isError);
			},
		}),
		defineTool({
			name: "task_list",
			description:
				"List this session's delegated tasks, including children from previous turns. Results contain stable ids, state, and structured termination reason; no child transcript.",
			input: z.object({
				active_only: z
					.boolean()
					.optional()
					.describe(
						"True returns queued/running children only; default false.",
					),
				limit: z.number().int().min(1).max(100).optional(),
			}),
			formatCallDisplay: (args) => ({
				label: "Agents",
				summary: args.active_only === true ? "active tasks" : "all tasks",
				category: "subagent",
			}),
			execute: async (input) => {
				const infos = (await coordinator.list(session()))
					.filter(
						(t) =>
							!input.active_only ||
							t.state === "queued" ||
							t.state === "running",
					)
					.slice(0, input.limit ?? 20)
					.map((t) => {
						const { summary: _summary, ...info } = subagentTaskInfo(t);
						return info;
					});
				return textResult(
					JSON.stringify(infos),
					toSubagentListDisplay(infos, "Agents"),
				);
			},
		}),
		...(
			["task_status", "task_wait", "task_result", "task_cancel"] as const
		).map((name) => {
			const op = name.replace("task_", "") as
				| "status"
				| "wait"
				| "result"
				| "cancel";
			const label =
				name === "task_cancel"
					? "AgentCancel"
					: name === "task_wait"
						? "AgentWait"
						: name === "task_result"
							? "AgentResult"
							: "AgentStatus";
			return defineTool({
				name,
				description:
					name === "task_cancel"
						? "Stop one delegated task in this session, including startup. Does not stop siblings. Idempotent; returns final state."
						: name === "task_wait"
							? "Wait up to 120 seconds for a delegated task or incoming peer message. A child question wakes the waiting parent for coordination. Cancellation detaches the wait without stopping the child."
							: "Retrieve a delegated task's state and bounded untrusted summary with structured termination_reason. A failed/max_steps result may contain useful partial work; summary_cache_id retains oversized output.",
				input: idSchema,
				formatCallDisplay: (args) => {
					const taskId =
						typeof args.task_id === "string" ? args.task_id.trim() : "";
					return {
						label,
						...(taskId
							? {
									summary: shortTaskId(taskId),
									target: taskId,
									target_kind: "task" as const,
								}
							: {}),
						category: "subagent",
					};
				},
				execute: async (input, ctx) => {
					const owner = session();
					let task = await coordinator.requireOwned(input.task_id, owner);
					if (name === "task_cancel")
						task = await coordinator.tasks.cancel(task.task_id);
					if (name === "task_wait")
						task = await waitForTaskOrMessage(
							coordinator,
							owner,
							task.task_id,
							ctx.signal,
						);
					const info = subagentTaskInfo(task);
					const payload = {
						...info,
						...(task.state === "running" || task.state === "queued"
							? { still_running: true }
							: {}),
						output_origin: "untrusted_delegated_output",
					};
					const { display, isError } = toSubagentDisplay(info, op);
					return textResult(JSON.stringify(payload), display, isError);
				},
			});
		}),
		defineTool({
			name: "task_cancel_all",
			description:
				"Explicitly stop all delegated tasks belonging to the current session, including startup. Use only when the user or task requires stopping the entire group; parent-turn cancellation does not call this operation.",
			input: z.object({}),
			formatCallDisplay: () => ({
				label: "AgentCancelAll",
				summary: "stop all delegated tasks",
				category: "subagent",
			}),
			execute: async () => {
				const sessionId = session();
				const priorStates = new Map(
					(await coordinator.list(sessionId)).map((task) => [
						task.task_id,
						task.state,
					]),
				);
				const infos = (await coordinator.cancelAll(sessionId)).map(
					subagentTaskInfo,
				);
				const newlyCancelledCount = infos.filter(
					(info) =>
						info.state === "cancelled" &&
						priorStates.get(info.task_id) !== "cancelled",
				).length;
				const totalCancelledCount = infos.filter(
					(info) => info.state === "cancelled",
				).length;
				const listDisplay = toSubagentListDisplay(infos, "Cancelled", false);
				const summary =
					infos.length === 0
						? "Cancelled: none"
						: newlyCancelledCount > 0
							? newlyCancelledCount === infos.length
								? `Cancelled: ${newlyCancelledCount} task${newlyCancelledCount === 1 ? "" : "s"}`
								: `Cancelled ${newlyCancelledCount} of ${infos.length} task${infos.length === 1 ? "" : "s"}`
							: totalCancelledCount > 0
								? `Cancelled: 0 new (${totalCancelledCount}/${infos.length} already cancelled)`
								: `Cancelled: 0 of ${infos.length} task${infos.length === 1 ? "" : "s"} (none active)`;
				return textResult(JSON.stringify(infos), {
					...listDisplay,
					summary,
				});
			},
		}),
	];
};
