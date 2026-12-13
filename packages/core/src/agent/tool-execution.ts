import { isAbortLikeProviderError } from "../llm/failures";
import type { DependencyKey, ToolContext } from "../tools/context";
import { TaskComplete } from "../tools/done";
import type { Tool, ToolExecution } from "../tools/tool";
import type {
	ContentPart,
	ToolCall,
	ToolMessage,
	ToolResult,
} from "../types/llm";
import {
	type ToolPermissionDecision,
	ToolPermissionDenied,
	type ToolPermissionHook,
} from "../types/permissions";

export type ExecuteToolCallInput = {
	toolCall: ToolCall;
	tools: Tool[];
	signal?: AbortSignal;
	canExecuteTool?: ToolPermissionHook;
};

const toolResultToContent = (result: ToolResult): string | ContentPart[] => {
	if (result.type === "text") return result.text;
	if (result.type === "parts") return result.parts;
	try {
		return JSON.stringify(result.value) ?? "";
	} catch {
		return String(result.value);
	}
};

const createToolContext = (signal?: AbortSignal): ToolContext => {
	const deps: Record<string, unknown> = Object.create(null);
	const cache = new Map<string, unknown>();
	const resolve = async <T>(key: DependencyKey<T>): Promise<T> => {
		if (cache.has(key.id)) {
			return cache.get(key.id) as T;
		}
		const value = await key.create();
		cache.set(key.id, value);
		return value;
	};
	return {
		deps,
		resolve,
		signal,
		now: () => new Date(),
	};
};

const clipDisplayText = (text: string, maxChars = 240): string => {
	const normalized = text.replace(/\s+/g, " ").trim();
	const chars = Array.from(normalized);
	if (chars.length <= maxChars) return normalized;
	return `${chars.slice(0, maxChars - 3).join("")}...`;
};

const permissionDeniedResult = (
	toolCall: ToolCall,
	decision: ToolPermissionDecision,
): ToolExecution => {
	const toolName = toolCall.function.name;
	const deniedContent = decision.clarification
		? JSON.stringify({
				code: "review_user_decision_required",
				missing: decision.clarification.missing,
				message: decision.reason,
			})
		: `Permission denied${decision.reason ? `: ${decision.reason}` : ""}`;
	const display =
		decision.display ??
		({
			kind: "permission_denied",
			summary: decision.clarification
				? "Clarification required"
				: "Permission denied",
			...(decision.reason
				? { reason: clipDisplayText(decision.reason, 240) }
				: {}),
			category: decision.clarification ? "clarification_required" : "denied",
			preserve_call_summary: true,
		} as const);
	return {
		message: {
			role: "tool",
			tool_call_id: toolCall.id,
			tool_name: toolName,
			content: deniedContent,
			is_error: true,
		} satisfies ToolMessage,
		display,
		...(decision.stop_turn
			? {
					done: true,
					finalMessage:
						"Permission request was denied. Turn stopped. Please send your next input to continue.",
				}
			: {}),
	} satisfies ToolExecution;
};

const safeFormatErrorDisplay = (
	tool: Tool,
	error: unknown,
	rawArgsJson: string,
) => {
	if (!tool.formatErrorDisplay) return undefined;
	try {
		return tool.formatErrorDisplay(error, rawArgsJson);
	} catch {
		// Best-effort UI display formatting must never mask the tool error itself.
		return undefined;
	}
};

