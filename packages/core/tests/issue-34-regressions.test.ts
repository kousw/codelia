import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type OpenAI from "openai";
import type { Response } from "openai/resources/responses/responses";
import { Agent } from "../src/agent/agent";
import { executeToolCall } from "../src/agent/tool-execution";
import type { BaseChatModel, ChatInvokeInput } from "../src/llm/base";
import { isAbortLikeProviderError } from "../src/llm/failures";
import { estimateImageTokens } from "../src/llm/image-policy";
import { ChatOpenAI } from "../src/llm/openai/chat";
import type { OpenAiResponsesWsLike } from "../src/llm/openai/transport-types";
import { OpenAiWsTransport } from "../src/llm/openai/websocket-transport";
import {
	createZaiRequestSignal,
	streamZaiChatCompletion,
} from "../src/llm/zai/transport";
import { createModelRegistry } from "../src/models/registry";
import { CompactionService } from "../src/services/compaction/service";
import { ToolOutputCacheService } from "../src/services/tool-output-cache/service";
import { TokenUsageService } from "../src/services/usage/service";
import type { DependencyKey } from "../src/tools/context";
import type { Tool } from "../src/tools/tool";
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
	test("#34.1 executeToolCall rethrows AbortError only when signal is aborted, shares ToolContext, and does not double-count approvalWaitMs", async () => {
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
				await new Promise((resolve) => setTimeout(resolve, 20));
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
				// Simulate inner approval wait recorded during canExecuteTool
				ctx.recordApprovalWaitMs?.(500);
				return { decision: "allow" };
			},
		});
		expect(ok.message.content).toBe("from-hook:1");
		expect(seenContexts).toHaveLength(2);
		expect(seenContexts[0]).toBe(seenContexts[1]);
		expect(depCreates).toBe(1);
		// Approval wait recorded inside canExecuteTool must NOT be added again after executeRaw
		expect(ok.approvalWaitMs ?? 0).toBeLessThan(200);
		expect(ok.execDurationMs ?? 0).toBeGreaterThanOrEqual(10);

		// When caller signal IS aborted, AbortError propagates from both hook and executeRaw
		const abortedHook = new AbortController();
		abortedHook.abort();
		await expect(
			executeToolCall({
				toolCall,
				tools: [tool],
				signal: abortedHook.signal,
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
		const abortedExec = new AbortController();
		abortedExec.abort();
		await expect(
			executeToolCall({
				toolCall,
				tools: [abortingTool],
				signal: abortedExec.signal,
			}),
		).rejects.toThrow("exec aborted");

		// When caller signal is NOT aborted (e.g. tool-internal timeout AbortError), return is_error ToolMessage
		const activeController = new AbortController();
		const toolTimeoutResult = await executeToolCall({
			toolCall,
			tools: [abortingTool],
			signal: activeController.signal,
		});
		expect(toolTimeoutResult.message.is_error).toBe(true);
		expect(String(toolTimeoutResult.message.content)).toContain("exec aborted");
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

		usageService.updateUsageSummary(null, null, { updateLastUsage: false });
		expect(usageService.getLastUsage()).toEqual(activeUsage);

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
				_input: ChatInvokeInput,
			): Promise<ChatInvokeCompletion> => {
				callCount += 1;
				if (callCount === 1) {
					return {
						messages: [{ role: "assistant", content: "initial reply" }],
						usage: {
							model: "gpt-5.4",
							input_tokens: 850,
							output_tokens: 50,
							total_tokens: 900,
						},
					};
				}
				return {
					messages: [
						{
							role: "assistant",
							content: "<retain>r</retain><summary>compact summary</summary>",
						},
					],
					usage: {
						model: "gpt-5.4",
						input_tokens: 920,
						output_tokens: 30,
						total_tokens: 950,
					},
				};
			},
		};
		const agent = new Agent({
			llm,
			tools: [],
			modelRegistry,
			compaction: { enabled: true, auto: true, thresholdRatio: 0.8 },
		});
		for await (const _event of agent.runStream("trigger compaction")) {
			// consume
		}
		expect(callCount).toBe(2);
		const internalUsage = (
			agent as unknown as {
				usageService: TokenUsageService;
			}
		).usageService;
		expect(internalUsage.getLastUsage()).toBeNull();
		expect(agent.getUsageSummary().total_calls).toBe(2);
	});

	test("#34.3 trimMessages skips multimodal tool outputs, still trims partially truncated prefixes, and is idempotent without cloning", async () => {
		const modelRegistry = createModelRegistry([
			{
				id: "tiny-model",
				provider: "openai",
				contextWindow: 200,
				maxInputTokens: 200,
			},
		]);
		const service = new ToolOutputCacheService(
			{
				enabled: true,
				totalBudgetTrim: true,
				maxMessageBytes: 120,
				contextBudgetTokens: 10,
			},
			{ modelRegistry },
		);
		const llm: BaseChatModel = {
			provider: "openai",
			model: "tiny-model",
			ainvoke: async () => ({ messages: [] }),
		};

		const userMsg: BaseMessage = { role: "user", content: "hello" };
		const multimodalMsg: ToolMessage = {
			role: "tool",
			tool_call_id: "call_img",
			tool_name: "read",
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
		// Partially truncated by processToolMessage (trimmed: true, still exceeds total budget)
		const partiallyTruncated = await service.processToolMessage({
			role: "tool",
			tool_call_id: "call_partial",
			tool_name: "read",
			content: "line of output\n".repeat(40),
		});
		expect(partiallyTruncated.trimmed).toBe(true);

		const largeTextMsg: ToolMessage = {
			role: "tool",
			tool_call_id: "call_large",
			tool_name: "read",
			content: "y".repeat(400),
		};

		const firstPass = await service.trimMessages(llm, [
			userMsg,
			multimodalMsg,
			partiallyTruncated,
			largeTextMsg,
		]);
		expect(firstPass.trimmed).toBe(true);
		expect(firstPass.messages[0]).toBe(userMsg);
		expect(firstPass.messages[1]).toBe(multimodalMsg);
		// Partially truncated prefix MUST still be replaced with compact placeholder under budget pressure
		expect((firstPass.messages[2] as ToolMessage).content).toBe(
			"[tool output trimmed]",
		);
		expect((firstPass.messages[3] as ToolMessage).content).toBe(
			"[tool output trimmed]",
		);

		// Second pass over already-placeholder messages is a no-op with identical array reference
		const secondPass = await service.trimMessages(llm, firstPass.messages);
		expect(secondPass.trimmed).toBe(false);
		expect(secondPass.messages).toBe(firstPass.messages);
	});

	test("#34.4a OpenAI WebSocket native message handler parses Buffer and WHATWG MessageEvent terminal payloads", async () => {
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

		// 1. Node EventEmitter socket delivering raw Buffer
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

		const wsBuffer = {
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

		const bufferResult = await transport.invoke({
			ws: wsBuffer,
			request: { model: "gpt-5.4", input: [] },
		});
		expect(bufferResult.response.id).toBe("resp_native_1");

		// 2. WHATWG EventTarget socket delivering real MessageEvent({ type: "message", data: ... })
		const targetSocket = new EventTarget() as EventTarget & {
			readyState: number;
			OPEN: number;
			CONNECTING: number;
			close: () => void;
		};
		targetSocket.readyState = 1;
		targetSocket.OPEN = 1;
		targetSocket.CONNECTING = 0;
		targetSocket.close = () => {};

		const wsMessageEvent = {
			socket: targetSocket,
			on: () => {},
			off: () => {},
			send: () => {
				queueMicrotask(() => {
					targetSocket.dispatchEvent(
						new MessageEvent("message", {
							data: JSON.stringify({
								type: "response.completed",
								response: { ...fakeResponse, id: "resp_whatwg_2" },
							}),
						}),
					);
				});
			},
			close: () => {},
		} as unknown as OpenAiResponsesWsLike;

		const messageEventResult = await transport.invoke({
			ws: wsMessageEvent,
			request: { model: "gpt-5.4", input: [] },
		});
		expect(messageEventResult.response.id).toBe("resp_whatwg_2");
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
		expect(
			await compaction.shouldCompact(llm, {
				model: "unregistered-server-alias",
				input_tokens: 850,
				output_tokens: 50,
				total_tokens: 900,
			}),
		).toBe(true);
	});
});
