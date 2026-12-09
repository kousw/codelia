import { constants, promises as fs } from "node:fs";
import {
	DEFAULT_HOOK_TIMEOUT_MS,
	HOOK_EVENT_NAMES,
	type HookEventName,
	type HooksConfig,
	parseConfig,
} from "@codelia/config";
import type { StoragePaths } from "@codelia/core";
import {
	isTrustedGlobalConfigLocationSync,
	ProjectsPolicyStore,
} from "@codelia/storage";
import { resolveConfigPath, resolveDistinctProjectConfigPath } from "../config";
import type { ResolvedHookHandler, ResolvedRuntimeHooksConfig } from "./types";

const MAX_HOOKS_PRESENCE_PROBE_BYTES = 256 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Bounded, non-blocking regular-file probe used only to emit warnings when
 * ignored project or untrusted global config files contain a `hooks` key.
 */
const fileHasRawHooksKey = async (filePath: string): Promise<boolean> => {
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(
			filePath,
			constants.O_RDONLY |
				(constants.O_NOFOLLOW ?? 0) |
				(constants.O_NONBLOCK ?? 0),
		);
		const info = await handle.stat();
		if (!info.isFile() || info.size > MAX_HOOKS_PRESENCE_PROBE_BYTES) {
			return false;
		}
		const raw = await handle.readFile("utf8");
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) && parsed.hooks !== undefined;
	} catch {
		// Best-effort presence check for ignored-hooks warnings; special, oversized,
		// missing, or malformed files convey no hooks and never block config loading.
		return false;
	} finally {
		await handle?.close().catch(() => {
			// Best-effort close on probe handle.
		});
	}
};

const flattenHooksConfig = (
	hooks: HooksConfig | undefined,
): {
	byEvent: Partial<Record<HookEventName, readonly ResolvedHookHandler[]>>;
	hasEnabledHooks: boolean;
} => {
	const byEvent: Partial<
		Record<HookEventName, readonly ResolvedHookHandler[]>
	> = {};
	let hasEnabledHooks = false;

	if (!hooks) {
		return { byEvent, hasEnabledHooks };
	}

	for (const event of HOOK_EVENT_NAMES) {
		const groups = hooks[event];
		if (!groups?.length) continue;
		const handlers: ResolvedHookHandler[] = [];
		for (const group of groups) {
			for (const entry of group.hooks) {
				if (entry.enabled === false) continue;
				handlers.push(
					Object.freeze({
						event,
						...(group.matcher !== undefined ? { matcher: group.matcher } : {}),
						command: entry.command,
						timeoutMs: entry.timeout_ms ?? DEFAULT_HOOK_TIMEOUT_MS,
						onError: entry.on_error ?? "ignore",
					}),
				);
				hasEnabledHooks = true;
			}
		}
		if (handlers.length > 0) {
			byEvent[event] = Object.freeze(handlers);
		}
	}

	return { byEvent, hasEnabledHooks };
};

/**
 * Resolve verified user-owned global lifecycle hooks.
 * Project `.codelia/config.json` and untrusted global config locations are never
 * trusted to define hooks in v1 (delegates location verification to
 * `isTrustedGlobalConfigLocationSync`).
 */
export const resolveRuntimeHooksConfig = async (
	workingDir: string,
	options: {
		configPath?: string;
		storage?: StoragePaths;
	} = {},
): Promise<ResolvedRuntimeHooksConfig> => {
	const globalPath = options.configPath ?? resolveConfigPath();
	const projectPath = resolveDistinctProjectConfigPath(workingDir);
	const projectHasHooks = projectPath
		? await fileHasRawHooksKey(projectPath)
		: false;
	const trustedGlobalLocation = isTrustedGlobalConfigLocationSync(
		workingDir,
		globalPath,
	);

	if (!trustedGlobalLocation) {
		const globalHasRawHooks = await fileHasRawHooksKey(globalPath);
		return Object.freeze({
			hooks: Object.freeze({}),
			hasEnabledHooks: false,
			...(projectHasHooks || globalHasRawHooks
				? { ignoredProjectHooks: true as const }
				: {}),
		});
	}

	let rawVerifiedText: string | undefined;
	let untrustedGlobalHooks = false;
	try {
		const canonicalDir = await fs.realpath(workingDir);
		rawVerifiedText = await new ProjectsPolicyStore(
			options.storage,
		).readUserConfig(canonicalDir, globalPath);
	} catch {
		// Only report untrustedGlobalHooks when the unverified file actually defines hooks.
		if (await fileHasRawHooksKey(globalPath)) {
			untrustedGlobalHooks = true;
		}
	}

	let verifiedHooks: HooksConfig | undefined;
	let invalidGlobalHooks: string | undefined;
	if (rawVerifiedText !== undefined) {
		try {
			verifiedHooks = parseConfig(
				JSON.parse(rawVerifiedText),
				"global config",
			).hooks;
		} catch (error) {
			invalidGlobalHooks =
				error instanceof Error ? error.message : String(error);
		}
	}

	const { byEvent, hasEnabledHooks } = flattenHooksConfig(verifiedHooks);

	return Object.freeze({
		hooks: Object.freeze(byEvent),
		hasEnabledHooks,
		...(projectHasHooks ? { ignoredProjectHooks: true as const } : {}),
		...(untrustedGlobalHooks ? { untrustedGlobalHooks: true as const } : {}),
		...(invalidGlobalHooks ? { invalidGlobalHooks } : {}),
	});
};
