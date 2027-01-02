import { expect, spyOn, test } from "bun:test";
import { ChatXai } from "@codelia/core";
import { buildRunMetrics } from "../src/rpc/run-metrics";

test("Grok 5 Beta measures reasoning and tool arguments, then replays encrypted history unchanged", async () => {
	const model = "grok-5-beta";
	const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
	const encrypted = {
		type: "reasoning",
		summary: [],
		encrypted_content: "opaque-fixture",
	};
	const call = {
		type: "function_call",
		id: "fc_1",
		call_id: "call_1",
		name: "lookup",
		arguments: "{}",
		status: "completed",
	};
	const response = {
		id: "resp_1",
		object: "response",
		created_at: 0,
		model,
		status: "completed",
		output: [encrypted, call],
		usage: {
			input_tokens: 1000,
			input_tokens_details: { cached_tokens: 512 },
			output_tokens: 100,
			output_tokens_details: { reasoning_tokens: 80 },
			total_tokens: 1100,
		},
	};
	const events = [
		{
			type: "response.created",
			response: { ...response, status: "in_progress", output: [] },
		},
		{ type: "response.output_item.added", output_index: 0, item: reasoning },
		{ type: "response.output_item.done", output_index: 0, item: reasoning },
		{
			type: "response.output_item.added",
			output_index: 1,
			item: { ...call, status: "in_progress", arguments: "" },
		},
		{
			type: "response.function_call_arguments.delta",
			output_index: 1,
			item_id: call.id,
			delta: "{}",
		},
		{ type: "response.output_item.done", output_index: 1, item: call },
		{ type: "response.completed", response },
	];
	const bodies: Array<Record<string, unknown>> = [];
	let now = 0;
	const clock = spyOn(performance, "now").mockImplementation(
		() => (now += 1000),
	);
	try {
		const chat = new ChatXai({
			model,
			clientOptions: {
				apiKey: "fixture",
				fetch: async (_, init) => {
					bodies.push(JSON.parse(String(init?.body)));
					const sse = events
						.map(
							(event, sequence_number) =>
								`data: ${JSON.stringify({ ...event, sequence_number })}\n\n`,
						)
						.join("");
					return new Response(`${sse}data: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
			},
		});
		const user = {
			role: "user" as const,
			content: [
				{ type: "text" as const, text: "inspect" },
				{
					type: "image_url" as const,
					image_url: { url: "data:image/png;base64,AAAA" },
				},
			],
		};
		const tools = [
			{
				name: "lookup",
				description: "Look up a value",
				parameters: { type: "object" as const, properties: {} },
				strict: false,
			},
		];
		const context = { sessionKey: "conversation" };
		const output = await chat.ainvoke({ messages: [user], tools }, context);
		expect(bodies[0]).toMatchObject({
			model,
			store: false,
			stream: true,
			reasoning: { effort: "medium" },
			prompt_cache_key: context.sessionKey,
			include: ["reasoning.encrypted_content"],
			tools: [{ type: "function", name: "lookup" }],
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "inspect" },
						{ type: "input_image", image_url: "data:image/png;base64,AAAA" },
					],
				},
			],
		});
		expect(bodies[0]).not.toHaveProperty("max_output_tokens");
		expect(output.usage).toEqual({
			model,
			provider_model: model,
			input_tokens: 1000,
			input_cached_tokens: 512,
			output_tokens: 100,
			output_reasoning_tokens: 80,
			total_tokens: 1100,
		});
		const metrics = buildRunMetrics({
			type: "llm.response",
			run_id: "fixture",
			seq: 1,
			ts: "2027-01-02T00:00:00Z",
			output,
		});
		expect(metrics.timing).toEqual({
			generation_start_source: "reasoning_item",
			generation_start_ms: 1000,
			time_to_first_token_ms: 2000,
			generation_duration_ms: 2000,
		});
		expect(metrics.output_tokens_per_second).toBe(50);
		const next = await chat.ainvoke(
			{
				messages: [
					user,
					...output.messages,
					{
						role: "tool",
						tool_call_id: call.call_id,
						tool_name: call.name,
						content: "ok",
					},
				],
				tools,
				options: { reasoningEffort: "max", max_output_tokens: 8192 },
			},
			context,
		);
		expect(bodies[1]).toMatchObject({
			reasoning: { effort: "max" },
			max_output_tokens: 8192,
			prompt_cache_key: context.sessionKey,
		});
		expect((bodies[1].input as unknown[]).slice(1)).toEqual([
			encrypted,
			call,
			{ type: "function_call_output", call_id: call.call_id, output: "ok" },
		]);
		expect(next.provider_meta).toMatchObject({
			reasoning_requested: "max",
			reasoning_applied: "max",
			reasoning_fallback: false,
		});
	} finally {
		clock.mockRestore();
	}
});
