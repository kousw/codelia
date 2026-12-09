import { spawn } from "node:child_process";
import {
	platformShellSource,
	type ShellChild,
} from "../permissions/shell-backend";
import { terminateChild } from "../tasks/shell-executor";
import {
	buildHookSubprocessEnv,
	captureBoundedStream,
	HOOK_MAX_STDERR_BYTES,
	HOOK_MAX_STDOUT_BYTES,
	type ParsedHookJsonOutput,
	parseHookStdoutJson,
} from "./io";
import type { ResolvedHookHandler } from "./types";

const HOOK_FORCE_KILL_DELAY_MS = 1_500;
const HOOK_EXIT_STDIO_GRACE_MS = 100;
const HOOK_FORCE_KILL_SETTLE_GRACE_MS = 200;

export type HookExecutionOutcome =
	| Readonly<{
			kind: "allow";
			durationMs: number;
			parsed?: ParsedHookJsonOutput;
	  }>
	| Readonly<{
			kind: "block";
			durationMs: number;
			reason?: string;
			stopTurn: boolean;
			additionalContext?: string;
	  }>
	| Readonly<{
			kind: "error";
			durationMs: number;
			code: string;
	  }>;

export type ExecuteHookOptions = Readonly<{
	handler: ResolvedHookHandler;
	stdinJson: string;
	workspaceRoot: string;
	sourceEnv?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}>;

type ChildRunResult = {
	exitCode: number | null;
	termSignal: NodeJS.Signals | null;
	stdout: string;
	stdoutTruncated: boolean;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	spawnError: boolean;
};

const runChildWithStdin = (
	child: ShellChild,
	stdinJson: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<ChildRunResult> =>
	new Promise((resolve) => {
		const stdoutCap = captureBoundedStream(child.stdout, HOOK_MAX_STDOUT_BYTES);
		const stderrCap = captureBoundedStream(child.stderr, HOOK_MAX_STDERR_BYTES);
		let settled = false;
		let timedOut = false;
		let aborted = false;
		let exitSeen = false;
		let exitCodeSeen: number | null = null;
		let termSignalSeen: NodeJS.Signals | null = null;
		let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
		let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;
		let forceSettleTimer: ReturnType<typeof setTimeout> | undefined;

		const destroyStreams = () => {
			child.stdin?.destroy();
			child.stdout?.destroy();
			child.stderr?.destroy();
		};

		const killProcessGroupSigkill = () => {
			if (process.platform !== "win32" && typeof child.pid === "number") {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					// Process group already exited.
				}
			}
		};

		const settleFromCaptured = (
			exitCode: number | null,
			termSignal: NodeJS.Signals | null,
		) => {
			const out = stdoutCap.read();
			const err = stderrCap.read();
			settle({
				exitCode,
				termSignal,
				stdout: out.text,
				stdoutTruncated: out.truncated,
				stderr: err.text,
				timedOut,
				aborted,
				spawnError: false,
			});
		};

		const killProcess = () => {
			terminateChild(child, "SIGTERM");
			if (!forceKillTimer) {
				forceKillTimer = setTimeout(() => {
					terminateChild(child, "SIGKILL");
					killProcessGroupSigkill();
					if (!forceSettleTimer) {
						forceSettleTimer = setTimeout(() => {
							destroyStreams();
							settleFromCaptured(
								exitSeen ? exitCodeSeen : null,
								exitSeen ? termSignalSeen : (child.signalCode ?? "SIGKILL"),
							);
						}, HOOK_FORCE_KILL_SETTLE_GRACE_MS);
						forceSettleTimer.unref?.();
					}
				}, HOOK_FORCE_KILL_DELAY_MS);
				forceKillTimer.unref?.();
			}
		};

		const cleanup = () => {
			clearTimeout(timeoutTimer);
			if (forceKillTimer) clearTimeout(forceKillTimer);
			if (exitGraceTimer) clearTimeout(exitGraceTimer);
			if (forceSettleTimer) clearTimeout(forceSettleTimer);
			signal?.removeEventListener("abort", onAbort);
		};

		const settle = (result: ChildRunResult) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(result);
		};

		const onAbort = () => {
			aborted = true;
			killProcess();
		};

		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			killProcess();
		}, timeoutMs);
		timeoutTimer.unref?.();

		if (signal?.aborted) {
			onAbort();
		} else {
			signal?.addEventListener("abort", onAbort, { once: true });
		}

		if (child.stdin) {
			child.stdin.on("error", () => {
				// Fast-exiting hooks may close stdin before write completes; exit status is authoritative.
			});
			child.stdin.end(stdinJson, "utf8");
		}

		child.once("error", () => {
			settle({
				exitCode: null,
				termSignal: null,
				stdout: "",
				stdoutTruncated: false,
				stderr: "",
				timedOut,
				aborted,
				spawnError: true,
			});
		});

		child.once("exit", (exitCode, termSignal) => {
			exitSeen = true;
			exitCodeSeen = exitCode;
			termSignalSeen = termSignal;
			if (timedOut || aborted) {
				killProcessGroupSigkill();
			}
			// Do not hang indefinitely if a background descendant (e.g. `notify &` or `setsid`)
			// inherited stdout/stderr pipes after the hook process itself exited.
			if (!exitGraceTimer) {
				exitGraceTimer = setTimeout(() => {
					destroyStreams();
					settleFromCaptured(exitCode, termSignal);
				}, HOOK_EXIT_STDIO_GRACE_MS);
				exitGraceTimer.unref?.();
			}
		});

		child.once("close", (exitCode, termSignal) => {
			if (timedOut || aborted) {
				killProcessGroupSigkill();
			}
			settleFromCaptured(exitCode, termSignal);
		});
	});

