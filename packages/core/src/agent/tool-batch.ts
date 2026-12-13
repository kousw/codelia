import {
	normalizeToolCallConcurrency,
	resolveMaxParallelTools,
	type ToolSchedulingPolicy,
} from "../tools/scheduling";
import type { Tool, ToolExecution } from "../tools/tool";
import type { AgentEvent } from "../types/events";
import type { ToolCall } from "../types/llm";
import type { ToolPermissionHook } from "../types/permissions";
import { ConcurrencyGate } from "./concurrency-gate";
import {
	buildToolStartEvents,
	commitExecutionError,
	commitExecutionSuccess,
	type PlannedToolItem,
	type ToolCommitDeps,
} from "./tool-commit";
import { executeToolCall } from "./tool-execution";

export type ToolCallBatchInput = ToolCommitDeps & {
	toolCalls: readonly ToolCall[];
	tools: Tool[];
	startingStepNumber: number;
	signal?: AbortSignal;
	canExecuteTool?: ToolPermissionHook;
	toolScheduling?: ToolSchedulingPolicy;
	monotonicNowMs: () => number;
	throwIfAborted: (signal?: AbortSignal) => void;
};

type PlannedSegment =
	| { readonly mode: "exclusive"; readonly item: PlannedToolItem }
	| {
			readonly mode: "shared";
			readonly items: PlannedToolItem[];
			readonly trailingExclusiveIndex?: number;
	  };

type ParallelSlotOutcome =
	| {
			readonly kind: "ok";
			readonly execution: ToolExecution;
			readonly durationMs: number;
	  }
	| {
			readonly kind: "error";
			readonly error: unknown;
			readonly durationMs: number;
	  }
	| {
			readonly kind: "skipped";
	  };

type ParallelSlot = {
	readonly index: number;
	readonly item: PlannedToolItem;
	readonly abortController: AbortController;
	status: "queued" | "running" | "settled" | "skipped";
	outcome?: ParallelSlotOutcome;
	readonly settledPromise: Promise<void>;
	resolveSettled: () => void;
};

const elapsedMilliseconds = (
	startedAt: number,
	monotonicNowMs: () => number,
): number => Math.max(0, Math.round(monotonicNowMs() - startedAt));

const classifyToolCall = async (
	toolCall: ToolCall,
	tools: Tool[],
	policy: ToolSchedulingPolicy | undefined,
	signal?: AbortSignal,
	precedingToolCallIds?: ReadonlySet<string>,
) => {
	if (!policy) return { mode: "exclusive" as const };
	const tool = tools.find(
		(candidate) => candidate.name === toolCall.function.name,
	);
	if (!tool) return { mode: "exclusive" as const };
	try {
		const decision = await policy.classify(toolCall, tool, {
			...(signal ? { signal } : {}),
			...(precedingToolCallIds ? { precedingToolCallIds } : {}),
		});
		return normalizeToolCallConcurrency(decision);
	} catch {
		// Classification failures fail closed to exclusive serial execution.
		return { mode: "exclusive" as const };
	}
};

const toPlannedItem = (
	toolCall: ToolCall,
	stepNumber: number,
	classification: ReturnType<typeof normalizeToolCallConcurrency>,
): PlannedToolItem =>
	classification.mode === "shared" && "group" in classification
		? {
				toolCall,
				stepNumber,
				group: classification.group,
				groupMaxParallel: classification.maxParallel,
			}
		: { toolCall, stepNumber };

const planNextSegment = async (
	toolCalls: readonly ToolCall[],
	startIndex: number,
	startingStepNumber: number,
	tools: Tool[],
	policy: ToolSchedulingPolicy | undefined,
	maxParallel: number,
	forcedExclusive: boolean,
	signal?: AbortSignal,
): Promise<PlannedSegment> => {
	const firstCall = toolCalls[startIndex];
	const firstStepNumber = startingStepNumber + startIndex + 1;
	if (!policy || maxParallel <= 1 || forcedExclusive || signal?.aborted) {
		return {
			mode: "exclusive",
			item: { toolCall: firstCall, stepNumber: firstStepNumber },
		};
	}

	const firstClassification = await classifyToolCall(
		firstCall,
		tools,
		policy,
		signal,
	);
	if (firstClassification.mode !== "shared") {
		return {
			mode: "exclusive",
			item: { toolCall: firstCall, stepNumber: firstStepNumber },
		};
	}

	const items: PlannedToolItem[] = [
		toPlannedItem(firstCall, firstStepNumber, firstClassification),
	];
	const precedingToolCallIds = new Set<string>([firstCall.id]);
	let trailingExclusiveIndex: number | undefined;

	for (let index = startIndex + 1; index < toolCalls.length; index += 1) {
		if (signal?.aborted) break;
		const call = toolCalls[index];
		const classification = await classifyToolCall(
			call,
			tools,
			policy,
			signal,
			precedingToolCallIds,
		);
		if (classification.mode !== "shared") {
			// Carry forward this classification so the boundary call is not
			// re-classified (and potentially flipped if classification was transient).
			trailingExclusiveIndex = index;
			break;
		}
		items.push(
			toPlannedItem(call, startingStepNumber + index + 1, classification),
		);
		precedingToolCallIds.add(call.id);
	}

	return {
		mode: "shared",
		items,
		...(trailingExclusiveIndex !== undefined ? { trailingExclusiveIndex } : {}),
	};
};

