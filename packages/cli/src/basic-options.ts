export const TOP_LEVEL_HELP_TEXT = [
	"usage: codelia [options] [-- <tui-options>]",
	"",
	"Top-level options:",
	"  -h, --help       Show this help",
	"  -V, -v, --version  Show codelia version",
	"  -p, --prompt [text]  Run one headless prompt (or read stdin) and exit",
	"  -w, --worktree [name]  Launch the TUI in a managed Git worktree",
	"  --ssh <host>[:<path>]  Connect the TUI to a runtime over SSH",
	"  --ssh-remote-cmd <cmd>  Override the remote runtime command",
	"  --detach  Create a worktree with a detached HEAD",
	"  --base <ref>  Create a worktree from this Git ref (default: HEAD)",
	"",
	"Headless prompt (-p/--prompt) options:",
	"  --output-format <text|json|stream-json>  Output format (default: text)",
	"  --model <[provider/]name>  Override model for the session",
	"  --reasoning <low|medium|high|xhigh>  Override reasoning level for the session",
	"  --cwd <path>     Run runtime in the specified working directory",
	"  -r, --resume <session_id>  Resume an existing session",
	"  --max-turns <n>  Limit agent model steps for the run",
	"  --max-budget-usd <usd>  Stop the run if observed cost reaches this USD cap",
	"  --json-schema <json|@file>  Require and validate JSON output against a schema",
	"  --approval-policy <deny|approve-once>  Non-interactive approval policy (default: deny)",
	"  --sandbox-mode <readonly|workspace-write|full-access>",
	"  Note: -w/--worktree and --ssh are TUI-only and cannot be combined with -p/--prompt.",
	"",
	"Commands:",
	"  acp [--cwd <path>] [--sandbox-mode <mode>]  Run an ACP (Agent Client Protocol) stdio server",
	"  auth authorize-keychain  Restore access to saved credentials after a macOS Keychain timeout or denial",
	"  mcp ...          Manage MCP servers and auth",
	"  runtime stdio [--startup-from-stdin] [--cwd <path>] [--sandbox-mode <mode>]",
	"  session ...      List, pin, archive, or clean up session run logs",
	"  update [--check] Check for a newer release and install it",
	"  worktree list | remove [<name|path>] [--force] | prune",
	"",
	"Runtime options:",
	"  --sandbox-mode <readonly|workspace-write|full-access>",
	"",
	"TUI options (passed through):",
	"  -r, --resume [session_id]",
	"  --debug[=true|false]",
	"  --diagnostics[=true|false]",
	"  --initial-message <text>",
	"  --initial-user-message <text>",
	"  --tui-mode <auto|inline|alternate>",
	"  --color-scheme <dark|light>",
	"  --image-protocol <halfblocks|kitty>",
	"  --debug-perf[=true|false]",
	"  --sandbox-mode <readonly|workspace-write|full-access>",
	"",
	"In the TUI, use /auto-approve [status|off] to configure Auto approve.",
].join("\n");

const isHelpFlag = (value: string): boolean =>
	value === "-h" || value === "--help" || value === "help";

const isVersionFlag = (value: string): boolean =>
	value === "-V" ||
	value === "-v" ||
	value === "--version" ||
	value === "version";

export const TUI_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"--initial-message",
	"--initial-user-message",
	"--tui-mode",
	"--color-scheme",
	"--image-protocol",
	"--sandbox-mode",
	"--ssh",
	"--ssh-remote-cmd",
]);

const findPromptFlag = (args: readonly string[]): number => {
	for (let i = 0; i < args.length; i += 1) {
		const current = args[i];
		if (current === "--") break;
		if (
			TUI_VALUE_FLAGS.has(current) ||
			current === "--internal-launch-context"
		) {
			i++;
			continue;
		}
		if (
			current === "-p" ||
			current === "--prompt" ||
			current.startsWith("--prompt=")
		)
			return i;
	}
	return -1;
};

export type TopLevelAction =
	| "help"
	| "version"
	| "acp"
	| "auth"
	| "mcp"
	| "runtime"
	| "session"
	| "update"
	| "worktree"
	| "prompt"
	| "tui";

export const resolveTopLevelAction = (args: string[]): TopLevelAction => {
	if (args[0] === "acp") return "acp";
	if (args[0] === "auth") return "auth";
	if (args[0] === "runtime") return "runtime";
	if (args[0] === "session") return "session";
	if (args[0] === "update") return "update";
	if (args[0] === "worktree") return "worktree";
	if (args[0] === "mcp") {
		return "mcp";
	}
	if (args.length === 1 && isHelpFlag(args[0])) {
		return "help";
	}
	if (args.length === 1 && isVersionFlag(args[0])) {
		return "version";
	}
	if (findPromptFlag(args) !== -1) {
		return "prompt";
	}
	return "tui";
};

export const resolvePromptText = (args: string[]): string | undefined => {
	const index = findPromptFlag(args);
	if (index === -1) return undefined;
	const flag = args[index];
	return flag.startsWith("--prompt=")
		? flag.slice("--prompt=".length)
		: args[index + 1] || undefined;
};

export const resolvePromptOptionValue = (
	args: string[],
	optionName: string,
): string | undefined => {
	for (let i = 0; i < args.length; i += 1) {
		const current = args[i];
		if (current === optionName) {
			return args[i + 1];
		}
		if (current.startsWith(`${optionName}=`)) {
			return current.slice(`${optionName}=`.length);
		}
	}
	return undefined;
};

const resolveRuntimeMode = (
	args: string[],
	flag: string,
	values: string,
): string | undefined => {
	for (let i = 0; i < args.length; i += 1) {
		const current = args[i];
		if (current === "--") {
			break;
		}
		if (current === "-p" || current === "--prompt") {
			i++;
			continue;
		}
		const value =
			current === flag
				? (args[i + 1] ?? "").trim()
				: current.startsWith(`${flag}=`)
					? current.slice(flag.length + 1).trim()
					: undefined;
		if (value === undefined) continue;
		if (!value) throw new Error(`${flag} requires a value (${values})`);
		if (!values.split("|").includes(value))
			throw new Error(`Invalid ${flag} (expected ${values})`);
		return value;
	}
	return undefined;
};

export const resolvePromptModeSandbox = (args: string[]) =>
	resolveRuntimeMode(
		args,
		"--sandbox-mode",
		"readonly|workspace-write|full-access",
	);

export const hasHarborShellApprovalFlag = (args: string[]): boolean => {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--") break;
		if (["-p", "--prompt", "--sandbox-mode"].includes(arg)) {
			index++;
			continue;
		}
		if (arg === "--harbor-shell-approval") return true;
	}
	return false;
};

export const validatePromptText = (value: string | undefined): string => {
	const text = value?.trim() ?? "";
	if (text.length === 0) {
		throw new Error("Prompt is required after -p/--prompt");
	}
	return text;
};
