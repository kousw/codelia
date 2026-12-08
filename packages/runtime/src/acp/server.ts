import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import {
	type InitializeResult,
	type ModelListResult,
	RPC_ERROR_CODE,
	type RpcNotification,
	type RpcRequest,
	type RunMetricsNotify,
	type RunStartResult,
	type RunStatusNotify,
	type RunSummaryNotify,
	type SandboxGetResult,
	type SessionListResult,
	type UiConfirmRequestParams,
	type UiPickCancelledParams,
	type UiPickRequestParams,
} from "@codelia/protocol";
import {
	type AgentEvent,
	parseSandboxMode,
	type SandboxMode,
} from "@codelia/shared-types";
import { PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from "../constants";
import { log } from "../logger";
import {
	type AcpEventProjector,
	buildAcpModeState,
	buildAcpModelState,
	createAcpEventProjector,
	mapAcpPermissionOutcomeToConfirmResult,
	mapAcpPermissionOutcomeToPickResult,
	mapAcpPromptToRunInput,
	mapRunTerminationToStopReason,
	mapUiConfirmToAcpPermission,
	mapUiPickToAcpPermission,
	parseModelSelectionId,
} from "./mapping";
import {
	createInProcessRuntimeBridge,
	type RuntimeBridge,
	type RuntimeBridgeFactory,
} from "./runtime-bridge";
import {
	ACP_ERROR_CODE,
	ACP_PROTOCOL_VERSION,
	type AcpContentBlock,
	type AcpInitializeResult,
	type AcpRpcError,
	type AcpRpcId,
	type AcpRpcMessage,
	type AcpRpcNotification,
	type AcpRpcRequest,
	type AcpRpcResponse,
	type AcpSessionInfo,
	type AcpSessionUpdate,
} from "./types";

export type AcpServerOptions = {
	input?: Readable;
	output?: Writable;
	defaultCwd?: string;
	sandboxMode?: SandboxMode;
	sandboxModeSource?: "cli";
	connectRuntime?: RuntimeBridgeFactory;
	registerSignalHandlers?: boolean;
};

export type AcpServer = {
	closed: Promise<void>;
	close: (reason?: string) => void;
};

type PendingClientRequest = {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
	sessionId?: string;
	runtimeRequestId?: string;
};

type ActiveTurn = {
	runId: string | null;
	lastToolCallId: string | null;
	terminationReason?: string;
	summary?: RunSummaryNotify;
	lastMetrics?: RunMetricsNotify;
	cancelRequested: boolean;
	resolve: (result: {
		status: "completed" | "cancelled" | "error";
		message?: string;
		errorKind?: string;
		terminationReason?: string;
		summary?: RunSummaryNotify;
	}) => void;
};

type AcpSessionEntry = {
	sessionId: string;
	cwd: string;
	bridge: RuntimeBridge;
	projector: AcpEventProjector;
	knownProviders: string[];
	currentProvider: string;
	supportsSandboxManagement: boolean;
	activeTurn: ActiveTurn | null;
	pendingUiRequests: Map<
		string,
		{
			acpRequestId: AcpRpcId;
			cancel: () => void;
		}
	>;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

const isRpcId = (value: unknown): value is AcpRpcId =>
	typeof value === "string" ||
	(typeof value === "number" && Number.isFinite(value));

const isAcpRequest = (value: unknown): value is AcpRpcRequest => {
	const record = asRecord(value);
	return (
		record?.jsonrpc === "2.0" &&
		typeof record.method === "string" &&
		"id" in record &&
		isRpcId(record.id)
	);
};

const isAcpNotification = (value: unknown): value is AcpRpcNotification => {
	const record = asRecord(value);
	return (
		record?.jsonrpc === "2.0" &&
		typeof record.method === "string" &&
		!("id" in record)
	);
};

const isAcpResponse = (value: unknown): value is AcpRpcResponse => {
	const record = asRecord(value);
	return (
		record?.jsonrpc === "2.0" &&
		!("method" in record) &&
		"id" in record &&
		(record.id === null || isRpcId(record.id))
	);
};

const validateAbsoluteDirectory = async (
	rawCwd: unknown,
): Promise<{ ok: true; cwd: string } | { ok: false; message: string }> => {
	if (typeof rawCwd !== "string" || !rawCwd.trim()) {
		return { ok: false, message: "cwd must be a non-empty absolute path" };
	}
	if (!path.isAbsolute(rawCwd)) {
		return { ok: false, message: "cwd must be an absolute path" };
	}
	try {
		const resolved = await realpath(rawCwd);
		if (!(await stat(resolved)).isDirectory()) {
			return { ok: false, message: "cwd must be an existing directory" };
		}
		return { ok: true, cwd: resolved };
	} catch {
		return { ok: false, message: "cwd must be an accessible directory" };
	}
};

export const createAcpServer = (options: AcpServerOptions = {}): AcpServer => {
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	const connectRuntime = options.connectRuntime ?? createInProcessRuntimeBridge;
	const registerSignals = options.registerSignalHandlers !== false;

	let initialized = false;
	let closed = false;
	let nextServerRequestId = 0;
	let inputBuffer = "";
	const sessions = new Map<string, AcpSessionEntry>();
	const pendingClientRequests = new Map<string, PendingClientRequest>();

	let resolveClosed!: () => void;
	const closedPromise = new Promise<void>((resolve) => {
		resolveClosed = resolve;
	});

	const sendMessage = (message: AcpRpcMessage): void => {
		if (closed || output.destroyed || output.writableEnded) return;
		try {
			output.write(`${JSON.stringify(message)}\n`);
		} catch (error) {
			log(`acp stdout write failed: ${String(error)}`);
			close("write_failed");
		}
	};

	const sendResult = (id: AcpRpcId, result: unknown): void => {
		sendMessage({ jsonrpc: "2.0", id, result });
	};

	const sendError = (id: AcpRpcId | null, error: AcpRpcError): void => {
		sendMessage({ jsonrpc: "2.0", id, error });
	};

	const sendNotification = (method: string, params: unknown): void => {
		sendMessage({ jsonrpc: "2.0", method, params });
	};

	const sendSessionUpdate = (
		sessionId: string,
		update: AcpSessionUpdate,
	): void => {
		sendNotification("session/update", { sessionId, update });
	};

	const sendClientRequest = (
		method: string,
		params: unknown,
		meta?: { sessionId?: string; runtimeRequestId?: string },
	): { id: AcpRpcId; promise: Promise<unknown> } => {
		const id = `acp_req_${++nextServerRequestId}`;
		const promise = new Promise<unknown>((resolve, reject) => {
			if (closed) {
				reject(new Error("ACP server closed"));
				return;
			}
			pendingClientRequests.set(id, {
				resolve,
				reject,
				sessionId: meta?.sessionId,
				runtimeRequestId: meta?.runtimeRequestId,
			});
			sendMessage({ jsonrpc: "2.0", id, method, params });
		});
		return { id, promise };
	};

	const cancelSessionPendingUi = (session: AcpSessionEntry): void => {
		for (const pending of session.pendingUiRequests.values()) {
			pending.cancel();
		}
		session.pendingUiRequests.clear();
	};

	const attachSessionBridgeHandlers = (session: AcpSessionEntry): void => {
		session.bridge.setHandler({
			onNotification: (notification: RpcNotification) => {
				handleRuntimeNotification(session, notification);
			},
			onServerRequest: (request: RpcRequest) => {
				void handleRuntimeServerRequest(session, request);
			},
			onClose: (reason: string) => {
				cancelSessionPendingUi(session);
				const turn = session.activeTurn;
				if (turn) {
					session.activeTurn = null;
					turn.resolve({
						status: turn.cancelRequested ? "cancelled" : "error",
						message: `Runtime connection closed (${reason})`,
						terminationReason: turn.terminationReason,
						summary: turn.summary,
					});
				}
				sessions.delete(session.sessionId);
			},
		});
	};

	const handleRuntimeNotification = (
		session: AcpSessionEntry,
		notification: RpcNotification,
	): void => {
		if (notification.method === "agent.event") {
			const params = asRecord(notification.params);
			const runId = typeof params?.run_id === "string" ? params.run_id : "";
			const seq = typeof params?.seq === "number" ? params.seq : undefined;
			const event = params?.event as AgentEvent | undefined;
			const meta = asRecord(params?.meta);
			const replayed = meta?.replayed === true;
			if (!event || typeof event !== "object") return;
			if (
				!replayed &&
				session.activeTurn?.runId &&
				runId !== session.activeTurn.runId
			) {
				return;
			}
			if (!replayed && session.activeTurn) {
				if (event.type === "tool_call") {
					session.activeTurn.lastToolCallId = event.tool_call_id;
				}
				if (event.type === "final" && event.termination_reason) {
					session.activeTurn.terminationReason = event.termination_reason;
				}
			}
			const updates = session.projector.project(event, { replayed, seq });
			for (const update of updates) {
				sendSessionUpdate(session.sessionId, update);
			}
			return;
		}
		if (notification.method === "run.metrics") {
			const metrics = notification.params as RunMetricsNotify | undefined;
			if (
				metrics &&
				session.activeTurn?.runId &&
				metrics.run_id === session.activeTurn.runId
			) {
				session.activeTurn.lastMetrics = metrics;
			}
			return;
		}
		if (notification.method === "run.summary") {
			const summary = notification.params as RunSummaryNotify | undefined;
			if (
				summary &&
				session.activeTurn?.runId &&
				summary.run_id === session.activeTurn.runId
			) {
				session.activeTurn.summary = summary;
			}
			return;
		}
		if (notification.method === "run.status") {
			const status = notification.params as RunStatusNotify | undefined;
			if (
				!status ||
				!session.activeTurn ||
				(session.activeTurn.runId && status.run_id !== session.activeTurn.runId)
			) {
				return;
			}
			if (
				status.status === "completed" ||
				status.status === "cancelled" ||
				status.status === "error"
			) {
				const turn = session.activeTurn;
				session.activeTurn = null;
				cancelSessionPendingUi(session);
				turn.resolve({
					status: status.status,
					message: status.error?.message ?? status.message,
					errorKind: status.error?.kind,
					terminationReason: turn.terminationReason,
					summary: turn.summary,
				});
			}
			return;
		}
		if (notification.method === "ui.pick.cancelled") {
			const params = notification.params as UiPickCancelledParams | undefined;
			if (params?.id) {
				const pending = session.pendingUiRequests.get(params.id);
				if (pending) {
					session.pendingUiRequests.delete(params.id);
					pending.cancel();
				}
			}
		}
	};

	const handleRuntimeServerRequest = async (
		session: AcpSessionEntry,
		request: RpcRequest,
	): Promise<void> => {
		const runtimeId = String(request.id);
		if (request.method === "ui.prompt.request") {
			// ACP does not define a free-text prompt callback; fail closed.
			session.bridge.reply({
				jsonrpc: "2.0",
				id: runtimeId,
				result: { value: null },
			});
			return;
		}
		if (request.method === "ui.pick.request") {
			const params = request.params as UiPickRequestParams | undefined;
			if (!params || !Array.isArray(params.items)) {
				session.bridge.reply({
					jsonrpc: "2.0",
					id: runtimeId,
					result: { ids: [] },
				});
				return;
			}
			const fallbackToolCallId =
				session.activeTurn?.lastToolCallId ?? `perm_${runtimeId}`;
			const { request: permRequest, validOptionIds } = mapUiPickToAcpPermission(
				params,
				fallbackToolCallId,
			);
			let settled = false;
			const replyOnce = (ids: string[]) => {
				if (settled) return;
				settled = true;
				session.pendingUiRequests.delete(runtimeId);
				try {
					session.bridge.reply({
						jsonrpc: "2.0",
						id: runtimeId,
						result: { ids },
					});
				} catch {
					// Bridge already closed.
				}
			};
			const { id: acpReqId, promise } = sendClientRequest(
				"session/request_permission",
				{
					sessionId: session.sessionId,
					...permRequest,
				},
				{ sessionId: session.sessionId, runtimeRequestId: runtimeId },
			);
			session.pendingUiRequests.set(runtimeId, {
				acpRequestId: acpReqId,
				cancel: () => {
					pendingClientRequests.delete(String(acpReqId));
					replyOnce([]);
				},
			});
			try {
				const clientResult = await promise;
				const mapped = mapAcpPermissionOutcomeToPickResult(
					clientResult,
					validOptionIds,
				);
				replyOnce(mapped.ids);
			} catch {
				replyOnce([]);
			}
			return;
		}
		if (request.method === "ui.confirm.request") {
			const params = request.params as UiConfirmRequestParams | undefined;
			if (!params) {
				session.bridge.reply({
					jsonrpc: "2.0",
					id: runtimeId,
					result: { ok: false },
				});
				return;
			}
			const fallbackToolCallId =
				session.activeTurn?.lastToolCallId ?? `confirm_${runtimeId}`;
			const permRequest = mapUiConfirmToAcpPermission(
				params,
				fallbackToolCallId,
			);
			let settled = false;
			const replyOnce = (ok: boolean) => {
				if (settled) return;
				settled = true;
				session.pendingUiRequests.delete(runtimeId);
				try {
					session.bridge.reply({
						jsonrpc: "2.0",
						id: runtimeId,
						result: { ok },
					});
				} catch {
					// Bridge already closed.
				}
			};
			const { id: acpReqId, promise } = sendClientRequest(
				"session/request_permission",
				{
					sessionId: session.sessionId,
					...permRequest,
				},
				{ sessionId: session.sessionId, runtimeRequestId: runtimeId },
			);
			session.pendingUiRequests.set(runtimeId, {
				acpRequestId: acpReqId,
				cancel: () => {
					pendingClientRequests.delete(String(acpReqId));
					replyOnce(false);
				},
			});
			try {
				const clientResult = await promise;
				const mapped = mapAcpPermissionOutcomeToConfirmResult(clientResult);
				replyOnce(mapped.ok);
			} catch {
				replyOnce(false);
			}
			return;
		}
		session.bridge.reply({
			jsonrpc: "2.0",
			id: runtimeId,
			error: {
				code: RPC_ERROR_CODE.METHOD_NOT_FOUND,
				message: `Unsupported runtime callback in ACP mode: ${request.method}`,
			},
		});
	};

	const initializeSessionBridge = async (
		sessionId: string,
		cwd: string,
		isNewSession: boolean,
	): Promise<{
		session: AcpSessionEntry;
		init: InitializeResult;
		modes?: ReturnType<typeof buildAcpModeState>;
		models?: ReturnType<typeof buildAcpModelState>;
	}> => {
		const bridge = await connectRuntime({
			workingDir: cwd,
			...(options.sandboxMode ? { sandboxMode: options.sandboxMode } : {}),
			...(options.sandboxModeSource
				? { sandboxModeSource: options.sandboxModeSource }
				: {}),
			...(isNewSession ? { initialSessionId: sessionId } : {}),
		});
		const session: AcpSessionEntry = {
			sessionId,
			cwd,
			bridge,
			projector: createAcpEventProjector(),
			knownProviders: [],
			currentProvider: "openai",
			supportsSandboxManagement: false,
			activeTurn: null,
			pendingUiRequests: new Map(),
		};
		attachSessionBridgeHandlers(session);
		try {
			const init = await bridge.request<InitializeResult>("initialize", {
				protocol_version: PROTOCOL_VERSION,
				client: { name: "codelia-acp", version: SERVER_VERSION },
				ui_capabilities: {
					supports_text_delta: true,
					supports_pick: true,
					supports_confirm: true,
					supports_prompt: false,
					supports_structured_approval: true,
					supports_auth_management: true,
					can_open_local_browser: false,
				},
			});
			session.knownProviders = init?.model_providers ?? [];
			session.supportsSandboxManagement =
				init?.server_capabilities?.supports_sandbox_mode_management === true;

			let sandboxGet: SandboxGetResult | undefined;
			if (session.supportsSandboxManagement) {
				try {
					sandboxGet = await bridge.request<SandboxGetResult>(
						"sandbox.get",
						{},
					);
				} catch {
					// Fall back to initialize.sandbox_mode.
				}
			}
			let modelList: ModelListResult | undefined;
			try {
				modelList = await bridge.request<ModelListResult>("model.list", {
					include_details: true,
				});
				if (modelList?.provider) {
					session.currentProvider = modelList.provider;
				}
				if (modelList?.providers?.length) {
					session.knownProviders = modelList.providers;
				}
			} catch {
				// Best-effort model listing; session creation still succeeds.
			}
			const modes = buildAcpModeState(sandboxGet, init?.sandbox_mode?.value);
			const models = buildAcpModelState(modelList);
			return { session, init, modes, models };
		} catch (error) {
			bridge.close();
			throw error;
		}
	};

	const handleInitialize = (id: AcpRpcId, rawParams: unknown): void => {
		const params = asRecord(rawParams);
		const requestedVersion = params?.protocolVersion;
		if (
			typeof requestedVersion !== "number" ||
			!Number.isInteger(requestedVersion) ||
			requestedVersion < 1
		) {
			sendError(id, {
				code: ACP_ERROR_CODE.INVALID_PARAMS,
				message: "protocolVersion must be a positive integer",
			});
			return;
		}
		initialized = true;
		const result: AcpInitializeResult = {
			protocolVersion: Math.min(requestedVersion, ACP_PROTOCOL_VERSION),
			agentInfo: {
				name: SERVER_NAME === "codelia-runtime" ? "codelia" : SERVER_NAME,
				title: "Codelia",
				version: SERVER_VERSION,
			},
			agentCapabilities: {
				loadSession: true,
				promptCapabilities: {
					image: true,
					audio: false,
					embeddedContext: true,
				},
				mcpCapabilities: {
					http: false,
					sse: false,
				},
				sessionCapabilities: {
					list: {},
				},
			},
			authMethods: [],
		};
		sendResult(id, result);
	};

	const handleSessionNew = async (
		id: AcpRpcId,
		rawParams: unknown,
	): Promise<void> => {
		const params = asRecord(rawParams);
		const cwdCheck = await validateAbsoluteDirectory(
			params?.cwd ?? options.defaultCwd,
		);
		if (!cwdCheck.ok) {
			sendError(id, {
				code: ACP_ERROR_CODE.INVALID_PARAMS,
				message: cwdCheck.message,
			});
			return;
		}
		if (Array.isArray(params?.mcpServers) && params.mcpServers.length > 0) {
			log(
				`acp session/new received ${params.mcpServers.length} client mcpServers (using Codelia configured MCP servers)`,
			);
		}
		const sessionId = randomUUID();
		try {
			const { session, modes, models } = await initializeSessionBridge(
				sessionId,
				cwdCheck.cwd,
				true,
			);
			sessions.set(sessionId, session);
			sendResult(id, {
				sessionId,
				...(modes ? { modes } : {}),
				...(models ? { models } : {}),
			});
		} catch (error) {
			sendError(id, {
				code: ACP_ERROR_CODE.INTERNAL_ERROR,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const handleSessionLoad = async (
		id: AcpRpcId,
		rawParams: unknown,
	): Promise<void> => {
		const params = asRecord(rawParams);
		const sessionId =
			typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
		if (!sessionId) {
			sendError(id, {
				code: ACP_ERROR_CODE.INVALID_PARAMS,
				message: "sessionId is required",
			});
			return;
		}
		const cwdCheck = await validateAbsoluteDirectory(
			params?.cwd ?? options.defaultCwd,
		);
		if (!cwdCheck.ok) {
			sendError(id, {
				code: ACP_ERROR_CODE.INVALID_PARAMS,
				message: cwdCheck.message,
			});
			return;
		}
		const existing = sessions.get(sessionId);
		if (existing?.activeTurn) {
			sendError(id, {
				code: ACP_ERROR_CODE.SESSION_BUSY,
				message: "Session has an active prompt turn",
			});
			return;
		}
		if (existing) {
			existing.bridge.close();
			sessions.delete(sessionId);
		}
		let session: AcpSessionEntry | undefined;
		try {
			const setup = await initializeSessionBridge(
				sessionId,
				cwdCheck.cwd,
				false,
			);
			session = setup.session;
			await session.bridge.request("session.open", { session_id: sessionId });
			// Replayed agent.event notifications emit ACP session/update before response.
			await session.bridge.request("session.history", {
				session_id: sessionId,
			});
			sessions.set(sessionId, session);
			sendResult(id, {
				...(setup.modes ? { modes: setup.modes } : {}),
				...(setup.models ? { models: setup.models } : {}),
			});
		} catch (error) {
			session?.bridge.close();
			const code = (error as { code?: number })?.code;
			sendError(id, {
				code:
					code === RPC_ERROR_CODE.SESSION_NOT_FOUND
						? ACP_ERROR_CODE.RESOURCE_NOT_FOUND
						: code === RPC_ERROR_CODE.INVALID_PARAMS
							? ACP_ERROR_CODE.INVALID_PARAMS
							: ACP_ERROR_CODE.INTERNAL_ERROR,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const handleSessionList = async (
		id: AcpRpcId,
		rawParams: unknown,
	): Promise<void> => {
		const params = asRecord(rawParams);
		let filterCwd: string | undefined;
		if (params?.cwd !== undefined) {
			const cwdCheck = await validateAbsoluteDirectory(params.cwd);
			if (!cwdCheck.ok) {
				sendError(id, {
					code: ACP_ERROR_CODE.INVALID_PARAMS,
					message: cwdCheck.message,
				});
				return;
			}
			filterCwd = cwdCheck.cwd;
		}
		let temporaryBridge: RuntimeBridge | null = null;
		try {
			let bridge = sessions.values().next().value?.bridge;
			if (!bridge) {
				const fallbackCwd = filterCwd ?? options.defaultCwd ?? process.cwd();
				temporaryBridge = await connectRuntime({
					workingDir: fallbackCwd,
					...(options.sandboxMode ? { sandboxMode: options.sandboxMode } : {}),
					...(options.sandboxModeSource
						? { sandboxModeSource: options.sandboxModeSource }
						: {}),
				});
				await temporaryBridge.request("initialize", {
					protocol_version: PROTOCOL_VERSION,
					client: { name: "codelia-acp", version: SERVER_VERSION },
					ui_capabilities: { supports_auth_management: true },
				});
				bridge = temporaryBridge;
			}
			const list = await bridge.request<SessionListResult>("session.list", {
				scope: filterCwd ? "current_workspace" : "all",
				...(filterCwd ? { workspace_root: filterCwd } : {}),
			});
			const acpSessions: AcpSessionInfo[] = (list?.sessions ?? []).map(
				(entry) => ({
					sessionId: entry.session_id,
					cwd:
						entry.workspace_root ??
						filterCwd ??
						options.defaultCwd ??
						process.cwd(),
					...(entry.last_user_message
						? { title: entry.last_user_message.slice(0, 120) }
						: {}),
					...(entry.updated_at ? { updatedAt: entry.updated_at } : {}),
				}),
			);
			sendResult(id, { sessions: acpSessions });
		} catch (error) {
			sendError(id, {
				code: ACP_ERROR_CODE.INTERNAL_ERROR,
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			temporaryBridge?.close();
		}
	};

	const handleSessionSetMode = async (
		id: AcpRpcId,
		rawParams: unknown,
	): Promise<void> => {
		const params = asRecord(rawParams);
		const sessionId =
			typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
		const mode =
			typeof params?.modeId === "string"
				? parseSandboxMode(params.modeId.trim())
				: undefined;
		const session = sessions.get(sessionId);
		if (!session) {
			sendError(id, {
				code: ACP_ERROR_CODE.RESOURCE_NOT_FOUND,
				message: `Unknown session: ${sessionId}`,
			});
			return;
		}
		if (!mode) {
			sendError(id, {
				code: ACP_ERROR_CODE.INVALID_PARAMS,
				message:
					"Invalid modeId (expected readonly, workspace-write, or full-access)",
			});
			return;
		}
		try {
			await session.bridge.request("sandbox.set", { mode });
			sendSessionUpdate(sessionId, {
				sessionUpdate: "current_mode_update",
				currentModeId: mode,
			});
			sendResult(id, {});
		} catch (error) {
			const data = asRecord((error as { data?: unknown })?.data);
			if (data?.reason === "already_effective") {
				sendResult(id, {});
				return;
			}
			const code = (error as { code?: number })?.code;
			sendError(id, {
				code:
					code === RPC_ERROR_CODE.RUNTIME_BUSY
						? ACP_ERROR_CODE.SESSION_BUSY
						: ACP_ERROR_CODE.INVALID_PARAMS,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const handleSessionSetModel = async (
		id: AcpRpcId,
		rawParams: unknown,
	): Promise<void> => {
		const params = asRecord(rawParams);
		const sessionId =
			typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
		const rawModelId =
			typeof params?.modelId === "string" ? params.modelId.trim() : "";
		const session = sessions.get(sessionId);
		if (!session) {
			sendError(id, {
				code: ACP_ERROR_CODE.RESOURCE_NOT_FOUND,
				message: `Unknown session: ${sessionId}`,
			});
			return;
		}
		if (!rawModelId) {
			sendError(id, {
				code: ACP_ERROR_CODE.INVALID_PARAMS,
				message: "modelId is required",
			});
			return;
		}
		try {
			const { provider, name } = parseModelSelectionId(
				rawModelId,
				session.knownProviders,
				session.currentProvider,
			);
			const updated = await session.bridge.request<{
				provider?: string;
			}>("model.set", {
				provider,
				name,
				scope: "session",
			});
			if (updated?.provider) {
				session.currentProvider = updated.provider;
			}
			sendResult(id, {});
		} catch (error) {
			const code = (error as { code?: number })?.code;
			sendError(id, {
				code:
					code === RPC_ERROR_CODE.RUNTIME_BUSY
						? ACP_ERROR_CODE.SESSION_BUSY
						: ACP_ERROR_CODE.INVALID_PARAMS,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const handleSessionPrompt = async (
		id: AcpRpcId,
		rawParams: unknown,
	): Promise<void> => {
		const params = asRecord(rawParams);
		const sessionId =
			typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
		const session = sessions.get(sessionId);
		if (!session) {
			sendError(id, {
				code: ACP_ERROR_CODE.RESOURCE_NOT_FOUND,
				message: `Unknown session: ${sessionId}`,
			});
			return;
		}
		if (session.activeTurn) {
			sendError(id, {
				code: ACP_ERROR_CODE.SESSION_BUSY,
				message: "Session already has an active prompt turn",
			});
			return;
		}
		if (!Array.isArray(params?.prompt)) {
			sendError(id, {
				code: ACP_ERROR_CODE.INVALID_PARAMS,
				message: "prompt must be an array of content blocks",
			});
			return;
		}
		let runInput: ReturnType<typeof mapAcpPromptToRunInput>;
		try {
			runInput = mapAcpPromptToRunInput(params.prompt as AcpContentBlock[]);
		} catch (error) {
			sendError(id, {
				code: ACP_ERROR_CODE.INVALID_PARAMS,
				message: error instanceof Error ? error.message : String(error),
			});
			return;
		}

		session.projector.resetTurn();
		let resolveTurn!: ActiveTurn["resolve"];
		const turnPromise = new Promise<Parameters<ActiveTurn["resolve"]>[0]>(
			(resolve) => {
				resolveTurn = resolve;
			},
		);
		const turn: ActiveTurn = {
			runId: null,
			lastToolCallId: null,
			cancelRequested: false,
			resolve: resolveTurn,
		};
		session.activeTurn = turn;

		try {
			const started = await session.bridge.request<RunStartResult>(
				"run.start",
				{ input: runInput },
			);
			turn.runId = started.run_id;
			if (turn.cancelRequested && turn.runId) {
				void session.bridge
					.request("run.cancel", {
						run_id: turn.runId,
						reason: "acp_session_cancel",
					})
					.catch(() => undefined);
			}
		} catch (error) {
			if (session.activeTurn === turn) {
				session.activeTurn = null;
			}
			sendError(id, {
				code: ACP_ERROR_CODE.INTERNAL_ERROR,
				message: error instanceof Error ? error.message : String(error),
			});
			return;
		}

		const outcome = await turnPromise;
		if (outcome.status === "error") {
			sendError(id, {
				code:
					outcome.errorKind === "auth"
						? ACP_ERROR_CODE.AUTH_REQUIRED
						: ACP_ERROR_CODE.INTERNAL_ERROR,
				message: outcome.message ?? "Agent run failed",
			});
			return;
		}
		const stopReason = mapRunTerminationToStopReason(
			outcome.status,
			outcome.terminationReason,
		);
		const usageMeta = outcome.summary
			? {
					_meta: {
						codelia: {
							runId: outcome.summary.run_id,
							durationMs: outcome.summary.duration_ms,
							usage: outcome.summary.run,
							costUsd: outcome.summary.run.total_cost_usd ?? null,
						},
					},
				}
			: {};
		sendResult(id, {
			stopReason,
			...usageMeta,
		});
	};

	const handleSessionCancel = (rawParams: unknown): void => {
		const params = asRecord(rawParams);
		const sessionId =
			typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
		const session = sessions.get(sessionId);
		if (!session) return;
		cancelSessionPendingUi(session);
		const turn = session.activeTurn;
		if (!turn) return;
		turn.cancelRequested = true;
		if (turn.runId) {
			void session.bridge
				.request("run.cancel", {
					run_id: turn.runId,
					reason: "acp_session_cancel",
				})
				.catch(() => undefined);
		}
	};

	const handleIncomingRequest = async (
		request: AcpRpcRequest,
	): Promise<void> => {
		const { id, method, params } = request;
		if (method === "initialize") {
			handleInitialize(id, params);
			return;
		}
		if (method === "authenticate") {
			sendResult(id, {});
			return;
		}
		if (!initialized) {
			sendError(id, {
				code: ACP_ERROR_CODE.INVALID_REQUEST,
				message: "Server not initialized; send initialize first",
			});
			return;
		}
		switch (method) {
			case "session/new":
				await handleSessionNew(id, params);
				return;
			case "session/load":
				await handleSessionLoad(id, params);
				return;
			case "session/list":
				await handleSessionList(id, params);
				return;
			case "session/set_mode":
				await handleSessionSetMode(id, params);
				return;
			case "session/set_model":
				await handleSessionSetModel(id, params);
				return;
			case "session/prompt":
				await handleSessionPrompt(id, params);
				return;
			default:
				sendError(id, {
					code: ACP_ERROR_CODE.METHOD_NOT_FOUND,
					message: `Method not found: ${method}`,
				});
		}
	};

	const handleIncomingMessage = (parsed: unknown): void => {
		if (isAcpResponse(parsed)) {
			if (parsed.id === null) return;
			const pending = pendingClientRequests.get(String(parsed.id));
			if (!pending) return;
			pendingClientRequests.delete(String(parsed.id));
			if (parsed.error) {
				pending.reject(new Error(parsed.error.message));
			} else {
				pending.resolve(parsed.result);
			}
			return;
		}
		if (isAcpRequest(parsed)) {
			const runRequest = () =>
				handleIncomingRequest(parsed).catch((error) => {
					sendError(parsed.id, {
						code: ACP_ERROR_CODE.INTERNAL_ERROR,
						message: error instanceof Error ? error.message : String(error),
					});
				});
			if (parsed.method === "session/prompt") {
				void controlChain.then(runRequest);
			} else {
				inFlightControlCount += 1;
				controlChain = controlChain.then(runRequest).finally(() => {
					inFlightControlCount -= 1;
					if (inputEnded && inFlightControlCount === 0) {
						close("stdin_end");
					}
				});
			}
			return;
		}
		if (isAcpNotification(parsed)) {
			if (parsed.method === "session/cancel") {
				handleSessionCancel(parsed.params);
			}
			return;
		}
		sendError(null, {
			code: ACP_ERROR_CODE.INVALID_REQUEST,
			message: "Invalid JSON-RPC 2.0 message",
		});
	};

	const onData = (chunk: string | Buffer): void => {
		inputBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
		let nl = inputBuffer.indexOf("\n");
		while (nl >= 0) {
			const line = inputBuffer.slice(0, nl).trim();
			inputBuffer = inputBuffer.slice(nl + 1);
			if (line.length > 0) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch {
					sendError(null, {
						code: ACP_ERROR_CODE.PARSE_ERROR,
						message: "Invalid JSON",
					});
					nl = inputBuffer.indexOf("\n");
					continue;
				}
				handleIncomingMessage(parsed);
			}
			nl = inputBuffer.indexOf("\n");
		}
	};

	let controlChain = Promise.resolve();
	let inFlightControlCount = 0;
	let inputEnded = false;

	const onInputEnd = (): void => {
		if (inputEnded) return;
		inputEnded = true;
		if (inFlightControlCount === 0) {
			close("stdin_end");
		}
	};
	const onInputError = (): void => close("stdin_error");
	const onOutputError = (): void => close("stdout_error");
	const onSignal = (signal: NodeJS.Signals): void => {
		close(signal);
	};

	const removeListeners = (): void => {
		input.off("data", onData);
		input.off("end", onInputEnd);
		input.off("close", onInputEnd);
		input.off("error", onInputError);
		output.off("error", onOutputError);
		if (registerSignals) {
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
		}
	};

	const close = (reason = "closed"): void => {
		if (closed) return;
		closed = true;
		removeListeners();
		for (const pending of pendingClientRequests.values()) {
			pending.reject(new Error(`ACP server closed (${reason})`));
		}
		pendingClientRequests.clear();
		for (const session of [...sessions.values()]) {
			cancelSessionPendingUi(session);
			if (session.activeTurn?.runId) {
				try {
					void session.bridge
						.request("run.cancel", {
							run_id: session.activeTurn.runId,
							reason: `acp_shutdown:${reason}`,
						})
						.catch(() => undefined);
				} catch {
					// Bridge may already be closed.
				}
			}
			session.bridge.close();
		}
		sessions.clear();
		resolveClosed();
	};

	input.setEncoding("utf8");
	input.on("data", onData);
	input.once("end", onInputEnd);
	input.once("close", onInputEnd);
	input.once("error", onInputError);
	output.once("error", onOutputError);
	if (registerSignals) {
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);
	}
	if (input.readableEnded || input.destroyed) {
		close("stdin_already_ended");
	} else {
		input.resume();
	}

	return {
		closed: closedPromise,
		close,
	};
};

export const startAcpServer = async (
	options: AcpServerOptions = {},
): Promise<void> => {
	const server = createAcpServer(options);
	await server.closed;
};
