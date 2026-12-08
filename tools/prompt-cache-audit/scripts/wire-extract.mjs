import { createHash } from "node:crypto";

export const isRecord = (value) =>
	value !== null && typeof value === "object" && !Array.isArray(value);

export const canonicalize = (value) => {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (isRecord(value)) {
		const out = {};
		for (const key of Object.keys(value).sort()) {
			const val = value[key];
			if (val !== undefined) out[key] = canonicalize(val);
		}
		return out;
	}
	return value;
};

export const canonicalString = (value) => JSON.stringify(canonicalize(value));

export const shortDigest = (value) =>
	createHash("sha256")
		.update(typeof value === "string" ? value : canonicalString(value))
		.digest("hex")
		.slice(0, 16);

const normalizeToolArgsDigest = (raw) => {
	if (typeof raw === "string") {
		try {
			return shortDigest(JSON.parse(raw));
		} catch {
			return shortDigest(raw);
		}
	}
	return shortDigest(raw ?? {});
};

const toNonNegNumber = (value) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

const hasFiniteNumber = (value) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;

const nonEmptyString = (value) =>
	typeof value === "string" && value.trim().length > 0 ? value : null;

const detectWireShape = (provider, request) => {
	if (provider === "anthropic") return "anthropic";
	if (provider === "google") return "google";
	if (provider === "moonshot" || provider === "zai") return "chat_completions";
	if (Array.isArray(request?.input)) return "responses";
	if (Array.isArray(request?.messages)) {
		return "system" in request || "cache_control" in request
			? "anthropic"
			: "chat_completions";
	}
	return "responses";
};

const reasoningDigestResponses = (item) =>
	shortDigest({
		id: item.id ?? null,
		encrypted_content: item.encrypted_content ?? null,
		summary: item.summary ?? null,
		content: item.content ?? null,
	});

const reasoningDigestAnthropic = (block) =>
	block.type === "redacted_thinking"
		? shortDigest({ type: "redacted_thinking", data: block.data ?? null })
		: shortDigest({
				type: "thinking",
				thinking: block.thinking ?? null,
				signature: block.signature ?? null,
			});

const reasoningDigestGoogle = (step) =>
	shortDigest({
		type: "thought",
		signature: step.signature ?? null,
		summary: step.summary ?? null,
	});

const extractTextParts = (content) => {
	if (typeof content === "string") {
		const trimmed = content.trim();
		return trimmed ? [shortDigest(trimmed)] : [];
	}
	if (!Array.isArray(content)) return [];
	const out = [];
	for (const part of content) {
		if (!isRecord(part)) continue;
		const text =
			typeof part.text === "string" &&
			(part.type === "text" || part.type === "output_text")
				? part.text.trim()
				: "";
		if (text) out.push(shortDigest(text));
	}
	return out;
};

const countInlineAnthropicBreakpoints = (request) => {
	let count = 0;
	if (Array.isArray(request.system)) {
		for (const block of request.system) {
			if (isRecord(block) && block.cache_control) count += 1;
		}
	}
	if (Array.isArray(request.tools)) {
		for (const tool of request.tools) {
			if (isRecord(tool) && tool.cache_control) count += 1;
		}
	}
	if (Array.isArray(request.messages)) {
		for (const msg of request.messages) {
			if (!isRecord(msg) || !Array.isArray(msg.content)) continue;
			for (const block of msg.content) {
				if (isRecord(block) && block.cache_control) count += 1;
			}
		}
	}
	return count;
};

