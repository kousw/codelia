import { promises as fs } from "node:fs";
import path from "node:path";
import {
	HookRunner,
	type HookService,
	resolveRuntimeHooksConfig,
} from "./hooks";
import type { RuntimeState } from "./runtime-state";

/**
 * Idempotently resolve and initialize the runtime's lifecycle HookRunner.
 * Safe to call both during early runtime startup (before MCP OAuth prompts)
 * and inside `createAgentFactory` (after cache invalidation).
 */
export const ensureRuntimeHooks = async (
	state: RuntimeState,
	log: (message: string) => void,
	options: { workspaceRoot?: string; force?: boolean } = {},
): Promise<HookService | undefined> => {
	const environment = state.effectiveEnvironment;
	const rawRoot =
		options.workspaceRoot ??
		state.runtimeSandboxRoot ??
		state.runtimeWorkingDir ??
		environment.workspace.root;
	if (
		environment.workspace.process !== "runtime" ||
		environment.config.source !== "runtime-default" ||
		!rawRoot
	) {
		state.hooksResolvedKey = null;
		state.setHookRunner(undefined);
		return undefined;
	}

	const resolvedRoot = await fs
		.realpath(rawRoot)
		.catch(() => path.resolve(rawRoot));
	const cacheKey = JSON.stringify([
		resolvedRoot,
		environment.sourcePreset ?? null,
	]);
	if (!options.force && state.hooksResolvedKey === cacheKey) {
		return state.hookRunner;
	}

	const hooksConfig = await resolveRuntimeHooksConfig(resolvedRoot);
	if (hooksConfig.ignoredProjectHooks) {
		log(
			"hooks: ignoring project .codelia/config.json hooks (v1 loads hooks from verified global config only)",
		);
	}
	if (hooksConfig.untrustedGlobalHooks) {
		log(
			"hooks: global config failed trust check (must be user-owned and private); hooks disabled",
		);
	}
	if (hooksConfig.invalidGlobalHooks) {
		log(
			`hooks: failed to parse global config hooks (${hooksConfig.invalidGlobalHooks}); hooks disabled`,
		);
	}

	const hookRunner = hooksConfig.hasEnabledHooks
		? new HookRunner({
				config: hooksConfig,
				workspaceRoot: resolvedRoot,
				warn: (message) => log(message),
			})
		: undefined;

	state.hooksResolvedKey = cacheKey;
	state.setHookRunner(hookRunner);
	return hookRunner;
};
