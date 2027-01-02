import { createHash } from "node:crypto";
import type { ModelReasoningLevel } from "@codelia/shared-types";
import OpenAI, { type ClientOptions } from "openai";
import type {
	Response,
	ResponseCreateParamsBase,
} from "openai/resources/responses/responses";
import {
	XAI_DEFAULT_MODEL,
	XAI_DEFAULT_REASONING_EFFORT,
	XAI_GROK_5_BETA,
} from "../../models/xai";
import type { ChatInvokeCompletion } from "../../types/llm";
import type {
	BaseChatModel,
	ChatInvokeContext,
	ChatInvokeInput,
} from "../base";
import {
	classifyOpenAiCompatibleFailure,
	createProviderValidationError,
} from "../failures";
import { invokeOpenAiHttp } from "../openai/http-transport";
import { extractInstructions } from "../openai/serializer";
import { createOpenAiDeltaObserver } from "../openai/stream-deltas";
import {
	getProviderLogSettings,
	safeJsonStringify,
	sharedPrefixChars,
	writeProviderLogDump,
} from "../provider-log";
import { LlmStreamTiming } from "../stream-timing";
import { createGrok5BetaClient, validateGrok5BetaRequest } from "./grok-5-beta";
import {
	toXaiChatInvokeCompletion,
	toXaiResponsesInput,
	toXaiResponsesToolChoice,
	toXaiResponsesTools,
} from "./serializer";

const PROVIDER_NAME = "xai" as const;
const XAI_BASE_URL = "https://api.x.ai/v1";
const DEFAULT_REQUEST_TIMEOUT_MS = 60 * 60 * 1000;

export type XaiReasoningEffort = ModelReasoningLevel;

export type XaiInvokeOptions = Omit<
	ResponseCreateParamsBase,
	"model" | "input" | "tools" | "tool_choice" | "stream" | "reasoning"
> & {
	reasoningEffort?: XaiReasoningEffort;
};

type ReasoningLevelMeta = {
	requested?: ModelReasoningLevel;
	applied?: ModelReasoningLevel;
	fallbackApplied?: boolean;
};

export type ChatXaiOptions = {
	client?: OpenAI;
	clientOptions?: ClientOptions;
	model?: string;
	reasoningEffort?: XaiReasoningEffort;
	reasoningLevelRequested?: ModelReasoningLevel;
	reasoningLevelApplied?: ModelReasoningLevel;
	reasoningFallbackApplied?: boolean;
};

