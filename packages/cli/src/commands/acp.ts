import { realpath, stat } from "node:fs/promises";
import {
	type AcpServerOptions,
	parseSandboxMode,
	startAcpServer,
} from "@codelia/runtime/sdk";

const USAGE =
	"usage: codelia acp [--cwd <path>] [--sandbox-mode <readonly|workspace-write|full-access>]";

export const parseAcpCommandArgs = (
	args: readonly string[],
): {
	help: boolean;
	options: Pick<
		AcpServerOptions,
		"defaultCwd" | "sandboxMode" | "sandboxModeSource"
	>;
} => {
	const options: Pick<
		AcpServerOptions,
		"defaultCwd" | "sandboxMode" | "sandboxModeSource"
	> = {};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--help" || arg === "-h" || arg === "help") {
			return { help: true, options };
		}
		const separator = arg.indexOf("=");
		const flag = separator < 0 ? arg : arg.slice(0, separator);
		if (flag !== "--cwd" && flag !== "--sandbox-mode") {
			throw new Error(USAGE);
		}
		const value = separator < 0 ? args[++index] : arg.slice(separator + 1);
		if (!value || (separator < 0 && value.startsWith("--"))) {
			throw new Error(`${flag} requires a value`);
		}
		if (flag === "--cwd") {
			if (options.defaultCwd !== undefined) {
				throw new Error("Duplicate --cwd");
			}
			options.defaultCwd = value;
		} else {
			if (options.sandboxMode !== undefined) {
				throw new Error("Duplicate --sandbox-mode");
			}
			const mode = parseSandboxMode(value);
			if (!mode) {
				throw new Error(
					"Invalid --sandbox-mode (expected readonly|workspace-write|full-access)",
				);
			}
			options.sandboxMode = mode;
			options.sandboxModeSource = "cli";
		}
	}
	return { help: false, options };
};

export async function runAcpCommand(args: string[]): Promise<number> {
	const { help, options } = parseAcpCommandArgs(args);
	if (help) {
		console.log(USAGE);
		return 0;
	}
	if (options.defaultCwd !== undefined) {
		try {
			const resolved = await realpath(options.defaultCwd);
			if (!(await stat(resolved)).isDirectory()) throw new Error();
			options.defaultCwd = resolved;
		} catch {
			throw new Error("ACP working directory must be an accessible directory");
		}
	}
	await startAcpServer(options);
	return 0;
}
