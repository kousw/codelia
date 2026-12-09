import { createHash } from "node:crypto";
import type { ShellEnvConfig, ShellEnvInheritMode } from "@codelia/config";
import { containsCredentialMaterial } from "../review-privacy";

export const MAX_CONFINED_ENV_BYTES = 60 * 1024;

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOCALE_VALUE_PATTERN = /^[A-Za-z0-9_.@-]+$/;
const UTF8_LOCALE_PATTERN = /(?:utf-?8)$/i;

/**
 * Shell startup, command-resolution, interpreter-option, and dynamic-loader
 * injection hooks that must never be inherited or re-enabled via config.
 */
export const SCRUBBED_INJECTION_ENV_KEYS: ReadonlySet<string> = new Set([
	"BASH_ENV",
	"ENV",
	"SHELLOPTS",
	"BASHOPTS",
	"PS4",
	"PROMPT_COMMAND",
	"CDPATH",
	"GLOBIGNORE",
	"FPATH",
	"ZDOTDIR",
	"IFS",
	"NODE_OPTIONS",
	"PYTHONSTARTUP",
	"PERL5OPT",
	"RUBYOPT",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"DYLD_FRAMEWORK_PATH",
]);

/** Environment keys controlled exclusively by sandbox launch fields/invariants. */
export const MANAGED_SANDBOX_ENV_KEYS: ReadonlySet<string> = new Set([
	"PATH",
	"HOME",
	"TMPDIR",
	"TMPPREFIX",
	"XDG_CACHE_HOME",
	"GIT_OPTIONAL_LOCKS",
]);

/** Host IPC sockets and OS session endpoints excluded from confined launches. */
export const HOST_IPC_ENV_KEYS: ReadonlySet<string> = new Set([
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"GPG_AGENT_INFO",
	"DBUS_SESSION_BUS_ADDRESS",
	"XDG_RUNTIME_DIR",
]);

/** Shell-internal or per-invocation volatile keys excluded from confined inherit and probes. */
export const VOLATILE_SHELL_ENV_KEYS: ReadonlySet<string> = new Set([
	"SHLVL",
	"PWD",
	"OLDPWD",
	"_",
	"PS1",
	"PS2",
	"PS3",
	"RANDOM",
	"SECONDS",
	"LINENO",
]);

/** Keys set by the probe harness itself that must never overwrite `launchEnv`. */
export const PROBE_SYNTHETIC_ENV_KEYS: ReadonlySet<string> = new Set([
	"TMPDIR",
	"TMPPREFIX",
	"XDG_CACHE_HOME",
	"HOME",
	"GIT_OPTIONAL_LOCKS",
	"CODELIA_SHELL_SNAPSHOT",
	"TERM",
	...VOLATILE_SHELL_ENV_KEYS,
]);

/** Terminal presentation keys excluded from saved-rule authority digest (not delivery digest). */
const VOLATILE_AUTHORITY_ENV_KEYS: ReadonlySet<string> = new Set([
	...VOLATILE_SHELL_ENV_KEYS,
	"TERM",
	"COLORTERM",
	"COLUMNS",
	"LINES",
	"TERM_SESSION_ID",
	"WINDOWID",
	"TMPDIR",
	"TMPPREFIX",
	"XDG_CACHE_HOME",
]);

/** Minimal OS/locale essentials preserved in `shell.env.inherit = "core"`. */
const CORE_ENV_KEYS: ReadonlySet<string> = new Set([
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"COLORTERM",
	"NO_COLOR",
	"TZ",
	"LANG",
	"CI",
]);

const SENSITIVE_ENV_NAME_PATTERN =
	/(?:^|_)(?:API_KEY|KEY|SECRET|TOKEN|PAT|PASSWORD|PASSPHRASE|PASSWD|CREDENTIALS?|PRIVATE_KEY|COOKIE|AUTH|AUTHORIZATION|SESSION|DSN)(?:_|$)/i;

export const isValidEnvKey = (key: string): boolean =>
	ENV_KEY_PATTERN.test(key);

export const isDisallowedInjectionEnvKey = (key: string): boolean =>
	SCRUBBED_INJECTION_ENV_KEYS.has(key) ||
	key.startsWith("BASH_FUNC_") ||
	key.startsWith("LD_") ||
	key.startsWith("DYLD_");

