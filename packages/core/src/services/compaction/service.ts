import type { LlmRetryEvent } from "@codelia/shared-types";
import {
	describeImageReferences,
	imageReferenceRegistry,
	isImageRegistry,
} from "../../content/image-references";
import type { BaseChatModel, ChatInvokeContext } from "../../llm/base";
import { isAbortLikeProviderError } from "../../llm/failures";
import {
	invokeWithRetry,
	type LlmRetryDependencies,
	type LlmRetryPolicy,
	resolveLlmRetryPolicy,
} from "../../llm/retry";
import type { ModelRegistry } from "../../models/registry";
import { parseQualifiedModelId, resolveModel } from "../../models/registry";
import type {
	AssistantMessage,
	BaseMessage,
	ChatInvokeUsage,
	SystemMessage,
	UserMessage,
} from "../../types/llm";
import type { CompactionConfig } from "./config";

const DEFAULT_THRESHOLD_RATIO = 0.85;
const DEFAULT_RETAIN_LAST_TURNS = 1;
const DEFAULT_SUMMARY_PROMPT =
	"Summarize the conversation so it can be continued later. Focus on decisions, results, constraints, and next steps. Keep it concise and factual.";
const DEFAULT_RETAIN_PROMPT =
	"List concrete details that must be preserved verbatim. Include tool output refs, file paths, identifiers, commands, TODOs, and any critical decisions.";
const COMPACTION_RETAIN_PREFIX = "[codelia.compaction.retain]\n";
const COMPACTION_SUMMARY_PREFIX = "[codelia.compaction.summary]\n";

export type CompactionDependencies = {
	modelRegistry: ModelRegistry;
};

export type CompactionInvokeOptions = {
	signal?: AbortSignal;
	invokeContext?: ChatInvokeContext;
	retryPolicy?: Partial<LlmRetryPolicy>;
	retryDependencies?: LlmRetryDependencies;
};

export type CompactionResult = {
	compacted: boolean;
	compactedMessages: BaseMessage[];
	usage: ChatInvokeUsage | null;
};

type NormalizedCompactionConfig = {
	enabled: boolean;
	auto: boolean;
	thresholdRatio: number;
	model: string | null;
	summaryPrompt: string;
	summaryDirectives: string[];
	retainPrompt: string | null;
	retainDirectives: string[];
	retainLastTurns: number;
};

export class CompactionService {
	private readonly config: NormalizedCompactionConfig;
	private readonly modelRegistry: ModelRegistry;

	constructor(config: CompactionConfig, deps: CompactionDependencies) {
		this.config = CompactionService.normalizeConfig(config);
		this.modelRegistry = deps.modelRegistry;
	}

	async shouldCompact(
		llm: BaseChatModel,
		usage: ChatInvokeUsage | null,
		estimatedInputTokens?: number,
	): Promise<boolean> {
		if (!this.config.enabled) {
			return false;
		}

		if (!this.config.auto) {
			return false;
		}

		if (!usage && estimatedInputTokens === undefined) {
			return false;
		}

		let contextLimit: number;
		try {
			contextLimit = await this.resolveContextLimit(llm, usage);
		} catch {
			return false;
		}
		const threshold = Math.floor(contextLimit * this.config.thresholdRatio);
		return (
			Math.max(usage?.total_tokens ?? 0, estimatedInputTokens ?? 0) >= threshold
		);
	}

	async compact(
		llm: BaseChatModel,
		messages: BaseMessage[],
		options?: CompactionInvokeOptions,
	): Promise<CompactionResult> {
		const stream = this.compactStream(llm, messages, options);
		while (true) {
			const next = await stream.next();
			if (next.done) {
				return next.value;
			}
		}
	}

