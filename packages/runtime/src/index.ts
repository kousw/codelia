import { startRuntime } from "./runtime";

const readCwdArg = (args: readonly string[]): string | undefined => {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--") break;
		if (arg === "--cwd") {
			const next = args[index + 1];
			if (!next || next.startsWith("--")) {
				throw new Error("--cwd requires a value");
			}
			return next;
		}
		if (arg.startsWith("--cwd=")) {
			const value = arg.slice("--cwd=".length);
			if (!value) throw new Error("--cwd requires a value");
			return value;
		}
	}
	return undefined;
};

const workingDir = readCwdArg(process.argv.slice(2));

void startRuntime(workingDir ? { workingDir } : {}).catch((error) => {
	console.error(`runtime startup failed: ${String(error)}`);
	process.exitCode = 1;
});
