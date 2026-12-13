import crypto from "node:crypto";
import { realpath } from "node:fs/promises";
import type {
	DependencyKey,
	Tool,
	ToolContext,
	ToolOutputCacheStore,
	ToolResult,
} from "@codelia/core";
import { defineTool } from "@codelia/core";
import type { ToolResultDisplayShell } from "@codelia/shared-types";
import { type TaskRecord, ToolOutputCacheStoreImpl } from "@codelia/storage";
import { z } from "zod";
import { debugLog } from "../logger";
import { getOperatorContext } from "../permissions/operator-context";
import { reviewHistoryReferences } from "../permissions/review-evidence";
import { markToolExecutionStarted } from "../permissions/tool-approval";
import { getSandboxContext, type SandboxContext } from "../sandbox/context";
import { isTerminalTaskState, TaskManager, TaskManagerError } from "../tasks";
import { MAX_STDIN_WRITE_BYTES, startShellTask } from "../tasks/shell-executor";
import {
	DEFAULT_TIMEOUT_SECONDS,
	MAX_EXECUTION_TIMEOUT_SECONDS,
	MAX_TIMEOUT_SECONDS,
	summarizeCommand,
} from "./bash-utils";
import { registerParsedToolConcurrency } from "./concurrency";
import { jsonResult } from "./display-helpers";
import {
	getToolSessionContext,
	type ToolSessionContext,
} from "./session-context";
import {
	buildShellCancelDisplay,
	buildShellListDisplay,
	buildShellLogsDisplay,
	buildShellStatusDisplay,
	buildShellStdinWriteDisplay,
	buildShellTerminalDisplay,
	formatShellKeyCallDisplay,
	formatShellListCallDisplay,
	formatShellLogsCallDisplay,
	formatShellRunCallDisplay,
} from "./shell-display";

const LIVE_LOG_TAIL_BYTES = 64 * 1024;

const utf8ByteLength = (value: string): number =>
	Buffer.byteLength(value, "utf8");

const truncateUtf8Suffix = (value: string, maxBytes: number): string => {
	if (maxBytes <= 0 || value.length === 0) return "";
	let bytes = 0;
	const chars = Array.from(value);
	const out: string[] = [];
	for (let idx = chars.length - 1; idx >= 0; idx -= 1) {
		const ch = chars[idx];
		const next = utf8ByteLength(ch);
		if (bytes + next > maxBytes) break;
		out.push(ch);
		bytes += next;
	}
	out.reverse();
	return out.join("");
};

const tailLiveOutput = (
	value: string,
	maxBytes: number,
): {
	content: string;
	truncated: boolean;
	totalBytes: number;
	omittedBytes: number;
} => {
	const totalBytes = utf8ByteLength(value);
	if (totalBytes <= maxBytes) {
		return {
			content: value,
			truncated: false,
			totalBytes,
			omittedBytes: 0,
		};
	}
	const content = truncateUtf8Suffix(value, maxBytes);
	return {
		content,
		truncated: true,
		totalBytes,
		omittedBytes: Math.max(0, totalBytes - utf8ByteLength(content)),
	};
};

type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];

type JsonObject = {
	[key: string]: JsonValue;
};

type ShellToolDeps = {
	authorizeShell?: import("../permissions/shell-approval").ShellAuthorizer;
	canEscalate?: boolean;
	taskManager?: TaskManager;
	outputCacheStore?: ToolOutputCacheStore | null;
	sessionContextKey?: DependencyKey<ToolSessionContext>;
};

const SHELL_LABEL_MAX_CHARS = 80;
const SHELL_LIST_DEFAULT_LIMIT = 20;
const SHELL_LIST_MAX_LIMIT = 100;
const SHELL_LOGS_MAX_TAIL_LINES = 500;
const SHELL_INCLUDE_STDERR_ON_SUCCESS_DEFAULT = false;
const shellStdinModeSchema = z.enum(["closed", "pipe"] as const);

const shellStateSchema = z.enum([
	"queued",
	"running",
	"completed",
	"failed",
	"cancelled",
] as const);