	async *compactStream(
		llm: BaseChatModel,
		messages: BaseMessage[],
		options?: CompactionInvokeOptions,
	): AsyncGenerator<LlmRetryEvent, CompactionResult> {
		if (!this.config.enabled) {
			return {
				compacted: false,
				compactedMessages: messages,
				usage: null,
			};
		}

		const preparedMessages = this.prepareMessagesForSummary(messages);
		if (preparedMessages.length === 0) {
			return {
				compacted: false,
				compactedMessages: messages,
				usage: null,
			};
		}
		const prompt = this.buildCompactionPrompt();
		const interruptMessage: UserMessage = {
			role: "user",
			content: prompt,
		};
		const describedMessages = describeImageReferences([
			...preparedMessages,
			interruptMessage,
		]);

		let response: Awaited<ReturnType<BaseChatModel["ainvoke"]>>;
		try {
			response = yield* invokeWithRetry({
				operation: (attemptSignal) =>
					llm.ainvoke(
						{
							messages: describedMessages,
							tools: null,
							toolChoice: "none",
							...(attemptSignal ? { signal: attemptSignal } : {}),
							...(this.config.model ? { model: this.config.model } : {}),
						},
						options?.invokeContext,
					),
				classifyFailure: llm.classifyFailure,
				policy: resolveLlmRetryPolicy({
					...options?.retryPolicy,
					...llm.retryPolicy,
				}),
				signal: options?.signal,
				dependencies: options?.retryDependencies,
			});
		} catch (error) {
			if (isAbortLikeProviderError(error)) {
				throw error;
			}
			return {
				compacted: false,
				compactedMessages: messages,
				usage: null,
			};
		}

		const responseText = extractAssistantText(response.messages);
		const parsed = this.parseCompactionResponse(responseText);
		const summary = parsed.summary || parsed.fallbackSummary;
		const retain = parsed.retain;
		if (!summary && !retain) {
			return {
				compacted: false,
				compactedMessages: messages,
				usage: response.usage ?? null,
			};
		}

		const compactedMessages = this.buildCompactedMessages(
			messages,
			retain,
			summary,
		);

		return {
			compacted: true,
			compactedMessages,
			usage: response.usage ?? null,
		};
	}

	private prepareMessagesForSummary(messages: BaseMessage[]): BaseMessage[] {
		if (messages.length === 0) return messages;
		const prepared = messages
			.filter((message) => !isCompactionMemoryMessage(message))
			.map((message) => ({ ...message }));
		if (prepared.length === 0) {
			return prepared;
		}
		const last = prepared[prepared.length - 1];
		if (last.role === "assistant" && last.tool_calls?.length) {
			if (last.content) {
				const replacement: AssistantMessage = {
					role: "assistant",
					content: last.content,
					name: last.name,
				};
				prepared[prepared.length - 1] = replacement;
			} else {
				prepared.pop();
			}
		}
		return prepared;
	}

	private buildCompactionPrompt(): string {
		const lines: string[] = [
			"You are summarizing the conversation for context compaction.",
			"Respond only with the XML-like tags below and nothing else:",
		];

		if (this.config.retainPrompt !== null) {
			lines.push("<retain>...</retain>");
		}
		lines.push("<summary>...</summary>", "");

		if (this.config.retainPrompt !== null) {
			lines.push("Retain instructions:", this.config.retainPrompt.trim());
			lines.push(
				...this.config.retainDirectives.map((directive) => `- ${directive}`),
			);
			lines.push("");
		}

		lines.push("Summary instructions:", this.config.summaryPrompt.trim());
		lines.push(
			...this.config.summaryDirectives.map((directive) => `- ${directive}`),
		);

		return lines.join("\n").trim();
	}

	private parseCompactionResponse(text: string): {
		retain: string;
		summary: string;
		fallbackSummary: string;
	} {
		const retain =
			this.config.retainPrompt === null ? "" : extractTag(text, "retain");
		const summary = extractTag(text, "summary");
		const fallbackSummary = text
			.replace(/<retain>[\s\S]*?<\/retain>/gi, "")
			.replace(/<summary>|<\/summary>/gi, "")
			.trim();
		return {
			retain: retain.trim(),
			summary: summary.trim(),
			fallbackSummary,
		};
	}

