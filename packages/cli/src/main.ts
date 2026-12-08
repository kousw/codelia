import { resolveTopLevelAction, TOP_LEVEL_HELP_TEXT } from "./basic-options";
import { resolveLoadedCliPackageRoot } from "./package-root";
import {
	combinePromptAndStdin,
	parsePromptCliArgs,
	readPipedStdin,
} from "./prompt-options";
import { parseRemoteLaunchArgs } from "./tui/remote-options";
import { parseWorktreeLaunchArgs } from "./tui/worktree-options";
import { CLI_VERSION, CLI_VERSION_DISPLAY } from "./version";

export const runCli = async (args: string[]): Promise<void> => {
	switch (resolveTopLevelAction(args)) {
		case "help":
			console.log(TOP_LEVEL_HELP_TEXT);
			return;
		case "version":
			console.log(CLI_VERSION_DISPLAY);
			return;
		case "acp": {
			const { runAcpCommand } = await import("./commands/acp");
			process.exitCode = await runAcpCommand(args.slice(1));
			return;
		}
		case "auth": {
			const { runAuthCommand } = await import("./commands/auth");
			process.exitCode = await runAuthCommand(args.slice(1));
			return;
		}
		case "mcp": {
			const { runMcpCommand } = await import("./commands/mcp");
			process.exitCode = await runMcpCommand(args.slice(1));
			return;
		}
		case "runtime": {
			const { runRuntimeCommand } = await import("./commands/runtime");
			process.exitCode = await runRuntimeCommand(args.slice(1));
			return;
		}
		case "session": {
			const { runSessionCommand } = await import("./commands/session");
			process.exitCode = await runSessionCommand(args.slice(1));
			return;
		}
		case "update": {
			const packageRoot = await cliPackageRoot();
			const { runUpdateCommand } = await import("./commands/update");
			process.exitCode = await runUpdateCommand(args.slice(1), { packageRoot });
			return;
		}
		case "worktree": {
			const { runWorktreeCommand } = await import("./commands/worktree");
			process.exitCode = await runWorktreeCommand(args.slice(1));
			return;
		}
		case "prompt": {
			parseRemoteLaunchArgs(args);
			parseWorktreeLaunchArgs(args);
			const parsed = parsePromptCliArgs(args);
			const stdinText = await readPipedStdin();
			const prompt = combinePromptAndStdin(parsed.inlinePrompt, stdinText);
			const { runPromptMode } = await import("./prompt-mode");
			process.exitCode = await runPromptMode({
				prompt,
				sandboxMode: parsed.sandboxMode,
				harborShellApproval: parsed.harborShellApproval,
				outputFormat: parsed.outputFormat,
				model: parsed.model,
				reasoning: parsed.reasoning,
				cwd: parsed.cwd,
				resumeSessionId: parsed.resumeSessionId,
				maxTurns: parsed.maxTurns,
				maxBudgetUsd: parsed.maxBudgetUsd,
				jsonSchemaRaw: parsed.jsonSchemaRaw,
				approvalPolicy: parsed.approvalPolicy,
			});
			return;
		}
		case "tui": {
			const packageRoot = await cliPackageRoot();
			const { remote, forwardedArgs: localArgs } = parseRemoteLaunchArgs(args);
			const { worktree, forwardedArgs } = parseWorktreeLaunchArgs(localArgs);
			if (worktree) {
				const action = resolveTopLevelAction(forwardedArgs);
				if (action === "help" || action === "version") {
					console.log(
						action === "help" ? TOP_LEVEL_HELP_TEXT : CLI_VERSION_DISPLAY,
					);
					return;
				}
			}
			const { prepareTuiLaunch } = await import("./update/launch");
			const prepared = await prepareTuiLaunch({
				args,
				currentVersion: CLI_VERSION,
				packageRoot,
			});
			if (prepared.kind === "exit") {
				process.exitCode = prepared.exitCode;
				return;
			}
			let tuiStarted = false;
			try {
				const { runTui } = await import("./tui/launcher");
				const launch = (
					tuiArgs: string[],
					options?: Parameters<typeof runTui>[3],
				) => {
					tuiStarted = true;
					return runTui(tuiArgs, prepared.session, packageRoot, options);
				};
				if (remote) {
					process.exitCode = await launch(forwardedArgs, { remote });
					return;
				}
				const { launchManagedWorktree, launchWithWorktreeOwnership } =
					await import("./tui/worktree-launch");
				if (worktree) {
					process.exitCode = await launchManagedWorktree(
						worktree,
						forwardedArgs,
						launch,
					);
				} else {
					process.exitCode = await launchWithWorktreeOwnership(
						forwardedArgs,
						launch,
					);
				}
			} catch (error) {
				if (tuiStarted) prepared.session.dispose();
				throw error;
			} finally {
				if (!tuiStarted) prepared.session.dispose();
			}
			return;
		}
	}
};

const cliPackageRoot = async (): Promise<string | null> => {
	const { resolveInstallLayout } = await import("@codelia/storage");
	return resolveInstallLayout() === "standalone"
		? null
		: resolveLoadedCliPackageRoot();
};

export const reportCliError = async (error: unknown): Promise<void> => {
	const { formatWorktreeError } = await import("./worktree-errors");
	console.error(formatWorktreeError(error));
	process.exitCode = 1;
};
