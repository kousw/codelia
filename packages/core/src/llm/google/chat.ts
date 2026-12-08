import { createHash } from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { GOOGLE_DEFAULT_MODEL, GOOGLE_MODELS } from "../../models/google";
import type { ChatInvokeCompletion } from "../../types/llm/invoke";
import { isFunctionToolDefinition } from "../../types/llm/tools";
import type { BaseChatModel, ChatInvokeInput } from "../base";
import { classifyOpenAiCompatibleFailure } from "../failures";
import {
	getProviderLogSettings,
	safeJsonStringify,
	sharedPrefixChars,
	writeProviderLogDump,
} from "../provider-log";
import { LlmStreamTiming } from "../stream-timing";
import { toGoogleInput } from "./serializer";
import { collectGoogleStream } from "./stream";

export type ChatGoogleOptions = {
	apiKey: string;
	model?: string;
	thinkingLevel?: "low" | "medium" | "high" | "xhigh";
	client?: GoogleGenAI;
};

export class ChatGoogle implements BaseChatModel<"google"> {
	readonly provider = "google" as const;
	readonly classifyFailure = (error: unknown) =>
		classifyOpenAiCompatibleFailure("google", error);
	readonly model: string;
	private readonly client: GoogleGenAI;
	private readonly thinkingLevel?: ChatGoogleOptions["thinkingLevel"];
	private debugInvokeSeq = 0;
	private lastDebugRequestPayload: string | null = null;

	constructor(options: ChatGoogleOptions) {
		if (!options.apiKey.trim()) throw new Error("Google requires an API key");
		this.model = options.model ?? GOOGLE_DEFAULT_MODEL;
		if (!GOOGLE_MODELS.some((entry) => entry.id === this.model))
			throw new Error(`Unsupported Google model: ${this.model}`);
		this.client = options.client ?? new GoogleGenAI({ apiKey: options.apiKey });
		this.thinkingLevel = options.thinkingLevel;
	}

	async ainvoke(input: ChatInvokeInput): Promise<ChatInvokeCompletion> {
		const model = input.model ?? this.model;
		if (!GOOGLE_MODELS.some((entry) => entry.id === model))
			throw new Error(`Unsupported Google model: ${model}`);
		input.signal?.throwIfAborted();
		const { systemInstruction, steps } = toGoogleInput(input.messages);
		const functions = (input.tools ?? []).filter(isFunctionToolDefinition);
		if (functions.length !== (input.tools ?? []).length)
			throw new Error("Google chat does not support hosted tools");
		const tools = functions.map((tool) => ({
			type: "function" as const,
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		}));
		const toolChoice = input.toolChoice;
		if (
			typeof toolChoice === "string" &&
			!["auto", "required", "none"].includes(toolChoice)
		)
			throw new Error("Google chat does not support forced named tool choice");
		const request = {
			model,
			input: steps as Parameters<
				GoogleGenAI["interactions"]["create"]
			>[0]["input"],
			store: false,
			stream: true as const,
			automatic_continuation: false,
			...(systemInstruction ? { system_instruction: systemInstruction } : {}),
			...(tools.length && toolChoice !== "none" ? { tools } : {}),
			generation_config: {
				max_output_tokens: 65_536,
				...(this.thinkingLevel ? { thinking_level: this.thinkingLevel } : {}),
				...(toolChoice && tools.length
					? { tool_choice: toolChoice === "required" ? "any" : toolChoice }
					: {}),
			},
		};
		const debugSeq = this.nextDebugInvokeSeq();
		await this.debugRequestIfEnabled(request, debugSeq);
		const timing = new LlmStreamTiming();
		const result = await this.client.interactions.create(request, {
			...(input.signal ? { signal: input.signal } : {}),
			retries: { strategy: "none" },
		});
		input.signal?.throwIfAborted();
		let assembledInteraction: Record<string, unknown> | undefined;
		const completion = await collectGoogleStream(
			result,
			model,
			input.onDelta,
			timing,
			(interaction) => {
				assembledInteraction = interaction;
			},
		);
		if (assembledInteraction) {
			await this.debugResponseIfEnabled(assembledInteraction, debugSeq);
		}
		return completion;
	}

	private nextDebugInvokeSeq(): number {
		this.debugInvokeSeq += 1;
		return this.debugInvokeSeq;
	}

	private async debugRequestIfEnabled(
		request: Record<string, unknown>,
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
				`[google.request] seq=${seq} bytes=${payload.length} sha256_16=${hash} shared_prefix=${shared} shared_ratio=${ratio}%`,
			);
		}
		if (settings.dumpDir) {
			try {
				await writeProviderLogDump(
					settings,
					this.provider,
					seq,
					"request",
					request,
				);
			} catch (error) {
				// Best-effort debug dump must not abort provider invocation.
				if (settings.enabled) {
					console.error(
						`[google.request] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
		this.lastDebugRequestPayload = payload;
	}

	private async debugResponseIfEnabled(
		interaction: Record<string, unknown>,
		seq: number,
	): Promise<void> {
		const settings = getProviderLogSettings();
		if (!settings.enabled && !settings.dumpDir) return;
		if (settings.enabled) {
			const usage =
				typeof interaction.usage === "object" && interaction.usage !== null
					? (interaction.usage as Record<string, unknown>)
					: undefined;
			const steps = Array.isArray(interaction.steps) ? interaction.steps : [];
			console.error(
				`[google.response] seq=${seq} id=${String(interaction.id ?? "unknown")} status=${String(interaction.status ?? "unknown")} steps=${steps.length} tok_in=${String(usage?.total_input_tokens ?? 0)} cached_in=${String(usage?.total_cached_tokens ?? 0)} tok_out=${String(usage?.total_output_tokens ?? 0)}`,
			);
		}
		if (settings.dumpDir) {
			try {
				await writeProviderLogDump(
					settings,
					this.provider,
					seq,
					"response",
					interaction,
				);
			} catch (error) {
				// Best-effort debug dump must not abort provider invocation.
				if (settings.enabled) {
					console.error(
						`[google.response] dump_failed seq=${seq} error=${String(error)}`,
					);
				}
			}
		}
	}
}
