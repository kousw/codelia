import type { Tool, ToolContext, ToolResult } from "@codelia/core";
import {
	getInitializeProtocolVersion,
	getMcpCompatibleProtocolVersions,
	getMcpProtocolVersion,
	isSupportedMcpProtocolVersion,
	type McpListResult,
	type McpListScope,
	type McpListServer,
	type McpServerState,
	type McpServerToolLoading,
} from "@codelia/protocol";
import { DEFAULT_OAUTH_REFRESH_TIMEOUT_MS } from "@codelia/storage";
import {
	type ResolvedMcpServerConfig,
	resolveMcpServers,
	resolveMcpToolDiscoveryConfig,
} from "../config";
import { SERVER_NAME, SERVER_VERSION } from "../constants";
import type { ShellChild } from "../permissions/shell-backend";
import {
	MCP_AUTH_VERSION,
	type McpAuthFile,
	McpAuthStore,
	type McpOAuthTokens,
	type McpServerAuthBinding,
} from "./auth-store";
import {
	computeMcpCatalogDigest,
	type McpCatalogServerSnapshot,
	type McpCatalogSnapshot,
	type McpCatalogToolEntry,
	resolveMcpToolLoadingPlan,
	sortMcpCatalogSnapshot,
	toMcpCatalogToolEntry,
} from "./catalog";
import {
	HttpMcpClient,
	isMcpHttpAuthError,
	isMcpHttpSessionExpiredError,
	type McpClient,
	type McpServerNotification,
	StdioMcpClient,
} from "./client";
import {
	diffToolDescriptors,
	hasToolDiffChanges,
	type McpCatalogChangeEvent,
	type McpReloadOutcome,
	McpReminderAccumulator,
	McpServerBusyError,
	McpServerLifecycleCoordinator,
	McpUnknownServerError,
	raceWithAbort,
} from "./lifecycle";
import {
	type DiscoveredOAuthConfig,
	fetchDiscoveredOAuthConfig,
	mcpEntryMatchesServer,
	parseTokenResponse,
	resolveMcpServerBinding,
} from "./oauth-helpers";
import { McpReconnectController, type McpReconnectOptions } from "./reconnect";
import {
	createMcpToolAdapter,
	executeMcpToolCall,
	fetchAllMcpTools,
	hasToolCapability,
	type McpToolDescriptor,
} from "./tooling";

const OAUTH_TOKEN_EXPIRY_SKEW_MS = 60_000;

type McpServerRuntime = {
	config: ResolvedMcpServerConfig;
	state: McpServerState;
	last_error?: string;
	last_connected_at?: string;
	tools_count?: number;
	client?: McpClient;
	descriptors: McpToolDescriptor[];
	toolAdapters: Tool[];
	dirty?: boolean;
};

export type { McpCatalogChangeEvent, McpReloadOutcome } from "./lifecycle";
export { McpServerBusyError, McpUnknownServerError } from "./lifecycle";

export type McpOAuthPromptConfig = {
	issuer?: string;
	authorization_url?: string;
	token_url?: string;
	registration_url?: string;
	resource?: string;
	scope?: string;
	code_challenge_methods_supported?: string[];
	client_id?: string;
	client_secret?: string;
};
type ResolvedOAuthConfig = McpOAuthPromptConfig;

