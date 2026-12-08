import { hasDebugTopic } from "@codelia/logger";
import type OpenAI from "openai";
import type {
	Response,
	ResponseCreateParamsBase,
	ResponseStreamEvent,
	ResponsesClientEvent,
} from "openai/resources/responses/responses";
import { ResponsesWS } from "openai/resources/responses/ws";
import {
	buildProviderFailure,
	createProviderValidationError,
	ProviderFailureError,
	ProviderTimeoutError,
} from "../failures";
import { LlmStreamTiming } from "../stream-timing";
import type { CodexMetadataCollector, CodexTurnState } from "./codex-metadata";
import { OpenAiResponseAccumulator } from "./response-accumulator";
import type {
	OpenAiNativeWsSocketLike,
	OpenAiResponsesWsLike,
	OpenAiUnexpectedResponseLike,
	OpenAiWebsocketApiVersion,
} from "./transport-types";

const WS_CONNECT_TIMEOUT_MS = 20_000;
const WS_RESPONSE_IDLE_TIMEOUT_MS = 300_000;
const WS_TERMINAL_DONE_GRACE_MS = 120;
const WS_UNEXPECTED_RESPONSE_BODY_TIMEOUT_MS = 250;
const WS_UNEXPECTED_RESPONSE_BODY_MAX_CHARS = 2_000;
const OPENAI_BETA_HEADER = "OpenAI-Beta";
const OPENAI_BETA_RESPONSES_WEBSOCKETS_V1 = "responses_websockets=2026-02-04";
const OPENAI_BETA_RESPONSES_WEBSOCKETS_V2 = "responses_websockets=2026-02-06";

/** WS capacity failure; only auto mode may recover over HTTP. */
export class OpenAiWsMessageTooLargeError extends ProviderFailureError {
	constructor() {
		super({
			...buildProviderFailure("openai", "validation"),
			safeMessage:
				"OpenAI WebSocket message exceeded the server size limit (1009). WebSocket-only mode does not resend this request; auto mode can fall back to HTTP. Compact oversized history if needed. Saved originals are unchanged.",
		});
	}
}

type OpenAiWsTransportOptions = {
	client: OpenAI;
	websocketApiVersion: OpenAiWebsocketApiVersion;
	createResponsesWs?: (
		client: OpenAI,
		options?: OpenAIResponsesWsOptions,
	) => OpenAiResponsesWsLike;
	wsConnectTimeoutMs?: number;
	wsResponseIdleTimeoutMs?: number;
};

type OpenAIResponsesWsOptions = NonNullable<
	ConstructorParameters<typeof ResponsesWS>[1]
> & {
	headers?: Record<string, string>;
};

type OpenAiWsResponseWaiter = {
	responsePromise: Promise<Response>;
	isSettled: () => boolean;
	rejectResponsePromise: (error: unknown) => void;
};

const resolveTimeoutMs = (
	value: number | undefined,
	fallbackMs: number,
): number => {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return fallbackMs;
	}
	return Math.floor(value);
};

const WS_EVENT_TRACE_ENABLED = hasDebugTopic("ws");
const WS_EVENT_TRACE_PROGRESS_LOG_INTERVAL_MS = 5_000;

type WsEventTraceState = {
	lastLoggedAt: number;
	suppressed: number;
	lastEventType: string;
};

const wsEventTraceStateBySource = new Map<
	"sdk" | "native",
	WsEventTraceState
>();

const getWsEventTraceState = (source: "sdk" | "native"): WsEventTraceState => {
	const existing = wsEventTraceStateBySource.get(source);
	if (existing) {
		return existing;
	}
	const created: WsEventTraceState = {
		lastLoggedAt: 0,
		suppressed: 0,
		lastEventType: "",
	};
	wsEventTraceStateBySource.set(source, created);
	return created;
};

