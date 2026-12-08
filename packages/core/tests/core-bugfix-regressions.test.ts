import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type OpenAI from "openai";
import type { Response } from "openai/resources/responses/responses";
import { Agent } from "../src/agent/agent";
import { resolveContextLimitTokens } from "../src/agent/model-context";
import { executeToolCall } from "../src/agent/tool-execution";
import { toAnthropicMessages } from "../src/llm/anthropic/serializer";
import type { BaseChatModel, ChatInvokeInput } from "../src/llm/base";
import {
	classifyOpenAiCompatibleFailure,
	isAbortLikeProviderError,
} from "../src/llm/failures";
import { estimateImageTokens } from "../src/llm/image-policy";
import { ChatOpenAI } from "../src/llm/openai/chat";
import type { OpenAiResponsesWsLike } from "../src/llm/openai/transport-types";
import { OpenAiWsTransport } from "../src/llm/openai/websocket-transport";
import {
	createZaiRequestSignal,
	streamZaiChatCompletion,
} from "../src/llm/zai/transport";
import {
	createModelRegistry,
	parseQualifiedModelId,
} from "../src/models/registry";
import { CompactionService } from "../src/services/compaction/service";
import { ToolOutputCacheService } from "../src/services/tool-output-cache/service";
import { TokenUsageService } from "../src/services/usage/service";
import type { DependencyKey } from "../src/tools/context";
import type { Tool } from "../src/tools/tool";
import type { AgentEvent } from "../src/types/events";
import type {
	BaseMessage,
	ChatInvokeCompletion,
	ToolCall,
	ToolMessage,
} from "../src/types/llm";

const createAbortError = (message = "Aborted"): Error => {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
};

