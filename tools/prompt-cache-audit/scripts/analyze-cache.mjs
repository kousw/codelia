#!/usr/bin/env bun

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	canonicalString,
	extractRequestStructure,
	extractResponseSummary,
} from "./wire-extract.mjs";

const DUMP_FILE_RE =
	/^(.+?)_(\d+)_([a-zA-Z0-9._-]+)_(\d+)_(request|response)\.json$/;

const previewValue = (value, maxChars = 120) => {
	const raw =
		typeof value === "string" ? value : (JSON.stringify(value) ?? "undefined");
	return raw.length <= maxChars ? raw : `${raw.slice(0, maxChars)}...`;
};

const arraysEqual = (a, b) =>
	a.length === b.length && a.every((item, idx) => item === b[idx]);

const findDuplicates = (values) => {
	const seen = new Set();
	const dupes = [];
	for (const val of values) {
		if (seen.has(val)) dupes.push(val);
		else seen.add(val);
	}
	return dupes;
};

/**
 * Finds the first structural JSON difference between two values and returns a
 * human-readable path + compact preview. Returns null when canonically equal.
 */
export const findFirstDiff = (prev, curr, basePath = "") => {
	if (prev === curr) return null;
	if (
		prev === null ||
		curr === null ||
		typeof prev !== "object" ||
		typeof curr !== "object"
	) {
		return {
			path: basePath || "<root>",
			prev: previewValue(prev),
			curr: previewValue(curr),
		};
	}
	const prevIsArray = Array.isArray(prev);
	const currIsArray = Array.isArray(curr);
	if (prevIsArray !== currIsArray) {
		return {
			path: basePath || "<root>",
			prev: prevIsArray ? `Array(${prev.length})` : "Object",
			curr: currIsArray ? `Array(${curr.length})` : "Object",
		};
	}
	if (prevIsArray) {
		const minLen = Math.min(prev.length, curr.length);
		for (let i = 0; i < minLen; i += 1) {
			const diff = findFirstDiff(prev[i], curr[i], `${basePath}[${i}]`);
			if (diff) return diff;
		}
		if (prev.length !== curr.length) {
			return {
				path: `${basePath}.length`,
				prev: String(prev.length),
				curr: String(curr.length),
			};
		}
		return null;
	}
	const keys = Array.from(
		new Set([...Object.keys(prev), ...Object.keys(curr)]),
	).sort();
	for (const key of keys) {
		const hasPrev = Object.hasOwn(prev, key) && prev[key] !== undefined;
		const hasCurr = Object.hasOwn(curr, key) && curr[key] !== undefined;
		const nextPath = basePath ? `${basePath}.${key}` : key;
		if (!hasPrev || !hasCurr) {
			return {
				path: nextPath,
				prev: hasPrev ? previewValue(prev[key]) : "<missing>",
				curr: hasCurr ? previewValue(curr[key]) : "<missing>",
			};
		}
		const diff = findFirstDiff(prev[key], curr[key], nextPath);
		if (diff) return diff;
	}
	return null;
};

const resolveCacheKeyContract = (provider, policy) => {
	if (policy?.promptCacheKeyContract) return policy.promptCacheKeyContract;
	if (
		provider === "openai" ||
		provider === "xai" ||
		provider === "openrouter"
	) {
		return "required";
	}
	if (provider === "deepseek") return "forbidden";
	return "optional";
};

const checkCacheKeyViolation = (req, contract) => {
	if (contract === "required" && !req.promptCacheKey) {
		return {
			path: "prompt_cache_key",
			prev: "<required>",
			curr: "<missing>",
		};
	}
	if (contract === "forbidden" && req.promptCacheKey) {
		return {
			path: "prompt_cache_key",
			prev: "<forbidden>",
			curr: previewValue(req.promptCacheKey),
		};
	}
	return null;
};