const logWsEventTrace = (
	source: "sdk" | "native",
	eventType: string,
	resetResponseTimeout: boolean,
): void => {
	if (!WS_EVENT_TRACE_ENABLED) {
		return;
	}
	const state = getWsEventTraceState(source);
	const now = Date.now();
	if (resetResponseTimeout) {
		state.lastEventType = eventType;
		if (
			state.lastLoggedAt > 0 &&
			now - state.lastLoggedAt < WS_EVENT_TRACE_PROGRESS_LOG_INTERVAL_MS
		) {
			state.suppressed += 1;
			return;
		}
		const suppressedSuffix =
			state.suppressed > 0 ? ` suppressed=${state.suppressed}` : "";
		state.suppressed = 0;
		state.lastLoggedAt = now;
		console.error(
			`[openai.ws.debug] ts=${new Date(now).toISOString()} source=${source} event_type=${eventType} reset_response_timeout=1${suppressedSuffix}`,
		);
		return;
	}
	const suppressedSuffix =
		state.suppressed > 0
			? ` suppressed=${state.suppressed} last_progress_event_type=${state.lastEventType}`
			: "";
	state.suppressed = 0;
	state.lastLoggedAt = now;
	console.error(
		`[openai.ws.debug] ts=${new Date(now).toISOString()} source=${source} event_type=${eventType} reset_response_timeout=0${suppressedSuffix}`,
	);
};

class WsResponseError extends Error {
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message);
	}
}

export class OpenAiWsTransport {
	private readonly client: OpenAI;
	private readonly websocketApiVersion: OpenAiWebsocketApiVersion;
	private readonly createResponsesWs?: OpenAiWsTransportOptions["createResponsesWs"];
	private readonly wsConnectTimeoutMs: number;
	private readonly wsResponseIdleTimeoutMs: number;

	constructor(options: OpenAiWsTransportOptions) {
		this.client = options.client;
		this.websocketApiVersion = options.websocketApiVersion;
		this.createResponsesWs = options.createResponsesWs;
		this.wsConnectTimeoutMs = resolveTimeoutMs(
			options.wsConnectTimeoutMs,
			WS_CONNECT_TIMEOUT_MS,
		);
		this.wsResponseIdleTimeoutMs = resolveTimeoutMs(
			options.wsResponseIdleTimeoutMs,
			WS_RESPONSE_IDLE_TIMEOUT_MS,
		);
	}

