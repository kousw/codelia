import { createHash } from "node:crypto";
import type { ModelReasoningLevel } from "@codelia/shared-types";
import OpenAI, { type ClientOptions } from "openai";
import type {
	Response,
	ResponseCreateParamsBase,
	ResponseInput,
	ResponseStreamEvent,
	ResponseTextConfig,
} from "openai/resources/responses/responses";
import type { ResponsesWS } from "openai/resources/responses/ws";
import {
	OPENAI_DEFAULT_MODEL,
	OPENAI_DEFAULT_REASONING_EFFORT,
} from "../../models/openai";
import type { ChatInvokeCompletion } from "../../types/llm";
import type {
	BaseChatModel,
	ChatInvokeContext,
	ChatInvokeInput,
} from "../base";
import {
	classifyOpenAiCompatibleFailure,
	isAbortLikeProviderError,
	isProviderFailureError,
} from "../failures";
import {
	getProviderLogSettings,
	safeJsonStringify,
	sharedPrefixChars,
	writeProviderLogDump,
} from "../provider-log";
import { LlmStreamTiming } from "../stream-timing";
import {
	CodexMetadataCollector,
	CodexTurnState,
	isCodexBackend,
} from "./codex-metadata";
import { invokeOpenAiHttp } from "./http-transport";
import {
	getEmptyCompletionDebugPayload,
	getResponseStreamEventDebugPayload,
} from "./response-utils";
import {
	type ResponsesReasoningEffort,
	toSdkReasoningEffort,
} from "./responses-reasoning";
import {
	extractInstructions,
	toChatInvokeCompletion,
	toResponsesInput,
	toResponsesToolChoice,
	toResponsesTools,
} from "./serializer";
import {
	createOpenAiDeltaObserver,
	type OpenAiDeltaObserver,
} from "./stream-deltas";
import type {
	OpenAiRequestMeta,
	OpenAiResponsesWsLike,
	OpenAiWebsocketApiVersion,
	OpenAiWebsocketMode,
	OpenAiWsExecutionPlan,
	OpenAiWsInputMode,
	OpenAiTransportInvokeResult as TransportInvokeResult,
	WsConversationState,
} from "./transport-types";
import {
	OpenAiWsMessageTooLargeError,
	OpenAiWsTransport,
} from "./websocket-transport";

const PROVIDER_NAME = "openai" as const;
const DEFAULT_MODEL: string = OPENAI_DEFAULT_MODEL;
const DEFAULT_REASONING_EFFORT: ResponsesReasoningEffort =
	OPENAI_DEFAULT_REASONING_EFFORT;
const DEFAULT_REASONING_SUMMARY: "auto" | "concise" | "detailed" = "auto";
type OpenAITextVerbosity = Exclude<ResponseTextConfig["verbosity"], null>;

/** The SDK service-tier union can lag public OpenAI API additions. */
export type OpenAiServiceTier =
	| ResponseCreateParamsBase["service_tier"]
	| "ultrafast";

export type OpenAIInvokeOptions = Omit<
	ResponseCreateParamsBase,
	"model" | "input" | "tools" | "tool_choice" | "stream"
> & {
	reasoningEffort?: ResponsesReasoningEffort;
	textVerbosity?: OpenAITextVerbosity;
	serviceTier?: OpenAiServiceTier;
};

type OpenAIResponsesWsOptions = NonNullable<
	ConstructorParameters<typeof ResponsesWS>[1]
> & {
	headers?: Record<string, string>;
};

type ReasoningLevelMeta = {
	requested?: ModelReasoningLevel;
	applied?: ModelReasoningLevel;
	fallbackApplied?: boolean;
};

const getSessionIdHeaderValue = (
	promptCacheKey?: string,
): string | undefined => {
	return typeof promptCacheKey === "string" && promptCacheKey.length > 0
		? promptCacheKey
		: undefined;
};

const WS_SESSION_IDLE_TTL_MS = 10 * 60_000;
const WS_SESSION_DISABLE_TTL_MS = 60_000;

export type {
	OpenAiWebsocketApiVersion,
	OpenAiWebsocketMode,
} from "./transport-types";

