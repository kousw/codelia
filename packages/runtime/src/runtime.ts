import { realpath, stat } from "node:fs/promises";
import {
	cleanupRunLogs,
	deleteStoredSessions,
	isTrustedGlobalConfigLocationSync,
	planStoredSessionDelete,
	RunEventStoreFactoryImpl,
	resolveStoragePaths,
	SessionDeleteRefusedError,
	SessionStateStoreImpl,
} from "@codelia/storage";
import {
	createAgentFactory,
	requestMcpOAuthTokensWithRunStatus,
} from "./agent-factory";
import { AgentsResolver } from "./agents";
import { createRuntimeAttachmentService } from "./attachments/local";
import { resolveAgentsEnabled, resolveConfigPath } from "./config";
import { isProcessEnabled, type RuntimeOptions } from "./environment";
import { ensureRuntimeHooks } from "./hooks-bootstrap";
import { log } from "./logger";
import { McpManager } from "./mcp";
import { spawnRuntimeMcpStdio } from "./mcp/protected-stdio";
import type { VerifyWorktreeLease } from "./permissions/child-workspace";
import { authorizeRuntimeShell } from "./permissions/runtime-approval";
import {
	runtimeResourcePolicy,
	runtimeResourceReader,
} from "./permissions/runtime-resource-policy";
import { ClientConnection, createStdioTransport } from "./rpc/connection";
import { createRuntimeHandlers } from "./rpc/handlers";
import { attachRpcInput, observeRpcInputErrors } from "./rpc/input";
import { parseRuntimeEnvOrigin } from "./rpc/shell-snapshot";
import { supportsWorktreeManagement } from "./rpc/worktree";
import { RuntimeState } from "./runtime-state";
import { resolveRuntimeSandboxMode } from "./sandbox/mode";
import { AgentTreeCoordinator } from "./subagents/coordinator";
import { createProcessSubagentFactory } from "./subagents/process-executor";
import {
	provisionSubagentWorktree,
	reconcileOrphanedSubagentWorktree,
} from "./subagents/worktree";
import { TaskManager } from "./tasks";
import {
	VolatileRunEventStoreFactory,
	VolatileSessionStateStore,
} from "./volatile-stores";
import { claimRuntimeWorktreeOwnership } from "./worktree/runtime-ownership";

