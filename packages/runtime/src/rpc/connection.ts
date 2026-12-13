import type {
	InitializeParams,
	RpcMessage,
	RpcRequest,
	RpcResponse,
	UiCapabilities,
} from "@codelia/protocol";
import { debugLog } from "../logger";

export type ConnectionCloseReason =
	| "resync_required"
	| "write_failed"
	| "input_closed";

/**
 * Ordered NDJSON output. A false return pauses writes until that write's
 * callback. The callback also reports completion for callers awaiting a write.
 */
export type RpcTransport = {
	write: (line: string, done: (error?: Error | null) => void) => boolean;
	close?: (reason: ConnectionCloseReason) => void;
};

export const createStdioTransport = (): RpcTransport => ({
	write: (line, done) => process.stdout.write(line, done),
	close: () => process.stdout.destroy(),
});

type Frame = {
	line: string;
	bytes: number;
	provisional: boolean;
	requestId?: string;
	done?: () => void;
};

type PendingUiRequest = {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timeout?: NodeJS.Timeout;
};

const isProvisional = (message: RpcMessage): boolean => {
	if (!("method" in message) || message.method !== "agent.event") return false;
	const params = message.params as { event?: { type?: string } } | undefined;
	const kind = params?.event?.type;
	return kind === "text.delta" || kind === "reasoning.delta";
};

export class ClientConnection {
	clientMode: InitializeParams["client_mode"];
	uiCapabilities: UiCapabilities | null = null;
	lastClientInfo: { name: string; version: string } | null = null;
	get canOpenLocalBrowser(): boolean | undefined {
		return this.isInputClosed || this.browserOpenDisabled
			? false
			: this.uiCapabilities?.can_open_local_browser;
	}

	/** A client that declares manual-only sign-in stays manual on this connection. */
	declareBrowserCapability(capabilities?: UiCapabilities): void {
		if (capabilities?.can_open_local_browser === false) {
			this.browserOpenDisabled = true;
		}
	}

	private queue: Frame[] = [];
	private queuedBytes = 0;
	private blocked?: Frame;
	private readonly pendingWrites = new Set<() => void>();
	private readonly pendingUiRequests = new Map<string, PendingUiRequest>();
	private uiRequestCounter = 0;
	private readonly inputLifetime = new AbortController();
	private browserOpenDisabled = false;
	private closeReason?: ConnectionCloseReason;
	private backpressureEvents = 0;
	private droppedDeltaEvents = 0;

	constructor(
		private readonly transport: RpcTransport,
		private readonly options: {
			maxDeltaQueuedFrames?: number;
			maxQueuedFrames?: number;
			maxQueuedBytes?: number;
			onClose?: (reason: ConnectionCloseReason) => void;
		} = {},
	) {}

	get isInputClosed(): boolean {
		return this.inputLifetime.signal.aborted;
	}

	get inputSignal(): AbortSignal {
		return this.inputLifetime.signal;
	}

	get stats() {
		return {
			backpressure_events: this.backpressureEvents,
			dropped_delta_events: this.droppedDeltaEvents,
		};
	}

	send(message: RpcMessage): void {
		this.enqueue(message);
	}

	sendAsync(message: RpcMessage): Promise<void> {
		return new Promise((resolve) => this.enqueue(message, resolve));
	}

	private enqueue(message: RpcMessage, done?: () => void): void {
		const requestId =
			"method" in message && "id" in message ? message.id : undefined;
		if (this.closeReason || (this.isInputClosed && requestId !== undefined)) {
			done?.();
			return;
		}
		const line = `${JSON.stringify(message)}\n`;
		const frame: Frame = {
			line,
			bytes: Buffer.byteLength(line),
			provisional: isProvisional(message),
			requestId,
			done,
		};
		if (!this.blocked) {
			this.write(frame);
			return;
		}
		const maxDeltaFrames = this.options.maxDeltaQueuedFrames ?? 256;
		const exceedsLimit = () =>
			this.queue.length >= (this.options.maxQueuedFrames ?? 4096) ||
			this.queuedBytes + frame.bytes >
				(this.options.maxQueuedBytes ?? 16 * 1024 * 1024);
		const exceedsDeltaLimit = () =>
			this.queue.length >= maxDeltaFrames || exceedsLimit();
		if (frame.provisional && exceedsDeltaLimit()) {
			this.dropDelta(frame);
			return;
		}
		while (!frame.provisional && exceedsDeltaLimit()) {
			const index = this.queue.findIndex((entry) => entry.provisional);
			if (index === -1) break;
			const [dropped] = this.queue.splice(index, 1);
			this.queuedBytes -= dropped.bytes;
			this.dropDelta(dropped);
		}
		if (exceedsLimit()) {
			done?.();
			this.close("resync_required");
			return;
		}
		this.queue.push(frame);
		this.queuedBytes += frame.bytes;
	}

