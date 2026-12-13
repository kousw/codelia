import type {
	Agent,
	AgentSession,
	PolledMessage,
	RunEventStoreFactory,
	SessionRecord,
	SessionState,
	SessionStateStore,
	SessionStore,
	Tool,
	ToolChoice,
} from "@codelia/core";
import {
	type GoalContinueParams,
	RPC_ERROR_CODE,
	type RunCancelParams,
	type RunStartParams,
	type RunStartResult,
	type RunStatusNotify,
	type RunSteerParams,
	type SessionOpenParams,
	type SessionOpenResult,
} from "@codelia/protocol";
import type { AgentEvent, GoalOffer } from "@codelia/shared-types";
import { type SessionGoalStore, SessionStateStoreImpl } from "@codelia/storage";
import { SERVER_NAME, SERVER_VERSION } from "../constants";
import {
	applySessionModelOverrideFromMeta,
	mergeSessionModelOverrideIntoMeta,
	resolveEffectiveModelConfig,
} from "../effective-model";
import {
	approvalArchiveProvenance,
	approvalHistoryScope,
} from "../permissions/approval-history";
import { reviewIntentText } from "../permissions/review-evidence";
import { isSecuredRuntimeTool } from "../permissions/tool-approval";
import { normalizeRunFailure } from "../provider-errors";
import type { PendingRunSteer, RuntimeState } from "../runtime-state";
import { createClientToolAdapters } from "../tools/client";
import {
	clearTodosForSession,
	getTodosForSession,
	mergeTodosIntoSessionMeta,
	readTodosFromSessionMeta,
	setTodosForSession,
} from "../tools/todo-store";
import {
	CONTEXT_USAGE_SESSION_META_KEY,
	createRunContextUsageEmitter,
	mergeContextUsageIntoSessionMeta,
} from "./context-usage";
import { GoalController, type GoalMethod, type GoalRun } from "./goals";
import { parseRequestParams, sendRequestResult } from "./protocol";
import {
	buildResumeDiff,
	injectResumeDiffSystemReminder,
	mergeResumeContextIntoSessionMeta,
	prependCurrentStartupSystemMessage,
	stripResumeDiffSystemMessages,
	stripStartupSystemMessages,
} from "./resume-context";
import {
	isAbortLikeError,
	isTrackedRunEvent,
	logCompactionSnapshot,
	logRunDebug,
	normalizeToolCallHistory,
	summarizeRunEvent,
} from "./run-debug";
import {
	AttachmentAdmissionError,
	isRunInputEmpty,
	type NormalizedRunInput,
	normalizeRunInput,
	resolveRunInputAttachments,
	runAttachmentIds,
	runInputLengthForDebug,
	type UnresolvedRunInput,
} from "./run-input";
import { buildCallRunMetrics } from "./run-metrics";
import {
	createTextDeltaCoalescer,
	isStreamDeltaEvent,
} from "./text-delta-coalescer";
import {
	sendAgentEvent,
	sendError,
	sendRunContext,
	sendRunMetrics,
	sendRunStatus,
	sendRunSummary,
} from "./transport";

export type RunHandlersDeps = {
	state: RuntimeState;
	getAgent: () => Promise<Agent>;
	log: (message: string) => void;
	runEventStoreFactory: RunEventStoreFactory;
	sessionStateStore: SessionStateStore;
	appendSession: (record: SessionRecord) => void;
	beforeRunStart?: () => Promise<void>;
	drainMcpReminders?: () => string[];
	goalStore?: SessionGoalStore;
};

const nowIso = (): string => new Date().toISOString();
const SESSION_STATE_SAVE_DEBOUNCE_MS = 1500;
const SESSION_WORKSPACE_ROOT_META_KEY = "codelia_workspace_root";

type UnconsumedSteerIds = Pick<
	RunStatusNotify,
	"unconsumed_steer_ids" | "unconsumed_client_steer_ids"
>;

const collectUnconsumedSteers = (
	steers: readonly PendingRunSteer[],
	releaseAttachments: (steerId: string) => void,
): UnconsumedSteerIds | undefined => {
	const seenSteerIds = new Set<string>();
	const unconsumedSteerIds: string[] = [];
	const unconsumedClientSteerIds: string[] = [];
	for (const steer of steers) {
		if (seenSteerIds.has(steer.steer_id)) continue;
		seenSteerIds.add(steer.steer_id);
		unconsumedSteerIds.push(steer.steer_id);
		if (steer.client_steer_id !== undefined)
			unconsumedClientSteerIds.push(steer.client_steer_id);
		releaseAttachments(steer.steer_id);
	}
	if (unconsumedSteerIds.length === 0) {
		return undefined;
	}
	return {
		unconsumed_steer_ids: unconsumedSteerIds,
		...(unconsumedClientSteerIds.length
			? { unconsumed_client_steer_ids: unconsumedClientSteerIds }
			: {}),
	};
};

const correlateAppliedSteer = (
	event: AgentEvent,
	polledSteers: readonly PendingRunSteer[],
): { confirmedIndex: number; forwardedEvent: AgentEvent } => {
	if (event.type !== "steer_applied")
		return { confirmedIndex: -1, forwardedEvent: event };
	const confirmedIndex = polledSteers.findIndex(
		(steer) => steer.steer_id === event.steer_id,
	);
	const clientSteerId = polledSteers[confirmedIndex]?.client_steer_id;
	const forwardedEvent =
		clientSteerId === undefined
			? event
			: { ...event, client_steer_id: clientSteerId };
	return { confirmedIndex, forwardedEvent };
};

const parseSteerInput = (
	input: RunSteerParams["input"],
): { value: UnresolvedRunInput } | { error: string } => {
	let value: UnresolvedRunInput;
	try {
		value = normalizeRunInput(input, "run.steer");
	} catch (error) {
		return { error: String(error) };
	}
	if (isRunInputEmpty(value))
		return { error: "run.steer input must not be empty" };
	return { value };
};

const registerRunTools = (tools: Tool[], wrap?: (tool: Tool) => Tool): Tool[] =>
	tools.map((tool) => {
		const registered = wrap?.(tool);
		if (!registered || !isSecuredRuntimeTool(registered))
			throw new Error(
				`Runtime approval registration unavailable for ${tool.name}`,
			);
		return registered;
	});

const createSessionAppender = (
	store: SessionStore,
	onError: (error: unknown, record: SessionRecord) => void,
): ((record: SessionRecord) => void) => {
	let chain = Promise.resolve();
	return (record: SessionRecord): void => {
		chain = chain
			.then(() => store.append(record))
			.catch((error) => {
				onError(error, record);
			});
	};
};

const buildSessionState = (
	sessionId: string,
	runId: string,
	messages: SessionState["messages"],
	invokeSeq?: number,
	meta?: Record<string, unknown>,
): SessionState => ({
	schema_version: 1,
	session_id: sessionId,
	updated_at: nowIso(),
	run_id: runId,
	invoke_seq: invokeSeq,
	messages,
	meta,
});

const toMetaObject = (value: unknown): Record<string, unknown> | undefined => {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	return { ...(value as Record<string, unknown>) };
};

const mergeWorkspaceRootIntoSessionMeta = (
	meta: Record<string, unknown> | undefined,
	workspaceRoot: string | undefined,
): Record<string, unknown> | undefined => {
	const nextMeta = meta ? { ...meta } : {};
	const trimmedWorkspaceRoot = workspaceRoot?.trim();
	if (trimmedWorkspaceRoot) {
		nextMeta[SESSION_WORKSPACE_ROOT_META_KEY] = trimmedWorkspaceRoot;
	} else {
		delete nextMeta[SESSION_WORKSPACE_ROOT_META_KEY];
	}
	return Object.keys(nextMeta).length > 0 ? nextMeta : undefined;
};