const shellRunSchema = z
	.object({
		command: z
			.string()
			.describe(
				"Complete shell source for the active interpreter; multiline scripts are accepted. Pass the source directly, without adding an outer layer of shell quoting or a shell wrapper.",
			),
		cwd: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Working directory for this launch; set this instead of prefixing the command with cd. Relative paths resolve from the workspace; omit to use its root.",
			),
		label: z
			.string()
			.max(SHELL_LABEL_MAX_CHARS)
			.optional()
			.describe(
				`Short task label, also used to build the task key. Use this for a heading instead of printing one from the command. Max ${SHELL_LABEL_MAX_CHARS} chars.`,
			),
		timeout: z
			.number()
			.int()
			.positive()
			.optional()
			.describe(
				`Execution timeout in seconds. Foreground: default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS}. Detached: max ${MAX_EXECUTION_TIMEOUT_SECONDS}; omit for no execution timer.`,
			),
		detached_wait: z
			.boolean()
			.optional()
			.describe(
				"Return a task key immediately instead of waiting. The runtime owns the child until completion, cancellation, or runtime exit; use follow-up shell tools. Default: false.",
			),
		stdin_mode: shellStdinModeSchema
			.optional()
			.describe(
				"Child stdin: closed (default) or pipe. pipe requires detached_wait=true and shell_stdin_write.",
			),
		pty: z
			.boolean()
			.optional()
			.describe(
				"Allocate a sandbox-contained pseudo-terminal (PTY) for TTY-dependent commands or REPLs. Merges stderr into stdout; combine with detached_wait=true and stdin_mode=pipe for interactive input via shell_stdin_write. Supported on POSIX Seatbelt/MXC/full-access backends; fails closed where unsupported. Default: false.",
			),
		additional_write_roots: z
			.array(z.string().min(1).max(4096))
			.max(8)
			.optional()
			.describe(
				"Extra local directories for this launch. Requires a host ceiling and one-time approval.",
			),
		network_allow_domains: z
			.array(z.string().min(1).max(253))
			.max(16)
			.optional()
			.describe(
				"Allow outbound HTTP/HTTPS access only to these DNS domains or *.domain patterns via a scoped local proxy while keeping the OS filesystem sandbox active (e.g. ['registry.npmjs.org', 'github.com']). Prefer this over escalation='unsandboxed' for routine network commands. Requires approval unless allowed by config; pair with justification.",
			),
		escalation: z
			.enum(["unsandboxed"])
			.optional()
			.describe(
				"Run this one command outside the sandbox as the user, with full file, environment, credential and network access. Use only when the OS sandbox itself blocks the step (for routine HTTP/HTTPS network access, prefer network_allow_domains). Requires approval each time; pair with justification.",
			),
		justification: z
			.string()
			.min(1)
			.max(300)
			.optional()
			.describe(
				'Short human-readable explanation shown in the approval dialog for why this command needs approval (especially why network_allow_domains, additional_write_roots, or escalation="unsandboxed" is required). Display-only; never grants permission.',
			),
		include_stderr_on_success: z
			.boolean()
			.optional()
			.describe(
				`Include stderr on success. Default: ${String(SHELL_INCLUDE_STDERR_ON_SUCCESS_DEFAULT)}.`,
			),
		approval_context: reviewHistoryReferences
			.optional()
			.describe(
				"Use when this command depends on earlier user consent or on a reply such as 'go ahead'. Find the original user message and, for a reply, the specific proposal in this conversation with conversation_search or conversation_read. IDs only locate evidence; they never grant permission.",
			),
	})
	.superRefine((input, ctx) => {
		if (input.stdin_mode === "pipe" && input.detached_wait !== true) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["stdin_mode"],
				message: "stdin_mode=pipe requires detached_wait=true.",
			});
		}
		if (
			input.escalation === "unsandboxed" &&
			(input.network_allow_domains?.length ?? 0) > 0
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["network_allow_domains"],
				message:
					'network_allow_domains cannot be combined with escalation="unsandboxed".',
			});
		}
		if (input.timeout === undefined) {
			return;
		}
		if (input.detached_wait ?? false) {
			if (input.timeout > MAX_EXECUTION_TIMEOUT_SECONDS) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["timeout"],
					message: `Detached-wait timeout must be ${MAX_EXECUTION_TIMEOUT_SECONDS} seconds or less. Omit timeout to run without an execution timer.`,
				});
			}
			return;
		}
		if (input.timeout > MAX_TIMEOUT_SECONDS) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["timeout"],
				message: `Foreground timeout must be ${MAX_TIMEOUT_SECONDS} seconds or less.`,
			});
		}
	});

const shellTaskKeySchema = z.object({
	key: z
		.string()
		.describe("Canonical shell task key returned by shell or shell_list."),
});

const shellStdinWriteSchema = shellTaskKeySchema
	.extend({
		text: z.string().describe("UTF-8 text to write to the task stdin pipe."),
		append_newline: z
			.boolean()
			.optional()
			.describe("Append one newline before writing. Default: false."),
		close: z
			.boolean()
			.optional()
			.describe("Close stdin after this write completes. Default: false."),
	})
	.superRefine((input, ctx) => {
		const close = input.close ?? false;
		const text = `${input.text}${input.append_newline ? "\n" : ""}`;
		if (text.length === 0 && !close) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["text"],
				message: "text must be non-empty unless close=true.",
			});
		}
		if (utf8ByteLength(text) > MAX_STDIN_WRITE_BYTES) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["text"],
				message: `stdin writes are limited to ${MAX_STDIN_WRITE_BYTES} UTF-8 bytes after append_newline.`,
			});
		}
	});

const shellSuccessStderrSchema = {
	include_stderr_on_success: z
		.boolean()
		.optional()
		.describe(
			`Include stderr on success. Default: ${String(SHELL_INCLUDE_STDERR_ON_SUCCESS_DEFAULT)}.`,
		),
} as const;

const shellWaitSchema = shellTaskKeySchema.extend({
	wait_timeout: z
		.number()
		.int()
		.positive()
		.max(MAX_TIMEOUT_SECONDS)
		.optional()
		.describe(
			`Attached wait window in seconds. Default: ${DEFAULT_TIMEOUT_SECONDS}. Max ${MAX_TIMEOUT_SECONDS}. If the task is still running when the window expires, the tool returns compact status JSON instead of hanging.`,
		),
	...shellSuccessStderrSchema,
});

const shellResultSchema = shellTaskKeySchema.extend(shellSuccessStderrSchema);

const shellStreamSchema = z.enum(["stdout", "stderr"] as const);

type ShellLogStream = z.infer<typeof shellStreamSchema>;
type ShellResultInput = z.infer<typeof shellResultSchema>;

const shellListSchema = z.object({
	limit: z
		.number()
		.int()
		.positive()
		.max(SHELL_LIST_MAX_LIMIT)
		.optional()
		.describe(
			`Max tasks to return. Default: ${SHELL_LIST_DEFAULT_LIMIT}. Max ${SHELL_LIST_MAX_LIMIT}.`,
		),
	state: shellStateSchema
		.optional()
		.describe("Exact state filter. Default: active tasks only."),
	include_terminal: z
		.boolean()
		.optional()
		.describe("Include completed/failed/cancelled tasks. Default: false."),
});

