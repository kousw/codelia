import { type HookEventName, matchesHookMatcher } from "@codelia/config";
import { hasDebugTopic, log } from "../logger";
import {
	type ExecuteHookOptions,
	executeHookCommand,
	type HookExecutionOutcome,
} from "./executor";
import {
	clipUtf8,
	HOOK_MAX_FEEDBACK_PER_HOOK_BYTES,
	HOOK_MAX_FEEDBACK_TOTAL_BYTES,
	HOOK_MAX_NOTIFICATION_MESSAGE_BYTES,
	HOOK_MAX_NOTIFICATION_TITLE_BYTES,
	HOOK_MAX_TOOL_RESPONSE_BYTES,
	parseToolInputObject,
	sanitizeFeedbackText,
	sanitizeToolResponse,
	serializeHookPayload,
} from "./payload";
import type {
	HookService,
	NotificationHookRequest,
	PostToolUseOutcome,
	PostToolUseRequest,
	PreToolUseOutcome,
	PreToolUseRequest,
	ResolvedHookHandler,
	ResolvedRuntimeHooksConfig,
	StopHookRequest,
} from "./types";

export const MAX_INFLIGHT_NOTIFICATIONS = 4;
const DEFAULT_STOP_WAIT_MS = 5_000;
const POST_TOOL_FEEDBACK_PREFIX = "[hook:PostToolUse] ";
const PRE_TOOL_FEEDBACK_PREFIX = "[hook:PreToolUse] ";

const hookDebug = (message: string): void => {
	if (hasDebugTopic("hooks")) {
		log(`hooks: ${message}`);
	}
};

export type HookRunnerDeps = Readonly<{
	config: ResolvedRuntimeHooksConfig;
	workspaceRoot: string;
	sourceEnv?: NodeJS.ProcessEnv;
	execute?: (options: ExecuteHookOptions) => Promise<HookExecutionOutcome>;
	warn?: (message: string) => void;
}>;

type ObserverRunOptions = {
	signal?: AbortSignal;
	awaitCompletion?: boolean;
	maxWaitMs?: number;
};

export class HookRunner implements HookService {
	private readonly config: ResolvedRuntimeHooksConfig;
	private readonly workspaceRoot: string;
	private readonly sourceEnv?: NodeJS.ProcessEnv;
	private readonly execute: (
		options: ExecuteHookOptions,
	) => Promise<HookExecutionOutcome>;
	private readonly warn: (message: string) => void;
	private readonly trackedBackground = new Set<Promise<void>>();
	private drainAbortController = new AbortController();
	private inflightNotifications = 0;

	constructor(deps: HookRunnerDeps) {
		this.config = deps.config;
		this.workspaceRoot = deps.workspaceRoot;
		this.sourceEnv = deps.sourceEnv;
		this.execute = deps.execute ?? executeHookCommand;
		this.warn = deps.warn ?? log;
	}

	private matchingHandlers(
		event: HookEventName,
		target?: string,
	): readonly ResolvedHookHandler[] {
		const handlers = this.config.hooks[event];
		if (!handlers?.length) return [];
		if (event === "Stop" || target === undefined) return handlers;
		return handlers.filter((handler) =>
			matchesHookMatcher(handler.matcher, target),
		);
	}

	hasHooksForTool(toolName: string): boolean {
		return (
			this.hasPreHooksForTool(toolName) || this.hasPostHooksForTool(toolName)
		);
	}

	hasPreHooksForTool(toolName: string): boolean {
		return this.matchingHandlers("PreToolUse", toolName).length > 0;
	}

	hasPostHooksForTool(toolName: string): boolean {
		return this.matchingHandlers("PostToolUse", toolName).length > 0;
	}

