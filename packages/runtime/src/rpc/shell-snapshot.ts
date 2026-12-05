import {
	RPC_ERROR_CODE,
	type ShellSnapshotReloadResult,
	type ShellSnapshotStatusResult,
} from "@codelia/protocol";
import { type ResolvedShellConfig, resolveShellConfig } from "../config";
import { debugLog } from "../logger";
import { runtimeShellBackend } from "../permissions/runtime-approval";
import { runtimeResourcePolicy } from "../permissions/runtime-resource-policy";
import { ShellSnapshotResolver } from "../permissions/user-shell/resolver";
import type { ShellSnapshotStatusSummary } from "../permissions/user-shell/types";
import type { RuntimeState } from "../runtime-state";
import { parseRequestParams, sendRequestResult } from "./protocol";
import { sendError } from "./transport";

export const supportsShellSnapshot = (state: RuntimeState): boolean =>
	process.platform !== "win32" &&
	state.effectiveEnvironment.workspace.process === "runtime" &&
	!state.effectiveEnvironment.adapters.shellProtectionBackend &&
	!state.effectiveEnvironment.adapters.approvalShellSource;

const toWireStatus = (
	summary: ShellSnapshotStatusSummary,
): ShellSnapshotStatusResult => ({
	epoch_id: summary.epochId,
	mode: summary.mode,
	state: summary.state,
	dialect: summary.dialect,
	executable: summary.executable,
	source_shell: summary.sourceShell,
	probe_mode: summary.probeMode,
	function_count: summary.functionCount,
	alias_count: summary.aliasCount,
	dropped_count: summary.droppedCount,
	created_at: summary.createdAt,
	diagnostics: [...summary.diagnostics],
});

export const INTERNAL_ENV_ORIGIN_FLAG = "--internal-env-origin";

export const parseRuntimeEnvOrigin = (
	args: readonly string[] = process.argv.slice(2),
): "terminal" | "headless" | undefined => {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--") break;
		let raw: string | undefined;
		if (arg === INTERNAL_ENV_ORIGIN_FLAG) {
			raw = args[index + 1];
		} else if (arg?.startsWith(`${INTERNAL_ENV_ORIGIN_FLAG}=`)) {
			raw = arg.slice(INTERNAL_ENV_ORIGIN_FLAG.length + 1);
		}
		if (raw !== undefined) {
			const trimmed = raw.trim();
			if (trimmed === "terminal" || trimmed === "headless") {
				return trimmed;
			}
			return undefined;
		}
	}
	return undefined;
};

/**
 * Initialize the runtime's `ShellSnapshotResolver` once per `RuntimeState`,
 * serializing concurrent callers so startup probes never run twice and always
 * inherit the workspace's effective sandbox backend and `protected_paths`.
 */