const compareConsecutiveRequests = (prevReq, currReq, prevWasIncremental) => {
	const isIncremental = Boolean(currReq.previousResponseId);
	const systemDiff = findFirstDiff(prevReq.system, currReq.system, "system");
	const toolsDiff = findFirstDiff(prevReq.tools, currReq.tools, "tools");
	const cacheControlDiff = findFirstDiff(
		prevReq.cacheControl,
		currReq.cacheControl,
		"cache_control",
	);
	const requestConfigDiff = findFirstDiff(
		prevReq.requestConfig,
		currReq.requestConfig,
		"request_config",
	);

	let itemsDiff = null;
	const canCompareItems = !isIncremental && !prevWasIncremental;
	let matchedItems = canCompareItems ? prevReq.items.length : 0;
	if (canCompareItems) {
		if (currReq.items.length < prevReq.items.length) {
			matchedItems = 0;
			for (let i = 0; i < currReq.items.length; i += 1) {
				if (
					canonicalString(prevReq.items[i]) ===
					canonicalString(currReq.items[i])
				) {
					matchedItems += 1;
				} else {
					break;
				}
			}
			itemsDiff = {
				path: `${currReq.itemsField}.length`,
				prev: String(prevReq.items.length),
				curr: String(currReq.items.length),
			};
		} else {
			matchedItems = 0;
			for (let i = 0; i < prevReq.items.length; i += 1) {
				const diff = findFirstDiff(
					prevReq.items[i],
					currReq.items[i],
					`${currReq.itemsField}[${i}]`,
				);
				if (diff) {
					itemsDiff = diff;
					break;
				}
				matchedItems += 1;
			}
		}
	}

	const firstDiff =
		systemDiff ??
		toolsDiff ??
		cacheControlDiff ??
		requestConfigDiff ??
		itemsDiff;
	const totalUnits = 4 + (canCompareItems ? prevReq.items.length : 0);
	const matchedUnits =
		(systemDiff ? 0 : 1) +
		(toolsDiff ? 0 : 1) +
		(cacheControlDiff ? 0 : 1) +
		(requestConfigDiff ? 0 : 1) +
		(canCompareItems ? matchedItems : 0);

	return {
		isIncremental,
		prefixStable: firstDiff === null,
		prefixMatchRatio: totalUnits > 0 ? matchedUnits / totalUnits : 1,
		firstDiff,
		systemStable: systemDiff === null,
		toolsStable: toolsDiff === null,
		cacheControlStable: cacheControlDiff === null,
		requestConfigStable: requestConfigDiff === null,
	};
};

const emptyReplayResult = () => ({
	reasoningDropped: false,
	unexpectedReasoningReplayed: false,
	missingReasoningDigests: [],
	missingToolCallIds: [],
	mutatedToolCallIds: [],
	duplicateToolCallIds: [],
	missingToolResultIds: [],
	duplicateToolResultIds: [],
	toolOrderMismatch: false,
	missingAssistantTextCount: 0,
	wsParentMismatch: false,
	wsDeltaInvalid: false,
	replayMismatch: false,
});