export const defaultUtf8Locale = (
	platform: NodeJS.Platform = process.platform,
): string => (platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8");

export const isValidUtf8Locale = (value: string | undefined): boolean => {
	if (!value) return false;
	const trimmed = value.trim();
	return (
		trimmed.length > 0 &&
		LOCALE_VALUE_PATTERN.test(trimmed) &&
		UTF8_LOCALE_PATTERN.test(trimmed)
	);
};

/**
 * Preserve a valid UTF-8 locale while ensuring non-UTF-8 `LC_ALL` / `LC_CTYPE`
 * overrides cannot silently force ASCII behavior over a UTF-8 `LANG`.
 */
export const normalizeUtf8Locale = (
	env: Record<string, string>,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> => {
	const result: Record<string, string> = { ...env };
	const fallback = defaultUtf8Locale(platform);
	const lcAll = result.LC_ALL;
	const lcCtype = result.LC_CTYPE;
	const lang = result.LANG;

	if (lcAll !== undefined) {
		if (isValidUtf8Locale(lcAll)) {
			if (!isValidUtf8Locale(lang)) result.LANG = lcAll.trim();
		} else {
			delete result.LC_ALL;
		}
	}

	if (lcCtype !== undefined && !isValidUtf8Locale(lcCtype)) {
		delete result.LC_CTYPE;
	}

	if (isValidUtf8Locale(result.LANG)) {
		result.LANG = result.LANG.trim();
	} else if (isValidUtf8Locale(result.LC_CTYPE)) {
		result.LANG = result.LC_CTYPE.trim();
	} else {
		result.LANG = fallback;
	}

	return result;
};

export type ShellEnvPolicy = Readonly<{
	inherit?: ShellEnvInheritMode;
	allow?: readonly string[];
	deny?: readonly string[];
	set?: Readonly<Record<string, string>>;
}>;

export type ResolvedLaunchEnvironment = Readonly<{
	/** Filtered environment excluding managed fields (PATH/HOME/TMPDIR/XDG_CACHE_HOME/GIT_OPTIONAL_LOCKS). */
	env: Readonly<Record<string, string>>;
	/** Optional PATH override from `shell.env.set.PATH` (applied when building `binPaths`). */
	pathOverride?: string;
	/** Deterministic SHA-256 digest covering execution-affecting env entries (for saved-rule authority). */
	digest: string;
	/** Exact SHA-256 digest of all delivered env entries (for collision-free launch store lookup). */
	deliveryDigest: string;
	/** True if entries were trimmed to fit within `MAX_CONFINED_ENV_BYTES`. */
	truncated: boolean;
}>;

const isCoreEnvKey = (key: string): boolean =>
	CORE_ENV_KEYS.has(key) || key.startsWith("LC_");

const isSensitiveFilteredEntry = (key: string, value: string): boolean =>
	SENSITIVE_ENV_NAME_PATTERN.test(key) || containsCredentialMaterial(value);

const envEntryBytes = (key: string, value: string): number =>
	Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8") + 2;

const capEnvironmentBytes = (
	env: Record<string, string>,
	maxBytes: number,
): { env: Record<string, string>; truncated: boolean } => {
	const priorityKeys = ["LANG", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME"];
	const orderedKeys = [
		...priorityKeys.filter((key) => key in env),
		...Object.keys(env)
			.filter((key) => !priorityKeys.includes(key))
			.sort(),
	];
	const capped: Record<string, string> = {};
	let total = 0;
	let truncated = false;
	for (const key of orderedKeys) {
		const value = env[key];
		if (value === undefined) continue;
		const size = envEntryBytes(key, value);
		if (total + size > maxBytes) {
			truncated = true;
			continue;
		}
		capped[key] = value;
		total += size;
	}
	return { env: capped, truncated };
};

export const computeEnvAuthorityDigest = (
	env: Readonly<Record<string, string>>,
): string => {
	const entries = Object.entries(env)
		.filter(([key]) => !VOLATILE_AUTHORITY_ENV_KEYS.has(key))
		.sort(([left], [right]) => left.localeCompare(right));
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
};

export const computeEnvDeliveryDigest = (
	env: Readonly<Record<string, string>>,
): string => {
	const entries = Object.entries(env).sort(([left], [right]) =>
		left.localeCompare(right),
	);
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
};

const resolveBasePolicy = (policy?: ShellEnvConfig | ShellEnvPolicy) => ({
	inherit: policy?.inherit ?? "filtered",
	allow: new Set(policy?.allow ?? []),
	deny: new Set(policy?.deny ?? []),
	set: policy?.set ?? {},
});

/**
 * Resolve the environment for a confined sandbox launch.
 * Never re-enables injection hooks or managed sandbox variables, and filters
 * secrets (by key name and value material), host IPC sockets, and `CODELIA_*`
 * in the default `"filtered"` mode.
 */
export const resolveConfinedEnvironment = (
	sourceEnv: NodeJS.ProcessEnv = process.env,
	policy?: ShellEnvConfig | ShellEnvPolicy,
	options: { platform?: NodeJS.Platform; maxBytes?: number } = {},
): ResolvedLaunchEnvironment => {
	const { inherit, allow, deny, set } = resolveBasePolicy(policy);
	const raw: Record<string, string> = {};

	for (const [key, value] of Object.entries(sourceEnv)) {
		if (value === undefined || value.includes("\0")) continue;
		if (!isValidEnvKey(key)) continue;
		if (isDisallowedInjectionEnvKey(key) || MANAGED_SANDBOX_ENV_KEYS.has(key))
			continue;
		if (VOLATILE_SHELL_ENV_KEYS.has(key)) continue;
		if (HOST_IPC_ENV_KEYS.has(key)) continue;

		const explicitlyAllowed = allow.has(key);
		if (key.startsWith("CODELIA_") && !explicitlyAllowed) continue;

		if (inherit === "core") {
			if (!isCoreEnvKey(key) && !explicitlyAllowed) continue;
		} else if (inherit === "filtered") {
			if (!explicitlyAllowed && isSensitiveFilteredEntry(key, value)) continue;
		}
		raw[key] = value;
	}

	let pathOverride: string | undefined;
	for (const [key, value] of Object.entries(set)) {
		if (typeof value !== "string" || value.includes("\0")) continue;
		if (key === "PATH") {
			if (!deny.has("PATH")) pathOverride = value;
			continue;
		}
		if (!isValidEnvKey(key)) continue;
		if (isDisallowedInjectionEnvKey(key) || MANAGED_SANDBOX_ENV_KEYS.has(key))
			continue;
		raw[key] = value;
	}

	for (const key of deny) delete raw[key];

	const normalized = normalizeUtf8Locale(raw, options.platform);
	for (const key of Object.keys(normalized)) {
		if (
			!isValidEnvKey(key) ||
			isDisallowedInjectionEnvKey(key) ||
			MANAGED_SANDBOX_ENV_KEYS.has(key)
		) {
			delete normalized[key];
		}
	}

	const { env, truncated } = capEnvironmentBytes(
		normalized,
		options.maxBytes ?? MAX_CONFINED_ENV_BYTES,
	);
	const frozen = Object.freeze(env);
	return Object.freeze({
		env: frozen,
		...(pathOverride !== undefined ? { pathOverride } : {}),
		digest: computeEnvAuthorityDigest(frozen),
		deliveryDigest: computeEnvDeliveryDigest(frozen),
		truncated,
	});
};

/**
 * Resolve the environment for a full-access / unsandboxed login-user launch.
 * Preserves inherited user credentials and `CODELIA_*` vars while scrubbing
 * shell/interpreter/loader injection hooks and normalizing UTF-8 locale.
 */
export const resolveFullAccessEnvironment = (
	sourceEnv: NodeJS.ProcessEnv = process.env,
	policy?: ShellEnvConfig | ShellEnvPolicy,
	options: { platform?: NodeJS.Platform } = {},
): ResolvedLaunchEnvironment => {
	const { deny, set } = resolveBasePolicy(policy);
	const raw: Record<string, string> = {};

	for (const [key, value] of Object.entries(sourceEnv)) {
		if (value === undefined || value.includes("\0")) continue;
		if (isDisallowedInjectionEnvKey(key)) continue;
		if (key === "PATH" || key === "HOME" || key === "TMPDIR") continue;
		raw[key] = value;
	}

	let pathOverride: string | undefined;
	for (const [key, value] of Object.entries(set)) {
		if (typeof value !== "string" || value.includes("\0")) continue;
		if (key === "PATH") {
			if (!deny.has("PATH")) pathOverride = value;
			continue;
		}
		if (!isValidEnvKey(key) || isDisallowedInjectionEnvKey(key)) continue;
		raw[key] = value;
	}

	for (const key of deny) delete raw[key];

	const normalized = normalizeUtf8Locale(raw, options.platform);
	const frozen = Object.freeze(normalized);
	return Object.freeze({
		env: frozen,
		...(pathOverride !== undefined ? { pathOverride } : {}),
		digest: computeEnvAuthorityDigest(frozen),
		deliveryDigest: computeEnvDeliveryDigest(frozen),
		truncated: false,
	});
};
