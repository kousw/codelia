import { createHash } from "node:crypto";
import type { ModelReasoningLevel } from "@codelia/shared-types";
import OpenAI, { type ClientOptions } from "openai";
import type { ChatCompletionCreateParamsStreaming } from "openai/resources/chat/completions/completions";
import {
	MOONSHOT_DEFAULT_MODEL,
	MOONSHOT_K3_2_FLASH,
	MOONSHOT_K3_TOKEN_LIMIT,
} from "../../models/moonshot";
import type { ChatInvokeCompletion } from "../../types/llm";
import type { BaseChatModel, ChatInvokeInput } from "../base";
import { emitChatCompletionChunkDeltas } from "../chat-completion-deltas";
import {
	createProviderValidationError,
	ProviderFailureError,
} from "../failures";
import {
	getProviderLogSettings,
	safeJsonStringify,
	sharedPrefixChars,
	writeProviderLogDump,
} from "../provider-log";
import { LlmStreamTiming } from "../stream-timing";
import { classifyMoonshotFailure } from "./failure";
import {
	appendMoonshotChatCompletionChunk,
	createMoonshotStreamAccumulator,
	type MoonshotChatCompletionChunk,
	toMoonshotChatInvokeCompletion,
	toMoonshotMessages,
	toMoonshotToolChoice,
	toMoonshotTools,
} from "./serializer";

const PROVIDER_NAME = "moonshot" as const;
const DEFAULT_BASE_URL = "https://api.moonshot.ai/v1";
const DEFAULT_REQUEST_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export type MoonshotInvokeOptions = {
	max_completion_tokens?: number;
	response_format?: unknown;
};

export type ChatMoonshotOptions = {
	apiKey?: string;
	baseURL?: string;
	fetch?: typeof fetch;
	model?: string;
	timeoutMs?: number;
	maxRetries?: number;
	reasoningLevelRequested?: ModelReasoningLevel;
	reasoningEffort?: MoonshotReasoningEffort;
};

export type MoonshotReasoningEffort = ModelReasoningLevel;

// Flash fixes sampling and always thinks. Only forward supported overrides,
// including for untyped callers, and leave the 131,072 default to the API.
const flashOptions = (
	options: MoonshotInvokeOptions = {},
): MoonshotInvokeOptions => {
	const { max_completion_tokens, response_format } = options;
	if (
		max_completion_tokens !== undefined &&
		(!Number.isInteger(max_completion_tokens) ||
			max_completion_tokens < 1 ||
			max_completion_tokens > MOONSHOT_K3_TOKEN_LIMIT)
	) {
		throw createProviderValidationError(
			"moonshot",
			`Kimi K3.2 Flash max_completion_tokens must be an integer between 1 and ${MOONSHOT_K3_TOKEN_LIMIT}`,
		);
	}
	return { max_completion_tokens, response_format };
};

type MoonshotRequest = {
	model: string;
	messages: ReturnType<typeof toMoonshotMessages>;
	stream: true;
	stream_options: { include_usage: true };
	reasoning_effort: MoonshotReasoningEffort;
	tools?: ReturnType<typeof toMoonshotTools>;
	tool_choice?: ReturnType<typeof toMoonshotToolChoice>;
	max_completion_tokens?: number;
	response_format?: unknown;
};

