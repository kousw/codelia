import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	lstatSync,
	realpathSync,
	statSync,
} from "node:fs";
import path from "node:path";
import {
	computeEnvDeliveryDigest,
	HOST_IPC_ENV_KEYS,
	isDisallowedInjectionEnvKey,
	isValidEnvKey,
	MANAGED_SANDBOX_ENV_KEYS,
	type ResolvedLaunchEnvironment,
} from "./env-filter";

export const MAX_ENV_DIR_CANDIDATES = 256;
export const MAX_EXTRA_READABLE_DIRS = 64;
const MAX_LAUNCH_ENV_STORE_ENTRIES = 512;

/**
 * Shell readonly variables that cause `set -e` POSIX `export` loaders to fail
 * when `/bin/sh` is backed by Bash.
 */
const SHELL_READONLY_ENV_KEYS: ReadonlySet<string> = new Set([
	"UID",
	"EUID",
	"PPID",
	"BASHOPTS",
	"SHELLOPTS",
	"BASH_VERSINFO",
	"GROUPS",
	"SHLVL",
]);

/**
 * Isolated OS boundary roots that env-derived directory discovery must never
 * cross in either direction (neither descendants nor ancestors).
 */
export const ISOLATED_BOUNDARY_ROOTS: readonly string[] = [
	"/",
	"/tmp",
	"/private/tmp",
	"/var/tmp",
	"/run",
	"/var/run",
	"/private/var/run",
	"/var/lib",
	"/nix/var",
	"/proc",
	"/dev",
	"/sys",
];

const NON_DIR_ENV_KEYS: ReadonlySet<string> = new Set([
	...HOST_IPC_ENV_KEYS,
	"TMPDIR",
	"TEMP",
	"TMP",
	"PWD",
	"OLDPWD",
]);

const within = (root: string, target: string): boolean =>
	root === "/" || root === target || target.startsWith(`${root}/`);

/**
 * True when `canonical` is `/` or overlaps any non-root isolated OS boundary
 * in either direction (ancestor or descendant).
 */
export const isOverlappingIsolatedBoundary = (canonical: string): boolean =>
	canonical === "/" ||
	ISOLATED_BOUNDARY_ROOTS.some(
		(boundary) =>
			boundary !== "/" &&
			(within(boundary, canonical) || within(canonical, boundary)),
	);

/**
 * Generically extract existing, readable, non-world-writable absolute
 * directories from resolved confined environment values (splitting on
 * `path.delimiter`), without hardcoding any language or tool variable names.
 */
export const extractReadableEnvDirectories = (
	env: Readonly<Record<string, string>>,
	options: {
		maxCandidates?: number;
		maxDirs?: number;
		uid?: bigint;
	} = {},
): readonly string[] => {
	const maxCandidates = options.maxCandidates ?? MAX_ENV_DIR_CANDIDATES;
	const maxDirs = options.maxDirs ?? MAX_EXTRA_READABLE_DIRS;
	const uid =
		options.uid ??
		(process.geteuid !== undefined ? BigInt(process.geteuid()) : undefined);
	const seenCandidates = new Set<string>();
	const discovered = new Set<string>();
	let scanned = 0;

	for (const [key, value] of Object.entries(env)) {
		if (NON_DIR_ENV_KEYS.has(key) || !value) continue;
		for (const rawSegment of value.split(path.delimiter)) {
			if (scanned >= maxCandidates) break;
			const segment = rawSegment.trim();
			if (
				!segment.startsWith("/") ||
				segment === "/" ||
				/[\p{Cc}]/u.test(segment) ||
				path.normalize(segment) !== segment ||
				seenCandidates.has(segment)
			) {
				continue;
			}
			seenCandidates.add(segment);
			scanned += 1;
			try {
				if (!lstatSync(segment, { throwIfNoEntry: false })) continue;
				const canonical = realpathSync(segment);
				if (/[\p{Cc}]/u.test(canonical)) continue;
				if (isOverlappingIsolatedBoundary(canonical)) continue;
				const info = statSync(canonical, {
					bigint: true,
					throwIfNoEntry: false,
				});
				if (!info?.isDirectory()) continue;
				if (uid !== undefined && info.uid !== uid && info.uid !== 0n) continue;
				if ((info.mode & 0o002n) !== 0n) continue;
				accessSync(canonical, constants.R_OK);
				discovered.add(canonical);
			} catch {
				// Ignore unreadable, broken, or transient path entries in env values.
			}
		}
		if (scanned >= maxCandidates) break;
	}

	const deduplicated: string[] = [];
	for (const dir of [...discovered].sort(
		(left, right) => left.length - right.length || left.localeCompare(right),
	)) {
		if (deduplicated.some((existing) => within(existing, dir))) continue;
		deduplicated.push(dir);
		if (deduplicated.length >= maxDirs) break;
	}
	return Object.freeze(deduplicated);
};

