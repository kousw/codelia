import path from "node:path";
import type { ShellAnalysis, ShellOperation } from "./shell-analysis";

type CommandOperation = Pick<ShellOperation, "argv">;

const bareFile = (value: string): boolean => !!value && !value.startsWith("-");
const readCommands = new Set([
	"pwd",
	"true",
	"false",
	"uname",
	"whoami",
	"date",
]);
const systemName = (value: string): string =>
	value === `/usr/bin/${path.basename(value)}` ||
	value === `/bin/${path.basename(value)}`
		? path.basename(value)
		: value;

const builtinRead = ({ argv }: CommandOperation): boolean => {
	const [executable, ...args] = argv;
	if (executable === "set") return args.length === 1 && args[0] === "-e";
	// Classify only the parsed command shape. The authorizer separately binds
	// executable identity before using this result to skip confirmation.
	const name = systemName(executable);
	if (readCommands.has(name)) return args.length === 0;
	if (name === "wc" || name === "cat") {
		const files = name === "wc" && args[0] === "-l" ? args.slice(1) : args;
		return files.length > 0 && files.every(bareFile);
	}
	if (name === "ls")
		return args.every((arg) => /^-[1t]+$/u.test(arg) || bareFile(arg));
	if (name === "head" || name === "tail") {
		const count = /^-\d+$/u.test(args[0] ?? "")
			? 1
			: args[0] === "-n" && /^\d+$/u.test(args[1] ?? "")
				? 2
				: 0;
		return args.slice(count).every(bareFile);
	}
	if (name === "sed") {
		return (
			args.length >= 2 &&
			args[0] === "-n" &&
			/^[1-9]\d*(?:,[1-9]\d*)?p$/u.test(args[1]) &&
			args.slice(2).every(bareFile)
		);
	}
	if (name === "echo") return args.every(bareFile);
	if (name === "printf") {
		const [format, ...values] = args;
		return (
			!!format &&
			!format.startsWith("-") &&
			!format.replaceAll("%s", "").includes("%") &&
			values.every(bareFile)
		);
	}
	if (name === "rg" || name === "grep") {
		const pureFlags = new Set([
			"-n",
			"-i",
			"-F",
			"-l",
			...(name === "grep" ? ["-E", "-nE", "-En"] : []),
			"--line-number",
			"--ignore-case",
			"--fixed-strings",
			"--files-with-matches",
		]);
		if (name === "rg" && args.length === 1 && args[0] === "--version")
			return true;
		for (let index = 0; index < args.length; index++) {
			const arg = args[index];
			if (arg === "--") return index + 1 < args.length;
			if (name === "rg" && (arg === "-g" || arg === "--glob")) {
				if (!args[++index] || !bareFile(args[index])) return false;
				continue;
			}
			if (name === "rg" && ["--files", "--hidden"].includes(arg)) continue;
			if (!pureFlags.has(arg) && !bareFile(arg)) return false;
		}
		return args.length > 0;
	}
	return false;
};

// Read-only Git queries can run with only private scratch writable. Git's
// repository configuration remains subject to the ordinary launch approval.
const gitInspection = ({
	argv: [program, subcommand, ...args],
}: CommandOperation): boolean => {
	if (systemName(program) !== "git") return false;
	return (
		subcommand === "status" ||
		(subcommand === "log" &&
			args.every((arg) =>
				/^-\d+$|^--date=short$|^--format=[a-zA-Z0-9 %._-]+$/u.test(arg),
			)) ||
		(subcommand === "worktree" && args[0] === "list" && args.length === 1) ||
		(subcommand === "diff" &&
			!args.some((arg) => arg === "--output" || arg.startsWith("--output=")))
	);
};

const destructiveCommands = new Set([
	"rm",
	"rmdir",
	"dd",
	"shred",
	"truncate",
	"mkfs",
	"diskutil",
	"fdisk",
	"mv",
	"chmod",
	"chown",
	"kill",
	"killall",
	"pkill",
	"shutdown",
	"reboot",
]);
const networkCommands = new Set([
	"curl",
	"wget",
	"ssh",
	"scp",
	"sftp",
	"rsync",
	"nc",
	"netcat",
	"telnet",
	"kubectl",
	"terraform",
	"docker",
	"podman",
	"gh",
	"aws",
	"gcloud",
	"az",
]);
const indirectCommands = new Set([
	"sh",
	"bash",
	"zsh",
	"fish",
	"dash",
	"cmd",
	"pwsh",
	"powershell",
	"eval",
	"exec",
	"env",
	"command",
	"source",
	".",
	"builtin",
	"enable",
	"alias",
	"export",
	"unset",
	"trap",
	"read",
	"set",
	"printf",
	"find",
	"xargs",
	"sudo",
	"su",
	"doas",
	"nice",
	"nohup",
	"timeout",
	"time",
	"watch",
	"pushd",
	"popd",
	"awk",
	"sed",
	"perl",
	"ruby",
	"lua",
	"npx",
	"bunx",
	"osascript",
]);
const destructiveActions = new Set([
	"clean",
	"reset",
	"delete",
	"remove",
	"destroy",
	"uninstall",
	"prune",
]);
const externalActions = new Set([
	"push",
	"publish",
	"unpublish",
	"deploy",
	"release",
	"upload",
	"login",
]);

