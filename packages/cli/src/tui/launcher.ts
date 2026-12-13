import { execFile, spawn } from "node:child_process";
import fsSync from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
	ensureStorageDirs,
	resolveInstallLayout,
	resolveStandaloneInstallation,
	resolveStoragePaths,
	selfInvocationEnv,
} from "@codelia/storage";
import {
	resolveCliPackageRoot,
	resolveLoadedCliPackageRoot,
} from "../package-root";
import {
	type LaunchUpdateSession,
	NOOP_LAUNCH_UPDATE_SESSION,
} from "../update/launch";
import { UPDATE_REEXEC_ENV } from "../update/launcher-entry";
import {
	assertNoSshInPrefixArgs,
	buildTuiLaunchContext as buildLaunchContextWithResolver,
	buildTuiArgs,
	insertLauncherArgs,
	type RuntimeLaunch,
	resolveBundledRuntimeLaunch as resolveBundledRuntimeLaunchWithResolver,
	splitArgs,
	splitTuiCommandArgs,
	TUI_LAUNCH_CONTEXT_FLAG,
	type TuiLaunchContext,
} from "./launch-args";
import type { RemoteLaunch } from "./remote-options";

export {
	buildTuiArgs,
	type RuntimeLaunch,
	splitTuiCommandArgs,
	TUI_LAUNCH_CONTEXT_FLAG,
	type TuiLaunchContext,
};

const resolveTuiBinaryName = (platform: NodeJS.Platform): string =>
	platform === "win32" ? "codelia-tui.exe" : "codelia-tui";

const TUI_PACKAGE_BY_TARGET: Record<string, string> = {
	"darwin-arm64": "@codelia/tui-darwin-arm64",
	"darwin-x64": "@codelia/tui-darwin-x64",
	"linux-arm64": "@codelia/tui-linux-arm64",
	"linux-x64": "@codelia/tui-linux-x64",
	"win32-x64": "@codelia/tui-win32-x64",
};

type PackageJsonResolver = (packageName: string) => string | null;