export class ChatXai
	implements BaseChatModel<typeof PROVIDER_NAME, XaiInvokeOptions>
{
	readonly provider: typeof PROVIDER_NAME = PROVIDER_NAME;
	readonly model: string;
	readonly classifyFailure = (error: unknown) =>
		classifyOpenAiCompatibleFailure(PROVIDER_NAME, error);
	private readonly client: OpenAI;
	private readonly defaultReasoningEffort: XaiReasoningEffort;
	private readonly reasoningLevelMeta: ReasoningLevelMeta;
	private debugInvokeSeq = 0;
	private lastDebugRequestPayload: string | null = null;

	constructor(options: ChatXaiOptions = {}) {
		this.model = options.model ?? XAI_DEFAULT_MODEL;
		const beta = this.model === XAI_GROK_5_BETA;
		this.client = beta
			? createGrok5BetaClient(options, DEFAULT_REQUEST_TIMEOUT_MS)
			: (options.client ??
				new OpenAI({
					baseURL: XAI_BASE_URL,
					timeout: DEFAULT_REQUEST_TIMEOUT_MS,
					...(options.clientOptions ?? {}),
					maxRetries: options.clientOptions?.maxRetries ?? 0,
				}));
		this.defaultReasoningEffort =
			options.reasoningEffort ??
			(beta ? "medium" : XAI_DEFAULT_REASONING_EFFORT);
		this.reasoningLevelMeta = {
			requested: options.reasoningLevelRequested,
			applied: options.reasoningLevelApplied,
			fallbackApplied: options.reasoningFallbackApplied,
		};
	}

	async ainvoke(
		input: ChatInvokeInput & { options?: XaiInvokeOptions },
		context?: ChatInvokeContext,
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
		const selectedModel = model ?? this.model;
		const beta = this.model === XAI_GROK_5_BETA;
		if (
			beta !== (selectedModel === XAI_GROK_5_BETA) ||
			(options && Object.hasOwn(options, "model"))
		) {
			throw createProviderValidationError(
				"xai",
				"Switching to or from grok-5-beta requires a new ChatXai client",
			);
		}
		const inputItems = toXaiResponsesInput(messages, selectedModel);
		const instructions = extractInstructions(messages);
		const tools = toXaiResponsesTools(toolDefs);
		const tool_choice = toXaiResponsesToolChoice(toolChoice);
		const { reasoningEffort, ...rest } = options ?? {};
		const effort = reasoningEffort ?? this.defaultReasoningEffort;
		if (beta) validateGrok5BetaRequest(rest, effort);
		else if (effort === "max")
			throw createProviderValidationError(
				"xai",
				"Only grok-5-beta supports max reasoning on xAI",
			);
		const request: ResponseCreateParamsBase = {
			model: selectedModel,
			input: inputItems as ResponseCreateParamsBase["input"],
			...rest,
			...(tools ? { tools } : {}),
			...(tool_choice ? { tool_choice } : {}),
			store: rest.store ?? false,
			reasoning: {
				effort,
			},
		};
		if (instructions) {
			request.instructions = instructions;
		}
		const includeSet = new Set(request.include ?? []);
		includeSet.add("reasoning.encrypted_content");
		if (tools?.some((tool) => tool.type === "web_search")) {
			includeSet.add("web_search_call.action.sources");
		}
		request.include = Array.from(includeSet);
		if (context?.sessionKey && !request.prompt_cache_key) {
			request.prompt_cache_key = context.sessionKey;
		}

		const debugSeq = this.nextDebugInvokeSeq();
		await this.debugRequestIfEnabled(request, debugSeq);
		const timing = new LlmStreamTiming();
		const deltaObserver = onDelta ? createOpenAiDeltaObserver(onDelta) : null;
		let terminalOutput: Response["output"] | undefined;
		const response = await invokeOpenAiHttp(
			this.client,
			request,
			signal,
			undefined,
			(event) => {
				timing.observeResponsesEvent(event);
				// The shared accumulator favors streamed fragments. The terminal
				// output can be the first snapshot with encrypted reasoning.
				if (
					beta &&
					(event.type === "response.completed" ||
						event.type === "response.incomplete") &&
					event.response.output?.length
				) {
					terminalOutput = event.response.output;
				}
				deltaObserver?.observe(event);
			},
		);
		const measuredTiming = timing.finish();
		if (terminalOutput) response.output = terminalOutput;
		const meta =
			beta &&
			(reasoningEffort !== undefined || !this.reasoningLevelMeta.requested)
				? { requested: effort, applied: effort, fallbackApplied: false }
				: this.reasoningLevelMeta;
		await this.debugResponseIfEnabled(response, debugSeq);
		return {
			...toXaiChatInvokeCompletion(response, {
				reasoning_requested: meta.requested,
				reasoning_applied: meta.applied,
				reasoning_fallback: meta.fallbackApplied,
			}),
			...(measuredTiming ? { timing: measuredTiming } : {}),
		};
	}

	private nextDebugInvokeSeq(): number {
		this.debugInvokeSeq += 1;
		return this.debugInvokeSeq;
	}

	private async debugRequestIfEnabled(
		request: ResponseCreateParamsBase,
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
		const ratio = payload.length
			? ((shared / payload.length) * 100).toFixed(1)
			: "100.0";
		if (settings.enabled) {
			console.error(
				`[xai.request] seq=${seq} bytes=${payload.length} sha256_16=${hash} shared_prefix=${shared} shared_ratio=${ratio}%`,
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
						`[xai.request] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
		this.lastDebugRequestPayload = payload;
	}

	private async debugResponseIfEnabled(
		response: Response,
		seq: number,
	): Promise<void> {
		const settings = getProviderLogSettings();
		if (!settings.enabled && !settings.dumpDir) return;
		if (settings.enabled) {
			console.error(
				`[xai.response] seq=${seq} id=${response.id} status=${response.status} items=${response.output.length} tok_in=${response.usage?.input_tokens ?? 0} cached_in=${response.usage?.input_tokens_details?.cached_tokens ?? 0} tok_out=${response.usage?.output_tokens ?? 0}`,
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
						`[xai.response] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
	}
}