type ShellHumanReason =
	| "destructive"
	| "external_mutation"
	| "indirect_execution";

const destructiveHttpMethods = new Set(["delete", "purge", "drop"]);

function hasDestructiveEffect(operation: CommandOperation): boolean {
	if (builtinRead(operation)) return false;
	const [program, ...args] = operation.argv;
	const name = path.basename(program);
	if (destructiveCommands.has(name)) return true;
	const actionArgs = name === "cargo" && args[0] === "test" ? [] : args;
	const actionWords = [
		name,
		...actionArgs.filter(
			(arg) => !arg.startsWith("-") && !arg.includes("/") && !arg.includes("."),
		),
	].flatMap((word) => word.toLowerCase().split(/[.:_-]/u));
	if (actionWords.some((word) => destructiveActions.has(word))) return true;
	for (let i = 0; i < actionArgs.length; i += 1) {
		const arg = actionArgs[i];
		const lower = arg.toLowerCase();
		if (
			destructiveCommands.has(path.basename(arg)) ||
			lower === "--delete" ||
			lower.startsWith("--delete-") ||
			lower === "--purge" ||
			lower === "--force-delete"
		)
			return true;
		if (lower === "-x" || lower === "--request" || lower === "--method") {
			const method = actionArgs[i + 1]?.toLowerCase();
			if (method && destructiveHttpMethods.has(method)) return true;
		}
		const inlineMethod = /^(?:-x|--(?:request|method)=)([a-z]+)$/iu
			.exec(arg)?.[1]
			?.toLowerCase();
		if (inlineMethod && destructiveHttpMethods.has(inlineMethod)) return true;
	}
	return false;
}

export type InterpreterScriptTarget =
	| { kind: "none" }
	| { kind: "script"; operand: string }
	| { kind: "uninspectable" };

const pythonValueFlags = new Set(["-W", "-X"]);
const nodeValueFlags = new Set([
	"-C",
	"--conditions",
	"--env-file",
	"--env-file-if-exists",
	"--input-type",
	"--loader",
	"--experimental-loader",
	"--redirect-warnings",
	"--title",
]);
const bunSubcommands = new Set([
	"test",
	"build",
	"install",
	"i",
	"add",
	"remove",
	"rm",
	"update",
	"pm",
	"init",
	"upgrade",
	"link",
	"unlink",
	"outdated",
	"audit",
	"why",
]);

export function extractInterpreterScriptTarget(
	operation: CommandOperation,
): InterpreterScriptTarget {
	const [program, ...args] = operation.argv;
	const name = path.basename(program);
	if (name === "python" || name === "python3") {
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i];
			if (arg === "--") {
				const next = args[i + 1];
				return next ? { kind: "script", operand: next } : { kind: "none" };
			}
			if (arg === "-") return { kind: "uninspectable" };
			if (arg === "-m" || arg.startsWith("-m") || arg === "-c")
				return { kind: "uninspectable" };
			if (pythonValueFlags.has(arg)) {
				i += 1;
				continue;
			}
			if (arg.startsWith("-")) continue;
			return { kind: "script", operand: arg };
		}
		return { kind: "none" };
	}
	if (name === "node") {
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i];
			if (arg === "--") {
				const next = args[i + 1];
				return next ? { kind: "script", operand: next } : { kind: "none" };
			}
			if (arg === "-") return { kind: "uninspectable" };
			if (nodeValueFlags.has(arg)) {
				i += 1;
				continue;
			}
			if (arg.startsWith("-")) continue;
			return { kind: "script", operand: arg };
		}
		return { kind: "none" };
	}
	if (name === "deno") {
		if (args[0] !== "run") return { kind: "none" };
		for (let i = 1; i < args.length; i += 1) {
			const arg = args[i];
			if (arg === "--") {
				const next = args[i + 1];
				return next ? { kind: "script", operand: next } : { kind: "none" };
			}
			if (arg === "-") return { kind: "uninspectable" };
			if (arg.startsWith("-")) continue;
			if (/^https?:\/\//iu.test(arg)) return { kind: "uninspectable" };
			return { kind: "script", operand: arg };
		}
		return { kind: "none" };
	}
	if (name === "bun") {
		const start = args[0] === "run" ? 1 : 0;
		for (let i = start; i < args.length; i += 1) {
			const arg = args[i];
			if (arg === "--") {
				const next = args[i + 1];
				return next ? { kind: "script", operand: next } : { kind: "none" };
			}
			if (arg === "-") return { kind: "uninspectable" };
			if (arg.startsWith("-")) continue;
			if (start === 0 && bunSubcommands.has(arg)) return { kind: "none" };
			if (
				arg.includes("/") ||
				arg.includes("\\") ||
				/\.(?:[cm]?[jt]sx?)$/iu.test(arg)
			)
				return { kind: "script", operand: arg };
			return { kind: "none" };
		}
		return { kind: "none" };
	}
	return { kind: "none" };
}