const shellLogsSchema = z.object({
	key: z
		.string()
		.describe("Canonical shell task key returned by shell or shell_list."),
	stream: shellStreamSchema
		.optional()
		.describe("Stream to read. Default: stdout."),
	tail_lines: z
		.number()
		.int()
		.positive()
		.max(SHELL_LOGS_MAX_TAIL_LINES)
		.optional()
		.describe(
			`Return only the last N lines. Max ${SHELL_LOGS_MAX_TAIL_LINES}.`,
		),
});

const formatTaskError = (error: unknown): Error => {
	if (error instanceof TaskManagerError) {
		return new Error(`${error.code}: ${error.message}`);
	}
	if (error instanceof Error) return error;
	return new Error(String(error));
};

const normalizeOptionalLabel = (
	value: string | undefined,
): string | undefined => {
	if (value === undefined) return undefined;
	const label = value.trim();
	return label.length > 0 ? label : undefined;
};

const resolveShellTimeoutSeconds = (
	value: number | undefined,
	detachedWait: boolean,
): number | undefined => {
	if (detachedWait) {
		return value === undefined ? undefined : Math.max(1, Math.trunc(value));
	}
	const requestedTimeout = value ?? DEFAULT_TIMEOUT_SECONDS;
	return Math.max(
		1,
		Math.min(Math.trunc(requestedTimeout), MAX_TIMEOUT_SECONDS),
	);
};

const formatShellTimeoutForLog = (value: number | undefined): string =>
	value === undefined ? "none" : String(value);

const normalizeShellTaskKey = (value: string): string => {
	const key = value.trim();
	if (!key) {
		throw new Error("key is required.");
	}
	return key;
};

const getShellTaskKey = (task: TaskRecord): string =>
	task.key ??
	`${toShellKeyBase(task.label)}-${compactTaskId(task.task_id).slice(0, 8)}`;

const toShellKeyBase = (label: string | undefined): string => {
	const source = label?.trim() ?? "";
	const slug = source
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/g, "-")
		.replaceAll(/^-+|-+$/g, "");
	return slug || "shell";
};

const compactTaskId = (taskId: string): string => {
	const compact = taskId.toLowerCase().replaceAll(/[^a-z0-9]+/g, "");
	return compact || crypto.createHash("sha256").update(taskId).digest("hex");
};

const buildShellTaskKey = async (
	tasks: TaskManager,
	taskId: string,
	label: string | undefined,
): Promise<string> => {
	const base = toShellKeyBase(label);
	const compactIdValue = compactTaskId(taskId);
	const usedKeys = new Set(
		(await tasks.list())
			.filter((task) => task.kind === "shell" && typeof task.key === "string")
			.map((task) => task.key as string),
	);
	for (const length of [8, 12, compactIdValue.length]) {
		const suffix = compactIdValue.slice(
			0,
			Math.min(length, compactIdValue.length),
		);
		if (!suffix) continue;
		const candidate = `${base}-${suffix}`;
		if (!usedKeys.has(candidate)) return candidate;
	}
	let counter = 2;
	let candidate = `${base}-${compactIdValue}`;
	while (usedKeys.has(candidate)) {
		candidate = `${base}-${compactIdValue}-${counter}`;
		counter += 1;
	}
	return candidate;
};

const trimNonEmpty = (value: string | undefined | null): string | null => {
	if (value === undefined || value === null) return null;
	const trimmed = value.trimEnd();
	return trimmed.trim().length > 0 ? trimmed : null;
};

const shellTerminalUsesCompactSuccessStreams = (task: TaskRecord): boolean => {
	const exitCode = task.result?.exit_code;
	return (
		task.state === "completed" &&
		(exitCode === null || exitCode === undefined || exitCode === 0)
	);
};

const resolveIncludeStderrOnSuccess = (value: boolean | undefined): boolean =>
	value ?? SHELL_INCLUDE_STDERR_ON_SUCCESS_DEFAULT;

const shellBasePayload = (task: TaskRecord): JsonObject => ({
	key: getShellTaskKey(task),
	state: task.state,
	...(task.title ? { command: task.title } : {}),
});

const shellStatusPayload = (
	task: TaskRecord,
	options: {
		detachedWait?: boolean;
		stillRunning?: boolean;
		aborted?: boolean;
	} = {},
): JsonObject => ({
	...shellBasePayload(task),
	...(options.detachedWait ? { detached_wait: true } : {}),
	...(options.stillRunning ? { still_running: true } : {}),
	...(options.aborted ? { aborted: true } : {}),
});

