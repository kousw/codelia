import { describe, expect, test } from "bun:test";
import { Agent } from "../src/agent/agent";
import { resolveContextLimitTokens } from "../src/agent/model-context";
import { toAnthropicMessages } from "../src/llm/anthropic/serializer";
import type { BaseChatModel } from "../src/llm/base";
import { classifyOpenAiCompatibleFailure } from "../src/llm/failures";
import {
	createModelRegistry,
	parseQualifiedModelId,
} from "../src/models/registry";
import { CompactionService } from "../src/services/compaction/service";
import { ToolOutputCacheService } from "../src/services/tool-output-cache/service";
import type { Tool } from "../src/tools/tool";
import type { AgentEvent } from "../src/types/events";

describe("Issue #44 regressions", () => {
	test("#44.1 CompactionService.compact and Agent.generateFinalResponse retry transient failures", async () => {
		const modelRegistry = createModelRegistry([
			{ id: "gpt-5.4", provider: "openai", contextWindow: 100_000 },
		]);
		const service = new CompactionService(
			{ enabled: true, auto: true },
			{ modelRegistry },
		);
		let compactionAttempts = 0;
		const flakyCompactionLlm: BaseChatModel = {
			provider: "openai",
			model: "gpt-5.4",
			classifyFailure: (err) => classifyOpenAiCompatibleFailure("openai", err),
			ainvoke: async () => {
				compactionAttempts += 1;
				if (compactionAttempts === 1) {
					throw Object.assign(new Error("Service Unavailable"), {
						status: 503,
					});
				}
				return {
					messages: [
						{ role: "assistant", content: "<summary>retried ok</summary>" },
					],
					usage: {
						model: "gpt-5.4",
						input_tokens: 50,
						output_tokens: 10,
						total_tokens: 60,
					},
				};
			},
		};
		const compactResult = await service.compact(
			flakyCompactionLlm,
			[
				{ role: "user", content: "hello" },
				{ role: "assistant", content: "world" },
			],
			{
				retryPolicy: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 },
				retryDependencies: { sleep: async () => {} },
			},
		);
		expect(compactionAttempts).toBe(2);
		expect(compactResult.compacted).toBe(true);

		let stepCalls = 0;
		let finalAttempts = 0;
		const agentLlm: BaseChatModel = {
			provider: "openai",
			model: "gpt-5.4",
			classifyFailure: (err) => classifyOpenAiCompatibleFailure("openai", err),
			ainvoke: async (input) => {
				if (input.toolChoice === "none") {
					finalAttempts += 1;
					if (finalAttempts === 1) {
						throw Object.assign(new Error("rate limited"), { status: 429 });
					}
					return {
						messages: [{ role: "assistant", content: "retried final summary" }],
					};
				}
				stepCalls += 1;
				return {
					messages: [
						{
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: `c_${stepCalls}`,
									type: "function",
									function: { name: "noop", arguments: "{}" },
								},
							],
						},
					],
				};
			},
		};
		const noopTool: Tool = {
			name: "noop",
			description: "noop",
			definition: {
				type: "function",
				name: "noop",
				description: "noop",
				parameters: { type: "object", properties: {} },
			},
			executeRaw: async () => ({ type: "text", text: "ok" }),
		};
		const agent = new Agent({
			llm: agentLlm,
			tools: [noopTool],
			modelRegistry,
			maxIterations: 1,
			compaction: null,
			llmMaxRetries: 2,
			llmRetryBaseDelayMs: 0,
			llmRetryMaxDelayMs: 0,
		});
		const events: AgentEvent[] = [];
		for await (const event of agent.runStream("loop")) {
			events.push(event);
		}
		expect(finalAttempts).toBe(2);
		expect(events.some((e) => e.type === "llm.retry")).toBe(true);
		const finalEvent = events.find((e) => e.type === "final");
		expect(finalEvent?.type === "final" && finalEvent.content).toContain(
			"retried final summary",
		);
	});

	test("#44.2 parseQualifiedModelId supports deepseek across model-context, compaction, and tool-output-cache", async () => {
		expect(parseQualifiedModelId("deepseek/deepseek-flash")).toEqual({
			provider: "deepseek",
			modelId: "deepseek-flash",
		});

		const modelRegistry = createModelRegistry([
			{
				id: "deepseek-flash",
				provider: "deepseek",
				contextWindow: 128_000,
				maxInputTokens: 100_000,
			},
		]);
		expect(
			resolveContextLimitTokens({
				usage: {
					model: "deepseek/deepseek-flash",
					input_tokens: 100,
					output_tokens: 20,
					total_tokens: 120,
				},
				modelRegistry,
				provider: "openrouter",
				model: "deepseek/deepseek-flash",
			}),
		).toBe(100_000);

		const compaction = new CompactionService(
			{ enabled: true, auto: true, thresholdRatio: 0.8 },
			{ modelRegistry },
		);
		const llm: BaseChatModel = {
			provider: "openrouter",
			model: "deepseek/deepseek-flash",
			ainvoke: async () => ({ messages: [] }),
		};
		await expect(
			compaction.shouldCompact(llm, {
				model: "deepseek/deepseek-flash",
				input_tokens: 80_000,
				output_tokens: 5_000,
				total_tokens: 85_000,
			}),
		).resolves.toBe(true);

		const cache = new ToolOutputCacheService({}, { modelRegistry });
		const trimmed = await cache.trimMessages(llm, [
			{
				role: "tool",
				tool_call_id: "call_ds",
				tool_name: "read",
				content: "a".repeat(120_000),
			},
		]);
		expect(trimmed.trimmed).toBe(true);
	});

	test("#44.3 Anthropic serializer emits native document blocks for user/tool messages and throws clear errors on unsupported roles/inputs", () => {
		const { messages } = toAnthropicMessages([
			{
				role: "user",
				content: [
					{ type: "text", text: "Read this PDF" },
					{
						type: "document",
						source: {
							data: "JVBERi0xLjQK",
							media_type: "application/pdf",
						},
					},
				],
			},
			{
				role: "assistant",
				content: "Checking the PDF",
				tool_calls: [
					{
						id: "call_doc",
						type: "function",
						function: { name: "fetch_pdf", arguments: "{}" },
					},
				],
			},
			{
				role: "tool",
				tool_call_id: "call_doc",
				tool_name: "fetch_pdf",
				content: [
					{
						type: "document",
						source: {
							data: "data:application/pdf;base64,JVBERi0xLjQK",
							media_type: "application/pdf",
						},
					},
				],
			},
		]);

		expect(messages).toHaveLength(3);
		expect(messages[0]?.content).toEqual([
			{ type: "text", text: "Read this PDF" },
			{
				type: "document",
				source: {
					type: "base64",
					media_type: "application/pdf",
					data: "JVBERi0xLjQK",
				},
			},
		]);
		const toolResultBlock =
			Array.isArray(messages[2]?.content) && messages[2].content[0];
		expect(toolResultBlock).toEqual({
			type: "tool_result",
			tool_use_id: "call_doc",
			content: [
				{
					type: "document",
					source: {
						type: "base64",
						media_type: "application/pdf",
						data: "JVBERi0xLjQK",
					},
				},
			],
		});

		// Unsupported assistant document throws explicit error instead of degrading silently
		expect(() =>
			toAnthropicMessages([
				{
					role: "assistant",
					content: [
						{
							type: "document",
							source: {
								data: "JVBERi0xLjQK",
								media_type: "application/pdf",
							},
						},
					],
				},
			]),
		).toThrow("only supported in user and tool messages");

		// Empty base64 throws clear validation error
		expect(() =>
			toAnthropicMessages([
				{
					role: "user",
					content: [
						{
							type: "document",
							source: { data: "   ", media_type: "application/pdf" },
						},
					],
				},
			]),
		).toThrow("non-empty");
	});
});
