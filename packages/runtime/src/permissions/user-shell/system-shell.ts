import {
	accessSync,
	constants,
	lstatSync,
	readlinkSync,
	type Stats,
	statSync,
} from "node:fs";
import path, { posix } from "node:path";
import type {
	DetectedShellKind,
	ResolvedSystemShell,
	SupportedShellDialect,
} from "./types";

type ShellEntries = {
	stat: (
		name: string,
	) =>
		| Pick<Stats, "uid" | "mode" | "isDirectory" | "isFile" | "isSymbolicLink">
		| undefined;
	readLink: (name: string) => string;
	canExecute: (name: string) => void;
};
type ShellEntry = NonNullable<ReturnType<ShellEntries["stat"]>>;

const hostEntries: ShellEntries = {
	stat: (name) => lstatSync(name, { throwIfNoEntry: false }),
	readLink: readlinkSync,
	canExecute: (name) => accessSync(name, constants.X_OK),
};

const DIALECT_CANDIDATES: Record<
	SupportedShellDialect,
	{ conventional: readonly string[]; nix: string; nixStore: RegExp }
> = {
	bash: {
		conventional: ["/bin/bash", "/usr/bin/bash"],
		nix: "/run/current-system/sw/bin/bash",
		nixStore: /^\/nix\/store\/[^/]+\/bin\/bash$/u,
	},
	zsh: {
		conventional: ["/bin/zsh", "/usr/bin/zsh"],
		nix: "/run/current-system/sw/bin/zsh",
		nixStore: /^\/nix\/store\/[^/]+\/bin\/zsh$/u,
	},
	posix: {
		conventional: ["/bin/sh", "/usr/bin/sh"],
		nix: "/run/current-system/sw/bin/sh",
		nixStore: /^\/nix\/store\/[^/]+\/bin\/(?:sh|dash|bash)$/u,
	},
};

const trustedDirectory = (name: string, entry: ShellEntry): boolean =>
	entry.uid === 0 &&
	entry.isDirectory() &&
	((entry.mode & 0o022) === 0 ||
		(name === "/nix/store" && (entry.mode & 0o1000) !== 0));

const resolveTrustedPath = (
	candidate: string,
	entries: ShellEntries,
): string | undefined => {
	let current = "/";
	let components = candidate.split("/").filter(Boolean);
	let links = 0;
	while (components.length) {
		const component = components[0];
		components = components.slice(1);
		const name = posix.join(current, component);
		const entry = entries.stat(name);
		if (entry?.uid !== 0) return undefined;
		if (entry.isSymbolicLink()) {
			if (++links > 40) return undefined;
			const destination = entries.readLink(name);
			if (posix.isAbsolute(destination)) current = "/";
			components = [...destination.split("/").filter(Boolean), ...components];
			continue;
		}
		if (!components.length) {
			if (!entry.isFile() || (entry.mode & 0o022) !== 0) return undefined;
			entries.canExecute(name);
			return name;
		}
		if (!trustedDirectory(name, entry)) return undefined;
		current = name;
	}
	return undefined;
};

const safeFileIdentity = (target: string): string | undefined => {
	try {
		const info = statSync(target, { bigint: true, throwIfNoEntry: false });
		if (!info?.isFile()) return undefined;
		return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.uid}:${info.mode}`;
	} catch {
		return undefined;
	}
};

/**
 * `zsh -f` still evaluates `/etc/zshenv` (or `/etc/zsh/zshenv` on Debian/Ubuntu).
 * Record its file identity so changes invalidate cached epochs and bindings.
 */
export const resolveZshSystemEnvIdentity = (
	platform: NodeJS.Platform = process.platform,
): string | undefined => {
	const candidates =
		platform === "darwin"
			? ["/etc/zshenv"]
			: ["/etc/zshenv", "/etc/zsh/zshenv"];
	const parts: string[] = [];
	for (const candidate of candidates) {
		const id = safeFileIdentity(candidate);
		parts.push(`${candidate}=${id ?? "absent"}`);
	}
	return parts.join("|");
};

export const currentSystemConfigIdentity = (
	dialect: SupportedShellDialect,
	platform: NodeJS.Platform = process.platform,
): string | undefined =>
	dialect === "zsh" ? resolveZshSystemEnvIdentity(platform) : undefined;

export const detectUserShellDialect = (
	shellPath?: string,
): DetectedShellKind => {
	const base = path.basename((shellPath ?? "").trim()).toLowerCase();
	if (base === "zsh") return "zsh";
	if (base === "bash") return "bash";
	if (
		base === "sh" ||
		base === "dash" ||
		base === "ash" ||
		base === "ksh" ||
		base === "mksh"
	) {
		return "posix";
	}
	return "non-posix";
};

export const resolveSystemShell = (
	dialect: SupportedShellDialect,
	platform: NodeJS.Platform = process.platform,
	entries: ShellEntries = hostEntries,
): ResolvedSystemShell | undefined => {
	if (platform === "win32") return undefined;
	const root = entries.stat("/");
	if (!root || !trustedDirectory("/", root)) return undefined;
	const spec = DIALECT_CANDIDATES[dialect];
	const candidates =
		platform === "linux" ? [spec.nix, ...spec.conventional] : spec.conventional;
	for (const candidate of candidates) {
		try {
			const selected = resolveTrustedPath(candidate, entries);
			if (
				selected &&
				(candidate === spec.nix
					? spec.nixStore.test(selected)
					: spec.conventional.includes(selected) || dialect === "posix")
			) {
				const identity =
					safeFileIdentity(selected) ?? `verified:${dialect}:${selected}`;
				return Object.freeze({
					dialect,
					executable: selected,
					identity,
					...(dialect === "zsh"
						? { systemConfigIdentity: resolveZshSystemEnvIdentity(platform) }
						: {}),
				});
			}
		} catch {
			// Try the next fixed system candidate.
		}
	}
	return undefined;
};

/**
 * Resolve the verified system shell for execution, falling back from the user's
 * preferred dialect (or non-POSIX shell) to bash -> zsh -> posix sh.
 */
export const resolveFallbackSystemShell = (
	preferred: DetectedShellKind,
	platform: NodeJS.Platform = process.platform,
	entries: ShellEntries = hostEntries,
): ResolvedSystemShell | undefined => {
	const order: SupportedShellDialect[] =
		preferred === "zsh"
			? ["zsh", "bash", "posix"]
			: preferred === "posix"
				? ["posix", "bash", "zsh"]
				: ["bash", "zsh", "posix"];
	for (const dialect of order) {
		const resolved = resolveSystemShell(dialect, platform, entries);
		if (resolved) return resolved;
	}
	return undefined;
};

/** Clean, rc-less argv flags for invoking a verified system shell with `-c`. */
export const cleanShellOptions = (
	dialect: SupportedShellDialect,
): readonly string[] => {
	switch (dialect) {
		case "zsh":
			return Object.freeze(["-f", "-c"]);
		case "bash":
			return Object.freeze(["--noprofile", "--norc", "-c"]);
		case "posix":
			return Object.freeze(["-c"]);
	}
};