const computeGroupLimits = (
	items: readonly PlannedToolItem[],
	overallMaxParallel: number,
): Map<string, number> => {
	const limits = new Map<string, number>();
	for (const item of items) {
		if (item.group === undefined || item.groupMaxParallel === undefined) {
			continue;
		}
		const bounded = Math.max(
			1,
			Math.min(overallMaxParallel, item.groupMaxParallel),
		);
		const existing = limits.get(item.group);
		limits.set(
			item.group,
			existing === undefined ? bounded : Math.min(existing, bounded),
		);
	}
	return limits;
};

async function* executeExclusiveItem(
	item: PlannedToolItem,
	input: ToolCallBatchInput,
): AsyncGenerator<AgentEvent, boolean> {
	const [stepStartEvent, toolCallEvent] = buildToolStartEvents(
		item,
		input.tools,
	);
	yield stepStartEvent;
	yield toolCallEvent;

	const monotonicStartedAt = input.monotonicNowMs();
	let doneFallback: { finalMessage?: string } | undefined;
	try {
		input.throwIfAborted(input.signal);
		const execution = await executeToolCall({
			toolCall: item.toolCall,
			tools: input.tools,
			...(input.signal ? { signal: input.signal } : {}),
			...(input.canExecuteTool ? { canExecuteTool: input.canExecuteTool } : {}),
		});
		const durationMs = elapsedMilliseconds(
			monotonicStartedAt,
			input.monotonicNowMs,
		);
		if (execution.done) {
			doneFallback = { finalMessage: execution.finalMessage };
		}
		return yield* commitExecutionSuccess(item, execution, durationMs, input);
	} catch (error) {
		const durationMs = elapsedMilliseconds(
			monotonicStartedAt,
			input.monotonicNowMs,
		);
		return yield* commitExecutionError(
			item,
			error,
			durationMs,
			input,
			doneFallback,
		);
	}
}