export const ensureRuntimeShellSnapshot = (
	state: RuntimeState,
	options?: {
		shellConfig?: ResolvedShellConfig;
		extraProtectedPaths?: readonly string[];
		resolveExtraProtectedPaths?: () => Promise<readonly string[]>;
		createResolver?: (
			resolverOptions: ConstructorParameters<typeof ShellSnapshotResolver>[0],
			deps: ConstructorParameters<typeof ShellSnapshotResolver>[1],
		) => ShellSnapshotResolver;
	},
): Promise<ShellSnapshotResolver | undefined> => {
	if (!supportsShellSnapshot(state)) return Promise.resolve(undefined);
	if (state.shellSnapshotResolver?.getEpoch()) {
		return Promise.resolve(state.shellSnapshotResolver);
	}
	if (state.shellSnapshotInitPromise) {
		return state.shellSnapshotInitPromise;
	}

	const initPromise = (async (): Promise<ShellSnapshotResolver | undefined> => {
		const workspaceRoot =
			state.effectiveEnvironment.workspace.root ??
			state.runtimeSandboxRoot ??
			state.runtimeWorkingDir ??
			undefined;

		let config = options?.shellConfig;
		if (
			!config &&
			state.effectiveEnvironment.config.source === "runtime-default"
		) {
			try {
				config = await resolveShellConfig(workspaceRoot);
			} catch (error) {
				debugLog(
					`shell.snapshot.config_error message=${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}

		const extraProtectedPaths = options?.extraProtectedPaths;
		const resolveExtraProtectedPaths =
			options?.resolveExtraProtectedPaths ??
			(!extraProtectedPaths && workspaceRoot
				? async () => {
						try {
							return (await runtimeResourcePolicy(state, workspaceRoot))
								.protectedPaths;
						} catch (error) {
							debugLog(
								`shell.snapshot.protected_paths_error message=${error instanceof Error ? error.message : String(error)}`,
							);
							throw error;
						}
					}
				: undefined);

		const confinedBackend = runtimeShellBackend(
			state.effectiveEnvironment,
			"readonly",
		);
		const resolverOptions = {
			mode: config?.mode,
			source: config?.snapshot.source,
			probe: config?.snapshot.probe,
			timeoutMs: config?.snapshot.timeoutMs,
			workspaceRoot,
			extraProtectedPaths,
			envOrigin: state.shellSnapshotEnvOrigin,
		};
		const resolverDeps = {
			confinedBackend,
			resolveExtraProtectedPaths,
		};
		const resolver = options?.createResolver
			? options.createResolver(resolverOptions, resolverDeps)
			: new ShellSnapshotResolver(resolverOptions, resolverDeps);
		await resolver.initialize();
		state.shellSnapshotResolver = resolver;
		return resolver;
	})();

	let trackedPromise: Promise<ShellSnapshotResolver | undefined>;
	trackedPromise = initPromise.finally(() => {
		if (state.shellSnapshotInitPromise === trackedPromise) {
			state.shellSnapshotInitPromise = undefined;
		}
	});
	state.shellSnapshotInitPromise = trackedPromise;
	return trackedPromise;
};

export const handleShellSnapshot = async (
	state: RuntimeState,
	id: string,
	method:
		| "shell.snapshot.status"
		| "shell.snapshot.reload"
		| "shell.snapshot.set_mode",
	raw: unknown,
): Promise<void> => {
	if (!supportsShellSnapshot(state)) {
		sendError(id, {
			code: RPC_ERROR_CODE.INVALID_PARAMS,
			message:
				process.platform === "win32"
					? "shell snapshot management is not supported on Windows"
					: "process execution is disabled",
		});
		return;
	}

	if (method === "shell.snapshot.status") {
		const parsed = parseRequestParams("shell.snapshot.status", raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		// Read-only: wait for any in-flight startup init, or read existing epoch.
		const resolver =
			state.shellSnapshotResolver ??
			(await state.shellSnapshotInitPromise) ??
			(await ensureRuntimeShellSnapshot(state));
		const status = resolver?.getStatus();
		if (!status) {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
				message: "shell snapshot status unavailable",
			});
			return;
		}
		sendRequestResult("shell.snapshot.status", id, toWireStatus(status));
		return;
	}

	if (state.activeRunId) {
		sendError(id, {
			code: RPC_ERROR_CODE.RUNTIME_BUSY,
			message: "runtime busy",
		});
		return;
	}

	if (method === "shell.snapshot.reload") {
		const parsed = parseRequestParams("shell.snapshot.reload", raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		const result = await state.withAdmissionLock(async () => {
			if (state.activeRunId) return "busy" as const;
			const resolver = await ensureRuntimeShellSnapshot(state);
			if (!resolver) return null;
			const outcome = await resolver.reload();
			if (outcome.reloaded) {
				state.reviseApprovalAuthority();
				state.invalidateAgentCache();
			}
			const status = resolver.getStatus();
			if (!status) return null;
			const payload: ShellSnapshotReloadResult = {
				reloaded: outcome.reloaded,
				status: toWireStatus(status),
				diagnostics: [...outcome.diagnostics],
			};
			return payload;
		});
		if (result === "busy") {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_BUSY,
				message: "runtime busy",
			});
			return;
		}
		if (!result) {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
				message: "shell snapshot reload failed",
			});
			return;
		}
		sendRequestResult("shell.snapshot.reload", id, result);
		return;
	}

	const parsed = parseRequestParams("shell.snapshot.set_mode", raw);
	if (!parsed.ok) return sendError(id, parsed.error);
	const mode = parsed.params.mode;
	const result = await state.withAdmissionLock(async () => {
		if (state.activeRunId) return "busy" as const;
		const resolver = await ensureRuntimeShellSnapshot(state);
		if (!resolver) return null;
		await resolver.setMode(mode);
		state.reviseApprovalAuthority();
		state.invalidateAgentCache();
		const status = resolver.getStatus();
		return status ? toWireStatus(status) : null;
	});
	if (result === "busy") {
		sendError(id, {
			code: RPC_ERROR_CODE.RUNTIME_BUSY,
			message: "runtime busy",
		});
		return;
	}
	if (!result) {
		sendError(id, {
			code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
			message: "shell snapshot mode update failed",
		});
		return;
	}
	sendRequestResult("shell.snapshot.set_mode", id, result);
};