export type LaunchEnvBundle = Readonly<{
	env: Readonly<Record<string, string>>;
	extraReadableDirs: readonly string[];
	/** Exact digest covering all env entries + extraReadableDirs (key in store). */
	deliveryDigest: string;
}>;

const computeBundleDeliveryDigest = (
	env: Readonly<Record<string, string>>,
	extraReadableDirs: readonly string[],
): string => {
	const envDigest = computeEnvDeliveryDigest(env);
	if (extraReadableDirs.length === 0) return envDigest;
	return createHash("sha256")
		.update(JSON.stringify([envDigest, extraReadableDirs]))
		.digest("hex");
};

/**
 * Bounded process-local store mapping `deliveryDigest` -> immutable launch
 * bundle (`env` + `extraReadableDirs`). Keying by full delivery digest avoids
 * volatile-key collisions (e.g. different `TERM` values) while keeping both
 * raw env values and env-derived directories completely out of
 * `ApprovalRequest.input`, audit logs, and reviewer payloads.
 */
const launchEnvStore = new Map<string, LaunchEnvBundle>();

/**
 * Pure delivery-digest computation matching `registerLaunchEnvironment` without
 * mutating `launchEnvStore`. Used by side-effect-free concurrency preflight so
 * `ShellProtection` (and exact launch rule authority hashes) stay identical.
 */
export const computeLaunchEnvironmentId = (
	resolved: Pick<ResolvedLaunchEnvironment, "env"> & {
		extraReadableDirs?: readonly string[];
	},
): string =>
	computeBundleDeliveryDigest(resolved.env, resolved.extraReadableDirs ?? []);

export const registerLaunchEnvironment = (
	resolved: Pick<ResolvedLaunchEnvironment, "env"> & {
		extraReadableDirs?: readonly string[];
	},
): string => {
	const dirs = Object.freeze([...(resolved.extraReadableDirs ?? [])]);
	const env = Object.freeze({ ...resolved.env });
	const deliveryDigest = computeBundleDeliveryDigest(env, dirs);
	const existing = launchEnvStore.get(deliveryDigest);
	if (existing) {
		launchEnvStore.delete(deliveryDigest);
		launchEnvStore.set(deliveryDigest, existing);
		return deliveryDigest;
	}
	if (launchEnvStore.size >= MAX_LAUNCH_ENV_STORE_ENTRIES) {
		const oldest = launchEnvStore.keys().next().value;
		if (oldest !== undefined) launchEnvStore.delete(oldest);
	}
	launchEnvStore.set(
		deliveryDigest,
		Object.freeze({ env, extraReadableDirs: dirs, deliveryDigest }),
	);
	return deliveryDigest;
};

export const resolveRegisteredLaunchBundle = (
	deliveryDigest: string,
): LaunchEnvBundle => {
	const found = launchEnvStore.get(deliveryDigest);
	if (
		!found ||
		computeBundleDeliveryDigest(found.env, found.extraReadableDirs) !==
			deliveryDigest
	) {
		throw new Error("missing_launch_environment");
	}
	return found;
};

export const resolveRegisteredLaunchEnvironment = (
	deliveryDigest: string,
): Readonly<Record<string, string>> =>
	resolveRegisteredLaunchBundle(deliveryDigest).env;

export const clearRegisteredLaunchEnvironmentsForTests = (): void => {
	launchEnvStore.clear();
};

/**
 * Format a validated POSIX shell script exporting `PATH` and all filtered env
 * entries, skipping shell readonly variables (e.g. `UID`) and using single-quote
 * escaping safe for arbitrary UTF-8/multiline values.
 */
export const formatPosixEnvScript = (
	env: Readonly<Record<string, string>>,
	workloadPath?: string,
): string => {
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	const lines: string[] = [];
	if (workloadPath !== undefined) {
		lines.push(`export PATH=${quote(workloadPath)}`);
	}
	for (const [key, value] of Object.entries(env).sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		if (
			!isValidEnvKey(key) ||
			isDisallowedInjectionEnvKey(key) ||
			MANAGED_SANDBOX_ENV_KEYS.has(key) ||
			SHELL_READONLY_ENV_KEYS.has(key) ||
			value.includes("\0")
		) {
			continue;
		}
		lines.push(`export ${key}=${quote(value)}`);
	}
	return `${lines.join("\n")}\n`;
};
