import type {
	ToolCallDisplay,
	ToolDisplayShellTaskItem,
	ToolDisplayTaskState,
	ToolResultDisplayShell,
	ToolResultDisplayShellList,
	ToolResultDisplayShellLogs,
} from "@codelia/shared-types";
import type { TaskRecord } from "@codelia/storage";
import {
	clipLine,
	formatByteSize,
	formatDurationMs,
	previewLines,
} from "./display-helpers";

const SHELL_PREVIEW_MAX_LINES = 12;
const SHELL_PREVIEW_MAX_BYTES = 4 * 1024;
const SHELL_LOGS_MAX_LINES = 40;
const SHELL_LOGS_MAX_BYTES = 8 * 1024;

const toDisplayTaskState = (state: TaskRecord["state"]): ToolDisplayTaskState =>
	state;

const asString = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim().length > 0
		? value.trim()
		: undefined;

const asBool = (value: unknown): boolean => value === true;

export const formatShellRunCallDisplay = (
	args: Record<string, unknown>,
): ToolCallDisplay => {
	const command = asString(args.command) ?? "";
	const clipped = clipLine(command, 200);
	const badges: string[] = [];
	if (asBool(args.detached_wait)) badges.push("detached wait");
	if (asBool(args.pty)) badges.push("pty");
	if (args.escalation === "unsandboxed") badges.push("unsandboxed");
	return {
		label: "Shell",
		...(clipped ? { summary: clipped, target: clipped } : {}),
		target_kind: "command",
		...(badges.length > 0 ? { badges } : {}),
		category: "shell",
	};
};

export const formatShellKeyCallDisplay = (
	label: string,
	args: Record<string, unknown>,
	extra?: string,
): ToolCallDisplay => {
	const key = asString(args.key);
	const summaryParts = [key, extra].filter(Boolean);
	return {
		label,
		...(summaryParts.length > 0
			? { summary: clipLine(summaryParts.join(" "), 200) }
			: {}),
		...(key
			? { target_kind: "task" as const, target: clipLine(key, 120) }
			: {}),
		category: "shell",
	};
};

export const formatShellLogsCallDisplay = (
	args: Record<string, unknown>,
): ToolCallDisplay => {
	const stream = args.stream === "stderr" ? "stderr" : "stdout";
	return formatShellKeyCallDisplay("ShellLogs", args, `(${stream})`);
};

export const formatShellListCallDisplay = (
	args: Record<string, unknown>,
): ToolCallDisplay => {
	const state = asString(args.state);
	const summary = state
		? `state=${state}`
		: asBool(args.include_terminal)
			? "all tasks"
			: "active tasks";
	return {
		label: "ShellList",
		summary,
		category: "shell",
	};
};

export const buildShellStatusDisplay = (
	task: TaskRecord,
	key: string,
	operation: ToolResultDisplayShell["operation"],
	options: {
		detachedWait?: boolean;
		stillRunning?: boolean;
		aborted?: boolean;
	} = {},
): { display: ToolResultDisplayShell; isError: boolean } => {
	const state = toDisplayTaskState(task.state);
	const summary = options.detachedWait
		? `started ${key} (${state})`
		: options.aborted
			? `wait aborted (${state})`
			: options.stillRunning
				? `still running (${key})`
				: `${key} (${state})`;
	const isError =
		operation === "cancel"
			? state === "failed"
			: state === "failed" || state === "cancelled";
	return {
		display: {
			kind: "shell",
			summary,
			operation,
			key,
			...(task.title ? { command: clipLine(task.title, 200) } : {}),
			state,
			...(options.detachedWait ? { detached_wait: true } : {}),
			...(options.stillRunning ? { still_running: true } : {}),
			...(options.aborted ? { aborted: true } : {}),
			...(task.failure_message
				? { failure_message: clipLine(task.failure_message, 200) }
				: {}),
			...(task.cancellation_reason
				? { cancellation_reason: clipLine(task.cancellation_reason, 200) }
				: {}),
		},
		isError,
	};
};

