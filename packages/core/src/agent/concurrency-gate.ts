type GateWaiter = {
	readonly index: number;
	readonly group?: string;
	readonly onAcquire: () => void;
	readonly onCancel: () => void;
	cleanup?: () => void;
	settled: boolean;
};

/**
 * Bounded concurrency coordinator supporting an overall cap plus optional
 * per-group caps (resolved to a single consistent cap per group).
 */
export class ConcurrencyGate {
	private active = 0;
	private readonly activeByGroup = new Map<string, number>();
	private readonly groupLimits = new Map<string, number>();
	private readonly queue: GateWaiter[] = [];
	private cancelledAfterIndex = Number.POSITIVE_INFINITY;

	constructor(
		private readonly maxParallel: number,
		groupLimits?: ReadonlyMap<string, number>,
	) {
		if (groupLimits) {
			for (const [group, limit] of groupLimits) {
				this.groupLimits.set(
					group,
					Math.max(1, Math.min(maxParallel, Math.floor(limit))),
				);
			}
		}
	}

	private canAcquire(group?: string): boolean {
		if (this.active >= this.maxParallel) return false;
		if (group !== undefined) {
			const groupLimit = this.groupLimits.get(group);
			if (
				groupLimit !== undefined &&
				(this.activeByGroup.get(group) ?? 0) >= groupLimit
			) {
				return false;
			}
		}
		return true;
	}

	private claim(group?: string): void {
		this.active += 1;
		if (group !== undefined) {
			this.activeByGroup.set(group, (this.activeByGroup.get(group) ?? 0) + 1);
		}
	}

	private pump(): void {
		for (let i = 0; i < this.queue.length; ) {
			const waiter = this.queue[i];
			if (waiter.settled) {
				this.queue.splice(i, 1);
				continue;
			}
			if (waiter.index > this.cancelledAfterIndex) {
				this.queue.splice(i, 1);
				waiter.settled = true;
				waiter.cleanup?.();
				waiter.onCancel();
				continue;
			}
			if (!this.canAcquire(waiter.group)) {
				i += 1;
				continue;
			}
			this.queue.splice(i, 1);
			waiter.settled = true;
			waiter.cleanup?.();
			this.claim(waiter.group);
			waiter.onAcquire();
		}
	}

	/** Prevent any waiter with `index > stopIndex` from ever starting. */
	cancelAfter(stopIndex: number): void {
		if (stopIndex < this.cancelledAfterIndex) {
			this.cancelledAfterIndex = stopIndex;
		}
		for (let i = 0; i < this.queue.length; ) {
			const waiter = this.queue[i];
			if (waiter.settled) {
				this.queue.splice(i, 1);
				continue;
			}
			if (waiter.index > this.cancelledAfterIndex) {
				this.queue.splice(i, 1);
				waiter.settled = true;
				waiter.cleanup?.();
				waiter.onCancel();
				continue;
			}
			i += 1;
		}
	}

	schedule(
		index: number,
		group: string | undefined,
		signal: AbortSignal,
		onAcquire: () => void,
		onCancel: () => void,
	): void {
		if (signal.aborted || index > this.cancelledAfterIndex) {
			onCancel();
			return;
		}
		if (this.canAcquire(group)) {
			this.claim(group);
			onAcquire();
			return;
		}
		const waiter: GateWaiter = {
			index,
			group,
			onAcquire,
			onCancel,
			settled: false,
		};
		this.queue.push(waiter);
		const abortListener = () => {
			if (waiter.settled) return;
			waiter.settled = true;
			const pos = this.queue.indexOf(waiter);
			if (pos >= 0) this.queue.splice(pos, 1);
			waiter.onCancel();
		};
		waiter.cleanup = () => {
			signal.removeEventListener("abort", abortListener);
		};
		signal.addEventListener("abort", abortListener, { once: true });
		if (signal.aborted) {
			abortListener();
		}
	}

	release(group?: string): void {
		if (this.active > 0) {
			this.active -= 1;
		}
		if (group !== undefined) {
			const current = this.activeByGroup.get(group) ?? 0;
			if (current <= 1) {
				this.activeByGroup.delete(group);
			} else {
				this.activeByGroup.set(group, current - 1);
			}
		}
		this.pump();
	}
}