const shellTerminalPayload = (
	task: TaskRecord,
	options: {
		includeStderrOnSuccess?: boolean;
		/** Sandbox mode of a confined foreground launch, for the failure note. */
		confinedMode?: "readonly" | "workspace-write";
		/** Verified global pre-approved network allow_domains (display hint only). */
		configuredNetworkAllowDomains?: readonly string[];
	} = {},
): JsonObject => {
	const payload: JsonObject = shellBasePayload(task);
	const stdout = trimNonEmpty(task.result?.stdout);
	const stderr = trimNonEmpty(task.result?.stderr);
	const compactSuccess =
		!resolveIncludeStderrOnSuccess(options.includeStderrOnSuccess) &&
		shellTerminalUsesCompactSuccessStreams(task);
	if (task.result?.exit_code !== undefined && task.result.exit_code !== null) {
		payload.exit_code = task.result.exit_code;
	}
	if (
		task.result?.duration_ms !== undefined &&
		task.result.duration_ms !== null
	) {
		payload.duration_ms = task.result.duration_ms;
	}
	if (task.failure_message) {
		payload.failure_message = task.failure_message;
	}
	if (task.cancellation_reason) {
		payload.cancellation_reason = task.cancellation_reason;
	}
	if (stdout) {
		payload.stdout = stdout;
		if (task.result?.stdout_cache_id) {
			payload.stdout_cache_id = task.result.stdout_cache_id;
		}
	}
	if (!compactSuccess && stderr) {
		payload.stderr = stderr;
		if (task.result?.stderr_cache_id) {
			payload.stderr_cache_id = task.result.stderr_cache_id;
		}
	}
	const blockedNetworkHosts = task.result?.blocked_network_hosts;
	if (blockedNetworkHosts && blockedNetworkHosts.length > 0) {
		payload.blocked_network_hosts = blockedNetworkHosts;
	}
	const exitCode = task.result?.exit_code;
	if (
		options.confinedMode &&
		(task.state === "failed" ||
			(exitCode !== undefined && exitCode !== null && exitCode !== 0))
	) {
		const blockedSuffix =
			blockedNetworkHosts && blockedNetworkHosts.length > 0
				? ` Blocked proxy destination(s): ${blockedNetworkHosts.join(", ")}.`
				: "";
		const configuredAllowSuffix =
			options.configuredNetworkAllowDomains &&
			options.configuredNetworkAllowDomains.length > 0
				? ` Pre-approved global domains available via network_allow_domains: ${options.configuredNetworkAllowDomains.join(", ")}.`
				: "";
		payload.sandbox_note = `Ran in the ${options.confinedMode} sandbox: no direct network or host services, and writes are limited to ${options.confinedMode === "readonly" ? "private scratch" : "the workspace and private scratch (plus local Git metadata where supported)"}.${blockedSuffix}${configuredAllowSuffix} For routine HTTP/HTTPS access, retry with network_allow_domains (keeping the filesystem sandbox active) and a short justification; use escalation "unsandboxed" only when OS isolation itself blocks the step.`;
	}
	return payload;
};

const shellCancelPayload = (task: TaskRecord): JsonObject => ({
	...shellBasePayload(task),
	...(task.cancellation_reason
		? { cancellation_reason: task.cancellation_reason }
		: {}),
	...(task.failure_message ? { failure_message: task.failure_message } : {}),
});

const shellStatusResult = (
	task: TaskRecord,
	operation: ToolResultDisplayShell["operation"],
	options: {
		detachedWait?: boolean;
		stillRunning?: boolean;
		aborted?: boolean;
	} = {},
): ToolResult => {
	const payload = shellStatusPayload(task, options);
	const { display, isError } = buildShellStatusDisplay(
		task,
		getShellTaskKey(task),
		operation,
		options,
	);
	return jsonResult(payload, display, isError);
};

const shellTerminalResult = (
	task: TaskRecord,
	operation: ToolResultDisplayShell["operation"],
	options: {
		includeStderrOnSuccess?: boolean;
		confinedMode?: "readonly" | "workspace-write";
		configuredNetworkAllowDomains?: readonly string[];
	} = {},
): ToolResult => {
	const payload = shellTerminalPayload(task, options);
	const stdout = trimNonEmpty(task.result?.stdout);
	const stderr = trimNonEmpty(task.result?.stderr);
	const compactSuccess =
		!resolveIncludeStderrOnSuccess(options.includeStderrOnSuccess) &&
		shellTerminalUsesCompactSuccessStreams(task);
	const { display, isError } = buildShellTerminalDisplay(
		task,
		getShellTaskKey(task),
		operation,
		{
			stdout,
			stderr,
			includeStderr: !compactSuccess,
		},
	);
	return jsonResult(payload, display, isError);
};

const shellCancelResult = (task: TaskRecord): ToolResult => {
	const payload = shellCancelPayload(task);
	const { display, isError } = buildShellCancelDisplay(
		task,
		getShellTaskKey(task),
	);
	return jsonResult(payload, display, isError);
};

const toShellListEntry = (task: TaskRecord): JsonObject => ({
	key: getShellTaskKey(task),
	...(task.label ? { label: task.label } : {}),
	...(task.title ? { command: task.title } : {}),
	state: task.state,
	...(task.failure_message ? { failure_message: task.failure_message } : {}),
	...(task.cancellation_reason
		? { cancellation_reason: task.cancellation_reason }
		: {}),
});

const getSharedDeps = (
	options: ShellToolDeps,
): {
	tasks: TaskManager;
	outputCacheStore: ToolOutputCacheStore;
} => ({
	tasks: options.taskManager ?? new TaskManager(),
	outputCacheStore: options.outputCacheStore ?? new ToolOutputCacheStoreImpl(),
});

const requireTask = async (
	tasks: TaskManager,
	taskId: string,
): Promise<TaskRecord> => {
	const task = await tasks.status(taskId);
	if (!task) {
		throw new TaskManagerError("task_not_found", `Task not found: ${taskId}`);
	}
	return task;
};

type ShellTaskKeyInput = z.infer<typeof shellTaskKeySchema>;
type ShellWaitInput = z.infer<typeof shellWaitSchema>;
type TailReadableOutputCacheStore = ToolOutputCacheStore & {
	readTail?: (
		refId: string,
		options: { tail_lines: number },
	) =>
		| Promise<{ content: string; total_lines: number; omitted_lines: number }>
		| { content: string; total_lines: number; omitted_lines: number };
};