function classifyOperation(
	operation: CommandOperation,
	indirect: boolean,
): ShellHumanReason | undefined {
	const [program, ...args] = operation.argv;
	const name = path.basename(program);
	if (builtinRead(operation)) return undefined;
	if (destructiveCommands.has(name)) return "destructive";
	if (networkCommands.has(name)) return "external_mutation";
	// Cargo has already selected the test subcommand in this form. Its remaining
	// words are operands, not operation names. Indirect execution is checked separately.
	const actionArgs = name === "cargo" && args[0] === "test" ? [] : args;
	// For other forms, retain the conservative scan for verbs after global flags.
	const actionWords = [
		name,
		...actionArgs.filter(
			(arg) => !arg.startsWith("-") && !arg.includes("/") && !arg.includes("."),
		),
	].flatMap((word) => word.toLowerCase().split(/[.:_-]/u));
	if (actionWords.some((word) => externalActions.has(word)))
		return "external_mutation";
	if (actionWords.some((word) => destructiveActions.has(word)))
		return "destructive";
	return indirect ? "indirect_execution" : undefined;
}

function isIndirectExecution(operation: CommandOperation): boolean {
	if (builtinRead(operation)) return false;
	const [program, ...args] = operation.argv;
	const name = path.basename(program);
	if (name === "cargo") {
		// Cargo accepts configuration overrides around subcommands. They can
		// select a runner or wrapper. After the separator, args are forwarded.
		for (const arg of args) {
			if (arg === "--") break;
			if (arg === "--config" || arg.startsWith("--config=")) return true;
		}
	}
	if (
		indirectCommands.has(name) ||
		(["npm", "pnpm", "yarn", "bun"].includes(name) &&
			args.some((arg) => ["exec", "x", "dlx", "create"].includes(arg))) ||
		(["python", "python3", "node", "bun", "deno"].includes(name) &&
			args.some((arg) =>
				/^(?:-[cepr].*|--(?:eval|print|require|import)(?:=|$))/u.test(arg),
			)) ||
		args.some((arg) =>
			/^(?:-c|-e|--eval|--exec|--execute|--pre|--shell|--config-env)(?:=|$)/u.test(
				arg,
			),
		)
	)
		return true;
	// The behavior of other modes of these read tools depends on option semantics.
	if (
		["rg", "grep", "sort"].includes(name) &&
		args.some((arg) =>
			/^(?:--pre|--pre-glob|--compress-program)(?:=|$)/u.test(arg),
		)
	)
		return true;
	// Git can load arbitrary command aliases; limit model review to known local subcommands.
	return (
		name === "git" &&
		!gitInspection(operation) &&
		!["status", "diff", "log", "show", "ls-files", "rev-parse"].includes(
			args[0],
		)
	);
}

/** A parsed, unregistered command may be reviewed for this launch inside its OS boundary.
 * Only these bounded operations can also be considered under login-user access.
 */