export const buildShellTerminalDisplay = (
	task: TaskRecord,
	key: string,
	operation: ToolResultDisplayShell["operation"],
	options: {
		stdout: string | null;
		stderr: string | null;
		includeStderr: boolean;
	},
): { display: ToolResultDisplayShell; isError: boolean } => {
	const state = toDisplayTaskState(task.state);
	const exitCode =
		task.result?.exit_code !== undefined && task.result?.exit_code !== null
			? Math.trunc(task.result.exit_code)
			: undefined;
	const durationMs =
		task.result?.duration_ms !== undefined && task.result?.duration_ms !== null
			? Math.max(0, Math.trunc(task.result.duration_ms))
			: undefined;
	const isError =
		state === "failed" ||
		state === "cancelled" ||
		(exitCode !== undefined && exitCode !== 0);

	const durationSuffix =
		durationMs !== undefined ? ` (${formatDurationMs(durationMs)})` : "";
	let summary: string;
	if (state === "cancelled") {
		summary = task.cancellation_reason
			? `cancelled: ${clipLine(task.cancellation_reason, 120)}${durationSuffix}`
			: `cancelled${durationSuffix}`;
	} else if (state === "failed" && exitCode === undefined) {
		summary = task.failure_message
			? `failed: ${clipLine(task.failure_message, 120)}${durationSuffix}`
			: `failed${durationSuffix}`;
	} else if (exitCode !== undefined) {
		summary = `exit ${exitCode}${durationSuffix}`;
	} else {
		summary = `${state}${durationSuffix}`;
	}

	const stdoutPreview = options.stdout
		? previewLines(
				options.stdout,
				SHELL_PREVIEW_MAX_LINES,
				SHELL_PREVIEW_MAX_BYTES,
			)
		: null;
	const stderrPreview =
		options.includeStderr && options.stderr
			? previewLines(
					options.stderr,
					SHELL_PREVIEW_MAX_LINES,
					SHELL_PREVIEW_MAX_BYTES,
				)
			: null;

	return {
		display: {
			kind: "shell",
			summary,
			operation,
			key,
			...(task.title ? { command: clipLine(task.title, 200) } : {}),
			state,
			...(exitCode !== undefined ? { exit_code: exitCode } : {}),
			...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
			...(task.failure_message
				? { failure_message: clipLine(task.failure_message, 200) }
				: {}),
			...(task.cancellation_reason
				? { cancellation_reason: clipLine(task.cancellation_reason, 200) }
				: {}),
			...(stdoutPreview?.text
				? {
						stdout_preview: stdoutPreview.text,
						...(stdoutPreview.truncated ? { stdout_truncated: true } : {}),
					}
				: {}),
			...(stderrPreview?.text
				? {
						stderr_preview: stderrPreview.text,
						...(stderrPreview.truncated ? { stderr_truncated: true } : {}),
					}
				: {}),
		},
		isError,
	};
};

export const buildShellCancelDisplay = (
	task: TaskRecord,
	key: string,
): { display: ToolResultDisplayShell; isError: boolean } => {
	const state = toDisplayTaskState(task.state);
	const summary =
		state === "cancelled" ? `cancelled ${key}` : `${key} (${state})`;
	return {
		display: {
			kind: "shell",
			summary,
			operation: "cancel",
			key,
			...(task.title ? { command: clipLine(task.title, 200) } : {}),
			state,
			...(task.failure_message
				? { failure_message: clipLine(task.failure_message, 200) }
				: {}),
			...(task.cancellation_reason
				? { cancellation_reason: clipLine(task.cancellation_reason, 200) }
				: {}),
		},
		isError: state === "failed",
	};
};

export const buildShellStdinWriteDisplay = (
	task: TaskRecord,
	key: string,
	bytesWritten: number,
	stdinClosed: boolean,
): ToolResultDisplayShell => ({
	kind: "shell",
	summary: `wrote ${formatByteSize(bytesWritten)} to ${key}${stdinClosed ? " (closed stdin)" : ""}`,
	operation: "stdin_write",
	key,
	...(task.title ? { command: clipLine(task.title, 200) } : {}),
	state: toDisplayTaskState(task.state),
});

export const buildShellLogsDisplay = (options: {
	key: string;
	stream: "stdout" | "stderr";
	source: "live" | "cached" | "retained";
	content: string;
	sourceTruncated?: boolean;
}): ToolResultDisplayShellLogs => {
	const cleanedContent = options.content
		.replace(/\r\n?/g, "\n")
		.replace(/\n+$/, "");
	const lineCount = cleanedContent ? cleanedContent.split("\n").length : 0;
	const preview = previewLines(
		options.content,
		SHELL_LOGS_MAX_LINES,
		SHELL_LOGS_MAX_BYTES,
	);
	const truncated = Boolean(options.sourceTruncated || preview.truncated);
	const summary =
		lineCount === 0
			? `${options.key} ${options.stream} (${options.source}, empty)`
			: `${options.key} ${options.stream} (${options.source}, ${lineCount} line${lineCount === 1 ? "" : "s"}${truncated ? ", truncated" : ""})`;
	return {
		kind: "shell_logs",
		summary,
		key: options.key,
		stream: options.stream,
		source: options.source,
		...(preview.text ? { content_preview: preview.text } : {}),
		...(truncated ? { truncated: true } : {}),
	};
};

export const buildShellListDisplay = (
	tasks: readonly TaskRecord[],
	getKey: (task: TaskRecord) => string,
	truncated: boolean,
): ToolResultDisplayShellList => {
	const items: ToolDisplayShellTaskItem[] = tasks.map((task) => ({
		key: getKey(task),
		state: toDisplayTaskState(task.state),
		...(task.label ? { label: clipLine(task.label, 80) } : {}),
		...(task.title ? { command: clipLine(task.title, 160) } : {}),
		...(task.failure_message
			? { failure_message: clipLine(task.failure_message, 160) }
			: {}),
		...(task.cancellation_reason
			? { cancellation_reason: clipLine(task.cancellation_reason, 160) }
			: {}),
	}));
	const runningCount = items.filter(
		(item) => item.state === "running" || item.state === "queued",
	).length;
	const summary =
		items.length === 0
			? "no shell tasks"
			: `${items.length} shell task${items.length === 1 ? "" : "s"} (${runningCount} active)`;
	return {
		kind: "shell_list",
		summary,
		running_count: runningCount,
		tasks: items,
		...(truncated ? { truncated: true } : {}),
	};
};