	private buildCompactedMessages(
		messages: BaseMessage[],
		retain: string,
		summary: string,
	): BaseMessage[] {
		const systemMessages: SystemMessage[] = [];
		const nonSystemMessages: BaseMessage[] = [];

		for (const message of messages) {
			if (message.role === "system") {
				systemMessages.push(message);
			} else {
				nonSystemMessages.push(message);
			}
		}

		const existingMemory = this.collectCompactionMemory(nonSystemMessages);
		const mergedRetain = mergeCompactionMemory(
			existingMemory.retainEntries,
			retain,
		);
		const mergedSummary =
			summary.trim() ||
			existingMemory.summaryEntries[existingMemory.summaryEntries.length - 1] ||
			"";
		const conversationMessages = nonSystemMessages.filter(
			(message) =>
				!isCompactionMemoryMessage(message) && !isImageRegistry(message),
		);

		const tail = this.normalizeRetainedTail(
			this.getLastTurns(conversationMessages, this.config.retainLastTurns),
		);

		const compacted: BaseMessage[] = [...systemMessages];

		if (mergedRetain) {
			compacted.push({
				role: "user",
				content: `${COMPACTION_RETAIN_PREFIX}${mergedRetain}`,
			});
		}

		if (mergedSummary) {
			compacted.push({
				role: "user",
				content: `${COMPACTION_SUMMARY_PREFIX}${mergedSummary}`,
			});
		}

		const imageRegistry = imageReferenceRegistry(messages);
		if (imageRegistry) compacted.push(imageRegistry);
		compacted.push(...tail);
		return compacted;
	}

	private collectCompactionMemory(messages: BaseMessage[]): {
		retainEntries: string[];
		summaryEntries: string[];
	} {
		const retainEntries: string[] = [];
		const summaryEntries: string[] = [];
		for (const message of messages) {
			const parsed = parseCompactionMemory(message);
			if (!parsed) {
				continue;
			}
			if (parsed.kind === "retain") {
				retainEntries.push(parsed.body);
				continue;
			}
			summaryEntries.push(parsed.body);
		}
		return { retainEntries, summaryEntries };
	}

	private normalizeRetainedTail(messages: BaseMessage[]): BaseMessage[] {
		const normalized: BaseMessage[] = [];
		for (const message of messages) {
			if (message.role === "user") {
				normalized.push(message);
				continue;
			}
			if (message.role !== "assistant") {
				continue;
			}
			const assistant: AssistantMessage = {
				role: "assistant",
				content: message.content,
				...(message.name ? { name: message.name } : {}),
				...(message.refusal ? { refusal: message.refusal } : {}),
			};
			if (assistant.content == null && assistant.refusal == null) {
				continue;
			}
			normalized.push(assistant);
		}
		return normalized;
	}

	private getLastTurns(
		messages: BaseMessage[],
		retainLastTurns: number,
	): BaseMessage[] {
		if (retainLastTurns <= 0) return [];
		let remaining = retainLastTurns;
		let startIndex = 0;

		for (let i = messages.length - 1; i >= 0; i -= 1) {
			if (messages[i].role === "user") {
				remaining -= 1;
				if (remaining === 0) {
					startIndex = i;
					break;
				}
			}
		}

		if (remaining > 0) {
			startIndex = 0;
		}

		return messages.slice(startIndex);
	}

	private async resolveContextLimit(
		llm: BaseChatModel,
		usage: ChatInvokeUsage | null,
	): Promise<number> {
		const candidates = [usage?.model, llm.model].filter(
			(value, index, list): value is string =>
				typeof value === "string" &&
				value.length > 0 &&
				list.indexOf(value) === index,
		);
		for (const candidate of candidates) {
			const modelSpec = this.resolveModelSpecWithSnapshotFallback(
				llm.provider,
				candidate,
			);
			if (modelSpec?.maxInputTokens && modelSpec.maxInputTokens > 0) {
				return modelSpec.maxInputTokens;
			}
			if (modelSpec?.contextWindow && modelSpec.contextWindow > 0) {
				return modelSpec.contextWindow;
			}
		}
		const fallbackModel = candidates[0] ?? llm.model;
		throw new Error(
			`Missing context limit for ${llm.provider}/${fallbackModel} in model registry`,
		);
	}