	async invoke(args: {
		codex?: { routing?: CodexTurnState; metadata: CodexMetadataCollector };
		request: ResponseCreateParamsBase;
		signal?: AbortSignal;
		sessionIdHeader?: string;
		ws?: OpenAiResponsesWsLike;
		/** Optional per-event observer (provisional deltas); shares the timing loop. */
		onStreamEvent?: (event: ResponseStreamEvent) => void;
	}): Promise<{
		response: Response;
		ws: OpenAiResponsesWsLike;
		timing?: import("@codelia/shared-types").LlmCallTiming;
	}> {
		const timing = new LlmStreamTiming();
		args.codex?.metadata.beginAttempt();
		await this.prepareClientForWsHandshake();
		const wsOptionsHeaders: Record<string, string> = {
			...this.getClientDefaultHeaders(),
			[OPENAI_BETA_HEADER]:
				this.websocketApiVersion === "v2"
					? OPENAI_BETA_RESPONSES_WEBSOCKETS_V2
					: OPENAI_BETA_RESPONSES_WEBSOCKETS_V1,
		};
		if (args.sessionIdHeader) {
			wsOptionsHeaders.session_id = args.sessionIdHeader;
		}
		if (args.codex?.routing) {
			const authHeaders = new Headers(wsOptionsHeaders);
			authHeaders.set("authorization", `Bearer ${this.client.apiKey ?? ""}`);
			if (args.codex.routing.bindAuth(authHeaders)) {
				if (args.ws)
					this.closeWithoutMaskingPrimaryError(args.ws, "auth_changed");
				throw createProviderValidationError(
					"openai",
					"OpenAI authentication changed; start a new run",
				);
			}
			Object.assign(wsOptionsHeaders, args.codex.routing.requestHeaders());
		}
		const wsOptions: OpenAIResponsesWsOptions = { headers: wsOptionsHeaders };
		const ownsWs = !args.ws;
		const ws =
			args.ws ??
			((this.createResponsesWs
				? this.createResponsesWs(this.client, wsOptions)
				: (new ResponsesWS(
						this.client as never,
						wsOptions,
					) as unknown as OpenAiResponsesWsLike)) as OpenAiResponsesWsLike);
		if (!args.ws) {
			// Keep a permanent error listener to avoid unhandled SDK websocket errors
			// that can arrive after per-request listeners are detached.
			ws.on("error", () => {});
		}
		const removeUpgrade = args.codex
			? this.addNativeSocketListener(
					this.getNativeSocket(ws),
					"upgrade",
					(response: unknown) => {
						const headers = (response as { headers?: Record<string, string> })
							?.headers;
						if (headers)
							args.codex?.metadata.observeHeaders(new Headers(headers));
					},
				)
			: undefined;
		try {
			await this.waitForWsOpen(ws, args.signal);
			const closeWs = (): void => {
				this.closeWithoutMaskingPrimaryError(ws, "done");
			};
			const responseWaiter = this.createResponsePromise({
				ws,
				signal: args.signal,
				closeWs,
				timing,
				metadata: args.codex?.metadata,
				...(args.onStreamEvent ? { onStreamEvent: args.onStreamEvent } : {}),
			});
			const responseCreateEvent = {
				type: "response.create",
				...args.request,
				...(args.codex?.routing &&
				Object.keys(args.codex.routing.requestHeaders()).length
					? { client_metadata: args.codex.routing.requestHeaders() }
					: {}),
			} as ResponsesClientEvent;
			if (!responseWaiter.isSettled()) {
				try {
					ws.send(responseCreateEvent);
				} catch (error) {
					responseWaiter.rejectResponsePromise(error);
				}
			}
			const response = await responseWaiter.responsePromise;
			return { response, ws, timing: timing.finish() };
		} catch (error) {
			if (ownsWs) {
				this.closeWithoutMaskingPrimaryError(ws, "failed", error);
			}
			throw error;
		} finally {
			removeUpgrade?.();
		}
	}

