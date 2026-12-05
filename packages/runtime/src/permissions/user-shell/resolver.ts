import type { ShellMode } from "@codelia/config";
import type { ProtectedShellBackend } from "../shell-backend";
import { selectProbeExecution } from "./confined-probe";
import {
	DEFAULT_INTERACTIVE_PROBE_TIMEOUT_MS,
	probeUserShellDump,
	type ShellProbeRunner,
} from "./dumper";
import { PROBE_SYNTHETIC_ENV_KEYS } from "./env-filter";
import { type DryRunTester, sanitizeShellDump } from "./sanitizer";
import {
	detectUserShellDialect,
	resolveFallbackSystemShell,
	resolveSystemShell,
} from "./system-shell";
import type {
	EnvironmentEpoch,
	ResolvedSystemShell,
	ShellSnapshotOptions,
	ShellSnapshotStatusSummary,
	SnapshotManifest,
	SupportedShellDialect,
} from "./types";
import { registerSnapshotScript } from "./wrapper";

const emptyManifest = (dialect: SupportedShellDialect): SnapshotManifest =>
	Object.freeze({
		dialect,
		definedFunctions: Object.freeze({}),
		definedAliases: Object.freeze({}),
		droppedNames: Object.freeze([]),
		droppedReasons: Object.freeze({}),
	});

const snapshotProcessEnv = (
	source: NodeJS.ProcessEnv = process.env,
): Readonly<Record<string, string>> => {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (value !== undefined && key !== "CODELIA_SHELL_SNAPSHOT") {
			result[key] = value;
		}
	}
	return Object.freeze(result);
};

/**
 * Strip probe-harness synthetic/scratch variables (e.g. confined scratch
 * `TMPDIR`/`XDG_CACHE_HOME`, `TERM=dumb`, `GIT_OPTIONAL_LOCKS`, `SHLVL`) so
 * they never leak into `EnvironmentEpoch.env` or overwrite `launchEnv`.
 */
const mergePathEnv = (
	primary: string | undefined,
	secondary: string | undefined,
): string => {
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const raw of [primary, secondary]) {
		if (!raw) continue;
		for (const entry of raw.split(":")) {
			if (!entry || seen.has(entry)) continue;
			seen.add(entry);
			merged.push(entry);
		}
	}
	return merged.join(":");
};

const stripProbeSyntheticEnv = (
	env: Readonly<Record<string, string>>,
): Record<string, string> => {
	const cleaned: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (PROBE_SYNTHETIC_ENV_KEYS.has(key)) continue;
		cleaned[key] = value;
	}
	return cleaned;
};

export type ShellSnapshotResolverDeps = Readonly<{
	runner?: ShellProbeRunner;
	dryRun?: DryRunTester;
	platform?: NodeJS.Platform;
	confinedBackend?: ProtectedShellBackend;
	/**
	 * Optional async provider for user/host `protected_paths`. When supplied and
	 * `options.extraProtectedPaths` is unset, failures fail closed without
	 * executing any user shell startup files.
	 */
	resolveExtraProtectedPaths?: () => Promise<readonly string[]>;
}>;

/**
 * Owns the in-memory `EnvironmentEpoch` for a workspace runtime.
 * Serializes all initialize/reload/setMode transitions, never persists captured
 * environments or snapshot scripts to disk, and preserves the prior healthy
 * epoch when an explicit `reload()` fails.
 */