export const executeToolCall = async ({
	toolCall,
	tools,
	signal,
	canExecuteTool,
}: ExecuteToolCallInput): Promise<ToolExecution> => {
	const toolName = toolCall.function.name;
	const tool = tools.find((candidate) => candidate.name === toolName);
	if (!tool) {
		const message = `Error: Unknown tool '${toolName}'`;
		return {
			message: {
				role: "tool",
				tool_call_id: toolCall.id,
				tool_name: toolName,
				content: message,
				is_error: true,
			} satisfies ToolMessage,
			display: {
				kind: "generic",
				summary: clipDisplayText(`Unknown tool '${toolName}'`),
			},
		} satisfies ToolExecution;
	}

	let approvalWaitMs: number | undefined;
	let innerApprovalWaitMs = 0;
	let hasInnerApprovalWait = false;
	const toolContext = createToolContext(signal);
	toolContext.recordApprovalWaitMs = (durationMs: number) => {
		if (Number.isFinite(durationMs) && durationMs >= 0) {
			innerApprovalWaitMs += durationMs;
			hasInnerApprovalWait = true;
		}
	};

	if (canExecuteTool) {
		const approvalStartedAt = performance.now();
		try {
			const decision = await canExecuteTool(
				toolCall,
				toolCall.function.arguments,
				toolContext,
			);
			approvalWaitMs = Math.max(
				0,
				Math.round(performance.now() - approvalStartedAt),
			);
			if (decision.decision === "deny") {
				return {
					...permissionDeniedResult(toolCall, decision),
					approvalWaitMs,
					execDurationMs: 0,
				};
			}
		} catch (error) {
			if (signal?.aborted && isAbortLikeProviderError(error)) {
				throw error;
			}
			approvalWaitMs = Math.max(
				0,
				Math.round(performance.now() - approvalStartedAt),
			);
			const permissionError =
				error instanceof Error ? error.message : String(error);
			return {
				message: {
					role: "tool",
					tool_call_id: toolCall.id,
					tool_name: toolName,
					content: `Permission check failed: ${permissionError}`,
					is_error: true,
				} satisfies ToolMessage,
				display: {
					kind: "generic",
					summary: clipDisplayText(
						`Permission check failed: ${permissionError}`,
					),
				},
				approvalWaitMs,
				execDurationMs: 0,
			} satisfies ToolExecution;
		}
	}

	// Reset inner approval wait tracking after canExecuteTool so waits already
	// measured in approvalWaitMs above are not double-counted during executeRaw.
	innerApprovalWaitMs = 0;
	hasInnerApprovalWait = false;

	const execStartedAt = performance.now();
	try {
		const result = await tool.executeRaw(
			toolCall.function.arguments,
			toolContext,
		);
		const totalWallMs = Math.max(
			0,
			Math.round(performance.now() - execStartedAt),
		);
		const roundedInnerWait = hasInnerApprovalWait
			? Math.max(0, Math.round(innerApprovalWaitMs))
			: 0;
		if (hasInnerApprovalWait) {
			approvalWaitMs = (approvalWaitMs ?? 0) + roundedInnerWait;
		}
		const execDurationMs = hasInnerApprovalWait
			? Math.max(0, totalWallMs - roundedInnerWait)
			: totalWallMs;

		const displayContent =
			result.display_content && typeof result.display_content === "string"
				? result.display_content
				: tool.displayResult;
		return {
			message: {
				role: "tool",
				tool_call_id: toolCall.id,
				tool_name: toolName,
				content: toolResultToContent(result),
				...(displayContent ? { display_content: displayContent } : {}),
			} satisfies ToolMessage,
			...(result.display ? { display: result.display } : {}),
			...(result.display_is_error ? { displayIsError: true } : {}),
			...(approvalWaitMs !== undefined ? { approvalWaitMs } : {}),
			execDurationMs,
		} satisfies ToolExecution;
	} catch (error) {
		if (signal?.aborted && isAbortLikeProviderError(error)) {
			throw error;
		}
		const totalWallMs = Math.max(
			0,
			Math.round(performance.now() - execStartedAt),
		);
		const roundedInnerWait = hasInnerApprovalWait
			? Math.max(0, Math.round(innerApprovalWaitMs))
			: 0;
		if (hasInnerApprovalWait) {
			approvalWaitMs = (approvalWaitMs ?? 0) + roundedInnerWait;
		}
		const execDurationMs = hasInnerApprovalWait
			? Math.max(0, totalWallMs - roundedInnerWait)
			: totalWallMs;
		if (error instanceof ToolPermissionDenied)
			return {
				...permissionDeniedResult(toolCall, error.decision),
				...(approvalWaitMs !== undefined ? { approvalWaitMs } : {}),
				execDurationMs: 0,
			};
		if (error instanceof TaskComplete) {
			return {
				message: {
					role: "tool",
					tool_call_id: toolCall.id,
					tool_name: toolName,
					content: "Task complete",
				} satisfies ToolMessage,
				done: true,
				finalMessage: error.finalMessage,
				...(approvalWaitMs !== undefined ? { approvalWaitMs } : {}),
				execDurationMs,
			} satisfies ToolExecution;
		}
		const errorMessage = error instanceof Error ? error.message : String(error);
		const errorDisplay = safeFormatErrorDisplay(
			tool,
			error,
			toolCall.function.arguments,
		) ?? {
			kind: "generic" as const,
			summary: clipDisplayText(errorMessage),
		};
		return {
			message: {
				role: "tool",
				tool_call_id: toolCall.id,
				tool_name: toolName,
				content: `Error: ${errorMessage}`,
				is_error: true,
			} satisfies ToolMessage,
			display: errorDisplay,
			...(approvalWaitMs !== undefined ? { approvalWaitMs } : {}),
			execDurationMs,
		} satisfies ToolExecution;
	}
};
