import {
	computeRegistryId,
	type FetchLike,
	fetchLatestVersion,
	resolveRegistryUrl,
} from "./registry";
import { inferChannelFromVersion, isNewerVersion } from "./semver";
import {
	computeStandaloneSourceId,
	fetchLatestStandaloneRelease,
	resolveStandaloneReleaseSource,
	resolveStandaloneTarget,
} from "./standalone-release";
import {
	clampMessage,
	mutateUpdateState,
	type UpdatePaths,
	type UpdateState,
} from "./state";

const CHECK_SUCCESS_TTL_MS = 2 * 60 * 60 * 1000;
const CHECK_FAILURE_TTL_MS = 5 * 60 * 1000;

export const resolveEffectiveChannel = (
	currentVersion: string,
	configuredChannel: string | null,
	standalone = false,
): string => {
	if (standalone) {
		return configuredChannel ?? "latest";
	}
	return configuredChannel ?? inferChannelFromVersion(currentVersion);
};

export const tryResolveUpdateSourceId = (
	standalone: boolean,
	env: NodeJS.ProcessEnv = process.env,
): string | null => {
	try {
		if (standalone) {
			const target = resolveStandaloneTarget();
			if (!target) return null;
			return computeStandaloneSourceId(
				resolveStandaloneReleaseSource(env),
				target,
			);
		}
		return computeRegistryId(resolveRegistryUrl(env));
	} catch {
		return null;
	}
};

export type CheckScope = {
	channel: string;
	configuredChannel: string | null;
	registryId: string;
};

export const isMatchingCheckScope = (
	state: UpdateState,
	scope: CheckScope,
): boolean =>
	state.registry_id === scope.registryId &&
	state.channel === scope.channel &&
	state.configured_channel === scope.configuredChannel;

export const shouldCheckNow = (
	state: UpdateState,
	options: {
		now?: number;
		currentVersion: string;
		configuredChannel: string | null;
		registryId: string;
		standalone?: boolean;
	},
): boolean => {
	const now = options.now ?? Date.now();
	const effectiveChannel = resolveEffectiveChannel(
		options.currentVersion,
		options.configuredChannel,
		options.standalone,
	);
	if (
		!isMatchingCheckScope(state, {
			channel: effectiveChannel,
			configuredChannel: options.configuredChannel,
			registryId: options.registryId,
		}) ||
		state.checked_version !== options.currentVersion
	) {
		return true;
	}
	if (!state.last_check_at) return true;
	const lastMs = Date.parse(state.last_check_at);
	if (!Number.isFinite(lastMs)) return true;
	const ttl =
		state.last_check_ok === true ? CHECK_SUCCESS_TTL_MS : CHECK_FAILURE_TTL_MS;
	return now - lastMs >= ttl;
};

export type RegistryCheckOutcome =
	| { status: "up_to_date"; channel: string; latest: string }
	| { status: "update_available"; channel: string; latest: string }
	| { status: "failed"; channel: string; message: string }
	| { status: "aborted"; channel: string };

export type RunRegistryCheckOptions = {
	paths: UpdatePaths;
	currentVersion: string;
	configuredChannel: string | null;
	env?: NodeJS.ProcessEnv;
	fetchImpl?: FetchLike;
	signal?: AbortSignal;
	now?: () => number;
};

const runScopedVersionCheck = async (options: {
	paths: UpdatePaths;
	currentVersion: string;
	configuredChannel: string | null;
	channel: string;
	sourceId: string;
	fetchLatest: () => Promise<string>;
	signal?: AbortSignal;
	now?: () => number;
}): Promise<RegistryCheckOutcome> => {
	const checkedAt = new Date((options.now ?? Date.now)()).toISOString();
	try {
		const latest = await options.fetchLatest();
		await mutateUpdateState(options.paths.stateFile, (state) => {
			const scopeChanged = !isMatchingCheckScope(state, {
				channel: options.channel,
				configuredChannel: options.configuredChannel,
				registryId: options.sourceId,
			});
			const next: UpdateState = {
				...state,
				version: 1,
				last_check_at: checkedAt,
				last_check_ok: true,
				channel: options.channel,
				registry_id: options.sourceId,
				configured_channel: options.configuredChannel,
				latest_version: latest,
				checked_version: options.currentVersion,
			};
			delete next.last_check_error;
			if (
				scopeChanged ||
				(next.apply_failure && next.apply_failure.version !== latest)
			) {
				delete next.apply_failure;
			}
			return next;
		});
		return isNewerVersion(latest, options.currentVersion)
			? { status: "update_available", channel: options.channel, latest }
			: { status: "up_to_date", channel: options.channel, latest };
	} catch (error) {
		if (options.signal?.aborted) {
			return { status: "aborted", channel: options.channel };
		}
		const message = clampMessage(
			error instanceof Error ? error.message : String(error),
		);
		await mutateUpdateState(options.paths.stateFile, (state) => {
			const scopeChanged = !isMatchingCheckScope(state, {
				channel: options.channel,
				configuredChannel: options.configuredChannel,
				registryId: options.sourceId,
			});
			const next: UpdateState = {
				...state,
				version: 1,
				last_check_at: checkedAt,
				last_check_ok: false,
				last_check_error: message,
				channel: options.channel,
				registry_id: options.sourceId,
				configured_channel: options.configuredChannel,
				checked_version: options.currentVersion,
			};
			if (scopeChanged) {
				delete next.latest_version;
				delete next.apply_failure;
			}
			return next;
		}).catch(() => {
			// Best-effort failure cache update; original check failure is returned.
		});
		return { status: "failed", channel: options.channel, message };
	}
};

export const runStandaloneCheck = async (
	options: RunRegistryCheckOptions,
): Promise<RegistryCheckOutcome> => {
	const channel = resolveEffectiveChannel(
		options.currentVersion,
		options.configuredChannel,
		true,
	);
	if (channel !== "latest") {
		return {
			status: "failed",
			channel,
			message: `Standalone releases only support the "latest" channel (got "${channel}").`,
		};
	}
	const target = resolveStandaloneTarget();
	if (!target) {
		return {
			status: "failed",
			channel,
			message: "No standalone release target is configured for this platform.",
		};
	}
	let source: ReturnType<typeof resolveStandaloneReleaseSource>;
	try {
		source = resolveStandaloneReleaseSource(options.env);
	} catch (error) {
		return {
			status: "failed",
			channel,
			message: clampMessage(
				error instanceof Error ? error.message : String(error),
			),
		};
	}
	return runScopedVersionCheck({
		...options,
		channel,
		sourceId: computeStandaloneSourceId(source, target),
		fetchLatest: async () =>
			(
				await fetchLatestStandaloneRelease({
					source,
					target,
					fetchImpl: options.fetchImpl,
					signal: options.signal,
				})
			).version,
	});
};

export const runRegistryCheck = async (
	options: RunRegistryCheckOptions,
): Promise<RegistryCheckOutcome> => {
	const channel = resolveEffectiveChannel(
		options.currentVersion,
		options.configuredChannel,
	);
	let registryUrl: string;
	try {
		registryUrl = resolveRegistryUrl(options.env);
	} catch (error) {
		return {
			status: "failed",
			channel,
			message: clampMessage(
				error instanceof Error ? error.message : String(error),
			),
		};
	}
	return runScopedVersionCheck({
		...options,
		channel,
		sourceId: computeRegistryId(registryUrl),
		fetchLatest: () =>
			fetchLatestVersion({
				registryUrl,
				channel,
				fetchImpl: options.fetchImpl,
				signal: options.signal,
			}),
	});
};