const awaitWithAbort = <T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> => {
	if (signal.aborted) {
		return Promise.reject(
			signal.reason instanceof Error
				? signal.reason
				: new Error("MCP OAuth token refresh timed out"),
		);
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			reject(
				signal.reason instanceof Error
					? signal.reason
					: new Error("MCP OAuth token refresh timed out"),
			);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
};

const nowIso = (): string => new Date().toISOString();

const describeError = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const toListServer = (
	id: string,
	runtime: McpServerRuntime,
	toolLoading?: McpServerToolLoading,
): McpListServer => ({
	id,
	transport: runtime.config.transport,
	source: runtime.config.source,
	enabled: runtime.config.enabled,
	state: runtime.state,
	loaded: true,
	...(toolLoading ? { tool_loading: toolLoading } : {}),
	...(runtime.dirty ? { dirty: true } : {}),
	tools: runtime.tools_count,
	last_error: runtime.last_error,
	last_connected_at: runtime.last_connected_at,
});

type ManagerOptions = {
	workingDir: string;
	spawnStdio?: (
		config: ResolvedMcpServerConfig,
		signal: AbortSignal,
	) => Promise<ShellChild>;
	log: (message: string) => void;
	/** Optional override for OAuth refresh timeout (defaults to 30s). */
	refreshTimeoutMs?: number;
	onCatalogChanged?: (event: McpCatalogChangeEvent) => void;
	reconnectOptions?: McpReconnectOptions;
};

export type McpConnectOptions = {
	onStatus?: (message: string) => void;
	requestOAuthTokens?: (params: {
		server_id: string;
		error: string;
		oauth: McpOAuthPromptConfig;
		signal: AbortSignal;
	}) => Promise<McpOAuthTokens | null>;
};

const isAuthRequiredError = (error: unknown): boolean => {
	if (isMcpHttpAuthError(error)) return true;
	const message = describeError(error).toLowerCase();
	return message.includes("mcp http 401") || message.includes("unauthorized");
};

export class McpManager {
	private readonly servers = new Map<string, McpServerRuntime>();
	private readonly clients = new Set<McpClient>();
	private readonly authStore = new McpAuthStore();
	private startPromise: Promise<void> | null = null;
	private initChain: Promise<void> = Promise.resolve();
	private initialized = false;
	private closePromise: Promise<void> | null = null;
	private closed = false;
	private readonly shutdownController = new AbortController();
	private authFile: McpAuthFile = { version: MCP_AUTH_VERSION, servers: {} };
	private readonly discoveredOAuth = new Map<string, DiscoveredOAuthConfig>();
	private readonly serverLoadingModes = new Map<string, McpServerToolLoading>();
	private discoveryToolsRegistered = false;
	private readonly reminders = new McpReminderAccumulator();
	private readonly lifecycle = new McpServerLifecycleCoordinator();
	private readonly reconnect: McpReconnectController;
	private startedWithOAuthFlow = false;
	private requestOAuthTokensCallback?: McpConnectOptions["requestOAuthTokens"];

	constructor(private readonly options: ManagerOptions) {
		this.reconnect = new McpReconnectController(options.reconnectOptions);
	}

	private enqueueInit(task: () => Promise<void>): Promise<void> {
		const next = this.initChain.then(task, task);
		this.initChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	start(connectOptions?: McpConnectOptions): Promise<void> {
		if (this.closed) return Promise.reject(new Error("MCP manager is closed"));
		if (connectOptions?.requestOAuthTokens) {
			this.requestOAuthTokensCallback = connectOptions.requestOAuthTokens;
		}
		const wantsOAuthFlow = !!connectOptions?.requestOAuthTokens;
		if (!this.startPromise) {
			this.startPromise = this.enqueueInit(() =>
				this.initialize(connectOptions),
			);
		} else if (wantsOAuthFlow && !this.startedWithOAuthFlow) {
			this.startPromise = this.enqueueInit(() =>
				this.retryAuthRequiredServers(connectOptions),
			);
		}
		return this.startPromise;
	}

	async getTools(connectOptions?: McpConnectOptions): Promise<Tool[]> {
		await this.start(connectOptions);
		return Array.from(this.servers.values()).flatMap(
			(server) => server.toolAdapters,
		);
	}

	getToolsForServers(serverIds: ReadonlySet<string>): Tool[] {
		const tools: Tool[] = [];
		for (const [id, server] of this.servers.entries()) {
			if (!serverIds.has(id)) continue;
			tools.push(...server.toolAdapters);
		}
		return tools;
	}

	getCurrentCatalogSnapshot(): McpCatalogSnapshot {
		const servers: McpCatalogServerSnapshot[] = [];
		for (const [id, runtime] of this.servers.entries()) {
			servers.push({
				id,
				transport: runtime.config.transport,
				source: runtime.config.source,
				enabled: runtime.config.enabled,
				state: runtime.state,
				configuredLoading: runtime.config.tool_loading,
				tools: runtime.descriptors.map((descriptor) =>
					toMcpCatalogToolEntry(id, descriptor),
				),
			});
		}
		return sortMcpCatalogSnapshot({ servers });
	}

	async getCatalogSnapshot(
		connectOptions?: McpConnectOptions,
	): Promise<McpCatalogSnapshot> {
		await this.start(connectOptions);
		return this.getCurrentCatalogSnapshot();
	}

	findCatalogTool(
		serverId: string,
		toolName: string,
	):
		| { server: McpCatalogServerSnapshot; tool?: McpCatalogToolEntry }
		| undefined {
		const runtime = this.servers.get(serverId);
		if (!runtime) return undefined;
		const tools = runtime.descriptors.map((descriptor) =>
			toMcpCatalogToolEntry(serverId, descriptor),
		);
		const server: McpCatalogServerSnapshot = {
			id: serverId,
			transport: runtime.config.transport,
			source: runtime.config.source,
			enabled: runtime.config.enabled,
			state: runtime.state,
			configuredLoading: runtime.config.tool_loading,
			tools,
		};
		const tool = tools.find((entry) => entry.toolName === toolName);
		return { server, tool };
	}

	setServerLoadingModes(
		modes: ReadonlyMap<string, McpServerToolLoading>,
		discoveryToolsRegistered?: boolean,
		options?: { clearDirty?: boolean },
	): void {
		this.serverLoadingModes.clear();
		for (const [id, mode] of modes.entries()) {
			this.serverLoadingModes.set(id, mode);
		}
		if (discoveryToolsRegistered !== undefined) {
			this.discoveryToolsRegistered = discoveryToolsRegistered;
		} else {
			this.discoveryToolsRegistered = Array.from(modes.values()).some(
				(mode) => mode === "deferred",
			);
		}
		if (options?.clearDirty !== false) {
			for (const runtime of this.servers.values()) {
				runtime.dirty = false;
			}
		}
	}

	getServerGeneration(serverId: string): number {
		return this.lifecycle.getGeneration(serverId);
	}

	computeCurrentCatalogDigest(): string | null {
		const snapshot = this.getCurrentCatalogSnapshot();
		const hasEnabled = snapshot.servers.some((server) => server.enabled);
		return hasEnabled ? computeMcpCatalogDigest(snapshot) : null;
	}

	async ensureServerReady(
		serverId: string,
		signal?: AbortSignal,
	): Promise<void> {
		const runtime = this.servers.get(serverId);
		if (!runtime || !runtime.config.enabled) return;
		if (
			runtime.config.transport === "stdio" &&
			(!runtime.client || runtime.state !== "ready")
		) {
			await this.reconnectStdioServer(serverId, signal);
		}
	}

	drainCatalogChangeReminders(): string[] {
		return this.reminders.drain();
	}

	async invokeTool(
		serverId: string,
		toolName: string,
		args: unknown,
		ctx: ToolContext,
	): Promise<ToolResult> {
		const runtime = this.servers.get(serverId);
		if (!runtime) {
			throw new McpUnknownServerError(serverId);
		}
		if (!runtime.config.enabled) {
			throw new Error(`MCP server '${serverId}' is disabled`);
		}
		if (
			runtime.config.transport === "stdio" &&
			(!runtime.client || runtime.state !== "ready")
		) {
			await this.reconnectStdioServer(serverId, ctx.signal);
		} else if (runtime.config.transport === "http") {
			const pendingReinit = this.reconnect.getInFlight<void>(
				`reinit:${serverId}`,
			);
			if (pendingReinit) {
				await raceWithAbort(pendingReinit, ctx.signal);
			}
			const currentHttp = this.servers.get(serverId);
			if (
				currentHttp &&
				currentHttp.state === "error" &&
				currentHttp.client instanceof HttpMcpClient
			) {
				await this.reinitializeHttpSession(
					serverId,
					currentHttp.client,
					undefined,
					ctx.signal,
				);
			}
		}
		const activeRuntime = this.servers.get(serverId);
		if (!activeRuntime?.client || activeRuntime.state !== "ready") {
			throw new Error(
				`MCP server '${serverId}' is not ready (state=${activeRuntime?.state ?? "unknown"})`,
			);
		}
		const expectedGeneration = this.lifecycle.getGeneration(serverId);
		const clientRef = activeRuntime.client;
		const releaseCall = this.lifecycle.beginCall(serverId);
		try {
			return await executeMcpToolCall({
				serverId,
				toolName,
				args,
				timeoutMs: activeRuntime.config.request_timeout_ms,
				client: clientRef,
				signal: ctx.signal,
			});
		} catch (error) {
			if (
				activeRuntime.config.transport === "http" &&
				clientRef instanceof HttpMcpClient &&
				isMcpHttpSessionExpiredError(error) &&
				this.lifecycle.isCurrentGeneration(serverId, expectedGeneration)
			) {
				await this.reinitializeHttpSession(
					serverId,
					clientRef,
					error.sessionGeneration,
					ctx.signal,
				);
				if (!this.lifecycle.isCurrentGeneration(serverId, expectedGeneration)) {
					throw new Error("approval_expired");
				}
				const refreshed = this.servers.get(serverId);
				if (
					!refreshed?.client ||
					refreshed.client !== clientRef ||
					refreshed.state !== "ready"
				) {
					throw error;
				}
				return executeMcpToolCall({
					serverId,
					toolName,
					args,
					timeoutMs: refreshed.config.request_timeout_ms,
					client: clientRef,
					signal: ctx.signal,
				});
			}
			throw error;
		} finally {
			releaseCall();
		}
	}

	list(_scope: McpListScope = "loaded"): McpListResult {
		const servers = Array.from(this.servers.entries())
			.map(([id, runtime]) =>
				toListServer(id, runtime, this.serverLoadingModes.get(id)),
			)
			.sort((left, right) => left.id.localeCompare(right.id));
		return { servers };
	}

	async listConfigured(): Promise<McpListResult> {
		let configs: ResolvedMcpServerConfig[] = [];
		try {
			configs = await resolveMcpServers(this.options.workingDir);
		} catch (error) {
			this.options.log(
				`failed to resolve configured mcp servers: ${describeError(error)}`,
			);
			return this.list("loaded");
		}
		const servers: McpListServer[] = configs.map((config) => {
			const loaded = this.servers.get(config.id);
			if (loaded) {
				return toListServer(
					config.id,
					{
						...loaded,
						config,
						state: config.enabled ? loaded.state : "disabled",
						tools_count: config.enabled ? loaded.tools_count : 0,
					},
					this.serverLoadingModes.get(config.id),
				);
			}
			return {
				id: config.id,
				transport: config.transport,
				source: config.source,
				enabled: config.enabled,
				state: config.enabled ? "unloaded" : "disabled",
				loaded: false,
				tools: 0,
			};
		});
		servers.sort((left, right) => left.id.localeCompare(right.id));
		return { servers };
	}

	async reload(params?: {
		serverId?: string;
		connectOptions?: McpConnectOptions;
		onReconciled?: (outcome: McpReloadOutcome) => void;
	}): Promise<McpReloadOutcome> {
		if (this.closed) {
			throw new Error("MCP manager is closed");
		}
		if (this.startPromise) {
			// Best-effort wait for initial startup to finish before mutating server state;
			// startup failures are already recorded per server and should not block manual reload.
			await this.startPromise.catch(() => undefined);
		}
		if (this.closed) {
			return {
				result: this.list("loaded"),
				reloaded: [],
				eagerAffected: false,
			};
		}
		const targetServerId = params?.serverId?.trim() || undefined;
		const connectOptions: McpConnectOptions = {
			...params?.connectOptions,
			requestOAuthTokens:
				params?.connectOptions?.requestOAuthTokens ??
				this.requestOAuthTokensCallback,
		};

		const [configs, nextDiscoveryConfig] = await Promise.all([
			resolveMcpServers(this.options.workingDir),
			resolveMcpToolDiscoveryConfig(this.options.workingDir),
		]);
		if (this.closed) {
			return {
				result: this.list("loaded"),
				reloaded: [],
				eagerAffected: false,
			};
		}
		const configById = new Map(configs.map((cfg) => [cfg.id, cfg]));
		if (
			targetServerId &&
			!configById.has(targetServerId) &&
			!this.servers.has(targetServerId)
		) {
			throw new McpUnknownServerError(targetServerId);
		}
		const targetIds = targetServerId
			? [targetServerId]
			: Array.from(
					new Set([...this.servers.keys(), ...configById.keys()]),
				).sort();

		for (const id of targetIds) {
			const activeCalls = this.lifecycle.getInFlightCalls(id);
			if (activeCalls > 0) {
				throw new McpServerBusyError(id, activeCalls);
			}
		}

		if (
			configs.some((config) => config.enabled && config.transport !== "stdio")
		) {
			try {
				this.authFile = await this.authStore.load();
			} catch (error) {
				this.options.log(
					`failed to reload mcp-auth.json: ${describeError(error)}`,
				);
			}
		}

		const previousDescriptors = new Map<string, McpToolDescriptor[]>();
		const previousLoadingModes = new Map(this.serverLoadingModes);
		const hadDiscoveryTools = this.discoveryToolsRegistered;
		for (const [id, runtime] of this.servers.entries()) {
			previousDescriptors.set(id, runtime.descriptors);
		}

		let eagerAffected = false;
		const reloaded: string[] = [];

		const settled = await Promise.allSettled(
			targetIds.map((id) =>
				this.lifecycle.runSerialized(id, async () => {
					if (this.closed) return;
					const activeCalls = this.lifecycle.getInFlightCalls(id);
					if (activeCalls > 0) {
						throw new McpServerBusyError(id, activeCalls);
					}
					this.reconnect.reset(id);
					this.lifecycle.clearServer(id);
					this.discoveredOAuth.delete(id);
					const nextGen = this.lifecycle.bumpGeneration(id);
					const existing = this.servers.get(id);
					const nextConfig = configById.get(id);
					if (existing?.client) {
						const closingClient = existing.client;
						// Surface close failures instead of silently detaching a live process/client.
						await closingClient.close();
						this.clients.delete(closingClient);
						existing.client = undefined;
					}
					if (!nextConfig) {
						this.servers.delete(id);
						this.reminders.clearServer(id);
						reloaded.push(id);
						if ((previousLoadingModes.get(id) ?? "eager") === "eager") {
							eagerAffected = true;
						}
						return;
					}
					this.servers.set(id, {
						config: nextConfig,
						state: nextConfig.enabled ? "connecting" : "disabled",
						tools_count: 0,
						descriptors: [],
						toolAdapters: [],
					});
					reloaded.push(id);
					if (!nextConfig.enabled) {
						this.reminders.clearServer(id);
						if ((previousLoadingModes.get(id) ?? "eager") === "eager") {
							eagerAffected = true;
						}
						return;
					}
					await this.connectServerLocked(id, connectOptions, nextGen);
				}),
			),
		);
		const rejected = settled.filter(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		);
		const rethrowFirstRejection = (): never => {
			for (const extra of rejected.slice(1)) {
				this.options.log(`mcp reload failed: ${describeError(extra.reason)}`);
			}
			throw rejected[0].reason;
		};
		if (this.closed) {
			if (rejected.length > 0) {
				rethrowFirstRejection();
			}
			return {
				result: this.list("loaded"),
				reloaded: [],
				eagerAffected: false,
			};
		}
		if (rejected.length > 0 && reloaded.length === 0) {
			rethrowFirstRejection();
		}

		reloaded.sort();
		const nextPlan = resolveMcpToolLoadingPlan(
			this.getCurrentCatalogSnapshot(),
			nextDiscoveryConfig,
		);
		if (nextPlan.registerDiscoveryTools !== hadDiscoveryTools) {
			eagerAffected = true;
		}
		for (const [id, nextMode] of nextPlan.loadingByServer.entries()) {
			const prevMode = previousLoadingModes.get(id);
			if (prevMode !== undefined && prevMode !== nextMode) {
				eagerAffected = true;
			}
		}

		for (const id of reloaded) {
			const prev = previousDescriptors.get(id) ?? [];
			const next = this.servers.get(id)?.descriptors ?? [];
			const diff = diffToolDescriptors(prev, next);
			const prevMode = previousLoadingModes.get(id);
			const nextMode = nextPlan.loadingByServer.get(id) ?? prevMode ?? "eager";
			if (hasToolDiffChanges(diff)) {
				if (prevMode === "eager" || nextMode === "eager") {
					eagerAffected = true;
					const runtime = this.servers.get(id);
					if (runtime) runtime.dirty = true;
				} else {
					const event: McpCatalogChangeEvent = {
						serverId: id,
						...diff,
						eagerAffected: false,
					};
					this.reminders.record(id, diff);
					this.options.onCatalogChanged?.(event);
				}
			}
		}

		if (eagerAffected) {
			// Preserve existing loading modes until the next agent rebuild applies the new plan,
			// while still marking affected servers dirty.
			for (const id of reloaded) {
				const runtime = this.servers.get(id);
				if (runtime) runtime.dirty = true;
			}
		} else {
			// Do not clear dirty flags on untouched/failed servers; only an agent rebuild clears them.
			this.setServerLoadingModes(
				nextPlan.loadingByServer,
				nextPlan.registerDiscoveryTools,
				{ clearDirty: false },
			);
		}

		const outcome: McpReloadOutcome = {
			result: this.list("loaded"),
			reloaded,
			eagerAffected,
		};
		if (rejected.length > 0) {
			try {
				params?.onReconciled?.(outcome);
			} catch (error) {
				// Preserve the primary reload failure when the caller's post-reconcile hook throws.
				this.options.log(
					`mcp reload onReconciled failed during partial reload: ${describeError(error)}`,
				);
			}
			rethrowFirstRejection();
		}
		params?.onReconciled?.(outcome);

		return outcome;
	}

	async close(): Promise<void> {
		if (this.closePromise) return this.closePromise;
		this.closed = true;
		this.reconnect.clearAll();
		this.lifecycle.clearAll();
		this.reminders.clearAll();
		this.closePromise = Promise.resolve().then(async () => {
			this.shutdownController.abort();
			const clients = [...this.clients];
			this.clients.clear();
			const results = await Promise.allSettled(
				clients.map((client) => Promise.resolve().then(() => client.close())),
			);
			if (results.some((result) => result.status === "rejected")) {
				this.options.log("mcp client shutdown failed");
			}
		});
		return this.closePromise;
	}

	private async initialize(connectOptions?: McpConnectOptions): Promise<void> {
		if (this.closed || this.initialized) return;
		this.servers.clear();
		this.discoveredOAuth.clear();
		this.startedWithOAuthFlow = !!connectOptions?.requestOAuthTokens;
		let configs: ResolvedMcpServerConfig[] = [];
		try {
			configs = await resolveMcpServers(this.options.workingDir);
		} catch (error) {
			this.options.log(
				`failed to resolve mcp servers: ${describeError(error)}`,
			);
			this.initialized = true;
			return;
		}
		if (this.closed) return;

		if (
			configs.some((config) => config.enabled && config.transport !== "stdio")
		) {
			try {
				this.authFile = await this.authStore.load();
			} catch (error) {
				this.options.log(
					`failed to load mcp-auth.json: ${describeError(error)}`,
				);
				this.authFile = { version: MCP_AUTH_VERSION, servers: {} };
			}
			if (this.closed) return;
		}

		for (const config of configs) {
			this.servers.set(config.id, {
				config,
				state: config.enabled ? "connecting" : "disabled",
				tools_count: 0,
				descriptors: [],
				toolAdapters: [],
			});
		}

		const tasks = configs
			.filter((config) => config.enabled)
			.map((config) => {
				const gen = this.lifecycle.bumpGeneration(config.id);
				return this.lifecycle.runSerialized(config.id, () =>
					this.connectServerLocked(config.id, connectOptions, gen),
				);
			});
		await Promise.allSettled(tasks);
		this.initialized = true;
	}

	private async retryAuthRequiredServers(
		connectOptions?: McpConnectOptions,
	): Promise<void> {
		if (this.closed || this.startedWithOAuthFlow) return;
		this.startedWithOAuthFlow = true;
		const authRequiredIds = Array.from(this.servers.entries())
			.filter(
				([, runtime]) =>
					runtime.config.enabled && runtime.state === "auth_required",
			)
			.map(([id]) => id);
		if (authRequiredIds.length === 0) return;
		try {
			this.authFile = await this.authStore.load();
		} catch (error) {
			this.options.log(
				`failed to reload mcp-auth.json: ${describeError(error)}`,
			);
		}
		if (this.closed) return;
		await Promise.allSettled(
			authRequiredIds.map((id) => {
				const gen = this.lifecycle.bumpGeneration(id);
				return this.lifecycle.runSerialized(id, () =>
					this.connectServerLocked(id, connectOptions, gen),
				);
			}),
		);
	}

	private async closeOrphanClient(client: McpClient): Promise<void> {
		try {
			// Best-effort cleanup for a superseded/stale client; caller is already aborting or failing.
			// Keep client registered in this.clients until close finishes so manager.close() waits for it.
			await client.close().catch(() => undefined);
		} finally {
			this.clients.delete(client);
		}
	}

	private async connectServer(
		serverId: string,
		connectOptions?: McpConnectOptions,
	): Promise<void> {
		return this.connectServerLocked(
			serverId,
			connectOptions,
			this.lifecycle.getGeneration(serverId),
		);
	}

	private async connectServerLocked(
		serverId: string,
		connectOptions: McpConnectOptions | undefined,
		expectedGeneration: number,
	): Promise<void> {
		const isStale = (runtime: McpServerRuntime): boolean =>
			this.closed ||
			!this.lifecycle.isCurrentGeneration(serverId, expectedGeneration) ||
			this.servers.get(serverId) !== runtime ||
			!runtime.config.enabled;

		const runtime = this.servers.get(serverId);
		if (!runtime || isStale(runtime)) return;
		for (let attempt = 0; attempt < 2; attempt += 1) {
			if (isStale(runtime)) return;
			runtime.state = "connecting";
			connectOptions?.onStatus?.(`Connecting MCP server: ${serverId}`);
			let createdClient: McpClient | undefined;
			let registeredClient = false;
			try {
				const client = await this.createClient(runtime.config);
				createdClient = client;
				if (isStale(runtime)) {
					// Client was not yet registered in this.clients, so manager.close() won't close it.
					await this.closeOrphanClient(client);
					return;
				}
				this.clients.add(client);
				registeredClient = true;
				runtime.client = client;
				const protocolVersion = getMcpProtocolVersion();
				const initializeResult = await client.request(
					"initialize",
					{
						protocolVersion,
						clientInfo: {
							name: SERVER_NAME,
							version: SERVER_VERSION,
						},
						capabilities: {},
					},
					{ timeoutMs: runtime.config.request_timeout_ms },
				);
				if (this.closed) return;
				if (isStale(runtime)) {
					await this.closeOrphanClient(client);
					return;
				}
				const negotiatedProtocol =
					getInitializeProtocolVersion(initializeResult);
				if (
					negotiatedProtocol &&
					!isSupportedMcpProtocolVersion(negotiatedProtocol)
				) {
					throw new Error(
						`unsupported protocol version: ${negotiatedProtocol} (supported: ${getMcpCompatibleProtocolVersions().join(", ")})`,
					);
				}
				if (negotiatedProtocol && negotiatedProtocol !== protocolVersion) {
					this.options.log(
						`mcp[${serverId}] using compatible protocol version ${negotiatedProtocol}`,
					);
				}

				await client.notify("notifications/initialized", {});
				if (this.closed) return;
				if (isStale(runtime)) {
					await this.closeOrphanClient(client);
					return;
				}
				const supportsTools = hasToolCapability(initializeResult);
				const tools = supportsTools
					? await this.fetchAllTools(client, runtime.config.request_timeout_ms)
					: [];
				if (this.closed) return;
				if (isStale(runtime)) {
					await this.closeOrphanClient(client);
					return;
				}
				runtime.descriptors = tools;
				runtime.toolAdapters = tools.map((tool) =>
					this.createToolAdapter(
						runtime.config.id,
						tool,
						runtime.config,
						client,
					),
				);
				runtime.tools_count = runtime.toolAdapters.length;
				runtime.state = "ready";
				runtime.last_error = undefined;
				runtime.last_connected_at = nowIso();
				runtime.dirty = false;
				this.reconnect.recordConnected(serverId);
				connectOptions?.onStatus?.(
					`MCP server ready: ${serverId} (${runtime.tools_count ?? 0} tools)`,
				);
				return;
			} catch (error) {
				if (this.closed) {
					if (createdClient && !registeredClient) {
						await this.closeOrphanClient(createdClient);
					}
					return;
				}
				if (isStale(runtime)) {
					if (createdClient) {
						await this.closeOrphanClient(createdClient);
					}
					return;
				}
				if (attempt === 0 && isAuthRequiredError(error)) {
					const oauth = await this.resolveOAuthConfig(runtime.config);
					if (isStale(runtime)) return;
					const hasOAuthFlow = !!oauth.authorization_url && !!oauth.token_url;
					if (hasOAuthFlow && connectOptions?.requestOAuthTokens) {
						const prompted = await this.requestOAuthTokensForServer(
							serverId,
							runtime.config,
							describeError(error),
							connectOptions,
						);
						if (isStale(runtime)) return;
						if (prompted) {
							if (runtime.client) {
								await this.closeOrphanClient(runtime.client);
								runtime.client = undefined;
							}
							connectOptions.onStatus?.(
								`Retrying MCP server with OAuth token: ${serverId}`,
							);
							continue;
						}
					}
					if (hasOAuthFlow) {
						runtime.state = "auth_required";
						runtime.last_error = undefined;
						runtime.descriptors = [];
						runtime.toolAdapters = [];
						runtime.tools_count = 0;
						this.options.log(
							`mcp[${serverId}] OAuth required; waiting for sign-in`,
						);
						connectOptions?.onStatus?.(`MCP auth required: ${serverId}`);
						if (runtime.client) {
							await this.closeOrphanClient(runtime.client);
							runtime.client = undefined;
						}
						return;
					}
				}
				runtime.state = "error";
				runtime.last_error = describeError(error);
				runtime.descriptors = [];
				runtime.toolAdapters = [];
				runtime.tools_count = 0;
				this.options.log(
					`mcp[${serverId}] connect failed: ${runtime.last_error}`,
				);
				connectOptions?.onStatus?.(
					`MCP server error: ${serverId} (${runtime.last_error})`,
				);
				if (runtime.client) {
					await this.closeOrphanClient(runtime.client);
					runtime.client = undefined;
				}
				return;
			}
		}
	}

	private getStoredTokens(
		serverId: string,
		config: ResolvedMcpServerConfig,
		oauth?: ResolvedOAuthConfig,
	): McpOAuthTokens | undefined {
		const entry = this.authFile.servers[serverId];
		if (!entry) return undefined;
		if (!mcpEntryMatchesServer(entry, config, oauth)) {
			this.options.log(
				`mcp[${serverId}] stored token binding mismatch; re-authentication required`,
			);
			return undefined;
		}
		return entry.tokens;
	}

	private async requestOAuthTokensForServer(
		serverId: string,
		config: ResolvedMcpServerConfig,
		reason: string,
		connectOptions?: McpConnectOptions,
	): Promise<boolean> {
		if (!connectOptions?.requestOAuthTokens) {
			return false;
		}
		try {
			const oauth = await this.resolveOAuthConfig(config);
			if (this.closed) return false;
			if (!oauth.authorization_url || !oauth.token_url) {
				this.options.log(
					`mcp[${serverId}] OAuth metadata unavailable; skipping OAuth prompt`,
				);
				return false;
			}
			connectOptions.onStatus?.(`MCP auth required: ${serverId}`);
			const provided = await connectOptions.requestOAuthTokens({
				server_id: serverId,
				error: reason,
				oauth,
				signal: this.shutdownController.signal,
			});
			if (this.closed || !provided?.access_token) {
				return false;
			}
			const nextTokens: McpOAuthTokens = {
				...provided,
				...(oauth.client_id && !provided.client_id
					? { client_id: oauth.client_id }
					: {}),
				...(oauth.client_secret && !provided.client_secret
					? { client_secret: oauth.client_secret }
					: {}),
			};
			const binding = resolveMcpServerBinding(config, {
				...oauth,
				client_id: nextTokens.client_id ?? oauth.client_id,
			});
			if (!binding) {
				this.options.log(
					`mcp[${serverId}] cannot bind OAuth token without a valid server URL`,
				);
				return false;
			}
			await this.persistTokens(serverId, binding, nextTokens);
			return true;
		} catch (error) {
			this.options.log(
				`mcp[${serverId}] OAuth prompt failed: ${describeError(error)}`,
			);
			return false;
		}
	}

	private async persistTokens(
		serverId: string,
		binding: McpServerAuthBinding,
		tokens: McpOAuthTokens,
	): Promise<void> {
		this.authFile = await this.authStore.update((latest) => {
			this.shutdownController.signal.throwIfAborted();
			latest.servers[serverId] = { binding, tokens };
			return latest;
		});
	}

	private isStoredTokenReusable(
		tokens: McpOAuthTokens | undefined,
		failedAccessToken?: string,
	): boolean {
		if (!tokens?.access_token) return false;
		if (failedAccessToken !== undefined) {
			return tokens.access_token !== failedAccessToken;
		}
		return (
			!tokens.expires_at ||
			tokens.expires_at > Date.now() + OAUTH_TOKEN_EXPIRY_SKEW_MS
		);
	}

	private async getServerAccessToken(
		serverId: string,
		config: ResolvedMcpServerConfig,
	): Promise<string | undefined> {
		const entry = this.authFile.servers[serverId];
		if (!entry) return undefined;
		const oauth =
			entry.binding.issuer || entry.binding.token_endpoint
				? await this.discoverOAuthConfig(config)
				: undefined;
		const tokens = this.getStoredTokens(serverId, config, oauth);
		if (!tokens?.access_token) return undefined;
		if (
			tokens.expires_at &&
			tokens.expires_at <= Date.now() + OAUTH_TOKEN_EXPIRY_SKEW_MS
		) {
			const refreshed = await this.refreshServerAccessToken(serverId, config);
			if (refreshed || this.closed) return refreshed;
		}
		return tokens.access_token;
	}

	private async refreshServerAccessToken(
		serverId: string,
		config: ResolvedMcpServerConfig,
		reason = "token refresh requested",
		failedAccessToken?: string,
	): Promise<string | undefined> {
		// Reload first so we can reuse a token already rotated by a sibling process,
		// but ALWAYS confirm OAuth discovery / issuer binding before trusting it.
		if (this.closed) return undefined;
		this.authFile = await this.authStore.load();
		const oauth = await this.resolveOAuthConfig(config);
		if (this.closed) return undefined;
		const initial = this.getStoredTokens(serverId, config, oauth);
		if (initial && this.isStoredTokenReusable(initial, failedAccessToken)) {
			return initial.access_token;
		}
		if (!initial?.refresh_token) {
			const prompted = await this.requestOAuthTokensForServer(
				serverId,
				config,
				reason,
				{ requestOAuthTokens: this.requestOAuthTokensCallback },
			);
			return prompted
				? this.getStoredTokens(serverId, config, oauth)?.access_token
				: undefined;
		}
		if (!oauth.token_url) {
			this.options.log(
				`mcp[${serverId}] token refresh skipped: token_url not configured/discovered`,
			);
			const prompted = await this.requestOAuthTokensForServer(
				serverId,
				config,
				`${reason} (token endpoint unavailable)`,
				{ requestOAuthTokens: this.requestOAuthTokensCallback },
			);
			return prompted
				? this.getStoredTokens(serverId, config, oauth)?.access_token
				: undefined;
		}
		const tokenUrl = oauth.token_url;
		const expectedBinding = resolveMcpServerBinding(config, oauth);
		if (!expectedBinding) {
			return undefined;
		}
		const refreshTimeoutMs =
			this.options.refreshTimeoutMs ?? DEFAULT_OAUTH_REFRESH_TIMEOUT_MS;
		try {
			const outcome = await this.authStore.update<
				| { status: "reused"; token: string; auth: McpAuthFile }
				| { status: "refreshed"; token: string; auth: McpAuthFile }
				| { status: "needs_prompt"; auth: McpAuthFile }
			>(async (auth) => {
				this.shutdownController.signal.throwIfAborted();
				const entry = auth.servers[serverId];
				if (!entry || !mcpEntryMatchesServer(entry, config, oauth)) {
					return { status: "needs_prompt", auth };
				}
				const current = entry.tokens;
				if (current && this.isStoredTokenReusable(current, failedAccessToken)) {
					return { status: "reused", token: current.access_token, auth };
				}
				if (!current?.refresh_token || !entry.binding.token_endpoint) {
					return { status: "needs_prompt", auth };
				}
				const form = new URLSearchParams();
				form.set("grant_type", "refresh_token");
				form.set("refresh_token", current.refresh_token);
				const clientId = config.oauth?.client_id ?? current.client_id;
				const clientSecret =
					config.oauth?.client_secret ?? current.client_secret;
				const scope = config.oauth?.scope ?? current.scope ?? oauth.scope;
				if (clientId) {
					form.set("client_id", clientId);
				}
				if (clientSecret) {
					form.set("client_secret", clientSecret);
				}
				if (scope) {
					form.set("scope", scope);
				}
				if (oauth.resource) {
					form.set("resource", oauth.resource);
				}
				const timeoutController = new AbortController();
				const signal = AbortSignal.any([
					this.shutdownController.signal,
					timeoutController.signal,
				]);
				let timedOut = false;
				const timer = setTimeout(() => {
					timedOut = true;
					timeoutController.abort(
						new Error("MCP OAuth token refresh timed out"),
					);
				}, refreshTimeoutMs);
				let payload: unknown;
				try {
					const response = await fetch(tokenUrl, {
						redirect: "error",
						method: "POST",
						signal,
						headers: {
							"Content-Type": "application/x-www-form-urlencoded",
							Accept: "application/json",
						},
						body: form.toString(),
					});
					if (!response.ok) {
						const body = await awaitWithAbort(response.text(), signal).catch(
							() => "",
						);
						const snippet = body ? body.slice(0, 500) : "(empty)";
						throw new Error(`refresh failed (${response.status}): ${snippet}`);
					}
					payload = await awaitWithAbort(response.json(), signal);
				} catch (error) {
					if (timedOut) {
						throw new Error("MCP OAuth token refresh timed out");
					}
					throw error;
				} finally {
					clearTimeout(timer);
				}
				const updated = parseTokenResponse(payload, {
					...current,
					...(clientId ? { client_id: clientId } : {}),
					...(clientSecret ? { client_secret: clientSecret } : {}),
				});
				const updatedBinding =
					resolveMcpServerBinding(config, {
						...oauth,
						client_id: updated.client_id ?? oauth.client_id,
					}) ?? expectedBinding;
				auth.servers[serverId] = { binding: updatedBinding, tokens: updated };
				return { status: "refreshed", token: updated.access_token, auth };
			});
			this.authFile = outcome.auth;
			if (this.closed) return undefined;
			if (outcome.status === "needs_prompt") {
				const prompted = await this.requestOAuthTokensForServer(
					serverId,
					config,
					reason,
					{ requestOAuthTokens: this.requestOAuthTokensCallback },
				);
				return prompted
					? this.getStoredTokens(serverId, config, oauth)?.access_token
					: undefined;
			}
			return outcome.token;
		} catch (error) {
			if (this.closed) return undefined;
			this.options.log(
				`mcp[${serverId}] token refresh failed: ${describeError(error)}`,
			);
			const prompted = await this.requestOAuthTokensForServer(
				serverId,
				config,
				`${reason} (${describeError(error)})`,
				{ requestOAuthTokens: this.requestOAuthTokensCallback },
			);
			return prompted
				? this.getStoredTokens(serverId, config, oauth)?.access_token
				: undefined;
		}
	}

	private async resolveOAuthConfig(
		config: ResolvedMcpServerConfig,
	): Promise<ResolvedOAuthConfig> {
		// Discover OAuth metadata FIRST before looking up stored client_id /
		// client_secret so credentials are NEVER reused across changed issuers.
		const discovered = await this.discoverOAuthConfig(config);
		const baseOAuth: ResolvedOAuthConfig = {
			...(discovered.issuer ? { issuer: discovered.issuer } : {}),
			authorization_url:
				config.oauth?.authorization_url ?? discovered.authorization_url,
			token_url: config.oauth?.token_url ?? discovered.token_url,
			registration_url:
				config.oauth?.registration_url ?? discovered.registration_url,
			resource: discovered.resource ?? config.url,
			scope: config.oauth?.scope ?? discovered.scope,
			code_challenge_methods_supported:
				discovered.code_challenge_methods_supported,
			client_id: config.oauth?.client_id,
			client_secret: config.oauth?.client_secret,
		};
		const stored = this.getStoredTokens(config.id, config, baseOAuth);
		return {
			...baseOAuth,
			client_id: baseOAuth.client_id ?? stored?.client_id,
			client_secret:
				baseOAuth.client_secret ??
				(this.authFile.servers[config.id]?.binding.token_endpoint
					? stored?.client_secret
					: undefined),
		};
	}

	private async discoverOAuthConfig(
		config: ResolvedMcpServerConfig,
	): Promise<ResolvedOAuthConfig> {
		if (config.transport !== "http" || !config.url) return {};
		const cached = this.discoveredOAuth.get(config.id);
		if (cached) return cached;
		const discovered = await this.fetchDiscoveredOAuthConfig(config.url);
		this.discoveredOAuth.set(config.id, discovered);
		return discovered;
	}

	private fetchDiscoveredOAuthConfig(
		serverUrl: string,
	): Promise<DiscoveredOAuthConfig> {
		return fetchDiscoveredOAuthConfig(
			serverUrl,
			this.shutdownController.signal,
		);
	}

	private handleServerNotification(
		serverId: string,
		notification: McpServerNotification,
	): void {
		if (this.closed) return;
		if (notification.method !== "notifications/tools/list_changed") {
			return;
		}
		this.options.log(`mcp[${serverId}] received ${notification.method}`);
		this.reconnect.scheduleDebouncedRefresh(serverId, () => {
			void this.refreshServerTools(serverId).catch((error) => {
				this.options.log(
					`mcp[${serverId}] tools/list refresh failed: ${describeError(error)}`,
				);
			});
		});
	}

	private handleStdioUnexpectedExit(
		serverId: string,
		clientRef: StdioMcpClient,
		info: {
			code: number | null;
			signal: NodeJS.Signals | null;
			expected: boolean;
		},
	): void {
		if (this.closed || info.expected) return;
		this.clients.delete(clientRef);
		const runtime = this.servers.get(serverId);
		if (!runtime || runtime.client !== clientRef) return;
		runtime.client = undefined;
		runtime.state = "error";
		runtime.last_error = `stdio process exited unexpectedly (code=${String(info.code)} signal=${String(info.signal)})`;
		this.reconnect.recordCrash(serverId);
		this.options.log(`mcp[${serverId}] ${runtime.last_error}`);
	}

	private async reconnectStdioServer(
		serverId: string,
		signal?: AbortSignal,
	): Promise<void> {
		if (this.closed) {
			throw new Error("MCP manager is closed");
		}
		const shared = this.reconnect.runSingleflight(`reconnect:${serverId}`, () =>
			this.lifecycle.runSerialized(serverId, async () => {
				const runtime = this.servers.get(serverId);
				if (!runtime || !runtime.config.enabled || this.closed) return;
				if (runtime.client && runtime.state === "ready") return;
				const expectedGeneration = this.lifecycle.getGeneration(serverId);
				const gate = await this.reconnect.prepareAutoReconnect(serverId);
				if (!gate.allowed) {
					throw new Error(gate.reason);
				}
				const currentRuntime = this.servers.get(serverId);
				if (
					this.closed ||
					!currentRuntime ||
					!currentRuntime.config.enabled ||
					!this.lifecycle.isCurrentGeneration(serverId, expectedGeneration)
				) {
					return;
				}
				if (currentRuntime.client && currentRuntime.state === "ready") {
					return;
				}
				const previousDescriptors = currentRuntime.descriptors;
				if (currentRuntime.client) {
					await this.closeOrphanClient(currentRuntime.client);
					currentRuntime.client = undefined;
				}
				const reconnectGen = this.lifecycle.bumpGeneration(serverId);
				await this.connectServerLocked(
					serverId,
					{ requestOAuthTokens: this.requestOAuthTokensCallback },
					reconnectGen,
				);
				const updated = this.servers.get(serverId);
				if (!updated || updated.state !== "ready") {
					throw new Error(
						updated?.last_error ??
							`Failed to reconnect MCP stdio server '${serverId}'`,
					);
				}
				const diff = diffToolDescriptors(
					previousDescriptors,
					updated.descriptors,
				);
				if (hasToolDiffChanges(diff)) {
					this.emitCatalogChange(serverId, diff);
				}
			}),
		);
		await raceWithAbort(shared, signal);
	}

	private async reinitializeHttpSession(
		serverId: string,
		client: HttpMcpClient,
		failedSessionGeneration?: number,
		signal?: AbortSignal,
	): Promise<void> {
		const shared = this.reconnect.runSingleflight(`reinit:${serverId}`, () =>
			this.lifecycle.runSerialized(serverId, async () => {
				const runtime = this.servers.get(serverId);
				if (!runtime || runtime.client !== client || this.closed) return;
				// Ignore stale delayed 404s if a newer session is already healthy.
				if (
					failedSessionGeneration !== undefined &&
					client.getSessionGeneration() !== failedSessionGeneration &&
					runtime.state === "ready"
				) {
					return;
				}
				const expectedGeneration = this.lifecycle.getGeneration(serverId);
				this.options.log(
					`mcp[${serverId}] HTTP 404 session expired; re-initializing session`,
				);
				client.resetSession();
				try {
					const protocolVersion = getMcpProtocolVersion();
					const initializeResult = await client.request(
						"initialize",
						{
							protocolVersion,
							clientInfo: {
								name: SERVER_NAME,
								version: SERVER_VERSION,
							},
							capabilities: {},
						},
						{ timeoutMs: runtime.config.request_timeout_ms },
					);
					if (
						this.closed ||
						!this.lifecycle.isCurrentGeneration(serverId, expectedGeneration)
					) {
						return;
					}
					const negotiatedProtocol =
						getInitializeProtocolVersion(initializeResult);
					if (
						negotiatedProtocol &&
						!isSupportedMcpProtocolVersion(negotiatedProtocol)
					) {
						throw new Error(
							`unsupported protocol version: ${negotiatedProtocol} (supported: ${getMcpCompatibleProtocolVersions().join(", ")})`,
						);
					}
					await client.notify("notifications/initialized", {});
					runtime.last_connected_at = nowIso();
					runtime.state = "ready";
					runtime.last_error = undefined;
				} catch (error) {
					if (
						!this.closed &&
						this.lifecycle.isCurrentGeneration(serverId, expectedGeneration)
					) {
						runtime.state = "error";
						runtime.last_error = `HTTP session re-initialization failed: ${describeError(error)}`;
					}
					throw error;
				}
			}),
		);
		await raceWithAbort(shared, signal);
	}

	private async refreshServerTools(serverId: string): Promise<void> {
		if (this.closed) return;
		if (this.lifecycle.isRefreshRunning(serverId)) {
			this.lifecycle.markRefreshDirty(serverId);
			return;
		}
		this.lifecycle.setRefreshRunning(serverId, true);
		try {
			do {
				this.lifecycle.consumeRefreshDirty(serverId);
				await this.lifecycle.runSerialized(serverId, async () => {
					const runtime = this.servers.get(serverId);
					if (
						!runtime ||
						!runtime.client ||
						runtime.state !== "ready" ||
						this.closed
					) {
						return;
					}
					const expectedGeneration = this.lifecycle.getGeneration(serverId);
					const clientRef = runtime.client;
					const nextTools = await this.fetchAllTools(
						clientRef,
						runtime.config.request_timeout_ms,
					);
					if (
						this.closed ||
						!this.lifecycle.isCurrentGeneration(serverId, expectedGeneration) ||
						this.servers.get(serverId) !== runtime ||
						runtime.client !== clientRef
					) {
						return;
					}
					const diff = diffToolDescriptors(runtime.descriptors, nextTools);
					if (!hasToolDiffChanges(diff)) {
						return;
					}
					runtime.descriptors = nextTools;
					runtime.toolAdapters = nextTools.map((tool) =>
						this.createToolAdapter(
							runtime.config.id,
							tool,
							runtime.config,
							clientRef,
						),
					);
					runtime.tools_count = runtime.toolAdapters.length;
					this.emitCatalogChange(serverId, diff);
				});
			} while (!this.closed && this.lifecycle.isRefreshDirty(serverId));
		} finally {
			this.lifecycle.setRefreshRunning(serverId, false);
		}
	}

	private emitCatalogChange(
		serverId: string,
		diff: { added: string[]; removed: string[]; updated: string[] },
	): void {
		const loading = this.serverLoadingModes.get(serverId) ?? "eager";
		const eagerAffected = loading === "eager";
		const runtime = this.servers.get(serverId);
		if (runtime && eagerAffected) {
			runtime.dirty = true;
		}
		const event: McpCatalogChangeEvent = {
			serverId,
			...diff,
			eagerAffected,
		};
		if (!eagerAffected) {
			this.reminders.record(serverId, diff);
		}
		this.options.onCatalogChanged?.(event);
	}

	private async createClient(
		config: ResolvedMcpServerConfig,
	): Promise<McpClient> {
		if (config.transport === "stdio") {
			const child = this.options.spawnStdio
				? await this.options.spawnStdio(config, this.shutdownController.signal)
				: undefined;
			let stdioClient: StdioMcpClient;
			stdioClient = new StdioMcpClient(
				{
					serverId: config.id,
					command: config.command ?? "",
					args: config.args ?? [],
					cwd: config.cwd,
					env: config.env,
					log: this.options.log,
					onNotification: (notification) =>
						this.handleServerNotification(config.id, notification),
					onExit: (info) =>
						this.handleStdioUnexpectedExit(config.id, stdioClient, info),
				},
				child,
			);
			return stdioClient;
		}
		return new HttpMcpClient({
			serverId: config.id,
			url: config.url ?? "",
			headers: config.headers,
			protocolVersion: getMcpProtocolVersion(),
			log: this.options.log,
			onNotification: (notification) =>
				this.handleServerNotification(config.id, notification),
			getAccessToken: () => this.getServerAccessToken(config.id, config),
			refreshAccessToken: (failedAccessToken) =>
				this.refreshServerAccessToken(
					config.id,
					config,
					"MCP HTTP 401 during request",
					failedAccessToken,
				),
		});
	}

	private fetchAllTools(
		client: McpClient,
		timeoutMs: number,
	): Promise<McpToolDescriptor[]> {
		return fetchAllMcpTools(client, timeoutMs);
	}

	private createToolAdapter(
		serverId: string,
		tool: McpToolDescriptor,
		config: ResolvedMcpServerConfig,
		client: McpClient,
	): Tool {
		return createMcpToolAdapter({
			serverId,
			tool,
			config,
			client,
			describeError,
			invoke: (args, ctx) => this.invokeTool(serverId, tool.name, args, ctx),
		});
	}
}
