import { describe, expect, test } from "bun:test";
import {
	Agent,
	type BaseChatModel,
	type ChatInvokeInput,
	defineTool,
} from "../src";
import { z } from "zod";

describe("Agent per-run maxSteps override", () => {
	test("stops after options.maxSteps even when agent maxIterations is larger", async () => {
		let calls = 0;
		const llm: BaseChatModel = {
			provider: "openai",
			model: "test-model",
			async ainvoke(_input: ChatInvokeInput) {
				calls += 1;
				if (calls === 1) {
					return {
						messages: [
							{
								role: "assistant",
								content: null,
								tool_calls: [
									{
										id: "call_1",
										type: "function",
										function: { name: "ping", arguments: "{}" },
									},
								],
							},
						],
					};
				}
				return {
					messages: [
						{
							role: "assistant",
							content: "Reached step cap summary.",
						},
					],
				};
			},
		};
		const pingTool = defineTool({
			name: "ping",
			description: "Ping tool",
			input: z.object({}),
			execute: async () => "pong",
		});
		const agent = new Agent({
			llm,
			tools: [pingTool],
			maxIterations: 10,
		});

		const events = [];
		for await (const event of agent.runStream("Run ping", { maxSteps: 1 })) {
			events.push(event);
		}
		const finalEvent = events.find((event) => event.type === "final");
		expect(finalEvent).toBeDefined();
		expect(
			finalEvent?.type === "final" ? finalEvent.termination_reason : null,
		).toBe("max_steps");
		// 1 main loop call + 1 final summary call after hitting maxSteps=1.
		expect(calls).toBe(2);
	});
});
