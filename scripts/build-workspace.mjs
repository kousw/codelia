#!/usr/bin/env node

import { spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const FORCE_KILL_GRACE_MS = 3_000;
const bunCommand = typeof Bun !== "undefined" ? process.execPath : "bun";

export const WORKSPACE_BUILD_TASKS = Object.freeze([
	{
		name: "ts",
		command: bunCommand,
		args: ["run", "--filter", "@codelia/*", "build"],
	},
	{
		name: "native",
		command: bunCommand,
		args: ["run", "tui:build"],
	},
]);

const pipePrefixedStream = (stream, target, prefix) => {
	if (!stream) return () => {};
	let remainder = "";
	stream.setEncoding("utf8");
	const flushLine = (line) => {
		target.write(`${prefix}${line}\n`);
	};
	stream.on("data", (chunk) => {
		const parts = (remainder + chunk).split(/\r?\n/);
		remainder = parts.pop() ?? "";
		for (const line of parts) {
			flushLine(line);
		}
	});
	return () => {
		if (remainder.length > 0) {
			flushLine(remainder);
			remainder = "";
		}
	};
};

const killProcessGroupOrChild = (child, signal) => {
	if (process.platform === "win32") {
		const fallbackDirectKill = () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			try {
				child.kill();
			} catch {
				// Best-effort fallback when taskkill fails or child already exited.
			}
		};
		if (typeof child.pid === "number") {
			try {
				const killer = spawn(
					"taskkill",
					["/pid", String(child.pid), "/T", "/F"],
					{ stdio: "ignore" },
				);
				killer.once("error", fallbackDirectKill);
				killer.once("close", (code) => {
					if (code !== 0) fallbackDirectKill();
				});
				return;
			} catch {
				// Fall through to direct child.kill() if taskkill cannot be spawned.
			}
		}
		fallbackDirectKill();
		return;
	}

	if (typeof child.pid === "number") {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch (error) {
			if (error && typeof error === "object" && error.code === "ESRCH") {
				return;
			}
		}
	}
	try {
		child.kill(signal);
	} catch {
		// Child may have already exited between the state check and kill().
	}
};

const terminateTask = (entry, signal, graceMs) => {
	if (entry.closed) return;
	killProcessGroupOrChild(entry.child, signal);
	if (process.platform === "win32") return;
	if (entry.killTimer) return;
	entry.killTimer = setTimeout(() => {
		if (entry.closed) return;
		killProcessGroupOrChild(entry.child, "SIGKILL");
	}, graceMs);
	entry.killTimer.unref();
};

const signalExitCode = (signal) => {
	switch (signal) {
		case "SIGHUP":
			return 129;
		case "SIGINT":
			return 130;
		case "SIGTERM":
			return 143;
		default:
			return 1;
	}
};

export const runParallelTasks = async (tasks, options = {}) => {
	if (!Array.isArray(tasks) || tasks.length === 0) {
		throw new Error("runParallelTasks requires at least one task.");
	}
	const cwd = options.cwd ?? rootDir;
	const env = options.env ?? process.env;
	const stdout = options.stdout ?? process.stdout;
	const stderr = options.stderr ?? process.stderr;
	const graceMs = options.forceKillGraceMs ?? FORCE_KILL_GRACE_MS;

	const active = new Set();
	let firstFailureCode = null;
	let stopping = false;

	const stopRemaining = (signal = "SIGTERM") => {
		if (stopping) return;
		stopping = true;
		for (const entry of active) {
			terminateTask(entry, signal, graceMs);
		}
	};

	const onSignal = (signal) => {
		if (firstFailureCode === null) {
			firstFailureCode = signalExitCode(signal);
		}
		stopRemaining(signal);
	};

	const attachSignals = options.handleSignals ?? true;
	const handledSignals =
		process.platform === "win32"
			? ["SIGINT", "SIGTERM"]
			: ["SIGINT", "SIGTERM", "SIGHUP"];
	if (attachSignals) {
		for (const sig of handledSignals) {
			process.on(sig, onSignal);
		}
	}

	try {
		await Promise.all(
			tasks.map(
				(task) =>
					new Promise((resolve) => {
						const prefix = `[${task.name}] `;
						let child;
						try {
							child = spawn(task.command, task.args, {
								cwd: task.cwd ?? cwd,
								env: task.env ?? env,
								detached: process.platform !== "win32",
								stdio: ["ignore", "pipe", "pipe"],
							});
						} catch (error) {
							const message =
								error instanceof Error ? error.message : String(error);
							stderr.write(
								`${prefix}Failed to spawn ${task.command}: ${message}\n`,
							);
							if (firstFailureCode === null) {
								firstFailureCode = 1;
								stopRemaining("SIGTERM");
							}
							resolve();
							return;
						}

						const entry = {
							child,
							closed: false,
							killTimer: null,
						};
						active.add(entry);

						const flushStdout = pipePrefixedStream(
							child.stdout,
							stdout,
							prefix,
						);
						const flushStderr = pipePrefixedStream(
							child.stderr,
							stderr,
							prefix,
						);

						let exitRecorded = false;
						const recordExit = (code, signal) => {
							if (exitRecorded) return;
							exitRecorded = true;
							if (code === 0) return;
							const failureCode =
								typeof code === "number" && code !== 0 ? code : 1;
							if (!stopping && (typeof code !== "number" || code === 0)) {
								stderr.write(
									`${prefix}Terminated by signal ${signal ?? "unknown"}\n`,
								);
							}
							if (firstFailureCode === null) {
								firstFailureCode = failureCode;
								stopRemaining("SIGTERM");
							}
						};

						let settled = false;
						const finalize = () => {
							if (settled) return;
							settled = true;
							entry.closed = true;
							if (entry.killTimer) {
								clearTimeout(entry.killTimer);
								entry.killTimer = null;
							}
							active.delete(entry);
							flushStdout();
							flushStderr();
							resolve();
						};

						child.once("error", (error) => {
							stderr.write(
								`${prefix}Failed to spawn ${task.command}: ${error.message}\n`,
							);
							recordExit(1, null);
							finalize();
						});
						child.once("exit", (code, signal) => {
							recordExit(code, signal);
						});
						child.once("close", (code, signal) => {
							recordExit(code, signal);
							finalize();
						});
					}),
			),
		);
		return firstFailureCode ?? 0;
	} finally {
		if (attachSignals) {
			for (const sig of handledSignals) {
				process.off(sig, onSignal);
			}
		}
	}
};

const isMain = () => {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return pathToFileURL(fsSync.realpathSync(entry)).href === import.meta.url;
	} catch {
		return pathToFileURL(path.resolve(entry)).href === import.meta.url;
	}
};

if (isMain()) {
	const extraArgs = process.argv.slice(2);
	if (extraArgs.length > 0) {
		console.error(
			`scripts/build-workspace.mjs does not accept arguments: ${extraArgs.join(" ")}`,
		);
		process.exit(1);
	}
	process.exitCode = await runParallelTasks(WORKSPACE_BUILD_TASKS);
}