const resolveShellOwner = async (
	options: ShellToolDeps,
	context: ToolContext,
): Promise<string | null | undefined> =>
	options.sessionContextKey
		? (await getToolSessionContext(context, options.sessionContextKey))
				.sessionId
		: undefined;

const resolveShellTask = async (
	tasks: TaskManager,
	input: ShellTaskKeyInput,
	sessionId: string | null | undefined,
): Promise<TaskRecord> => {
	const key = normalizeShellTaskKey(input.key);
	const matches = (await tasks.list({ sessionId })).filter(
		(task) => task.kind === "shell" && getShellTaskKey(task) === key,
	);
	if (matches.length === 1) {
		return matches[0] as TaskRecord;
	}
	if (matches.length > 1) {
		const refs = matches.map((task) => task.task_id).join(", ");
		throw new Error(`multiple shell tasks matched key "${key}": ${refs}`);
	}
	throw new TaskManagerError(
		"task_not_found",
		`Shell task not found for key: ${key}`,
	);
};

const tailContentByLines = (
	content: string,
	tailLines: number,
): { content: string; totalLines: number; omittedLines: number } => {
	if (content.length === 0) {
		return {
			content: "",
			totalLines: 0,
			omittedLines: 0,
		};
	}
	const lines = content.split(/\r?\n/);
	if (lines.at(-1) === "") {
		lines.pop();
	}
	const start = Math.max(0, lines.length - tailLines);
	return {
		content: lines.slice(start).join("\n"),
		totalLines: lines.length,
		omittedLines: start,
	};
};

const resolveShellLogs = async (options: {
	tasks: TaskManager;
	outputCacheStore: ToolOutputCacheStore;
	task: TaskRecord;
	stream: ShellLogStream;
	tailLines?: number;
}): Promise<JsonObject> => {
	const taskKey = getShellTaskKey(options.task);
	const liveSnapshot = await options.tasks.readOutputSnapshot(
		options.task.task_id,
		options.stream,
	);
	if (liveSnapshot !== null) {
		if (options.tailLines !== undefined) {
			const tailed = tailContentByLines(liveSnapshot.text, options.tailLines);
			const totalLines = liveSnapshot.omittedLines + tailed.totalLines;
			const omittedLines = liveSnapshot.omittedLines + tailed.omittedLines;
			return {
				task_id: options.task.task_id,
				key: taskKey,
				...(options.task.label ? { label: options.task.label } : {}),
				stream: options.stream,
				live: true,
				content: tailed.content,
				tail_lines: options.tailLines,
				total_lines: totalLines,
				omitted_lines: omittedLines,
				truncated: omittedLines > 0,
			};
		}
		const recent = tailLiveOutput(liveSnapshot.text, LIVE_LOG_TAIL_BYTES);
		const omittedBytes = liveSnapshot.omittedBytes + recent.omittedBytes;
		const truncated = omittedBytes > 0 || recent.truncated;
		return {
			task_id: options.task.task_id,
			key: taskKey,
			...(options.task.label ? { label: options.task.label } : {}),
			stream: options.stream,
			live: true,
			content: recent.content,
			truncated,
			...(truncated
				? {
						total_bytes: liveSnapshot.totalBytes,
						omitted_bytes: omittedBytes,
						tail_bytes: LIVE_LOG_TAIL_BYTES,
					}
				: {}),
		};
	}
	const cacheId =
		options.stream === "stdout"
			? options.task.result?.stdout_cache_id
			: options.task.result?.stderr_cache_id;
	if (cacheId) {
		const tailReadable =
			options.outputCacheStore as TailReadableOutputCacheStore;
		if (
			options.tailLines !== undefined &&
			typeof tailReadable.readTail === "function"
		) {
			const tailed = await tailReadable.readTail(cacheId, {
				tail_lines: options.tailLines,
			});
			return {
				task_id: options.task.task_id,
				key: taskKey,
				...(options.task.label ? { label: options.task.label } : {}),
				stream: options.stream,
				live: false,
				cache_id: cacheId,
				content: tailed.content,
				tail_lines: options.tailLines,
				total_lines: tailed.total_lines,
				omitted_lines: tailed.omitted_lines,
				truncated: tailed.omitted_lines > 0,
			};
		}
		if (options.outputCacheStore.read) {
			return {
				task_id: options.task.task_id,
				key: taskKey,
				...(options.task.label ? { label: options.task.label } : {}),
				stream: options.stream,
				live: false,
				cache_id: cacheId,
				content: await options.outputCacheStore.read(cacheId),
			};
		}
	}
	const content =
		options.stream === "stdout"
			? (options.task.result?.stdout ?? "")
			: (options.task.result?.stderr ?? "");
	if (options.tailLines !== undefined) {
		const tailed = tailContentByLines(content, options.tailLines);
		return {
			task_id: options.task.task_id,
			key: taskKey,
			...(options.task.label ? { label: options.task.label } : {}),
			stream: options.stream,
			live: false,
			content: tailed.content,
			tail_lines: options.tailLines,
			total_lines: tailed.totalLines,
			omitted_lines: tailed.omittedLines,
			truncated: tailed.omittedLines > 0,
		};
	}
	return {
		task_id: options.task.task_id,
		key: taskKey,
		...(options.task.label ? { label: options.task.label } : {}),
		stream: options.stream,
		live: false,
		content,
	};
};

