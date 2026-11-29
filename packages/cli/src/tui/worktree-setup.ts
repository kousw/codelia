import { lstat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import {
	copyWorktreeIncludes,
	type EffectiveRuntimeEnvironment,
	type ResolvedWorktreeConfig,
	runRuntimeWorktreeSetup,
	supportsRuntimeShellEscalation,
	type WorktreeMetadata,
} from "@codelia/runtime/sdk";
import type { resolveStoragePaths } from "@codelia/storage";

export type WorktreePrompt = (
	question: string,
	signal: AbortSignal,
) => Promise<string | undefined>;

export const promptForWorktree: WorktreePrompt = (question, signal) => {
	if (signal.aborted) return Promise.resolve(undefined);
	const reader = createInterface({
		input: process.stdin,
		output: process.stdout,
		terminal: true,
	});
	return new Promise((resolve) => {
		const close = () => reader.close();
		reader.once("close", () => {
			signal.removeEventListener("abort", close);
			resolve(undefined);
		});
		reader.once("SIGINT", () => process.emit("SIGINT"));
		signal.addEventListener("abort", close, { once: true });
		reader.question(question, (answer) => {
			resolve(answer);
			close();
		});
	});
};

type ProvisionOptions = {
	parentRoot: string;
	checkout: WorktreeMetadata;
	storage: ReturnType<typeof resolveStoragePaths>;
	environment: EffectiveRuntimeEnvironment;
	config: ResolvedWorktreeConfig;
	prompt?: WorktreePrompt;
	signal: AbortSignal;
	report: (message: string) => void;
};

// Keep terminal control characters in repository text visible as escapes.
export const visibleText = (text: string, multiline = false) =>
	text.replace(
		/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
		(character) => {
			switch (character) {
				case "\n":
					return multiline ? character : "\\n";
				case "\t":
					return "\\t";
				case "\r":
					return "\\r";
				case "\0":
					return "\\0";
				default:
					return `\\u{${character.charCodeAt(0).toString(16)}}`;
			}
		},
	);

const MAX_SKIPPED_INCLUDE_NOTICES = 5;

export async function provisionWorktreeForLaunch({
	parentRoot,
	checkout,
	storage,
	environment,
	config,
	prompt,
	signal,
	report,
}: ProvisionOptions): Promise<string[]> {
	const notices: string[] = [];
	const emitNotice = (message: string) => {
		report(message);
		notices.push(message);
	};
	const { worktreePath: worktreeRoot, baseSha } = checkout;
	const hostProtectedPaths = environment.adapters.approvalProtectedPaths ?? [];
	let { use_worktreeinclude } = config;
	if (use_worktreeinclude === undefined && prompt) {
		const includeFile = await lstat(
			path.join(parentRoot, ".worktreeinclude"),
		).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		if (includeFile?.isFile()) {
			const reply = await prompt(
				`Copy gitignored files selected by ${visibleText(parentRoot)}/.worktreeinclude? [y/N] `,
				signal,
			);
			use_worktreeinclude = /^y(es)?$/i.test(reply?.trim() ?? "");
		}
	}
	signal.throwIfAborted();
	if (config.ignoredProjectIncludePolicy)
		emitNotice(
			"Ignored include policy from project config. Configure file inclusion in user-global config.",
		);
	if (config.untrustedGlobalIncludePolicy)
		emitNotice(
			"Ignored include policy from an untrusted user-global config source.",
		);
	if (use_worktreeinclude || config.include_files?.length) {
		const { skipped } = await copyWorktreeIncludes({
			parentRoot,
			worktreeRoot,
			storage,
			hostProtectedPaths,
			config: { ...config, use_worktreeinclude },
		});
		for (const [index, { path: skippedPath, reason }] of skipped.entries()) {
			const message = `Skipped worktree include ${visibleText(skippedPath)} (${reason}).`;
			report(message);
			if (index < MAX_SKIPPED_INCLUDE_NOTICES) notices.push(message);
		}
		if (skipped.length > MAX_SKIPPED_INCLUDE_NOTICES) {
			notices.push(
				`Skipped ${skipped.length - MAX_SKIPPED_INCLUDE_NOTICES} additional worktree include(s).`,
			);
		}
	}
	signal.throwIfAborted();

	const setupCommand = config.setup_command;
	if (!setupCommand) return notices;
	if (!prompt) {
		emitNotice(
			"Skipped worktree setup because stdin and stdout must be terminals to confirm it.",
		);
		return notices;
	}
	const allowHost = supportsRuntimeShellEscalation(
		environment,
		false,
		hostProtectedPaths,
	);
	let skipped = false;
	const outcome = await runRuntimeWorktreeSetup(environment, {
		worktreeRoot,
		baseSha,
		setupCommand,
		storage,
		signal,
		confirm: async (request) => {
			let question = [
				"Run worktree setup?",
				`Config source: ${request.source}`,
				`Base commit: ${request.baseSha}`,
				`Worktree: ${visibleText(request.worktreeRoot)}`,
				"Command:",
				...visibleText(request.command, true)
					.split("\n")
					.map((line) => `  ${line}`),
				"[1] Run confined (no network)",
				...(allowHost ? ["[2] Run on host (unconfined)"] : []),
				"[3] Skip (default)",
				"Choose an option [3] ",
			].join("\n");
			while (!signal.aborted) {
				const answer = (await prompt(question, signal))?.trim();
				if (signal.aborted) break;
				if (answer === "1") return "run_confined";
				if (answer === "2" && allowHost) return "run_host";
				if (answer === undefined || answer === "" || answer === "3") {
					skipped = true;
					break;
				}
				question = allowHost ? "Choose 1, 2, or 3 [3] " : "Choose 1 or 3 [3] ";
			}
			return "cancel";
		},
	});
	if (skipped && !signal.aborted) return notices;
	if (outcome.status === "completed" && outcome.exitCode === 0) return notices;
	if ("stdoutTail" in outcome && outcome.stdoutTail)
		report(`Setup stdout (tail):\n${visibleText(outcome.stdoutTail, true)}`);
	if ("stderrTail" in outcome && outcome.stderrTail)
		report(`Setup stderr (tail):\n${visibleText(outcome.stderrTail, true)}`);
	throw new Error(
		outcome.status === "completed"
			? `Worktree setup failed (${outcome.signal ?? `exit ${outcome.exitCode}`}).`
			: "Worktree setup was cancelled.",
	);
}
