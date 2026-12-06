import { lstatSync, realpathSync, statSync } from "node:fs";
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