	private async invokeHandler(
		handler: ResolvedHookHandler,
		index: number,
		stdinJson: string,
		signal?: AbortSignal,
	): Promise<HookExecutionOutcome> {
		let outcome: HookExecutionOutcome;
		try {
			outcome = await this.execute({
				handler,
				stdinJson,
				workspaceRoot: this.workspaceRoot,
				sourceEnv: this.sourceEnv,
				signal,
			});
		} catch {
			outcome = { kind: "error", durationMs: 0, code: "hook_internal_error" };
		}
		hookDebug(
			`event=${handler.event} index=${index} outcome=${outcome.kind} duration_ms=${outcome.durationMs}${outcome.kind === "error" ? ` code=${outcome.code}` : ""}`,
		);
		if (outcome.kind === "allow" && outcome.parsed?.ignoredFields?.length) {
			hookDebug(
				`event=${handler.event} index=${index} ignored_fields=${outcome.parsed.ignoredFields.join(",")}`,
			);
		}
		return outcome;
	}

	async beforeTool(
		request: PreToolUseRequest,
		signal?: AbortSignal,
	): Promise<PreToolUseOutcome> {
		const handlers = this.matchingHandlers("PreToolUse", request.toolName);
		if (handlers.length === 0) return { blocked: false };

		const serialized = serializeHookPayload({
			schema_version: 1,
			hook_event_name: "PreToolUse",
			session_id: request.sessionId,
			run_id: request.runId,
			cwd: this.workspaceRoot,
			timestamp: new Date().toISOString(),
			tool_name: request.toolName,
			tool_use_id: request.toolUseId,
			tool_input: parseToolInputObject(request.rawArgs),
			codelia: {
				actor: request.actor,
				sandbox_mode: request.sandboxMode,
				tool_kind: request.toolKind,
			},
		});

		if (!serialized.ok) {
			const denyHandler = handlers.find((h) => h.onError === "deny");
			this.warn(
				`hooks: PreToolUse payload failed (${serialized.code}) for tool=${request.toolName}`,
			);
			if (denyHandler) {
				return {
					blocked: true,
					reason: `${PRE_TOOL_FEEDBACK_PREFIX}Blocked because hook payload exceeded limit (${serialized.code})`,
					stopTurn: false,
				};
			}
			return { blocked: false };
		}

		const preReasonBudget =
			HOOK_MAX_FEEDBACK_PER_HOOK_BYTES -
			Buffer.byteLength(PRE_TOOL_FEEDBACK_PREFIX, "utf8");

		for (let i = 0; i < handlers.length; i += 1) {
			signal?.throwIfAborted();
			const handler = handlers[i];
			const outcome = await this.invokeHandler(
				handler,
				i,
				serialized.json,
				signal,
			);
			if (outcome.kind === "error" && outcome.code === "aborted") {
				signal?.throwIfAborted();
			}
			if (outcome.kind === "block") {
				const safeReason =
					sanitizeFeedbackText(outcome.reason, preReasonBudget) ??
					(outcome.stopTurn
						? "Stopped by PreToolUse hook"
						: "Blocked by PreToolUse hook");
				return {
					blocked: true,
					reason: `${PRE_TOOL_FEEDBACK_PREFIX}${safeReason}`,
					stopTurn: outcome.stopTurn,
				};
			}
			if (outcome.kind === "error") {
				this.warn(
					`hooks: PreToolUse error (${outcome.code}) tool=${request.toolName} on_error=${handler.onError}`,
				);
				if (handler.onError === "deny") {
					return {
						blocked: true,
						reason: `${PRE_TOOL_FEEDBACK_PREFIX}Blocked due to hook error (${outcome.code})`,
						stopTurn: false,
					};
				}
			}
		}

		return { blocked: false };
	}

