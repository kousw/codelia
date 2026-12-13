#!/usr/bin/env node

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fsSync from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tuiPlatforms } from "./tui-platforms.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const cliPackageDir = path.join(rootDir, "packages", "cli");
const cliEntry = path.join(cliPackageDir, "src", "index.ts");
const emptyBunfigPath = path.join(
	rootDir,
	"packages",
	"storage",
	"bunfig.empty.toml",
);
const tuiManifestPath = path.join(rootDir, "crates", "tui", "Cargo.toml");
const bunCommand = typeof Bun !== "undefined" ? process.execPath : "bun";

const resolveBinaryName = (base, platform = process.platform) =>
	platform === "win32" ? `${base}.exe` : base;

const resolveCargoTargetDir = (repoRoot, crateName, env = process.env) => {
	const override = env.CARGO_TARGET_DIR?.trim();
	return override
		? path.resolve(repoRoot, override)
		: path.join(repoRoot, "crates", crateName, "target");
};

export const resolveDebugTuiBinaryPath = (
	repoRoot = rootDir,
	platform = process.platform,
	env = process.env,
) =>
	path.join(
		resolveCargoTargetDir(repoRoot, "tui", env),
		"debug",
		resolveBinaryName("codelia-tui", platform),
	);

// Mirrors selfInvocationEnv() in packages/storage/src/install-layout.ts because
// this standalone script cannot import TypeScript workspace sources under Node.
export const stripBunEnv = (env = process.env, platform = process.platform) => {
	const cleaned = { ...env };
	for (const key of Object.keys(cleaned)) {
		if ((platform === "win32" ? key.toUpperCase() : key).startsWith("BUN_")) {
			delete cleaned[key];
		}
	}
	return cleaned;
};

export const resolveCliDevVersionMeta = (repoRoot = rootDir) => {
	const pkg = JSON.parse(
		fsSync.readFileSync(
			path.join(repoRoot, "packages", "cli", "package.json"),
			"utf8",
		),
	);
	const version =
		typeof pkg.version === "string" && pkg.version.trim().length > 0
			? pkg.version.trim()
			: "0.0.0";
	let build = "src";
	try {
		const sha = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], {
			cwd: repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (sha) {
			const dirty =
				execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
					cwd: repoRoot,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}).trim().length > 0;
			build = dirty ? `${sha}-dirty-src` : `${sha}-src`;
		}
	} catch {
		// Git metadata is optional in source trees without .git.
	}
	return { version, build };
};

export const collectMissingNativeCompanionWarnings = ({
	repoRoot = rootDir,
	platform = process.platform,
	arch = process.arch,
	existsSync = fsSync.existsSync,
} = {}) => {
	// Match the runtime resolvers (helper-binary.ts / mxc-launcher.ts), which
	// always look under crates/*/target/release regardless of CARGO_TARGET_DIR.
	const warnings = [];
	const helperName = resolveBinaryName("codelia-helper", platform);
	const helperPath = path.join(
		repoRoot,
		"crates",
		"helper",
		"target",
		"release",
		helperName,
	);
	if (!existsSync(helperPath)) {
		warnings.push(
			`[cli:dev] Note: ${path.relative(repoRoot, helperPath)} is not built yet. Run 'bun run helper:build' for sandboxed helper features.`,
		);
	}
	const target = tuiPlatforms.get(`${platform}-${arch}`);
	if (target?.includesMxc) {
		const mxcPath = path.join(
			repoRoot,
			"crates",
			"mxc-launcher",
			"target",
			"release",
			"codelia-mxc-launcher",
		);
		if (!existsSync(mxcPath)) {
			warnings.push(
				`[cli:dev] Note: ${path.relative(repoRoot, mxcPath)} is not built yet. Run 'bun run mxc:build' for MXC sandbox support.`,
			);
		}
	}
	return warnings;
};

export const buildCliDevInvocation = ({
	cliArgs = [],
	env = process.env,
	repoRoot = rootDir,
	platform = process.platform,
	bunExecutable = bunCommand,
	versionMeta = resolveCliDevVersionMeta(repoRoot),
} = {}) => {
	const emptyConfig = path.join(
		repoRoot,
		"packages",
		"storage",
		"bunfig.empty.toml",
	);
	const entry = path.join(repoRoot, "packages", "cli", "src", "index.ts");
	const debugTui = resolveDebugTuiBinaryPath(repoRoot, platform, env);
	const childEnv = stripBunEnv(env, platform);
	if (!childEnv.CODELIA_TUI_CMD) {
		childEnv.CODELIA_TUI_CMD = debugTui;
	}
	const args = [
		"--no-env-file",
		`--config=${emptyConfig}`,
		"--define",
		`__CODELIA_CLI_VERSION__=${JSON.stringify(versionMeta.version)}`,
		"--define",
		`__CODELIA_CLI_BUILD__=${JSON.stringify(versionMeta.build)}`,
		entry,
		...cliArgs,
	];
	return {
		command: bunExecutable,
		args,
		env: childEnv,
		debugTui,
	};
};

const buildDebugTui = () => {
	const result = spawnSync(
		"cargo",
		["build", "--locked", "--manifest-path", tuiManifestPath],
		{
			cwd: rootDir,
			stdio: "inherit",
		},
	);
	if (result.error) throw result.error;
	return result.status ?? 1;
};

const main = async () => {
	if (!fsSync.existsSync(emptyBunfigPath)) {
		console.error(`[cli:dev] Missing required config file: ${emptyBunfigPath}`);
		process.exitCode = 1;
		return;
	}
	if (!fsSync.existsSync(cliEntry)) {
		console.error(`[cli:dev] Missing CLI entrypoint: ${cliEntry}`);
		process.exitCode = 1;
		return;
	}

	if (!process.env.CODELIA_TUI_CMD) {
		const buildStatus = buildDebugTui();
		if (buildStatus !== 0) {
			process.exitCode = buildStatus;
			return;
		}
	}

	for (const warning of collectMissingNativeCompanionWarnings()) {
		console.error(warning);
	}

	const invocation = buildCliDevInvocation({
		cliArgs: process.argv.slice(2),
	});

	const child = spawn(invocation.command, invocation.args, {
		cwd: process.cwd(),
		env: invocation.env,
		stdio: "inherit",
	});

	const ignoreSigint = () => {};
	const forwardSignal = (signal) => {
		if (child.exitCode === null && child.signalCode === null) {
			try {
				child.kill(signal);
			} catch {
				// Child may have exited before signal forwarding completed.
			}
		}
	};
	const forwardedSignals =
		process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];
	process.on("SIGINT", ignoreSigint);
	for (const sig of forwardedSignals) {
		process.on(sig, forwardSignal);
	}
	try {
		const exitCode = await new Promise((resolve, reject) => {
			child.once("error", reject);
			child.once("close", (code, signal) => {
				if (typeof code === "number") {
					resolve(code);
					return;
				}
				const sigNum = signal ? constants.signals[signal] : undefined;
				resolve(typeof sigNum === "number" ? 128 + sigNum : 1);
			});
		});
		process.exitCode = exitCode;
	} finally {
		process.off("SIGINT", ignoreSigint);
		for (const sig of forwardedSignals) {
			process.off(sig, forwardSignal);
		}
	}
};

const isMain = () => {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return pathToFileURL(fsSync.realpathSync(entry)).href === import.meta.url;
	} catch {
		return pathToFileURL(path.resolve(entry)).href === import.meta.url;
	}
};

if (isMain()) {
	await main();
}