export const extractRequestStructure = (provider, request) => {
	const shape = detectWireShape(provider, request);

	if (shape === "anthropic") {
		const messages = Array.isArray(request.messages) ? request.messages : [];
		const reasoningDigests = [];
		const toolCalls = [];
		const toolResultIds = [];
		const assistantTextDigests = [];
		const orderedEvents = [];
		for (const msg of messages) {
			if (!isRecord(msg) || !Array.isArray(msg.content)) continue;
			for (const block of msg.content) {
				if (!isRecord(block)) continue;
				if (block.type === "thinking" || block.type === "redacted_thinking") {
					const digest = reasoningDigestAnthropic(block);
					reasoningDigests.push(digest);
					orderedEvents.push(`reasoning:${digest}`);
				} else if (block.type === "tool_use" && typeof block.id === "string") {
					const call = {
						id: block.id,
						name: String(block.name ?? ""),
						argsDigest: normalizeToolArgsDigest(block.input),
					};
					toolCalls.push(call);
					orderedEvents.push(`call:${call.id}:${call.name}:${call.argsDigest}`);
				} else if (
					block.type === "tool_result" &&
					typeof block.tool_use_id === "string"
				) {
					toolResultIds.push(block.tool_use_id);
				} else if (
					msg.role === "assistant" &&
					block.type === "text" &&
					typeof block.text === "string" &&
					block.text.trim()
				) {
					const digest = shortDigest(block.text.trim());
					assistantTextDigests.push(digest);
					orderedEvents.push(`text:${digest}`);
				}
			}
		}
		return {
			shape,
			model: nonEmptyString(request.model),
			system: request.system ?? null,
			tools: Array.isArray(request.tools) ? request.tools : [],
			itemsField: "messages",
			items: messages,
			cacheControl: request.cache_control ?? null,
			cacheBreakpointCount:
				(request.cache_control ? 1 : 0) +
				countInlineAnthropicBreakpoints(request),
			promptCacheKey: null,
			requestConfig: {
				thinking: request.thinking ?? null,
				output_config: request.output_config ?? null,
				speed: request.speed ?? null,
			},
			reasoningDigests,
			toolCalls,
			toolResultIds,
			assistantTextDigests,
			orderedEvents,
			previousResponseId: null,
		};
	}

	if (shape === "google") {
		const items = Array.isArray(request.input) ? request.input : [];
		const reasoningDigests = [];
		const toolCalls = [];
		const toolResultIds = [];
		const assistantTextDigests = [];
		const orderedEvents = [];
		for (const step of items) {
			if (!isRecord(step)) continue;
			if (step.type === "thought") {
				const digest = reasoningDigestGoogle(step);
				reasoningDigests.push(digest);
				orderedEvents.push(`reasoning:${digest}`);
			} else if (step.type === "function_call" && typeof step.id === "string") {
				const call = {
					id: step.id,
					name: String(step.name ?? ""),
					argsDigest: normalizeToolArgsDigest(step.arguments),
				};
				toolCalls.push(call);
				orderedEvents.push(`call:${call.id}:${call.name}:${call.argsDigest}`);
			} else if (
				step.type === "function_result" &&
				typeof step.call_id === "string"
			) {
				toolResultIds.push(step.call_id);
			} else if (step.type === "model_output") {
				const texts = extractTextParts(step.content);
				assistantTextDigests.push(...texts);
				for (const d of texts) orderedEvents.push(`text:${d}`);
			}
		}
		return {
			shape,
			model: nonEmptyString(request.model),
			system: request.system_instruction ?? null,
			tools: Array.isArray(request.tools) ? request.tools : [],
			itemsField: "input",
			items,
			cacheControl: null,
			cacheBreakpointCount: 0,
			promptCacheKey: null,
			requestConfig: {
				generation_config: request.generation_config ?? null,
			},
			reasoningDigests,
			toolCalls,
			toolResultIds,
			assistantTextDigests,
			orderedEvents,
			previousResponseId: null,
		};
	}

	if (shape === "chat_completions") {
		const messages = Array.isArray(request.messages) ? request.messages : [];
		const reasoningDigests = [];
		const toolCalls = [];
		const toolResultIds = [];
		const assistantTextDigests = [];
		const orderedEvents = [];
		for (const msg of messages) {
			if (!isRecord(msg)) continue;
			if (msg.role === "assistant") {
				if (
					typeof msg.reasoning_content === "string" &&
					msg.reasoning_content.length > 0
				) {
					const digest = shortDigest(msg.reasoning_content);
					reasoningDigests.push(digest);
					orderedEvents.push(`reasoning:${digest}`);
				}
				const texts = extractTextParts(msg.content);
				assistantTextDigests.push(...texts);
				for (const d of texts) orderedEvents.push(`text:${d}`);
				if (Array.isArray(msg.tool_calls)) {
					for (const tc of msg.tool_calls) {
						if (!isRecord(tc) || typeof tc.id !== "string") continue;
						const fn = isRecord(tc.function) ? tc.function : {};
						const call = {
							id: tc.id,
							name: String(fn.name ?? ""),
							argsDigest: normalizeToolArgsDigest(fn.arguments),
						};
						toolCalls.push(call);
						orderedEvents.push(
							`call:${call.id}:${call.name}:${call.argsDigest}`,
						);
					}
				}
			} else if (msg.role === "tool" && typeof msg.tool_call_id === "string") {
				toolResultIds.push(msg.tool_call_id);
			}
		}
		const systemMsg = messages.find(
			(msg) => isRecord(msg) && msg.role === "system",
		);
		return {
			shape,
			model: nonEmptyString(request.model),
			system: isRecord(systemMsg) ? (systemMsg.content ?? null) : null,
			tools: Array.isArray(request.tools) ? request.tools : [],
			itemsField: "messages",
			items: messages,
			cacheControl: nonEmptyString(request.prompt_cache_key),
			cacheBreakpointCount: 0,
			promptCacheKey: nonEmptyString(request.prompt_cache_key),
			requestConfig: {
				reasoning_effort: request.reasoning_effort ?? null,
			},
			reasoningDigests,
			toolCalls,
			toolResultIds,
			assistantTextDigests,
			orderedEvents,
			previousResponseId: null,
		};
	}

	// Responses API
	const items = Array.isArray(request.input) ? request.input : [];
	const reasoningDigests = [];
	const toolCalls = [];
	const toolResultIds = [];
	const assistantTextDigests = [];
	const orderedEvents = [];
	for (const item of items) {
		if (!isRecord(item)) continue;
		if (item.type === "reasoning") {
			const digest = reasoningDigestResponses(item);
			reasoningDigests.push(digest);
			orderedEvents.push(`reasoning:${digest}`);
		} else if (
			item.type === "function_call" &&
			typeof item.call_id === "string"
		) {
			const call = {
				id: item.call_id,
				name: String(item.name ?? ""),
				argsDigest: normalizeToolArgsDigest(item.arguments),
			};
			toolCalls.push(call);
			orderedEvents.push(`call:${call.id}:${call.name}:${call.argsDigest}`);
		} else if (
			item.type === "function_call_output" &&
			typeof item.call_id === "string"
		) {
			toolResultIds.push(item.call_id);
		} else if (item.type === "message" && item.role === "assistant") {
			const texts = extractTextParts(item.content);
			assistantTextDigests.push(...texts);
			for (const d of texts) orderedEvents.push(`text:${d}`);
		}
	}
	return {
		shape: "responses",
		model: nonEmptyString(request.model),
		system: request.instructions ?? null,
		tools: Array.isArray(request.tools) ? request.tools : [],
		itemsField: "input",
		items,
		cacheControl: nonEmptyString(request.prompt_cache_key),
		cacheBreakpointCount: 0,
		promptCacheKey: nonEmptyString(request.prompt_cache_key),
		requestConfig: {
			reasoning: request.reasoning ?? null,
		},
		reasoningDigests,
		toolCalls,
		toolResultIds,
		assistantTextDigests,
		orderedEvents,
		previousResponseId: nonEmptyString(request.previous_response_id),
	};
};