	private createResponsePromise(args: {
		ws: OpenAiResponsesWsLike;
		signal?: AbortSignal;
		closeWs: () => void;
		timing: LlmStreamTiming;
		metadata?: CodexMetadataCollector;
		onStreamEvent?: (event: ResponseStreamEvent) => void;
	}): OpenAiWsResponseWaiter {
		const { ws, signal, closeWs } = args;
		let settled = false;
		let rejectResponsePromise: ((error: unknown) => void) | undefined;
		const responsePromise = new Promise<Response>((resolve, reject) => {
			const accumulator = new OpenAiResponseAccumulator();
			let onAbort: (() => void) | undefined;
			const nativeSocket = this.getNativeSocket(ws);
			let removeNativeClose: (() => void) | undefined;
			let removeNativeError: (() => void) | undefined;
			let removeNativeMessage: (() => void) | undefined;
			let timeout: NodeJS.Timeout | undefined;
			let terminalDoneGraceTimer: NodeJS.Timeout | undefined;
			let terminalCompletedWithoutUsage: Response | null = null;
			const clearDoneGraceTimer = (): void => {
				if (terminalDoneGraceTimer) {
					clearTimeout(terminalDoneGraceTimer);
					terminalDoneGraceTimer = undefined;
				}
			};
			const teardown = (): void => {
				if (ws.off) {
					ws.off("error", onError);
					ws.off("event", onEvent);
					ws.off("response.failed", onResponseFailed);
					ws.off("response.completed", onResponseCompleted);
					ws.off("response.done", onResponseDone);
					ws.off("close", onClose);
				}
				if (timeout) {
					clearTimeout(timeout);
				}
				clearDoneGraceTimer();
				removeNativeClose?.();
				removeNativeError?.();
				removeNativeMessage?.();
				if (signal && onAbort) {
					signal.removeEventListener("abort", onAbort);
				}
			};
			const resolveOnce = (response: Response): void => {
				if (settled) return;
				settled = true;
				teardown();
				resolve(response);
			};
			const rejectOnce = (error: unknown): void => {
				if (settled) return;
				settled = true;
				teardown();
				reject(error);
			};
			const scheduleDoneGraceTimer = (): void => {
				if (terminalDoneGraceTimer || settled) {
					return;
				}
				terminalDoneGraceTimer = setTimeout(() => {
					terminalDoneGraceTimer = undefined;
					if (settled || !terminalCompletedWithoutUsage) {
						return;
					}
					resolveOnce(accumulator.buildResponse(terminalCompletedWithoutUsage));
				}, WS_TERMINAL_DONE_GRACE_MS);
			};
			const resetResponseTimeout = (): void => {
				if (settled) return;
				if (timeout) {
					clearTimeout(timeout);
				}
				timeout = setTimeout(() => {
					if (settled) return;
					if (terminalCompletedWithoutUsage) {
						resolveOnce(
							accumulator.buildResponse(terminalCompletedWithoutUsage),
						);
						return;
					}
					settled = true;
					teardown();
					reject(new ProviderTimeoutError("openai websocket response timeout"));
				}, this.wsResponseIdleTimeoutMs);
			};
			rejectResponsePromise = rejectOnce;
			const onError = (error: unknown): void => {
				rejectOnce(error);
			};
			const resolveFromTerminalEvent = (
				event: unknown,
				type: "response.completed" | "response.done",
			): void => {
				args.timing.complete();
				const response = (event as { response?: Response | null })?.response;
				if (response && typeof response === "object") {
					accumulator.observeTerminalResponse(response);
					if (type === "response.completed" && !this.hasUsageTotals(response)) {
						terminalCompletedWithoutUsage = response;
						scheduleDoneGraceTimer();
						return;
					}
					clearDoneGraceTimer();
					resolveOnce(accumulator.buildResponse(response));
					return;
				}
				if (type === "response.done" && terminalCompletedWithoutUsage) {
					clearDoneGraceTimer();
					resolveOnce(accumulator.buildResponse(terminalCompletedWithoutUsage));
					return;
				}
				rejectOnce(
					new Error(`openai websocket ${type} missing response payload`),
				);
			};
			const onEvent = (event: unknown): void => {
				if (settled) return;
				args.metadata?.observeEvent(event);
				args.timing.observeResponsesEvent(event);
				args.onStreamEvent?.(event as ResponseStreamEvent);
				const eventType = this.extractResponsesEventType(event);
				if (!eventType) {
					return;
				}
				if (eventType !== "response.done") {
					accumulator.observeEvent(event as never);
				}
				if (eventType === "response.failed") {
					logWsEventTrace("sdk", eventType, false);
					onResponseFailed(event);
					return;
				}
				if (eventType === "response.completed") {
					logWsEventTrace("sdk", eventType, false);
					onResponseCompleted(event);
					return;
				}
				if (eventType === "response.done") {
					logWsEventTrace("sdk", eventType, false);
					onResponseDone(event);
					return;
				}
				const shouldReset = this.shouldExtendResponseIdleTimeout(eventType);
				logWsEventTrace("sdk", eventType, shouldReset);
				if (shouldReset) {
					resetResponseTimeout();
				}
			};
			const onResponseFailed = (event: unknown): void => {
				const failed = event as {
					response?: {
						error?: { message?: string | null; code?: string | null } | null;
					};
				};
				const message = failed.response?.error?.message;
				const code = failed.response?.error?.code ?? undefined;
				rejectOnce(
					new WsResponseError(
						message || "openai websocket response failed",
						typeof code === "string" ? code : undefined,
					),
				);
			};
			const onResponseCompleted = (event: unknown): void => {
				resolveFromTerminalEvent(event, "response.completed");
			};
			const onResponseDone = (event: unknown): void => {
				resolveFromTerminalEvent(event, "response.done");
			};
			const onClose = (event: unknown): void => {
				const closeCode = this.extractWsCloseCode(event);
				rejectOnce(
					closeCode === 1009
						? new OpenAiWsMessageTooLargeError()
						: new Error(
								`openai websocket closed before response${closeCode ? ` code=${closeCode}` : ""}`,
							),
				);
			};
			ws.on("error", onError);
			ws.on("event", onEvent);
			ws.on("response.failed", onResponseFailed);
			ws.on("response.completed", onResponseCompleted);
			ws.on("response.done", onResponseDone);
			ws.on("close", onClose);
			// OpenAI ResponsesWS does not currently re-emit native socket "close",
			// so we watch the underlying socket directly to detect idle/LB disconnects.
			removeNativeClose = this.addNativeSocketListener(
				nativeSocket,
				"close",
				(...events: unknown[]) => {
					onClose(events[0]);
				},
			);
			removeNativeError = this.addNativeSocketListener(
				nativeSocket,
				"error",
				(error: unknown) => {
					onError(error);
				},
			);
			removeNativeMessage = this.addNativeSocketListener(
				nativeSocket,
				"message",
				(...events: unknown[]) => {
					const parsed = this.parseNativeResponsesEvent(events[0]);
					if (!parsed) {
						return;
					}
					const { eventType, payload } = parsed;
					if (eventType === "response.failed") {
						logWsEventTrace("native", eventType, false);
						onResponseFailed(payload);
						return;
					}
					if (eventType === "response.completed") {
						logWsEventTrace("native", eventType, false);
						onResponseCompleted(payload);
						return;
					}
					if (eventType === "response.done") {
						logWsEventTrace("native", eventType, false);
						onResponseDone(payload);
						return;
					}
					const shouldReset = this.shouldExtendResponseIdleTimeout(eventType);
					logWsEventTrace("native", eventType, shouldReset);
					if (shouldReset) {
						resetResponseTimeout();
					}
				},
			);
			if (signal) {
				onAbort = () => {
					rejectOnce(createWsAbortError("openai websocket request aborted"));
					closeWs();
				};
				signal.addEventListener("abort", onAbort, { once: true });
				if (signal.aborted) {
					onAbort();
				}
			}
			resetResponseTimeout();
		});

		return {
			responsePromise,
			isSettled: () => settled,
			rejectResponsePromise: (error: unknown) => {
				rejectResponsePromise?.(error);
			},
		};
	}