export const startRuntime = async (
	options: RuntimeOptions = {},
): Promise<void> => {
	const { lifetime = "connection-bound", input = process.stdin } = options;
	if (lifetime !== "connection-bound" && lifetime !== "leased") {
		throw new Error("Invalid runtime lifetime");
	}
	observeRpcInputErrors(input);
	// Validate a caller-selected directory before opening config, stores, or MCP.
	if (options.workingDir !== undefined) {
		try {
			const workingDir = await realpath(options.workingDir);
			if (!(await stat(workingDir)).isDirectory()) throw new Error();
			options = { ...options, workingDir };
		} catch {
			throw new Error(
				"Runtime working directory must be an accessible directory",
			);
		}
	}
	let earlyDisconnectReason: string | undefined;
	let onDisconnect = (reason: string): void => {
		earlyDisconnectReason = reason;
	};
	const connection = new ClientConnection(
		options.transport ?? createStdioTransport(),
		{
			onClose: (reason) => onDisconnect(reason),
		},
	);
	const state = new RuntimeState(connection);
	state.setRuntimeEnvironment(options);
	const environment = state.effectiveEnvironment;
	if (environment.sourcePreset === "tui-local") {
		state.shellSnapshotEnvOrigin =
			options.shellSnapshotEnvOrigin ?? parseRuntimeEnvOrigin();
	}
	const sandboxModeStart = performance.now();
	state.sandboxMode = await resolveRuntimeSandboxMode(environment);
	state.telemetry.recordStartupPhase(
		"sandbox_mode",
		performance.now() - sandboxModeStart,
	);
	if (state.sandboxMode.legacy === "full-access")
		log(
			"Legacy approval_mode full-access uses workspace-write. Specify --sandbox-mode full-access to disable OS isolation and run without confirmation (except explicit deny rules).",
		);
	const workingDir = environment.workspace.root;
	if (workingDir) {
		state.runtimeWorkingDir = workingDir;
		state.runtimeSandboxRoot = workingDir;
		if (environment.sourcePreset === "tui-local")
			await runtimeResourcePolicy(state, workingDir);
	}
	state.attachments = createRuntimeAttachmentService(state);

	if (
		environment.context.projectInstructions === "from-workspace" &&
		workingDir
	) {
		const agentsStart = performance.now();
		try {
			const agentsEnabled =
				environment.config.source === "disabled"
					? true
					: await resolveAgentsEnabled(workingDir).catch((error) => {
							// Keep startup moving if config cannot be parsed; default matches AgentsConfigSchema.
							log(
								`agents.enabled config lookup failed; defaulting to enabled: ${String(error)}`,
							);
							return true;
						});
			state.agentsResolver = await AgentsResolver.create(
				workingDir,
				{ enabled: agentsEnabled },
				undefined,
				await runtimeResourceReader(state, workingDir),
			);
		} catch (error) {
			log(`agents resolver startup init failed: ${String(error)}`);
		} finally {
			state.telemetry.recordStartupPhase(
				"agents_resolver",
				performance.now() - agentsStart,
			);
		}
	}

	const ownsSessionStateStore =
		!environment.adapters.stores?.sessionStateStore &&
		environment.persistence.mode !== "volatile";
	const sessionStateStore =
		environment.adapters.stores?.sessionStateStore ??
		(environment.persistence.mode === "volatile"
			? new VolatileSessionStateStore()
			: new SessionStateStoreImpl({
					onError: (error, context) => {
						log(
							`Error: session-state ${context.action} error${context.detail ? ` (${context.detail})` : ""}: ${String(error)}`,
						);
					},
				}));
	if (environment.persistence.mode === "runtime") {
		try {
			await sessionStateStore.list();
		} catch (error) {
			throw new Error(
				`session index database is not available: ${String(error)}`,
			);
		}
	}
	const runEventStoreFactory =
		environment.adapters.stores?.runEventStoreFactory ??
		(environment.persistence.mode === "volatile"
			? new VolatileRunEventStoreFactory()
			: new RunEventStoreFactoryImpl({
					...(sessionStateStore instanceof SessionStateStoreImpl
						? { runIndex: sessionStateStore }
						: {}),
					onRunIndexError: (error) =>
						log(`session run index error: ${String(error)}`),
				}));

	const localWorktrees = supportsWorktreeManagement(environment);
	const taskManager = isProcessEnabled(environment)
		? (environment.adapters.stores?.taskManager ??
			new TaskManager({
				reconcileOrphanedWorktree: localWorktrees
					? reconcileOrphanedSubagentWorktree
					: undefined,
			}))
		: undefined;
	if (taskManager) {
		const recoveredTasks = await taskManager.recoverOrphanedTasks();
		if (recoveredTasks.recovered > 0 || recoveredTasks.errors.length > 0) {
			log(
				`tasks.recover recovered=${recoveredTasks.recovered} errors=${recoveredTasks.errors.length}`,
			);
			for (const error of recoveredTasks.errors) {
				log(`tasks.recover error task_id=${error.task_id}: ${error.error}`);
			}
		}
	}

	let resolveClientInitialized: (initialized: boolean) => void;
	const clientInitialized = new Promise<boolean>((resolve) => {
		resolveClientInitialized = resolve;
	});
	const mcpManager =
		environment.tools.mcp === "from-config" && workingDir
			? new McpManager({
					workingDir,
					log,
					onCatalogChanged: (event) => {
						if (mcpManager) {
							state.mcpCatalogDigest = mcpManager.computeCurrentCatalogDigest();
						}
						if (event.eagerAffected) {
							// Server-initiated list_changed must not abort active human approval prompts;
							// defer agent rebuild until the active run completes.
							state.requestAgentInvalidation({ reviseApproval: false });
						}
					},
					spawnStdio: async (config, signal) => {
						const trustedGlobal =
							config.source === "global" &&
							(environment.config.source !== "runtime-default" ||
								isTrustedGlobalConfigLocationSync(
									workingDir,
									resolveConfigPath(),
								));
						if (
							!trustedGlobal &&
							!environment.adapters.approvalService &&
							!(await clientInitialized)
						)
							throw new Error("MCP startup ended before client initialization");
						signal?.throwIfAborted();
						return spawnRuntimeMcpStdio(
							state,
							workingDir,
							config,
							trustedGlobal,
							signal,
						);
					},
				})
			: undefined;
	const releaseWorktreeOwnership = await claimRuntimeWorktreeOwnership(
		environment.sourcePreset,
		workingDir,
	);

	if (
		environment.persistence.mode === "runtime" &&
		!environment.adapters.stores?.sessionStateStore &&
		!environment.adapters.stores?.runEventStoreFactory &&
		sessionStateStore instanceof SessionStateStoreImpl
	) {
		void cleanupRunLogs({
			paths: resolveStoragePaths(),
			sessions: sessionStateStore,
		})
			.then((result) => {
				if (result.compressed || result.deleted || result.failed)
					log(
						`session logs maintenance: compressed=${result.compressed} diagnostic_deleted=${result.deleted} failed=${result.failed} bytes=${result.reclaimed_bytes}`,
					);
			})
			.catch((error) => log(`session log cleanup failed: ${String(error)}`));
	}

	const factory =
		environment.adapters.subagentExecutorFactory ??
		(environment.sourcePreset === "tui-local" &&
		!environment.adapters.stores?.taskManager
			? createProcessSubagentFactory()
			: undefined);
	const verifyWorktreeLease: VerifyWorktreeLease = (owner, lease) =>
		subagents?.hasActiveWorktreeLease(owner, lease) === true;
	const subagents =
		taskManager && workingDir && factory?.isAvailable()
			? new AgentTreeCoordinator(
					taskManager,
					factory,
					authorizeRuntimeShell(state, verifyWorktreeLease),
					localWorktrees ? provisionSubagentWorktree : undefined,
				)
			: undefined;
	const getAgent = createAgentFactory(state, {
		sessionStateStore,
		mcpManager,
		taskManager,
		subagents,
	});
	const handlers = createRuntimeHandlers({
		state,
		getAgent,
		subagents,
		log,
		mcpManager,
		onInitialized: () => resolveClientInitialized(true),
		sessionStateStore,
		runEventStoreFactory,
		taskManager,
		...(environment.persistence.mode === "runtime" &&
		!environment.adapters.stores?.sessionStateStore &&
		!environment.adapters.stores?.runEventStoreFactory &&
		sessionStateStore instanceof SessionStateStoreImpl
			? {
					cleanupSessionLogs: async (sessionId: string) => {
						await cleanupRunLogs({
							paths: resolveStoragePaths(),
							sessions: sessionStateStore,
							sessionId,
						});
					},
					deleteSessionData: {
						isRefusal: (error) => error instanceof SessionDeleteRefusedError,
						plan: (sessionId) =>
							planStoredSessionDelete(sessionStateStore, sessionId),
						delete: (sessionIds) =>
							deleteStoredSessions({
								paths: resolveStoragePaths(),
								sessions: sessionStateStore,
								sessionIds,
								onError: (error) =>
									log(`session.delete file removal failed: ${String(error)}`),
							}),
					},
				}
			: {}),
	});

	let stopReading: (() => void) | undefined;
	let connectionInvalidated = false;
	const invalidateConnection = () => {
		if (connectionInvalidated) return;
		connectionInvalidated = true;
		stopReading?.();
		resolveClientInitialized(false);
		connection.endInput();
		state.setUiCapabilities();
	};
	let shutdownPromise: Promise<void> | undefined;
	const shutdownResources = (reason: string): Promise<void> => {
		shutdownPromise ??= (async () => {
			invalidateConnection();
			await handlers.shutdown();
			const results = await Promise.allSettled([
				(async () => {
					if (!taskManager) return;
					const result = await taskManager.shutdown();
					if (result.cancelled > 0 || result.errors.length > 0) {
						log(
							`tasks.shutdown reason=${reason} cancelled=${result.cancelled} errors=${result.errors.length}`,
						);
						for (const error of result.errors) {
							log(
								`tasks.shutdown error task_id=${error.task_id}: ${error.error}`,
							);
						}
					}
				})(),
				mcpManager?.close(),
				state.attachments?.close(),
				ownsSessionStateStore ? sessionStateStore.close?.() : undefined,
			]);
			const names = ["tasks", "mcp", "attachments", "sessions"];
			for (const [index, result] of results.entries()) {
				if (result.status === "rejected")
					log(`${names[index]}.shutdown failed`);
			}
			await releaseWorktreeOwnership?.();
		})().finally(removeProcessListeners);
		return shutdownPromise;
	};
	onDisconnect = (reason) => {
		if (connectionInvalidated) return;
		invalidateConnection();
		// Leased hosts own process lifetime, including keeping it alive when using
		// the default stdio transport. Input EOF still permits pending stdout replies.
		if (lifetime === "connection-bound") {
			void shutdownResources(reason).catch(() =>
				log("runtime shutdown failed"),
			);
		}
	};

	const shutdownSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
	if (environment.sourcePreset === "tui-local") shutdownSignals.push("SIGHUP");
	const handleShutdownSignal = (signal: NodeJS.Signals): void => {
		removeSignalListeners();
		void shutdownResources(signal).then(
			() => process.kill(process.pid, signal),
			() => {
				log("runtime shutdown failed");
				process.kill(process.pid, signal);
			},
		);
	};
	const handleStdioError = () => connection.close("write_failed");
	const handleBeforeExit = () => {
		void shutdownResources("beforeExit").catch(() =>
			log("runtime shutdown failed"),
		);
	};
	const removeSignalListeners = () => {
		for (const signal of shutdownSignals)
			process.off(signal, handleShutdownSignal);
	};
	const removeProcessListeners = () => {
		removeSignalListeners();
		if (!options.transport) process.stdout.off("error", handleStdioError);
		process.off("beforeExit", handleBeforeExit);
	};
	for (const signal of shutdownSignals)
		process.on(signal, handleShutdownSignal);
	if (!options.transport) process.stdout.on("error", handleStdioError);
	process.once("beforeExit", handleBeforeExit);
	if (earlyDisconnectReason) onDisconnect(earlyDisconnectReason);

	log("runtime started");
	await ensureRuntimeHooks(state, log).catch(() =>
		log("hooks startup initialization failed"),
	);
	if (!connection.isInputClosed) {
		stopReading = attachRpcInput(input, handlers.processMessage, onDisconnect);
		// A buffered request can fail its first write while attach is still returning.
		if (connection.isInputClosed) stopReading();
	}
	if (mcpManager && !connection.isInputClosed) {
		void mcpManager
			.start({
				onStatus: (message) => log(`mcp: ${message}`),
				requestOAuthTokens: ({ server_id, oauth, error, signal }) =>
					requestMcpOAuthTokensWithRunStatus(
						state,
						server_id,
						oauth,
						error,
						signal,
					),
			})
			.catch(() => log("mcp startup failed"));
	}
};