export function classifyShellOperations(
	analysis: Pick<ShellAnalysis, "opaque" | "compound"> & {
		operations: readonly CommandOperation[];
	},
) {
	const operations = analysis.operations.map((operation) => {
		const indirect = isIndirectExecution(operation);
		return {
			operation,
			reason: classifyOperation(operation, indirect),
			indirect,
		};
	});
	const reasons = new Set(operations.map(({ reason }) => reason));
	const indirectOperations = operations
		.filter(({ indirect }) => indirect)
		.map(({ operation }) => operation);
	const humanOnly = (
		["destructive", "external_mutation", "indirect_execution"] as const
	).find((reason) => reasons.has(reason));
	const localRead = !analysis.opaque && analysis.operations.every(builtinRead);
	const investigation =
		!analysis.opaque &&
		analysis.operations.every(
			(operation) => builtinRead(operation) || gitInspection(operation),
		);
	const hasDestructive = analysis.operations.some(hasDestructiveEffect);
	return {
		humanOnly,
		hasDestructive,
		indirectExecution: indirectOperations.length > 0,
		indirectOperations,
		localRead,
		investigation,
	};
}

const inlineShellNames = new Set(["sh", "bash", "zsh", "dash", "fish"]);

const splitEnvSplitString = (value: string): string[] => {
	const tokens: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let hasToken = false;
	for (let index = 0; index < value.length; index += 1) {
		const ch = value[index];
		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
			} else {
				current += ch;
			}
			continue;
		}
		if (inDouble) {
			if (ch === '"') {
				inDouble = false;
			} else if (ch === "\\" && index + 1 < value.length) {
				index += 1;
				current += value[index];
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			hasToken = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			hasToken = true;
			continue;
		}
		if (ch === "\\" && index + 1 < value.length) {
			index += 1;
			current += value[index];
			hasToken = true;
			continue;
		}
		if (/\s/u.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}
		current += ch;
		hasToken = true;
	}
	if (hasToken) tokens.push(current);
	return tokens;
};

const unwrapSingleWrapper = (argv: readonly string[]): string[] | undefined => {
	if (argv.length < 2) return undefined;
	const name = path.basename(argv[0]);
	let i = 1;
	switch (name) {
		case "nohup":
		case "noglob":
		case "builtin":
			if (argv[i] === "--") i += 1;
			return i < argv.length ? argv.slice(i) : undefined;
		case "exec":
			while (i < argv.length) {
				const arg = argv[i];
				if (arg === "--") {
					i += 1;
					break;
				}
				if (arg === "-a") {
					i += 2;
					continue;
				}
				if (/^-[cl]+$/u.test(arg)) {
					i += 1;
					continue;
				}
				break;
			}
			return i < argv.length ? argv.slice(i) : undefined;
		case "command":
			while (i < argv.length) {
				const arg = argv[i];
				if (arg === "--") {
					i += 1;
					break;
				}
				// `command -v` / `-V` only inspect command lookup and do not execute the operand.
				if (/^-[pvV]*[vV][pvV]*$/u.test(arg)) {
					return undefined;
				}
				if (arg === "-p") {
					i += 1;
					continue;
				}
				break;
			}
			return i < argv.length ? argv.slice(i) : undefined;
		case "time":
			while (i < argv.length) {
				const arg = argv[i];
				if (arg === "--") {
					i += 1;
					break;
				}
				if (
					arg === "-f" ||
					arg === "--format" ||
					arg === "-o" ||
					arg === "--output"
				) {
					i += 2;
					continue;
				}
				if (arg.startsWith("-")) {
					i += 1;
					continue;
				}
				break;
			}
			return i < argv.length ? argv.slice(i) : undefined;
		case "nice":
			while (i < argv.length) {
				const arg = argv[i];
				if (arg === "--") {
					i += 1;
					break;
				}
				if (arg === "-n" || arg === "--adjustment") {
					i += 2;
					continue;
				}
				if (arg.startsWith("-")) {
					i += 1;
					continue;
				}
				break;
			}
			return i < argv.length ? argv.slice(i) : undefined;
		case "env":
			while (i < argv.length) {
				const arg = argv[i];
				if (arg === "--") {
					i += 1;
					break;
				}
				if (arg === "-S" || arg === "--split-string") {
					const split =
						i + 1 < argv.length ? splitEnvSplitString(argv[i + 1]) : [];
					if (split.length > 0) {
						return ["env", ...split, ...argv.slice(i + 2)];
					}
					i += 2;
					continue;
				}
				if (arg.startsWith("--split-string=")) {
					const split = splitEnvSplitString(
						arg.slice("--split-string=".length),
					);
					if (split.length > 0) {
						return ["env", ...split, ...argv.slice(i + 1)];
					}
					i += 1;
					continue;
				}
				if (arg.startsWith("-S") && arg.length > 2) {
					const split = splitEnvSplitString(arg.slice(2));
					if (split.length > 0) {
						return ["env", ...split, ...argv.slice(i + 1)];
					}
					i += 1;
					continue;
				}
				if (
					arg === "-u" ||
					arg === "--unset" ||
					arg === "-C" ||
					arg === "--chdir"
				) {
					i += 2;
					continue;
				}
				if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(arg)) {
					i += 1;
					continue;
				}
				break;
			}
			return i < argv.length ? argv.slice(i) : undefined;
		case "timeout":
			while (i < argv.length) {
				const arg = argv[i];
				if (arg === "--") {
					i += 1;
					break;
				}
				if (
					arg === "-s" ||
					arg === "--signal" ||
					arg === "-k" ||
					arg === "--kill-after"
				) {
					i += 2;
					continue;
				}
				if (arg.startsWith("-")) {
					i += 1;
					continue;
				}
				break;
			}
			// Skip timeout duration operand.
			i += 1;
			return i < argv.length ? argv.slice(i) : undefined;
		case "stdbuf":
			while (i < argv.length) {
				const arg = argv[i];
				if (arg === "--") {
					i += 1;
					break;
				}
				if (
					arg === "-i" ||
					arg === "-o" ||
					arg === "-e" ||
					arg === "--input" ||
					arg === "--output" ||
					arg === "--error"
				) {
					i += 2;
					continue;
				}
				if (arg.startsWith("-")) {
					i += 1;
					continue;
				}
				break;
			}
			return i < argv.length ? argv.slice(i) : undefined;
		case "sudo":
		case "doas":
			while (i < argv.length) {
				const arg = argv[i];
				if (arg === "--") {
					i += 1;
					break;
				}
				if (
					arg === "-u" ||
					arg === "-g" ||
					arg === "-C" ||
					arg === "-D" ||
					arg === "-h" ||
					arg === "-p" ||
					arg === "-r" ||
					arg === "-R" ||
					arg === "-t" ||
					arg === "-T" ||
					arg === "-U"
				) {
					i += 2;
					continue;
				}
				if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(arg)) {
					i += 1;
					continue;
				}
				break;
			}
			return i < argv.length ? argv.slice(i) : undefined;
		default:
			return undefined;
	}
};

