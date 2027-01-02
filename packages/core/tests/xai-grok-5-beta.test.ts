import { expect, test } from "bun:test";
import { ChatXai } from "../src/llm/xai/chat";

const model = "grok-5-beta";
const apiKey = "fixture";
const messages = [{ role: "user" as const, content: "look up" }];

test.each([
	[undefined, "grok-4.5", "https://api.x.ai/v1/responses"],
	["grok-4.7", "grok-4.7", "https://api.x.ai/v1/responses"],
	[model, model, "https://api.grok.com/v1/responses"],
] as const)(
	"routes %s once and stops on permission denial",
	async (name, expected, url) => {
		const requests: Request[] = [];
		const chat = new ChatXai({
			model: name,
			clientOptions: {
				apiKey,
				fetch: async (input, init) => {
					requests.push(new Request(input, init));
					return Response.json(
						{ error: { message: "denied" } },
						{ status: 403 },
					);
				},
			},
		});
		const error = await chat
			.ainvoke({ messages })
			.catch((error: unknown) => error);
		expect(chat.classifyFailure(error)).toMatchObject({
			kind: "permission",
			retryable: false,
		});
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe(url);
		expect(requests[0].headers.get("authorization")).toBe("Bearer fixture");
		expect(await requests[0].json()).toMatchObject({ model: expected });
		if (name === model) expect(requests[0].redirect).toBe("error");
	},
);

test("rejects implicit credentials, conflicting endpoints and per-call route changes before HTTP", async () => {
	expect(() => new ChatXai({ model })).toThrow("explicit xAI API key");
	expect(
		() =>
			new ChatXai({
				model,
				clientOptions: { apiKey, baseURL: "https://api.x.ai/v1" },
			}),
	).toThrow("XAI_BASE_URL");
	let calls = 0;
	const clientOptions = {
		apiKey,
		fetch: async () => {
			calls++;
			return new Response(null, { status: 403 });
		},
	};
	const beta = new ChatXai({ model, clientOptions });
	const legacy = new ChatXai({ clientOptions });
	await expect(legacy.ainvoke({ messages, model })).rejects.toThrow(
		"new ChatXai",
	);
	await expect(beta.ainvoke({ messages, model: "grok-4.7" })).rejects.toThrow(
		"new ChatXai",
	);
	for (const options of [
		{ n: 2 },
		{ model: "grok-4.7" },
		{ service_tier: "priority" },
		{ store: true },
		{ max_output_tokens: 0 },
		{ reasoningEffort: "xhigh" },
	]) {
		await expect(
			beta.ainvoke({ messages, options: options as never }),
		).rejects.toThrow("grok-5-beta");
	}
	expect(calls).toBe(0);
});
