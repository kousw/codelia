import { expect, spyOn, test } from "bun:test";
import { ChatMoonshot } from "@codelia/core";
import { buildRunMetrics } from "../src/rpc/run-metrics";

test("K3.2 Flash measures reasoning through tool completion and counts trailing usage once", async () => {
	const model = "kimi-k3.2-flash";
	const chunks = [
		{ choices: [{ delta: { role: "assistant", reasoning_content: "" } }] },
		{ choices: [{ delta: { reasoning_content: "plan" } }] },
		{
			choices: [
				{
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "call",
								type: "function",
								function: { name: "lookup", arguments: "{}" },
							},
						],
					},
					finish_reason: "tool_calls",
				},
			],
		},
		{
			choices: [],
			usage: {
				prompt_tokens: 1000,
				prompt_tokens_details: { cached_tokens: 512, cache_write_tokens: 256 },
				completion_tokens: 100,
				completion_tokens_details: { reasoning_tokens: 80 },
				total_tokens: 1100,
			},
		},
	];
	let now = 0;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		const chat = new ChatMoonshot({
			model,
			apiKey: "fixture",
			fetch: Object.assign(
				async () => {
					const arrival = [500, 1000, 3000, 8000];
					const encoder = new TextEncoder();
					let index = 0;
					const stream = new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								const chunk = chunks[index];
								if (!chunk) {
									controller.enqueue(encoder.encode("data: [DONE]\n\n"));
									controller.close();
									return;
								}
								now = arrival[index++];
								controller.enqueue(
									encoder.encode(
										`data: ${JSON.stringify({ model, ...chunk })}\n\n`,
									),
								);
							},
						},
						{ highWaterMark: 0 },
					);
					return new Response(stream, {
						headers: { "content-type": "text/event-stream" },
					});
				},
				{ preconnect: fetch.preconnect },
			),
		});
		const output = await chat.ainvoke({
			messages: [{ role: "user", content: "look up" }],
		});
		expect(now).toBe(8000);
		expect(output.stop_reason).toBe("tool_calls");
		expect(output.usage).toEqual({
			model,
			input_tokens: 1000,
			input_cached_tokens: 512,
			input_cache_creation_tokens: 256,
			output_tokens: 100,
			output_reasoning_tokens: 80,
			total_tokens: 1100,
		});
		const metrics = buildRunMetrics({
			type: "llm.response",
			run_id: "fixture",
			seq: 1,
			ts: "2026-12-29T00:00:00Z",
			output,
		});
		expect(metrics.timing).toEqual({
			time_to_first_token_ms: 1000,
			generation_start_ms: 1000,
			generation_start_source: "reasoning_item",
			generation_duration_ms: 2000,
		});
		expect(metrics.output_tokens_per_second).toBe(50);
	} finally {
		clock.mockRestore();
	}
});
