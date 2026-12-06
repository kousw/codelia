import type { ToolCall } from "../types/llm";
import type { Tool } from "./tool";

export const DEFAULT_MAX_PARALLEL_TOOLS = 4;
export const HARD_MAX_PARALLEL_TOOLS = 8;

export type SharedToolCallConcurrency =
	| {
			readonly mode: "shared";
	  }
	| {
			readonly mode: "shared";
			/** Subgroup key (for example, "shell") with a tighter concurrency cap. */
			readonly group: string;
			/** Subgroup concurrency limit, clamped to [1, overallMaxParallel]. */
			readonly maxParallel: number;
	  };

export type ToolCallConcurrency =
	| "exclusive"
	| "shared"
	| SharedToolCallConcurrency;

export type ToolSchedulingContext = {
	readonly signal?: AbortSignal;
	/**
	 * Tool call IDs earlier in the current shared segment whose outputs have not
	 * yet been committed (for example, to cache stores).
	 */
	readonly precedingToolCallIds?: ReadonlySet<string>;
};

/**
 * Policy controlling whether consecutive tool calls in a single model turn may
 * execute concurrently.
 *
 * Contract for callers supplying a policy:
 * - Return `"shared"` (or `{ mode: "shared", ... }`) only for invocations that
 *   do not require interactive user confirmation and do not mutate shared state
 *   observed by sibling calls.
 * - `canExecuteTool` may be invoked concurrently for calls in the same shared
 *   segment before their `step_start` / `tool_call` events are yielded.
 * - `step_start` / `tool_call` / `tool_result` / `step_complete` events and
 *   history writes are still released strictly in original `toolCalls` order.
 * - Tools classified as shared must honor `ctx.signal` so sibling cancellation
 *   and turn cancellation drain promptly; callers canceling an active run
 *   should abort `options.signal`.
 */
export type ToolSchedulingPolicy = {
	classify: (
		call: ToolCall,
		tool: Tool,
		ctx: ToolSchedulingContext,
	) => ToolCallConcurrency | Promise<ToolCallConcurrency>;
	/** Maximum concurrent shared tool calls (default 4, capped at 8). */
	maxParallel?: number;
};

export type NormalizedToolCallConcurrency =
	| { readonly mode: "exclusive" }
	| { readonly mode: "shared" }
	| {
			readonly mode: "shared";
			readonly group: string;
			readonly maxParallel: number;
	  };

export const resolveMaxParallelTools = (value?: number): number => {
	if (value === undefined) return DEFAULT_MAX_PARALLEL_TOOLS;
	if (!Number.isFinite(value)) return 1;
	const floored = Math.floor(value);
	if (floored <= 1) return 1;
	return Math.min(HARD_MAX_PARALLEL_TOOLS, floored);
};

export const normalizeToolCallConcurrency = (
	value: unknown,
): NormalizedToolCallConcurrency => {
	if (value === "shared") return { mode: "shared" };
	if (
		typeof value === "object" &&
		value !== null &&
		(value as { mode?: unknown }).mode === "shared"
	) {
		const rawGroup = (value as { group?: unknown }).group;
		const rawMaxParallel = (value as { maxParallel?: unknown }).maxParallel;
		if (rawGroup === undefined && rawMaxParallel === undefined) {
			return { mode: "shared" };
		}
		// Subgroup cap requires both a non-empty group name and a positive finite limit.
		if (typeof rawGroup !== "string" || rawGroup.trim().length === 0) {
			return { mode: "exclusive" };
		}
		if (
			typeof rawMaxParallel !== "number" ||
			!Number.isFinite(rawMaxParallel) ||
			Math.floor(rawMaxParallel) < 1
		) {
			return { mode: "exclusive" };
		}
		return {
			mode: "shared",
			group: rawGroup.trim(),
			maxParallel: Math.floor(rawMaxParallel),
		};
	}
	return { mode: "exclusive" };
};