const waitForForegroundRun = async (
	tasks: TaskManager,
	taskId: string,
	signal?: AbortSignal,
): Promise<TaskRecord> => {
	try {
		return await tasks.wait(taskId, { signal });
	} catch (error) {
		if (signal?.aborted) {
			try {
				return await tasks.cancel(taskId, { reason: "cancelled" });
			} catch {
				return await requireTask(tasks, taskId);
			}
		}
		throw error;
	}
};

const waitForManagedTask = async (
	tasks: TaskManager,
	taskId: string,
	signal?: AbortSignal,
): Promise<{ task: TaskRecord; aborted: boolean }> => {
	try {
		const task = await tasks.wait(taskId, { signal });
		return { task, aborted: false };
	} catch (error) {
		if (signal?.aborted) {
			return {
				task: await requireTask(tasks, taskId),
				aborted: true,
			};
		}
		throw error;
	}
};

const resolveShellWaitTimeoutSeconds = (value: number | undefined): number =>
	Math.max(
		1,
		Math.min(Math.trunc(value ?? DEFAULT_TIMEOUT_SECONDS), MAX_TIMEOUT_SECONDS),
	);

const waitForManagedTaskWindow = async (
	tasks: TaskManager,
	taskId: string,
	options: {
		waitTimeoutSeconds: number;
		signal?: AbortSignal;
	},
): Promise<{ task: TaskRecord; aborted: boolean; stillRunning: boolean }> => {
	let timeoutHandle: NodeJS.Timeout | undefined;
	const waitPromise = waitForManagedTask(tasks, taskId, options.signal).then(
		(result) => ({
			type: "task" as const,
			result,
		}),
	);
	const timeoutPromise = new Promise<{ type: "timeout" }>((resolve) => {
		timeoutHandle = setTimeout(
			() => resolve({ type: "timeout" }),
			options.waitTimeoutSeconds * 1000,
		);
	});
	try {
		const outcome = await Promise.race([waitPromise, timeoutPromise]);
		if (outcome.type === "task") {
			return {
				task: outcome.result.task,
				aborted: outcome.result.aborted,
				stillRunning: false,
			};
		}
		const task = await requireTask(tasks, taskId);
		if (isTerminalTaskState(task.state)) {
			return {
				task,
				aborted: false,
				stillRunning: false,
			};
		}
		return {
			task,
			aborted: false,
			stillRunning: true,
		};
	} finally {
		if (timeoutHandle) {
			clearTimeout(timeoutHandle);
		}
	}
};