describe("Issue #34 regressions", () => {
	test("#34.1 executeToolCall rethrows AbortError from canExecuteTool and executeRaw and shares ToolContext", async () => {
		const seenContexts: unknown[] = [];
		let depCreates = 0;
		const depKey: DependencyKey<{ id: number }> = {
			id: "shared-dep",
			create: async () => {
				depCreates += 1;
				return { id: depCreates };
			},
		};

		const tool: Tool = {
			name: "demo",
			description: "demo tool",
			definition: {
				type: "function",
				name: "demo",
				description: "demo tool",
				parameters: { type: "object", properties: {} },
			},
			executeRaw: async (_rawArgs, ctx) => {
				seenContexts.push(ctx);
				const resolved = await ctx.resolve(depKey);
				return {
					type: "text",
					text: `${String(ctx.deps.marker)}:${resolved.id}`,
				};
			},
		};
		const toolCall: ToolCall = {
			id: "call_1",
			type: "function",
			function: { name: "demo", arguments: "{}" },
		};

		const ok = await executeToolCall({
			toolCall,
			tools: [tool],
			canExecuteTool: async (_call, _args, ctx) => {
				seenContexts.push(ctx);
				ctx.deps.marker = "from-hook";
				await ctx.resolve(depKey);
				return { decision: "allow" };
			},
		});
		expect(ok.message.content).toBe("from-hook:1");
		expect(seenContexts).toHaveLength(2);
		expect(seenContexts[0]).toBe(seenContexts[1]);
		expect(depCreates).toBe(1);

		await expect(
			executeToolCall({
				toolCall,
				tools: [tool],
				canExecuteTool: async () => {
					throw createAbortError("hook aborted");
				},
			}),
		).rejects.toThrow("hook aborted");

		const abortingTool: Tool = {
			...tool,
			executeRaw: async () => {
				throw createAbortError("exec aborted");
			},
		};
		await expect(
			executeToolCall({
				toolCall,
				tools: [abortingTool],
			}),
		).rejects.toThrow("exec aborted");
	});

	test("#34.2 compaction does not corrupt TokenUsageService.lastUsage on failure and clears it on success", async () => {
		const usageService = new TokenUsageService({ enabled: true });
		const activeUsage = {
			model: "gpt-5.4",
			input_tokens: 900,
			output_tokens: 50,
			total_tokens: 950,
		};
		usageService.updateUsageSummary(activeUsage);
		expect(usageService.getLastUsage()).toEqual(activeUsage);

		// Compaction billing update with updateLastUsage: false preserves active lastUsage
		usageService.updateUsageSummary(
			{
				model: "gpt-5.4-mini",
				input_tokens: 1200,
				output_tokens: 100,
				total_tokens: 1300,
			},
			null,
			{ updateLastUsage: false },
		);
		expect(usageService.getLastUsage()).toEqual(activeUsage);
		expect(usageService.getUsageSummary().total_calls).toBe(2);
		expect(usageService.getUsageSummary().total_tokens).toBe(2250);

		// Failed compaction (usage = null) does not wipe lastUsage
		usageService.updateUsageSummary(null, null, { updateLastUsage: false });
		expect(usageService.getLastUsage()).toEqual(activeUsage);

		// End-to-end Agent compaction: success clears stale pre-compaction lastUsage
		const modelRegistry = createModelRegistry([
			{
				id: "gpt-5.4",
				provider: "openai",
				contextWindow: 1000,
				maxInputTokens: 1000,
			},
		]);
		let callCount = 0;
		const llm: BaseChatModel = {
			provider: "openai",
			model: "gpt-5.4",
			ainvoke: async (
				input: ChatInvokeInput,
			): Promise<ChatInvokeCompletion> => {
				callCount += 1;
				if (callCount === 1) {
					return {
						messages: [
							{
								role: "assistant",
								content: null,
								tool_calls: [
									{
										id: "c1",
										type: "function",
										function: { name: "noop", arguments: "{}" },
									},
								],
							},
						],
						usage: {
							model: "gpt-5.4",
							input_tokens: 800,
							output_tokens: 100,
							total_tokens: 900,
						},
					};
				}
				if (callCount === 2) {
					// Compaction call returns large pre-compaction prompt usage
					expect(input.toolChoice).toBe("none");
					return {
						messages: [
							{
								role: "assistant",
								content: "<summary>compacted summary</summary>",
							},
						],
						usage: {
							model: "gpt-5.4",
							input_tokens: 950,
							output_tokens: 40,
							total_tokens: 990,
						},
					};
				}
				// Next regular step should NOT trigger immediate re-compaction
				return {
					messages: [{ role: "assistant", content: "all done" }],
					usage: {
						model: "gpt-5.4",
						input_tokens: 150,
						output_tokens: 20,
						total_tokens: 170,
					},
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
			llm,
			tools: [noopTool],
			modelRegistry,
			compaction: { enabled: true, auto: true, thresholdRatio: 0.85 },
		});

		const events: AgentEvent[] = [];
		for await (const event of agent.runStream("hello")) {
			events.push(event);
		}
		// Only 1 compaction occurred (not re-triggered immediately on step 2)
		const compactions = events.filter((e) => e.type === "compaction_complete");
		expect(compactions).toHaveLength(1);
		expect(callCount).toBe(3);
		// Final context left reflects the post-compaction 170-token turn, not 990
		expect(agent.getContextLeftPercent()).toBe(83);
		// Cumulative usage includes all 3 calls (step1 + compaction + step2)
		expect(agent.getUsageSummary().total_calls).toBe(3);
	});

	test("#34.3 ToolOutputCacheService.trimMessages preserves multimodal results, skips already-trimmed entries, and clones only modified messages", async () => {
		const service = new ToolOutputCacheService(
			{ contextBudgetTokens: 20 },
			{
				modelRegistry: createModelRegistry([]),
			},
		);
		const llm: BaseChatModel = {
			provider: "openai",
			model: "mock",
			ainvoke: async () => ({ messages: [] }),
		};
		const userMsg: BaseMessage = { role: "user", content: "hi" };
		const multimodalMsg: ToolMessage = {
			role: "tool",
			tool_call_id: "call_img",
			tool_name: "view_image",
			content: [
				{ type: "text", text: "x".repeat(400) },
				{
					type: "image_url",
					image_url: {
						url: "data:image/png;base64,AAAA",
						media_type: "image/png",
					},
				},
			],
		};
		const alreadyTrimmedMsg: ToolMessage = {
			role: "tool",
			tool_call_id: "call_trimmed",
			tool_name: "read",
			content: "already trimmed content ".repeat(20),
			trimmed: true,
		};
		const largeTextMsg: ToolMessage = {
			role: "tool",
			tool_call_id: "call_large",
			tool_name: "read",
			content: "y".repeat(400),
		};

		const firstPass = await service.trimMessages(llm, [
			userMsg,
			multimodalMsg,
			alreadyTrimmedMsg,
			largeTextMsg,
		]);
		expect(firstPass.trimmed).toBe(true);
		// Unmodified entries retain exact object identity
		expect(firstPass.messages[0]).toBe(userMsg);
		expect(firstPass.messages[1]).toBe(multimodalMsg);
		expect(firstPass.messages[2]).toBe(alreadyTrimmedMsg);
		// Only the untrimmed text tool message was cloned & replaced
		expect(firstPass.messages[3]).not.toBe(largeTextMsg);
		expect((firstPass.messages[3] as ToolMessage).content).toBe(
			"[tool output trimmed]",
		);
		expect((firstPass.messages[3] as ToolMessage).trimmed).toBe(true);

		// Second pass over the same array does nothing and does not clone
		const secondPass = await service.trimMessages(llm, firstPass.messages);
		expect(secondPass.trimmed).toBe(false);
		expect(secondPass.messages).toBe(firstPass.messages);
	});

	test("#34.4a OpenAI WebSocket native message handler parses raw Buffer terminal payload", async () => {
		const nativeSocket = new EventEmitter() as EventEmitter & {
			readyState: number;
			OPEN: number;
			CONNECTING: number;
			close: () => void;
		};
		nativeSocket.readyState = 1;
		nativeSocket.OPEN = 1;
		nativeSocket.CONNECTING = 0;
		nativeSocket.close = () => {};

		const fakeResponse: Partial<Response> = {
			id: "resp_native_1",
			status: "completed",
			output: [],
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				input_tokens_details: { cached_tokens: 0 },
				output_tokens_details: { reasoning_tokens: 0 },
			} as Response["usage"],
		};
		const ws = {
			socket: nativeSocket,
			on: () => {},
			off: () => {},
			send: () => {
				queueMicrotask(() => {
					nativeSocket.emit(
						"message",
						Buffer.from(
							JSON.stringify({
								type: "response.completed",
								response: fakeResponse,
							}),
							"utf8",
						),
					);
				});
			},
			close: () => {},
		} as unknown as OpenAiResponsesWsLike;

		const transport = new OpenAiWsTransport({
			client: { apiKey: "test-key" } as unknown as OpenAI,
			websocketApiVersion: "v2",
			wsConnectTimeoutMs: 1000,
			wsResponseIdleTimeoutMs: 1000,
		});

		const result = await transport.invoke({
			ws,
			request: { model: "gpt-5.4", input: [] },
		});
		expect(result.response.id).toBe("resp_native_1");
	});

	test("#34.4b/c WebSocket & Z.ai aborts produce AbortError and ChatOpenAI auto mode does not fallback to HTTP on abort", async () => {
		const nativeSocket = new EventEmitter() as EventEmitter & {
			readyState: number;
			OPEN: number;
			CONNECTING: number;
			close: () => void;
		};
		nativeSocket.readyState = 0;
		nativeSocket.OPEN = 1;
		nativeSocket.CONNECTING = 0;
		nativeSocket.close = () => {};

		const ws = {
			socket: nativeSocket,
			on: () => {},
			off: () => {},
			send: () => {},
			close: () => {},
		} as unknown as OpenAiResponsesWsLike;

		const transport = new OpenAiWsTransport({
			client: { apiKey: "test-key" } as unknown as OpenAI,
			websocketApiVersion: "v2",
			wsConnectTimeoutMs: 1000,
			wsResponseIdleTimeoutMs: 1000,
		});

		const preAborted = new AbortController();
		preAborted.abort();
		let preAbortErr: unknown;
		try {
			await transport.invoke({
				ws,
				request: { model: "gpt-5.4", input: [] },
				signal: preAborted.signal,
			});
		} catch (err) {
			preAbortErr = err;
		}
		expect(isAbortLikeProviderError(preAbortErr)).toBe(true);

		// Z.ai abort with non-Error reason throws AbortError (not plain Error)
		const zaiAbort = new AbortController();
		const { signal: zaiSignal, cleanup } = createZaiRequestSignal(
			zaiAbort.signal,
			5000,
		);
		let zaiErr: unknown;
		try {
			await streamZaiChatCompletion({
				apiKey: "test-key",
				baseURL: "https://example.invalid",
				request: {
					model: "glm-5.3",
					messages: [],
					stream: true,
					thinking: { type: "enabled" },
				},
				signal: zaiSignal,
				timeoutMs: null,
				fetchImpl: (async () => {
					zaiAbort.abort("user-cancelled");
					return new Response("data: [DONE]\n\n", { status: 200 });
				}) as unknown as typeof fetch,
			});
		} catch (err) {
			zaiErr = err;
		} finally {
			cleanup();
		}
		expect(isAbortLikeProviderError(zaiErr)).toBe(true);

		// ChatOpenAI in websocketMode: "auto" must NOT fall back to HTTP when aborted
		let httpCalls = 0;
		const chat = new ChatOpenAI({
			clientOptions: { apiKey: "test-key" },
			model: "gpt-5.4",
			websocketMode: "auto",
		});
		const chatInternal = chat as unknown as {
			invokeViaWs: () => Promise<never>;
			invokeHttpTransportWithDebug: () => Promise<never>;
		};
		const abortController = new AbortController();
		chatInternal.invokeViaWs = async () => {
			abortController.abort();
			throw new Error("openai websocket closed before response");
		};
		chatInternal.invokeHttpTransportWithDebug = async () => {
			httpCalls += 1;
			throw new Error("HTTP fallback should not run");
		};

		let caught: unknown;
		try {
			await chat.ainvoke(
				{
					messages: [{ role: "user", content: "hi" }],
					signal: abortController.signal,
				},
				{ sessionKey: "sess_1" },
			);
		} catch (err) {
			caught = err;
		}
		expect(httpCalls).toBe(0);
		expect(isAbortLikeProviderError(caught)).toBe(true);
	});

	test("#34.5 image-policy covers claude-fable-5*, gpt-6*, and bare gpt-5.6; CompactionService falls back to llm.model", async () => {
		for (const [provider, model] of [
			["anthropic", "claude-fable-5"],
			["anthropic", "claude-fable-5-2"],
			["openai", "gpt-6-sol"],
			["openai", "gpt-6-luna"],
			["openai", "gpt-6.1-terra"],
			["openai", "gpt-6.2-astra"],
			["openai", "gpt-5.6"],
		] as const) {
			const estimate = estimateImageTokens(provider, model, {
				width: 1024,
				height: 1024,
			});
			expect(estimate.method).toBe("patch");
			expect(estimate.tokens).toBeLessThan(10_000);
		}

		// CompactionService.shouldCompact falls back to llm.model when usage.model is unknown
		const modelRegistry = createModelRegistry([
			{
				id: "gpt-5.6",
				provider: "openai",
				contextWindow: 1000,
				maxInputTokens: 1000,
			},
		]);
		const compaction = new CompactionService(
			{ enabled: true, auto: true, thresholdRatio: 0.8 },
			{ modelRegistry },
		);
		const llm: BaseChatModel = {
			provider: "openai",
			model: "gpt-5.6",
			ainvoke: async () => ({ messages: [] }),
		};
		await expect(
			compaction.shouldCompact(llm, {
				model: "routed-unknown-deployment-id",
				input_tokens: 700,
				output_tokens: 150,
				total_tokens: 850,
			}),
		).resolves.toBe(true);
	});
});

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
					const err = Object.assign(new Error("Service Unavailable"), {
						status: 503,
					});
					throw err;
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

		// Agent.generateFinalResponse retries transient 503 and emits llm.retry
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
				// Budget = 25% of 100_000 = 25_000 tokens (~100_000 bytes)
				content: "a".repeat(120_000),
			},
		]);
		expect(trimmed.trimmed).toBe(true);
	});

	test("#44.3 Anthropic serializer emits document blocks for user/tool messages and validates inputs", () => {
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
				content: [
					{
						type: "document",
						source: {
							data: "JVBERi0xLjQK",
							media_type: "application/pdf",
						},
					},
				],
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
		// User turn carries native Anthropic document block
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
		// Assistant turn degrades document safely to text
		expect(
			Array.isArray(messages[1]?.content) && messages[1].content[0],
		).toEqual({
			type: "text",
			text: "[document]",
		});
		// Tool result turn carries native Anthropic document block (stripped data URL prefix)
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
