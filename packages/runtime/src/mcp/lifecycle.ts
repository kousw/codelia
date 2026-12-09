import type { McpListResult } from "@codelia/protocol";
import type { McpToolDescriptor } from "./tooling";

const MAX_REMINDER_NAMES_PER_GROUP = 10;
const MAX_TRACKED_REMINDER_NAMES_PER_GROUP = 64;
const MAX_REMINDER_BYTES = 4096;
const MAX_PENDING_REMINDER_SERVERS = 32;

export type McpCatalogChangeEvent = {
	serverId: string;
	added: string[];
	removed: string[];
	updated: string[];
	eagerAffected: boolean;
};

export type McpReloadOutcome = {
	result: McpListResult;
	reloaded: string[];
	eagerAffected: boolean;
};

export type McpToolDiff = {
	added: string[];
	removed: string[];
	updated: string[];
};

export class McpServerBusyError extends Error {
	readonly code = "mcp_server_busy";

	constructor(serverId: string, inFlightCalls: number) {
		super(
			`MCP server '${serverId}' has ${inFlightCalls} active tool call(s) in flight; retry reload after they finish.`,
		);
		this.name = "McpServerBusyError";
	}
}

export class McpUnknownServerError extends Error {
	readonly code = "mcp_unknown_server";

	constructor(serverId: string) {
		super(`Unknown MCP server: ${serverId}`);
		this.name = "McpUnknownServerError";
	}
}

export const sanitizeMcpText = (value: string, maxChars = 128): string => {
	let out = "";
	let lastSpace = false;
	for (const char of value) {
		const code = char.charCodeAt(0);
		if (code < 0x20 || code === 0x7f) {
			if (!lastSpace) {
				out += " ";
				lastSpace = true;
			}
		} else {
			out += char;
			lastSpace = char === " ";
		}
		if (out.length >= maxChars) break;
	}
	return out.trim();
};

export const xmlEscapeMcp = (value: string): string =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");

const descriptorFingerprint = (tool: McpToolDescriptor): string =>
	JSON.stringify([
		tool.name,
		tool.description ?? "",
		tool.inputSchema ?? null,
		tool.annotations ?? null,
	]);

export const diffToolDescriptors = (
	previous: readonly McpToolDescriptor[],
	next: readonly McpToolDescriptor[],
): McpToolDiff => {
	const prevByName = new Map(
		previous.map((tool) => [tool.name, descriptorFingerprint(tool)]),
	);
	const nextByName = new Map(
		next.map((tool) => [tool.name, descriptorFingerprint(tool)]),
	);
	const added: string[] = [];
	const removed: string[] = [];
	const updated: string[] = [];
	for (const [name, fp] of nextByName) {
		const prevFp = prevByName.get(name);
		if (prevFp === undefined) added.push(name);
		else if (prevFp !== fp) updated.push(name);
	}
	for (const name of prevByName.keys()) {
		if (!nextByName.has(name)) removed.push(name);
	}
	added.sort();
	removed.sort();
	updated.sort();
	return { added, removed, updated };
};

export const hasToolDiffChanges = (diff: McpToolDiff): boolean =>
	diff.added.length > 0 || diff.removed.length > 0 || diff.updated.length > 0;

type PendingReminderGroup = {
	names: Set<string>;
	overflow: number;
};

type PendingServerDiff = {
	added: PendingReminderGroup;
	removed: PendingReminderGroup;
	updated: PendingReminderGroup;
};

const createPendingReminderGroup = (): PendingReminderGroup => ({
	names: new Set(),
	overflow: 0,
});

const groupTotal = (group: PendingReminderGroup): number =>
	group.names.size + group.overflow;

const addToPendingReminderGroup = (
	group: PendingReminderGroup,
	normalizedName: string,
): void => {
	if (normalizedName.length === 0) {
		group.overflow += 1;
		return;
	}
	if (group.names.has(normalizedName)) return;
	if (group.names.size < MAX_TRACKED_REMINDER_NAMES_PER_GROUP) {
		group.names.add(normalizedName);
		return;
	}
	group.overflow += 1;
};

const formatSanitizedReminder = (
	serverId: string,
	diff: PendingServerDiff,
): string => {
	const safeServer = xmlEscapeMcp(sanitizeMcpText(serverId, 64));
	const cap = (group: PendingReminderGroup): string => {
		const sorted = Array.from(group.names)
			.map((name) => xmlEscapeMcp(name))
			.sort();
		const total = sorted.length + group.overflow;
		if (sorted.length === 0) {
			return `${total} tool(s)`;
		}
		if (total <= MAX_REMINDER_NAMES_PER_GROUP) {
			return sorted.join(", ");
		}
		const shown = sorted.slice(0, MAX_REMINDER_NAMES_PER_GROUP);
		return `${shown.join(", ")} (+${total - shown.length} more)`;
	};
	const parts: string[] = [];
	if (groupTotal(diff.added) > 0) parts.push(`added: ${cap(diff.added)}`);
	if (groupTotal(diff.updated) > 0) parts.push(`updated: ${cap(diff.updated)}`);
	if (groupTotal(diff.removed) > 0) parts.push(`removed: ${cap(diff.removed)}`);
	const full = `<system-reminder type="mcp.tools.changed">\nMCP server "${safeServer}" updated its tool list (${parts.join("; ")}). Use tool_search before calling newly added or updated tools.\n</system-reminder>`;
	if (Buffer.byteLength(full, "utf8") <= MAX_REMINDER_BYTES) {
		return full;
	}
	return `<system-reminder type="mcp.tools.changed">\nMCP server "${safeServer}" updated its tool list (added=${groupTotal(diff.added)}, updated=${groupTotal(diff.updated)}, removed=${groupTotal(diff.removed)}). Use tool_search before calling newly added or updated tools.\n</system-reminder>`;
};