	closeSafely(ws: OpenAiResponsesWsLike | undefined, reason: string): void {
		if (!ws) {
			return;
		}
		try {
			ws.close({ code: 1000, reason });
		} catch (error) {
			if (this.isExpectedWsCloseError(error)) {
				console.error(
					`[openai.ws] close_expected_failure reason=${reason} error=${String(error)}`,
				);
				return;
			}
			throw error instanceof Error ? error : new Error(String(error));
		}
	}

	closeWithoutMaskingPrimaryError(
		ws: OpenAiResponsesWsLike | undefined,
		reason: string,
		primaryError?: unknown,
	): void {
		try {
			this.closeSafely(ws, reason);
		} catch (closeError) {
			const suffix = primaryError
				? ` primary_error=${String(primaryError)}`
				: "";
			console.error(
				`[openai.ws] close_unexpected_failure reason=${reason} error=${String(closeError)}${suffix}`,
			);
		}
	}

	isConnectionReusable(ws: OpenAiResponsesWsLike | undefined): boolean {
		if (!ws) {
			return false;
		}
		const socket = this.getNativeSocket(ws);
		if (!socket) {
			return true;
		}
		if (typeof socket.readyState !== "number") {
			return true;
		}
		const openState = typeof socket.OPEN === "number" ? socket.OPEN : 1;
		const connectingState =
			typeof socket.CONNECTING === "number" ? socket.CONNECTING : 0;
		return (
			socket.readyState === openState || socket.readyState === connectingState
		);
	}

