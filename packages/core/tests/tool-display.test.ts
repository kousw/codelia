import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
	Agent,
	type AgentEvent,
	type BaseChatModel,
	type BaseMessage,
	type ChatInvokeInput,
	defineTool,
	type Tool,
	ToolPermissionDenied,
} from "../src";

type ChatInvokeCompletion = Awaited<ReturnType<BaseChatModel["ainvoke"]>>;

class SequenceChatModel implements BaseChatModel {
	provider = "openai" as const;
	model = "gpt-5-mini";
	inputs: ChatInvokeInput[] = [];
	private responses: ChatInvokeCompletion[];

	constructor(responses: ChatInvokeCompletion[]) {
		this.responses = [...responses];
	}

	async ainvoke(input: ChatInvokeInput): Promise<ChatInvokeCompletion> {
		this.inputs.push(input);
		const next = this.responses.shift();
		if (!next) {
			return {
				messages: [{ role: "assistant", content: "done" }],
			};
		}
		return next;
	}
}

describe("structured tool display passthrough", () => {
	test("forwards call/result display and UI-only display_is_error without changing LLM ToolMessage", async () => {
		const llm = new SequenceChatModel([
			{
				messages: [
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: {
									name: "mock_shell",
									arguments: JSON.stringify({ command: "false" }),
								},
							},
						],
					},
				],
			},
			{
				messages: [{ role: "assistant", content: "handled non-zero exit" }],
			},
		]);

		const tool = defineTool({
			name: "mock_shell",
			description: "Run mock command",
			input: z.object({ command: z.string() }),
			formatCallDisplay: (args) => ({
				label: "Shell",
				summary: String(args.command ?? ""),
				target_kind: "command",
				target: String(args.command ?? ""),
				category: "shell",
			}),
			execute: async ({ command }) => ({
				type: "json" as const,
				value: { state: "completed", exit_code: 1, command },
				display_is_error: true,
				display: {
					kind: "shell" as const,
					summary: `Shell failed - ${command}`,
					operation: "run" as const,
					command,
					state: "completed" as const,
					exit_code: 1,
				},
			}),
		});

		const agent = new Agent({
			llm,
			tools: [tool],
			compaction: null,
			toolOutputCache: null,
		});

		const events: AgentEvent[] = [];
		for await (const event of agent.runStream("run")) {
			events.push(event);
		}

		const callEvent = events.find((e) => e.type === "tool_call");
		expect(callEvent).toBeDefined();
		if (callEvent?.type === "tool_call") {
			expect(callEvent.display).toEqual({
				label: "Shell",
				summary: "false",
				target_kind: "command",
				target: "false",
				category: "shell",
			});
		}

		const resultEvent = events.find((e) => e.type === "tool_result");
		expect(resultEvent).toBeDefined();
		if (resultEvent?.type === "tool_result") {
			expect(resultEvent.is_error).toBe(true);
			expect(resultEvent.display).toEqual({
				kind: "shell",
				summary: "Shell failed - false",
				operation: "run",
				command: "false",
				state: "completed",
				exit_code: 1,
			});
		}

		// StepCompleteEvent telemetry remains tied to execution ToolMessage.is_error.
		const stepComplete = events.find((e) => e.type === "step_complete");
		expect(stepComplete?.type === "step_complete" && stepComplete.status).toBe(
			"completed",
		);

		// Second LLM request sees the exact ToolMessage without display or is_error.
		const secondCallMessages = llm.inputs[1]?.messages ?? [];
		const toolMessage = secondCallMessages.find(
			(m): m is Extract<BaseMessage, { role: "tool" }> => m.role === "tool",
		);
		expect(toolMessage).toBeDefined();
		expect(toolMessage?.content).toBe(
			JSON.stringify({ state: "completed", exit_code: 1, command: "false" }),
		);
		expect(toolMessage?.is_error).toBeUndefined();
		expect("display" in (toolMessage ?? {})).toBe(false);
	});

	test("forwards permission decision display and formatErrorDisplay without altering denied content", async () => {
		const llm = new SequenceChatModel([
			{
				messages: [
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_denied",
								type: "function",
								function: { name: "guarded", arguments: '{"x":1}' },
							},
							{
								id: "call_invalid",
								type: "function",
								function: { name: "guarded", arguments: "{}" },
							},
						],
					},
				],
			},
			{
				messages: [{ role: "assistant", content: "done" }],
			},
		]);

		const tool = defineTool({
			name: "guarded",
			description: "Guarded tool",
			input: z.object({ x: z.number() }),
			formatErrorDisplay: () => ({
				kind: "generic",
				summary: "Guarded: invalid input",
			}),
			execute: async () => {
				throw new ToolPermissionDenied({
					decision: "deny",
					reason:
						"review_denied: blocked. Do not pursue the same effect by another means.",
					display: {
						kind: "permission_denied",
						summary: "Guarded: permission denied",
						reason: "review_denied: blocked.",
						category: "denied",
						preserve_call_summary: true,
					},
				});
			},
		});

		const agent = new Agent({
			llm,
			tools: [tool],
			compaction: null,
			toolOutputCache: null,
		});

		const events: AgentEvent[] = [];
		for await (const event of agent.runStream("test")) {
			events.push(event);
		}

		const results = events.filter((e) => e.type === "tool_result");
		expect(results).toHaveLength(2);
		expect(results[0]?.is_error).toBe(true);
		expect(results[0]?.result).toBe(
			"Permission denied: review_denied: blocked. Do not pursue the same effect by another means.",
		);
		expect(results[0]?.display).toEqual({
			kind: "permission_denied",
			summary: "Guarded: permission denied",
			reason: "review_denied: blocked.",
			category: "denied",
			preserve_call_summary: true,
		});

		expect(results[1]?.is_error).toBe(true);
		expect(results[1]?.display).toEqual({
			kind: "generic",
			summary: "Guarded: invalid input",
		});
	});

	test("emits structured display for hosted web_search tool calls", async () => {
		const llm = new SequenceChatModel([
			{
				messages: [
					{
						role: "reasoning",
						content: null,
						raw_item: {
							type: "web_search_call",
							id: "ws_1",
							status: "completed",
							action: {
								queries: ["codelia protocol"],
								sources: [{ url: "https://example.com" }],
							},
						},
					},
					{ role: "assistant", content: "found it" },
				],
			},
		]);

		const agent = new Agent({
			llm,
			tools: [],
			compaction: null,
			toolOutputCache: null,
		});

		const events: AgentEvent[] = [];
		for await (const event of agent.runStream("search")) {
			events.push(event);
		}

		const callEvent = events.find((e) => e.type === "tool_call");
		expect(callEvent?.type === "tool_call" && callEvent.display).toEqual({
			label: "WebSearch",
			summary: "codelia protocol",
			target_kind: "query",
			target: "codelia protocol",
			category: "web",
		});

		const resultEvent = events.find((e) => e.type === "tool_result");
		expect(resultEvent?.type === "tool_result" && resultEvent.display).toEqual({
			kind: "web_search",
			summary: "codelia protocol",
			search_kind: "web",
			queries: ["codelia protocol"],
			sources_count: 1,
			backend: "hosted",
			status: "completed",
		});
	});

	test("hosted search clips emoji queries by code point without lone surrogates and permission denials synthesize fallback display", async () => {
		const emojiQuery = `${"a".repeat(159)}🚀tail`;
		const llm = new SequenceChatModel([
			{
				messages: [
					{
						role: "reasoning",
						content: null,
						raw_item: {
							type: "web_search_call",
							id: "ws_emoji",
							status: "completed",
							action: { queries: [emojiQuery] },
						},
					},
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_denied",
								type: "function",
								function: { name: "demo", arguments: "{}" },
							},
						],
					},
				],
			},
			{ messages: [{ role: "assistant", content: "done" }] },
		]);

		const demo = defineTool({
			name: "demo",
			description: "Demo tool",
			input: z.object({}),
			execute: async () => "ok",
		});

		const agent = new Agent({
			llm,
			tools: [demo],
			compaction: null,
			toolOutputCache: null,
			canExecuteTool: async () => ({
				decision: "deny",
				reason: "Policy blocked",
			}),
		});

		const events: AgentEvent[] = [];
		for await (const event of agent.runStream("run")) {
			events.push(event);
		}

		const wsResult = events.find(
			(e) => e.type === "tool_result" && e.tool === "web_search",
		);
		if (
			wsResult?.type !== "tool_result" ||
			wsResult.display?.kind !== "web_search"
		) {
			throw new Error("expected hosted web_search display");
		}
		expect(wsResult.display.summary).toBe(`${"a".repeat(159)}🚀`);
		expect(Buffer.from(wsResult.display.summary, "utf8").toString("utf8")).toBe(
			wsResult.display.summary,
		);

		const deniedResult = events.find(
			(e) => e.type === "tool_result" && e.tool === "demo",
		);
		expect(
			deniedResult?.type === "tool_result" && deniedResult.display,
		).toEqual({
			kind: "permission_denied",
			summary: "Permission denied",
			reason: "Policy blocked",
			category: "denied",
			preserve_call_summary: true,
		});
	});

	test("handles json tool result with undefined value through toolOutputCache without error", async () => {
		const llm = new SequenceChatModel([
			{
				messages: [
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_undef",
								type: "function",
								function: { name: "client_ping", arguments: "{}" },
							},
						],
					},
				],
			},
			{
				messages: [{ role: "assistant", content: "done" }],
			},
		]);

		const clientTool: Tool = {
			name: "client_ping",
			description: "Client tool returning omitted result",
			definition: {
				name: "client_ping",
				description: "Client tool returning omitted result",
				parameters: { type: "object", properties: {} },
				strict: false,
			},
			executeRaw: async () => ({
				type: "json",
				value: undefined,
				display: { kind: "generic", summary: "client_ping done" },
			}),
		};

		const agent = new Agent({
			llm,
			tools: [clientTool],
			compaction: null,
			services: {
				toolOutputCacheStore: {
					save: async () => ({
						id: "ref-1",
						tool_name: "client_ping",
						byte_size: 0,
						line_count: 0,
						created_at: new Date().toISOString(),
					}),
				},
			},
		});

		const events: AgentEvent[] = [];
		for await (const event of agent.runStream("ping")) {
			events.push(event);
		}

		const resultEvent = events.find((e) => e.type === "tool_result");
		expect(resultEvent?.type === "tool_result" && resultEvent.is_error).toBe(
			undefined,
		);
		expect(resultEvent?.type === "tool_result" && resultEvent.result).toBe("");
		const stepComplete = events.find(
			(e) => e.type === "step_complete" && e.step_id === "call_undef",
		);
		expect(stepComplete?.type === "step_complete" && stepComplete.status).toBe(
			"completed",
		);
	});
});
