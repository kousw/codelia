import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
	parseSandboxMode,
	type RuntimeOptions,
	readStartupEnvelopeFromStream,
	startRuntime,
} from "@codelia/runtime/sdk";

const USAGE =
	"usage: codelia runtime stdio [--startup-from-stdin] [--cwd <path>] [--sandbox-mode <readonly|workspace-write|full-access>]";

export const parseRuntimeStdioArgs = (args: readonly string[]) => {
	let startupFromStdin = false;
	const options: RuntimeOptions = {};
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--startup-from-stdin" && !startupFromStdin) {
			startupFromStdin = true;
			continue;
		}
		const separator = arg.indexOf("=");
		const flag = separator < 0 ? arg : arg.slice(0, separator);
		if (
			flag !== "--cwd" &&
			flag !== "--sandbox-mode" &&
			flag !== "--internal-env-origin"
		) {
			throw new Error(USAGE);
		}
		const value = separator < 0 ? args[++index] : arg.slice(separator + 1);
		if (!value || (separator < 0 && value.startsWith("--"))) {
			throw new Error(`${flag} requires a value`);
		}
		if (flag === "--cwd") {
			if (options.workingDir !== undefined) throw new Error("Duplicate --cwd");
			options.workingDir = value;
		} else if (flag === "--sandbox-mode") {
			if (options.sandboxMode !== undefined)
				throw new Error("Duplicate --sandbox-mode");
			const mode = parseSandboxMode(value);
			if (!mode) throw new Error("Invalid --sandbox-mode");
			options.sandboxMode = mode;
		} else {
			if (options.shellSnapshotEnvOrigin !== undefined)
				throw new Error("Duplicate --internal-env-origin");
			if (value !== "terminal" && value !== "headless")
				throw new Error("Invalid --internal-env-origin");
			options.shellSnapshotEnvOrigin = value;
		}
	}
	if (
		startupFromStdin &&
		(options.workingDir !== undefined ||
			options.sandboxMode !== undefined ||
			options.shellSnapshotEnvOrigin !== undefined)
	) {
		throw new Error(
			"--startup-from-stdin cannot be combined with --cwd, --sandbox-mode, or --internal-env-origin",
		);
	}
	return { startupFromStdin, options };
};

export async function runRuntimeCommand(args: string[]): Promise<number> {
	const [subcommand, ...flags] = args;
	if (
		subcommand === "--help" ||
		subcommand === "-h" ||
		(subcommand === "stdio" &&
			flags.length === 1 &&
			["--help", "-h"].includes(flags[0]))
	) {
		console.log(USAGE);
		return 0;
	}
	if (subcommand !== "stdio") throw new Error(USAGE);

	const { startupFromStdin, options } = parseRuntimeStdioArgs(flags);
	try {
		if (startupFromStdin) {
			const envelope = await readStartupEnvelopeFromStream(process.stdin);
			const cwd = envelope.cwd;
			if (cwd.startsWith("~") && cwd !== "~" && !cwd.startsWith("~/")) {
				throw new Error(
					"Use ~ or ~/path for the remote home directory; ~user is unsupported.",
				);
			}
			options.workingDir = cwd.startsWith("~") ? homedir() + cwd.slice(1) : cwd;
			options.sandboxMode = envelope.sandbox_mode;
		}
		if (options.workingDir !== undefined) {
			try {
				const workingDir = await realpath(options.workingDir);
				if (!(await stat(workingDir)).isDirectory()) throw new Error();
				process.chdir(workingDir);
				options.workingDir = workingDir;
			} catch {
				throw new Error(
					"Runtime working directory must be an accessible directory",
				);
			}
		}
		if (options.sandboxMode !== undefined) options.sandboxModeSource = "cli";
		// CODELIA_TUI_CMD/_ARGS are launcher-only overrides; never leak them into
		// runtime stdio processes or shells spawned by the agent.
		delete process.env.CODELIA_TUI_CMD;
		delete process.env.CODELIA_TUI_ARGS;
		await startRuntime(options);
	} catch (error) {
		// Exit even if the peer is still waiting with the startup stream open.
		if (startupFromStdin) process.stdin.destroy();
		throw error;
	}
	return 0;
}