const checkOutputToInputReplay = (
	prevLogical,
	prevRes,
	currReq,
	isIncremental,
	replayPolicy,
) => {
	if (!prevRes?.present) return emptyReplayResult();

	const emittedCallIds = prevRes.toolCalls.map((c) => c.id);

	if (isIncremental) {
		const wsParentMismatch =
			Boolean(prevRes.responseId) &&
			currReq.previousResponseId !== prevRes.responseId;
		const newResultIds = currReq.toolResultIds;
		const newResultSet = new Set(newResultIds);
		const missingToolResultIds = emittedCallIds.filter(
			(id) => !newResultSet.has(id),
		);
		const duplicateToolResultIds = findDuplicates(newResultIds);
		const toolOrderMismatch =
			emittedCallIds.length > 0 && !arraysEqual(newResultIds, emittedCallIds);
		const wsDeltaInvalid =
			currReq.items.length === 0 ||
			currReq.toolCalls.length > 0 ||
			currReq.reasoningDigests.length > 0;
		const replayMismatch =
			wsParentMismatch ||
			wsDeltaInvalid ||
			missingToolResultIds.length > 0 ||
			duplicateToolResultIds.length > 0 ||
			toolOrderMismatch;
		return {
			...emptyReplayResult(),
			missingToolResultIds,
			duplicateToolResultIds,
			toolOrderMismatch,
			wsParentMismatch,
			wsDeltaInvalid,
			replayMismatch,
		};
	}

	const newReasoning = currReq.reasoningDigests.slice(
		prevLogical.reasoningCount,
	);
	let missingReasoningDigests = [];
	let reasoningDropped = false;
	let unexpectedReasoningReplayed = false;

	if (replayPolicy === "strip") {
		unexpectedReasoningReplayed = newReasoning.length > 0;
		reasoningDropped = unexpectedReasoningReplayed;
	} else {
		const newReasoningSet = new Set(newReasoning);
		missingReasoningDigests = prevRes.reasoningDigests.filter(
			(digest) => !newReasoningSet.has(digest),
		);
		reasoningDropped =
			missingReasoningDigests.length > 0 ||
			!arraysEqual(newReasoning, prevRes.reasoningDigests);
	}

	const newToolCalls = currReq.toolCalls.slice(prevLogical.toolCallCount);
	const duplicateToolCallIds = findDuplicates(newToolCalls.map((c) => c.id));
	const newCallsById = new Map(newToolCalls.map((c) => [c.id, c]));
	const missingToolCallIds = [];
	const mutatedToolCallIds = [];
	for (const emitted of prevRes.toolCalls) {
		const replayed = newCallsById.get(emitted.id);
		if (!replayed) {
			missingToolCallIds.push(emitted.id);
		} else if (
			replayed.name !== emitted.name ||
			replayed.argsDigest !== emitted.argsDigest
		) {
			mutatedToolCallIds.push(emitted.id);
		}
	}

	const newResultIds = currReq.toolResultIds.slice(prevLogical.toolResultCount);
	const newResultSet = new Set(newResultIds);
	const missingToolResultIds = emittedCallIds.filter(
		(id) => !newResultSet.has(id),
	);
	const duplicateToolResultIds = findDuplicates(newResultIds);

	const newAssistantTexts = currReq.assistantTextDigests.slice(
		prevLogical.assistantTextCount,
	);
	const newTextSet = new Set(newAssistantTexts);
	const missingAssistantTextCount = prevRes.assistantTextDigests.filter(
		(d) => !newTextSet.has(d),
	).length;

	const newOrderedEvents = currReq.orderedEvents.slice(
		prevLogical.orderedEventCount,
	);
	const expectedOrderedEvents =
		replayPolicy === "strip"
			? prevRes.orderedEvents.filter((e) => !e.startsWith("reasoning:"))
			: prevRes.orderedEvents;
	// If reasoning itself is the only discrepancy under preserve policy, classify
	// it under reasoningDropped (REPLAY_DROPPED) rather than toolOrderMismatch.
	const nonReasoningNewEvents = newOrderedEvents.filter(
		(e) => !e.startsWith("reasoning:"),
	);
	const nonReasoningExpectedEvents = expectedOrderedEvents.filter(
		(e) => !e.startsWith("reasoning:"),
	);
	const nonReasoningOrderMismatch =
		!arraysEqual(nonReasoningNewEvents, nonReasoningExpectedEvents) &&
		missingToolCallIds.length === 0 &&
		mutatedToolCallIds.length === 0 &&
		missingAssistantTextCount === 0;
	const fullInterleavingMismatch =
		replayPolicy !== "strip" &&
		!reasoningDropped &&
		missingToolCallIds.length === 0 &&
		mutatedToolCallIds.length === 0 &&
		missingAssistantTextCount === 0 &&
		!arraysEqual(newOrderedEvents, expectedOrderedEvents);
	const toolResultOrderMismatch =
		emittedCallIds.length > 0 &&
		missingToolResultIds.length === 0 &&
		!arraysEqual(newResultIds, emittedCallIds);
	const toolOrderMismatch =
		toolResultOrderMismatch ||
		nonReasoningOrderMismatch ||
		fullInterleavingMismatch;

	const replayMismatch =
		missingToolCallIds.length > 0 ||
		mutatedToolCallIds.length > 0 ||
		duplicateToolCallIds.length > 0 ||
		missingToolResultIds.length > 0 ||
		duplicateToolResultIds.length > 0 ||
		toolOrderMismatch ||
		missingAssistantTextCount > 0;

	return {
		reasoningDropped,
		unexpectedReasoningReplayed,
		missingReasoningDigests,
		missingToolCallIds,
		mutatedToolCallIds,
		duplicateToolCallIds,
		missingToolResultIds,
		duplicateToolResultIds,
		toolOrderMismatch,
		missingAssistantTextCount,
		wsParentMismatch: false,
		wsDeltaInvalid: false,
		replayMismatch,
	};
};