const interpretChildResult = (
	result: ChildRunResult,
	durationMs: number,
): HookExecutionOutcome => {
	if (result.aborted) {
		return { kind: "error", durationMs, code: "aborted" };
	}
	if (result.timedOut) {
		return { kind: "error", durationMs, code: "timeout" };
	}
	if (result.spawnError) {
		return { kind: "error", durationMs, code: "spawn_failed" };
	}

	if (result.exitCode === 0) {
		if (result.stdoutTruncated) {
			return { kind: "error", durationMs, code: "stdout_exceeded_limit" };
		}
		const jsonOutcome = parseHookStdoutJson(result.stdout);
		if (!jsonOutcome.ok) {
			return { kind: "error", durationMs, code: "invalid_json_stdout" };
		}
		const parsed = jsonOutcome.parsed;
		if (parsed?.block) {
			return {
				kind: "block",
				durationMs,
				...(parsed.reason ? { reason: parsed.reason } : {}),
				stopTurn: parsed.stopTurn === true,
				...(parsed.additionalContext
					? { additionalContext: parsed.additionalContext }
					: {}),
			};
		}
		return {
			kind: "allow",
			durationMs,
			...(parsed ? { parsed } : {}),
		};
	}

	if (result.exitCode === 2) {
		const jsonOutcome = result.stdoutTruncated
			? { ok: false as const }
			: parseHookStdoutJson(result.stdout);
		const parsed = jsonOutcome.ok ? jsonOutcome.parsed : undefined;
		const stderrReason = result.stderr.trim() || undefined;
		const reason = parsed?.reason ?? stderrReason;
		const additionalContext = parsed?.additionalContext ?? reason;
		return {
			kind: "block",
			durationMs,
			...(reason ? { reason } : {}),
			stopTurn: parsed?.stopTurn === true,
			...(additionalContext ? { additionalContext } : {}),
		};
	}

	const code =
		result.exitCode !== null
			? `exit_code_${result.exitCode}`
			: `signal_${result.termSignal ?? "unknown"}`;
	return { kind: "error", durationMs, code };
};

export const executeHookCommand = async (
	options: ExecuteHookOptions,
): Promise<HookExecutionOutcome> => {
	const startedAt = performance.now();
	const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt));

	if (options.signal?.aborted) {
		return { kind: "error", durationMs: elapsed(), code: "aborted" };
	}

	let invocation: ReturnType<typeof platformShellSource>;
	try {
		invocation = platformShellSource(options.handler.command);
	} catch {
		return {
			kind: "error",
			durationMs: elapsed(),
			code: "hook_shell_unavailable",
		};
	}

	const env = buildHookSubprocessEnv(
		options.handler.event,
		options.workspaceRoot,
		options.sourceEnv,
	);

	const args =
		invocation.kind === "argv"
			? [...invocation.args]
			: [...invocation.options, invocation.source];

	let child: ShellChild;
	try {
		child = spawn(invocation.executable, args, {
			cwd: options.workspaceRoot,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
		}) as ShellChild;
	} catch {
		return { kind: "error", durationMs: elapsed(), code: "spawn_failed" };
	}

	const result = await runChildWithStdin(
		child,
		options.stdinJson,
		options.handler.timeoutMs,
		options.signal,
	);
	return interpretChildResult(result, elapsed());
};
