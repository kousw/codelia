import {
	cleanupRunLogs,
	isTrustedGlobalConfigLocationSync,
	RunEventStoreFactoryImpl,
	resolveStoragePaths,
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
import { log } from "./logger";
import { McpManager } from "./mcp";
import { spawnRuntimeMcpStdio } from "./mcp/protected-stdio";
import type { VerifyWorktreeLease } from "./permissions/child-workspace";
import { authorizeRuntimeShell } from "./permissions/runtime-approval";
import {
	runtimeResourcePolicy,
	runtimeResourceReader,
} from "./permissions/runtime-resource-policy";
import { createRuntimeHandlers } from "./rpc/handlers";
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
	const state = new RuntimeState();
	state.setRuntimeEnvironment(options);
	const environment = state.effectiveEnvironment;
	const sandboxModeStart = performance.now();
	state.sandboxMode = await resolveRuntimeSandboxMode(environment);
	state.telemetry.recordStartupPhase(
		"sandbox_mode",
		performance.now() - sandboxModeStart,
	);
	if (state.sandboxMode.legacy === "full-access")
		log(
			"Legacy approval_mode full-access uses workspace-write. Specify --sandbox-mode full-access to disable OS isolation and keep command approval.",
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
					: await resolveAgentsEnabled(workingDir).catch(() => true);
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
	let shutdownPromise: Promise<void> | null = null;
	const shutdownResources = async (reason: string): Promise<void> => {
		resolveClientInitialized(false);
		if (shutdownPromise) {
			await shutdownPromise;
			return;
		}
		// Closing the connection cancels pending setup consent and running setup.
		state.setUiCapabilities();
		shutdownPromise = (async () => {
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
			]);
			const names = ["tasks", "mcp", "attachments"];
			for (const [index, result] of results.entries()) {
				if (result.status === "rejected") {
					log(`${names[index]}.shutdown failed`);
				}
			}
			await releaseWorktreeOwnership?.();
		})();
		await shutdownPromise;
	};

	const shutdownSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
	if (environment.sourcePreset === "tui-local") shutdownSignals.push("SIGHUP");
	const handleShutdownSignal = (signal: NodeJS.Signals): void => {
		for (const name of shutdownSignals) process.off(name, handleShutdownSignal);
		void shutdownResources(signal).finally(() => {
			process.kill(process.pid, signal);
		});
	};
	for (const signal of shutdownSignals)
		process.on(signal, handleShutdownSignal);
	process.once("beforeExit", () => {
		void shutdownResources("beforeExit");
	});
	process.stdin.once("end", () => {
		void shutdownResources("stdin.end");
	});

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

	if (mcpManager) {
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
	const { processMessage } = createRuntimeHandlers({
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
				}
			: {}),
	});

	log("runtime started");
	process.stdin.setEncoding("utf8");
	let buffer = "";
	process.stdin.on("data", (chunk) => {
		buffer += chunk;
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (line) {
				try {
					const msg: unknown = JSON.parse(line);
					processMessage(msg);
				} catch (error) {
					log(`invalid json: ${String(error)}`);
				}
			}
			index = buffer.indexOf("\n");
		}
	});
};