const checkCacheChain = (shape, index, prevRes, res) => {
	if (
		index === 0 ||
		!prevRes?.present ||
		!res?.present ||
		!res.cacheStatsReported
	) {
		return { cacheChainBroken: false, cacheRewriteSpike: false };
	}
	if (shape === "anthropic") {
		const prevBaseline = prevRes.cacheReadTokens + prevRes.cacheCreationTokens;
		const cacheChainBroken =
			prevBaseline > 0 && res.cacheReadTokens < prevBaseline - 128;
		const cacheRewriteSpike =
			prevRes.inputTokens > 0 &&
			res.cacheCreationTokens > prevRes.inputTokens * 0.5;
		return { cacheChainBroken, cacheRewriteSpike };
	}
	if (shape === "google") {
		const cacheChainBroken =
			index >= 2 &&
			prevRes.cacheReadTokens > 0 &&
			res.cacheReadTokens < prevRes.cacheReadTokens - 128;
		return { cacheChainBroken, cacheRewriteSpike: false };
	}
	const cacheChainBroken =
		index >= 2 &&
		prevRes.cacheReadTokens > 0 &&
		res.cacheReadTokens < prevRes.cacheReadTokens * 0.5;
	return { cacheChainBroken, cacheRewriteSpike: false };
};

const safeRatio = (num, den) => (den > 0 ? Number((num / den).toFixed(4)) : 0);

/**
 * Analyzes an ordered array of `{ provider, seq, pid?, timestamp?, retried_attempts?, attempts?, request, response? }`
 * entries for a single provider and classifies prefix, replay, and cache axes.
 */
