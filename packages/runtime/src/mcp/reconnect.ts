const DEFAULT_BACKOFF_DELAYS_MS = [1_000, 2_000, 4_000] as const;
const DEFAULT_HEALTHY_RESET_MS = 60_000;
const DEFAULT_REFRESH_DEBOUNCE_MS = 200;

export type McpReconnectOptions = {
	delaysMs?: readonly number[];
	maxAutoAttempts?: number;
	healthyResetMs?: number;
	refreshDebounceMs?: number;
	nowMs?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

type ServerReconnectState = {
	consecutiveFailures: number;
	lastConnectedAtMs?: number;
	nextAllowedAtMs: number;
};

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> => {
	if (ms <= 0) return Promise.resolve();
	if (signal?.aborted) {
		return Promise.reject(
			signal.reason instanceof Error
				? signal.reason
				: new Error("MCP reconnect aborted"),
		);
	}
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(
				signal?.reason instanceof Error
					? signal.reason
					: new Error("MCP reconnect aborted"),
			);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
};

export class McpReconnectController {
	private readonly states = new Map<string, ServerReconnectState>();
	private readonly inFlight = new Map<string, Promise<unknown>>();
	private readonly sleepControllers = new Map<string, AbortController>();
	private readonly debounceTimers = new Map<
		string,
		ReturnType<typeof setTimeout>
	>();
	private readonly delaysMs: readonly number[];
	private readonly maxAutoAttempts: number;
	private readonly healthyResetMs: number;
	private readonly refreshDebounceMs: number;
	private readonly nowMs: () => number;
	private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

	constructor(options: McpReconnectOptions = {}) {
		this.delaysMs = options.delaysMs ?? DEFAULT_BACKOFF_DELAYS_MS;
		this.maxAutoAttempts = options.maxAutoAttempts ?? this.delaysMs.length;
		this.healthyResetMs = options.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS;
		this.refreshDebounceMs =
			options.refreshDebounceMs ?? DEFAULT_REFRESH_DEBOUNCE_MS;
		this.nowMs = options.nowMs ?? (() => Date.now());
		this.sleep = options.sleep ?? defaultSleep;
	}

	private getOrCreate(serverId: string): ServerReconnectState {
		let entry = this.states.get(serverId);
		if (!entry) {
			entry = { consecutiveFailures: 0, nextAllowedAtMs: 0 };
			this.states.set(serverId, entry);
		}
		return entry;
	}

	recordConnected(serverId: string): void {
		const entry = this.getOrCreate(serverId);
		entry.lastConnectedAtMs = this.nowMs();
	}

	recordCrash(serverId: string): void {
		const entry = this.getOrCreate(serverId);
		const now = this.nowMs();
		if (
			entry.lastConnectedAtMs !== undefined &&
			now - entry.lastConnectedAtMs >= this.healthyResetMs
		) {
			entry.consecutiveFailures = 0;
		}
		entry.lastConnectedAtMs = undefined;
	}

	reset(serverId: string): void {
		this.states.delete(serverId);
		this.cancelDebouncedRefresh(serverId);
		const controller = this.sleepControllers.get(serverId);
		if (controller) {
			controller.abort(new Error(`MCP reconnect reset (${serverId})`));
			this.sleepControllers.delete(serverId);
		}
	}

	async prepareAutoReconnect(
		serverId: string,
		signal?: AbortSignal,
	): Promise<{ allowed: true } | { allowed: false; reason: string }> {
		const entry = this.getOrCreate(serverId);
		if (entry.consecutiveFailures >= this.maxAutoAttempts) {
			return {
				allowed: false,
				reason: `MCP server '${serverId}' exceeded automatic reconnect limit (${this.maxAutoAttempts}). Run /mcp reload ${serverId} to retry.`,
			};
		}
		const attemptIndex = entry.consecutiveFailures;
		entry.consecutiveFailures += 1;
		const delay =
			this.delaysMs[Math.min(attemptIndex, this.delaysMs.length - 1)] ?? 0;
		const waitMs = Math.max(delay, entry.nextAllowedAtMs - this.nowMs());
		entry.nextAllowedAtMs = this.nowMs() + waitMs;
		if (waitMs > 0) {
			const controller = new AbortController();
			this.sleepControllers.set(serverId, controller);
			const onCallerAbort = () => controller.abort(signal?.reason);
			signal?.addEventListener("abort", onCallerAbort, { once: true });
			try {
				await this.sleep(waitMs, controller.signal);
			} finally {
				signal?.removeEventListener("abort", onCallerAbort);
				if (this.sleepControllers.get(serverId) === controller) {
					this.sleepControllers.delete(serverId);
				}
			}
		}
		return { allowed: true };
	}

	getInFlight<T>(key: string): Promise<T> | undefined {
		return this.inFlight.get(key) as Promise<T> | undefined;
	}

	runSingleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const existing = this.inFlight.get(key);
		if (existing) {
			return existing as Promise<T>;
		}
		const promise = Promise.resolve()
			.then(fn)
			.finally(() => {
				if (this.inFlight.get(key) === promise) {
					this.inFlight.delete(key);
				}
			});
		this.inFlight.set(key, promise);
		return promise;
	}

	scheduleDebouncedRefresh(serverId: string, fn: () => void): void {
		this.cancelDebouncedRefresh(serverId);
		const timer = setTimeout(() => {
			this.debounceTimers.delete(serverId);
			fn();
		}, this.refreshDebounceMs);
		this.debounceTimers.set(serverId, timer);
	}

	cancelDebouncedRefresh(serverId: string): void {
		const existing = this.debounceTimers.get(serverId);
		if (existing) {
			clearTimeout(existing);
			this.debounceTimers.delete(serverId);
		}
	}

	clearAll(): void {
		for (const timer of this.debounceTimers.values()) {
			clearTimeout(timer);
		}
		for (const controller of this.sleepControllers.values()) {
			controller.abort(new Error("MCP manager closed"));
		}
		this.sleepControllers.clear();
		this.debounceTimers.clear();
		this.states.clear();
	}
}
