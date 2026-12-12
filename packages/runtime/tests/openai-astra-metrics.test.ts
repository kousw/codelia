import { expect, spyOn, test } from "bun:test";
import { createRuntimeModel } from "../src/model-factory";
import { buildRunMetrics } from "../src/rpc/run-metrics";

const model = "gpt-6.3-astra";
const imageUrl = "https://images.example.test/chart.png";

function toolTurnStream(): Response {
	const reasoning = { id: "rs_1", type: "reasoning", summary: [] };
	const tool = {
		type: "function_call",
		id: "fc_1",
		call_id: "call_1",
		name: "inspect_chart",
		arguments: "{}",
		status: "completed",
	};
	const response = {
		id: "resp_1",
		object: "response",
		model,
		status: "completed",
		output: [reasoning, tool],
		usage: {
			input_tokens: 30,
			input_tokens_details: { cached_tokens: 10 },
			output_tokens: 20,
			output_tokens_details: { reasoning_tokens: 12 },
			total_tokens: 50,
		},
	};
	const events = [
		{
			type: "response.created",
			response: { ...response, output: [], status: "in_progress", usage: null },
		},
		{ type: "response.output_item.added", output_index: 0, item: reasoning },
		{ type: "response.output_item.done", output_index: 0, item: reasoning },
		{
			type: "response.output_item.added",
			output_index: 1,
			item: { ...tool, arguments: "", status: "in_progress" },
		},
		{
			type: "response.function_call_arguments.delta",
			output_index: 1,
			item_id: tool.id,
			delta: tool.arguments,
		},
		{ type: "response.output_item.done", output_index: 1, item: tool },
		{ type: "response.completed", response },
	];
	return new Response(
		events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

test.each(["api_key", "oauth"] as const)(
	"GPT-6.3 Astra sends an image/tool turn and reports reasoning usage over %s",
	async (method) => {
		const requests: Request[] = [];
		const originalFetch = globalThis.fetch;
		let now = 0;
		const clock = spyOn(performance, "now").mockImplementation(
			() => (now += 1000),
		);
		globalThis.fetch = Object.assign(
			async (input: URL | RequestInfo, init?: RequestInit) => {
				requests.push(new Request(input, init));
				return toolTurnStream();
			},
			{ preconnect: originalFetch.preconnect },
		) as typeof fetch;
		try {
			const { llm } = await createRuntimeModel({
				provider: "openai",
				config: {
					name: model,
					reasoning: "max",
					fast: true,
					experimental: { openai: { websocket_mode: "off" } },
				},
				auth:
					method === "api_key"
						? { method, api_key: "fixture-api-key" }
						: {
								method,
								oauth: {
									access_token: "fixture",
									refresh_token: "fixture",
									expires_at: 0,
								},
							},
				getOpenAiAccessToken: async () => ({
					token: "fixture-oauth",
					accountId: "fixture-account",
				}),
				useMetadata: false,
				log: () => {},
			});
			const output = await llm.ainvoke({
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Inspect the chart." },
							{ type: "image_url", image_url: { url: imageUrl } },
						],
					},
				],
				tools: [
					{
						name: "inspect_chart",
						description: "Inspect the chart",
						parameters: { type: "object", properties: {} },
					},
				],
			});

			expect(requests).toHaveLength(1);
			const [request] = requests;
			expect(request.url).toBe(
				method === "oauth"
					? "https://chatgpt.com/backend-api/codex/responses"
					: "https://api.openai.com/v1/responses",
			);
			expect(request.headers.get("authorization")).toBe(
				method === "oauth" ? "Bearer fixture-oauth" : "Bearer fixture-api-key",
			);
			expect(request.headers.get("chatgpt-account-id")).toBe(
				method === "oauth" ? "fixture-account" : null,
			);
			expect(await request.json()).toMatchObject({
				model,
				stream: true,
				store: false,
				reasoning: { effort: "max" },
				service_tier: "priority",
				input: [
					{
						role: "user",
						content: [
							{ type: "input_text", text: "Inspect the chart." },
							{ type: "input_image", image_url: imageUrl },
						],
					},
				],
				tools: [{ type: "function", name: "inspect_chart" }],
			});
			expect(output.messages.at(-1)).toMatchObject({
				role: "assistant",
				tool_calls: [
					{
						id: "call_1",
						function: { name: "inspect_chart", arguments: "{}" },
					},
				],
			});
			expect(output.usage).toMatchObject({
				model,
				provider_model: model,
				input_tokens: 30,
				input_cached_tokens: 10,
				output_tokens: 20,
				output_reasoning_tokens: 12,
				total_tokens: 50,
			});
			const metrics = buildRunMetrics({
				type: "llm.response",
				run_id: "fixture",
				seq: 1,
				ts: "2026-12-11T00:00:00Z",
				output,
			});
			expect(metrics.timing?.generation_start_source).toBe("reasoning_item");
			expect(metrics.output_tokens_per_second).toBeGreaterThan(0);
		} finally {
			clock.mockRestore();
			globalThis.fetch = originalFetch;
		}
	},
);