export const analyzeProviderTurns = (provider, entries, policy = {}) => {
	const replayPolicy = policy.replayPolicy ?? "preserve";
	const expectReasoning = Boolean(policy.expectReasoning);
	const allowCacheChainReset = Boolean(policy.allowCacheChainReset);
	const cacheKeyContract = resolveCacheKeyContract(provider, policy);

	const turns = [];
	let prevReq = null;
	let prevRes = null;
	let prevPid = null;
	let prevWasIncremental = false;
	let prevLogical = {
		reasoningCount: 0,
		toolCallCount: 0,
		toolResultCount: 0,
		assistantTextCount: 0,
		orderedEventCount: 0,
	};

	let cumulativeEmittedReasoning = 0;
	let missingResponseCount = 0;
	let anyPrefixDrift = false;
	let anyReasoningDropped = false;
	let anyReplayMismatch = false;
	let anyCacheHitAfterTurn1 = false;
	let anyCacheStatsReportedAfterTurn1 = false;
	let anyCacheChainBroken = false;
	let anyCacheRewriteSpike = false;

	let totalInput = 0;
	let totalCacheRead = 0;
	let totalCacheCreation = 0;
	let totalCacheCreation5m = 0;
	let totalCacheCreation1h = 0;
	let totalOutput = 0;
	const buckets = {
		turn2Plus: { in: 0, hit: 0 },
		intraTurn: { in: 0, hit: 0 },
		followup: { in: 0, hit: 0 },
		resume: { in: 0, hit: 0 },
	};

	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];
		const req = extractRequestStructure(provider, entry.request);
		const res = extractResponseSummary(req.shape, entry.response);
		if (!res.present) missingResponseCount += 1;

		const cacheKeyViolation = checkCacheKeyViolation(req, cacheKeyContract);
		const baseComparison = prevReq
			? compareConsecutiveRequests(prevReq, req, prevWasIncremental)
			: {
					isIncremental: Boolean(req.previousResponseId),
					prefixStable: true,
					prefixMatchRatio: 1,
					firstDiff: null,
					systemStable: true,
					toolsStable: true,
					cacheControlStable: true,
					requestConfigStable: true,
				};
		const comparison = cacheKeyViolation
			? {
					...baseComparison,
					prefixStable: false,
					cacheControlStable: false,
					firstDiff: baseComparison.firstDiff ?? cacheKeyViolation,
				}
			: baseComparison;

		const replay = checkOutputToInputReplay(
			prevLogical,
			prevRes,
			req,
			comparison.isIncremental,
			replayPolicy,
		);
		const chain = checkCacheChain(req.shape, index, prevRes, res);

		const phase =
			index === 0
				? "initial"
				: prevPid !== null && entry.pid !== null && entry.pid !== prevPid
					? "resume"
					: (prevRes?.toolCalls.length ?? 0) > 0
						? "tool_loop"
						: "followup";

		if (!comparison.prefixStable) anyPrefixDrift = true;
		if (replay.reasoningDropped) anyReasoningDropped = true;
		if (replay.replayMismatch) anyReplayMismatch = true;
		if (chain.cacheChainBroken) anyCacheChainBroken = true;
		if (chain.cacheRewriteSpike) anyCacheRewriteSpike = true;
		if (index > 0 && res.cacheStatsReported) {
			anyCacheStatsReportedAfterTurn1 = true;
		}
		if (index > 0 && res.cacheReadTokens > 0) anyCacheHitAfterTurn1 = true;

		totalInput += res.inputTokens;
		totalCacheRead += res.cacheReadTokens;
		totalCacheCreation += res.cacheCreationTokens;
		totalCacheCreation5m += res.cacheCreation5mTokens;
		totalCacheCreation1h += res.cacheCreation1hTokens;
		totalOutput += res.outputTokens;
		if (index > 0) {
			buckets.turn2Plus.in += res.inputTokens;
			buckets.turn2Plus.hit += res.cacheReadTokens;
			if (phase === "tool_loop") {
				buckets.intraTurn.in += res.inputTokens;
				buckets.intraTurn.hit += res.cacheReadTokens;
			} else if (phase === "resume") {
				buckets.resume.in += res.inputTokens;
				buckets.resume.hit += res.cacheReadTokens;
			} else {
				buckets.followup.in += res.inputTokens;
				buckets.followup.hit += res.cacheReadTokens;
			}
		}

		turns.push({
			turn: index + 1,
			phase,
			seq: entry.seq,
			pid: entry.pid ?? null,
			retried_attempts: entry.retried_attempts ?? 0,
			attempts: entry.attempts ?? [],
			model: req.model,
			wire_shape: req.shape,
			response_id: res.responseId,
			previous_response_id: req.previousResponseId,
			prompt_cache_key_present: Boolean(req.promptCacheKey),
			cache_breakpoint_count: req.cacheBreakpointCount,
			stop_reason: res.stopReason,
			response_present: res.present,
			input_tokens: res.inputTokens,
			cache_read_tokens: res.cacheReadTokens,
			cache_creation_tokens: res.cacheCreationTokens,
			cache_creation_5m_tokens: res.cacheCreation5mTokens,
			cache_creation_1h_tokens: res.cacheCreation1hTokens,
			cache_stats_reported: res.cacheStatsReported,
			output_tokens: res.outputTokens,
			cache_read_ratio: safeRatio(res.cacheReadTokens, res.inputTokens),
			cache_chain_broken: chain.cacheChainBroken,
			cache_rewrite_spike: chain.cacheRewriteSpike,
			prefix_stable: comparison.prefixStable,
			prefix_match_ratio: Number(comparison.prefixMatchRatio.toFixed(4)),
			system_stable: comparison.systemStable,
			tools_stable: comparison.toolsStable,
			cache_control_stable: comparison.cacheControlStable,
			request_config_stable: comparison.requestConfigStable,
			incremental_chain: comparison.isIncremental,
			first_diff: comparison.firstDiff,
			prev_emitted_reasoning: prevRes?.reasoningDigests.length ?? 0,
			replayed_reasoning: req.reasoningDigests.length,
			reasoning_dropped: replay.reasoningDropped,
			unexpected_reasoning_replayed: replay.unexpectedReasoningReplayed,
			missing_reasoning_digests: replay.missingReasoningDigests,
			emitted_reasoning: res.reasoningDigests.length,
			replayed_tool_calls: req.toolCalls.length,
			emitted_tool_calls: res.toolCalls.length,
			missing_tool_call_ids: replay.missingToolCallIds,
			mutated_tool_call_ids: replay.mutatedToolCallIds,
			duplicate_tool_call_ids: replay.duplicateToolCallIds,
			missing_tool_result_ids: replay.missingToolResultIds,
			duplicate_tool_result_ids: replay.duplicateToolResultIds,
			tool_order_mismatch: replay.toolOrderMismatch,
			missing_assistant_text_count: replay.missingAssistantTextCount,
			ws_parent_mismatch: replay.wsParentMismatch,
			ws_delta_invalid: replay.wsDeltaInvalid,
			replay_mismatch: replay.replayMismatch,
		});

		cumulativeEmittedReasoning += res.reasoningDigests.length;
		if (comparison.isIncremental) {
			prevLogical = {
				reasoningCount:
					prevLogical.reasoningCount + (prevRes?.reasoningDigests.length ?? 0),
				toolCallCount:
					prevLogical.toolCallCount + (prevRes?.toolCalls.length ?? 0),
				toolResultCount: prevLogical.toolResultCount + req.toolResultIds.length,
				assistantTextCount:
					prevLogical.assistantTextCount +
					(prevRes?.assistantTextDigests.length ?? 0),
				orderedEventCount:
					prevLogical.orderedEventCount + (prevRes?.orderedEvents.length ?? 0),
			};
		} else {
			prevLogical = {
				reasoningCount: req.reasoningDigests.length,
				toolCallCount: req.toolCalls.length,
				toolResultCount: req.toolResultIds.length,
				assistantTextCount: req.assistantTextDigests.length,
				orderedEventCount: req.orderedEvents.length,
			};
		}
		prevReq = req;
		prevRes = res;
		prevWasIncremental = comparison.isIncremental;
		prevPid = entry.pid ?? prevPid;
	}

	const replayUnexercised =
		expectReasoning &&
		replayPolicy !== "strip" &&
		turns.length > 1 &&
		missingResponseCount === 0 &&
		cumulativeEmittedReasoning === 0;

	const prefixAxis =
		turns.length === 0 ? "NO_DATA" : anyPrefixDrift ? "DRIFT" : "STABLE";
	const replayAxis =
		turns.length === 0
			? "NO_DATA"
			: anyReplayMismatch || anyReasoningDropped
				? "MISMATCH"
				: replayUnexercised
					? "UNEXERCISED"
					: "INTACT";
	const cacheAxis =
		turns.length <= 1 || missingResponseCount > 0
			? "INCOMPLETE"
			: buckets.turn2Plus.in === 0 || !anyCacheStatsReportedAfterTurn1
				? "UNKNOWN"
				: !anyCacheHitAfterTurn1
					? "MISS"
					: anyCacheChainBroken && !allowCacheChainReset
						? "CHAIN_BREAK"
						: "HIT";

	let verdict = "PASS";
	const reasons = [];
	if (turns.length === 0) {
		verdict = "NO_DATA";
		reasons.push("No provider-log request dumps found.");
	} else if (missingResponseCount > 0) {
		verdict = "INCOMPLETE_LOGS";
		reasons.push(
			`${missingResponseCount} of ${turns.length} request(s) had no paired response dump.`,
		);
	} else if (anyPrefixDrift) {
		verdict = "CLIENT_PREFIX_DRIFT";
		const firstBroken = turns.find((t) => !t.prefix_stable);
		reasons.push(
			`Prefix mutated at turn ${firstBroken.turn} (${firstBroken.first_diff?.path ?? "unknown"}).`,
		);
	} else if (anyReplayMismatch) {
		verdict = "REPLAY_MISMATCH";
		const bad = turns.find((t) => t.replay_mismatch);
		reasons.push(
			`Output-to-input replay mismatch at turn ${bad.turn} (missing_calls=${bad.missing_tool_call_ids.join(",") || "none"}, mutated_calls=${bad.mutated_tool_call_ids.join(",") || "none"}, dup_calls=${bad.duplicate_tool_call_ids.join(",") || "none"}, missing_results=${bad.missing_tool_result_ids.join(",") || "none"}, dup_results=${bad.duplicate_tool_result_ids.join(",") || "none"}, order_mismatch=${String(bad.tool_order_mismatch)}, missing_text=${bad.missing_assistant_text_count}, ws_parent=${String(bad.ws_parent_mismatch)}, ws_delta=${String(bad.ws_delta_invalid)}).`,
		);
	} else if (anyReasoningDropped) {
		verdict = "REPLAY_DROPPED";
		const droppedTurn = turns.find((t) => t.reasoning_dropped);
		reasons.push(
			droppedTurn.unexpected_reasoning_replayed
				? `Reasoning was unexpectedly replayed on turn ${droppedTurn.turn} under strip policy.`
				: `Emitted reasoning/thinking was not replayed faithfully on turn ${droppedTurn.turn}.`,
		);
	} else if (turns.length === 1) {
		verdict = "SINGLE_TURN";
		reasons.push("Only 1 request recorded; need >=2 turns to measure caching.");
	} else if (replayUnexercised) {
		verdict = "REPLAY_UNEXERCISED";
		reasons.push(
			"Reasoning replay was required (expect_reasoning=true), but 0 reasoning/thinking items were emitted across all turns.",
		);
	} else if (!anyCacheStatsReportedAfterTurn1 || buckets.turn2Plus.in === 0) {
		verdict = "CACHE_STATS_UNREPORTED";
		reasons.push(
			"Prefix and replay were intact, but responses omitted cached-token usage fields.",
		);
	} else if (!anyCacheHitAfterTurn1) {
		verdict = "PROVIDER_CACHE_MISS";
		reasons.push(
			"Client prefix and replay were intact, but cache_read_tokens remained 0 on all turn 2+ requests.",
		);
	} else if (anyCacheChainBroken && !allowCacheChainReset) {
		verdict = "CACHE_CHAIN_BREAK";
		const broken = turns.find((t) => t.cache_chain_broken);
		reasons.push(
			`Cache chain dropped unexpectedly at turn ${broken.turn} (cache_read=${broken.cache_read_tokens}, cache_write=${broken.cache_creation_tokens}).`,
		);
	} else {
		const hitPct = (
			(buckets.turn2Plus.hit / buckets.turn2Plus.in) *
			100
		).toFixed(1);
		reasons.push(
			`Prefix and replay intact across ${turns.length} requests (policy=${replayPolicy}); turn 2+ aggregate cache hit ratio ${hitPct}%.`,
		);
	}

	return {
		provider,
		model: turns.find((t) => t.model)?.model ?? null,
		replay_policy: replayPolicy,
		verdict,
		axes: {
			prefix: prefixAxis,
			replay: replayAxis,
			cache: cacheAxis,
		},
		reasons,
		summary: {
			request_count: turns.length,
			missing_response_count: missingResponseCount,
			all_prefixes_stable: !anyPrefixDrift,
			any_reasoning_dropped: anyReasoningDropped,
			any_replay_mismatch: anyReplayMismatch,
			any_cache_chain_broken: anyCacheChainBroken,
			any_cache_rewrite_spike: anyCacheRewriteSpike,
			cache_stats_reported: anyCacheStatsReportedAfterTurn1,
			cumulative_emitted_reasoning: cumulativeEmittedReasoning,
			total_input_tokens: totalInput,
			total_cache_read_tokens: totalCacheRead,
			total_cache_creation_tokens: totalCacheCreation,
			total_cache_creation_5m_tokens: totalCacheCreation5m,
			total_cache_creation_1h_tokens: totalCacheCreation1h,
			total_output_tokens: totalOutput,
			turn2_plus_cache_read_ratio: safeRatio(
				buckets.turn2Plus.hit,
				buckets.turn2Plus.in,
			),
			intra_turn_cache_read_ratio: safeRatio(
				buckets.intraTurn.hit,
				buckets.intraTurn.in,
			),
			followup_cache_read_ratio: safeRatio(
				buckets.followup.hit,
				buckets.followup.in,
			),
			resume_cache_read_ratio: safeRatio(buckets.resume.hit, buckets.resume.in),
		},
		turns,
	};
};

