import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { InstallLayout } from "@codelia/shared-types";

declare const __CODELIA_INSTALL_LAYOUT__: InstallLayout | undefined;

export const resolveInstallLayout = (): InstallLayout => {
	if (typeof __CODELIA_INSTALL_LAYOUT__ !== "undefined") {
		return __CODELIA_INSTALL_LAYOUT__;
	}
	const moduleDirectory =
		typeof __dirname === "string"
			? __dirname
			: path.dirname(fileURLToPath(import.meta.url));
	return moduleDirectory.split(path.sep).includes("node_modules")
		? "npm"
		: "workspace";
};

const realpath = realpathSync.native ?? realpathSync;

/** The version tree is bound to the running executable, including launches through a symlink. */
export const resolveStandaloneInstallation = (): {
	executable: string;
	versionRoot: string;
} => {
	try {
		const executable = realpath(process.execPath);
		const bin = path.dirname(executable);
		const versionRoot = path.dirname(bin);
		if (
			path.basename(bin) === "bin" &&
			statSync(executable).isFile() &&
			lstatSync(path.join(versionRoot, "libexec")).isDirectory()
		) {
			return { executable, versionRoot };
		}
	} catch {
		// The archive layout must be verified before it is used for launch or protection.
	}
	throw new Error(
		"Invalid standalone Codelia installation: expected bin/ and libexec/ in the version directory",
	);
};

/** Bun reads its environment before the spawned JS entrypoint can check it. */
export const selfInvocationEnv = (
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv => {
	const cleaned = { ...env };
	for (const name of Object.keys(cleaned)) {
		if (
			(process.platform === "win32" ? name.toUpperCase() : name).startsWith(
				"BUN_",
			)
		) {
			delete cleaned[name];
		}
	}
	return cleaned;
};

const isBunExecutable = (executable: string): boolean =>
	(executable === process.execPath && Boolean(process.versions.bun)) ||
	/^bun(?:\.exe)?$/i.test(path.basename(executable));

/**
 * Resolves the packaged empty Bun config file used to prevent Bun-spawned
 * Codelia processes from loading cwd `.env` or repository `bunfig.toml` preload hooks.
 */
export const resolveBunEmptyConfigPath = (packageRoot?: string): string => {
	const resolvedRoot =
		packageRoot ??
		(() => {
			const moduleDir =
				typeof __dirname === "string"
					? __dirname
					: path.dirname(fileURLToPath(import.meta.url));
			const dirName = path.basename(moduleDir);
			return dirName === "dist" || dirName === "src"
				? path.dirname(moduleDir)
				: moduleDir;
		})();
	const configPath = path.join(resolvedRoot, "bunfig.empty.toml");
	if (!existsSync(configPath)) {
		throw new Error(
			`Missing required Bun isolation config file: ${configPath}`,
		);
	}
	return configPath;
};

/**
 * CLI flags that keep non-standalone Bun child launches isolated from cwd `.env`
 * and repository `bunfig.toml` preload hooks. Returns `[]` for standalone binaries
 * and non-Bun runtimes such as Node.js.
 */
export const bunIsolationArgs = (
	executable: string = process.execPath,
	options?: { packageRoot?: string },
): string[] => {
	if (resolveInstallLayout() === "standalone") return [];
	if (!isBunExecutable(executable)) return [];
	return [
		"--no-env-file",
		`--config=${resolveBunEmptyConfigPath(options?.packageRoot)}`,
	];
};
