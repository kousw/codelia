import {
	DEFAULT_MAX_PARALLEL_TOOLS,
	prepareToolInvocation,
	type Tool,
	type ToolCallConcurrency,
	type ToolSchedulingContext,
	type ToolSchedulingPolicy,
} from "@codelia/core";

export type ToolConcurrencyClassifier = (
	rawArgsJson: string,
	ctx: ToolSchedulingContext,
) => ToolCallConcurrency | Promise<ToolCallConcurrency>;

/**
 * Classifiers declared on unwrapped built-in tools. Never consulted directly
 * by `createToolSchedulingPolicy`: a tool becomes eligible for parallel
 * execution only after `propagateBuiltinToolConcurrency` attaches its gated
 * classifier to `effectiveClassifiers` via approval wrapping.
 */
const sourceClassifiers = new WeakMap<Tool, ToolConcurrencyClassifier>();
const effectiveClassifiers = new WeakMap<Tool, ToolConcurrencyClassifier>();

/**
 * Register a concurrency classifier by Tool object identity on an unwrapped
 * built-in tool. Unwrapped tools remain `"exclusive"` until propagated through
 * `tool-approval.ts` `wrap()`.
 */
export const registerToolConcurrency = (
	tool: Tool,
	classifier: ToolConcurrencyClassifier,
): Tool => {
	sourceClassifiers.set(tool, classifier);
	return tool;
};

/**
 * Register a concurrency classifier that validates `rawArgsJson` through the
 * tool's own `defineTool` Zod schema before classifying. Invalid JSON, schema
 * failures, or non-`defineTool` tools fail closed to `"exclusive"`.
 */
export const registerParsedToolConcurrency = <TInput>(
	tool: Tool,
	classify: (
		input: TInput,
		ctx: ToolSchedulingContext,
	) => ToolCallConcurrency | Promise<ToolCallConcurrency>,
): Tool =>
	registerToolConcurrency(tool, (raw, ctx) => {
		const prepared = prepareToolInvocation(tool, raw);
		if (!prepared) return "exclusive";
		return classify(prepared.input as TInput, ctx);
	});

/**
 * Propagate a verified built-in tool's concurrency classifier onto its
 * approval-wrapped counterpart, gated by a side-effect-free approval preflight.
 */
export const propagateBuiltinToolConcurrency = (
	source: Tool,
	wrapped: Tool,
	preflightImmediate?: (
		rawArgsJson: string,
		ctx: ToolSchedulingContext,
	) => boolean | Promise<boolean>,
): void => {
	const classifier = sourceClassifiers.get(source);
	if (!classifier) return;
	if (!preflightImmediate) {
		effectiveClassifiers.set(wrapped, classifier);
		return;
	}
	effectiveClassifiers.set(wrapped, async (raw, ctx) => {
		if (ctx.signal?.aborted) return "exclusive";
		const decision = await classifier(raw, ctx);
		if (decision === "exclusive" || ctx.signal?.aborted) return "exclusive";
		const immediate = await preflightImmediate(raw, ctx);
		if (ctx.signal?.aborted) return "exclusive";
		return immediate ? decision : "exclusive";
	});
};

export const createToolSchedulingPolicy = (
	options: { maxParallel?: number } = {},
): ToolSchedulingPolicy => ({
	maxParallel: options.maxParallel ?? DEFAULT_MAX_PARALLEL_TOOLS,
	classify: async (call, tool, ctx) => {
		if (ctx.signal?.aborted) return "exclusive";
		const classifier = effectiveClassifiers.get(tool);
		if (!classifier) return "exclusive";
		try {
			const decision = await classifier(call.function.arguments, ctx);
			return ctx.signal?.aborted ? "exclusive" : decision;
		} catch {
			// Classifier errors fail closed to exclusive serial execution.
			return "exclusive";
		}
	},
});