export class ShellSnapshotResolver {
	private currentEpoch: EnvironmentEpoch | undefined;
	private nextEpochId = 1;
	private mode: ShellMode;
	private pendingOperation: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly baseOptions: ShellSnapshotOptions = {},
		private readonly deps: ShellSnapshotResolverDeps = {},
	) {
		this.mode = baseOptions.mode ?? "user-snapshot";
	}

	private serialize<T>(task: () => Promise<T>): Promise<T> {
		const next = this.pendingOperation.then(task, task);
		this.pendingOperation = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	getMode(): ShellMode {
		return this.mode;
	}

	getEpoch(): EnvironmentEpoch | undefined {
		return this.currentEpoch;
	}

	getStatus(): ShellSnapshotStatusSummary | undefined {
		const epoch = this.currentEpoch;
		if (!epoch) return undefined;
		return Object.freeze({
			epochId: epoch.epochId,
			mode: epoch.mode,
			state: epoch.state,
			dialect: epoch.shell.dialect,
			executable: epoch.shell.executable,
			sourceShell: epoch.sourceShell,
			sourceKind: epoch.sourceKind,
			probeMode: epoch.probeMode,
			functionCount: Object.keys(epoch.manifest.definedFunctions).length,
			aliasCount: Object.keys(epoch.manifest.definedAliases).length,
			droppedCount: epoch.manifest.droppedNames.length,
			createdAt: epoch.createdAt,
			diagnostics: epoch.diagnostics,
		});
	}

	initialize(): Promise<EnvironmentEpoch> {
		return this.serialize(async () => {
			if (this.currentEpoch) return this.currentEpoch;
			const epoch = await this.buildEpoch(this.mode);
			this.currentEpoch = epoch;
			return epoch;
		});
	}

	setMode(mode: ShellMode): Promise<EnvironmentEpoch> {
		return this.serialize(async () => {
			this.mode = mode;
			const epoch = await this.buildEpoch(mode);
			this.currentEpoch = epoch;
			return epoch;
		});
	}

	reload(): Promise<{
		epoch: EnvironmentEpoch;
		reloaded: boolean;
		diagnostics: readonly string[];
	}> {
		return this.serialize(async () => {
			const candidate = await this.buildEpoch(this.mode);
			if (
				this.currentEpoch &&
				this.currentEpoch.state === "full-snapshot" &&
				candidate.state === "launch-env" &&
				this.mode === "user-snapshot"
			) {
				return {
					epoch: this.currentEpoch,
					reloaded: false,
					diagnostics: candidate.diagnostics,
				};
			}
			this.currentEpoch = candidate;
			return {
				epoch: candidate,
				reloaded: true,
				diagnostics: candidate.diagnostics,
			};
		});
	}

	private resolveTargetShell(
		mode: ShellMode,
		sourceShell: string,
	): {
		shell: ResolvedSystemShell;
		sourceKind: ReturnType<typeof detectUserShellDialect>;
	} {
		const platform = this.deps.platform ?? process.platform;
		const sourceKind = detectUserShellDialect(sourceShell);
		if (mode === "system-bash") {
			const bash =
				resolveSystemShell("bash", platform) ??
				resolveFallbackSystemShell("bash", platform);
			if (!bash) throw new Error("system_shell_unavailable");
			return { shell: bash, sourceKind };
		}
		const resolved = resolveFallbackSystemShell(sourceKind, platform);
		if (!resolved) throw new Error("system_shell_unavailable");
		return { shell: resolved, sourceKind };
	}

	private async buildEpoch(mode: ShellMode): Promise<EnvironmentEpoch> {
		const launchEnv = snapshotProcessEnv(
			this.baseOptions.launchEnv ?? process.env,
		);
		const sourceShell =
			this.baseOptions.userShell ?? launchEnv.SHELL ?? "/bin/sh";
		const { shell, sourceKind } = this.resolveTargetShell(mode, sourceShell);
		const sourceSetting = this.baseOptions.source ?? "auto";
		const effectiveSource =
			sourceSetting === "auto" && this.baseOptions.envOrigin === "terminal"
				? "inherit"
				: sourceSetting;
		const probeSetting = this.baseOptions.probe ?? "confined";
		const epochId = this.nextEpochId++;
		const createdAt = new Date().toISOString();

		const makeLaunchEnvEpoch = (
			diagnostics: readonly string[],
			probeMode: EnvironmentEpoch["probeMode"],
		): EnvironmentEpoch =>
			Object.freeze({
				epochId,
				state: "launch-env",
				mode,
				shell,
				sourceShell,
				sourceKind,
				env: launchEnv,
				pathEnv: launchEnv.PATH ?? "",
				manifest: emptyManifest(shell.dialect),
				probeMode,
				createdAt,
				diagnostics: Object.freeze([...diagnostics]),
			});

		if (mode === "system-bash" || effectiveSource === "none") {
			return makeLaunchEnvEpoch(
				mode === "system-bash"
					? ["shell.mode is set to system-bash; snapshot disabled"]
					: ["shell.snapshot.source is none; using launch environment"],
				"none",
			);
		}

		if (effectiveSource === "inherit" && sourceKind === "non-posix") {
			return makeLaunchEnvEpoch(
				["non-POSIX shell with inherited terminal env; skipping login probe"],
				"inherit",
			);
		}

		let extraProtectedPaths = this.baseOptions.extraProtectedPaths;
		if (!extraProtectedPaths && this.deps.resolveExtraProtectedPaths) {
			try {
				extraProtectedPaths = await this.deps.resolveExtraProtectedPaths();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return makeLaunchEnvEpoch(
					[
						`failed to resolve protected paths (${message}); skipping shell snapshot probe`,
					],
					probeSetting === "user" ? "user" : "confined",
				);
			}
		}

		const probeSelection = selectProbeExecution({
			probe: probeSetting,
			workspaceRoot: this.baseOptions.workspaceRoot,
			extraProtectedPaths,
			explicitRunner: this.deps.runner,
			explicitDryRun: this.deps.dryRun,
			backend: this.deps.confinedBackend,
		});
		if (!probeSelection.runner) {
			return makeLaunchEnvEpoch(
				[
					probeSelection.reason ??
						"confined probe unavailable; degraded to launch-env",
				],
				probeSelection.effectiveProbe,
			);
		}

		const probeExecutable =
			sourceKind === "non-posix" ? sourceShell : shell.executable;
		const probeKind = sourceKind === "non-posix" ? "non-posix" : shell.dialect;

		const { dump, diagnostics } = await probeUserShellDump({
			executable: probeExecutable,
			kind: probeKind,
			workspaceRoot: this.baseOptions.workspaceRoot,
			timeoutMs:
				this.baseOptions.timeoutMs ?? DEFAULT_INTERACTIVE_PROBE_TIMEOUT_MS,
			baseEnv: launchEnv,
			runner: probeSelection.runner,
		});

		if (!dump) {
			return makeLaunchEnvEpoch(
				[...diagnostics, "snapshot probe failed; degraded to launch-env"],
				probeSelection.effectiveProbe,
			);
		}

		const cleanedDumpEnv = stripProbeSyntheticEnv(dump.env);
		// When running from an interactive terminal (`inherit`), preserve the
		// launching terminal's active env (e.g. virtualenv/direnv/exports) while
		// filling in anything missing from the probe.
		const mergedEnv: Readonly<Record<string, string>> = Object.freeze(
			effectiveSource === "inherit"
				? { ...cleanedDumpEnv, ...launchEnv }
				: { ...launchEnv, ...cleanedDumpEnv },
		);
		const pathEnv =
			effectiveSource === "inherit"
				? mergePathEnv(launchEnv.PATH, cleanedDumpEnv.PATH)
				: mergePathEnv(cleanedDumpEnv.PATH, launchEnv.PATH);

		if (dump.dialect === "non-posix") {
			return Object.freeze({
				epochId,
				state: "env-only",
				mode,
				shell,
				sourceShell,
				sourceKind,
				env: mergedEnv,
				pathEnv,
				manifest: emptyManifest(shell.dialect),
				probeMode: probeSelection.effectiveProbe,
				createdAt,
				diagnostics: Object.freeze([...diagnostics, ...dump.diagnostics]),
			});
		}

		if (!probeSelection.dryRun) {
			return Object.freeze({
				epochId,
				state: "env-only",
				mode,
				shell,
				sourceShell,
				sourceKind,
				env: mergedEnv,
				pathEnv,
				manifest: emptyManifest(shell.dialect),
				probeMode: probeSelection.effectiveProbe,
				createdAt,
				diagnostics: Object.freeze([
					...diagnostics,
					"confined dry-run unavailable; degraded to env-only",
				]),
			});
		}

		const sanitized = await sanitizeShellDump({
			dump,
			dialect: shell.dialect,
			shellExecutable: shell.executable,
			workspaceRoot: this.baseOptions.workspaceRoot,
			dryRun: probeSelection.dryRun,
		});

		if (sanitized.restoreScript && sanitized.restoreDigest) {
			registerSnapshotScript(sanitized.restoreScript);
			return Object.freeze({
				epochId,
				state: "full-snapshot",
				mode,
				shell,
				sourceShell,
				sourceKind,
				env: mergedEnv,
				pathEnv,
				restoreScript: sanitized.restoreScript,
				restoreDigest: sanitized.restoreDigest,
				manifest: sanitized.manifest,
				probeMode: probeSelection.effectiveProbe,
				createdAt,
				diagnostics: Object.freeze([...diagnostics]),
			});
		}

		return Object.freeze({
			epochId,
			state: "env-only",
			mode,
			shell,
			sourceShell,
			sourceKind,
			env: mergedEnv,
			pathEnv,
			manifest: sanitized.manifest,
			probeMode: probeSelection.effectiveProbe,
			createdAt,
			diagnostics: Object.freeze([
				...diagnostics,
				...(sanitized.ok
					? ["no custom functions or aliases captured; using env-only"]
					: ["all captured definitions failed dry-run; degraded to env-only"]),
			]),
		});
	}
}