export class ChatMoonshot
	implements BaseChatModel<typeof PROVIDER_NAME, MoonshotInvokeOptions>
{
	readonly provider: typeof PROVIDER_NAME = PROVIDER_NAME;
	readonly model: string;
	readonly classifyFailure = classifyMoonshotFailure;
	private readonly apiKey?: string;
	private readonly clientOptions: Omit<ClientOptions, "apiKey">;
	private readonly reasoningLevelRequested?: ModelReasoningLevel;
	private readonly reasoningEffort?: MoonshotReasoningEffort;
	private debugInvokeSeq = 0;
	private lastDebugRequestPayload: string | null = null;

	constructor(options: ChatMoonshotOptions = {}) {
		this.apiKey = options.apiKey;
		this.model = options.model ?? MOONSHOT_DEFAULT_MODEL;
		this.reasoningLevelRequested = options.reasoningLevelRequested;
		this.reasoningEffort = options.reasoningEffort;
		this.clientOptions = {
			baseURL: (options.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
			timeout: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
			maxRetries: options.maxRetries ?? 0,
			...(options.fetch ? { fetch: options.fetch } : {}),
		};
	}

	async ainvoke(
		input: ChatInvokeInput & { options?: MoonshotInvokeOptions },
	): Promise<ChatInvokeCompletion> {
		if (!this.apiKey) {
			throw new Error("Moonshot API key is required");
		}
		const tools = toMoonshotTools(input.tools);
		const toolChoice = toMoonshotToolChoice(input.toolChoice);
		const model = input.model ?? this.model;
		const flash = model === MOONSHOT_K3_2_FLASH;
		// A per-call Flash override must not inherit a different model's mapped effort.
		const flashDefault =
			model === this.model ? this.reasoningEffort : undefined;
		const requested =
			this.reasoningLevelRequested ??
			(flash ? (flashDefault ?? "max") : "medium");
		const effort = flash ? requested : (this.reasoningEffort ?? "max");
		if (!flash && (effort === "medium" || effort === "xhigh")) {
			throw createProviderValidationError(
				"moonshot",
				"Moonshot medium and xhigh efforts require kimi-k3.2-flash",
			);
		}
		const request: MoonshotRequest = {
			model,
			messages: toMoonshotMessages(input.messages),
			stream: true,
			stream_options: { include_usage: true },
			reasoning_effort: effort,
			...(flash ? flashOptions(input.options) : input.options),
			...(tools ? { tools } : {}),
			...(toolChoice ? { tool_choice: toolChoice } : {}),
		};
		const seq = this.nextDebugInvokeSeq();
		await this.debugRequestIfEnabled(request, seq);
		const client = new OpenAI({ apiKey: this.apiKey, ...this.clientOptions });
		const timing = new LlmStreamTiming();
		const accumulator = createMoonshotStreamAccumulator();
		try {
			const stream = await client.chat.completions.create(
				request as ChatCompletionCreateParamsStreaming,
				{ signal: input.signal },
			);
			for await (const chunk of stream) {
				const event = chunk as MoonshotChatCompletionChunk;
				if (
					flash &&
					event.choices?.some((choice) => choice.delta?.reasoning_content)
				) {
					timing.observeReasoningStart("reasoning_item");
				}
				timing.observeChatChunk(chunk);
				if (flash && event.choices?.some((choice) => choice.finish_reason))
					timing.complete();
				appendMoonshotChatCompletionChunk(accumulator, event);
				if (input.onDelta) emitChatCompletionChunkDeltas(input.onDelta, chunk);
			}
		} catch (error) {
			const failure = classifyMoonshotFailure(error);
			throw new ProviderFailureError(
				accumulator.rawChunkCount > 0
					? { ...failure, retryable: false, delivery: "buffered" }
					: failure,
				{ cause: error },
			);
		}
		const measuredTiming = timing.finish();
		await this.debugResponseIfEnabled(accumulator, seq);
		return {
			...toMoonshotChatInvokeCompletion(accumulator, {
				model,
				reasoningRequested: requested,
				reasoningApplied: request.reasoning_effort,
				reasoningFallback: requested !== request.reasoning_effort,
			}),
			...(measuredTiming ? { timing: measuredTiming } : {}),
		};
	}

	private nextDebugInvokeSeq(): number {
		this.debugInvokeSeq += 1;
		return this.debugInvokeSeq;
	}

	private async debugRequestIfEnabled(
		request: MoonshotRequest,
		seq: number,
	): Promise<void> {
		const settings = getProviderLogSettings();
		if (!settings.enabled && !settings.dumpDir) return;
		const payload = safeJsonStringify(request);
		const hash = createHash("sha256")
			.update(payload)
			.digest("hex")
			.slice(0, 16);
		const previous = this.lastDebugRequestPayload;
		const shared = previous
			? sharedPrefixChars(previous, payload)
			: payload.length;
		if (settings.enabled) {
			console.error(
				`[moonshot.request] seq=${seq} bytes=${payload.length} sha256_16=${hash} shared_prefix=${shared}`,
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
						`[moonshot.request] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
		this.lastDebugRequestPayload = payload;
	}

	private async debugResponseIfEnabled(
		response: ReturnType<typeof createMoonshotStreamAccumulator>,
		seq: number,
	): Promise<void> {
		const settings = getProviderLogSettings();
		if (!settings.enabled && !settings.dumpDir) return;
		if (settings.enabled) {
			console.error(
				`[moonshot.response] seq=${seq} id=${response.id ?? "unknown"} chunks=${response.rawChunkCount} finish=${response.finishReason ?? "unknown"} tok_in=${response.usage?.prompt_tokens ?? 0} tok_out=${response.usage?.completion_tokens ?? 0}`,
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
						`[moonshot.response] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
	}
}

export type { MoonshotChatCompletionChunk, MoonshotUsage } from "./serializer";