	private dropDelta(frame: Frame): void {
		this.droppedDeltaEvents++;
		frame.done?.();
	}

	private write(frame: Frame): void {
		const { done } = frame;
		if (done) this.pendingWrites.add(done);
		let completed = false;
		try {
			const writable = this.transport.write(frame.line, (error) => {
				completed = true;
				if (done && this.pendingWrites.delete(done)) done();
				if (error) {
					this.close("write_failed");
				} else if (this.blocked === frame) {
					this.blocked = undefined;
					this.flush();
				}
			});
			if (!writable) {
				this.backpressureEvents++;
				if (!completed && !this.closeReason) this.blocked = frame;
			}
		} catch {
			this.close("write_failed");
		}
	}

	private flush(): void {
		while (!this.closeReason && !this.blocked) {
			const frame = this.queue.shift();
			if (!frame) return;
			this.queuedBytes -= frame.bytes;
			this.write(frame);
		}
	}

	close(reason: ConnectionCloseReason): void {
		if (this.closeReason) return;
		this.closeReason = reason;
		debugLog(`transport.closed reason=${reason}`);
		this.endInput();
		for (const frame of this.queue) {
			if (frame.provisional) this.dropDelta(frame);
			else frame.done?.();
		}
		this.queue = [];
		this.queuedBytes = 0;
		this.blocked = undefined;
		for (const done of this.pendingWrites) done();
		this.pendingWrites.clear();
		try {
			this.transport.close?.(reason);
		} catch {
			debugLog("transport.close failed");
		} finally {
			this.options.onClose?.(reason);
		}
	}

	/** Input EOF can leave the output open to flush existing replies. */
	endInput(): void {
		if (this.isInputClosed) return;
		this.clientMode = undefined;
		this.lastClientInfo = null;
		this.uiCapabilities = null;
		this.queue = this.queue.filter((frame) => {
			if (frame.requestId === undefined) return true;
			this.queuedBytes -= frame.bytes;
			frame.done?.();
			return false;
		});
		for (const pending of this.pendingUiRequests.values()) {
			clearTimeout(pending.timeout);
			pending.reject(new Error("client disconnected"));
		}
		this.pendingUiRequests.clear();
		this.inputLifetime.abort(new Error("client disconnected"));
	}

	nextUiRequestId(): string {
		return `ui_${++this.uiRequestCounter}`;
	}

	request(
		message: RpcRequest,
		timeoutMs?: number,
		onTimeout?: (wasSent: boolean) => void,
	): Promise<unknown> {
		if (this.isInputClosed)
			return Promise.reject(new Error("client disconnected"));
		const { id } = message;
		return new Promise((resolve, reject) => {
			const timeout = timeoutMs
				? setTimeout(() => {
						const wasSent = this.cancelUiRequest(
							id,
							new Error("ui request timed out"),
						);
						if (wasSent !== undefined) onTimeout?.(wasSent);
					}, timeoutMs)
				: undefined;
			this.pendingUiRequests.set(id, {
				resolve,
				reject,
				timeout,
			});
			try {
				this.send(message);
			} catch (error) {
				clearTimeout(timeout);
				this.pendingUiRequests.delete(id);
				reject(error);
			}
		});
	}

	/** Returns whether writing had started, or undefined for an inactive request. */
	cancelUiRequest(id: string, error: Error): boolean | undefined {
		const pending = this.pendingUiRequests.get(id);
		if (!pending) return undefined;
		clearTimeout(pending.timeout);
		this.pendingUiRequests.delete(id);
		const index = this.queue.findIndex((frame) => frame.requestId === id);
		if (index !== -1) {
			const [frame] = this.queue.splice(index, 1);
			this.queuedBytes -= frame.bytes;
			frame.done?.();
		}
		pending.reject(error);
		return index === -1;
	}

	resolveUiResponse(message: RpcResponse): boolean {
		const pending = this.pendingUiRequests.get(message.id);
		if (!pending) return false;
		clearTimeout(pending.timeout);
		this.pendingUiRequests.delete(message.id);
		if (message.error) pending.reject(new Error(message.error.message));
		else pending.resolve(message.result);
		return true;
	}
}