export type ChatOpenAIOptions = {
	client?: OpenAI;
	clientOptions?: ClientOptions;
	model?: string;
	providerModel?: string;
	reasoningEffort?: ResponsesReasoningEffort;
	reasoningLevelRequested?: ModelReasoningLevel;
	reasoningLevelApplied?: ModelReasoningLevel;
	reasoningFallbackApplied?: boolean;
	textVerbosity?: OpenAITextVerbosity;
	serviceTier?: OpenAiServiceTier;
	websocketMode?: OpenAiWebsocketMode;
	websocketApiVersion?: OpenAiWebsocketApiVersion;
	createResponsesWs?: (
		client: OpenAI,
		options?: OpenAIResponsesWsOptions,
	) => OpenAiResponsesWsLike;
	websocketConnectTimeoutMs?: number;
	websocketResponseIdleTimeoutMs?: number;
};

export class ChatOpenAI
	implements BaseChatModel<typeof PROVIDER_NAME, OpenAIInvokeOptions>
{
	readonly provider: typeof PROVIDER_NAME = PROVIDER_NAME;
	readonly model: string;
	readonly classifyFailure = (error: unknown) =>
		classifyOpenAiCompatibleFailure(PROVIDER_NAME, error);
	private readonly providerModel: string;
	private readonly client: OpenAI;
	private readonly defaultReasoningEffort?: ResponsesReasoningEffort;
	private readonly reasoningLevelMeta: ReasoningLevelMeta;
	private readonly defaultTextVerbosity?: OpenAITextVerbosity;
	private readonly defaultServiceTier?: OpenAiServiceTier;
	private readonly websocketMode: OpenAiWebsocketMode;
	private readonly websocketApiVersion: OpenAiWebsocketApiVersion;
	private readonly wsTransport: OpenAiWsTransport;
	private debugInvokeSeq = 0;
	private lastDebugRequestPayload: string | null = null;
	private readonly wsStateBySessionKey = new Map<string, WsConversationState>();
	private readonly wsDisabledUntilBySessionKey = new Map<string, number>();
	private wsReconnectCount = 0;
	private readonly codexTurns = new Map<
		string,
		{ turnKey: string; routing: CodexTurnState }
	>();

	constructor(options: ChatOpenAIOptions = {}) {
		this.client =
			options.client ??
			new OpenAI({
				...(options.clientOptions ?? {}),
				maxRetries: options.clientOptions?.maxRetries ?? 0,
			});
		this.model = options.model ?? DEFAULT_MODEL;
		this.providerModel = options.providerModel ?? this.model;
		this.defaultReasoningEffort =
			options.reasoningEffort ?? DEFAULT_REASONING_EFFORT;
		this.reasoningLevelMeta = {
			requested: options.reasoningLevelRequested,
			applied: options.reasoningLevelApplied,
			fallbackApplied: options.reasoningFallbackApplied,
		};
		this.defaultTextVerbosity = options.textVerbosity;
		this.defaultServiceTier = options.serviceTier;
		this.websocketMode = options.websocketMode ?? "off";
		this.websocketApiVersion = options.websocketApiVersion ?? "v2";
		this.wsTransport = new OpenAiWsTransport({
			client: this.client,
			websocketApiVersion: this.websocketApiVersion,
			createResponsesWs: options.createResponsesWs,
			wsConnectTimeoutMs: options.websocketConnectTimeoutMs,
			wsResponseIdleTimeoutMs: options.websocketResponseIdleTimeoutMs,
		});
	}

	async ainvoke(
		input: ChatInvokeInput & { options?: OpenAIInvokeOptions },
		context?: ChatInvokeContext,
	): Promise<ChatInvokeCompletion> {
		const {
			messages,
			tools: toolDefs,
			toolChoice,
			options,
			model,
			signal,
			onDelta,
		} = input;
		const inputItems: ResponseInput | string = toResponsesInput(messages);
		const instructions = extractInstructions(messages);
		const tools = toResponsesTools(toolDefs);
		const tool_choice = toResponsesToolChoice(toolChoice);
		const { reasoningEffort, textVerbosity, serviceTier, ...rest } =
			options ?? {};

		const request: ResponseCreateParamsBase = {
			model: model ?? this.providerModel,
			input: inputItems,
			...rest,
			...(tools ? { tools } : {}),
			...(tool_choice ? { tool_choice } : {}),
		};
		if (request.store === undefined) {
			request.store = false;
		}
		if (instructions) {
			request.instructions = instructions;
		}
		const hasWebSearchTool = tools?.some(
			(tool) =>
				tool.type === "web_search" ||
				tool.type === "web_search_preview" ||
				tool.type === "web_search_preview_2025_03_11",
		);
		const includeSet = new Set(request.include ?? []);
		// stateless restore safety
		includeSet.add("reasoning.encrypted_content");
		if (hasWebSearchTool) {
			includeSet.add("web_search_call.action.sources");
		}
		request.include = Array.from(includeSet);
		// reasoning
		const effort = reasoningEffort ?? this.defaultReasoningEffort;
		request.reasoning = {
			effort: toSdkReasoningEffort(effort),
			summary: DEFAULT_REASONING_SUMMARY,
		};
		const verbosity = textVerbosity ?? this.defaultTextVerbosity;
		if (verbosity) {
			request.text = {
				...(request.text ?? {}),
				verbosity,
			};
		}
		const resolvedServiceTier = serviceTier ?? this.defaultServiceTier;
		if (resolvedServiceTier) {
			// Keep the SDK compatibility cast at the wire boundary.
			request.service_tier =
				resolvedServiceTier as ResponseCreateParamsBase["service_tier"];
		}
		if (context?.sessionKey && !request.prompt_cache_key) {
			request.prompt_cache_key = context.sessionKey;
		}
		const sessionIdHeader = getSessionIdHeaderValue(request.prompt_cache_key);
		const debugSeq = this.nextDebugInvokeSeq();
		const requestMeta = {
			model: String(request.model ?? this.providerModel),
			instructionsHash: createHash("sha256")
				.update(String(request.instructions ?? ""))
				.digest("hex")
				.slice(0, 12),
			toolsHash: createHash("sha256")
				.update(safeJsonStringify(request.tools ?? []))
				.digest("hex")
				.slice(0, 12),
		};
		const codex = isCodexBackend(this.client.baseURL)
			? this.createCodexMetadata(context)
			: undefined;
		let transportResult: TransportInvokeResult;
		try {
			transportResult = await this.invokeWithTransport({
				request,
				transport: context?.transport,
				sessionKey: context?.sessionKey,
				sessionIdHeader,
				signal,
				debugSeq,
				requestMeta,
				...(onDelta
					? { deltaObserver: createOpenAiDeltaObserver(onDelta) }
					: {}),
				...(codex?.metadata
					? { codex: { routing: codex.routing, metadata: codex.metadata } }
					: {}),
			});
		} finally {
			codex?.metadata?.finish();
		}
		const codexMetadata = codex?.metadata?.snapshot();
		if (codex) {
			// Stream-only headers can contain opaque routing state. They are not
			// part of the public response and must not enter response dumps/history.
			const { headers: _headers, ...response } =
				transportResult.response as Response & { headers?: unknown };
			transportResult.response = {
				...response,
				...(codexMetadata?.server_model
					? { model: codexMetadata.server_model }
					: {}),
			};
		}
		await this.debugResponseIfEnabled(
			transportResult.response,
			debugSeq,
			transportResult.transport,
		);
		const completion = toChatInvokeCompletion(transportResult.response, {
			selected_model: model ?? this.model,
			transport: transportResult.transport,
			websocket_mode: this.websocketMode,
			fallback_used: transportResult.fallbackUsed,
			chain_reset: transportResult.chainReset,
			ws_reconnect_count: this.wsReconnectCount,
			ws_input_mode: transportResult.wsInputMode,
			reasoning_requested: this.reasoningLevelMeta.requested,
			reasoning_applied: this.reasoningLevelMeta.applied,
			reasoning_fallback: this.reasoningLevelMeta.fallbackApplied,
		});
		await this.debugEmptyCompletionIfEnabled(
			transportResult.response,
			completion,
			debugSeq,
			transportResult.transport,
		);
		return {
			...completion,
			...(codexMetadata
				? {
						provider_meta: {
							...(completion.provider_meta as Record<string, unknown>),
							codex_metadata: codexMetadata,
						},
					}
				: {}),
			...(transportResult.timing ? { timing: transportResult.timing } : {}),
		};
	}

	private createCodexMetadata(context?: ChatInvokeContext): {
		routing?: CodexTurnState;
		metadata: CodexMetadataCollector;
	} {
		const routing = this.resolveCodexTurn(context);
		return {
			routing,
			metadata: new CodexMetadataCollector(routing, context?.onProviderStatus),
		};
	}

	private resolveCodexTurn(
		context?: ChatInvokeContext,
	): CodexTurnState | undefined {
		if (!context?.turnKey) return undefined;
		const key = context.sessionKey ?? context.turnKey;
		let state = this.codexTurns.get(key);
		if (!state || state.turnKey !== context.turnKey) {
			this.clearWsSessionState(key, "new_turn");
			state = { turnKey: context.turnKey, routing: new CodexTurnState() };
			this.codexTurns.delete(key);
			this.codexTurns.set(key, state);
			if (this.codexTurns.size > 16) {
				const oldest = this.codexTurns.keys().next().value;
				if (oldest !== undefined) {
					this.codexTurns.delete(oldest);
					this.clearWsSessionState(oldest, "turn_state_evicted");
				}
			}
		}
		return state.routing;
	}

	onHistoryCompacted(context?: ChatInvokeContext): void {
		const sessionKey = context?.sessionKey;
		if (sessionKey) {
			this.clearWsSessionState(sessionKey, "history_compacted");
			this.wsDisabledUntilBySessionKey.delete(sessionKey);
			return;
		}
		for (const key of Array.from(this.wsStateBySessionKey.keys())) {
			this.clearWsSessionState(key, "history_compacted");
		}
		this.wsDisabledUntilBySessionKey.clear();
	}

	private async invokeWithTransport(args: {
		codex?: { routing?: CodexTurnState; metadata: CodexMetadataCollector };
		request: ResponseCreateParamsBase;
		transport?: ChatInvokeContext["transport"];
		sessionKey?: string;
		sessionIdHeader?: string;
		signal?: AbortSignal;
		debugSeq: number;
		requestMeta: OpenAiRequestMeta;
		deltaObserver?: OpenAiDeltaObserver;
	}): Promise<TransportInvokeResult> {
		if (args.transport === "http" || this.websocketMode === "off") {
			return this.invokeHttpTransportWithDebug({
				codex: args.codex,
				request: args.request,
				debugSeq: args.debugSeq,
				sessionIdHeader: args.sessionIdHeader,
				signal: args.signal,
				deltaObserver: args.deltaObserver,
				fallbackUsed: false,
				chainReset: false,
			});
		}
		this.evictIdleWsSessionState();
		if (!args.sessionKey) {
			if (this.websocketMode === "on") {
				throw new Error(
					"openai websocket_mode=on requires a session key for stable chaining",
				);
			}
			return this.invokeHttpTransportWithDebug({
				codex: args.codex,
				request: args.request,
				debugSeq: args.debugSeq,
				sessionIdHeader: args.sessionIdHeader,
				signal: args.signal,
				deltaObserver: args.deltaObserver,
				fallbackUsed: false,
				chainReset: false,
			});
		}
		if (this.isWsSessionDisabled(args.sessionKey)) {
			return this.invokeHttpTransportWithDebug({
				codex: args.codex,
				request: args.request,
				debugSeq: args.debugSeq,
				sessionIdHeader: args.sessionIdHeader,
				signal: args.signal,
				deltaObserver: args.deltaObserver,
				fallbackUsed: true,
				chainReset: true,
			});
		}
		const wsState = this.wsStateBySessionKey.get(args.sessionKey) ?? {};
		const hasReusableWs = this.isWsConnectionReusable(wsState.ws);
		const shouldResetChain =
			wsState.model !== args.requestMeta.model ||
			wsState.instructionsHash !== args.requestMeta.instructionsHash ||
			wsState.toolsHash !== args.requestMeta.toolsHash ||
			(Boolean(wsState.ws) && !hasReusableWs);
		const incrementalInput = this.getIncrementalInput(
			wsState.lastInput,
			args.request.input,
		);
		const canUsePreviousResponseId =
			this.websocketApiVersion === "v2" &&
			Boolean(wsState.previousResponseId) &&
			!shouldResetChain &&
			incrementalInput !== null;
		const chainReset =
			shouldResetChain ||
			(Boolean(wsState.previousResponseId) && !canUsePreviousResponseId);
		let wsInputMode: OpenAiWsInputMode = "full_no_previous";
		if (wsState.previousResponseId) {
			if (canUsePreviousResponseId) {
				if (Array.isArray(incrementalInput) && incrementalInput.length === 0) {
					wsInputMode = "empty";
				} else {
					wsInputMode = "incremental";
				}
			} else {
				wsInputMode = "full_regenerated";
			}
		}
		const fallbackAllowed = this.websocketMode === "auto";
		const wsExecutionPlan: OpenAiWsExecutionPlan = {
			request: {
				...args.request,
				...(canUsePreviousResponseId
					? { previous_response_id: wsState.previousResponseId }
					: {}),
				...(canUsePreviousResponseId && incrementalInput !== undefined
					? { input: incrementalInput }
					: {}),
			},
			chainReset,
			wsInputMode,
			requiresWsConnectionReset:
				Boolean(wsState.ws) &&
				(!hasReusableWs ||
					(Boolean(wsState.previousResponseId) && !canUsePreviousResponseId)),
			hasReusableWs,
		};
		try {
			if (wsExecutionPlan.requiresWsConnectionReset) {
				this.closeWsSafely(
					wsState.ws,
					hasReusableWs ? "chain_reset" : "stale_connection",
				);
			}
			await this.debugRequestIfEnabled(
				wsExecutionPlan.request,
				args.debugSeq,
				args.sessionIdHeader,
				"ws_mode",
				false,
				wsExecutionPlan.chainReset,
				wsExecutionPlan.wsInputMode,
			);
			const { response, ws, timing } = await this.invokeViaWs({
				codex: args.codex,
				request: wsExecutionPlan.request,
				signal: args.signal,
				sessionIdHeader: args.sessionIdHeader,
				deltaObserver: args.deltaObserver,
				ws:
					wsExecutionPlan.requiresWsConnectionReset ||
					!wsExecutionPlan.hasReusableWs
						? undefined
						: wsState.ws,
			});
			this.persistWsSessionState({
				sessionKey: args.sessionKey,
				request: args.request,
				requestMeta: args.requestMeta,
				response,
				ws,
			});
			return {
				response,
				transport: "ws_mode",
				...(timing ? { timing } : {}),
				fallbackUsed: false,
				chainReset: wsExecutionPlan.chainReset,
				wsInputMode: wsExecutionPlan.wsInputMode,
			};
		} catch (error) {
			args.deltaObserver?.sealIfEmitted();
			let failure: unknown = error;
			if (args.signal?.aborted || isAbortLikeProviderError(failure)) {
				this.clearWsSessionState(args.sessionKey, "aborted", failure);
				if (isAbortLikeProviderError(failure)) {
					throw failure;
				}
				const abortError = new Error("openai websocket request aborted");
				abortError.name = "AbortError";
				throw abortError;
			}
			if (
				isProviderFailureError(failure) &&
				!(fallbackAllowed && failure instanceof OpenAiWsMessageTooLargeError)
			) {
				this.clearWsSessionState(args.sessionKey, "terminal_failure", failure);
				throw failure;
			}
			if (
				this.websocketMode === "on" &&
				this.isWsReconnectRetryableError(failure)
			) {
				const retryWsInputMode: OpenAiWsInputMode = wsState.previousResponseId
					? "full_regenerated"
					: "full_no_previous";
				this.closeWsWithoutMaskingPrimaryError(
					wsState.ws,
					"retry_reset",
					failure,
				);
				try {
					await this.debugRequestIfEnabled(
						args.request,
						args.debugSeq,
						args.sessionIdHeader,
						"ws_mode",
						false,
						true,
						retryWsInputMode,
					);
					const { response, ws, timing } = await this.invokeViaWs({
						codex: args.codex,
						request: args.request,
						signal: args.signal,
						sessionIdHeader: args.sessionIdHeader,
						deltaObserver: args.deltaObserver,
						ws: undefined,
					});
					this.wsReconnectCount += 1;
					this.persistWsSessionState({
						sessionKey: args.sessionKey,
						request: args.request,
						requestMeta: args.requestMeta,
						response,
						ws,
					});
					return {
						response,
						transport: "ws_mode",
						...(timing ? { timing } : {}),
						fallbackUsed: false,
						chainReset: true,
						wsInputMode: retryWsInputMode,
					};
				} catch (retryError) {
					args.deltaObserver?.sealIfEmitted();
					failure = retryError;
				}
			}
			if (args.signal?.aborted || isAbortLikeProviderError(failure)) {
				this.clearWsSessionState(args.sessionKey, "aborted", failure);
				if (isAbortLikeProviderError(failure)) {
					throw failure;
				}
				const abortError = new Error("openai websocket request aborted");
				abortError.name = "AbortError";
				throw abortError;
			}
			if (
				isProviderFailureError(failure) &&
				!(fallbackAllowed && failure instanceof OpenAiWsMessageTooLargeError)
			) {
				this.clearWsSessionState(args.sessionKey, "terminal_failure", failure);
				throw failure;
			}
			const wsErrorCode = this.extractWsErrorCode(failure);
			const wsErrorMessage =
				failure instanceof Error ? failure.message.toLowerCase() : "";
			const shouldDisableWsForSession =
				failure instanceof OpenAiWsMessageTooLargeError ||
				wsErrorCode === "previous_response_not_found" ||
				wsErrorMessage.includes("previous_response_not_found") ||
				wsErrorMessage.includes("could not send data") ||
				wsErrorMessage.includes("unexpected server response") ||
				wsErrorMessage.includes("response timeout") ||
				wsErrorMessage.includes("closed before response") ||
				wsErrorMessage.includes("closed before open");
			this.clearWsSessionState(args.sessionKey, "reset", failure);
			if (shouldDisableWsForSession && fallbackAllowed) {
				this.wsDisabledUntilBySessionKey.set(
					args.sessionKey,
					Date.now() + WS_SESSION_DISABLE_TTL_MS,
				);
			}
			if (!fallbackAllowed) {
				throw failure;
			}
			this.wsReconnectCount += 1;
			return this.invokeHttpTransportWithDebug({
				codex: args.codex,
				request: args.request,
				debugSeq: args.debugSeq,
				sessionIdHeader: args.sessionIdHeader,
				signal: args.signal,
				deltaObserver: args.deltaObserver,
				fallbackUsed: true,
				chainReset: true,
				wsInputMode: wsExecutionPlan.wsInputMode,
			});
		}
	}

	private async invokeHttpTransportWithDebug(args: {
		codex?: { routing?: CodexTurnState; metadata: CodexMetadataCollector };
		request: ResponseCreateParamsBase;
		debugSeq: number;
		sessionIdHeader?: string;
		signal?: AbortSignal;
		deltaObserver?: OpenAiDeltaObserver;
		fallbackUsed: boolean;
		chainReset: boolean;
		wsInputMode?: OpenAiWsInputMode;
	}): Promise<TransportInvokeResult> {
		await this.debugRequestIfEnabled(
			args.request,
			args.debugSeq,
			args.sessionIdHeader,
			"http_stream",
			args.fallbackUsed,
			args.chainReset,
			args.wsInputMode,
		);
		const timing = new LlmStreamTiming();
		const debugObserver = this.getHttpStreamDebugObserver(args.debugSeq);
		const response = await invokeOpenAiHttp(
			this.client,
			args.request,
			args.signal,
			args.sessionIdHeader,
			(event) => {
				timing.observeResponsesEvent(event);
				args.deltaObserver?.observe(event);
				return debugObserver?.(event);
			},
			args.codex,
		);
		return {
			response,
			transport: "http_stream",
			timing: timing.finish(),
			fallbackUsed: args.fallbackUsed,
			chainReset: args.chainReset,
		};
	}

	private persistWsSessionState(args: {
		sessionKey: string;
		request: ResponseCreateParamsBase;
		requestMeta: OpenAiRequestMeta;
		response: Response;
		ws: OpenAiResponsesWsLike;
	}): void {
		this.wsDisabledUntilBySessionKey.delete(args.sessionKey);
		this.wsStateBySessionKey.set(args.sessionKey, {
			previousResponseId: args.response.id,
			instructionsHash: args.requestMeta.instructionsHash,
			toolsHash: args.requestMeta.toolsHash,
			model: args.requestMeta.model,
			lastInput: this.buildWsLastInput(args.request.input, args.response),
			ws: args.ws,
			lastUsedAt: Date.now(),
		});
	}

	private buildWsLastInput(
		requestInput: ResponseInput | string | undefined,
		response: Response,
	): ResponseInput | string | undefined {
		if (!Array.isArray(requestInput)) {
			return requestInput;
		}
		const replayItems = toResponsesInput(
			toChatInvokeCompletion(response).messages,
		);
		if (replayItems.length === 0) {
			return requestInput;
		}
		return [...requestInput, ...replayItems];
	}

	private async invokeViaWs(args: {
		codex?: { routing?: CodexTurnState; metadata: CodexMetadataCollector };
		request: ResponseCreateParamsBase;
		signal?: AbortSignal;
		sessionIdHeader?: string;
		deltaObserver?: OpenAiDeltaObserver;
		ws?: OpenAiResponsesWsLike;
	}): Promise<{
		response: Response;
		ws: OpenAiResponsesWsLike;
		timing?: import("@codelia/shared-types").LlmCallTiming;
	}> {
		const { deltaObserver, ...rest } = args;
		return this.wsTransport.invoke({
			...rest,
			...(deltaObserver ? { onStreamEvent: deltaObserver.observe } : {}),
		});
	}

	private closeWsSafely(
		ws: OpenAiResponsesWsLike | undefined,
		reason: string,
	): void {
		this.wsTransport.closeSafely(ws, reason);
	}

	private closeWsWithoutMaskingPrimaryError(
		ws: OpenAiResponsesWsLike | undefined,
		reason: string,
		primaryError?: unknown,
	): void {
		this.wsTransport.closeWithoutMaskingPrimaryError(ws, reason, primaryError);
	}

	private isWsReconnectRetryableError(error: unknown): boolean {
		if (!(error instanceof Error)) {
			return false;
		}
		const message = error.message.toLowerCase();
		return (
			message.includes("response timeout") ||
			message.includes("closed before response") ||
			message.includes("closed before open") ||
			message.includes("connect timeout") ||
			message.includes("could not send data") ||
			message.includes("websocket is not open")
		);
	}

	private isWsConnectionReusable(
		ws: OpenAiResponsesWsLike | undefined,
	): boolean {
		return this.wsTransport.isConnectionReusable(ws);
	}

	private extractWsErrorCode(error: unknown): string | undefined {
		return this.wsTransport.extractErrorCode(error);
	}

	private clearWsSessionState(
		sessionKey: string,
		reason: string,
		primaryError?: unknown,
	): void {
		const state = this.wsStateBySessionKey.get(sessionKey);
		if (primaryError === undefined) {
			this.closeWsSafely(state?.ws, reason);
		} else {
			this.closeWsWithoutMaskingPrimaryError(state?.ws, reason, primaryError);
		}
		this.wsStateBySessionKey.delete(sessionKey);
	}

	private evictIdleWsSessionState(now = Date.now()): void {
		for (const [sessionKey, disabledUntil] of this
			.wsDisabledUntilBySessionKey) {
			if (disabledUntil <= now) {
				this.wsDisabledUntilBySessionKey.delete(sessionKey);
			}
		}
		for (const [sessionKey, state] of this.wsStateBySessionKey) {
			if (
				typeof state.lastUsedAt === "number" &&
				now - state.lastUsedAt <= WS_SESSION_IDLE_TTL_MS
			) {
				continue;
			}
			this.closeWsSafely(state.ws, "idle_evict");
			this.wsStateBySessionKey.delete(sessionKey);
		}
	}

	private isWsSessionDisabled(sessionKey: string, now = Date.now()): boolean {
		const disabledUntil = this.wsDisabledUntilBySessionKey.get(sessionKey);
		if (disabledUntil === undefined) {
			return false;
		}
		if (disabledUntil <= now) {
			this.wsDisabledUntilBySessionKey.delete(sessionKey);
			return false;
		}
		return true;
	}

	private getIncrementalInput(
		previousInput: ResponseInput | string | undefined,
		currentInput: ResponseInput | string | undefined,
	): ResponseInput | undefined | null {
		if (previousInput === undefined) {
			return undefined;
		}
		if (!Array.isArray(previousInput) || !Array.isArray(currentInput)) {
			return null;
		}
		if (previousInput.length > currentInput.length) {
			return null;
		}
		for (let index = 0; index < previousInput.length; index += 1) {
			if (
				safeJsonStringify(previousInput[index]) !==
				safeJsonStringify(currentInput[index])
			) {
				return null;
			}
		}
		if (previousInput.length === currentInput.length) {
			return null;
		}
		return currentInput.slice(previousInput.length);
	}

	private nextDebugInvokeSeq(): number {
		const seq = this.debugInvokeSeq + 1;
		this.debugInvokeSeq = seq;
		return seq;
	}

	private async debugRequestIfEnabled(
		request: ResponseCreateParamsBase,
		seq: number,
		sessionIdHeader?: string,
		transport: "http_stream" | "ws_mode" = "http_stream",
		fallbackUsed = false,
		chainReset?: boolean,
		wsInputMode?: OpenAiWsInputMode,
	): Promise<void> {
		const settings = getProviderLogSettings();
		if (!settings.enabled && !settings.dumpDir) {
			return;
		}
		const payload = safeJsonStringify(request);
		const hash = createHash("sha256")
			.update(payload)
			.digest("hex")
			.slice(0, 16);
		const toolsHash = createHash("sha256")
			.update(safeJsonStringify(request.tools ?? []))
			.digest("hex")
			.slice(0, 12);
		const instructionsHash = createHash("sha256")
			.update(String(request.instructions ?? ""))
			.digest("hex")
			.slice(0, 12);
		const previous = this.lastDebugRequestPayload;
		const shared = previous
			? sharedPrefixChars(previous, payload)
			: payload.length;
		const sharedRatio = payload.length
			? ((shared / payload.length) * 100).toFixed(1)
			: "100.0";
		if (settings.enabled) {
			const sessionHeaderSuffix = sessionIdHeader
				? ` session_id_header=on session_id_hash=${createHash("sha256")
						.update(sessionIdHeader)
						.digest("hex")
						.slice(0, 12)}`
				: " session_id_header=off";
			const chainResetSuffix =
				typeof chainReset === "boolean"
					? ` chain_reset=${chainReset ? "true" : "false"}`
					: "";
			const wsInputModeSuffix = wsInputMode
				? ` ws_input_mode=${wsInputMode}`
				: "";
			console.error(
				`[openai.request] seq=${seq} transport=${transport} websocket_mode=${this.websocketMode} fallback_used=${fallbackUsed ? "true" : "false"} bytes=${payload.length} sha256_16=${hash} shared_prefix=${shared} shared_ratio=${sharedRatio}% tools_sha=${toolsHash} instructions_sha=${instructionsHash}${chainResetSuffix}${wsInputModeSuffix}${sessionHeaderSuffix}`,
			);
		}
		if (settings.dumpDir) {
			try {
				await writeProviderLogDump(
					settings,
					PROVIDER_NAME,
					seq,
					"request",
					request,
				);
			} catch (error) {
				if (settings.enabled) {
					console.error(
						`[openai.request] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
		this.lastDebugRequestPayload = payload;
	}

	private async debugResponseIfEnabled(
		response: Response,
		seq: number,
		transport: "http_stream" | "ws_mode",
	): Promise<void> {
		const settings = getProviderLogSettings();
		if (!settings.enabled && !settings.dumpDir) {
			return;
		}
		if (settings.enabled) {
			const usage = response.usage;
			const cachedInputTokens = usage?.input_tokens_details?.cached_tokens ?? 0;
			const outputItems = Array.isArray(response.output) ? response.output : [];
			const outputKinds = new Set<string>();
			for (const item of outputItems) {
				const kind =
					item && typeof item === "object" && "type" in item
						? String((item as { type?: unknown }).type ?? "unknown")
						: "unknown";
				outputKinds.add(kind);
			}
			const usageIn = usage?.input_tokens ?? 0;
			console.error(
				`[openai.response] seq=${seq} transport=${transport} websocket_mode=${this.websocketMode} id=${response.id} status=${response.status} items=${outputItems.length} kinds=${Array.from(outputKinds).join(",")} tok_in=${usageIn} cached_in=${cachedInputTokens}`,
			);
		}
		if (settings.dumpDir) {
			try {
				await writeProviderLogDump(
					settings,
					PROVIDER_NAME,
					seq,
					"response",
					response,
				);
			} catch (error) {
				if (settings.enabled) {
					console.error(
						`[openai.response] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
	}

	private async debugEmptyCompletionIfEnabled(
		response: Response,
		completion: ChatInvokeCompletion,
		seq: number,
		transport: "http_stream" | "ws_mode",
	): Promise<void> {
		const settings = getProviderLogSettings();
		if (!settings.enabled) {
			return;
		}
		const payload = getEmptyCompletionDebugPayload(response, completion);
		if (!payload) {
			return;
		}
		const outputTokens = payload.usage?.output_tokens ?? 0;
		console.error(
			`[openai.response.empty_completion] seq=${seq} transport=${transport} websocket_mode=${this.websocketMode} id=${payload.id} status=${payload.status ?? "unknown"} output_tokens=${outputTokens} messages=0`,
		);
		console.error(safeJsonStringify(payload, 2));
	}

	private getHttpStreamDebugObserver(
		seq: number,
	): ((event: ResponseStreamEvent) => void | Promise<void>) | undefined {
		const settings = getProviderLogSettings();
		if (!settings.enabled) {
			return undefined;
		}
		return (event) => {
			const payload = getResponseStreamEventDebugPayload(event);
			console.error(
				`[openai.stream.event] seq=${seq} transport=http_stream websocket_mode=${this.websocketMode} ${safeJsonStringify(payload)}`,
			);
		};
	}
}