const summarizeAttempt = (timestamp, provider, payload) => {
	const req = extractRequestStructure(provider, payload);
	return {
		timestamp,
		incremental: Boolean(req.previousResponseId),
		previous_response_id: req.previousResponseId,
		item_count: req.items.length,
		prompt_cache_key_present: Boolean(req.promptCacheKey),
	};
};

/**
 * Reads `*_request.json` and `*_response.json` provider-log dumps in `dir`,
 * preserving per-attempt metadata on retried `(pid, provider, seq)` pairs
 * while counting completed usage/response once.
 */
export const analyzeProviderLogDir = async (dir, policy = {}) => {
	const files = (await readdir(dir)).sort();
	const requestsByProvider = new Map();
	const requestIndexByPairKey = new Map();
	const responsesByKey = new Map();

	for (const file of files) {
		const match = DUMP_FILE_RE.exec(file);
		if (!match) continue;
		const [, timestamp, pid, provider, seqRaw, direction] = match;
		const seq = Number(seqRaw);
		const fullPath = path.join(dir, file);
		const payload = JSON.parse(await readFile(fullPath, "utf8"));
		const pairKey = `${pid}:${provider}:${seq}`;
		if (direction === "response") {
			responsesByKey.set(pairKey, payload);
			continue;
		}
		if (!requestsByProvider.has(provider)) {
			requestsByProvider.set(provider, []);
		}
		const list = requestsByProvider.get(provider);
		const attemptMeta = summarizeAttempt(timestamp, provider, payload);
		if (requestIndexByPairKey.has(pairKey)) {
			const existingIdx = requestIndexByPairKey.get(pairKey);
			const prev = list[existingIdx];
			list[existingIdx] = {
				...prev,
				timestamp,
				request: payload,
				retried_attempts: (prev.retried_attempts ?? 0) + 1,
				attempts: [...(prev.attempts ?? []), attemptMeta],
			};
		} else {
			requestIndexByPairKey.set(pairKey, list.length);
			list.push({
				timestamp,
				pid: Number(pid),
				provider,
				seq,
				pairKey,
				retried_attempts: 0,
				attempts: [attemptMeta],
				request: payload,
			});
		}
	}

	const reports = [];
	for (const [provider, entries] of requestsByProvider) {
		const paired = entries.map((entry) => ({
			...entry,
			response: responsesByKey.get(entry.pairKey) ?? null,
		}));
		reports.push(analyzeProviderTurns(provider, paired, policy));
	}
	return reports;
};

