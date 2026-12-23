import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type {
	CacheControlEphemeral,
	Message,
	MessageCreateParamsNonStreaming,
	OutputConfig,
} from "@anthropic-ai/sdk/resources/messages/messages";
import type { ModelReasoningLevel } from "@codelia/shared-types";
import { ANTHROPIC_DEFAULT_MODEL } from "../../models/anthropic";
import type { ChatInvokeCompletion } from "../../types/llm";
import type {
	BaseChatModel,
	ChatInvokeContext,
	ChatInvokeInput,
	ChatStreamDeltaSink,
} from "../base";
import { createProviderValidationError } from "../failures";
import {
	getProviderLogSettings,
	safeJsonStringify,
	sharedPrefixChars,
	writeProviderLogDump,
} from "../provider-log";
import { LlmStreamTiming } from "../stream-timing";
import { classifyAnthropicFailure } from "./failure";
import {
	toAnthropicMessages,
	toAnthropicToolChoice,
	toAnthropicTools,
	toChatInvokeCompletion,
} from "./serializer";
import {
	bindResponseThinking,
	boundThinkingProfile,
	filterBoundThinking,
} from "./thinking";

/**
 * Maps Messages stream `text_delta` / `thinking_delta` to provider-neutral
 * deltas. `index` is assigned per kind at the first delta of each content
 * block; it groups deltas only (see ChatStreamDelta).
 */
const createAnthropicDeltaObserver = (sink: ChatStreamDeltaSink) => {
	const blockIndexes = new Map<number, number>();
	const kindCounts = { text: 0, reasoning: 0 };
	return (event: { type: string; index?: number; delta?: unknown }): void => {
		if (event.type !== "content_block_delta" || event.index === undefined)
			return;
		const delta = event.delta as
			| { type?: string; text?: unknown; thinking?: unknown }
			| undefined;
		const kind =
			delta?.type === "text_delta"
				? "text"
				: delta?.type === "thinking_delta"
					? "reasoning"
					: null;
		if (!kind) return;
		const text = kind === "text" ? delta?.text : delta?.thinking;
		if (typeof text !== "string" || text.length === 0) return;
		let index = blockIndexes.get(event.index);
		if (index === undefined) {
			index = kindCounts[kind]++;
			blockIndexes.set(event.index, index);
		}
		sink({ kind, index, delta: text });
	};
};

const PROVIDER_NAME = "anthropic" as const;
const DEFAULT_MODEL: string = ANTHROPIC_DEFAULT_MODEL;
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_CLIENT_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_PROMPT_CACHE_CONTROL: CacheControlEphemeral = {
	type: "ephemeral",
};
const FAST_MODE_BETA = "fast-mode-2026-02-01" as const;

// The SDK can report a new stop reason before adding it to its type union.
const checkStopReason = (reason: string | null): void => {
	if (reason === "schema_enforcement_failed") {
		throw createProviderValidationError(
			PROVIDER_NAME,
			"Claude returned schema_enforcement_failed. Output and tool calls were discarded. Check the prompt and schema before retrying.",
		);
	}
};

export type AnthropicOutputEffort =
	| NonNullable<OutputConfig["effort"]>
	| "xhigh";

type AnthropicOutputConfig = Omit<OutputConfig, "effort"> & {
	effort?: AnthropicOutputEffort | null;
};

type AnthropicMessageCreateParams = Omit<
	MessageCreateParamsNonStreaming,
	"output_config"
> & {
	output_config?: AnthropicOutputConfig | null;
	speed?: "standard" | "fast" | null;
	betas?: string[];
};

export type AnthropicInvokeOptions = Partial<
	Omit<
		AnthropicMessageCreateParams,
		"model" | "messages" | "tools" | "tool_choice" | "system" | "stream"
	>
>;

type ReasoningLevelMeta = {
	requested?: ModelReasoningLevel;
	applied?: ModelReasoningLevel;
	fallbackApplied?: boolean;
	budgetPreset?: string;
};

export type ChatAnthropicOptions = {
	client?: Anthropic;
	clientOptions?: ConstructorParameters<typeof Anthropic>[0];
	model?: string;
	maxTokens?: number;
	invokeOptions?: AnthropicInvokeOptions;
	fastMode?: boolean;
	reasoningLevelRequested?: ModelReasoningLevel;
	reasoningLevelApplied?: ModelReasoningLevel;
	reasoningFallbackApplied?: boolean;
	reasoningBudgetPreset?: string;
};