export const extractResponseSummary = (shape, response) => {
	if (!isRecord(response)) {
		return {
			present: false,
			responseId: null,
			stopReason: null,
			inputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			cacheCreation5mTokens: 0,
			cacheCreation1hTokens: 0,
			cacheStatsReported: false,
			outputTokens: 0,
			reasoningDigests: [],
			toolCalls: [],
			assistantTextDigests: [],
			orderedEvents: [],
		};
	}
	const usage = isRecord(response.usage) ? response.usage : {};

	if (shape === "anthropic") {
		const baseIn = toNonNegNumber(usage.input_tokens);
		const cacheCreate = toNonNegNumber(usage.cache_creation_input_tokens);
		const cacheRead = toNonNegNumber(usage.cache_read_input_tokens);
		const cacheCreationObj = isRecord(usage.cache_creation)
			? usage.cache_creation
			: {};
		const blocks = Array.isArray(response.content) ? response.content : [];
		const reasoningDigests = [];
		const toolCalls = [];
		const assistantTextDigests = [];
		const orderedEvents = [];
		for (const b of blocks) {
			if (!isRecord(b)) continue;
			if (b.type === "thinking" || b.type === "redacted_thinking") {
				const digest = reasoningDigestAnthropic(b);
				reasoningDigests.push(digest);
				orderedEvents.push(`reasoning:${digest}`);
			} else if (b.type === "tool_use" && typeof b.id === "string") {
				const call = {
					id: b.id,
					name: String(b.name ?? ""),
					argsDigest: normalizeToolArgsDigest(b.input),
				};
				toolCalls.push(call);
				orderedEvents.push(`call:${call.id}:${call.name}:${call.argsDigest}`);
			} else if (
				b.type === "text" &&
				typeof b.text === "string" &&
				b.text.trim()
			) {
				const digest = shortDigest(b.text.trim());
				assistantTextDigests.push(digest);
				orderedEvents.push(`text:${digest}`);
			}
		}
		return {
			present: true,
			responseId: nonEmptyString(response.id),
			stopReason: nonEmptyString(response.stop_reason),
			inputTokens: baseIn + cacheCreate + cacheRead,
			cacheReadTokens: cacheRead,
			cacheCreationTokens: cacheCreate,
			cacheCreation5mTokens: toNonNegNumber(
				cacheCreationObj.ephemeral_5m_input_tokens,
			),
			cacheCreation1hTokens: toNonNegNumber(
				cacheCreationObj.ephemeral_1h_input_tokens,
			),
			cacheStatsReported: hasFiniteNumber(usage.cache_read_input_tokens),
			outputTokens: toNonNegNumber(usage.output_tokens),
			reasoningDigests,
			toolCalls,
			assistantTextDigests,
			orderedEvents,
		};
	}

	if (shape === "google") {
		const steps = Array.isArray(response.steps) ? response.steps : [];
		const reasoningDigests = [];
		const toolCalls = [];
		const assistantTextDigests = [];
		const orderedEvents = [];
		for (const s of steps) {
			if (!isRecord(s)) continue;
			if (s.type === "thought") {
				const digest = reasoningDigestGoogle(s);
				reasoningDigests.push(digest);
				orderedEvents.push(`reasoning:${digest}`);
			} else if (s.type === "function_call" && typeof s.id === "string") {
				const call = {
					id: s.id,
					name: String(s.name ?? ""),
					argsDigest: normalizeToolArgsDigest(s.arguments),
				};
				toolCalls.push(call);
				orderedEvents.push(`call:${call.id}:${call.name}:${call.argsDigest}`);
			} else if (s.type === "model_output") {
				const texts = extractTextParts(s.content);
				assistantTextDigests.push(...texts);
				for (const d of texts) orderedEvents.push(`text:${d}`);
			}
		}
		return {
			present: true,
			responseId: nonEmptyString(response.id),
			stopReason: nonEmptyString(response.status),
			inputTokens: toNonNegNumber(usage.total_input_tokens),
			cacheReadTokens: toNonNegNumber(usage.total_cached_tokens),
			cacheCreationTokens: 0,
			cacheCreation5mTokens: 0,
			cacheCreation1hTokens: 0,
			cacheStatsReported: hasFiniteNumber(usage.total_cached_tokens),
			outputTokens:
				toNonNegNumber(usage.total_output_tokens) +
				toNonNegNumber(usage.total_thought_tokens),
			reasoningDigests,
			toolCalls,
			assistantTextDigests,
			orderedEvents,
		};
	}

	if (shape === "chat_completions") {
		const promptDetails = isRecord(usage.prompt_tokens_details)
			? usage.prompt_tokens_details
			: {};
		const rawCached = usage.cached_tokens ?? promptDetails.cached_tokens;
		const reasoningText =
			typeof response.reasoningContent === "string"
				? response.reasoningContent
				: "";
		const rawCalls = Array.isArray(response.toolCalls)
			? response.toolCalls
			: [];
		const reasoningDigests =
			reasoningText.length > 0 ? [shortDigest(reasoningText)] : [];
		const assistantTextDigests = extractTextParts(response.content);
		const toolCalls = rawCalls
			.filter((tc) => isRecord(tc) && typeof tc.id === "string")
			.map((tc) => ({
				id: tc.id,
				name: String(tc.name ?? ""),
				argsDigest: normalizeToolArgsDigest(tc.arguments),
			}));
		const orderedEvents = [
			...reasoningDigests.map((d) => `reasoning:${d}`),
			...assistantTextDigests.map((d) => `text:${d}`),
			...toolCalls.map((c) => `call:${c.id}:${c.name}:${c.argsDigest}`),
		];
		return {
			present: true,
			responseId: nonEmptyString(response.id),
			stopReason: nonEmptyString(response.finishReason),
			inputTokens: toNonNegNumber(usage.prompt_tokens),
			cacheReadTokens: toNonNegNumber(rawCached),
			cacheCreationTokens: 0,
			cacheCreation5mTokens: 0,
			cacheCreation1hTokens: 0,
			cacheStatsReported: hasFiniteNumber(rawCached),
			outputTokens: toNonNegNumber(usage.completion_tokens),
			reasoningDigests,
			toolCalls,
			assistantTextDigests,
			orderedEvents,
		};
	}

	// Responses API
	const inputDetails = isRecord(usage.input_tokens_details)
		? usage.input_tokens_details
		: {};
	const output = Array.isArray(response.output) ? response.output : [];
	const reasoningDigests = [];
	const toolCalls = [];
	const assistantTextDigests = [];
	const orderedEvents = [];
	for (const item of output) {
		if (!isRecord(item)) continue;
		if (item.type === "reasoning") {
			const digest = reasoningDigestResponses(item);
			reasoningDigests.push(digest);
			orderedEvents.push(`reasoning:${digest}`);
		} else if (
			item.type === "function_call" &&
			typeof item.call_id === "string"
		) {
			const call = {
				id: item.call_id,
				name: String(item.name ?? ""),
				argsDigest: normalizeToolArgsDigest(item.arguments),
			};
			toolCalls.push(call);
			orderedEvents.push(`call:${call.id}:${call.name}:${call.argsDigest}`);
		} else if (item.type === "message") {
			const texts = extractTextParts(item.content);
			assistantTextDigests.push(...texts);
			for (const d of texts) orderedEvents.push(`text:${d}`);
		}
	}
	return {
		present: true,
		responseId: nonEmptyString(response.id),
		stopReason: nonEmptyString(response.status),
		inputTokens: toNonNegNumber(usage.input_tokens),
		cacheReadTokens: toNonNegNumber(inputDetails.cached_tokens),
		cacheCreationTokens: 0,
		cacheCreation5mTokens: 0,
		cacheCreation1hTokens: 0,
		cacheStatsReported: hasFiniteNumber(inputDetails.cached_tokens),
		outputTokens: toNonNegNumber(usage.output_tokens),
		reasoningDigests,
		toolCalls,
		assistantTextDigests,
		orderedEvents,
	};
};
