import { expect, test } from "bun:test";
import { Agent } from "../src/agent/agent";
import type { ChatInvokeContext, ChatInvokeInput } from "../src/llm/base";
import type { AssistantMessage } from "../src/types/llm";

const candidates: [string, AssistantMessage, string, string?][] = [
	[
		"text parts",
		{
			role: "assistant",
			content: [
				{ type: "text", text: "ビルド" },
				{ type: "text", text: "修正" },
			],
		},
		"ビルド修正",
	],
	[
		"refusal",
		{ role: "assistant", content: "partial title", refusal: "Refused" },
		"",
	],
	[
		"filtered partial text",
		{ role: "assistant", content: "partial title" },
		"",
		"content_filter",
	],
	[
		"OpenAI refusal",
		{
			role: "assistant",
			content: [
				{
					type: "other",
					provider: "openai",
					kind: "refusal",
					payload: { refusal: "Refused" },
				},
			],
		},
		"",
	],
];

test.each(candidates)(
	"title extraction handles %s without losing usage",
	async (_, reply, expected, stopReason) => {
		const agent = new Agent({
			tools: [],
			llm: {
				provider: "openai",
				model: "gpt-5",
				async ainvoke() {
					return {
						messages: [{ role: "reasoning", content: "analysis" }, reply],
						stop_reason: stopReason,
						usage: {
							model: "gpt-5",
							input_tokens: 4,
							output_tokens: 1,
							total_tokens: 5,
						},
					};
				},
			},
		});
		const result = await agent.generateSessionTitle(
			"fix build",
			new AbortController().signal,
		);
		expect(result.title).toBe(expected);
		expect(result.usage?.total_tokens).toBe(5);
	},
);

test("title calls use isolated tool-free input and only change cumulative usage", async () => {
	const calls: Array<{ input: ChatInvokeInput; context?: ChatInvokeContext }> =
		[];
	const released: (ChatInvokeContext | undefined)[] = [];
	const agent = new Agent({
		tools: [],
		systemPrompt: "private startup instructions",
		llm: {
			provider: "openai",
			model: "gpt-5",
			async ainvoke(input, context) {
				calls.push({ input, context });
				return {
					messages: [
						{
							role: "assistant",
							content: calls.length === 1 ? "answer" : "Build repair",
						},
					],
					usage: {
						model: "gpt-5",
						input_tokens: 4,
						output_tokens: 1,
						total_tokens: 5,
					},
				};
			},
			onHistoryCompacted(context) {
				released.push(context);
			},
		},
	});
	await agent.run("main prompt");
	const before = agent.getHistoryMessages().slice();
	const lastUsage = agent.getLastUsage();
	const { title } = await agent.generateSessionTitle(
		"fix build",
		new AbortController().signal,
	);
	expect(title).toBe("Build repair");
	expect(calls).toHaveLength(2);
	expect(calls[1].input).toMatchObject({ tools: null, toolChoice: "none" });
	expect(calls[1].input.messages).toHaveLength(2);
	expect(calls[1].input.messages[1]).toEqual({
		role: "user",
		content: "fix build",
	});
	expect(JSON.stringify(calls[1].input)).not.toContain("private startup");
	expect(calls[1].context?.sessionKey).toBeTruthy();
	expect(calls[1].context?.sessionKey).not.toBe(calls[0].context?.sessionKey);
	expect(calls[1].context?.transport).toBe("http");
	expect(released).toEqual([]);
	expect(agent.getHistoryMessages()).toEqual(before);
	expect(agent.getLastUsage()).toBe(lastUsage);
	expect(agent.getUsageSummary().total_tokens).toBe(10);
});
