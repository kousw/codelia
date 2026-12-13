import type { ToolCallDisplay, ToolResultDisplay } from "@codelia/shared-types";
import { stringifyContent } from "../content/stringify";
import type { Tool, ToolExecution } from "../tools/tool";
import type {
	AgentEvent,
	FinalResponseEvent,
	StepCompleteEvent,
	StepStartEvent,
	ToolCallEvent,
	ToolResultEvent,
} from "../types/events";
import type { ToolCall, ToolMessage } from "../types/llm";
import type { AgentSession } from "../types/session-store";

export type PlannedToolItem = {
	readonly toolCall: ToolCall;
	readonly stepNumber: number;
	readonly group?: string;
	readonly groupMaxParallel?: number;
};

export type ToolCommitDeps = {
	assistantTexts: readonly string[];
	session?: AgentSession;
	nowIso: () => string;
	recordOriginals: (
		session: AgentSession | undefined,
		messages: ToolMessage[],
	) => Promise<void>;
	processToolMessage: (message: ToolMessage) => Promise<ToolMessage>;
	enqueueToolResult: (message: ToolMessage) => void;
	isFatalPersistenceError: (error: unknown) => boolean;
	isAbortError: (error: unknown) => boolean;
	signal?: AbortSignal;
	throwIfAborted: (signal?: AbortSignal) => void;
};

const parseToolCallEventArgs = (rawArgs: string): Record<string, unknown> => {
	// Event args are display data and the protocol carries an object;
	// unparsable or non-object arguments (null, arrays, scalars) keep
	// the raw text instead. Execution reads the raw string itself.
	let jsonArgs: Record<string, unknown> = {
		_raw: rawArgs,
	};
	try {
		const parsed: unknown = JSON.parse(rawArgs);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			jsonArgs = parsed as Record<string, unknown>;
		}
	} catch (e: unknown) {
		if (!(e instanceof SyntaxError)) throw e;
	}
	return jsonArgs;
};

const safeFormatCallDisplay = (
	tool: Tool | undefined,
	args: Record<string, unknown>,
): ToolCallDisplay | undefined => {
	if (!tool?.formatCallDisplay) return undefined;
	try {
		return tool.formatCallDisplay(args);
	} catch {
		// Best-effort UI display formatting must never disrupt tool execution.
		return undefined;
	}
};

export const buildToolStartEvents = (
	item: PlannedToolItem,
	tools?: readonly Tool[],
): [StepStartEvent, ToolCallEvent] => {
	const { toolCall, stepNumber } = item;
	const jsonArgs = parseToolCallEventArgs(toolCall.function.arguments);
	const tool = tools?.find(
		(candidate) => candidate.name === toolCall.function.name,
	);
	const display = safeFormatCallDisplay(tool, jsonArgs);
	return [
		{
			type: "step_start",
			step_id: toolCall.id,
			title: toolCall.function.name,
			step_number: stepNumber,
		},
		{
			type: "tool_call",
			tool: toolCall.function.name,
			args: jsonArgs,
			raw_args: toolCall.function.arguments,
			tool_call_id: toolCall.id,
			...(display ? { display } : {}),
		},
	];
};

async function* persistAndEmitToolMessage(
	item: PlannedToolItem,
	message: ToolMessage,
	timing: {
		durationMs: number;
		execDurationMs?: number;
		approvalWaitMs?: number;
	},
	deps: ToolCommitDeps,
	presentation?: {
		display?: ToolResultDisplay;
		displayIsError?: boolean;
	},
): AsyncGenerator<AgentEvent, void> {
	const { toolCall } = item;
	await deps.recordOriginals(deps.session, [message]);
	const rawOutput =
		message.display_content ??
		stringifyContent(message.content, {
			mode: "display",
		});
	const processedMessage = await deps.processToolMessage(message);
	if (deps.session) {
		deps.session.append({
			type: "tool.output",
			run_id: deps.session.run_id,
			ts: deps.nowIso(),
			tool: toolCall.function.name,
			tool_call_id: toolCall.id,
			result_raw: rawOutput,
			is_error: processedMessage.is_error,
			output_ref: processedMessage.output_ref,
		});
	}
	deps.enqueueToolResult(processedMessage);

	const uiIsError =
		processedMessage.is_error === true || presentation?.displayIsError === true;
	const toolResultEvent: ToolResultEvent = {
		type: "tool_result",
		tool: toolCall.function.name,
		result:
			processedMessage.display_content ??
			stringifyContent(processedMessage.content, {
				mode: "display",
			}),
		tool_call_id: toolCall.id,
		is_error: uiIsError ? true : processedMessage.is_error,
		...(presentation?.display ? { display: presentation.display } : {}),
	};
	yield toolResultEvent;

	const stepCompleteEvent: StepCompleteEvent = {
		type: "step_complete",
		step_id: toolCall.id,
		status: message.is_error ? "error" : "completed",
		duration_ms: timing.durationMs,
		...(timing.execDurationMs !== undefined
			? { exec_duration_ms: timing.execDurationMs }
			: {}),
		...(timing.approvalWaitMs !== undefined
			? { approval_wait_ms: timing.approvalWaitMs }
			: {}),
	};
	yield stepCompleteEvent;
}

export async function* commitExecutionSuccess(
	item: PlannedToolItem,
	execution: ToolExecution,
	durationMs: number,
	deps: ToolCommitDeps,
): AsyncGenerator<AgentEvent, boolean> {
	yield* persistAndEmitToolMessage(
		item,
		execution.message,
		{
			durationMs,
			execDurationMs: execution.execDurationMs,
			approvalWaitMs: execution.approvalWaitMs,
		},
		deps,
		{
			display: execution.display,
			displayIsError: execution.displayIsError,
		},
	);
	if (execution.done) {
		deps.throwIfAborted(deps.signal);
		const finalResponseEvent: FinalResponseEvent = {
			type: "final",
			content: execution.finalMessage ?? deps.assistantTexts.join("\n").trim(),
		};
		yield finalResponseEvent;
		return true;
	}
	return false;
}

export async function* commitExecutionError(
	item: PlannedToolItem,
	error: unknown,
	durationMs: number,
	deps: ToolCommitDeps,
	doneFallback?: { finalMessage?: string },
): AsyncGenerator<AgentEvent, boolean> {
	if (deps.isFatalPersistenceError(error)) throw error;
	if (deps.isAbortError(error)) throw error;
	const { toolCall } = item;
	const errorToolMessage: ToolMessage = {
		role: "tool",
		tool_call_id: toolCall.id,
		tool_name: toolCall.function.name,
		content: `Error: ${error instanceof Error ? error.message : String(error)}`,
		is_error: true,
	};
	yield* persistAndEmitToolMessage(
		item,
		errorToolMessage,
		{ durationMs },
		deps,
	);
	if (doneFallback) {
		deps.throwIfAborted(deps.signal);
		const finalResponseEvent: FinalResponseEvent = {
			type: "final",
			content:
				doneFallback.finalMessage ?? deps.assistantTexts.join("\n").trim(),
		};
		yield finalResponseEvent;
		return true;
	}
	return false;
}