export const formatAuditMarkdown = (reports) => {
	const lines = ["# Prompt Cache Audit Report", ""];
	if (reports.length === 0) {
		lines.push("No provider-log dump files found.");
		return `${lines.join("\n")}\n`;
	}

	lines.push(
		"| Provider | Model | Requests | Prefix | Replay | Cache | Turn 2+ Hit | Verdict |",
	);
	lines.push("| --- | --- | ---: | --- | --- | --- | ---: | --- |");
	for (const report of reports) {
		const hitPct = `${(report.summary.turn2_plus_cache_read_ratio * 100).toFixed(1)}%`;
		lines.push(
			`| ${report.provider} | ${report.model ?? "-"} | ${report.summary.request_count} | ${report.axes.prefix} | ${report.axes.replay} | ${report.axes.cache} | ${hitPct} | ${report.verdict} |`,
		);
	}
	lines.push("");

	for (const report of reports) {
		lines.push(
			`## ${report.provider} (${report.model ?? "unknown"}) — ${report.verdict}`,
		);
		for (const reason of report.reasons) lines.push(`- ${reason}`);
		lines.push("");
		lines.push(
			"| Turn | Phase | Input | Cache Read | Cache Write | Hit % | Prefix | Replay | First Diff |",
		);
		lines.push("| ---: | --- | ---: | ---: | ---: | ---: | --- | --- | --- |");
		for (const t of report.turns) {
			const hit = `${(t.cache_read_ratio * 100).toFixed(1)}%`;
			const prefixCell = t.incremental_chain
				? "ws-chain"
				: t.prefix_stable
					? "100%"
					: `DRIFT (${(t.prefix_match_ratio * 100).toFixed(0)}%)`;
			const replayCell =
				t.replay_mismatch || t.reasoning_dropped ? "MISMATCH" : "INTACT";
			const diffCell = t.first_diff ? `\`${t.first_diff.path}\`` : "-";
			lines.push(
				`| ${t.turn} | ${t.phase} | ${t.input_tokens} | ${t.cache_read_tokens} | ${t.cache_creation_tokens} | ${hit} | ${prefixCell} | ${replayCell} | ${diffCell} |`,
			);
		}
		lines.push("");
	}

	return `${lines.join("\n")}\n`;
};

const runCli = async () => {
	const args = process.argv.slice(2);
	let dir = null;
	let jsonOut = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--json") {
			jsonOut = true;
		} else if (arg === "-h" || arg === "--help") {
			console.log("usage: analyze-cache.mjs <provider-log-dir> [--json]");
			process.exit(0);
		} else if (!dir) {
			dir = path.resolve(arg);
		}
	}
	if (!dir) {
		console.error("usage: analyze-cache.mjs <provider-log-dir> [--json]");
		process.exit(2);
	}
	const reports = await analyzeProviderLogDir(dir);
	if (jsonOut) {
		console.log(JSON.stringify(reports, null, 2));
	} else {
		console.log(formatAuditMarkdown(reports));
	}
	const hasFailure =
		reports.length === 0 || reports.some((r) => r.verdict !== "PASS");
	process.exit(hasFailure ? 1 : 0);
};

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
	runCli().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
