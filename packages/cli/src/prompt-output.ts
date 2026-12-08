import type { Writable } from "node:stream";
import type { RunMetricsNotify, TelemetrySummary } from "@codelia/protocol";
import type { RunErrorInfo, SandboxMode } from "@codelia/shared-types";
import type {
	PromptApprovalPolicy,
	PromptOutputFormat,
} from "./prompt-options";

export type PromptTerminationReason =
	| "normal"
	| "max_steps"
	| "permission_denied"
	| "budget_exceeded"
	| "schema_validation_failed";

export type PromptResultPayload = {
	schema_version: 1;
	type: "result";
	status: "completed" | "error" | "cancelled";
	is_error: boolean;
	exit_code: number;
	session_id: string | null;
	run_id: string | null;
	model?: {
		provider?: string;
		name?: string;
		reasoning?: string;
	};
	sandbox_mode: {
		requested: SandboxMode | null;
		applied: SandboxMode | null;
	};
	approval_policy: PromptApprovalPolicy;
	result: string;
	structured_output?: unknown;
	termination_reason?: PromptTerminationReason;
	duration_ms?: number;
	usage?: TelemetrySummary;
	cost_usd?: number | null;
	session_usage?: TelemetrySummary;
	error?: {
		message: string;
		info?: RunErrorInfo;
	};
};

const toSingleLine = (value: string, maxChars = 240): string => {
	const normalized = value.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxChars) return normalized;
	return `${normalized.slice(0, maxChars)}...`;
};

export const summarizeProgressEvent = (
	event: { type?: unknown } & Record<string, unknown>,
): string | null => {
	const type = typeof event.type === "string" ? event.type : "";
	switch (type) {
		case "text": {
			const content =
				typeof event.content === "string" ? toSingleLine(event.content) : "";
			return content ? `[text] ${content}` : "[text]";
		}
		case "reasoning": {
			const content =
				typeof event.content === "string" ? toSingleLine(event.content) : "";
			return content ? `[reasoning] ${content}` : "[reasoning]";
		}
		case "step_start": {
			const title =
				typeof event.title === "string" ? toSingleLine(event.title) : "";
			const stepNumber =
				typeof event.step_number === "number"
					? `#${String(event.step_number)} `
					: "";
			return `[step_start] ${stepNumber}${title || "unnamed step"}`;
		}
		case "step_complete": {
			const status =
				typeof event.status === "string" ? event.status : "unknown";
			const duration =
				typeof event.duration_ms === "number"
					? ` ${String(event.duration_ms)}ms`
					: "";
			return `[step_complete] ${status}${duration}`;
		}
		case "tool_call": {
			const tool = typeof event.tool === "string" ? event.tool : "unknown";
			return `[tool_call] ${tool}`;
		}
		case "tool_result": {
			const tool = typeof event.tool === "string" ? event.tool : "unknown";
			const isError = event.is_error === true ? "error" : "ok";
			return `[tool_result] ${tool} (${isError})`;
		}
		case "permission.preview": {
			const tool = typeof event.tool === "string" ? event.tool : "unknown";
			return `[permission.preview] ${tool}`;
		}
		case "permission.ready": {
			const tool = typeof event.tool === "string" ? event.tool : "unknown";
			return `[permission.ready] ${tool}`;
		}
		case "compaction_start":
			return "[compaction_start]";
		case "compaction_complete": {
			const compacted =
				typeof event.compacted === "boolean"
					? ` compacted=${String(event.compacted)}`
					: "";
			return `[compaction_complete]${compacted}`;
		}
		case "hidden_user_message":
			return "[hidden_user_message]";
		default:
			return type ? `[${type}]` : null;
	}
};

export type PromptOutputWriter = {
	emitInit: (payload: {
		session_id: string | null;
		run_id: string | null;
		model?: { provider?: string; name?: string; reasoning?: string };
		sandbox_mode: {
			requested: SandboxMode | null;
			applied: SandboxMode | null;
		};
		approval_policy: PromptApprovalPolicy;
	}) => void;
	emitDelta: (payload: {
		kind: "text" | "reasoning";
		delta: string;
		stream_id: string;
		index: number;
	}) => void;
	emitEvent: (
		runId: string,
		seq: number | undefined,
		event: { type?: unknown } & Record<string, unknown>,
	) => void;
	emitMetrics: (metrics: RunMetricsNotify) => void;
	emitApproval: (payload: {
		request_id: string;
		title: string;
		decision: "allow_once" | "deny";
		reason: string;
	}) => void;
	emitResult: (payload: PromptResultPayload) => void;
};

export const createPromptOutputWriter = ({
	format,
	stdout = process.stdout,
	stderr = process.stderr,
	emitProgressToStderr = false,
}: {
	format: PromptOutputFormat;
	stdout?: Writable;
	stderr?: Writable;
	emitProgressToStderr?: boolean;
}): PromptOutputWriter => {
	const writeNdjson = (record: Record<string, unknown>): void => {
		stdout.write(`${JSON.stringify(record)}\n`);
	};

	return {
		emitInit: (payload) => {
			if (format === "stream-json") {
				writeNdjson({ type: "init", ...payload });
			}
		},
		emitDelta: (payload) => {
			if (format === "stream-json") {
				writeNdjson({ type: "delta", ...payload });
			}
		},
		emitEvent: (runId, seq, event) => {
			if (format === "stream-json") {
				writeNdjson({
					type: "event",
					run_id: runId,
					...(seq !== undefined ? { seq } : {}),
					event,
				});
				return;
			}
			if (format === "text" && emitProgressToStderr && event.type !== "final") {
				const summary = summarizeProgressEvent(event);
				if (summary) {
					stderr.write(`${summary}\n`);
				}
			}
		},
		emitMetrics: (metrics) => {
			if (format === "stream-json") {
				writeNdjson({ type: "metrics", run_id: metrics.run_id, metrics });
			}
		},
		emitApproval: (payload) => {
			if (format === "stream-json") {
				writeNdjson({ type: "approval", ...payload });
			} else if (emitProgressToStderr) {
				stderr.write(
					`[approval] ${payload.decision} (${payload.reason}): ${payload.title}\n`,
				);
			}
		},
		emitResult: (payload) => {
			if (format === "json" || format === "stream-json") {
				writeNdjson(payload);
				return;
			}
			if (payload.status === "completed") {
				if (payload.result.trim().length > 0) {
					stdout.write(`${payload.result}\n`);
				}
			} else if (payload.error?.message) {
				stderr.write(`${payload.error.message}\n`);
			}
		},
	};
};
