import { describe, expect, test } from "bun:test";
import { ChatMoonshot } from "../src/llm/moonshot/chat";
import type { BaseMessage, ToolDefinition } from "../src/types/llm";

const sse = (chunks: unknown[]): string =>
	[
		...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
		"data: [DONE]\n\n",
	].join("");

const buildMockFetch = (
	impl: (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>,
): typeof fetch => Object.assign(impl, { preconnect: fetch.preconnect });

describe("Kimi K3.2 Flash", () => {
	const model = "kimi-k3.2-flash";

	test("replays complete assistant turns after a streamed tool call", async () => {
		const requests: Request[] = [];
		const call = {
			id: "call_1",
			type: "function",
			function: { name: "lookup", arguments: "{}" },
		};
		const chat = new ChatMoonshot({
			apiKey: "fixture",
			model,
			fetch: buildMockFetch(async (input, init) => {
				requests.push(new Request(input, init));
				const choices =
					requests.length === 1
						? [
								{ delta: { reasoning_content: "check " } },
								{ delta: { reasoning_content: "it", content: "Looking up" } },
								{
									delta: { tool_calls: [{ index: 0, ...call }] },
									finish_reason: "tool_calls",
								},
							]
						: [
								{
									delta: { content: '{"value":"yes"}' },
									finish_reason: "stop",
								},
							];
				return new Response(
					sse(choices.map((choice) => ({ model, choices: [choice] }))),
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			}),
		});
		const messages: BaseMessage[] = [
			{ role: "user", content: "start" },
			{
				role: "reasoning",
				content: "prior",
				raw_item: { provider: "moonshot" },
			},
			{ role: "assistant", content: "ready" },
			{
				role: "user",
				content: [
					{ type: "text", text: "look up" },
					{ type: "image_url", image_url: { url: "ms://file-1" } },
					{
						type: "image_url",
						image_url: { url: "data:image/png;base64,AAAA" },
					},
				],
			},
		];
		const tools: ToolDefinition[] = [
			{
				name: "lookup",
				description: "Lookup",
				parameters: { type: "object", properties: {} },
			},
		];
		const output = await chat.ainvoke({
			messages,
			tools,
			toolChoice: "required",
		});
		expect(requests[0].url).toBe("https://api.moonshot.ai/v1/chat/completions");
		const history = [
			messages[0],
			{ role: "assistant", content: "ready", reasoning_content: "prior" },
			messages[3],
		];
		expect(await requests[0].json()).toEqual({
			model,
			stream: true,
			stream_options: { include_usage: true },
			reasoning_effort: "max",
			messages: history,
			tools: [{ type: "function", function: tools[0] }],
			tool_choice: "required",
		});
		expect(output.provider_meta).toMatchObject({
			reasoning_requested: "max",
			reasoning_fallback: false,
		});

		const response_format = {
			type: "json_schema",
			json_schema: {
				name: "result",
				strict: true,
				schema: {
					type: "object",
					properties: { value: { type: "string" } },
					required: ["value"],
					additionalProperties: false,
				},
			},
		};
		const options = {
			response_format,
			max_completion_tokens: 1_048_576,
			thinking: { type: "disabled" },
			temperature: 0,
			top_p: 1,
			n: 2,
			presence_penalty: 1,
			frequency_penalty: 1,
		};
		await chat.ainvoke({
			messages: [
				...messages,
				...output.messages,
				{
					role: "tool",
					tool_name: "lookup",
					tool_call_id: call.id,
					content: "yes",
				},
			],
			options,
		});
		expect(await requests[1].json()).toEqual({
			model,
			stream: true,
			stream_options: { include_usage: true },
			reasoning_effort: "max",
			response_format,
			max_completion_tokens: 1_048_576,
			messages: [
				...history,
				{
					role: "assistant",
					content: "Looking up",
					reasoning_content: "check it",
					tool_calls: [call],
				},
				{ role: "tool", tool_call_id: call.id, content: "yes" },
			],
		});
	});

	test("rejects oversized completions, public images and Flash-only efforts on legacy models before HTTP", async () => {
		let calls = 0;
		const chat = new ChatMoonshot({
			model,
			apiKey: "fixture",
			reasoningEffort: "xhigh",
			fetch: buildMockFetch(async () => {
				calls++;
				return new Response();
			}),
		});
		await expect(
			chat.ainvoke({
				messages: [],
				options: { max_completion_tokens: 1_048_577 },
			}),
		).rejects.toThrow("max_completion_tokens");
		await expect(
			chat.ainvoke({
				messages: [
					{
						role: "user",
						content: [
							{
								type: "image_url",
								image_url: { url: "https://example.test/img.png" },
							},
						],
					},
				],
			}),
		).rejects.toThrow("public image URLs are not supported");
		await expect(
			chat.ainvoke({ model: "kimi-k3.1-pro", messages: [] }),
		).rejects.toThrow("require kimi-k3.2-flash");
		expect(calls).toBe(0);
	});
});