	async afterTool(
		request: PostToolUseRequest,
		signal?: AbortSignal,
	): Promise<PostToolUseOutcome> {
		const handlers = this.matchingHandlers("PostToolUse", request.toolName);
		if (handlers.length === 0 || signal?.aborted) return {};

		const serialized = serializeHookPayload({
			schema_version: 1,
			hook_event_name: "PostToolUse",
			session_id: request.sessionId,
			run_id: request.runId,
			cwd: this.workspaceRoot,
			timestamp: new Date().toISOString(),
			tool_name: request.toolName,
			tool_use_id: request.toolUseId,
			tool_input: parseToolInputObject(request.rawArgs),
			tool_response: sanitizeToolResponse(
				request.toolResponse,
				HOOK_MAX_TOOL_RESPONSE_BYTES,
			),
			is_error: request.isError,
			duration_ms: request.durationMs,
			codelia: {
				actor: request.actor,
				sandbox_mode: request.sandboxMode,
				tool_kind: request.toolKind,
			},
		});
		if (!serialized.ok) {
			this.warn(
				`hooks: PostToolUse payload failed (${serialized.code}) for tool=${request.toolName}`,
			);
			return {};
		}

		const feedbackParts: string[] = [];
		let totalFeedbackBytes = 0;
		const postContentBudget =
			HOOK_MAX_FEEDBACK_PER_HOOK_BYTES -
			Buffer.byteLength(POST_TOOL_FEEDBACK_PREFIX, "utf8");

		for (let i = 0; i < handlers.length; i += 1) {
			if (signal?.aborted) break;
			const outcome = await this.invokeHandler(
				handlers[i],
				i,
				serialized.json,
				signal,
			);
			if (outcome.kind === "error") {
				this.warn(
					`hooks: PostToolUse error (${outcome.code}) tool=${request.toolName}`,
				);
				continue;
			}
			const rawFeedback =
				outcome.kind === "block"
					? (outcome.additionalContext ?? outcome.reason)
					: outcome.parsed?.additionalContext;
			const safe = sanitizeFeedbackText(rawFeedback, postContentBudget);
			if (!safe) continue;
			const separatorBytes = feedbackParts.length > 0 ? 1 : 0;
			const remaining =
				HOOK_MAX_FEEDBACK_TOTAL_BYTES - totalFeedbackBytes - separatorBytes;
			// Keep running remaining PostToolUse handlers (e.g. formatters) even after feedback budget is full.
			if (remaining <= 0) continue;
			const tagged = `${POST_TOOL_FEEDBACK_PREFIX}${safe}`;
			const bounded = clipUtf8(tagged, remaining);
			feedbackParts.push(bounded);
			totalFeedbackBytes += Buffer.byteLength(bounded, "utf8") + separatorBytes;
		}

		return feedbackParts.length > 0
			? { feedback: feedbackParts.join("\n") }
			: {};
	}

	async runStop(
		request: StopHookRequest,
		options: ObserverRunOptions = {},
	): Promise<void> {
		const handlers = this.matchingHandlers("Stop");
		if (handlers.length === 0) return;

		const serialized = serializeHookPayload({
			schema_version: 1,
			hook_event_name: "Stop",
			stop_hook_active: false,
			session_id: request.sessionId,
			run_id: request.runId,
			cwd: this.workspaceRoot,
			timestamp: new Date().toISOString(),
			outcome: request.outcome,
			termination_reason: request.terminationReason,
			codelia: {
				actor: "parent",
				sandbox_mode: request.sandboxMode,
			},
		});
		if (!serialized.ok) {
			this.warn(`hooks: Stop payload failed (${serialized.code})`);
			return;
		}

		await this.dispatchObserverEvent(
			"Stop",
			handlers,
			serialized.json,
			options,
		);
	}

	async emitNotification(
		request: NotificationHookRequest,
		options: ObserverRunOptions = {},
	): Promise<void> {
		const handlers = this.matchingHandlers(
			"Notification",
			request.notificationType,
		);
		if (handlers.length === 0) return;

		if (this.inflightNotifications >= MAX_INFLIGHT_NOTIFICATIONS) {
			hookDebug(
				`notification dropped (concurrency cap ${MAX_INFLIGHT_NOTIFICATIONS}) type=${request.notificationType}`,
			);
			return;
		}

		const safeTitle =
			sanitizeFeedbackText(request.title, HOOK_MAX_NOTIFICATION_TITLE_BYTES) ??
			"Notification";
		const safeMessage =
			sanitizeFeedbackText(
				request.message,
				HOOK_MAX_NOTIFICATION_MESSAGE_BYTES,
			) ?? safeTitle;
		const serialized = serializeHookPayload({
			schema_version: 1,
			hook_event_name: "Notification",
			session_id: request.sessionId,
			run_id: request.runId,
			cwd: this.workspaceRoot,
			timestamp: new Date().toISOString(),
			notification_type: request.notificationType,
			title: safeTitle,
			message: safeMessage,
			...(request.toolName ? { tool_name: request.toolName } : {}),
			codelia: {
				actor: "parent",
				sandbox_mode: request.sandboxMode,
			},
		});
		if (!serialized.ok) {
			this.warn(`hooks: Notification payload failed (${serialized.code})`);
			return;
		}

		await this.dispatchObserverEvent(
			"Notification",
			handlers,
			serialized.json,
			options,
			` type=${request.notificationType}`,
			() => {
				this.inflightNotifications += 1;
				return () => {
					this.inflightNotifications = Math.max(
						0,
						this.inflightNotifications - 1,
					);
				};
			},
		);
	}