export const createShellTool = (
	sandboxKey: DependencyKey<SandboxContext>,
	options: ShellToolDeps = {},
): Tool => {
	const shared = getSharedDeps(options);
	const tool = defineTool({
		name: "shell",
		description:
			"Run a shell command under the selected sandbox mode as a managed child process. It waits with stdin closed by default; use network_allow_domains for scoped HTTP/HTTPS access without dropping the sandbox, pty=true for TTY-dependent commands, and detached_wait=true with stdin_mode=pipe when follow-up shell_stdin_write calls are needed.",
		input: shellRunSchema,
		formatCallDisplay: formatShellRunCallDisplay,
		execute: async (input, ctx): Promise<ToolResult> => {
			const sandbox = await getSandboxContext(ctx, sandboxKey);
			const sessionContext = options.sessionContextKey
				? await getToolSessionContext(ctx, options.sessionContextKey)
				: null;
			const command = input.command;
			if (!command.trim()) {
				throw new Error("command is required.");
			}
			const label = normalizeOptionalLabel(input.label);
			const detachedWait = input.detached_wait ?? false;
			const stdinMode = input.stdin_mode ?? "closed";
			const timeoutSeconds = resolveShellTimeoutSeconds(
				input.timeout,
				detachedWait,
			);
			const cwd = input.cwd
				? await realpath(sandbox.resolvePath(input.cwd, "read"))
				: sandbox.workingDir;
			const commandSummary = summarizeCommand(command);
			debugLog(
				`shell.start cwd=${cwd} timeout_s=${formatShellTimeoutForLog(timeoutSeconds)} detached_wait=${detachedWait} command="${commandSummary}"`,
			);
			const authorize = options.authorizeShell;
			if (!authorize) throw new Error("shell_admission_required");
			return authorize(
				{
					source: command,
					cwd,
					stdin: stdinMode,
					pty: input.pty,
					additionalWriteRoots: input.additional_write_roots,
					networkAllowDomains: input.network_allow_domains,
					escalation: input.escalation,
					justification: input.justification,
					timeoutSeconds,
					origin: getOperatorContext(ctx) ? "operator" : "parent_agent",
					signal: ctx.signal,
					owner: sessionContext?.sessionId ?? undefined,
					reviewHistory: input.approval_context,
					...(ctx.recordApprovalWaitMs
						? { onApprovalWaitMs: ctx.recordApprovalWaitMs }
						: {}),
				},
				async (admission) => {
					markToolExecutionStarted(ctx);
					try {
						const taskId = crypto.randomUUID();
						const taskKey = await buildShellTaskKey(
							shared.tasks,
							taskId,
							label,
						);
						const task = await shared.tasks.spawn(
							{
								task_id: taskId,
								kind: "shell",
								workspace_mode: "live_workspace",
								key: taskKey,
								label,
								title: commandSummary,
								working_directory: cwd,
								parent_session_id: sessionContext?.sessionId ?? undefined,
							},
							({ task }) =>
								startShellTask({
									taskId: task.task_id,
									command,
									cwd,
									timeoutSeconds,
									toolName: "shell",
									spawnProcess: () => admission(task.task_id),
									outputCache: shared.outputCacheStore,
									stdinMode,
								}),
						);
						if (detachedWait) {
							return shellStatusResult(task, "run", { detachedWait: true });
						}
						const settled = await waitForForegroundRun(
							shared.tasks,
							task.task_id,
							ctx.signal,
						);
						debugLog(
							`shell.done task_id=${task.task_id} state=${settled.state} duration_ms=${settled.result?.duration_ms ?? -1}`,
						);
						return shellTerminalResult(settled, "run", {
							includeStderrOnSuccess: input.include_stderr_on_success,
							confinedMode:
								options.canEscalate !== false &&
								input.escalation === undefined &&
								sandbox.sandboxMode !== undefined &&
								sandbox.sandboxMode !== "full-access"
									? sandbox.sandboxMode
									: undefined,
							configuredNetworkAllowDomains:
								options.authorizeShell?.configuredNetworkAllowDomains,
						});
					} catch (error) {
						throw formatTaskError(error);
					}
				},
			);
		},
	});
	return registerParsedToolConcurrency<z.infer<typeof shellRunSchema>>(
		tool,
		async (input, ctx) => {
			const classify = options.authorizeShell?.classifyConcurrency;
			if (!classify || ctx.signal?.aborted) return "exclusive";
			const command = input.command;
			if (!command.trim()) return "exclusive";
			const detachedWait = input.detached_wait ?? false;
			const stdinMode = input.stdin_mode ?? "closed";
			if (
				detachedWait ||
				stdinMode !== "closed" ||
				input.pty === true ||
				input.escalation !== undefined ||
				(input.additional_write_roots?.length ?? 0) > 0 ||
				(input.network_allow_domains?.length ?? 0) > 0
			) {
				return "exclusive";
			}
			try {
				const sandbox = await sandboxKey.create();
				if (ctx.signal?.aborted) return "exclusive";
				const sessionContext = options.sessionContextKey
					? await options.sessionContextKey.create()
					: null;
				if (ctx.signal?.aborted) return "exclusive";
				const cwd = input.cwd
					? await realpath(sandbox.resolvePath(input.cwd, "read"))
					: sandbox.workingDir;
				if (ctx.signal?.aborted) return "exclusive";
				const timeoutSeconds = resolveShellTimeoutSeconds(
					input.timeout,
					detachedWait,
				);
				return await classify({
					source: command,
					cwd,
					stdin: stdinMode,
					pty: input.pty,
					detachedWait,
					additionalWriteRoots: input.additional_write_roots,
					networkAllowDomains: input.network_allow_domains,
					escalation: input.escalation,
					justification: input.justification,
					timeoutSeconds,
					// ToolSchedulingPolicy only runs on parent-agent turns (operator calls
					// bypass Agent tool batching and child subagents omit toolScheduling).
					origin: "parent_agent",
					signal: ctx.signal,
					owner: sessionContext?.sessionId ?? undefined,
					reviewHistory: input.approval_context,
				});
			} catch {
				// Classification or path-resolution failures fail closed to exclusive.
				return "exclusive";
			}
		},
	);
};

export const createShellStdinWriteTool = (
	options: ShellToolDeps = {},
): Tool => {
	const shared = getSharedDeps(options);
	return defineTool({
		name: "shell_stdin_write",
		description:
			"Write up to 64 KiB of UTF-8 text to a live shell task started with detached_wait=true and stdin_mode=pipe; use shell_logs or shell_wait afterward.",
		input: shellStdinWriteSchema,
		formatCallDisplay: (args) =>
			formatShellKeyCallDisplay(
				"ShellStdin",
				args,
				args.close === true ? "(close)" : undefined,
			),
		execute: async (input, ctx): Promise<ToolResult> => {
			try {
				const sessionId = await resolveShellOwner(options, ctx);
				const task = await resolveShellTask(shared.tasks, input, sessionId);
				const text = `${input.text}${input.append_newline ? "\n" : ""}`;
				const written = await shared.tasks.writeInput(task.task_id, {
					text,
					close: input.close ?? false,
					sessionId: sessionId ?? undefined,
				});
				const key = getShellTaskKey(written.task);
				const payload: JsonObject = {
					key,
					state: written.task.state,
					bytes_written: written.result.bytes_written,
					stdin_closed: written.result.stdin_closed,
				};
				return jsonResult(
					payload,
					buildShellStdinWriteDisplay(
						written.task,
						key,
						written.result.bytes_written,
						written.result.stdin_closed,
					),
				);
			} catch (error) {
				throw formatTaskError(error);
			}
		},
	});
};

export const createShellListTool = (options: ShellToolDeps = {}): Tool => {
	const shared = getSharedDeps(options);
	return defineTool({
		name: "shell_list",
		description:
			"List retained shell tasks with compact summaries, defaulting to active tasks.",
		input: shellListSchema,
		formatCallDisplay: formatShellListCallDisplay,
		execute: async (input, ctx): Promise<ToolResult> => {
			try {
				const limit = input.limit ?? SHELL_LIST_DEFAULT_LIMIT;
				const filtered = (
					await shared.tasks.list({
						sessionId: await resolveShellOwner(options, ctx),
					})
				)
					.filter((task) => task.kind === "shell")
					.filter((task) => {
						if (input.state !== undefined) {
							return task.state === input.state;
						}
						if (input.include_terminal) {
							return true;
						}
						return task.state === "queued" || task.state === "running";
					});
				const sliced = filtered.slice(0, limit);
				const tasks = sliced.map((task) => toShellListEntry(task));
				const payload: JsonObject = {
					tasks,
					returned: tasks.length,
					limit,
					state: input.state ?? null,
					include_terminal: input.include_terminal ?? false,
				};
				return jsonResult(
					payload,
					buildShellListDisplay(
						sliced,
						getShellTaskKey,
						filtered.length > sliced.length,
					),
				);
			} catch (error) {
				throw formatTaskError(error);
			}
		},
	});
};

