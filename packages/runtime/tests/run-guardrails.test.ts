import { describe, expect, test } from "bun:test";
import {
	Agent,
	type BaseChatModel,
	type ChatInvokeInput,
	createModelRegistry,
	defineTool,
} from "@codelia/core";
import type {
	RpcMessage,
	RpcNotification,
	RpcResponse,
} from "@codelia/protocol";
import { z } from "zod";
import { ClientConnection } from "../src/rpc/connection";
import { createRuntimeHandlers } from "../src/rpc/handlers";
import { RuntimeState } from "../src/runtime-state";

const createHarness = (agent: Agent, reviewMetered = true) => {
	const messages: RpcMessage[] = [];
	const connection = new ClientConnection({
		write: (line, done) => {
			messages.push(JSON.parse(line) as RpcMessage);
			done(null);
			return true;
		},
	});
	const state = new RuntimeState(connection);
	state.setRuntimeEnvironment({
		environment: { preset: "embedded-no-local-tools" },
		adapters: {
			systemPromptProvider: { loadSystemPrompt: () => "test system prompt" },
			configProvider: {},
			credentialProvider: {
				resolveProvider: async () => "openai",
				resolveProviderAuth: async () => ({
					method: "api_key",
					api_key: "sk-test",
				}),
			},
			eventSink: {
				emit: (notification) => {
					messages.push(notification);
				},
			},
			toolProviders: [],
		},
	});
	if (reviewMetered) {
		state.recordAgentChatRoute(agent, {
			kind: "builtin",
			provider: "openai",
			metered: true,
		});
	}
	const handlers = createRuntimeHandlers({
		state,
		getAgent: async () => agent,
		log: () => {},
	});
	const send = (msg: unknown) => handlers.processMessage(msg);
	const waitFor = async <T>(
		predicate: () => T | undefined,
		timeoutMs = 2_000,
	): Promise<T> => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const match = predicate();
			if (match !== undefined) return match;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error("Timed out waiting for runtime RPC message");
	};
	return { messages, send, waitFor, handlers };
};

describe("run.start guardrails (max_steps & max_budget_usd)", () => {
	test("rejects invalid max_steps and max_budget_usd params", async () => {
		const llm: BaseChatModel = {
			provider: "openai",
			model: "gpt-5",
			async ainvoke() {
				return { messages: [{ role: "assistant", content: "ok" }] };
			},
		};
		const harness = createHarness(new Agent({ llm, tools: [] }));
		harness.send({
			jsonrpc: "2.0",
			id: "init-1",
			method: "initialize",
			params: { protocol_version: "0" },
		});
		await harness.waitFor(() =>
			harness.messages.find((m) => "id" in m && m.id === "init-1"),
		);

		harness.send({
			jsonrpc: "2.0",
			id: "bad-steps",
			method: "run.start",
			params: { input: { type: "text", text: "hi" }, max_steps: 0 },
		});
		const badSteps = (await harness.waitFor(() =>
			harness.messages.find((m) => "id" in m && m.id === "bad-steps"),
		)) as RpcResponse;
		expect(badSteps.error?.message).toContain("max_steps");

		harness.send({
			jsonrpc: "2.0",
			id: "bad-budget",
			method: "run.start",
			params: { input: { type: "text", text: "hi" }, max_budget_usd: -1 },
		});
		const badBudget = (await harness.waitFor(() =>
			harness.messages.find((m) => "id" in m && m.id === "bad-budget"),
		)) as RpcResponse;
		expect(badBudget.error?.message).toContain("max_budget_usd");

		await harness.handlers.shutdown();
	});

	test("enforces max_steps on run.start", async () => {
		let calls = 0;
		const llm: BaseChatModel = {
			provider: "openai",
			model: "gpt-5",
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
										id: "tc-1",
										type: "function",
										function: { name: "noop", arguments: "{}" },
									},
								],
							},
						],
					};
				}
				return { messages: [{ role: "assistant", content: "Stopped at 1" }] };
			},
		};
		const noop = defineTool({
			name: "noop",
			description: "Noop tool",
			input: z.object({}),
			execute: async () => "ok",
		});
		const harness = createHarness(new Agent({ llm, tools: [noop] }));
		harness.send({
			jsonrpc: "2.0",
			id: "init-1",
			method: "initialize",
			params: { protocol_version: "0" },
		});
		await harness.waitFor(() =>
			harness.messages.find((m) => "id" in m && m.id === "init-1"),
		);

		harness.send({
			jsonrpc: "2.0",
			id: "run-1",
			method: "run.start",
			params: { input: { type: "text", text: "go" }, max_steps: 1 },
		});
		const terminal = (await harness.waitFor(() =>
			harness.messages.find(
				(m): m is RpcNotification =>
					"method" in m &&
					!("id" in m) &&
					m.method === "run.status" &&
					(m.params as { status?: string })?.status === "completed",
			),
		)) as RpcNotification;
		expect(terminal).toBeDefined();
		const finalEvent = harness.messages.find(
			(m): m is RpcNotification =>
				"method" in m &&
				!("id" in m) &&
				m.method === "agent.event" &&
				(m.params as { event?: { type?: string } })?.event?.type === "final",
		);
		expect(
			(finalEvent?.params as { event?: { termination_reason?: string } })?.event
				?.termination_reason,
		).toBe("max_steps");
		await harness.handlers.shutdown();
	});

	test("stops run with budget_exceeded when observed cost reaches max_budget_usd", async () => {
		let toolRan = false;
		const llm: BaseChatModel = {
			provider: "openai",
			model: "priced-model",
			async ainvoke() {
				return {
					messages: [
						{
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "tc-budget",
									type: "function",
									function: { name: "expensive", arguments: "{}" },
								},
							],
						},
					],
					usage: {
						model: "priced-model",
						input_tokens: 1_000_000,
						output_tokens: 1_000_000,
						total_tokens: 2_000_000,
					},
				};
			},
		};
		const expensiveTool = defineTool({
			name: "expensive",
			description: "Tool that should not execute after budget is exceeded",
			input: z.object({}),
			execute: async () => {
				toolRan = true;
				return "ran";
			},
		});
		const modelRegistry = createModelRegistry([
			{
				id: "priced-model",
				provider: "openai",
				contextWindow: 128_000,
				maxInputTokens: 100_000,
				cost: {
					input: 10,
					output: 20,
				},
			},
		]);
		const harness = createHarness(
			new Agent({
				llm,
				tools: [expensiveTool],
				modelRegistry,
			}),
			true,
		);
		harness.send({
			jsonrpc: "2.0",
			id: "init-1",
			method: "initialize",
			params: { protocol_version: "0" },
		});
		await harness.waitFor(() =>
			harness.messages.find((m) => "id" in m && m.id === "init-1"),
		);

		harness.send({
			jsonrpc: "2.0",
			id: "run-budget",
			method: "run.start",
			params: {
				input: { type: "text", text: "spend" },
				max_budget_usd: 1.0,
			},
		});

		const status = (await harness.waitFor(() =>
			harness.messages.find(
				(m): m is RpcNotification =>
					"method" in m &&
					!("id" in m) &&
					m.method === "run.status" &&
					(m.params as { status?: string })?.status === "error",
			),
		)) as RpcNotification;

		const params = status.params as {
			status: string;
			error?: { code?: string; kind?: string; message?: string };
		};
		expect(params.error?.code).toBe("budget_exceeded");
		expect(params.error?.kind).toBe("budget");
		expect(toolRan).toBe(false);
		await harness.handlers.shutdown();
	});
});
