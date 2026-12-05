import type {
	ShellMode,
	ShellSnapshotProbe,
	ShellSnapshotSource,
} from "@codelia/config";

export type SupportedShellDialect = "zsh" | "bash" | "posix";
export type DetectedShellKind = SupportedShellDialect | "non-posix";

export type SnapshotState = "full-snapshot" | "env-only" | "launch-env";

export type SnapshotFunctionEntry = Readonly<{
	name: string;
	definition: string;
	digest: string;
	/** Source file reported by the shell (e.g. zsh `$functions_source`), if available. */
	sourceFile?: string;
	/** True only when `sourceFile` was verified as user/root-owned and non-world-writable outside workspace write roots. */
	userOwned: boolean;
	/** Parsed full command argv tuples referenced inside the function body. */
	operations: readonly (readonly string[])[];
	/** Static command head words referenced in the function body. */
	staticCommands: readonly string[];
	/**
	 * True if the body is opaque to the analyzer, forwards positional/variable
	 * arguments (`$@`, `$*`, `$1`, `$var`), or invokes dynamic dispatch wrappers.
	 */
	hasDynamicDispatch: boolean;
}>;

export type SnapshotAliasEntry = Readonly<{
	name: string;
	value: string;
	/** Single-line literal-word expansion when the alias has no shell metacharacters. */
	simpleWords?: readonly string[];
	digest: string;
	/** Parsed full command argv tuples referenced inside the alias value. */
	operations: readonly (readonly string[])[];
	staticCommands: readonly string[];
	hasDynamicDispatch: boolean;
}>;

export type SnapshotManifest = Readonly<{
	dialect: SupportedShellDialect;
	definedFunctions: Readonly<Record<string, SnapshotFunctionEntry>>;
	definedAliases: Readonly<Record<string, SnapshotAliasEntry>>;
	droppedNames: readonly string[];
	droppedReasons: Readonly<Record<string, string>>;
}>;

export type ResolvedSystemShell = Readonly<{
	dialect: SupportedShellDialect;
	executable: string;
	identity: string;
	/** Identity of system-wide rc loaded even under `-f` (e.g. `/etc/zshenv` or `/etc/zsh/zshenv`). */
	systemConfigIdentity?: string;
}>;

export type EnvironmentEpoch = Readonly<{
	epochId: number;
	state: SnapshotState;
	mode: ShellMode;
	shell: ResolvedSystemShell;
	/** The user's original configured shell (e.g. `/bin/zsh`, `/opt/homebrew/bin/fish`). */
	sourceShell: string;
	sourceKind: DetectedShellKind;
	/** Raw captured environment before per-launch confined/full-access policy filtering. */
	env: Readonly<Record<string, string>>;
	pathEnv: string;
	/** Sanitized, dry-run validated shell restoration script (only set in `"full-snapshot"`). */
	restoreScript?: string;
	restoreDigest?: string;
	manifest: SnapshotManifest;
	probeMode: ShellSnapshotProbe | "inherit" | "none";
	createdAt: string;
	diagnostics: readonly string[];
}>;

export type ShellSnapshotOptions = Readonly<{
	mode?: ShellMode;
	source?: ShellSnapshotSource;
	probe?: ShellSnapshotProbe;
	timeoutMs?: number;
	workspaceRoot?: string;
	extraProtectedPaths?: readonly string[];
	userShell?: string;
	launchEnv?: NodeJS.ProcessEnv;
	/** Set when the launching terminal already populated a login/interactive env. */
	envOrigin?: "terminal" | "headless";
}>;

export type ShellSnapshotStatusSummary = Readonly<{
	epochId: number;
	mode: ShellMode;
	state: SnapshotState;
	dialect: SupportedShellDialect;
	executable: string;
	sourceShell: string;
	sourceKind: DetectedShellKind;
	probeMode: ShellSnapshotProbe | "inherit" | "none";
	functionCount: number;
	aliasCount: number;
	droppedCount: number;
	createdAt: string;
	diagnostics: readonly string[];
}>;
