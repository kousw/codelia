import type { ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import type { Readable, Writable } from "node:stream";
import type { ToolOutputCacheStore } from "@codelia/core";
import type { TaskResult } from "@codelia/storage";
import { getNetworkEgressProxy } from "../permissions/egress-proxy";
import { normalizeNetworkHostname } from "../permissions/network-egress";
import { mxcLifecycle } from "../permissions/mxc-launcher";
import { MAX_EXECUTION_TIMEOUT_SECONDS } from "../tools/bash-utils";
import {
	DEFAULT_MAX_RETAINED_OUTPUT_BYTES,
	ShellSpillDirectory,
	StreamOutputCollector,
} from "./shell-output-collector";
import type { TaskExecutionHandle, TaskExecutionResult } from "./types";

const FORCE_KILL_DELAY_MS = 2_000;
export const MAX_STDIN_WRITE_BYTES = 64 * 1024;
export const DEFAULT_STDIN_WRITE_TIMEOUT_MS = 30_000;

export type ShellStdinMode = "closed" | "pipe";

const defaultMonotonicNowMs = (): number => performance.now();

const elapsedMilliseconds = (
	startedAt: number,
	monotonicNowMs: () => number,
): number => Math.max(0, Math.round(monotonicNowMs() - startedAt));

const utf8ByteLength = (value: string): number =>
	Buffer.byteLength(value, "utf8");

type ShellChildProcess = ChildProcess & {
	stdin: Writable | null;
	stdout: Readable;
	stderr: Readable;
};

type ShellTaskChildFactory = (
	command: string,
	cwd: string,
	stdinMode?: ShellStdinMode,
) => ShellChildProcess;

export const terminateChild = (
	child: ShellChildProcess,
	signal: NodeJS.Signals,
): void => {
	const lifecycle = mxcLifecycle(child);
	if (lifecycle) {
		lifecycle.revoke();
		return;
	}
	if (typeof child.pid === "number" && process.platform !== "win32") {
		try {
			process.kill(-child.pid, signal);
		} catch {
			// best-effort group termination for detached children
		}
	}
	try {
		child.kill(signal);
	} catch {
		// best-effort direct termination
	}
};

export const startShellTask = (options: {
	taskId: string;
	command: string;
	cwd: string;
	timeoutSeconds?: number;
	toolName?: string;
	outputCache: ToolOutputCacheStore;
	spawnProcess?: ShellTaskChildFactory;
	/**
	 * Per-stream retained output cap in bytes before transitioning from disk
	 * spill to bounded head+tail rolling retention. Never terminates the child.
	 */
	maxOutputBytes?: number;
	/** In-memory threshold in bytes before spilling a stream to a temp file. */
	spillThresholdBytes?: number;
	forceKillDelayMs?: number;
	monotonicNowMs?: () => number;
	stdinMode?: ShellStdinMode;
	stdinWriteTimeoutMs?: number;
}): TaskExecutionHandle => {
	const timeoutSeconds = options.timeoutSeconds;
	if (
		timeoutSeconds !== undefined &&
		timeoutSeconds > MAX_EXECUTION_TIMEOUT_SECONDS
	) {
		throw new Error(
			`timeoutSeconds must be ${MAX_EXECUTION_TIMEOUT_SECONDS} or less to fit Node's timer range; omit timeoutSeconds to run without an execution timer.`,
		);
	}
	const maxRetainedBytes =
		options.maxOutputBytes ?? DEFAULT_MAX_RETAINED_OUTPUT_BYTES;
	const forceKillDelayMs = options.forceKillDelayMs ?? FORCE_KILL_DELAY_MS;
	const monotonicNowMs = options.monotonicNowMs ?? defaultMonotonicNowMs;
	const stdinMode = options.stdinMode ?? "closed";
	const stdinWriteTimeoutMs =
		options.stdinWriteTimeoutMs ?? DEFAULT_STDIN_WRITE_TIMEOUT_MS;
	const monotonicStartedAt = monotonicNowMs();
	const start = options.spawnProcess;
	if (!start) throw new Error("shell_admission_required");
	const child = start(options.command, options.cwd, stdinMode);
	const nativeLifecycle = mxcLifecycle(child);
	const egressProxy = getNetworkEgressProxy(child);
	if (stdinMode === "pipe" && child.stdin === null) {
		throw new Error("stdin_mode=pipe requires a writable child stdin stream");
	}
	// Owner loss closes the MXC lease. Recovery must never signal a saved
	// supervisor PID or treat that PID as the SDK-owned process tree.
	const metadata =
		!nativeLifecycle && typeof child.pid === "number"
			? {
					executor_pid: child.pid,
					executor_pgid: process.platform === "win32" ? undefined : child.pid,
				}
			: {};
	const spillDir = new ShellSpillDirectory(
		options.outputCache.getSpillParentDir?.(),
	);
	const stdoutCollector = new StreamOutputCollector({
		streamName: "stdout",
		maxRetainedBytes,
		spillThresholdBytes: options.spillThresholdBytes,
		ensureSpillDir: () => spillDir.ensure(),
	});
	const stderrCollector = new StreamOutputCollector({
		streamName: "stderr",
		maxRetainedBytes,
		spillThresholdBytes: options.spillThresholdBytes,
		ensureSpillDir: () => spillDir.ensure(),
	});
	let settled = false;
	let cancelRequested = false;
	let terminationFailure: string | undefined;
	let timeoutHandle: NodeJS.Timeout | undefined;
	let forceKillHandle: NodeJS.Timeout | undefined;
	let stdinClosed = stdinMode === "closed";
	let stdinWriteQueue = Promise.resolve();

	const markStdinClosed = (): void => {
		if (stdinClosed) return;
		stdinClosed = true;
	};

	const invalidateStdin = (): void => {
		if (stdinClosed) return;
		markStdinClosed();
		child.stdin?.destroy();
	};

	const performStdinWrite = async (input: {
		text: string;
		close: boolean;
	}): Promise<{ bytes_written: number; stdin_closed: boolean }> => {
		if (stdinMode !== "pipe" || child.stdin === null) {
			throw new Error("stdin was not opened as a pipe");
		}
		const stdin = child.stdin;
		if (settled) throw new Error("task is already terminal");
		if (stdinClosed || stdin.destroyed || stdin.writableEnded) {
			throw new Error("stdin is already closed");
		}
		const bytesWritten = utf8ByteLength(input.text);
		if (bytesWritten > MAX_STDIN_WRITE_BYTES) {
			throw new Error(
				`stdin write exceeds ${MAX_STDIN_WRITE_BYTES} UTF-8 bytes`,
			);
		}
		if (bytesWritten > 0) {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					invalidateStdin();
					reject(new Error("stdin write timed out waiting for backpressure"));
				}, stdinWriteTimeoutMs);
				stdin.write(input.text, "utf8", (error?: Error | null) => {
					clearTimeout(timer);
					if (error) reject(error);
					else resolve();
				});
			});
		}
		if (input.close) {
			markStdinClosed();
			stdin.end();
		}
		return { bytes_written: bytesWritten, stdin_closed: stdinClosed };
	};

	const clearForceKillHandle = (): void => {
		if (!forceKillHandle) return;
		clearTimeout(forceKillHandle);
		forceKillHandle = undefined;
	};

	const scheduleForceKill = (): void => {
		if (nativeLifecycle || forceKillHandle) return;
		forceKillHandle = setTimeout(() => {
			forceKillHandle = undefined;
			terminateChild(child, "SIGKILL");
		}, forceKillDelayMs);
	};

	const wait = new Promise<TaskExecutionResult>((resolve) => {
		const settle = async (outcome: {
			state: TaskExecutionResult["state"];
			exitCode: number | null;
			signal: string | null;
			failureMessage?: string;
			cancellationReason?: string;
		}): Promise<void> => {
			if (settled) return;
			settled = true;
			invalidateStdin();
			if (timeoutHandle) clearTimeout(timeoutHandle);
			const durationMs = elapsedMilliseconds(
				monotonicStartedAt,
				monotonicNowMs,
			);
			const toolName = options.toolName ?? "shell.exec";
			let result: TaskResult = {
				stdout: "",
				stderr: "",
				exit_code: outcome.exitCode,
				signal: outcome.signal,
				duration_ms: durationMs,
				truncated: { stdout: false, stderr: false, combined: false },
			};
			try {
				const [stdoutFinal, stderrFinal] = await Promise.all([
					stdoutCollector.finalize({
						taskId: options.taskId,
						toolName,
						outputCache: options.outputCache,
					}),
					stderrCollector.finalize({
						taskId: options.taskId,
						toolName,
						outputCache: options.outputCache,
					}),
				]);
				const blockedHosts = egressProxy
					? [
							...new Set(
								egressProxy
									.getBlockedAttempts()
									.filter((attempt) => attempt.reason !== "invalid_host")
									.map((attempt) => normalizeNetworkHostname(attempt.host))
									.filter((host): host is string => host !== null),
							),
						]
					: [];
				result = {
					stdout: stdoutFinal.inlineText,
					stderr: stderrFinal.inlineText,
					exit_code: outcome.exitCode,
					signal: outcome.signal,
					duration_ms: durationMs,
					truncated: {
						stdout: stdoutFinal.truncated,
						stderr: stderrFinal.truncated,
						combined: stdoutFinal.truncated || stderrFinal.truncated,
					},
					...(stdoutFinal.cacheId
						? { stdout_cache_id: stdoutFinal.cacheId }
						: {}),
					...(stderrFinal.cacheId
						? { stderr_cache_id: stderrFinal.cacheId }
						: {}),
					...(blockedHosts.length > 0
						? { blocked_network_hosts: blockedHosts }
						: {}),
				};
			} catch {
				// Preserve terminal settlement with best-effort live tail excerpts if
				// finalize unexpectedly fails.
				result = {
					stdout: stdoutCollector.readLive(),
					stderr: stderrCollector.readLive(),
					exit_code: outcome.exitCode,
					signal: outcome.signal,
					duration_ms: durationMs,
					truncated: { stdout: true, stderr: true, combined: true },
				};
			} finally {
				stdoutCollector.cleanup();
				stderrCollector.cleanup();
				spillDir.cleanup();
				if (egressProxy) {
					// Best-effort cleanup of per-launch egress proxy after settlement.
					void egressProxy.close().catch(() => undefined);
				}
			}
			resolve({
				state: outcome.state,
				result,
				...(outcome.failureMessage
					? { failure_message: outcome.failureMessage }
					: {}),
				...(outcome.cancellationReason
					? { cancellation_reason: outcome.cancellationReason }
					: {}),
			});
		};

		const fail = (message: string, signal: string | null): void => {
			void settle({
				state: cancelRequested ? "cancelled" : "failed",
				exitCode: null,
				signal,
				failureMessage: cancelRequested ? undefined : message,
				cancellationReason: cancelRequested ? "cancelled" : undefined,
			});
		};
		const stopWithFailure = (message: string) => {
			terminateChild(child, "SIGTERM");
			if (nativeLifecycle) terminationFailure ??= message;
			else {
				scheduleForceKill();
				fail(message, "SIGTERM");
			}
		};

		child.stdout.on("data", (chunk: Buffer) => {
			if (!settled) stdoutCollector.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (!settled) stderrCollector.push(chunk);
		});
		child.on("error", (error) => {
			fail(error.message, null);
		});
		void nativeLifecycle?.completed.then((completion) => {
			if (completion === "unconfirmed")
				void settle({
					state: "failed",
					exitCode: null,
					signal: child.signalCode,
					failureMessage: "MXC could not confirm shell launch and cleanup",
				});
		});
		child.on("close", async (code, signal) => {
			clearForceKillHandle();
			if (nativeLifecycle && (await nativeLifecycle.completed) !== "clean")
				return;
			if (settled) return;
			if (terminationFailure) {
				fail(terminationFailure, "SIGTERM");
				return;
			}
			if (cancelRequested) {
				void settle({
					state: "cancelled",
					exitCode: code,
					signal: signal ?? null,
					cancellationReason: "cancelled",
				});
				return;
			}
			if (code === 0) {
				void settle({
					state: "completed",
					exitCode: code,
					signal: signal ?? null,
				});
				return;
			}
			void settle({
				state: "failed",
				exitCode: code,
				signal: signal ?? null,
				failureMessage: `Command failed with exit code ${code ?? "unknown"}${signal ? ` signal ${signal}` : ""}`,
			});
		});
		if (timeoutSeconds !== undefined) {
			timeoutHandle = setTimeout(() => {
				cancelRequested = false;
				stopWithFailure(
					`Command timed out after ${Math.trunc(timeoutSeconds)}s`,
				);
			}, timeoutSeconds * 1000);
		}
	});

	return {
		metadata,
		wait,
		readOutput: async (stream) =>
			stream === "stdout"
				? stdoutCollector.readLive()
				: stderrCollector.readLive(),
		readOutputSnapshot: async (stream) =>
			stream === "stdout"
				? stdoutCollector.readLiveSnapshot()
				: stderrCollector.readLiveSnapshot(),
		...(stdinMode === "pipe"
			? {
					writeInput: (input: { text: string; close: boolean }) => {
						const write = stdinWriteQueue.then(() => performStdinWrite(input));
						stdinWriteQueue = write.then(
							() => undefined,
							() => undefined,
						);
						return write;
					},
				}
			: {}),
		cancel: async () => {
			if (settled) return;
			invalidateStdin();
			cancelRequested = true;
			terminateChild(child, "SIGTERM");
			scheduleForceKill();
		},
	};
};
