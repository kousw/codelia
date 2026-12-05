import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";

type JsonRpcMessage = {
	jsonrpc?: string;
	id?: string;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code?: number; message?: string; data?: unknown };
};

export type RuntimeRpcClient = {
	request<T = unknown>(
		method: string,
		params?: Record<string, unknown>,
		timeoutMs?: number,
	): Promise<T>;
	close(): Promise<void>;
	stderr(): string;
};

const RUNTIME_ENTRY = path.resolve(import.meta.dir, "../../src/index.ts");

/**
 * Spawn the real Codelia runtime over stdio JSON-RPC for end-to-end tests.
 * Automatically approves `ui.pick.request` prompts with `allow_once` when
 * `autoApprove` is true (default).
 */
export const spawnRuntimeRpcClient = (options: {
	cwd: string;
	env: NodeJS.ProcessEnv;
	args?: readonly string[];
	autoApprove?: boolean;
}): RuntimeRpcClient => {
	const autoApprove = options.autoApprove ?? true;
	const child: ChildProcess = spawn(
		process.execPath,
		[RUNTIME_ENTRY, ...(options.args ?? [])],
		{
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe"],
		},
	);

	let nextId = 1;
	let stdoutBuffer = "";
	let stderrBuffer = "";
	const pending = new Map<
		string,
		{
			resolve: (value: unknown) => void;
			reject: (error: Error) => void;
			timer: ReturnType<typeof setTimeout>;
		}
	>();

	const rejectAll = (error: Error) => {
		for (const entry of pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		pending.clear();
	};

	const sendRaw = (payload: Record<string, unknown>) => {
		child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
	};

	const handleLine = (line: string) => {
		if (!line.trim()) return;
		let msg: JsonRpcMessage;
		try {
			msg = JSON.parse(line) as JsonRpcMessage;
		} catch {
			return;
		}
		if (msg.id && msg.method && !("result" in msg) && !("error" in msg)) {
			if (msg.method === "ui.pick.request" && autoApprove) {
				const items = Array.isArray(msg.params?.items)
					? (msg.params.items as Array<{ id?: string }>)
					: [];
				const allowOnce =
					items.find((item) => item.id?.endsWith("/allow_once")) ?? items[0];
				sendRaw({
					id: msg.id,
					result: { ids: allowOnce?.id ? [allowOnce.id] : [] },
				});
			}
			return;
		}
		if (!msg.id) return;
		const waiter = pending.get(msg.id);
		if (!waiter) return;
		pending.delete(msg.id);
		clearTimeout(waiter.timer);
		if (msg.error) {
			waiter.reject(
				new Error(
					`RPC error (${msg.error.code ?? "unknown"}): ${msg.error.message ?? "unknown"}`,
				),
			);
		} else {
			waiter.resolve(msg.result);
		}
	};

	child.stdout?.on("data", (chunk: Buffer) => {
		stdoutBuffer += chunk.toString("utf8");
		let newlineIndex = stdoutBuffer.indexOf("\n");
		while (newlineIndex !== -1) {
			const line = stdoutBuffer.slice(0, newlineIndex);
			stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
			handleLine(line);
			newlineIndex = stdoutBuffer.indexOf("\n");
		}
	});

	child.stderr?.on("data", (chunk: Buffer) => {
		stderrBuffer += chunk.toString("utf8");
	});

	child.once("exit", (code, signal) => {
		rejectAll(
			new Error(
				`Runtime exited early (code=${String(code)}, signal=${String(signal)}): ${stderrBuffer.trim()}`,
			),
		);
	});

	child.once("error", (error) => {
		rejectAll(error);
	});

	const request = <T = unknown>(
		method: string,
		params: Record<string, unknown> = {},
		timeoutMs = 15_000,
	): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			const id = String(nextId++);
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(
					new Error(
						`RPC timeout waiting for ${method} after ${timeoutMs}ms (stderr: ${stderrBuffer.trim()})`,
					),
				);
			}, timeoutMs);
			pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
				timer,
			});
			sendRaw({ id, method, params });
		});

	const close = async (): Promise<void> => {
		try {
			child.stdin?.end();
		} catch {
			// Best-effort shutdown.
		}
		if (child.exitCode === null && !child.killed) {
			child.kill("SIGTERM");
			await new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {
						// Process already exited.
					}
					resolve();
				}, 3_000);
				child.once("exit", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	};

	return {
		request,
		close,
		stderr: () => stderrBuffer,
	};
};