	extractErrorCode(error: unknown): string | undefined {
		if (error instanceof WsResponseError && typeof error.code === "string") {
			return error.code;
		}
		if (!error || typeof error !== "object") {
			return undefined;
		}
		const maybeError = error as {
			code?: unknown;
			error?: {
				code?: unknown;
				error?: {
					code?: unknown;
				};
			};
		};
		if (typeof maybeError.code === "string") {
			return maybeError.code;
		}
		if (typeof maybeError.error?.code === "string") {
			return maybeError.error.code;
		}
		if (typeof maybeError.error?.error?.code === "string") {
			return maybeError.error.error.code;
		}
		return undefined;
	}

	private async prepareClientForWsHandshake(): Promise<void> {
		const maybeClient = this.client as unknown as {
			prepareOptions?: (options: unknown) => Promise<void> | void;
		};
		if (typeof maybeClient.prepareOptions !== "function") {
			return;
		}
		await maybeClient.prepareOptions({});
	}

	private getClientDefaultHeaders(): Record<string, string> {
		const headers: Record<string, string> = {};
		const source = (
			this.client as unknown as {
				_options?: { defaultHeaders?: unknown };
			}
		)._options?.defaultHeaders;
		if (!source) {
			return headers;
		}
		const addHeader = (key: string, value: unknown): void => {
			if (!key) return;
			if (value === undefined || value === null) return;
			headers[key] = String(value);
		};
		if (source instanceof Headers) {
			for (const [key, value] of source.entries()) {
				addHeader(key, value);
			}
			return headers;
		}
		if (Array.isArray(source)) {
			for (const item of source) {
				if (!Array.isArray(item) || item.length < 2) continue;
				addHeader(String(item[0]), item[1]);
			}
			return headers;
		}
		if (typeof source === "object") {
			for (const [key, value] of Object.entries(source)) {
				addHeader(key, value);
			}
		}
		return headers;
	}

	private getNativeSocket(
		ws: OpenAiResponsesWsLike,
	): OpenAiNativeWsSocketLike | undefined {
		const maybeSocket = (ws as { socket?: unknown }).socket;
		if (!maybeSocket || typeof maybeSocket !== "object") {
			return undefined;
		}
		return maybeSocket as OpenAiNativeWsSocketLike;
	}

	private addNativeSocketListener(
		socket: OpenAiNativeWsSocketLike | undefined,
		event: string,
		listener: (...args: unknown[]) => void,
	): (() => void) | undefined {
		if (!socket) {
			return undefined;
		}
		if (typeof socket.on === "function") {
			socket.on(event, listener);
			return () => {
				if (typeof socket.off === "function") {
					socket.off(event, listener);
				}
			};
		}
		if (typeof socket.addEventListener === "function") {
			socket.addEventListener(event, listener);
			return () => {
				if (typeof socket.removeEventListener === "function") {
					socket.removeEventListener(event, listener);
				}
			};
		}
		return undefined;
	}

	private extractWsCloseCode(event: unknown): number | undefined {
		if (typeof event === "number") {
			return event;
		}
		if (!event || typeof event !== "object") {
			return undefined;
		}
		const maybeEvent = event as { code?: unknown };
		return typeof maybeEvent.code === "number" ? maybeEvent.code : undefined;
	}

	private isExpectedWsCloseError(error: unknown): boolean {
		if (!error || typeof error !== "object") {
			return false;
		}
		const maybeError = error as { code?: unknown; message?: unknown };
		if (typeof maybeError.code === "string") {
			if (
				maybeError.code === "ERR_SOCKET_CLOSED" ||
				maybeError.code === "ERR_INVALID_STATE"
			) {
				return true;
			}
		}
		if (typeof maybeError.message !== "string") {
			return false;
		}
		const message = maybeError.message.toLowerCase();
		return (
			message.includes("not open") ||
			message.includes("already closed") ||
			message.includes("was closed before") ||
			message.includes("readystate") ||
			message.includes("closing") ||
			message.includes("closed")
		);
	}

	private extractResponsesEventType(event: unknown): string | undefined {
		if (!event || typeof event !== "object") {
			return undefined;
		}
		const maybeEvent = event as { type?: unknown };
		return typeof maybeEvent.type === "string" ? maybeEvent.type : undefined;
	}