const describeError = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const isExecutable = (candidate: string): boolean => {
	try {
		fsSync.accessSync(candidate, fsSync.constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

const initStorage = async (): Promise<void> => {
	try {
		const paths = resolveStoragePaths();
		await ensureStorageDirs(paths);
	} catch (error) {
		console.warn(
			`Failed to initialize storage directories: ${describeError(error)}`,
		);
	}
};

const resolveRuntimeRequireBase = (): string => {
	const cliPackageRoot = resolveCliPackageRoot();
	if (cliPackageRoot) {
		return path.resolve(cliPackageRoot, "package.json");
	}
	return path.resolve(process.cwd(), "package.json");
};

const runtimeRequire = () => createRequire(resolveRuntimeRequireBase());

const resolveBundledRuntimeEntry = (): string | null => {
	try {
		return runtimeRequire().resolve("@codelia/runtime");
	} catch {
		return null;
	}
};

const resolveInstalledPackageJson: PackageJsonResolver = (
	packageName: string,
): string | null => {
	try {
		return runtimeRequire().resolve(`${packageName}/package.json`);
	} catch {
		return null;
	}
};

export const resolvePlatformTuiPackageName = (
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string | null => TUI_PACKAGE_BY_TARGET[`${platform}-${arch}`] ?? null;

export const resolveOptionalTuiBinaryPath = (
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
	resolvePackageJson: PackageJsonResolver = resolveInstalledPackageJson,
): string | null => {
	const packageName = resolvePlatformTuiPackageName(platform, arch);
	if (!packageName) {
		return null;
	}
	const packageJsonPath = resolvePackageJson(packageName);
	if (!packageJsonPath) {
		return null;
	}
	return path.resolve(
		path.dirname(packageJsonPath),
		"bin",
		resolveTuiBinaryName(platform),
	);
};

export const resolveBundledRuntimeLaunch = (
	env: NodeJS.ProcessEnv,
	resolveRuntimeEntry: () => string | null = resolveBundledRuntimeEntry,
): RuntimeLaunch | undefined =>
	resolveBundledRuntimeLaunchWithResolver(env, resolveRuntimeEntry);

export const buildTuiLaunchContext = (
	options: Omit<
		Parameters<typeof buildLaunchContextWithResolver>[0],
		"resolveRuntimeEntry"
	> & {
		resolveRuntimeEntry?: () => string | null;
	},
): TuiLaunchContext =>
	buildLaunchContextWithResolver({
		...options,
		resolveRuntimeEntry:
			options.resolveRuntimeEntry ?? resolveBundledRuntimeEntry,
	});

type ResolveTuiCommandOptions = {
	arch?: string;
	cliPackageRoot?: string | null;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	isExecutableCandidate?: (candidate: string) => boolean;
	platform?: NodeJS.Platform;
	resolveOptionalTuiBinary?: (
		platform: NodeJS.Platform,
		arch: string,
	) => string | null;
};

export const resolveTuiCommand = (
	options: ResolveTuiCommandOptions = {},
): string => {
	const platform = options.platform ?? process.platform;
	const tuiBinaryName = resolveTuiBinaryName(platform);
	if (resolveInstallLayout() === "standalone") {
		const { versionRoot } = resolveStandaloneInstallation();
		return path.join(versionRoot, "libexec", tuiBinaryName);
	}
	const env = options.env ?? process.env;
	if (env.CODELIA_TUI_CMD) {
		return env.CODELIA_TUI_CMD;
	}
	const arch = options.arch ?? process.arch;
	const resolveOptionalBinary =
		options.resolveOptionalTuiBinary ?? resolveOptionalTuiBinaryPath;
	const isExecutableCandidate = options.isExecutableCandidate ?? isExecutable;
	const cwd = options.cwd ?? process.cwd();
	const cliPackageRoot =
		options.cliPackageRoot === undefined
			? resolveCliPackageRoot()
			: options.cliPackageRoot;
	const seen = new Set<string>();
	const optionalTuiBinary = resolveOptionalBinary(platform, arch);
	const localCandidates = [
		...(cliPackageRoot
			? [
					path.resolve(cliPackageRoot, "dist/bin", tuiBinaryName),
					path.resolve(
						cliPackageRoot,
						"../../crates/tui/target/release",
						tuiBinaryName,
					),
					path.resolve(
						cliPackageRoot,
						"../../crates/tui/target/debug",
						tuiBinaryName,
					),
				]
			: []),
		path.resolve(cwd, "target/release", tuiBinaryName),
		path.resolve(cwd, "target/debug", tuiBinaryName),
		path.resolve(cwd, "crates/tui/target/release", tuiBinaryName),
		path.resolve(cwd, "crates/tui/target/debug", tuiBinaryName),
	];
	const candidates = [
		...localCandidates,
		...(optionalTuiBinary ? [optionalTuiBinary] : []),
	];

	for (const candidate of candidates) {
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		if (isExecutableCandidate(candidate)) {
			return candidate;
		}
	}

	return tuiBinaryName;
};

const verifyRemoteTuiSupport = async ({
	tuiCmd,
	wrapperArgs,
	tuiArgs,
	cwd,
	env,
	signal,
}: {
	tuiCmd: string;
	wrapperArgs: readonly string[];
	tuiArgs: readonly string[];
	cwd?: string;
	env: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}): Promise<void> => {
	// Legacy binaries ignore unknown flags. Verify support before handing
	// them an invocation that would otherwise launch a local runtime.
	const { stdout } = await promisify(execFile)(
		tuiCmd,
		[...wrapperArgs, ...insertLauncherArgs(["--help"], [], tuiArgs)],
		{
			cwd,
			env,
			signal,
			timeout: wrapperArgs.length ? 60_000 : 3_000,
			maxBuffer: 64 * 1024,
		},
	);
	if (!/^\s+--ssh <host>/m.test(stdout)) {
		throw new Error(
			"The selected TUI does not support SSH. Upgrade the TUI and try again.",
		);
	}
};

export type TuiRunOptions = {
	cwd?: string;
	signal?: AbortSignal;
	startupNotices?: readonly string[];
	remote?: RemoteLaunch;
};

export const runTui = async (
	args: string[],
	update: LaunchUpdateSession = NOOP_LAUNCH_UPDATE_SESSION,
	cliPackageRoot?: string | null,
	{ cwd, signal, startupNotices, remote }: TuiRunOptions = {},
): Promise<number> => {
	const standalone = resolveInstallLayout() === "standalone";
	const tuiCommand = resolveTuiCommand({
		cliPackageRoot:
			cliPackageRoot === undefined && !standalone
				? resolveLoadedCliPackageRoot()
				: cliPackageRoot,
	});
	// Explicit relative command paths are relative to the caller's checkout.
	const tuiCmd =
		cwd && tuiCommand !== path.basename(tuiCommand)
			? path.resolve(tuiCommand)
			: tuiCommand;
	const { wrapperArgs, tuiArgs } = splitTuiCommandArgs(
		tuiCmd,
		standalone ? [] : splitArgs(process.env.CODELIA_TUI_ARGS ?? ""),
	);
	const context = buildTuiLaunchContext({
		env: process.env,
		update,
		launcherEntry: process.argv[1],
		startupNotices,
		remote,
		envOrigin: remote
			? "headless"
			: process.stdin.isTTY
				? "terminal"
				: "headless",
	});
	const tuiEnv =
		standalone || process.versions.bun
			? selfInvocationEnv(process.env)
			: { ...process.env };
	// CODELIA_TUI_CMD/_ARGS apply only to this launcher invocation; strip them so
	// child shells inside Codelia do not inherit a dev TUI override.
	delete tuiEnv.CODELIA_TUI_CMD;
	delete tuiEnv.CODELIA_TUI_ARGS;
	if (standalone) {
		delete tuiEnv.CODELIA_RUNTIME_CMD;
		delete tuiEnv.CODELIA_RUNTIME_ARGS;
	}
	// The re-exec marker is for this launcher only; nested launches make their own decision.
	delete tuiEnv[UPDATE_REEXEC_ENV];
	const abortSignal = (): "SIGINT" | "SIGTERM" | "SIGHUP" => {
		const reason = signal?.reason;
		return reason === "SIGINT" || reason === "SIGHUP" ? reason : "SIGTERM";
	};
	try {
		if (signal?.aborted) return 128 + constants.signals[abortSignal()];
		assertNoSshInPrefixArgs(tuiArgs);
		if (remote) {
			await verifyRemoteTuiSupport({
				tuiCmd,
				wrapperArgs,
				tuiArgs,
				cwd,
				env: tuiEnv,
				signal,
			});
			if (signal?.aborted) return 128 + constants.signals[abortSignal()];
		}
		void initStorage();
		const child = spawn(
			tuiCmd,
			[...wrapperArgs, ...buildTuiArgs(context, args, tuiArgs)],
			{
				stdio: "inherit",
				env: tuiEnv,
				cwd,
			},
		);
		const abort = () => child.kill(abortSignal());
		const dispose = () => update.dispose();
		process.once("exit", dispose);
		signal?.addEventListener("abort", abort, { once: true });
		child.once("spawn", () => {
			void update.startBackground().catch((error: unknown) => {
				console.warn(`Failed to check for updates: ${describeError(error)}`);
			});
		});
		try {
			return await new Promise<number>((resolve, reject) => {
				child.once("error", reject);
				child.once("close", (code, childSignal) => {
					const endedBy = signal?.aborted ? abortSignal() : childSignal;
					resolve(endedBy ? 128 + constants.signals[endedBy] : (code ?? 0));
				});
			});
		} finally {
			signal?.removeEventListener("abort", abort);
			process.off("exit", dispose);
		}
	} catch (error) {
		if (signal?.aborted) return 128 + constants.signals[abortSignal()];
		const code =
			typeof error === "object" && error !== null && "code" in error
				? String((error as { code?: string }).code ?? "")
				: "";
		const expectedPackage = resolvePlatformTuiPackageName();
		console.error(`Failed to launch TUI (${tuiCmd}): ${describeError(error)}`);
		if (code === "EACCES") {
			console.error(
				"Permission denied while launching TUI. Verify execute permission and PATH entries.",
			);
		} else if (code === "ENOENT") {
			console.error(
				standalone
					? "TUI binary not found. Reinstall the standalone archive."
					: expectedPackage
						? `TUI binary not found. Ensure \`${expectedPackage}\` is installed, or run \`bun run build\` (or \`bun run tui:build\`) and retry.`
						: "TUI binary not found. Run `bun run build` (or `bun run tui:build`) and retry.",
			);
		}
		if (!standalone)
			console.error(
				"Set CODELIA_TUI_CMD/CODELIA_TUI_ARGS to use a custom TUI command.",
			);
		return 1;
	} finally {
		update.dispose();
	}
};
