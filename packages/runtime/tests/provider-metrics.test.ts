import { expect, spyOn, test } from "bun:test";
import {
	type BaseChatModel,
	ChatAnthropic,
	ChatDeepSeek,
	ChatGoogle,
	ChatMoonshot,
	ChatOpenAI,
	ChatOpenRouter,
	ChatResponses,
	ChatXai,
	ChatZai,
} from "@codelia/core";
import type { BuiltinProviderName } from "@codelia/shared-types";
import type { GoogleGenAI } from "@google/genai";
import { buildRunMetrics } from "../src/rpc/run-metrics";

// Exercise real SDK/adapter normalization through runtime TPS, without network.
// Adding a builtin provider requires a fixture here (Google has dedicated thought/snapshot cases below).
const transports = {
	openai: "responses",
	openrouter: "responses",
	xai: "responses",
	deepseek: "responses",
	responses: "responses",
	anthropic: "anthropic",
	moonshot: "chat",
	zai: "chat",
} as const satisfies Record<
	Exclude<BuiltinProviderName, "google"> | "responses",
	"responses" | "anthropic" | "chat"
>;

test.each([
	...(Object.keys(transports) as (keyof typeof transports)[]),
	"openai-http" as const,
])(
	"%s provider completion supplies usable usage and timing to runtime metrics",
	async (scenario) => {
		const httpOverride = scenario === "openai-http";
		const provider = httpOverride ? "openai" : scenario;
		let now = 0;
		const clock = spyOn(performance, "now").mockImplementation(
			() => (now += 1000),
		);
		try {
			const fetchImpl = Object.assign(
				async () => {
					let events: unknown[];
					if (transports[provider] === "anthropic") {
						events = [
							{
								type: "message_start",
								message: {
									id: "msg-1",
									type: "message",
									role: "assistant",
									model: "claude-sonnet-5-5",
									content: [],
									stop_reason: null,
									stop_sequence: null,
									usage: { input_tokens: 10, output_tokens: 0 },
								},
							},
							{
								type: "content_block_start",
								index: 0,
								content_block: {
									type: "thinking",
									thinking: "",
									signature: "",
								},
							},
							{
								type: "content_block_delta",
								index: 0,
								delta: { type: "thinking_delta", thinking: "plan" },
							},
							{ type: "content_block_stop", index: 0 },
							{
								type: "content_block_start",
								index: 1,
								content_block: { type: "text", text: "" },
							},
							{
								type: "content_block_delta",
								index: 1,
								delta: { type: "text_delta", text: "done" },
							},
							{ type: "content_block_stop", index: 1 },
							{
								type: "message_delta",
								delta: { stop_reason: "end_turn", stop_sequence: null },
								usage: { output_tokens: 100 },
							},
							{ type: "message_stop" },
						];
					} else if (transports[provider] === "chat") {
						events = [
							{
								id: "chat-1",
								model: "fixture",
								choices: [{ delta: { role: "assistant", content: "" } }],
							},
							{
								id: "chat-1",
								model: "fixture",
								choices: [{ delta: { reasoning_content: "plan" } }],
							},
							{
								id: "chat-1",
								model: "fixture",
								choices: [
									{ delta: { content: "done" }, finish_reason: "stop" },
								],
								usage: {
									prompt_tokens: 10,
									completion_tokens: 100,
									total_tokens: 110,
								},
							},
						];
					} else {
						const message = {
							id: "msg-1",
							type: "message",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "done", annotations: [] }],
						};
						const response = {
							id: "resp-1",
							object: "response",
							created_at: 0,
							model: "fixture",
							status: "completed",
							output: [message],
							usage: {
								input_tokens: 10,
								output_tokens: 100,
								total_tokens: 110,
								output_tokens_details: { reasoning_tokens: 50 },
							},
						};
						events = [
							{
								type: "response.created",
								response: { ...response, status: "in_progress", output: [] },
							},
							{
								type: "response.output_item.added",
								output_index: 0,
								item: { id: "reason-1", type: "reasoning", summary: [] },
							},
							{
								type: "response.output_item.done",
								output_index: 0,
								item: { id: "reason-1", type: "reasoning", summary: [] },
							},
							{
								type: "response.output_item.added",
								output_index: 1,
								item: { ...message, content: [], status: "in_progress" },
							},
							{
								type: "response.content_part.added",
								item_id: "msg-1",
								output_index: 1,
								content_index: 0,
								part: { type: "output_text", text: "", annotations: [] },
							},
							{
								type: "response.output_text.delta",
								item_id: "msg-1",
								output_index: 1,
								content_index: 0,
								delta: "done",
							},
							{
								type: "response.output_item.done",
								output_index: 1,
								item: message,
							},
							{ type: "response.completed", response },
						];
					}
					const sse = events
						.map(
							(event) =>
								`${provider === "anthropic" ? `event: ${(event as { type: string }).type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
						)
						.join("");
					return new Response(`${sse}data: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
				{ preconnect: fetch.preconnect },
			);
			const clientOptions = { apiKey: "fixture", fetch: fetchImpl };
			let chat: BaseChatModel;
			switch (provider) {
				case "openai":
					chat = new ChatOpenAI({
						clientOptions,
						websocketMode: httpOverride ? "on" : "off",
					});
					break;
				case "openrouter":
					chat = new ChatOpenRouter({ clientOptions, model: "fixture" });
					break;
				case "xai":
					chat = new ChatXai({ clientOptions });
					break;
				case "deepseek":
					chat = new ChatDeepSeek(clientOptions);
					break;
				case "responses":
					chat = new ChatResponses({
						...clientOptions,
						provider: "fixture",
						model: "fixture",
						endpoint: {
							type: "responses",
							base_url: "https://fixture.test/v1",
							retry: "off",
							models: { fixture: { context_window: 10000 } },
						},
					});
					break;
				case "anthropic":
					chat = new ChatAnthropic({
						clientOptions,
						model: "claude-sonnet-5-5",
					});
					break;
				case "moonshot":
					chat = new ChatMoonshot(clientOptions);
					break;
				case "zai":
					chat = new ChatZai(clientOptions);
					break;
			}
			const output = await chat.ainvoke(
				{ messages: [{ role: "user", content: "hello" }] },
				httpOverride ? { transport: "http" } : undefined,
			);
			if (httpOverride) {
				expect(output.provider_meta).toMatchObject({
					transport: "http_stream",
					websocket_mode: "on",
					fallback_used: false,
				});
			}
			expect(output.usage?.output_tokens).toBe(100);
			expect(output.timing?.generation_duration_ms).toBeGreaterThanOrEqual(250);
			const metrics = buildRunMetrics({
				type: "llm.response",
				run_id: "fixture",
				seq: 1,
				ts: "2026-11-15T00:00:00Z",
				output,
			});
			expect(metrics.output_tokens_per_second).toBeGreaterThan(0);
		} finally {
			clock.mockRestore();
		}
	},
);

test.each(["claude-opus-5-6", "claude-sonnet-5-6"])(
	"%s measures a delayed thinking summary and tool call through the SDK",
	async (model) => {
		const timeline: Array<{ at: number; event: Record<string, unknown> }> = [
			{
				at: 1000,
				event: {
					type: "message_start",
					message: {
						id: "msg-1",
						type: "message",
						role: "assistant",
						model,
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: {
							input_tokens: 10,
							cache_read_input_tokens: 40,
							cache_creation_input_tokens: 5,
							output_tokens: 0,
						},
					},
				},
			},
			{
				at: 1500,
				event: {
					type: "content_block_start",
					index: 0,
					content_block: { type: "thinking", thinking: "", signature: "" },
				},
			},
			{
				at: 2000,
				event: {
					type: "content_block_delta",
					index: 0,
					delta: { type: "thinking_delta", thinking: "" },
				},
			},
			{
				at: 4000,
				event: {
					type: "content_block_delta",
					index: 0,
					delta: { type: "thinking_delta", thinking: "summary" },
				},
			},
			{
				at: 4200,
				event: {
					type: "content_block_delta",
					index: 0,
					delta: { type: "signature_delta", signature: "signed" },
				},
			},
			{ at: 4250, event: { type: "content_block_stop", index: 0 } },
			{
				at: 4300,
				event: {
					type: "content_block_start",
					index: 1,
					content_block: {
						type: "tool_use",
						id: "call",
						name: "lookup",
						input: {},
					},
				},
			},
			{
				at: 4400,
				event: {
					type: "content_block_delta",
					index: 1,
					delta: { type: "input_json_delta", partial_json: '{"id":1}' },
				},
			},
			{ at: 4450, event: { type: "content_block_stop", index: 1 } },
			{
				at: 4480,
				event: {
					type: "message_delta",
					delta: { stop_reason: "tool_use", stop_sequence: null },
					usage: { output_tokens: 100 },
				},
			},
			{ at: 4500, event: { type: "message_stop" } },
		];
		const encoder = new TextEncoder();
		let now = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		try {
			const chat = new ChatAnthropic({
				model,
				clientOptions: {
					apiKey: "fixture",
					fetch: Object.assign(
						async () => {
							let index = 0;
							return new Response(
								new ReadableStream<Uint8Array>({
									async pull(controller) {
										if (index > 0) {
											await new Promise((resolve) => setTimeout(resolve, 0));
										}
										const step = timeline[index++];
										if (!step) {
											now = 9000;
											controller.close();
											return;
										}
										now = step.at;
										controller.enqueue(
											encoder.encode(
												`event: ${step.event.type}\ndata: ${JSON.stringify(step.event)}\n\n`,
											),
										);
									},
								}),
								{ headers: { "content-type": "text/event-stream" } },
							);
						},
						{ preconnect: fetch.preconnect },
					),
				},
			});
			const deltas: string[] = [];
			const output = await chat.ainvoke({
				messages: [{ role: "user", content: "lookup" }],
				onDelta: (delta) => {
					deltas.push(delta.delta);
				},
			});
			expect(deltas).toEqual(["summary"]);
			expect(output.messages).toMatchObject([
				{ role: "reasoning", raw_item: { signature: "signed" } },
				{
					role: "assistant",
					tool_calls: [
						{ id: "call", function: { name: "lookup", arguments: '{"id":1}' } },
					],
				},
			]);
			expect(output.usage).toMatchObject({
				model,
				input_tokens: 55,
				input_cached_tokens: 40,
				input_cache_creation_tokens: 5,
				output_tokens: 100,
				total_tokens: 155,
			});
			expect(
				buildRunMetrics({
					type: "llm.response",
					run_id: "fixture",
					seq: 1,
					ts: "2026-12-21T00:00:00Z",
					output,
				}),
			).toMatchObject({
				timing: { time_to_first_token_ms: 4000, generation_duration_ms: 500 },
				output_tokens_per_second: 200,
			});
		} finally {
			clock.mockRestore();
		}
	},
);

test.each([
	"text",
	"tool",
	"snapshot",
	"tool-snapshot",
	"thought-snapshot",
	"missing-thought",
] as const)(
	"Google %s completion carries provider usage and observed timing through runtime TPS",
	async (kind) => {
		const tool = kind === "tool" || kind === "tool-snapshot";
		const snapshot = kind === "snapshot" || kind === "tool-snapshot";
		let now = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		try {
			const client = {
				interactions: {
					async create() {
						// Request setup/headers must remain part of first-output latency.
						now = 4000;
						return (async function* () {
							yield { event_type: "interaction.created" };
							now = 5000;
							if (kind !== "missing-thought") {
								yield {
									event_type: "step.start",
									index: 0,
									step: {
										type: "thought",
										summary:
											kind === "thought-snapshot"
												? [{ type: "text", text: "plan" }]
												: [],
										signature: "",
									},
								};
								now = 7000;
								yield {
									event_type: "step.delta",
									index: 0,
									delta: {
										type: "thought_signature",
										signature: "fixture-signature",
									},
								};
								yield { event_type: "step.stop", index: 0 };
							}
							const index = kind === "missing-thought" ? 0 : 1;
							now = snapshot ? 8000 : 7500;
							yield {
								event_type: "step.start",
								index,
								step: tool
									? {
											type: "function_call",
											id: "call-1",
											name: "echo",
											arguments: snapshot ? { text: "done" } : {},
										}
									: {
											type: "model_output",
											content: snapshot ? [{ type: "text", text: "done" }] : [],
										},
							};
							now = 8000;
							if (!snapshot)
								yield {
									event_type: "step.delta",
									index,
									delta: tool
										? {
												type: "arguments_delta",
												arguments: '{"text":"done"}',
											}
										: { type: "text", text: "done" },
								};
							yield { event_type: "step.stop", index };
							now = 9000;
							yield {
								event_type: "interaction.completed",
								interaction: {
									status: tool ? "requires_action" : "completed",
									usage: {
										total_input_tokens: 10,
										total_output_tokens: 100,
										total_thought_tokens: 100,
										total_tokens: 210,
									},
								},
							};
							now = 20_000;
						})();
					},
				},
			} as unknown as GoogleGenAI;
			const output = await new ChatGoogle({
				apiKey: "fixture",
				client,
			}).ainvoke({
				messages: [{ role: "user", content: "hello" }],
			});
			expect(output.usage).toMatchObject({
				output_tokens: 200,
				output_reasoning_tokens: 100,
			});
			expect(output.timing?.time_to_first_token_ms).toBe(
				kind === "thought-snapshot" ? 5000 : 8000,
			);
			const metrics = buildRunMetrics({
				type: "llm.response",
				run_id: "run-1",
				seq: 1,
				ts: "2026-11-15T00:00:00Z",
				output,
			});
			if (kind === "missing-thought") {
				expect(metrics.output_tokens_per_second).toBeNull();
			} else {
				expect(output.timing).toMatchObject({
					generation_start_ms: 5000,
					generation_start_source: "thought_step",
					generation_duration_ms: 4000,
				});
				expect(metrics.output_tokens_per_second).toBe(50);
			}
		} finally {
			clock.mockRestore();
		}
	},
);