	private shouldExtendResponseIdleTimeout(eventType: string): boolean {
		if (!eventType.startsWith("response.")) {
			return false;
		}
		return (
			eventType !== "response.failed" &&
			eventType !== "response.completed" &&
			eventType !== "response.done"
		);
	}

	private hasUsageTotals(response: Response): boolean {
		return (
			typeof response.usage?.input_tokens === "number" &&
			typeof response.usage?.output_tokens === "number" &&
			typeof response.usage?.total_tokens === "number"
		);
	}

	private parseNativeResponsesEvent(
		message: unknown,
	): { eventType: string; payload: unknown } | undefined {
		const directType = this.extractResponsesEventType(message);
		if (directType && directType !== "message") {
			return { eventType: directType, payload: message };
		}
		const rawData =
			typeof message === "object" && message !== null && "data" in message
				? (message as { data?: unknown }).data
				: message;
		if (rawData !== message) {
			const unwrappedType = this.extractResponsesEventType(rawData);
			if (unwrappedType) {
				return { eventType: unwrappedType, payload: rawData };
			}
		}
		const payloadText = this.toUnexpectedResponseChunkText(rawData).trim();
		if (!payloadText) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(payloadText) as unknown;
			const eventType = this.extractResponsesEventType(parsed);
			return eventType ? { eventType, payload: parsed } : undefined;
		} catch {
			return undefined;
		}
	}

	private formatUnexpectedResponseHeaders(
		headers: OpenAiUnexpectedResponseLike["headers"],
	): string | undefined {
		if (!headers || typeof headers !== "object") {
			return undefined;
		}
		const entries = Object.entries(headers);
		if (entries.length === 0) {
			return undefined;
		}
		const limited = entries.slice(0, 12).map(([key, value]) => {
			if (/^(x-codex-turn-state|authorization|cookie|set-cookie)$/i.test(key))
				return `${key}:[redacted]`;
			const text = Array.isArray(value)
				? value.map((entry) => String(entry)).join("|")
				: String(value);
			return `${key}:${text}`;
		});
		return limited.join(", ");
	}

	private toUnexpectedResponseChunkText(chunk: unknown): string {
		if (typeof chunk === "string") {
			return chunk;
		}
		if (chunk instanceof Uint8Array) {
			return Buffer.from(chunk).toString("utf8");
		}
		if (chunk instanceof ArrayBuffer) {
			return Buffer.from(chunk).toString("utf8");
		}
		if (ArrayBuffer.isView(chunk)) {
			return Buffer.from(
				chunk.buffer,
				chunk.byteOffset,
				chunk.byteLength,
			).toString("utf8");
		}
		return "";
	}

	private async readUnexpectedResponseBody(
		response: OpenAiUnexpectedResponseLike,
	): Promise<string | undefined> {
		if (typeof response.on !== "function") {
			return undefined;
		}
		return new Promise((resolve) => {
			let body = "";
			let settled = false;
			const listeners: Array<{
				event: string;
				listener: (...args: unknown[]) => void;
			}> = [];
			const removeListeners = (): void => {
				if (typeof response.off !== "function") {
					return;
				}
				for (const entry of listeners) {
					response.off(entry.event, entry.listener);
				}
			};
			const settle = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				removeListeners();
				const normalized = body.trim();
				resolve(normalized.length > 0 ? normalized : undefined);
			};
			const addListener = (
				event: string,
				listener: (...args: unknown[]) => void,
			): void => {
				response.on?.(event, listener);
				listeners.push({ event, listener });
			};
			const timeout = setTimeout(() => {
				settle();
			}, WS_UNEXPECTED_RESPONSE_BODY_TIMEOUT_MS);
			addListener("data", (chunk: unknown) => {
				if (body.length >= WS_UNEXPECTED_RESPONSE_BODY_MAX_CHARS) {
					return;
				}
				const text = this.toUnexpectedResponseChunkText(chunk);
				if (!text) {
					return;
				}
				const remaining = WS_UNEXPECTED_RESPONSE_BODY_MAX_CHARS - body.length;
				body += text.slice(0, remaining);
			});
			addListener("end", () => {
				settle();
			});
			addListener("error", () => {
				settle();
			});
		});
	}

	private async createUnexpectedResponseError(
		responseLike: unknown,
	): Promise<Error> {
		const response =
			responseLike && typeof responseLike === "object"
				? (responseLike as OpenAiUnexpectedResponseLike)
				: undefined;
		if (!response) {
			return new Error("unexpected server response");
		}
		const status =
			typeof response.statusCode === "number" ? response.statusCode : undefined;
		const headers = this.formatUnexpectedResponseHeaders(response.headers);
		const body = await this.readUnexpectedResponseBody(response);
		const detailParts: string[] = [];
		if (headers) {
			detailParts.push(`headers=${headers}`);
		}
		if (body) {
			detailParts.push(`body=${body}`);
		}
		const suffix = detailParts.length > 0 ? ` (${detailParts.join(" ")})` : "";
		return new Error(
			`unexpected server response${status ? `: ${status}` : ""}${suffix}`,
		);
	}

	private async waitForWsOpen(
		ws: OpenAiResponsesWsLike,
		signal?: AbortSignal,
	): Promise<void> {
		const maybeSocket = (ws as { socket?: unknown }).socket;
		if (!maybeSocket || typeof maybeSocket !== "object") {
			return;
		}
		const socket = maybeSocket as OpenAiNativeWsSocketLike;
		const openState = typeof socket.OPEN === "number" ? socket.OPEN : 1;
		const connectingState =
			typeof socket.CONNECTING === "number" ? socket.CONNECTING : 0;
		if (socket.readyState === openState) {
			return;
		}
		if (socket.readyState !== connectingState) {
			throw new Error(
				`openai websocket is not open (readyState=${String(socket.readyState ?? "unknown")})`,
			);
		}
		if (signal?.aborted) {
			throw createWsAbortError("openai websocket aborted before open");
		}
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const removeFns: Array<() => void> = [];
			const teardown = (): void => {
				for (const remove of removeFns) {
					remove();
				}
			};
			const settleResolve = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				teardown();
				resolve();
			};
			const settleReject = (error: unknown): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				teardown();
				reject(error);
			};
			const addSocketListener = (
				event: string,
				listener: (...args: unknown[]) => void,
			): void => {
				if (typeof socket.on === "function") {
					socket.on(event, listener);
					removeFns.push(() => {
						if (typeof socket.off === "function") {
							socket.off(event, listener);
						}
					});
					return;
				}
				if (typeof socket.addEventListener === "function") {
					socket.addEventListener(event, listener);
					removeFns.push(() => {
						if (typeof socket.removeEventListener === "function") {
							socket.removeEventListener(event, listener);
						}
					});
				}
			};
			const timeout = setTimeout(() => {
				settleReject(
					new ProviderTimeoutError("openai websocket connect timeout"),
				);
			}, this.wsConnectTimeoutMs);
			addSocketListener("open", () => {
				settleResolve();
			});
			addSocketListener("error", (error: unknown) => {
				settleReject(error);
			});
			addSocketListener("unexpected-response", (...args: unknown[]) => {
				void this.createUnexpectedResponseError(args[1])
					.then((error) => {
						settleReject(error);
					})
					.catch((error) => {
						settleReject(error);
					});
			});
			addSocketListener("close", (code: unknown) => {
				const closeCode = typeof code === "number" ? ` code=${code}` : "";
				settleReject(
					new Error(`openai websocket closed before open${closeCode}`),
				);
			});
			if (signal) {
				const onAbort = (): void => {
					settleReject(
						createWsAbortError("openai websocket aborted before open"),
					);
				};
				signal.addEventListener("abort", onAbort, { once: true });
				removeFns.push(() => {
					signal.removeEventListener("abort", onAbort);
				});
			}
			if (socket.readyState === openState) {
				settleResolve();
			}
		});
	}
}

const createWsAbortError = (message: string): Error => {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
};