/**
 * Peel transparent command wrappers (e.g. `timeout`, `env`, `nice`, `nohup`,
 * `command`, `builtin`, `sudo`) so `permissions.deny` rules match wrapped commands.
 */
export function unwrapShellCommandForDeny(argv: readonly string[]): string[][] {
	const results: string[][] = [];
	let current = [...argv];
	for (let depth = 0; depth < 8 && current.length > 0; depth += 1) {
		results.push(current);
		const next = unwrapSingleWrapper(current);
		if (!next || next.length === 0) break;
		current = next;
	}
	return results;
}

/** Extract the inline `-c` script string from a direct shell invocation (e.g. `bash -c '...'`). */
export function extractInlineShellScript(
	argv: readonly string[],
): string | undefined {
	if (argv.length < 3 || !inlineShellNames.has(path.basename(argv[0])))
		return undefined;
	let sawC = false;
	for (let i = 1; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") {
			return sawC && i + 1 < argv.length ? argv[i + 1] : undefined;
		}
		if (
			arg === "-o" ||
			arg === "+o" ||
			arg === "-O" ||
			arg === "+O" ||
			arg === "--rcfile" ||
			arg === "--init-file"
		) {
			i += 1;
			continue;
		}
		if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/u.test(arg)) {
			sawC = true;
			continue;
		}
		if (arg.startsWith("-") || arg.startsWith("+")) {
			continue;
		}
		return sawC ? arg : undefined;
	}
	return undefined;
}

/** Check only literal forms whose behavior is known for a bound system executable. */
export function hasNonExecutingOperands({
	argv: [program, ...args],
}: CommandOperation): boolean {
	switch (path.basename(program)) {
		case "find": {
			if (!bareFile(args[0] ?? "")) return false;
			for (let index = 1; index < args.length; index++) {
				const word = args[index];
				if (["-print", "-print0", "-empty"].includes(word)) continue;
				if (
					!["-name", "-iname", "-path", "-type"].includes(word) ||
					args[++index] === undefined
				)
					return false;
			}
			return true;
		}
		case "rg":
			return (
				args[0] === "-e" && args.length >= 2 && args.slice(2).every(bareFile)
			);
		case "awk":
			return (
				/^\{\s*print\s+\$\d+(?:\s*,\s*\$\d+)*\s*\}$/u.test(args[0] ?? "") &&
				args.slice(1).every(bareFile)
			);
		default:
			return false;
	}
}