async function* executeParallelSegment(
	items: readonly PlannedToolItem[],
	maxParallel: number,
	input: ToolCallBatchInput,
): AsyncGenerator<AgentEvent, boolean> {
	const parentSignal = input.signal;
	const groupLimits = computeGroupLimits(items, maxParallel);
	const gate = new ConcurrencyGate(maxParallel, groupLimits);
	const slots: ParallelSlot[] = items.map((item, index) => {
		let resolveSettled!: () => void;
		const settledPromise = new Promise<void>((resolve) => {
			resolveSettled = resolve;
		});
		return {
			index,
			item,
			abortController: new AbortController(),
			status: "queued",
			settledPromise,
			resolveSettled,
		};
	});

	const abortSlotsAfter = (afterIndex: number, reason?: unknown): void => {
		gate.cancelAfter(afterIndex);
		for (let i = afterIndex + 1; i < slots.length; i += 1) {
			const slot = slots[i];
			if (slot.status !== "settled" && slot.status !== "skipped") {
				slot.abortController.abort(reason);
			}
		}
	};

	const onParentAbort = () => {
		abortSlotsAfter(-1, parentSignal?.reason);
	};

	const drainUnfinishedSlots = async (reason?: unknown): Promise<void> => {
		abortSlotsAfter(-1, reason);
		await Promise.allSettled(slots.map((slot) => slot.settledPromise));
	};

	try {
		if (parentSignal) {
			if (parentSignal.aborted) {
				onParentAbort();
			} else {
				parentSignal.addEventListener("abort", onParentAbort, { once: true });
			}
		}

		for (const slot of slots) {
			gate.schedule(
				slot.index,
				slot.item.group,
				slot.abortController.signal,
				() => {
					if (slot.abortController.signal.aborted) {
						slot.status = "skipped";
						slot.outcome = { kind: "skipped" };
						slot.resolveSettled();
						gate.release(slot.item.group);
						return;
					}
					slot.status = "running";
					let monotonicStartedAt: number;
					try {
						monotonicStartedAt = input.monotonicNowMs();
					} catch (error) {
						slot.outcome = { kind: "error", error, durationMs: 0 };
						slot.status = "settled";
						slot.resolveSettled();
						gate.release(slot.item.group);
						return;
					}
					void (async () => {
						try {
							const execution = await executeToolCall({
								toolCall: slot.item.toolCall,
								tools: input.tools,
								signal: slot.abortController.signal,
								...(input.canExecuteTool
									? { canExecuteTool: input.canExecuteTool }
									: {}),
							});
							if (execution.done) {
								// Prevent queued later siblings from starting when this
								// slot releases its gate capacity, and abort already-running
								// later siblings without disturbing earlier slots (< index).
								abortSlotsAfter(slot.index);
							}
							slot.outcome = {
								kind: "ok",
								execution,
								durationMs: elapsedMilliseconds(
									monotonicStartedAt,
									input.monotonicNowMs,
								),
							};
						} catch (error) {
							slot.outcome = {
								kind: "error",
								error,
								durationMs: elapsedMilliseconds(
									monotonicStartedAt,
									input.monotonicNowMs,
								),
							};
						} finally {
							slot.status = "settled";
							slot.resolveSettled();
							gate.release(slot.item.group);
						}
					})();
				},
				() => {
					slot.status = "skipped";
					slot.outcome = { kind: "skipped" };
					slot.resolveSettled();
				},
			);
		}

		let sawSkipped = false;
		for (const slot of slots) {
			if (slot.status === "skipped") {
				sawSkipped = true;
				continue;
			}
			if (slot.status === "queued" && slot.abortController.signal.aborted) {
				await slot.settledPromise;
				sawSkipped = true;
				continue;
			}

			const [stepStartEvent, toolCallEvent] = buildToolStartEvents(
				slot.item,
				input.tools,
			);
			yield stepStartEvent;
			yield toolCallEvent;

			await slot.settledPromise;
			const outcome = slot.outcome;
			if (!outcome || outcome.kind === "skipped") {
				sawSkipped = true;
				continue;
			}

			if (outcome.kind === "ok") {
				const doneFallback = outcome.execution.done
					? { finalMessage: outcome.execution.finalMessage }
					: undefined;
				try {
					if (outcome.execution.done) {
						await drainUnfinishedSlots();
					}
					const finished = yield* commitExecutionSuccess(
						slot.item,
						outcome.execution,
						outcome.durationMs,
						input,
					);
					if (finished) return true;
				} catch (error) {
					const finished = yield* commitExecutionError(
						slot.item,
						error,
						outcome.durationMs,
						input,
						doneFallback,
					);
					if (finished) return true;
				}
			} else {
				yield* commitExecutionError(
					slot.item,
					outcome.error,
					outcome.durationMs,
					input,
				);
			}
		}

		// Always surface parent cancellation after recording any already-started
		// calls in original order (even when all slots were running or some were skipped).
		input.throwIfAborted(parentSignal);
		if (sawSkipped) {
			throw new Error("Tool batch slot was unexpectedly skipped");
		}
		return false;
	} finally {
		if (parentSignal) {
			parentSignal.removeEventListener("abort", onParentAbort);
		}
		await drainUnfinishedSlots(parentSignal?.reason);
	}
}

export async function* executeToolCallBatch(
	input: ToolCallBatchInput,
): AsyncGenerator<AgentEvent, boolean> {
	const maxParallel = resolveMaxParallelTools(
		input.toolScheduling?.maxParallel,
	);
	let cursor = 0;
	let forcedExclusiveIndex: number | undefined;

	while (cursor < input.toolCalls.length) {
		const forcedExclusive = forcedExclusiveIndex === cursor;
		if (forcedExclusive) {
			forcedExclusiveIndex = undefined;
		}
		const segment = await planNextSegment(
			input.toolCalls,
			cursor,
			input.startingStepNumber,
			input.tools,
			input.toolScheduling,
			maxParallel,
			forcedExclusive,
			input.signal,
		);
		if (segment.mode === "exclusive") {
			const done = yield* executeExclusiveItem(segment.item, input);
			if (done) return true;
			cursor += 1;
		} else {
			if (segment.trailingExclusiveIndex !== undefined) {
				forcedExclusiveIndex = segment.trailingExclusiveIndex;
			}
			if (segment.items.length === 1) {
				const done = yield* executeExclusiveItem(segment.items[0], input);
				if (done) return true;
				cursor += 1;
			} else {
				const done = yield* executeParallelSegment(
					segment.items,
					maxParallel,
					input,
				);
				if (done) return true;
				cursor += segment.items.length;
			}
		}
	}
	return false;
}