/**
 * Coalesces pending catalog-change reminders per server with XML escaping
 * and strict byte/server/per-group caps so untrusted servers cannot inject
 * markup or grow the queue unboundedly while idle.
 */
export class McpReminderAccumulator {
	private readonly byServer = new Map<string, PendingServerDiff>();

	record(serverId: string, diff: McpToolDiff): void {
		if (!hasToolDiffChanges(diff)) return;
		let entry = this.byServer.get(serverId);
		if (!entry) {
			if (this.byServer.size >= MAX_PENDING_REMINDER_SERVERS) {
				const oldestKey = this.byServer.keys().next().value;
				if (oldestKey !== undefined) {
					this.byServer.delete(oldestKey);
				}
			}
			entry = {
				added: createPendingReminderGroup(),
				removed: createPendingReminderGroup(),
				updated: createPendingReminderGroup(),
			};
			this.byServer.set(serverId, entry);
		}
		for (const rawName of diff.added) {
			const name = sanitizeMcpText(rawName, 128);
			if (name.length > 0) {
				entry.removed.names.delete(name);
			}
			addToPendingReminderGroup(entry.added, name);
		}
		for (const rawName of diff.updated) {
			const name = sanitizeMcpText(rawName, 128);
			if (name.length > 0) {
				entry.removed.names.delete(name);
			}
			if (name.length === 0 || !entry.added.names.has(name)) {
				addToPendingReminderGroup(entry.updated, name);
			}
		}
		for (const rawName of diff.removed) {
			const name = sanitizeMcpText(rawName, 128);
			if (name.length > 0) {
				entry.added.names.delete(name);
				entry.updated.names.delete(name);
			}
			addToPendingReminderGroup(entry.removed, name);
		}
	}

	clearServer(serverId: string): void {
		this.byServer.delete(serverId);
	}

	clearAll(): void {
		this.byServer.clear();
	}

	drain(): string[] {
		if (this.byServer.size === 0) return [];
		const reminders: string[] = [];
		for (const [serverId, diff] of this.byServer.entries()) {
			if (
				groupTotal(diff.added) === 0 &&
				groupTotal(diff.removed) === 0 &&
				groupTotal(diff.updated) === 0
			) {
				continue;
			}
			reminders.push(formatSanitizedReminder(serverId, diff));
		}
		this.byServer.clear();
		return reminders;
	}
}

export const raceWithAbort = <T>(
	promise: Promise<T>,
	signal?: AbortSignal,
): Promise<T> => {
	if (!signal) return promise;
	if (signal.aborted) {
		return Promise.reject(
			signal.reason instanceof Error
				? signal.reason
				: new Error("MCP operation aborted"),
		);
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			reject(
				signal.reason instanceof Error
					? signal.reason
					: new Error("MCP operation aborted"),
			);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
};

/**
 * Coordinates per-server serialization, monotonic config generations,
 * active in-flight tool call counts, and dirty refresh coalescing.
 */
export class McpServerLifecycleCoordinator {
	private readonly queues = new Map<string, Promise<void>>();
	private readonly generations = new Map<string, number>();
	private readonly inFlightCalls = new Map<string, number>();
	private readonly refreshRunning = new Set<string>();
	private readonly refreshDirty = new Set<string>();

	getGeneration(serverId: string): number {
		return this.generations.get(serverId) ?? 0;
	}

	bumpGeneration(serverId: string): number {
		const next = this.getGeneration(serverId) + 1;
		this.generations.set(serverId, next);
		return next;
	}

	isCurrentGeneration(serverId: string, expected: number): boolean {
		return this.getGeneration(serverId) === expected;
	}

	runSerialized<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.queues.get(serverId) ?? Promise.resolve();
		const next = previous.then(fn, fn);
		const tail = next.then(
			() => undefined,
			() => undefined,
		);
		this.queues.set(serverId, tail);
		void tail.finally(() => {
			if (this.queues.get(serverId) === tail) {
				this.queues.delete(serverId);
			}
		});
		return next;
	}

	beginCall(serverId: string): () => void {
		const current = this.inFlightCalls.get(serverId) ?? 0;
		this.inFlightCalls.set(serverId, current + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = (this.inFlightCalls.get(serverId) ?? 1) - 1;
			if (next <= 0) {
				this.inFlightCalls.delete(serverId);
			} else {
				this.inFlightCalls.set(serverId, next);
			}
		};
	}

	getInFlightCalls(serverId: string): number {
		return this.inFlightCalls.get(serverId) ?? 0;
	}

	isRefreshRunning(serverId: string): boolean {
		return this.refreshRunning.has(serverId);
	}

	setRefreshRunning(serverId: string, running: boolean): void {
		if (running) {
			this.refreshRunning.add(serverId);
		} else {
			this.refreshRunning.delete(serverId);
		}
	}

	markRefreshDirty(serverId: string): void {
		this.refreshDirty.add(serverId);
	}

	consumeRefreshDirty(serverId: string): boolean {
		return this.refreshDirty.delete(serverId);
	}

	isRefreshDirty(serverId: string): boolean {
		return this.refreshDirty.has(serverId);
	}

	clearServer(serverId: string): void {
		this.refreshDirty.delete(serverId);
	}

	clearAll(): void {
		this.refreshDirty.clear();
		this.refreshRunning.clear();
		this.inFlightCalls.clear();
	}
}