	private async dispatchObserverEvent(
		event: "Stop" | "Notification",
		handlers: readonly ResolvedHookHandler[],
		stdinJson: string,
		options: ObserverRunOptions,
		errorContext = "",
		acquireSlot?: () => () => void,
	): Promise<void> {
		const runAll = async (signal?: AbortSignal) => {
			const release = acquireSlot?.();
			try {
				for (let i = 0; i < handlers.length; i += 1) {
					if (signal?.aborted) break;
					const outcome = await this.invokeHandler(
						handlers[i],
						i,
						stdinJson,
						signal,
					);
					if (outcome.kind === "block") {
						this.warn(
							`hooks: ${event} blocking is observe-only in v1; ignoring`,
						);
					} else if (outcome.kind === "error") {
						this.warn(`hooks: ${event} error (${outcome.code})${errorContext}`);
					}
				}
			} finally {
				release?.();
			}
		};

		const combineDrainSignal = (signal?: AbortSignal): AbortSignal =>
			signal
				? AbortSignal.any([signal, this.drainAbortController.signal])
				: this.drainAbortController.signal;

		if (options.awaitCompletion) {
			await this.awaitBounded(
				runAll,
				options.maxWaitMs ?? DEFAULT_STOP_WAIT_MS,
				combineDrainSignal(options.signal),
			);
			return;
		}

		const task = runAll(combineDrainSignal(options.signal)).catch(() => {
			// Background observer hooks are best-effort; handler errors are already logged above.
		});
		this.trackBackground(task);
	}

	private async awaitBounded(
		runAll: (signal?: AbortSignal) => Promise<void>,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<void> {
		const controller = new AbortController();
		const effectiveSignal = signal
			? AbortSignal.any([signal, controller.signal])
			: controller.signal;
		const runPromise = runAll(effectiveSignal).catch(() => {
			// Best-effort observer cleanup; handler errors are already logged inside runAll.
		});
		this.trackBackground(runPromise);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				runPromise,
				new Promise<void>((resolve) => {
					timer = setTimeout(() => {
						controller.abort();
						resolve();
					}, waitMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	private trackBackground(task: Promise<void>): void {
		this.trackedBackground.add(task);
		void task.finally(() => {
			this.trackedBackground.delete(task);
		});
	}

	async drain(timeoutMs = DEFAULT_STOP_WAIT_MS): Promise<void> {
		if (this.trackedBackground.size === 0) return;
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.allSettled([...this.trackedBackground]),
				new Promise<void>((resolve) => {
					timer = setTimeout(() => {
						timedOut = true;
						resolve();
					}, timeoutMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
		if (timedOut && this.trackedBackground.size > 0) {
			// Abort and wait briefly for kill signals so detached hooks do not outlive runtime exit.
			this.drainAbortController.abort();
			this.drainAbortController = new AbortController();
			let killWaitTimer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.allSettled([...this.trackedBackground]),
					new Promise<void>((resolve) => {
						killWaitTimer = setTimeout(resolve, 250);
						killWaitTimer.unref?.();
					}),
				]);
			} finally {
				if (killWaitTimer) clearTimeout(killWaitTimer);
			}
		}
	}
}
