import path from "node:path";
import type { SelfInvocation } from "@codelia/shared-types";
import {
	bunIsolationArgs,
	resolveInstallLayout,
	resolveStandaloneInstallation,
} from "@codelia/storage";
import { TUI_VALUE_FLAGS } from "../basic-options";
import {
	type LaunchUpdateSession,
	NOOP_LAUNCH_UPDATE_SESSION,
} from "../update/launch";
import { CLI_BUILD, CLI_VERSION } from "../version";
import type { RemoteLaunch } from "./remote-options";
import type { StartupConfirmationId } from "./startup-confirmations";

export type RuntimeLaunch = { command: string; args: string[] };

/** Private launcher -> TUI handoff; never read from the environment. */
export const TUI_LAUNCH_CONTEXT_FLAG = "--internal-launch-context";

const MAX_STARTUP_NOTICES = 8;
const MAX_STARTUP_NOTICE_CHARS = 300;

export type TuiLaunchEnvOrigin = "terminal" | "headless";

export type TuiLaunchContext = {
	cli_version?: string;
	cli_build?: string;
	runtime?: RuntimeLaunch;
	remote?: RemoteLaunch;
	env_origin?: TuiLaunchEnvOrigin;
	update_notice_file?: string;
	update_control?: { node: string; runtime_args?: string[]; entry?: string };
	startup_confirmations?: readonly StartupConfirmationId[];
	startup_notices?: readonly string[];
};

export const splitArgs = (value: string): string[] =>
	value
		.split(/\s+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);

const CARGO_VALUE_GLOBAL_FLAGS = new Set([
	"-C",
	"-Z",
	"--color",
	"--config",
	"--manifest-path",
]);

const findCargoSubcommand = (args: readonly string[]): string | undefined => {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--") return undefined;
		if (i === 0 && arg.startsWith("+")) continue;
		if (CARGO_VALUE_GLOBAL_FLAGS.has(arg)) {
			i += 1;
			continue;
		}
		if (arg.startsWith("-")) continue;
		return arg;
	}
	return undefined;
};

export function splitTuiCommandArgs(
	command: string,
	args: string[],
): { wrapperArgs: string[]; tuiArgs: string[] } {
	const isCargo = /^cargo(?:\.exe)?$/i.test(path.basename(command));
	const subcommand = isCargo ? findCargoSubcommand(args) : undefined;
	const separator = isCargo && subcommand === "run" ? args.indexOf("--") : -1;
	// cargo run consumes its delimiter before passing the remaining args to TUI.
	return {
		wrapperArgs: args.slice(0, separator + 1),
		tuiArgs: args.slice(separator + 1),
	};
}

/**
 * Standalone launches use the archive runtime. npm and workspace launches allow developer overrides.
 */
export const resolveBundledRuntimeLaunch = (
	env: NodeJS.ProcessEnv,
	resolveRuntimeEntry: () => string | null,
): RuntimeLaunch | undefined => {
	const invocation = resolveBundledRuntimeInvocation(env, resolveRuntimeEntry);
	return invocation
		? { command: invocation.executable, args: [...invocation.argsPrefix] }
		: undefined;
};

const resolveBundledRuntimeInvocation = (
	env: NodeJS.ProcessEnv,
	resolveRuntimeEntry: () => string | null,
): SelfInvocation | undefined => {
	if (resolveInstallLayout() === "standalone") {
		return {
			executable: resolveStandaloneInstallation().executable,
			argsPrefix: ["runtime", "stdio"],
		};
	}
	if (env.CODELIA_RUNTIME_CMD || env.CODELIA_RUNTIME_ARGS) return undefined;
	const runtimeEntry = resolveRuntimeEntry();
	return runtimeEntry
		? {
				executable: process.execPath,
				argsPrefix: [...bunIsolationArgs(), runtimeEntry],
			}
		: undefined;
};

const normalizeStartupNotices = (
	notices?: readonly string[],
): string[] | undefined => {
	if (!notices?.length) return undefined;
	const cleaned = notices
		.map((line) => line.replace(/\p{Cc}/gu, " ").trim())
		.filter((line) => line.length > 0)
		.slice(0, MAX_STARTUP_NOTICES)
		.map((line) => line.slice(0, MAX_STARTUP_NOTICE_CHARS));
	return cleaned.length ? cleaned : undefined;
};

export const buildTuiLaunchContext = ({
	env,
	cliVersion = CLI_VERSION,
	cliBuild = CLI_BUILD,
	update = NOOP_LAUNCH_UPDATE_SESSION,
	launcherEntry,
	startupNotices,
	remote,
	envOrigin,
	resolveRuntimeEntry,
}: {
	env: NodeJS.ProcessEnv;
	cliVersion?: string;
	cliBuild?: string;
	update?: LaunchUpdateSession;
	launcherEntry?: string;
	startupNotices?: readonly string[];
	remote?: RemoteLaunch;
	envOrigin?: TuiLaunchEnvOrigin;
	resolveRuntimeEntry: () => string | null;
}): TuiLaunchContext => {
	const standalone = resolveInstallLayout() === "standalone";
	const runtime = remote
		? undefined
		: resolveBundledRuntimeLaunch(env, resolveRuntimeEntry);
	const version = cliVersion.trim();
	const build = cliBuild?.trim();
	const notices = normalizeStartupNotices(startupNotices);
	const standaloneExecutable = standalone
		? (() => {
				try {
					return resolveStandaloneInstallation().executable;
				} catch {
					return undefined;
				}
			})()
		: undefined;
	const updateControlIsolationArgs = standalone ? [] : bunIsolationArgs();
	const updateControl = standalone
		? standaloneExecutable
			? { node: standaloneExecutable }
			: undefined
		: launcherEntry
			? {
					node: process.execPath,
					...(updateControlIsolationArgs.length > 0
						? { runtime_args: updateControlIsolationArgs }
						: {}),
					entry: path.resolve(launcherEntry),
				}
			: undefined;
	return {
		...(version ? { cli_version: version } : {}),
		...(build ? { cli_build: build } : {}),
		...(runtime ? { runtime } : {}),
		...(remote ? { remote } : {}),
		...(envOrigin ? { env_origin: envOrigin } : {}),
		...(update.noticeFile ? { update_notice_file: update.noticeFile } : {}),
		// Bind update controls to this launcher, not to PATH or the runtime.
		...(updateControl ? { update_control: updateControl } : {}),
		...(update.startupConfirmations?.length
			? { startup_confirmations: update.startupConfirmations }
			: {}),
		...(notices ? { startup_notices: notices } : {}),
	};
};

