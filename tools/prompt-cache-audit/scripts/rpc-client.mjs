import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;

const asRecord = (value) =>
	value && typeof value === "object" && !Array.isArray(value)
		? value
		: undefined;

/**
 * Fail-closed UI request responder: under `full-access`, non-denied shell
 * commands and tools execute without interactive approval, so any unexpected
 * interactive UI prompt is rejected instead of auto-approved.
 */
export const buildFailClosedUiResponse = (value) => {
	const request = asRecord(value);
	if (
		request?.jsonrpc !== "2.0" ||
		typeof request.id !== "string" ||
		!/^ui_[1-9]\d*$/u.test(request.id)
	) {
		return undefined;
	}
	const base = { jsonrpc: "2.0", id: request.id };
	switch (request.method) {
		case "ui.confirm.request":
			return { ...base, result: { ok: false } };
		case "ui.prompt.request":
			return { ...base, result: { value: null } };
		case "ui.pick.request":
			return { ...base, result: { ids: [] } };
		default:
			return undefined;
	}
};

/**
 * Spawns `@codelia/runtime` in `workdir` (via `spawn(..., { cwd: workdir })`)
 * and speaks line-delimited JSON-RPC 2.0 over stdio.
 */
export const startRuntimeSession = async ({
	runtimeCmd,
	runtimeEntry,
	workdir,
	sandboxMode,
	env,
	stderrFile,
	rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
	shutdownGraceMs = DEFAULT_SHUTDOWN_GRACE_MS,
}) => {
	const child = spawn(
		runtimeCmd,
		[runtimeEntry, "--sandbox-mode", sandboxMode],
		{
			cwd: workdir,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		},
	);

	let buffer = "";
	let activeRunId = null;
	let stderrLog = "";
	let rpcSeq = 0;
	let closed = false;
	const pending = new Map();
	const earlyTerminalByRunId = new Map();
	let activeRunWaiter = null;
	let fatalError = null;

	const failAll = (error) => {
		if (fatalError) return;
		fatalError = error;
		for (const p of pending.values()) {
			clearTimeout(p.timer);
			p.reject(error);
		}
		pending.clear();
		if (activeRunWaiter) {
			const waiter = activeRunWaiter;
			activeRunWaiter = null;
			activeRunId = null;
			waiter.reject(error);
		}
	};

	const exitedPromise = new Promise((resolve) => {
		child.once("close", (code, signal) => {
			closed = true;
			if (pending.size > 0 || activeRunWaiter !== null) {
				failAll(
					new Error(
						`runtime exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
					),
				);
			}
			resolve({ code, signal });
		});
	});

	const send = (msg) => {
		if (fatalError) throw fatalError;
		if (closed) {
			throw new Error("cannot send JSON-RPC message after runtime exited");
		}
		child.stdin.write(`${JSON.stringify(msg)}\n`);
	};

	const call = (method, params) => {
		const id = `req_${++rpcSeq}`;
		return new Promise((resolve, reject) => {
			if (fatalError) {
				reject(fatalError);
				return;
			}
			const timer = setTimeout(() => {
				if (pending.delete(id)) {
					reject(
						new Error(`RPC call '${method}' timed out after ${rpcTimeoutMs}ms`),
					);
				}
			}, rpcTimeoutMs);
			pending.set(id, {
				timer,
				resolve: (val) => {
					clearTimeout(timer);
					resolve(val);
				},
				reject: (err) => {
					clearTimeout(timer);
					reject(err);
				},
			});
			try {
				send({ jsonrpc: "2.0", id, method, params });
			} catch (error) {
				const entry = pending.get(id);
				if (entry) {
					pending.delete(id);
					clearTimeout(entry.timer);
				}
				reject(error);
			}
		});
	};

	child.on("error", (err) => failAll(err));
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderrLog += chunk;
	});

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let newlineIdx = buffer.indexOf("\n");
		while (newlineIdx >= 0) {
			const line = buffer.slice(0, newlineIdx).trim();
			buffer = buffer.slice(newlineIdx + 1);
			if (line.length > 0) {
				try {
					const parsed = JSON.parse(line);
					if (
						parsed &&
						typeof parsed === "object" &&
						"id" in parsed &&
						!parsed.method
					) {
						const waiter = pending.get(String(parsed.id));
						if (waiter) {
							pending.delete(String(parsed.id));
							waiter.resolve(parsed);
						}
					}
					const uiReply = buildFailClosedUiResponse(parsed);
					if (uiReply) {
						send(uiReply);
					}
					if (parsed?.method === "run.status") {
						const params = asRecord(parsed.params);
						const runId = params?.run_id;
						const status = params?.status;
						if (
							typeof runId === "string" &&
							(status === "completed" ||
								status === "error" ||
								status === "cancelled")
						) {
							const outcome = {
								status,
								message:
									typeof params.message === "string" ? params.message : null,
							};
							if (activeRunWaiter && runId === activeRunId) {
								const waiter = activeRunWaiter;
								activeRunWaiter = null;
								activeRunId = null;
								waiter.resolve(outcome);
							} else {
								earlyTerminalByRunId.set(runId, outcome);
							}
						}
					}
				} catch {
					// Ignore non-JSON diagnostic lines on stdout if any.
				}
			}
			newlineIdx = buffer.indexOf("\n");
		}
	});

	let closePromise = null;
	const close = () => {
		if (closePromise) return closePromise;
		closePromise = (async () => {
			if (!closed && child.exitCode === null && child.signalCode === null) {
				try {
					child.stdin.end();
				} catch {
					// Child stdin may already be closed when process is shutting down.
				}
				child.kill("SIGTERM");
				let forceTimer = null;
				const forced = await Promise.race([
					exitedPromise.then(() => false),
					new Promise((resolve) => {
						forceTimer = setTimeout(() => resolve(true), shutdownGraceMs);
					}),
				]);
				if (forceTimer) clearTimeout(forceTimer);
				if (forced && !closed) {
					child.kill("SIGKILL");
				}
			}
			await exitedPromise;
			if (stderrFile) {
				await writeFile(stderrFile, stderrLog, "utf8");
			}
		})();
		return closePromise;
	};

	let reportedSandbox = null;
	try {
		const initResp = await call("initialize", {
			protocol_version: "0",
			client: { name: "codelia-prompt-cache-audit", version: "0.1.0" },
			client_mode: "headless",
			ui_capabilities: {
				supports_confirm: false,
				supports_prompt: false,
				supports_pick: false,
			},
		});
		if (initResp.error) {
			throw new Error(`initialize failed: ${initResp.error.message}`);
		}
		reportedSandbox = initResp.result?.sandbox_mode?.value ?? null;
		if (sandboxMode === "full-access" && reportedSandbox !== "full-access") {
			throw new Error(
				`Expected runtime sandbox_mode=full-access, got ${String(reportedSandbox)}`,
			);
		}
	} catch (error) {
		await close();
		throw error;
	}

	return {
		reportedSandbox,
		openSession: async (sessionId) => {
			const resp = await call("session.open", { session_id: sessionId });
			if (resp.error) {
				throw new Error(`session.open failed: ${resp.error.message}`);
			}
			return resp.result;
		},
		runPrompt: async (promptText, timeoutMs) => {
			const startedAt = Date.now();
			const runResp = await call("run.start", {
				input: { type: "text", text: promptText },
			});
			if (runResp.error) {
				throw new Error(`run.start failed: ${runResp.error.message}`);
			}
			const runId = runResp.result?.run_id;
			const sessionId = runResp.result?.session_id ?? null;
			if (typeof runId !== "string") {
				throw new Error("run.start did not return run_id");
			}
			const earlyOutcome = earlyTerminalByRunId.get(runId);
			if (earlyOutcome) {
				earlyTerminalByRunId.delete(runId);
				return {
					runId,
					sessionId,
					durationMs: Date.now() - startedAt,
					...earlyOutcome,
				};
			}
			if (fatalError) {
				throw fatalError;
			}
			activeRunId = runId;
			const outcome = await new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					if (activeRunWaiter) {
						activeRunWaiter = null;
						activeRunId = null;
						reject(new Error(`run ${runId} timed out after ${timeoutMs}ms`));
					}
				}, timeoutMs);
				activeRunWaiter = {
					resolve: (val) => {
						clearTimeout(timer);
						resolve(val);
					},
					reject: (err) => {
						clearTimeout(timer);
						reject(err);
					},
				};
			});
			return {
				runId,
				sessionId,
				durationMs: Date.now() - startedAt,
				...outcome,
			};
		},
		close,
	};
};