export const createShellStatusTool = (options: ShellToolDeps = {}): Tool => {
	const shared = getSharedDeps(options);
	return defineTool({
		name: "shell_status",
		description: "Get the current state for a shell task as compact JSON.",
		input: shellTaskKeySchema,
		formatCallDisplay: (args) => formatShellKeyCallDisplay("ShellStatus", args),
		execute: async (input, ctx): Promise<ToolResult> => {
			try {
				const task = await resolveShellTask(
					shared.tasks,
					input,
					await resolveShellOwner(options, ctx),
				);
				return shellStatusResult(task, "status");
			} catch (error) {
				throw formatTaskError(error);
			}
		},
	});
};

export const createShellLogsTool = (options: ShellToolDeps = {}): Tool => {
	const shared = getSharedDeps(options);
	return defineTool({
		name: "shell_logs",
		description:
			"Read recent stdout or stderr for a running or finished shell task. Use this when a compact shell terminal result omitted a stream, such as `stderr` on success.",
		input: shellLogsSchema,
		formatCallDisplay: formatShellLogsCallDisplay,
		execute: async (input, ctx): Promise<ToolResult> => {
			try {
				const task = await resolveShellTask(
					shared.tasks,
					input,
					await resolveShellOwner(options, ctx),
				);
				const stream = input.stream ?? "stdout";
				const payload = await resolveShellLogs({
					tasks: shared.tasks,
					outputCacheStore: shared.outputCacheStore,
					task,
					stream,
					tailLines: input.tail_lines,
				});
				const source =
					payload.live === true
						? "live"
						: typeof payload.cache_id === "string"
							? "cached"
							: "retained";
				return jsonResult(
					payload,
					buildShellLogsDisplay({
						key: getShellTaskKey(task),
						stream,
						source,
						content: typeof payload.content === "string" ? payload.content : "",
						sourceTruncated: payload.truncated === true,
					}),
				);
			} catch (error) {
				throw formatTaskError(error);
			}
		},
	});
};

export const createShellWaitTool = (options: ShellToolDeps = {}): Tool => {
	const shared = getSharedDeps(options);
	return defineTool({
		name: "shell_wait",
		description:
			"Wait within a bounded window for a shell task, returning compact running status or its terminal stdout/stderr result.",
		input: shellWaitSchema,
		formatCallDisplay: (args) => formatShellKeyCallDisplay("ShellWait", args),
		execute: async (input, ctx): Promise<ToolResult> => {
			try {
				const waitInput = input as ShellWaitInput;
				const task = await resolveShellTask(
					shared.tasks,
					waitInput,
					await resolveShellOwner(options, ctx),
				);
				const result = await waitForManagedTaskWindow(
					shared.tasks,
					task.task_id,
					{
						waitTimeoutSeconds: resolveShellWaitTimeoutSeconds(
							waitInput.wait_timeout,
						),
						signal: ctx.signal,
					},
				);
				if (result.stillRunning || result.aborted) {
					return shellStatusResult(result.task, "wait", {
						aborted: result.aborted,
						stillRunning: result.stillRunning,
					});
				}
				return shellTerminalResult(result.task, "wait", {
					includeStderrOnSuccess: waitInput.include_stderr_on_success,
				});
			} catch (error) {
				throw formatTaskError(error);
			}
		},
	});
};

export const createShellResultTool = (options: ShellToolDeps = {}): Tool => {
	const shared = getSharedDeps(options);
	return defineTool({
		name: "shell_result",
		description:
			"Read a shell task's retained terminal stdout/stderr result, or its current status if still running.",
		input: shellResultSchema,
		formatCallDisplay: (args) => formatShellKeyCallDisplay("ShellResult", args),
		execute: async (input, ctx): Promise<ToolResult> => {
			try {
				const resultInput = input as ShellResultInput;
				const task = await resolveShellTask(
					shared.tasks,
					resultInput,
					await resolveShellOwner(options, ctx),
				);
				return isTerminalTaskState(task.state)
					? shellTerminalResult(task, "result", {
							includeStderrOnSuccess: resultInput.include_stderr_on_success,
						})
					: shellStatusResult(task, "result");
			} catch (error) {
				throw formatTaskError(error);
			}
		},
	});
};

export const createShellCancelTool = (options: ShellToolDeps = {}): Tool => {
	const shared = getSharedDeps(options);
	return defineTool({
		name: "shell_cancel",
		description:
			"Cancel a running shell task and return compact JSON for the cancelled state.",
		input: shellTaskKeySchema,
		formatCallDisplay: (args) => formatShellKeyCallDisplay("ShellCancel", args),
		execute: async (input, ctx): Promise<ToolResult> => {
			try {
				const task = await resolveShellTask(
					shared.tasks,
					input,
					await resolveShellOwner(options, ctx),
				);
				const cancelled = await shared.tasks.cancel(task.task_id, {
					reason: "cancelled",
				});
				return shellCancelResult(cancelled);
			} catch (error) {
				throw formatTaskError(error);
			}
		},
	});
};