export class ChatAnthropic
	implements BaseChatModel<typeof PROVIDER_NAME, AnthropicInvokeOptions>
{
	readonly provider: typeof PROVIDER_NAME = PROVIDER_NAME;
	readonly model: string;
	readonly classifyFailure = classifyAnthropicFailure;
	private readonly client: Anthropic;
	private readonly defaultMaxTokens: number;
	private readonly defaultInvokeOptions: AnthropicInvokeOptions;
	private readonly fastMode: boolean;
	private readonly reasoningLevelMeta: ReasoningLevelMeta;
	private debugInvokeSeq = 0;
	private lastDebugRequestPayload: string | null = null;

	constructor(options: ChatAnthropicOptions = {}) {
		this.client =
			options.client ??
			new Anthropic({
				timeout: DEFAULT_CLIENT_TIMEOUT_MS,
				...(options.clientOptions ?? {}),
				maxRetries: options.clientOptions?.maxRetries ?? 0,
			});
		this.model = options.model ?? DEFAULT_MODEL;
		this.defaultMaxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
		this.defaultInvokeOptions = { ...(options.invokeOptions ?? {}) };
		this.fastMode = options.fastMode === true;
		this.reasoningLevelMeta = {
			requested: options.reasoningLevelRequested,
			applied: options.reasoningLevelApplied,
			fallbackApplied: options.reasoningFallbackApplied,
			budgetPreset: options.reasoningBudgetPreset,
		};
	}

	async ainvoke(
		input: ChatInvokeInput & { options?: AnthropicInvokeOptions },
		_context?: ChatInvokeContext,
	): Promise<ChatInvokeCompletion> {
		const {
			messages,
			tools: toolDefs,
			toolChoice,
			options,
			model,
			signal,
			onDelta,
		} = input;
		const requestModel = model ?? this.model;
		const profile = boundThinkingProfile(requestModel);
		const { system, messages: anthropicMessages } = toAnthropicMessages(
			messages,
			{ replayThinking: !!profile },
		);
		const enableTools = toolChoice !== "none";
		const tools = enableTools ? toAnthropicTools(toolDefs) : undefined;
		const tool_choice = enableTools
			? toAnthropicToolChoice(toolChoice)
			: undefined;
		const resolvedOptions: AnthropicInvokeOptions = {
			...this.defaultInvokeOptions,
			...(options ?? {}),
		};
		const { max_tokens, ...rest } = resolvedOptions;

		const request: AnthropicMessageCreateParams = {
			model: requestModel,
			max_tokens: max_tokens ?? this.defaultMaxTokens,
			messages: anthropicMessages as AnthropicMessageCreateParams["messages"],
			...rest,
			...(system ? { system } : {}),
			...(tools ? { tools } : {}),
			...(tool_choice ? { tool_choice } : {}),
		};
		if (profile) {
			const { label } = profile;
			if (
				!profile.supportsFast &&
				(this.fastMode || request.speed === "fast")
			) {
				throw createProviderValidationError(
					PROVIDER_NAME,
					`${label} requests do not support Fast mode on the Claude API.`,
				);
			}
			if (
				[request.temperature, request.top_p, request.top_k].some(
					(value) => value !== undefined,
				)
			) {
				throw createProviderValidationError(
					PROVIDER_NAME,
					`${label} must omit temperature, top_p and top_k.`,
				);
			}
			if (request.thinking?.type === "enabled") {
				throw createProviderValidationError(
					PROVIDER_NAME,
					`${label} must use adaptive thinking instead of legacy budget_tokens.`,
				);
			}
			if (
				!profile.allowsForcedTools &&
				(tool_choice?.type === "any" || tool_choice?.type === "tool")
			) {
				throw createProviderValidationError(
					PROVIDER_NAME,
					`${label} does not support required or named tool choice. Use auto tool choice.`,
				);
			}
			if (
				!profile.allowsDisabledThinking &&
				request.thinking &&
				request.thinking.type !== "adaptive"
			) {
				throw createProviderValidationError(
					PROVIDER_NAME,
					`${label} requires adaptive thinking.`,
				);
			}
			if (!request.thinking || request.thinking.type === "adaptive") {
				request.thinking = {
					type: "adaptive",
					display: "summarized",
					...request.thinking,
				};
			}
			request.messages = filterBoundThinking(request);
			if (request.messages.at(-1)?.role !== "user") {
				throw createProviderValidationError(
					PROVIDER_NAME,
					`${label} must end with a user or tool-result turn; assistant prefill is unsupported.`,
				);
			}
		}
		// Enable Claude automatic prompt caching by default.
		if (request.cache_control === undefined) {
			request.cache_control = DEFAULT_PROMPT_CACHE_CONTROL;
		}
		if (this.fastMode) {
			request.speed = "fast";
			request.betas = [...(request.betas ?? []), FAST_MODE_BETA];
		}
		const debugSeq = this.nextDebugInvokeSeq();
		await this.debugRequestIfEnabled(request, debugSeq);

		const requestOptions = signal ? { signal } : undefined;
		const timing = new LlmStreamTiming();
		const stream = this.fastMode
			? this.client.beta.messages.stream(
					request as Parameters<typeof this.client.beta.messages.stream>[0],
					requestOptions,
				)
			: this.client.messages.stream(
					request as MessageCreateParamsNonStreaming,
					requestOptions,
				);
		const observeDelta = onDelta ? createAnthropicDeltaObserver(onDelta) : null;
		for await (const event of stream) {
			// A failed schema can leave an incomplete tool block or unparseable JSON.
			if (event.type === "message_delta")
				checkStopReason(event.delta.stop_reason);
			timing.observeAnthropicEvent(event);
			observeDelta?.(event);
		}
		const response = (await stream.finalMessage()) as unknown as Message;
		const measuredTiming = timing.finish();
		checkStopReason(response.stop_reason);
		await this.debugResponseIfEnabled(response, debugSeq);
		const completion = toChatInvokeCompletion(response, {
			reasoning_requested: this.reasoningLevelMeta.requested,
			reasoning_applied: this.reasoningLevelMeta.applied,
			reasoning_fallback: this.reasoningLevelMeta.fallbackApplied,
			reasoning_budget_preset: this.reasoningLevelMeta.budgetPreset,
			preserveBlocks: !!profile,
		});
		if (profile)
			bindResponseThinking(request, response.content, completion.messages);
		return {
			...completion,
			...(measuredTiming ? { timing: measuredTiming } : {}),
		};
	}

	private nextDebugInvokeSeq(): number {
		const seq = this.debugInvokeSeq + 1;
		this.debugInvokeSeq = seq;
		return seq;
	}

	private async debugRequestIfEnabled(
		request: AnthropicMessageCreateParams,
		seq: number,
	): Promise<void> {
		const settings = getProviderLogSettings();
		if (!settings.enabled && !settings.dumpDir) {
			return;
		}
		const payload = safeJsonStringify(request);
		const hash = createHash("sha256")
			.update(payload)
			.digest("hex")
			.slice(0, 16);
		const toolsHash = createHash("sha256")
			.update(safeJsonStringify(request.tools ?? []))
			.digest("hex")
			.slice(0, 12);
		const systemHash = createHash("sha256")
			.update(safeJsonStringify(request.system ?? ""))
			.digest("hex")
			.slice(0, 12);
		const previous = this.lastDebugRequestPayload;
		const shared = previous
			? sharedPrefixChars(previous, payload)
			: payload.length;
		const sharedRatio = payload.length
			? ((shared / payload.length) * 100).toFixed(1)
			: "100.0";
		if (settings.enabled) {
			console.error(
				`[anthropic.request] seq=${seq} bytes=${payload.length} sha256_16=${hash} shared_prefix=${shared} shared_ratio=${sharedRatio}% tools_sha=${toolsHash} system_sha=${systemHash}`,
			);
		}
		if (settings.dumpDir) {
			try {
				await writeProviderLogDump(
					settings,
					PROVIDER_NAME,
					seq,
					"request",
					request,
				);
			} catch (error) {
				if (settings.enabled) {
					console.error(
						`[anthropic.request] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
		this.lastDebugRequestPayload = payload;
	}

	private async debugResponseIfEnabled(
		response: Message,
		seq: number,
	): Promise<void> {
		const settings = getProviderLogSettings();
		if (!settings.enabled && !settings.dumpDir) {
			return;
		}
		if (settings.enabled) {
			const usage = response.usage;
			const inputTokens = usage?.input_tokens ?? 0;
			const outputTokens = usage?.output_tokens ?? 0;
			const cachedRead = usage?.cache_read_input_tokens ?? 0;
			const cachedCreate = usage?.cache_creation_input_tokens ?? 0;
			const blocks = Array.isArray(response.content) ? response.content : [];
			const blockKinds = new Set<string>();
			for (const block of blocks) {
				const kind =
					block && typeof block === "object" && "type" in block
						? String((block as { type?: unknown }).type ?? "unknown")
						: "unknown";
				blockKinds.add(kind);
			}
			console.error(
				`[anthropic.response] seq=${seq} id=${response.id} stop=${String(response.stop_reason ?? "unknown")} blocks=${blocks.length} kinds=${Array.from(blockKinds).join(",")} tok_in=${inputTokens} tok_out=${outputTokens} cache_read=${cachedRead} cache_create=${cachedCreate}`,
			);
		}
		if (settings.dumpDir) {
			try {
				await writeProviderLogDump(
					settings,
					PROVIDER_NAME,
					seq,
					"response",
					response,
				);
			} catch (error) {
				if (settings.enabled) {
					console.error(
						`[anthropic.response] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
	}
}
