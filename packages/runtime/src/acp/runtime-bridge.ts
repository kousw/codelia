import { PassThrough } from "node:stream";
import type {
	RpcMessage,
	RpcNotification,
	RpcRequest,
	RpcResponse,
} from "@codelia/protocol";
import type { SandboxMode } from "@codelia/shared-types";
import type { RuntimeOptions } from "../environment";
import type { RpcTransport } from "../rpc/connection";
import { startRuntime } from "../runtime";

export type RuntimeClientMessageHandler = {
	onNotification: (notification: RpcNotification) => void;
	onServerRequest: (request: RpcRequest) => void;
	onClose?: (reason: string) => void;
};

export type RuntimeBridge = {
	request: <T = unknown>(method: string, params?: unknown) => Promise<T>;
	notify: (method: string, params?: unknown) => void;
	reply: (response: RpcResponse) => void;
	close: () => void;
	setHandler: (handler: RuntimeClientMessageHandler) => void;
};

export type RuntimeBridgeConnectOptions = {
	workingDir: string;
	sandboxMode?: SandboxMode;
	sandboxModeSource?: "cli";
	initialSessionId?: string;
	runtimeOptions?: Omit<
		RuntimeOptions,
		| "input"
		| "transport"
		| "workingDir"
		| "sandboxMode"
		| "sandboxModeSource"
		| "initialSessionId"
		| "registerProcessSignalHandlers"
	>;
};

export type RuntimeBridgeFactory = (
	options: RuntimeBridgeConnectOptions,
) => Promise<RuntimeBridge>;

const isRpcResponse = (value: unknown): value is RpcResponse =>
	typeof value === "object" &&
	value !== null &&
	(value as Record<string, unknown>).jsonrpc === "2.0" &&
	"id" in value &&
	!("method" in value);

const isRpcRequest = (value: unknown): value is RpcRequest =>
	typeof value === "object" &&
	value !== null &&
	(value as Record<string, unknown>).jsonrpc === "2.0" &&
	typeof (value as Record<string, unknown>).method === "string" &&
	"id" in value;

const isRpcNotification = (value: unknown): value is RpcNotification =>
	typeof value === "object" &&
	value !== null &&
	(value as Record<string, unknown>).jsonrpc === "2.0" &&
	typeof (value as Record<string, unknown>).method === "string" &&
	!("id" in value);

export const createInProcessRuntimeBridge: RuntimeBridgeFactory = async (
	options,
): Promise<RuntimeBridge> => {
	const input = new PassThrough();
	let nextId = 0;
	let closed = false;
	let buffer = "";
	let handler: RuntimeClientMessageHandler | null = null;
	const pending = new Map<
		string,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();

	const rejectAllPending = (reason: string): void => {
		const error = new Error(reason);
		for (const entry of pending.values()) {
			entry.reject(error);
		}
		pending.clear();
	};

	const dispatchLine = (line: string): void => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (isRpcResponse(parsed)) {
			const entry = pending.get(String(parsed.id));
			if (!entry) return;
			pending.delete(String(parsed.id));
			if (parsed.error) {
				const err = new Error(parsed.error.message) as Error & {
					code?: number;
					data?: unknown;
				};
				err.code = parsed.error.code;
				err.data = parsed.error.data;
				entry.reject(err);
			} else {
				entry.resolve(parsed.result);
			}
			return;
		}
		if (isRpcRequest(parsed)) {
			handler?.onServerRequest(parsed);
			return;
		}
		if (isRpcNotification(parsed)) {
			handler?.onNotification(parsed);
		}
	};

	const transport: RpcTransport = {
		write: (line, done) => {
			buffer += line;
			let nl = buffer.indexOf("\n");
			while (nl >= 0) {
				const frame = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (frame.length > 0) {
					dispatchLine(frame);
				}
				nl = buffer.indexOf("\n");
			}
			done(null);
			return true;
		},
		close: (reason) => {
			if (closed) return;
			closed = true;
			rejectAllPending(`Runtime connection closed (${reason})`);
			handler?.onClose?.(reason);
		},
	};

	await startRuntime({
		...(options.runtimeOptions ?? {}),
		workingDir: options.workingDir,
		...(options.sandboxMode ? { sandboxMode: options.sandboxMode } : {}),
		...(options.sandboxModeSource
			? { sandboxModeSource: options.sandboxModeSource }
			: {}),
		...(options.initialSessionId
			? { initialSessionId: options.initialSessionId }
			: {}),
		registerProcessSignalHandlers: false,
		input,
		transport,
	});

	const writeMessage = (message: RpcMessage): void => {
		if (closed) {
			throw new Error("Runtime bridge is closed");
		}
		input.write(`${JSON.stringify(message)}\n`);
	};

	return {
		request: <T = unknown>(method: string, params?: unknown): Promise<T> => {
			if (closed) {
				return Promise.reject(new Error("Runtime bridge is closed"));
			}
			const id = `acp_rt_${++nextId}`;
			return new Promise<T>((resolve, reject) => {
				pending.set(id, {
					resolve: resolve as (value: unknown) => void,
					reject,
				});
				try {
					writeMessage({
						jsonrpc: "2.0",
						id,
						method,
						...(params !== undefined ? { params } : {}),
					});
				} catch (error) {
					pending.delete(id);
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			});
		},
		notify: (method: string, params?: unknown): void => {
			writeMessage({
				jsonrpc: "2.0",
				method,
				...(params !== undefined ? { params } : {}),
			});
		},
		reply: (response: RpcResponse): void => {
			writeMessage(response);
		},
		close: (): void => {
			if (closed) return;
			closed = true;
			rejectAllPending("Runtime bridge closed");
			input.end();
		},
		setHandler: (nextHandler: RuntimeClientMessageHandler): void => {
			handler = nextHandler;
		},
	};
};