const isLaunchContextOption = (arg: string): boolean =>
	arg.startsWith(`${TUI_LAUNCH_CONTEXT_FLAG}=`);

const takesSeparateValue = (arg: string): boolean =>
	TUI_VALUE_FLAGS.has(arg) || arg === TUI_LAUNCH_CONTEXT_FLAG;

const formatRemoteTargetArg = (remote: RemoteLaunch): string => {
	const { host, cwd } = remote;
	const separator = host.lastIndexOf("@") + 1;
	const address = host.slice(separator);
	const target = address.includes(":")
		? `${host.slice(0, separator)}[${address}]`
		: host;
	return `${target}:${cwd}`;
};

const scanFlags = (
	args: readonly string[],
	{
		startIndex = 0,
		stopAtDoubleDash,
	}: { startIndex?: number; stopAtDoubleDash: boolean },
): {
	cleaned: string[];
	pendingValue: boolean;
	doubleDashIndex: number;
} => {
	const cleaned: string[] = [];
	let pendingValue = false;
	let afterDoubleDash = false;
	for (let i = startIndex; i < args.length; i += 1) {
		const arg = args[i];
		if (afterDoubleDash) {
			cleaned.push(arg);
			continue;
		}
		if (pendingValue) {
			cleaned.push(arg);
			pendingValue = false;
			continue;
		}
		if (arg === "--") {
			if (stopAtDoubleDash) {
				return { cleaned, pendingValue: false, doubleDashIndex: i };
			}
			cleaned.push(arg);
			afterDoubleDash = true;
			continue;
		}
		if (takesSeparateValue(arg)) {
			cleaned.push(arg);
			pendingValue = true;
			continue;
		}
		if (isLaunchContextOption(arg)) continue;
		cleaned.push(arg);
	}
	return { cleaned, pendingValue, doubleDashIndex: -1 };
};

/** Place launcher-owned flags before any argument separator. */
export const insertLauncherArgs = (
	launchArgs: string[],
	forwarded: readonly string[],
	prefixArgs: readonly string[],
): string[] => {
	const prefix = scanFlags(prefixArgs, { stopAtDoubleDash: true });
	if (prefix.doubleDashIndex !== -1) {
		return [
			...prefix.cleaned,
			...launchArgs,
			...prefixArgs.slice(prefix.doubleDashIndex),
			...forwarded,
		];
	}

	let startIndex = 0;
	if (prefix.pendingValue) {
		if (forwarded.length === 0) {
			// Keep the generated flags in flag positions even with a dangling value option.
			prefix.cleaned.splice(prefix.cleaned.length - 1, 0, ...launchArgs);
			return prefix.cleaned;
		}
		prefix.cleaned.push(forwarded[0]);
		startIndex = 1;
	}

	const tail = scanFlags(forwarded, { startIndex, stopAtDoubleDash: false });
	return [...prefix.cleaned, ...launchArgs, ...tail.cleaned];
};

export const assertNoSshInPrefixArgs = (
	prefixArgs: readonly string[],
): void => {
	for (let i = 0; i < prefixArgs.length; i += 1) {
		const arg = prefixArgs[i];
		if (arg === "--") continue;
		const separator = arg.indexOf("=");
		const flag = separator < 0 ? arg : arg.slice(0, separator);
		if (flag === "--ssh" || flag === "--ssh-remote-cmd") {
			throw new Error(
				`Pass ${flag} to codelia directly instead of CODELIA_TUI_ARGS.`,
			);
		}
		if (
			separator < 0 &&
			(takesSeparateValue(arg) || ["-p", "--prompt"].includes(arg))
		) {
			i += 1;
		}
	}
};

export const buildTuiArgs = (
	context: TuiLaunchContext,
	forwarded: readonly string[],
	prefixArgs: readonly string[] = [],
): string[] => {
	assertNoSshInPrefixArgs(prefixArgs);
	const launchArgs = [`${TUI_LAUNCH_CONTEXT_FLAG}=${JSON.stringify(context)}`];
	if (context.remote) {
		launchArgs.push(`--ssh=${formatRemoteTargetArg(context.remote)}`);
		if (context.remote.command !== undefined) {
			launchArgs.push(`--ssh-remote-cmd=${context.remote.command}`);
		}
	}
	return insertLauncherArgs(launchArgs, forwarded, prefixArgs);
};