export const resolveSessionWorkspaceRoot = (
	state: Pick<
		RuntimeState,
		| "lastUiContext"
		| "agentsResolver"
		| "runtimeSandboxRoot"
		| "runtimeWorkingDir"
	>,
): string | undefined =>
	state.lastUiContext?.workspace_root ??
	state.agentsResolver?.getRootDir() ??
	state.runtimeSandboxRoot ??
	state.runtimeWorkingDir ??
	undefined;

type PendingLlmRequest = {
	ts: string;
	startedAtMs: number;
	provider?: string;
	model: string;
};

const OPENAI_AUTO_WS_FALLBACK_WARNING =
	"Warning: OpenAI websocket auto mode fell back to HTTP. Continuing this run over HTTP.";

const shouldEmitOpenAiWsFallbackWarning = (providerMeta: unknown): boolean => {
	if (
		!providerMeta ||
		typeof providerMeta !== "object" ||
		Array.isArray(providerMeta)
	) {
		return false;
	}
	const meta = providerMeta as Record<string, unknown>;
	return (
		meta.transport === "http_stream" &&
		meta.websocket_mode === "auto" &&
		meta.fallback_used === true
	);
};

export const createRunHandlers = ({
	state,
	getAgent,
	log,
	runEventStoreFactory,
	sessionStateStore,
	appendSession,
	beforeRunStart,
	drainMcpReminders,
	goalStore,
}: RunHandlersDeps): {
	handleGoal: (
		id: string,
		method: GoalMethod | "goal.continue",
		params: unknown,
	) => Promise<void>;
	handleRunStart: (id: string, params: RunStartParams) => Promise<void>;
	handleRunSteer: (id: string, params: RunSteerParams) => Promise<void>;
	handleRunCancel: (id: string, params: RunCancelParams) => void;
	handleSessionOpen: (id: string, params: SessionOpenParams) => Promise<void>;
	afterSessionOpen: <T>(task: () => Promise<T>) => Promise<T>;
	serializeSessionChange: (action: () => Promise<void>) => Promise<void>;
	clearBoundSession: () => void;
	cancelActiveRun: () => Promise<void>;
} => {
	let runAdmissionClosed = false;
	let runCompletion = Promise.resolve();
	let activeRunAbort: {
		runId: string;
		controller: AbortController;
		agent: Agent;
		toolChoice?: ToolChoice;
	} | null = null;
	const steerAttachments = new Map<
		string,
		{ ids: string[]; release: () => void }
	>();
	const releaseSteerAttachments = (steerId: string): void => {
		steerAttachments.get(steerId)?.release();
		steerAttachments.delete(steerId);
	};
	let runStartQueue = Promise.resolve();
	const goals = goalStore
		? new GoalController(state, goalStore, sessionStateStore, () =>
				resolveSessionWorkspaceRoot(state),
			)
		: undefined;
	const serializeAdmission = (action: () => Promise<void>): Promise<void> => {
		const admit = () => state.withAdmissionLock(action);
		const queued = runStartQueue.then(admit);
		// Keep the queue tail settled so one rejected admission does not stall later
		// runs; callers still observe the rejection through the returned `queued`.
		runStartQueue = queued.catch(() => undefined);
		return queued;
	};
	let runSteerQueue = Promise.resolve();
	let sessionOpenSettled = Promise.resolve();
	const reviewRunInput = (input: RunStartParams["input"]) =>
		reviewIntentText(input, {
			tuiShellPrefix: state.lastClientInfo?.name === "codelia-tui",
		});

	const normalizeRuntimeAgentHistory = (
		label: string,
		runtimeAgent: Agent,
	): void => {
		const currentMessages = runtimeAgent.getHistoryMessages();
		const normalizedMessages = normalizeToolCallHistory(currentMessages);
		if (normalizedMessages !== currentMessages) {
			runtimeAgent.replaceHistoryMessages(normalizedMessages);
			log(`${label} normalized history`);
		}
	};

	const normalizeRestoredSessionMessages = (
		messages: SessionState["messages"],
		sessionId: string,
	): SessionState["messages"] => {
		const normalizedMessages = normalizeToolCallHistory(messages);
		if (normalizedMessages !== messages) {
			log(`session restore normalized history ${sessionId}`);
		}
		return normalizedMessages;
	};

	const restoreSessionHistoryIntoAgent = async (options: {
		runtimeAgent: Agent;
		resumeState: SessionState;
		sessionId: string;
	}): Promise<void> => {
		const restoredMessages = Array.isArray(options.resumeState.messages)
			? options.resumeState.messages
			: [];
		const messages = normalizeRestoredSessionMessages(
			stripStartupSystemMessages(
				stripResumeDiffSystemMessages(restoredMessages),
			),
			options.sessionId,
		);
		const resumeDiff = await buildResumeDiff(options.resumeState.meta, state);
		const restoredWithCurrentStartup = prependCurrentStartupSystemMessage(
			messages,
			state.systemPrompt,
		);
		options.runtimeAgent.replaceHistoryMessages(
			resumeDiff?.changed
				? injectResumeDiffSystemReminder(
						restoredWithCurrentStartup,
						resumeDiff.systemReminder,
					)
				: restoredWithCurrentStartup,
		);
	};

	const emitRunStatus = (
		runId: string,
		status: "running" | "completed" | "cancelled" | "error",
		message?: string,
		error?: RunStatusNotify["error"],
		extras?: UnconsumedSteerIds,
	): void => {
		sendRunStatus(state, runId, status, message, error, extras);
		const suffix = message ? ` message=${message}` : "";
		logRunDebug(log, runId, `status=${status} sent${suffix}`);
		appendSession({
			type: "run.status",
			run_id: runId,
			ts: nowIso(),
			status,
			...(message ? { message } : {}),
		});
	};

	const emitRunEnd = (
		runId: string,
		outcome: "completed" | "cancelled" | "error",
		final?: string,
	): void => {
		appendSession({
			type: "run.end",
			run_id: runId,
			ts: nowIso(),
			outcome,
			...(final !== undefined ? { final } : {}),
		});
	};

	const rejectDeletedSession = (id: string, sessionId: string): void => {
		if (sessionId === state.sessionId) clearBoundSession();
		sendError(id, {
			code: RPC_ERROR_CODE.SESSION_NOT_FOUND,
			message: "Session deleted. Start a new session or open another one.",
		});
	};

	const rejectSessionCheck = (id: string): void => {
		sendError(id, {
			code: RPC_ERROR_CODE.SESSION_LOAD_FAILED,
			message: "Unable to verify session availability. Try again later.",
		});
	};

	const handleRunStart = (
		id: string,
		params: RunStartParams,
		continuation?: unknown,
	): Promise<void> => {
		let releaseSession: (() => void) | undefined;
		const releaseGuard = (release: (() => void) | undefined): void => {
			try {
				release?.();
			} catch (error) {
				// Admission or completion already has its own result. A leftover
				// marker conservatively blocks deletion until process exit.
				log(`Session run guard cleanup failed: ${String(error)}`);
			}
		};
		const finishGuardedRun = (
			runId: string,
			release: (() => void) | undefined,
		) => {
			// An observer of the idle transition must never see our guard.
			releaseGuard(release);
			state.finishRun(runId);
		};
		let admittedRunId: string | null = null;
		let responseSent = false;
		let admittedGoal: GoalRun | undefined;
		const rejectIfShuttingDown = (): boolean => {
			if (!runAdmissionClosed) return false;
			sendError(id, {
				code: RPC_ERROR_CODE.USER_CANCELLED,
				message: "runtime is shutting down",
			});
			return true;
		};
		if (rejectIfShuttingDown()) return Promise.resolve();
		const run = async (): Promise<void> => {
			if (rejectIfShuttingDown()) return;
			// Keep this run's mode even if the connection closes during a hook.
			const clientMode = state.connection.clientMode;
			const terminalHookOptions = {
				awaitCompletion: clientMode === "headless",
				maxWaitMs: 5_000,
			};
			let offer: GoalOffer | undefined;
			if (continuation !== undefined && goals) {
				try {
					offer = goals.validateOffer(continuation);
				} catch (error) {
					goals.reject(id, error);
					return;
				}
			}
			let initialInput: UnresolvedRunInput;
			try {
				initialInput = normalizeRunInput(params.input);
			} catch (error) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: String(error),
				});
				return;
			}
			const attachmentIds = runAttachmentIds(initialInput);
			if (params.force_compaction && attachmentIds.length > 0) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: "A compaction run cannot admit new attachments",
				});
				return;
			}

			if (beforeRunStart) {
				try {
					await beforeRunStart();
				} catch (error) {
					sendError(id, {
						code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
						message: `startup onboarding failed: ${String(error)}`,
					});
					return;
				}
			}
			if (rejectIfShuttingDown()) return;

			if (state.activeRunId) {
				sendError(id, {
					code: RPC_ERROR_CODE.RUNTIME_BUSY,
					message: "runtime busy",
				});
				return;
			}

			const requestedSessionId = params.session_id?.trim() || undefined;
			let resumeState: SessionState | null = null;
			const previousSessionId = state.sessionId;
			const previousModelOverride = state.sessionModelOverride;
			const freshSession = !requestedSessionId && !previousSessionId;
			let sessionId =
				requestedSessionId ?? state.sessionId ?? state.nextSessionId();
			let loadedSessionState = false;
			if (requestedSessionId && requestedSessionId !== state.sessionId) {
				try {
					resumeState = await sessionStateStore.load(requestedSessionId);
				} catch (error) {
					sendError(id, {
						code: RPC_ERROR_CODE.SESSION_LOAD_FAILED,
						message: `session load failed: ${String(error)}`,
					});
					return;
				}
				if (!resumeState) {
					sendError(id, {
						code: RPC_ERROR_CODE.SESSION_NOT_FOUND,
						message: "session not found",
					});
					return;
				}
			} else if (state.sessionId) {
				try {
					resumeState = await sessionStateStore.load(state.sessionId);
				} catch (error) {
					sendError(id, {
						code: RPC_ERROR_CODE.SESSION_LOAD_FAILED,
						message: `session reload failed: ${String(error)}`,
					});
					return;
				}
			}
			if (sessionStateStore instanceof SessionStateStoreImpl) {
				// An unsaved draft can also return null from load. Only a retired
				// ID invalidates the bound Agent. Check again under the delete lock
				// after loading, before any asynchronous Agent or attachment setup.
				let release: (() => void) | null;
				try {
					release = await sessionStateStore.acquireRunGuard(sessionId);
				} catch {
					return rejectSessionCheck(id);
				}
				if (!release) return rejectDeletedSession(id, sessionId);
				releaseSession = release;
			}
			if (resumeState)
				applySessionModelOverrideFromMeta(state, resumeState.meta);

			const modelOverrideChanged =
				JSON.stringify(state.sessionModelOverride) !==
				JSON.stringify(previousModelOverride);
			const restorePreviousModel = () => {
				state.sessionModelOverride = previousModelOverride;
				if (modelOverrideChanged) state.invalidateAgentCache("session");
			};

			if (resumeState?.meta?.codelia_subagent) {
				restorePreviousModel();
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: "Delegated sessions cannot be resumed as a root run",
				});
				return;
			}
			let runtimeAgent: Agent;
			let normalizedInput: NormalizedRunInput;
			try {
				// Direct run.start can bind a saved model or switch sessions before session.open.
				const switchingSession = Boolean(
					requestedSessionId && requestedSessionId !== state.sessionId,
				);
				if (modelOverrideChanged) state.invalidateAgentCache("session");
				else if (switchingSession) state.agent = null;
				runtimeAgent = await getAgent();
				normalizedInput = await resolveRunInputAttachments(initialInput, {
					service: state.attachments,
					sessionId,
					allowDraft: freshSession,
					canReadAttachment: state.canReadAttachment,
					canUseVision: () => runtimeAgent.canUseVisualAttachments(),
					canPersistInlineImages: !!state.prepareRunImages,
					toolChoice: params.tool_choice,
				});
				if (!params.force_compaction && state.prepareRunImages) {
					normalizedInput = await state.prepareRunImages(normalizedInput);
				}
			} catch (error) {
				restorePreviousModel();
				sendError(id, {
					code:
						error instanceof AttachmentAdmissionError
							? RPC_ERROR_CODE.INVALID_PARAMS
							: RPC_ERROR_CODE.RUNTIME_INTERNAL,
					message: error instanceof Error ? error.message : String(error),
				});
				return;
			}
			if (rejectIfShuttingDown()) {
				restorePreviousModel();
				return;
			}
			const runId = state.nextRunId();
			let clientTools: ReturnType<typeof createClientToolAdapters>;
			try {
				clientTools = createClientToolAdapters({
					runId,
					tools: params.tools,
					state,
					existingTools: state.tools ?? [],
				});
			} catch (error) {
				restorePreviousModel();
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: String(error),
				});
				return;
			}
			try {
				clientTools = registerRunTools(clientTools, state.wrapClientTool);
			} catch (error) {
				restorePreviousModel();
				throw error;
			}
			if (attachmentIds.length > 0) {
				try {
					await state.attachments?.claim(attachmentIds, sessionId, {
						allowDraft: freshSession,
					});
				} catch {
					restorePreviousModel();
					sendError(id, {
						code: RPC_ERROR_CODE.INVALID_PARAMS,
						message:
							"Could not claim the attachments for this conversation. Upload them again.",
					});
					return;
				}
			}
			if (resumeState && sessionStateStore.updateMetadata)
				await sessionStateStore.updateMetadata(sessionId, { archived: false });
			normalizeRuntimeAgentHistory("run.start preflight", runtimeAgent);
			if (requestedSessionId && requestedSessionId !== state.sessionId) {
				await restoreSessionHistoryIntoAgent({
					runtimeAgent,
					resumeState: resumeState as SessionState,
					sessionId: requestedSessionId,
				});
				sessionId = requestedSessionId;
				state.attachments?.discardDraft();
				state.sessionId = sessionId;
				loadedSessionState = true;
			} else if (
				state.sessionId &&
				runtimeAgent.getHistoryMessages().length === 0
			) {
				if (resumeState) {
					await restoreSessionHistoryIntoAgent({
						runtimeAgent,
						resumeState,
						sessionId: state.sessionId,
					});
					loadedSessionState = true;
				}
			} else if (!state.sessionId) {
				state.attachments?.bindDraft(sessionId);
				state.sessionId = sessionId;
			}
			const switchedSession = previousSessionId !== sessionId;
			if (switchedSession) goals?.disarm();
			if (loadedSessionState && resumeState) {
				const restoredTodos = readTodosFromSessionMeta(resumeState.meta);
				if (restoredTodos.length > 0) {
					setTodosForSession(sessionId, restoredTodos);
				} else {
					clearTodosForSession(sessionId);
				}
				state.sessionMeta = toMetaObject(resumeState.meta) ?? null;
			} else if (switchedSession) {
				clearTodosForSession(sessionId);
				state.sessionMeta = null;
			}
			const runMeta = toMetaObject(params.meta);
			if (runMeta) {
				state.sessionMeta = {
					...(state.sessionMeta ?? {}),
					...runMeta,
				};
			}

			if (goals?.enabled) {
				try {
					admittedGoal = await goals.reserve(
						sessionId,
						runId,
						offer,
						params.force_compaction === true,
					);
					if (admittedGoal && !goals.canStart(admittedGoal)) {
						await goals.finish(admittedGoal, "cancelled", true);
						throw new Error("Goal was paused before launch.");
					}
				} catch (error) {
					goals.reject(id, error);
					return;
				}
			}
			const goalTools =
				goals && admittedGoal && !admittedGoal.compaction
					? goals.tools(admittedGoal)
					: [];
			if (
				admittedGoal &&
				state.tools?.some((tool) =>
					goalTools.some((goalTool) => goalTool.name === tool.name),
				)
			)
				throw new Error("Goal tool name conflicts with a runtime tool.");
			const managedGoalTools = registerRunTools(goalTools, state.wrapGoalTool);
			const startedAt = nowIso();
			const goalContinuation = offer ? admittedGoal : undefined;
			const goalSteers = goalContinuation?.approvalSteers;
			const objectiveIndex =
				goalContinuation?.approvalObjectiveAfterSteers ?? 0;
			const approvalInput =
				params.force_compaction || goalSteers === null
					? undefined
					: goalContinuation
						? reviewIntentText({
								type: "text",
								text: goalContinuation.goal.objective,
							})
						: reviewRunInput(params.input);
			const approvalScope =
				state.effectiveEnvironment.sourcePreset === "tui-local"
					? approvalHistoryScope(
							state.runtimeSandboxRoot ?? state.runtimeWorkingDir,
							state.runtimeWorkingDir,
						)
					: undefined;
			if (rejectIfShuttingDown()) {
				if (goals && admittedGoal)
					await goals.finish(admittedGoal, "cancelled", true);
				return;
			}
			state.beginRun(
				runId,
				params.ui_context ?? state.lastUiContext,
				approvalInput,
				runtimeAgent,
				approvalScope && sessionStateStore.readApprovalContext
					? async ({ user_message_id, proposal_message_id }, scope) =>
							(await sessionStateStore.readApprovalContext?.(sessionId, {
								...scope,
								userMessageId: user_message_id,
								proposalMessageId: proposal_message_id,
							})) ?? null
					: undefined,
				goalSteers
					? {
							beforeObjective: goalSteers.slice(0, objectiveIndex),
							afterObjective: goalSteers.slice(objectiveIndex),
						}
					: undefined,
			);
			admittedRunId = runId;
			const runAbortController = new AbortController();
			state.activeRunSignal = runAbortController.signal;
			activeRunAbort = {
				runId,
				controller: runAbortController,
				agent: runtimeAgent,
				toolChoice: params.tool_choice,
			};
			const sessionStore = runEventStoreFactory.create({ runId, startedAt });
			const sessionAppenderRaw = createSessionAppender(
				sessionStore,
				(error, record) => {
					log(`session-store error (${record.type}): ${String(error)}`);
				},
			);
			const pendingLlmRequests = new Map<number, PendingLlmRequest>();
			const toolNamesByCallId = new Map<string, string>();
			let pendingRetryCount = 0;
			let pendingRetryWaitMs = 0;
			let activeRetry: { startedAtMs: number; plannedMs: number } | null = null;
			const settleActiveRetryWait = (interrupted: boolean): void => {
				if (!activeRetry) return;
				const { startedAtMs, plannedMs } = activeRetry;
				activeRetry = null;
				const waitMs = interrupted
					? Math.min(
							plannedMs,
							Math.max(0, Math.round(performance.now() - startedAtMs)),
						)
					: plannedMs;
				pendingRetryWaitMs += waitMs;
				state.telemetry.recordRetryWait(runId, waitMs);
			};
			const runStartedAtMs = performance.now();
			state.telemetry.beginRun(runId);
			let openAiWsFallbackWarningShown = false;
			// Provisional deltas only for clients that opted in; never persisted.
			const streamDeltas = state.uiCapabilities?.supports_text_delta === true;
			const deltaCoalescer = streamDeltas
				? createTextDeltaCoalescer({
						send: (event) => {
							if (!state.cancelRequested) sendAgentEvent(state, runId, event);
						},
					})
				: null;
			const emitOpenAiWsFallbackWarning = (): void => {
				if (openAiWsFallbackWarningShown) {
					return;
				}
				openAiWsFallbackWarningShown = true;
				deltaCoalescer?.flush();
				try {
					const event = {
						type: "text" as const,
						content: OPENAI_AUTO_WS_FALLBACK_WARNING,
						timestamp: Date.now(),
					};
					const seq = sendAgentEvent(state, runId, event);
					if (seq !== null) {
						appendSession({
							type: "agent.event",
							run_id: runId,
							ts: nowIso(),
							seq,
							event,
						});
					}
				} catch (error) {
					openAiWsFallbackWarningShown = false;
					log(`openai ws fallback warning emit failed: ${String(error)}`);
				}
			};
			const sessionAppend = (record: SessionRecord): void => {
				try {
					if (record.type === "llm.request") {
						const modelName =
							record.model?.name ?? record.input.model ?? "unknown";
						pendingLlmRequests.set(record.seq, {
							ts: record.ts,
							startedAtMs: performance.now(),
							provider: record.model?.provider,
							model: modelName,
						});
					}
					if (record.type === "llm.response") {
						settleActiveRetryWait(false);
						const request = pendingLlmRequests.get(record.seq);
						pendingLlmRequests.delete(record.seq);
						const latencyMs = request
							? Math.max(0, Math.round(performance.now() - request.startedAtMs))
							: 0;
						const route = state.reviewChatRoute;
						const retryCount = pendingRetryCount;
						const retryWaitMs = pendingRetryWaitMs;
						pendingRetryCount = 0;
						pendingRetryWaitMs = 0;
						const metrics = buildCallRunMetrics({
							record,
							request,
							latencyMs,
							metered: route?.kind === "builtin" && route.metered === true,
							getModelCost: (modelName) => runtimeAgent.getModelCost(modelName),
							retryCount,
							retryWaitMs,
							context: runtimeAgent.getContextSnapshot(),
						});
						state.telemetry.recordLlmCall(metrics);
						sendRunMetrics(state, {
							...metrics,
							session: state.telemetry.getSessionSummary(),
						});
					}
				} catch (error) {
					log(`run metrics build/emit failed: ${String(error)}`);
				}
				if (
					record.type === "llm.response" &&
					shouldEmitOpenAiWsFallbackWarning(record.output.provider_meta)
				) {
					emitOpenAiWsFallbackWarning();
				}
				sessionAppenderRaw(record);
			};
			state.sessionAppend = sessionAppend;
			const startTitle = () => {
				if (
					!freshSession ||
					clientMode !== "interactive" ||
					offer ||
					params.force_compaction ||
					state.effectiveEnvironment.config.source !== "runtime-default"
				)
					return;
				const workspace =
					state.runtimeSandboxRoot ??
					state.effectiveEnvironment.workspace.root ??
					state.runtimeWorkingDir;
				if (!workspace || !sessionStateStore.replaceTitle) return;
				const route = state.reviewChatRoute;
				state.sessionTitle.start({
					agent: runtimeAgent,
					input: params.input,
					sessionId,
					workspace,
					store: sessionStateStore,
					signal: runAbortController.signal,
					log,
					metered: route?.kind === "builtin" && route.metered === true,
					onUsage: (call) => state.telemetry.recordUsage(runId, call),
				});
			};
			const session: AgentSession = {
				run_id: runId,
				session_id: sessionId,
				invoke_seq: resumeState?.invoke_seq,
				append: sessionAppend,
				...(sessionStateStore.appendMessages
					? {
							recordMessages: async (messages, origins) => {
								const provenance =
									approvalScope &&
									messages.map((message, index) =>
										approvalArchiveProvenance(
											message,
											origins?.[index],
											approvalScope,
											approvalInput,
											runId,
											(steerId) => state.approvalSteerText(runId, steerId),
										),
									);
								await sessionStateStore.appendMessages?.(
									sessionId,
									messages,
									provenance,
								);
								if (origins?.[0]?.source === "user_input") startTitle();
							},
						}
					: {}),
			};
			let modelConfig: Awaited<
				ReturnType<typeof resolveEffectiveModelConfig>
			> | null = null;
			try {
				const workingDir =
					state.lastUiContext?.cwd ?? state.runtimeWorkingDir ?? undefined;
				modelConfig = await resolveEffectiveModelConfig(state, workingDir);
			} catch (error) {
				log(`session header model config error: ${error}`);
			}
			if (rejectIfShuttingDown()) {
				if (goals && admittedGoal)
					await goals.finish(admittedGoal, "cancelled", true);
				activeRunAbort = null;
				finishGuardedRun(runId, releaseSession);
				releaseSession = undefined;
				return;
			}
			appendSession({
				type: "header",
				schema_version: 1,
				run_id: runId,
				session_id: sessionId,
				started_at: startedAt,
				client: state.lastClientInfo ?? undefined,
				server: { name: SERVER_NAME, version: SERVER_VERSION },
				model: modelConfig
					? {
							provider: modelConfig.provider,
							name: modelConfig.name,
							reasoning: modelConfig.reasoning,
							source: modelConfig.source,
							...(modelConfig.fast !== undefined
								? { fast: modelConfig.fast }
								: {}),
						}
					: undefined,
				prompts: state.systemPrompt
					? { system: state.systemPrompt }
					: undefined,
				tools: state.toolDefinitions
					? {
							definitions: [
								...state.toolDefinitions,
								...clientTools.map((tool) => tool.definition),
							],
							source: clientTools.length ? "runtime+client" : "runtime",
						}
					: undefined,
				runtime: {
					cwd: state.lastUiContext?.cwd,
					os: process.platform,
					arch: process.arch,
					version: SERVER_VERSION,
				},
				meta: {
					runtime_environment: state.effectiveEnvironment.summary,
				},
			});
			appendSession({
				type: "run.start",
				...(offer ? { source: "goal" as const } : {}),
				...(admittedGoal
					? {
							goal: {
								goal_id: admittedGoal.goal.goal_id,
								revision: admittedGoal.goal.revision,
								activation_id: admittedGoal.goal.activation_id,
								...(offer ? { continuation_id: offer.continuation_id } : {}),
							},
						}
					: {}),
				run_id: runId,
				session_id: sessionId,
				ts: nowIso(),
				input:
					Array.isArray(normalizedInput) &&
					normalizedInput.some(
						(part) =>
							part.type === "image_ref" || part.type === "attachment_ref",
					)
						? { type: "parts", parts: normalizedInput }
						: params.input.type === "text"
							? params.input
							: {
									type: "parts",
									parts: params.input.parts.filter(
										(part) => part.type !== "attachment_ref",
									),
								},
				ui_context: params.ui_context,
				meta: params.meta,
			});
			const result: RunStartResult = {
				run_id: runId,
				session_id: sessionId,
				...(sessionStore.filePath
					? { session_log_path: sessionStore.filePath }
					: {}),
			};
			sendRequestResult("run.start", id, result);
			responseSent = true;
			log(`run.start ${runId}`);
			emitRunStatus(runId, "running");

			const releaseOnCompletion = releaseSession;
			releaseSession = undefined;
			runCompletion = (async () => {
				let finalResponse: string | undefined;
				let finalTerminationReason:
					| "normal"
					| "max_steps"
					| "permission_stop_turn" = "normal";
				let outcome: "completed" | "cancelled" | "error" = "error";
				let sessionSaveChain = Promise.resolve(true);
				let lastSessionSaveAt = 0;
				const polledUnconfirmedSteers: PendingRunSteer[] = [];
				const emitRunSummary = (): void => {
					try {
						settleActiveRetryWait(true);
						const runSummary = state.telemetry.getRunSummary();
						if (!runSummary) return;
						sendRunSummary(state, {
							run_id: runId,
							duration_ms: Math.max(
								0,
								Math.round(performance.now() - runStartedAtMs),
							),
							run: runSummary,
							session: state.telemetry.getSessionSummary(),
						});
					} catch (error) {
						log(`run summary emit failed: ${String(error)}`);
					}
				};
				const buildTerminalStatusExtras = ():
					| UnconsumedSteerIds
					| undefined => {
					state.closeRunSteers(runId);
					const remainingSteers = state.drainRunSteers(runId);
					if (goals && admittedGoal && polledUnconfirmedSteers.length)
						goals.recordApprovalSteer(admittedGoal, undefined);
					const extras = collectUnconsumedSteers(
						[...polledUnconfirmedSteers, ...remainingSteers],
						releaseSteerAttachments,
					);
					polledUnconfirmedSteers.length = 0;
					return extras;
				};
				const queueSessionSave = (reason: string): Promise<boolean> => {
					sessionSaveChain = sessionSaveChain
						.then(async () => {
							if (!sessionId) return false;
							const messages = runtimeAgent.getHistoryMessages();
							const snapshotMessages = normalizeToolCallHistory(
								stripStartupSystemMessages(
									stripResumeDiffSystemMessages(messages),
								),
							);
							if (snapshotMessages !== messages) {
								logRunDebug(
									log,
									runId,
									`session.save normalized reason=${reason}`,
								);
							}
							const sessionMeta = mergeTodosIntoSessionMeta(
								state.sessionMeta ?? undefined,
								getTodosForSession(sessionId),
							);
							const sessionMetaWithModelOverride =
								mergeSessionModelOverrideIntoMeta(
									sessionMeta,
									state.sessionModelOverride,
								);
							const workspaceRoot = resolveSessionWorkspaceRoot(state);
							const sessionMetaWithWorkspace =
								mergeWorkspaceRootIntoSessionMeta(
									sessionMetaWithModelOverride,
									workspaceRoot,
								);
							const sessionMetaWithResumeContext =
								mergeResumeContextIntoSessionMeta(
									sessionMetaWithWorkspace,
									state,
								);
							let contextUsage: ReturnType<Agent["getContextUsage"]> | null =
								null;
							if (typeof runtimeAgent.getContextUsage === "function") {
								try {
									contextUsage = runtimeAgent.getContextUsage();
								} catch (error) {
									// Derived snapshot: never skip persisting session history if estimation fails.
									log(`session.save context usage failed: ${String(error)}`);
								}
							}
							const sessionMetaWithContextUsage =
								mergeContextUsageIntoSessionMeta(
									sessionMetaWithResumeContext,
									contextUsage,
								);
							const snapshot = buildSessionState(
								sessionId,
								runId,
								snapshotMessages,
								session.invoke_seq,
								sessionMetaWithContextUsage,
							);
							await sessionStateStore.save(snapshot);
							if (state.sessionId === sessionId) {
								state.sessionMeta = sessionMetaWithContextUsage ?? null;
							}
							logRunDebug(log, runId, `session.save ${reason}`);
							return true;
						})
						.catch((error) => {
							log(`Error: session-state save failed: ${String(error)}`);
							return false;
						});
					return sessionSaveChain;
				};
				const maybeDebouncedSessionSave = (): void => {
					const now = Date.now();
					if (now - lastSessionSaveAt < SESSION_STATE_SAVE_DEBOUNCE_MS) {
						return;
					}
					lastSessionSaveAt = now;
					void queueSessionSave("debounced");
				};
				try {
					runAbortController.signal.throwIfAborted();
					logRunDebug(
						log,
						runId,
						`stream.start input_chars=${runInputLengthForDebug(normalizedInput)}`,
					);
					const pollMessages = async (): Promise<PolledMessage[]> => {
						if (runAbortController.signal.aborted || state.cancelRequested) {
							return [];
						}
						const hidden = state.subagentMessages
							? await state.subagentMessages(
									sessionId,
									runAbortController.signal,
								)
							: [];
						if (runAbortController.signal.aborted || state.cancelRequested) {
							return [];
						}
						const polled: PolledMessage[] = [];
						const drainedSteers = state.drainRunSteers(runId);
						polledUnconfirmedSteers.push(...drainedSteers);
						const attachmentsToClaim = drainedSteers.flatMap(
							(steer) => steerAttachments.get(steer.steer_id)?.ids ?? [],
						);
						if (attachmentsToClaim.length > 0) {
							try {
								await state.attachments?.claim(attachmentsToClaim, sessionId);
							} catch {
								throw new Error(
									"Could not apply the steered attachments. Upload them again for this conversation.",
								);
							}
							if (runAbortController.signal.aborted || state.cancelRequested)
								return [];
						}
						for (const steer of drainedSteers) {
							polled.push({
								kind: "steer",
								steer_id: steer.steer_id,
								content: steer.content,
							});
						}
						for (const message of hidden) {
							polled.push({ kind: "hidden", content: message });
						}
						for (const reminder of drainMcpReminders?.() ?? []) {
							polled.push({ kind: "hidden", content: reminder });
						}
						return polled;
					};
					const emitContextUsage = createRunContextUsageEmitter({
						state,
						runId,
						agent: runtimeAgent,
						log,
					});
					for await (const event of runtimeAgent.runStream(normalizedInput, {
						session,
						pollMessages,
						signal: runAbortController.signal,
						forceCompaction: params.force_compaction,
						tools: managedGoalTools.length
							? [
									...managedGoalTools,
									...(clientTools ?? []).filter(
										(tool) =>
											!goalTools.some((owned) => owned.name === tool.name),
									),
								]
							: clientTools,
						...(goals && admittedGoal
							? {
									runContext: `${offer ? "Continue work on the session goal" : "Session goal"} (follow newer user instructions): ${JSON.stringify(admittedGoal.goal.objective)}.`,
									runtimeInitiated: Boolean(offer),
									modelCallObserver: goals.observer(admittedGoal),
								}
							: {}),
						toolChoice: params.tool_choice as ToolChoice | undefined,
						...(streamDeltas ? { streamDeltas: true } : {}),
					})) {
						if (state.cancelRequested) {
							break;
						}
						if (isStreamDeltaEvent(event)) {
							deltaCoalescer?.push(event);
							continue;
						}
						// Pending deltas always precede any other event of the run.
						deltaCoalescer?.flush();
						if (event.type === "llm.retry") {
							settleActiveRetryWait(false);
							const delayMs = Math.max(0, event.delay_ms);
							pendingRetryCount += 1;
							state.telemetry.recordRetry(runId, 0);
							activeRetry = {
								startedAtMs: performance.now(),
								plannedMs: delayMs,
							};
						}
						if (event.type === "tool_call") {
							toolNamesByCallId.set(event.tool_call_id, event.tool);
						}
						if (event.type === "step_complete") {
							const toolName =
								toolNamesByCallId.get(event.step_id) ?? "unknown";
							toolNamesByCallId.delete(event.step_id);
							state.telemetry.recordToolComplete({
								run_id: runId,
								tool_call_id: event.step_id,
								tool: toolName,
								status: event.status,
								duration_ms: event.duration_ms,
								...(event.exec_duration_ms !== undefined
									? { exec_duration_ms: event.exec_duration_ms }
									: {}),
								...(event.approval_wait_ms !== undefined
									? { approval_wait_ms: event.approval_wait_ms }
									: {}),
								finished_at: nowIso(),
							});
						}
						if (event.type === "final") {
							finalResponse = event.content;
							if (event.termination_reason === "max_steps") {
								finalTerminationReason = "max_steps";
							} else if (event.termination_reason === "permission_denied") {
								finalTerminationReason = "permission_stop_turn";
							}
							await queueSessionSave("final");
						}
						if (event.type === "compaction_complete") {
							if (event.compacted) {
								state.telemetry.recordCompaction(runId, event.duration_ms ?? 0);
								if (state.sessionMeta) {
									delete state.sessionMeta[CONTEXT_USAGE_SESSION_META_KEY];
								}
							}
							logCompactionSnapshot(log, runId, runtimeAgent, event.compacted);
							if (event.compacted) await queueSessionSave("compaction");
						}
						if (isTrackedRunEvent(event.type)) {
							logRunDebug(
								log,
								runId,
								`event.received ${summarizeRunEvent(event)}`,
							);
						}
						const { confirmedIndex, forwardedEvent } = correlateAppliedSteer(
							event,
							polledUnconfirmedSteers,
						);
						const seq = sendAgentEvent(state, runId, forwardedEvent);
						if (
							seq !== null &&
							event.type === "steer_applied" &&
							confirmedIndex >= 0
						) {
							if (goals && admittedGoal)
								goals.recordApprovalSteer(
									admittedGoal,
									state.approvalSteerText(runId, event.steer_id),
								);
							state.confirmApprovalSteer(runId, event.steer_id);
							polledUnconfirmedSteers.splice(confirmedIndex, 1);
							releaseSteerAttachments(event.steer_id);
							if (approvalScope && sessionStateStore.confirmApprovalSteer) {
								try {
									await sessionStateStore.confirmApprovalSteer(
										sessionId,
										runId,
										event.steer_id,
									);
								} catch (error) {
									log(
										`Could not record applied Steer for historical approval: ${String(error)}`,
									);
								}
							}
						}
						if (isTrackedRunEvent(event.type)) {
							logRunDebug(
								log,
								runId,
								`event.sent ${event.type} seq=${seq === null ? "suppressed" : String(seq)}`,
							);
						}
						if (seq !== null) {
							appendSession({
								type: "agent.event",
								run_id: runId,
								ts: nowIso(),
								seq,
								event: forwardedEvent,
							});
						}
						emitContextUsage(event.type);
						const contextLeftPercent = runtimeAgent.getContextLeftPercent();
						if (
							contextLeftPercent !== null &&
							state.updateContextLeftPercent(contextLeftPercent)
						) {
							sendRunContext(state, runId, contextLeftPercent);
							appendSession({
								type: "run.context",
								run_id: runId,
								ts: nowIso(),
								context_left_percent: contextLeftPercent,
							});
						}
						maybeDebouncedSessionSave();
					}
					state.closeRunSteers(runId);
					deltaCoalescer?.dispose();
					if (state.cancelRequested) {
						normalizeRuntimeAgentHistory(`run.cancel ${runId}`, runtimeAgent);
					}
					await queueSessionSave("terminal");
					emitRunSummary();
					// Commit terminal outcome and close run.cancel admission before awaiting Stop hooks.
					state.beginFinalizeRun(runId);
					const status = state.cancelRequested ? "cancelled" : "completed";
					outcome = status;
					const stopTerminationReason =
						status === "cancelled"
							? "cancelled"
							: state.stopTurnRunId === runId
								? "permission_stop_turn"
								: finalTerminationReason;
					await state.hookRunner?.runStop(
						{
							outcome: status,
							terminationReason: stopTerminationReason,
							sandboxMode:
								state.appliedSandboxMode?.value ?? state.sandboxMode.value,
							sessionId,
							runId,
						},
						terminalHookOptions,
					);
					const terminalExtras = buildTerminalStatusExtras();
					emitRunStatus(runId, status, undefined, undefined, terminalExtras);
					emitRunEnd(
						runId,
						status === "completed" ? "completed" : "cancelled",
						finalResponse,
					);
				} catch (error) {
					state.closeRunSteers(runId);
					deltaCoalescer?.dispose();
					const err = error instanceof Error ? error : new Error(String(error));
					if (state.cancelRequested || isAbortLikeError(err)) {
						state.beginFinalizeRun(runId);
						outcome = "cancelled";
						normalizeRuntimeAgentHistory(`run.cancel ${runId}`, runtimeAgent);
						await queueSessionSave("cancelled");
						emitRunSummary();
						await state.hookRunner?.runStop(
							{
								outcome: "cancelled",
								terminationReason: "cancelled",
								sandboxMode:
									state.appliedSandboxMode?.value ?? state.sandboxMode.value,
								sessionId,
								runId,
							},
							terminalHookOptions,
						);
						const terminalExtras = buildTerminalStatusExtras();
						emitRunStatus(
							runId,
							"cancelled",
							err.message || "cancelled",
							undefined,
							terminalExtras,
						);
						emitRunEnd(runId, "cancelled", finalResponse);
						return;
					}
					state.beginFinalizeRun(runId);
					const safeFailure = normalizeRunFailure(err);
					logRunDebug(log, runId, `stream.error ${safeFailure.debugMessage}`);
					await queueSessionSave("error");
					emitRunSummary();
					const appliedMode =
						state.appliedSandboxMode?.value ?? state.sandboxMode.value;
					await state.hookRunner?.emitNotification(
						{
							notificationType: "run_error",
							title: "Run failed",
							message: safeFailure.statusMessage,
							sandboxMode: appliedMode,
							sessionId,
							runId,
						},
						terminalHookOptions,
					);
					await state.hookRunner?.runStop(
						{
							outcome: "error",
							terminationReason: "error",
							sandboxMode: appliedMode,
							sessionId,
							runId,
						},
						terminalHookOptions,
					);
					const terminalExtras = buildTerminalStatusExtras();
					emitRunStatus(
						runId,
						"error",
						safeFailure.statusMessage,
						safeFailure.statusError,
						terminalExtras,
					);
					appendSession({
						type: "run.error",
						run_id: runId,
						ts: nowIso(),
						error: safeFailure.error,
					});
					emitRunEnd(runId, "error");
				} finally {
					logRunDebug(log, runId, "stream.finally");
					buildTerminalStatusExtras();
					deltaCoalescer?.dispose();
					if (state.cancelRequested) {
						normalizeRuntimeAgentHistory(`run.cancel ${runId}`, runtimeAgent);
					}
					const saved = await queueSessionSave("finally");
					const goalRun = admittedGoal;
					const finalOutcome = state.cancelRequested
						? "cancelled"
						: outcome === "completed" && finalResponse === undefined
							? "error"
							: outcome;
					const goal =
						goals && goalRun
							? await goals
									.finish(goalRun, finalOutcome, saved)
									.catch((error: unknown) => {
										goals.stopAfterStorageFailure(goalRun);
										log(`goal accounting failed: ${String(error)}`);
										return null;
									})
							: null;
					if (activeRunAbort?.runId === runId) {
						activeRunAbort = null;
					}
					finishGuardedRun(runId, releaseOnCompletion);
					if (goal) goals?.ready(goal, runId);
				}
			})().catch(() => {
				log("run completion cleanup failed");
				if (activeRunAbort?.runId === runId) activeRunAbort = null;
				finishGuardedRun(runId, releaseOnCompletion);
			});
		};
		// Admission shares the state lock with idle-only management writes.
		return serializeAdmission(async () => {
			try {
				await run();
				return;
			} catch (error) {
				if (goals && admittedGoal) {
					await goals
						.finish(admittedGoal, "error", true)
						.catch((cleanupError: unknown) => {
							goals.disarm();
							log(`goal admission cleanup failed: ${String(cleanupError)}`);
						});
				}
				if (admittedRunId) {
					const runId = admittedRunId;
					if (activeRunAbort?.runId === runId) activeRunAbort = null;
					finishGuardedRun(runId, releaseSession);
					releaseSession = undefined;
					if (responseSent) {
						try {
							sendRunStatus(state, runId, "error", "runtime start failed");
						} catch {
							// The transport may already be unavailable.
						}
					}
				}
				throw error;
			} finally {
				// Early returns and failed admission still own the guard.
				releaseGuard(releaseSession);
			}
		});
	};

	const handleRunSteer = (
		id: string,
		params: RunSteerParams,
	): Promise<void> => {
		const runId =
			typeof params?.run_id === "string" ? params.run_id.trim() : "";
		if (!runId) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "run_id is required",
			});
			return Promise.resolve();
		}
		const clientSteerId = params.client_steer_id;

		const acknowledge = (steerId: string) =>
			sendRequestResult("run.steer", id, {
				ok: true,
				steer_id: steerId,
				...(clientSteerId !== undefined
					? { client_steer_id: clientSteerId }
					: {}),
			});
		const admitSteer = async (): Promise<void> => {
			const acceptedId =
				clientSteerId === undefined
					? undefined
					: state.acceptedRunSteerId(runId, clientSteerId);
			if (acceptedId) {
				acknowledge(acceptedId);
				return;
			}
			const input = parseSteerInput(params.input);
			if ("error" in input) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: input.error,
				});
				return;
			}
			const initialInput = input.value;
			if (!state.canSteerRun(runId)) {
				sendError(id, {
					code: RPC_ERROR_CODE.RUN_NOT_FOUND,
					message: "active run not found",
				});
				return;
			}
			const run = activeRunAbort?.runId === runId ? activeRunAbort : null;
			const sessionId = state.sessionId;
			const attachmentIds = runAttachmentIds(initialInput);
			let normalizedInput: NormalizedRunInput;
			try {
				if (attachmentIds.length > 0 && (!run || !sessionId))
					throw new AttachmentAdmissionError(
						"File attachments require an active conversation",
					);
				normalizedInput = await resolveRunInputAttachments(initialInput, {
					service: state.attachments,
					sessionId: sessionId ?? "",
					canReadAttachment: state.canReadAttachment,
					canUseVision: () => run?.agent.canUseVisualAttachments() === true,
					canPersistInlineImages: !!state.prepareRunImages,
					toolChoice: run?.toolChoice,
				});
				if (state.prepareRunImages)
					normalizedInput = await state.prepareRunImages(normalizedInput);
			} catch (error) {
				sendError(id, {
					code:
						error instanceof AttachmentAdmissionError
							? RPC_ERROR_CODE.INVALID_PARAMS
							: RPC_ERROR_CODE.RUNTIME_INTERNAL,
					message: error instanceof Error ? error.message : String(error),
				});
				return;
			}
			let releaseAttachments: (() => void) | undefined;
			if (attachmentIds.length > 0 && sessionId && state.canSteerRun(runId)) {
				try {
					releaseAttachments = await state.attachments?.pin(
						attachmentIds,
						sessionId,
					);
				} catch {
					sendError(id, {
						code: RPC_ERROR_CODE.INVALID_PARAMS,
						message:
							"Could not retain the attachments for this conversation. Upload them again.",
					});
					return;
				}
			}
			if (!state.canSteerRun(runId)) {
				releaseAttachments?.();
				sendError(id, {
					code: RPC_ERROR_CODE.RUN_NOT_FOUND,
					message: "active run ended before steer could be queued",
				});
				return;
			}
			const steerId = state.enqueueRunSteer(
				runId,
				normalizedInput,
				clientSteerId,
				reviewRunInput(params.input),
			);
			if (releaseAttachments)
				steerAttachments.set(steerId, {
					ids: attachmentIds,
					release: releaseAttachments,
				});
			acknowledge(steerId);
			logRunDebug(log, runId, `run.steer queued steer_id=${steerId}`);
		};

		const queued = runSteerQueue.then(admitSteer, admitSteer);
		runSteerQueue = queued.then(
			() => undefined,
			() => undefined,
		);
		return queued;
	};

	const interruptRun = (
		runId: string,
		reason = "cancelled by user",
	): boolean => {
		if (!state.cancelRun(runId)) return false;
		if (activeRunAbort?.runId === runId)
			activeRunAbort.controller.abort(new Error(reason));
		return true;
	};

	const cancelActiveRun = async (): Promise<void> => {
		runAdmissionClosed = true;
		state.sessionTitle.cancel();
		if (activeRunAbort)
			interruptRun(activeRunAbort.runId, "runtime disconnected");
		await runStartQueue;
		await runCompletion;
		await state.drainHooks(5_000);
	};

	const handleGoal = (
		id: string,
		method: GoalMethod | "goal.continue",
		raw: unknown,
	): Promise<void> => {
		if (!goals?.enabled) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "Goals are unavailable on this connection.",
			});
			return Promise.resolve();
		}
		// Structural check from the catalog. GoalController and validateOffer
		// keep their semantic schemas (trimming, bounds, offer matching).
		const parsed = parseRequestParams(method, raw);
		if (!parsed.ok) {
			sendError(id, parsed.error);
			return Promise.resolve();
		}
		if (method === "goal.continue") {
			const params = parsed.params as GoalContinueParams;
			return handleRunStart(
				id,
				{
					input: { type: "text", text: "" },
					session_id: params.session_id,
					tools: params.tools,
					ui_context: params.ui_context,
				},
				params,
			);
		}
		return goals.handle(
			id,
			method,
			parsed.params,
			serializeAdmission,
			interruptRun,
			(error) => log(`goal operation failed: ${String(error)}`),
		);
	};

	const handleRunCancel = (id: string, params: RunCancelParams): void => {
		if (interruptRun(params.run_id, params.reason)) {
			sendRequestResult("run.cancel", id, { ok: true });
			log(`run.cancel ${params.run_id} (${params.reason ?? "no reason"})`);
			return;
		}
		sendError(id, {
			code: RPC_ERROR_CODE.RUN_NOT_FOUND,
			message: "run not found",
		});
	};

	// Binds the runtime to an existing session without starting a run, so a
	// following session-scope `model.set` writes to it. Shares the run.start
	// queue so it never interleaves with run admission.
	const handleSessionOpen = (
		id: string,
		params: SessionOpenParams,
	): Promise<void> => {
		const sessionId = params?.session_id?.trim();
		// A session switch received during goal preflight revokes that pending
		// start before the asynchronous admission path can launch it.
		if (sessionId && sessionId !== state.sessionId && !state.activeRunId)
			goals?.disarm();
		const open = async (): Promise<void> => {
			if (!sessionId) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: "session_id is required",
				});
				return;
			}
			if (state.activeRunId) {
				sendError(id, {
					code: RPC_ERROR_CODE.RUNTIME_BUSY,
					message: "runtime busy",
				});
				return;
			}
			if (sessionId === state.sessionId) {
				if (sessionStateStore instanceof SessionStateStoreImpl) {
					let deleted: boolean;
					try {
						deleted = await sessionStateStore.isDeleted(sessionId);
					} catch {
						return rejectSessionCheck(id);
					}
					if (deleted) return rejectDeletedSession(id, sessionId);
				}
				sendRequestResult("session.open", id, {
					session_id: sessionId,
				} satisfies SessionOpenResult);
				return;
			}
			let opened: SessionState | null;
			try {
				opened = await sessionStateStore.load(sessionId);
			} catch (error) {
				sendError(id, {
					code: RPC_ERROR_CODE.SESSION_LOAD_FAILED,
					message: `session load failed: ${String(error)}`,
				});
				return;
			}
			if (!opened) {
				sendError(id, {
					code: RPC_ERROR_CODE.SESSION_NOT_FOUND,
					message: "session not found",
				});
				return;
			}
			if (opened.meta?.codelia_subagent) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: "Delegated sessions cannot be opened as a root session",
				});
				return;
			}
			state.attachments?.discardDraft();
			goals?.disarm();
			state.sessionId = sessionId;
			state.sessionMeta = toMetaObject(opened.meta) ?? null;
			state.sessionAppend = null;
			applySessionModelOverrideFromMeta(state, opened.meta);
			// Drop any previous session's history and model; the next run.start
			// restores this session's history into a fresh Agent.
			state.agent = null;
			sendRequestResult("session.open", id, {
				session_id: sessionId,
			} satisfies SessionOpenResult);
			log(`session.open ${sessionId}`);
		};
		const queued = runStartQueue.then(open, open);
		runStartQueue = queued.then(
			() => undefined,
			() => undefined,
		);
		sessionOpenSettled = runStartQueue;
		return queued;
	};

	// Runs `task` once every session.open received so far has finished, so a
	// model.set sent right after session.open applies to the opened session.
	const afterSessionOpen = <T>(task: () => Promise<T>): Promise<T> =>
		sessionOpenSettled.then(task);

	// Idle-only session management (session.delete) shares the session.open /
	// run.start queue and the admission lock, so it never interleaves with them.
	const serializeSessionChange = (
		action: () => Promise<void>,
	): Promise<void> => {
		const queued = serializeAdmission(action);
		sessionOpenSettled = runStartQueue;
		return queued;
	};

	// Unbinds the idle runtime from its session (deleted); the next run.start
	// starts a fresh session in a fresh Agent.
	const clearBoundSession = (): void => {
		const sessionId = state.sessionId;
		state.attachments?.discardDraft();
		goals?.disarm();
		if (sessionId) clearTodosForSession(sessionId);
		state.sessionId = null;
		state.sessionMeta = null;
		state.sessionAppend = null;
		if (state.sessionModelOverride) {
			state.sessionModelOverride = null;
			state.invalidateAgentCache("session");
		} else state.agent = null;
	};

	return {
		handleGoal,
		handleRunStart,
		handleRunSteer,
		handleRunCancel,
		handleSessionOpen,
		afterSessionOpen,
		serializeSessionChange,
		clearBoundSession,
		cancelActiveRun,
	};
};