	private resolveModelSpecWithSnapshotFallback(
		provider: BaseChatModel["provider"],
		modelId: string,
	) {
		const direct = resolveModel(this.modelRegistry, modelId, provider);
		if (direct) return direct;
		const baseId = stripSnapshotSuffix(modelId);
		if (baseId && baseId !== modelId) {
			const baseSpec = resolveModel(this.modelRegistry, baseId, provider);
			if (baseSpec) return baseSpec;
		}

		const qualified = parseQualifiedModelId(modelId);
		if (qualified) {
			const qualifiedDirect =
				resolveModel(
					this.modelRegistry,
					qualified.modelId,
					qualified.provider,
				) ??
				resolveModel(
					this.modelRegistry,
					`${qualified.provider}/${qualified.modelId}`,
					qualified.provider,
				);
			if (qualifiedDirect) return qualifiedDirect;
			const qualifiedBaseId = stripSnapshotSuffix(qualified.modelId);
			if (qualifiedBaseId && qualifiedBaseId !== qualified.modelId) {
				const qualifiedBase =
					resolveModel(
						this.modelRegistry,
						qualifiedBaseId,
						qualified.provider,
					) ??
					resolveModel(
						this.modelRegistry,
						`${qualified.provider}/${qualifiedBaseId}`,
						qualified.provider,
					);
				if (qualifiedBase) return qualifiedBase;
			}
		}

		return resolveModel(this.modelRegistry, modelId);
	}

	private static normalizeConfig(
		config: CompactionConfig,
	): NormalizedCompactionConfig {
		const retainLastTurnsRaw =
			config.retainLastTurns ?? DEFAULT_RETAIN_LAST_TURNS;
		return {
			enabled: config.enabled ?? true,
			auto: config.auto ?? true,
			thresholdRatio: config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO,
			model: config.model ?? null,
			summaryPrompt: config.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT,
			summaryDirectives: config.summaryDirectives ?? [],
			retainPrompt:
				config.retainPrompt === undefined
					? DEFAULT_RETAIN_PROMPT
					: config.retainPrompt,
			retainDirectives: config.retainDirectives ?? [],
			retainLastTurns: Math.max(0, Math.floor(retainLastTurnsRaw)),
		};
	}
}

const extractTag = (text: string, tag: string): string => {
	const regex = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
	const match = text.match(regex);
	return match?.[1]?.trim() ?? "";
};

const parseCompactionMemory = (
	message: BaseMessage,
): { kind: "retain" | "summary"; body: string } | null => {
	if (message.role !== "user" || typeof message.content !== "string") {
		return null;
	}
	if (message.content.startsWith(COMPACTION_RETAIN_PREFIX)) {
		return {
			kind: "retain",
			body: message.content.slice(COMPACTION_RETAIN_PREFIX.length).trim(),
		};
	}
	if (message.content.startsWith(COMPACTION_SUMMARY_PREFIX)) {
		return {
			kind: "summary",
			body: message.content.slice(COMPACTION_SUMMARY_PREFIX.length).trim(),
		};
	}
	return null;
};

const isCompactionMemoryMessage = (message: BaseMessage): boolean =>
	parseCompactionMemory(message) !== null;

const mergeCompactionMemory = (existing: string[], next: string): string => {
	const ordered = [...existing, next];
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const entry of ordered) {
		const normalized = entry.trim();
		if (!normalized || seen.has(normalized)) {
			continue;
		}
		seen.add(normalized);
		merged.push(normalized);
	}
	return merged.join("\n\n");
};

const stripSnapshotSuffix = (modelId: string): string =>
	modelId.replace(/-[0-9]{4}-[0-9]{2}-[0-9]{2}$/, "");

const extractAssistantText = (messages: BaseMessage[]): string =>
	messages
		.flatMap((message) => {
			if (message.role !== "assistant" || message.content == null) {
				return [];
			}
			if (typeof message.content === "string") {
				return [message.content];
			}
			return [
				message.content
					.map((part) => {
						if (part.type === "text") return part.text;
						if (part.type === "other") {
							try {
								return JSON.stringify(part.payload);
							} catch {
								return String(part.payload);
							}
						}
						return "";
					})
					.join(""),
			];
		})
		.join("\n")
		.trim();
