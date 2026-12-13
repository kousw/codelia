import path from "node:path";
import { resolveInstallLayout, resolveStoragePaths } from "@codelia/storage";
import type { StartupConfirmationId } from "../tui/startup-confirmations";
import { applyUpdate, type CommandRunner } from "./apply";
import {
	isMatchingCheckScope,
	resolveEffectiveChannel,
	runRegistryCheck,
	runStandaloneCheck,
	shouldCheckNow,
	tryResolveUpdateSourceId,
} from "./check";
import { detectInstallMethod, type ResolveNpm } from "./install-method";
import {
	launcherEntry,
	type Reexec,
	reexecLauncher,
	UPDATE_REEXEC_ENV,
} from "./launcher-entry";
import {
	buildStartupNotices,
	removeNoticeFileSync,
	writeStartupNoticeFile,
} from "./notices";
import type { FetchLike } from "./registry";
import { isNewerVersion, isValidVersion } from "./semver";
import { resolveUpdateSettings } from "./settings";
import { readUpdateState, resolveUpdatePaths } from "./state";

export type LaunchUpdateSession = {
	/** Ephemeral startup notice file for the TUI launch context. */
	noticeFile?: string;
	startupConfirmations?: readonly StartupConfirmationId[];
	startBackground: () => Promise<void>;
	dispose: () => void;
};

export type PrepareTuiLaunchResult =
	| { kind: "exit"; exitCode: number }
	| { kind: "launch"; session: LaunchUpdateSession };

export const NOOP_LAUNCH_UPDATE_SESSION: LaunchUpdateSession = {
	startBackground: async () => undefined,
	dispose: () => undefined,
};

export type PrepareTuiLaunchOptions = {
	args: string[];
	currentVersion: string;
	packageRoot: string | null;
	interactive?: boolean;
	cacheDir?: string;
	configFile?: string;
	env?: NodeJS.ProcessEnv;
	fetchImpl?: FetchLike;
	runner?: CommandRunner;
	resolveNpm?: ResolveNpm;
	reexec?: Reexec;
	now?: () => number;
};

/**
 * Coordinates interactive TUI self-update:
 * 1. If mode is `auto` and a newer cached version is eligible, applies it
 *    (in-place npm global update or immutable standalone tree swap) and
 *    re-execs the updated launcher.
 * 2. Prepares the startup notice file passed in the TUI launch context.
 * 3. Returns a background check hook to run after the TUI spawns.
 */
export const prepareTuiLaunch = async (
	options: PrepareTuiLaunchOptions,
): Promise<PrepareTuiLaunchResult> => {
	const standalone = resolveInstallLayout() === "standalone";
	const env = options.env ?? process.env;
	const interactive =
		options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
	const storage = resolveStoragePaths();
	const paths = resolveUpdatePaths(options.cacheDir ?? storage.cacheDir);
	const configFile = options.configFile ?? storage.configFile;
	const settings = await resolveUpdateSettings({
		env,
		interactive,
		configFile,
	});
	const method =
		standalone || options.packageRoot
			? detectInstallMethod({
					packageRoot: options.packageRoot,
					env,
					resolveNpm: options.resolveNpm,
				})
			: null;

	const rawReexecFrom = env[UPDATE_REEXEC_ENV];
	const reexecFrom = isValidVersion(rawReexecFrom) ? rawReexecFrom : undefined;

	if (settings.mode === "off" && !reexecFrom) {
		return { kind: "launch", session: NOOP_LAUNCH_UPDATE_SESSION };
	}

	let state = await readUpdateState(paths.stateFile);

	const currentSourceId = tryResolveUpdateSourceId(standalone, env);
	const effectiveChannel = resolveEffectiveChannel(
		options.currentVersion,
		settings.channel,
		standalone,
	);
	const cacheMatchesScope =
		currentSourceId !== null &&
		(!standalone || effectiveChannel === "latest") &&
		isMatchingCheckScope(state, {
			channel: effectiveChannel,
			configuredChannel: settings.channel,
			registryId: currentSourceId,
		});

	// Apply cached update before launching the TUI when eligible.
	const cachedTarget = cacheMatchesScope ? state.latest_version : undefined;
	const canAutoApply =
		settings.mode === "auto" &&
		!reexecFrom &&
		Boolean(method?.autoApply.supported) &&
		Boolean(cachedTarget) &&
		isNewerVersion(cachedTarget as string, options.currentVersion) &&
		state.apply_failure?.version !== cachedTarget;

	if (canAutoApply && method && cachedTarget) {
		const applied = await applyUpdate({
			paths,
			method,
			from: options.currentVersion,
			to: cachedTarget,
			configuredChannel: settings.channel,
			env,
			fetchImpl: options.fetchImpl,
			runner: options.runner,
			now: options.now,
		});
		if (applied.status === "installed") {
			const reexec = options.reexec ?? reexecLauncher;
			const nextTarget =
				method.kind === "standalone" &&
				method.autoApply.supported &&
				"standalone" in method.autoApply
					? {
							entry: path.join(
								method.autoApply.standalone.versionsDir,
								cachedTarget,
								"bin",
								"codelia",
							),
							direct: true as const,
						}
					: { entry: launcherEntry(method.packageRoot) };
			const exitCode = await reexec({
				...nextTarget,
				args: options.args,
				env: {
					...env,
					[UPDATE_REEXEC_ENV]: options.currentVersion,
				},
			});
			if (exitCode !== null) {
				return { kind: "exit", exitCode };
			}
		}
		state = await readUpdateState(paths.stateFile);
	}

	const notices = buildStartupNotices(
		cacheMatchesScope ? state : { version: 1 },
		{
			currentVersion: options.currentVersion,
			mode: settings.mode,
			method,
			reexecFrom,
		},
	);
	let noticeFile: string | null = null;
	try {
		noticeFile = await writeStartupNoticeFile(paths, notices);
	} catch {
		// Startup notices are advisory; inability to write a notice file must not block TUI launch.
		noticeFile = null;
	}

	const abortController = new AbortController();
	const startBackground = async (): Promise<void> => {
		if (settings.mode === "off" || method?.kind === "development") return;
		if (standalone && effectiveChannel !== "latest") return;
		const sourceId = tryResolveUpdateSourceId(standalone, env);
		if (!sourceId) return;
		const latestState = await readUpdateState(paths.stateFile);
		if (
			!shouldCheckNow(latestState, {
				now: options.now?.(),
				currentVersion: options.currentVersion,
				configuredChannel: settings.channel,
				registryId: sourceId,
				standalone,
			})
		) {
			return;
		}
		const runCheck = standalone ? runStandaloneCheck : runRegistryCheck;
		await runCheck({
			paths,
			currentVersion: options.currentVersion,
			configuredChannel: settings.channel,
			env,
			fetchImpl: options.fetchImpl,
			signal: abortController.signal,
			now: options.now,
		}).catch(() => {
			// Best-effort background check; failures must never disrupt the TUI session.
		});
	};

	const dispose = (): void => {
		abortController.abort();
		removeNoticeFileSync(noticeFile);
		noticeFile = null;
	};

	return {
		kind: "launch",
		session: {
			...(noticeFile ? { noticeFile } : {}),
			startupConfirmations: settings.offerModeChoice ? ["update-mode"] : [],
			startBackground,
			dispose,
		},
	};
};
