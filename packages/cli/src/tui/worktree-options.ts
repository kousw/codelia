import { TUI_VALUE_FLAGS } from "../basic-options";

export type WorktreeLaunchOptions = {
	name?: string;
	baseRef?: string;
	detach: boolean;
	resumeId?: string;
	resumePickerIndex?: number;
};

const optionalValue = (arg?: string): string | undefined =>
	arg?.startsWith("-") ? undefined : arg;

export function parseWorktreeLaunchArgs(args: readonly string[]): {
	forwardedArgs: string[];
	worktree?: WorktreeLaunchOptions;
} {
	const forwardedArgs: string[] = [];
	let requested = false;
	let prompt = false;
	let name: string | undefined;
	let baseRef: string | undefined;
	let detach = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			forwardedArgs.push(...args.slice(i));
			break;
		}
		if (arg === "-w" || arg === "--worktree" || arg.startsWith("--worktree=")) {
			if (requested) throw new Error("Specify --worktree only once.");
			requested = true;
			if (arg.startsWith("--worktree=")) {
				name = arg.slice("--worktree=".length);
				if (!name) throw new Error("--worktree= requires a name.");
			} else {
				name = optionalValue(args[i + 1]);
				if (name !== undefined) i++;
			}
			continue;
		}
		if (arg === "--detach") {
			detach = true;
			continue;
		}
		if (arg === "--base" || arg.startsWith("--base=")) {
			baseRef = arg === "--base" ? optionalValue(args[++i]) : arg.slice(7);
			if (!baseRef?.trim()) throw new Error("--base requires a Git ref.");
			continue;
		}
		forwardedArgs.push(arg);
		const takesPrompt = arg === "-p" || arg === "--prompt";
		prompt ||= takesPrompt || arg.startsWith("--prompt=");
		if ((takesPrompt || takesTuiValue(arg)) && i + 1 < args.length)
			forwardedArgs.push(args[++i]);
	}
	if (!requested && (detach || baseRef !== undefined))
		throw new Error("--detach and --base require -w/--worktree.");
	if (requested && prompt)
		throw new Error(
			"-w/--worktree requires the interactive TUI and cannot be used with -p/--prompt.",
		);
	return {
		forwardedArgs,
		...(requested
			? { worktree: { name, baseRef, detach, ...scanResume(forwardedArgs) } }
			: {}),
	};
}

const takesTuiValue = (arg: string) =>
	TUI_VALUE_FLAGS.has(arg) || arg === "--internal-launch-context";

// The launcher preserves `--` and the Rust TUI scans both sides for resume options.
function scanResume(
	args: string[],
): Pick<WorktreeLaunchOptions, "resumeId" | "resumePickerIndex"> {
	let resumeId: string | undefined;
	let resumePickerIndex: number | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (takesTuiValue(arg)) {
			i++;
			continue;
		}
		if (arg === "-r" || arg === "--resume") {
			resumePickerIndex = i;
			resumeId = optionalValue(args[i + 1]);
			if (resumeId !== undefined) i++;
		} else if (arg.startsWith("--resume=")) {
			resumePickerIndex = i;
			resumeId = arg.slice("--resume=".length);
		}
	}
	return resumeId ? { resumeId } : { resumeId: undefined, resumePickerIndex };
}
