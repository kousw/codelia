import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GoogleGenAI } from "@google/genai";
import type { Response as OpenAIResponse } from "openai/resources/responses/responses";
import { ChatAnthropic } from "../src/llm/anthropic/chat";
import { ChatDeepSeek } from "../src/llm/deepseek/chat";
import { ChatGoogle } from "../src/llm/google/chat";
import { ChatMoonshot } from "../src/llm/moonshot/chat";
import { ChatOpenAI } from "../src/llm/openai/chat";
import { ChatOpenRouter } from "../src/llm/openrouter/chat";
import { ChatXai } from "../src/llm/xai/chat";
import { ChatZai } from "../src/llm/zai/chat";
import type { BaseMessage, ToolDefinition } from "../src/types/llm";

const SYSTEM_PROMPT =
	"You are a deterministic coding assistant. Use tools before editing files.";
const SESSION_KEY = "sess_cache_stability_001";
const TOOLS: ToolDefinition[] = [
	{
		type: "function",
		name: "read_file",
		description: "Read a workspace file by relative path.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
			},
			required: ["path"],
		},
	},
];

const reloadDurableHistory = (messages: BaseMessage[]): BaseMessage[] =>
	JSON.parse(JSON.stringify(messages)) as BaseMessage[];

const assertExactArrayPrefix = (
	previous: unknown[],
	current: unknown[],
	label: string,
): void => {
	expect(current.length, `${label}: length shrank`).toBeGreaterThanOrEqual(
		previous.length,
	);
	expect(current.slice(0, previous.length), `${label}: prefix mutated`).toEqual(
		previous,
	);
};

const sseJson = (events: unknown[], includeDone = false): string =>
	`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}${
		includeDone ? "data: [DONE]\n\n" : ""
	}`;

const buildMockFetch = (
	handler: (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>,
): typeof fetch => Object.assign(handler, { preconnect: fetch.preconnect });

const buildResponsesResponse = (params: {
	id: string;
	model: string;
	output: unknown[];
	inputTokens: number;
	cachedTokens: number;
	outputTokens: number;
}): OpenAIResponse =>
	({
		id: params.id,
		created_at: 0,
		error: null,
		incomplete_details: null,
		instructions: null,
		metadata: null,
		model: params.model,
		object: "response",
		status: "completed",
		output_text: "",
		output: params.output,
		parallel_tool_calls: true,
		temperature: 1,
		tool_choice: "auto",
		tools: [],
		top_p: 1,
		truncation: "disabled",
		usage: {
			input_tokens: params.inputTokens,
			output_tokens: params.outputTokens,
			total_tokens: params.inputTokens + params.outputTokens,
			input_tokens_details: { cached_tokens: params.cachedTokens },
			output_tokens_details: { reasoning_tokens: 12 },
		},
	}) as unknown as OpenAIResponse;

const buildResponsesSdkStream = (response: OpenAIResponse) => ({
	async *[Symbol.asyncIterator]() {
		yield {
			type: "response.created",
			response: { ...response, status: "in_progress", output: [] },
		};
		yield {
			type: "response.completed",
			response,
		};
	},
	finalResponse: async () => response,
});

const makeResponsesTurnOutputs = (prefix: string) => [
	[
		{
			type: "reasoning",
			id: `rs_${prefix}_1`,
			summary: [{ type: "summary_text", text: "Inspect file first" }],
			encrypted_content: `enc_${prefix}_1`,
		},
		{
			type: "message",
			id: `msg_${prefix}_1`,
			role: "assistant",
			status: "completed",
			content: [
				{ type: "output_text", text: "Reading calc.ts.", annotations: [] },
			],
		},
		{
			type: "function_call",
			id: `fc_${prefix}_1`,
			call_id: `call_${prefix}_1`,
			name: "read_file",
			arguments: '{"path":"src/calc.ts"}',
			status: "completed",
		},
		{
			type: "function_call",
			id: `fc_${prefix}_2`,
			call_id: `call_${prefix}_2`,
			name: "read_file",
			arguments: '{"path":"src/calc.test.ts"}',
			status: "completed",
		},
	],
	[
		{
			type: "reasoning",
			id: `rs_${prefix}_2`,
			summary: [{ type: "summary_text", text: "Found off-by-one" }],
			encrypted_content: `enc_${prefix}_2`,
		},
		{
			type: "message",
			id: `msg_${prefix}_2`,
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: "Fixed.", annotations: [] }],
		},
	],
	[
		{
			type: "message",
			id: `msg_${prefix}_3`,
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: "Summary: OK.", annotations: [] }],
		},
	],
];

const runThreeTurnScenario = async (
	invoke: (messages: BaseMessage[]) => ReturnType<ChatOpenAI["ainvoke"]>,
) => {
	const history: BaseMessage[] = [
		{ role: "system", content: SYSTEM_PROMPT },
		{ role: "user", content: "Fix the bug in src/calc.ts." },
	];

	// Turn 1: initial user prompt -> reasoning + text + parallel tool_calls
	const turn1 = await invoke(history);
	history.push(...turn1.messages);
	const toolCalls = turn1.messages.flatMap((m) =>
		m.role === "assistant" && m.tool_calls?.length ? m.tool_calls : [],
	);
	expect(toolCalls.length).toBeGreaterThanOrEqual(2);

	// Turn 2: commit parallel tool results strictly in original assistant call order (#50)
	for (const [idx, call] of toolCalls.entries()) {
		history.push({
			role: "tool",
			tool_call_id: call.id,
			tool_name: call.function.name,
			content:
				idx === 0
					? "export const add = (a: number, b: number) => a - b;"
					: "expect(add(2, 3)).toBe(5);",
		});
	}
	const turn2 = await invoke(history);
	history.push(...turn2.messages);

	// Turn 3: simulate durable session JSONL reload + follow-up user turn
	const resumedHistory = reloadDurableHistory(history);
	resumedHistory.push({ role: "user", content: "Summarize in one line." });
	const turn3 = await invoke(resumedHistory);

	return { turn1, turn2, turn3 };
};

describe("cross-provider prompt cache prefix stability", () => {
	const envSnapshot = new Map<string, string | undefined>();
	const tempDirs: string[] = [];

	const setEnv = (key: string, value: string) => {
		if (!envSnapshot.has(key)) envSnapshot.set(key, process.env[key]);
		process.env[key] = value;
	};

	afterEach(async () => {
		for (const [key, value] of envSnapshot) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		envSnapshot.clear();
		for (const dir of tempDirs.splice(0)) {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test("openai (gpt-6.1-terra): preserves instructions, tools, prompt_cache_key, session_id header, and encrypted reasoning across turns and reload", async () => {
		const requests: Array<{
			body: Record<string, unknown>;
			headers?: Record<string, string>;
		}> = [];
		const outputs = makeResponsesTurnOutputs("oai");
		const client = {
			responses: {
				stream: (
					body: Record<string, unknown>,
					options?: { headers?: Record<string, string> },
				) => {
					const idx = requests.length;
					requests.push({
						body: structuredClone(body),
						headers: options?.headers,
					});
					return buildResponsesSdkStream(
						buildResponsesResponse({
							id: `resp_oai_${idx + 1}`,
							model: "gpt-6.1-terra",
							output: outputs[idx] ?? [],
							inputTokens: 2000 + idx * 300,
							cachedTokens: idx === 0 ? 0 : 1920 + (idx - 1) * 300,
							outputTokens: 60,
						}),
					);
				},
			},
		};
		const chat = new ChatOpenAI({
			model: "gpt-6.1-terra",
			reasoningEffort: "low",
			websocketMode: "off",
			client: client as never,
		});

		const { turn2, turn3 } = await runThreeTurnScenario((messages) =>
			chat.ainvoke({ messages, tools: TOOLS }, { sessionKey: SESSION_KEY }),
		);

		expect(requests).toHaveLength(3);
		for (const req of requests) {
			expect(req.body.instructions).toBe(requests[0]?.body.instructions);
			expect(req.body.tools).toEqual(requests[0]?.body.tools);
			expect(req.body.prompt_cache_key).toBe(SESSION_KEY);
			expect(req.headers?.session_id).toBe(SESSION_KEY);
		}
		assertExactArrayPrefix(
			requests[0]?.body.input as unknown[],
			requests[1]?.body.input as unknown[],
			"openai turn1->turn2",
		);
		assertExactArrayPrefix(
			requests[1]?.body.input as unknown[],
			requests[2]?.body.input as unknown[],
			"openai turn2->turn3(reloaded)",
		);
		// Encrypted reasoning item from turn 1 must be replayed on turn 2 & turn 3.
		const turn2Input = (requests[1]?.body.input ?? []) as Array<{
			type?: string;
			id?: string;
		}>;
		expect(
			turn2Input.some(
				(item) => item.type === "reasoning" && item.id === "rs_oai_1",
			),
		).toBe(true);
		expect(turn2.usage?.input_cached_tokens).toBe(1920);
		expect(turn3.usage?.input_cached_tokens).toBe(2220);
	});

	test("anthropic (claude-haiku-5-5): preserves system, tools, cache_control, and prefix-bound signed thinking across turns and JSON reload", async () => {
		const requests: Array<Record<string, unknown>> = [];
		const responses = [
			{
				id: "msg_anth_1",
				type: "message",
				role: "assistant",
				model: "claude-haiku-5-5",
				stop_reason: "tool_use",
				content: [
					{
						type: "thinking",
						thinking: "Inspect calc.ts first",
						signature: "sig_anth_1",
					},
					{ type: "text", text: "Reading calc.ts." },
					{
						type: "tool_use",
						id: "toolu_1",
						name: "read_file",
						input: { path: "src/calc.ts" },
					},
					{
						type: "tool_use",
						id: "toolu_2",
						name: "read_file",
						input: { path: "src/calc.test.ts" },
					},
				],
				usage: {
					input_tokens: 100,
					cache_creation_input_tokens: 4100,
					cache_read_input_tokens: 0,
					output_tokens: 45,
				},
			},
			{
				id: "msg_anth_2",
				type: "message",
				role: "assistant",
				model: "claude-haiku-5-5",
				stop_reason: "end_turn",
				content: [
					{
						type: "thinking",
						thinking: "Found the subtraction bug",
						signature: "sig_anth_2",
					},
					{ type: "text", text: "Fixed." },
				],
				usage: {
					input_tokens: 120,
					cache_creation_input_tokens: 240,
					cache_read_input_tokens: 4200,
					output_tokens: 30,
				},
			},
			{
				id: "msg_anth_3",
				type: "message",
				role: "assistant",
				model: "claude-haiku-5-5",
				stop_reason: "end_turn",
				content: [{ type: "text", text: "Summary: OK." }],
				usage: {
					input_tokens: 40,
					cache_creation_input_tokens: 160,
					cache_read_input_tokens: 4560,
					output_tokens: 12,
				},
			},
		];
		const client = {
			messages: {
				stream: (body: Record<string, unknown>) => {
					const idx = requests.length;
					requests.push(structuredClone(body));
					return {
						async *[Symbol.asyncIterator]() {},
						finalMessage: async () => responses[idx],
					};
				},
			},
		};
		const chat = new ChatAnthropic({
			model: "claude-haiku-5-5",
			client: client as never,
		});

		const { turn1, turn2, turn3 } = await runThreeTurnScenario((messages) =>
			chat.ainvoke({ messages, tools: TOOLS }, { sessionKey: SESSION_KEY }),
		);

		expect(requests).toHaveLength(3);
		for (const req of requests) {
			expect(req.system).toBe(requests[0]?.system);
			expect(req.tools).toEqual(requests[0]?.tools);
			expect(req.cache_control).toEqual({ type: "ephemeral" });
		}
		assertExactArrayPrefix(
			requests[0]?.messages as unknown[],
			requests[1]?.messages as unknown[],
			"anthropic 5.5 turn1->turn2",
		);
		assertExactArrayPrefix(
			requests[1]?.messages as unknown[],
			requests[2]?.messages as unknown[],
			"anthropic 5.5 turn2->turn3(reloaded)",
		);
		// Signed thinking block from turn 1 must be coalesced into the assistant turn and kept after JSON reload.
		const turn2Messages = (requests[1]?.messages ?? []) as Array<{
			role: string;
			content: Array<Record<string, unknown>>;
		}>;
		const turn2Assistant = turn2Messages[1];
		expect(turn2Assistant?.role).toBe("assistant");
		expect(turn2Assistant?.content.map((b) => b.type)).toEqual([
			"thinking",
			"text",
			"tool_use",
			"tool_use",
		]);
		// Local SHA-256 fingerprint must never leak over wire.
		expect(turn2Assistant?.content[0]).not.toHaveProperty(
			"codelia_anthropic_prefix_sha256",
		);
		expect(turn1.usage?.input_cache_creation_tokens).toBe(4100);
		expect(turn2.usage?.input_cached_tokens).toBe(4200);
		expect(turn3.usage?.input_cached_tokens).toBe(4560);
	});

	test("anthropic legacy (claude-haiku-4-5): maintains stable prefix while documenting current non-5.5 replay baseline", async () => {
		const requests: Array<Record<string, unknown>> = [];
		const responses = [
			{
				id: "msg_anth45_1",
				type: "message",
				role: "assistant",
				model: "claude-haiku-4-5",
				stop_reason: "tool_use",
				content: [
					{
						type: "thinking",
						thinking: "Legacy thinking",
						signature: "sig_legacy_1",
					},
					{ type: "text", text: "Reading calc.ts." },
					{
						type: "tool_use",
						id: "toolu_legacy_1",
						name: "read_file",
						input: { path: "src/calc.ts" },
					},
					{
						type: "tool_use",
						id: "toolu_legacy_2",
						name: "read_file",
						input: { path: "src/calc.test.ts" },
					},
				],
				usage: {
					input_tokens: 100,
					cache_creation_input_tokens: 2100,
					cache_read_input_tokens: 0,
					output_tokens: 40,
				},
			},
			{
				id: "msg_anth45_2",
				type: "message",
				role: "assistant",
				model: "claude-haiku-4-5",
				stop_reason: "end_turn",
				content: [{ type: "text", text: "Fixed." }],
				usage: {
					input_tokens: 80,
					cache_creation_input_tokens: 120,
					cache_read_input_tokens: 2200,
					output_tokens: 20,
				},
			},
			{
				id: "msg_anth45_3",
				type: "message",
				role: "assistant",
				model: "claude-haiku-4-5",
				stop_reason: "end_turn",
				content: [{ type: "text", text: "Summary: OK." }],
				usage: {
					input_tokens: 30,
					cache_creation_input_tokens: 90,
					cache_read_input_tokens: 2400,
					output_tokens: 10,
				},
			},
		];
		const client = {
			messages: {
				stream: (body: Record<string, unknown>) => {
					const idx = requests.length;
					requests.push(structuredClone(body));
					return {
						async *[Symbol.asyncIterator]() {},
						finalMessage: async () => responses[idx],
					};
				},
			},
		};
		const chat = new ChatAnthropic({
			model: "claude-haiku-4-5",
			client: client as never,
		});

		await runThreeTurnScenario((messages) =>
			chat.ainvoke({ messages, tools: TOOLS }, { sessionKey: SESSION_KEY }),
		);

		assertExactArrayPrefix(
			requests[0]?.messages as unknown[],
			requests[1]?.messages as unknown[],
			"anthropic 4.5 turn1->turn2",
		);
		assertExactArrayPrefix(
			requests[1]?.messages as unknown[],
			requests[2]?.messages as unknown[],
			"anthropic 4.5 turn2->turn3(reloaded)",
		);
		// Audit baseline: non-5.5 currently omits thinking blocks and splits text/tool_use messages.
		const turn2Messages = requests[1]?.messages as Array<{
			role: string;
			content: Array<{ type: string }>;
		}>;
		const replayedThinkingCount = turn2Messages
			.flatMap((m) => m.content)
			.filter((b) => b.type === "thinking").length;
		expect(replayedThinkingCount).toBe(0);
	});

	test("google (gemini-4-hydrogen): preserves system_instruction, tools, signed thought, and verbatim steps across turns, reload, and provider-log", async () => {
		const dumpDir = await fs.mkdtemp(path.join(os.tmpdir(), "codelia-glog-"));
		tempDirs.push(dumpDir);
		setEnv("CODELIA_DEBUG", "provider-log");
		setEnv("CODELIA_DEBUG_DIR", dumpDir);

		const requests: Array<Record<string, unknown>> = [];
		const client = {
			interactions: {
				create: async (request: Record<string, unknown>) => {
					const idx = requests.length;
					requests.push(structuredClone(request));
					return (async function* () {
						if (idx === 0) {
							yield {
								event_type: "step.start",
								index: 0,
								step: {
									type: "thought",
									summary: [{ type: "text", text: "Check calc.ts" }],
									signature: "sig_google_1",
								},
							};
							yield { event_type: "step.stop", index: 0 };
							yield {
								event_type: "step.start",
								index: 1,
								step: {
									type: "function_call",
									id: "gcall_1",
									name: "read_file",
									arguments: { path: "src/calc.ts" },
								},
							};
							yield { event_type: "step.stop", index: 1 };
							yield {
								event_type: "step.start",
								index: 2,
								step: {
									type: "function_call",
									id: "gcall_2",
									name: "read_file",
									arguments: { path: "src/calc.test.ts" },
								},
							};
							yield { event_type: "step.stop", index: 2 };
							yield {
								event_type: "interaction.completed",
								interaction: {
									id: "inter_1",
									model: "gemini-4-hydrogen",
									status: "requires_action",
									usage: {
										total_input_tokens: 2100,
										total_cached_tokens: 0,
										total_output_tokens: 20,
										total_thought_tokens: 18,
										total_tokens: 2138,
									},
								},
							};
							return;
						}
						if (idx === 1) {
							yield {
								event_type: "step.start",
								index: 0,
								step: {
									type: "thought",
									summary: [{ type: "text", text: "Apply fix" }],
									signature: "sig_google_2",
								},
							};
							yield { event_type: "step.stop", index: 0 };
							yield {
								event_type: "step.start",
								index: 1,
								step: {
									type: "model_output",
									content: [{ type: "text", text: "Fixed." }],
								},
							};
							yield { event_type: "step.stop", index: 1 };
							yield {
								event_type: "interaction.completed",
								interaction: {
									id: "inter_2",
									model: "gemini-4-hydrogen",
									status: "completed",
									usage: {
										total_input_tokens: 2400,
										total_cached_tokens: 2048,
										total_output_tokens: 15,
										total_thought_tokens: 10,
										total_tokens: 2425,
									},
								},
							};
							return;
						}
						yield {
							event_type: "step.start",
							index: 0,
							step: {
								type: "model_output",
								content: [{ type: "text", text: "Summary: OK." }],
							},
						};
						yield { event_type: "step.stop", index: 0 };
						yield {
							event_type: "interaction.completed",
							interaction: {
								id: "inter_3",
								model: "gemini-4-hydrogen",
								status: "completed",
								usage: {
									total_input_tokens: 2550,
									total_cached_tokens: 2300,
									total_output_tokens: 10,
									total_thought_tokens: 0,
									total_tokens: 2560,
								},
							},
						};
					})();
				},
			},
		};
		const chat = new ChatGoogle({
			apiKey: "test-google-key",
			model: "gemini-4-hydrogen",
			thinkingLevel: "low",
			client: client as unknown as GoogleGenAI,
		});

		const { turn2, turn3 } = await runThreeTurnScenario((messages) =>
			chat.ainvoke({ messages, tools: TOOLS }),
		);

		expect(requests).toHaveLength(3);
		for (const req of requests) {
			expect(req.system_instruction).toBe(requests[0]?.system_instruction);
			expect(req.tools).toEqual(requests[0]?.tools);
			expect(req.store).toBe(false);
		}
		assertExactArrayPrefix(
			requests[0]?.input as unknown[],
			requests[1]?.input as unknown[],
			"google turn1->turn2",
		);
		assertExactArrayPrefix(
			requests[1]?.input as unknown[],
			requests[2]?.input as unknown[],
			"google turn2->turn3(reloaded)",
		);
		const turn3Steps = (requests[2]?.input ?? []) as Array<{
			type?: string;
			signature?: string;
		}>;
		expect(
			turn3Steps.some(
				(step) => step.type === "thought" && step.signature === "sig_google_1",
			),
		).toBe(true);
		expect(turn2.usage?.input_cached_tokens).toBe(2048);
		expect(turn3.usage?.input_cached_tokens).toBe(2300);

		// Verify provider-log dumps were written for all 3 turns.
		const dumpFiles = (await fs.readdir(dumpDir)).sort();
		expect(
			dumpFiles.filter(
				(f) => f.includes("_google_") && f.endsWith("_request.json"),
			),
		).toHaveLength(3);
		expect(
			dumpFiles.filter(
				(f) => f.includes("_google_") && f.endsWith("_response.json"),
			),
		).toHaveLength(3);
	});

	test("deepseek (deepseek-flash): preserves instructions, tools, plaintext reasoning replay, prefix across reload, and provider-log", async () => {
		const dumpDir = await fs.mkdtemp(path.join(os.tmpdir(), "codelia-dslog-"));
		tempDirs.push(dumpDir);
		setEnv("CODELIA_DEBUG", "provider-log");
		setEnv("CODELIA_DEBUG_DIR", dumpDir);

		const requests: Array<Record<string, unknown>> = [];
		const outputs = makeResponsesTurnOutputs("ds");
		const fetchImpl = buildMockFetch(async (_input, init) => {
			const idx = requests.length;
			requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			const res = buildResponsesResponse({
				id: `resp_ds_${idx + 1}`,
				model: "deepseek-flash",
				output: outputs[idx] ?? [],
				inputTokens: 1800 + idx * 250,
				cachedTokens: idx === 0 ? 0 : 1728 + (idx - 1) * 250,
				outputTokens: 40,
			});
			return new Response(
				sseJson([
					{
						type: "response.created",
						response: { ...res, status: "in_progress", output: [] },
					},
					{ type: "response.completed", response: res },
				]),
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		const chat = new ChatDeepSeek({
			apiKey: "test-deepseek-key",
			model: "deepseek-flash",
			reasoningEffort: "medium",
			fetch: fetchImpl,
		});

		const { turn2, turn3 } = await runThreeTurnScenario((messages) =>
			chat.ainvoke({ messages, tools: TOOLS }, { sessionKey: SESSION_KEY }),
		);

		expect(requests).toHaveLength(3);
		for (const req of requests) {
			expect(req.instructions).toBe(requests[0]?.instructions);
			expect(req.tools).toEqual(requests[0]?.tools);
		}
		assertExactArrayPrefix(
			requests[0]?.input as unknown[],
			requests[1]?.input as unknown[],
			"deepseek turn1->turn2",
		);
		assertExactArrayPrefix(
			requests[1]?.input as unknown[],
			requests[2]?.input as unknown[],
			"deepseek turn2->turn3(reloaded)",
		);
		const dsTurn2Input = (requests[1]?.input ?? []) as Array<{
			type?: string;
			id?: string;
		}>;
		expect(
			dsTurn2Input.some(
				(item) => item.type === "reasoning" && item.id === "rs_ds_1",
			),
		).toBe(true);
		expect(turn2.usage?.input_cached_tokens).toBe(1728);
		expect(turn3.usage?.input_cached_tokens).toBe(1978);

		const dumpFiles = (await fs.readdir(dumpDir)).sort();
		expect(
			dumpFiles.filter(
				(f) => f.includes("_deepseek_") && f.endsWith("_request.json"),
			),
		).toHaveLength(3);
		expect(
			dumpFiles.filter(
				(f) => f.includes("_deepseek_") && f.endsWith("_response.json"),
			),
		).toHaveLength(3);
	});

	test("moonshot (kimi-k3.1-pro): preserves tools, message prefix, and reasoning_content replay across turns and reload", async () => {
		const requests: Array<Record<string, unknown>> = [];
		const fetchImpl = buildMockFetch(async (_input, init) => {
			const idx = requests.length;
			requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			if (idx === 0) {
				return new Response(
					sseJson(
						[
							{
								id: "cmpl_ms_1",
								model: "kimi-k3.1-pro",
								choices: [{ delta: { reasoning_content: "Check calc.ts" } }],
							},
							{
								id: "cmpl_ms_1",
								model: "kimi-k3.1-pro",
								choices: [
									{
										delta: {
											tool_calls: [
												{
													index: 0,
													id: "call_ms_1",
													type: "function",
													function: {
														name: "read_file",
														arguments: '{"path":"src/calc.ts"}',
													},
												},
												{
													index: 1,
													id: "call_ms_2",
													type: "function",
													function: {
														name: "read_file",
														arguments: '{"path":"src/calc.test.ts"}',
													},
												},
											],
										},
										finish_reason: "tool_calls",
									},
								],
								usage: {
									prompt_tokens: 1900,
									completion_tokens: 40,
									total_tokens: 1940,
									cached_tokens: 0,
								},
							},
						],
						true,
					),
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			return new Response(
				sseJson(
					[
						{
							id: `cmpl_ms_${idx + 1}`,
							model: "kimi-k3.1-pro",
							choices: [
								{
									delta: {
										reasoning_content: idx === 1 ? "Bug fixed" : "",
										content: idx === 1 ? "Fixed." : "Summary: OK.",
									},
									finish_reason: "stop",
								},
							],
							usage: {
								prompt_tokens: 1900 + idx * 200,
								completion_tokens: 20,
								total_tokens: 1920 + idx * 200,
								cached_tokens: 1800 + (idx - 1) * 200,
							},
						},
					],
					true,
				),
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		const chat = new ChatMoonshot({
			apiKey: "test-moonshot-key",
			model: "kimi-k3.1-pro",
			baseURL: "https://example.test/v1/",
			fetch: fetchImpl,
			reasoningLevelRequested: "low",
		});

		const { turn2, turn3 } = await runThreeTurnScenario((messages) =>
			chat.ainvoke({ messages, tools: TOOLS }),
		);

		expect(requests).toHaveLength(3);
		for (const req of requests) {
			expect(req.tools).toEqual(requests[0]?.tools);
		}
		assertExactArrayPrefix(
			requests[0]?.messages as unknown[],
			requests[1]?.messages as unknown[],
			"moonshot turn1->turn2",
		);
		assertExactArrayPrefix(
			requests[1]?.messages as unknown[],
			requests[2]?.messages as unknown[],
			"moonshot turn2->turn3(reloaded)",
		);
		const moonshotTurn2Messages = (requests[1]?.messages ?? []) as Array<{
			role: string;
			reasoning_content?: string;
		}>;
		const replayedAssistant = moonshotTurn2Messages[2];
		expect(replayedAssistant?.role).toBe("assistant");
		expect(replayedAssistant?.reasoning_content).toBe("Check calc.ts");
		expect(turn2.usage?.input_cached_tokens).toBe(1800);
		expect(turn3.usage?.input_cached_tokens).toBe(2000);
	});

	test("zai (glm-5.3): maintains stable prefix and documents current reasoning drop baseline", async () => {
		const requests: Array<Record<string, unknown>> = [];
		const fetchImpl = buildMockFetch(async (_input, init) => {
			const idx = requests.length;
			requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			if (idx === 0) {
				return new Response(
					sseJson(
						[
							{
								id: "cmpl_zai_1",
								model: "glm-5.3",
								choices: [{ delta: { reasoning_content: "Check calc.ts" } }],
							},
							{
								id: "cmpl_zai_1",
								model: "glm-5.3",
								choices: [
									{
										delta: {
											tool_calls: [
												{
													index: 0,
													id: "call_zai_1",
													type: "function",
													function: {
														name: "read_file",
														arguments: '{"path":"src/calc.ts"}',
													},
												},
												{
													index: 1,
													id: "call_zai_2",
													type: "function",
													function: {
														name: "read_file",
														arguments: '{"path":"src/calc.test.ts"}',
													},
												},
											],
										},
										finish_reason: "tool_calls",
									},
								],
								usage: {
									prompt_tokens: 1850,
									completion_tokens: 35,
									total_tokens: 1885,
									prompt_tokens_details: { cached_tokens: 0 },
								},
							},
						],
						true,
					),
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			return new Response(
				sseJson(
					[
						{
							id: `cmpl_zai_${idx + 1}`,
							model: "glm-5.3",
							choices: [
								{
									delta: {
										content: idx === 1 ? "Fixed." : "Summary: OK.",
									},
									finish_reason: "stop",
								},
							],
							usage: {
								prompt_tokens: 1850 + idx * 180,
								completion_tokens: 18,
								total_tokens: 1868 + idx * 180,
								prompt_tokens_details: {
									cached_tokens: 1700 + (idx - 1) * 180,
								},
							},
						},
					],
					true,
				),
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		const chat = new ChatZai({
			apiKey: "test-zai-key",
			model: "glm-5.3",
			baseURL: "https://example.test/v4/",
			fetch: fetchImpl,
			reasoningLevelRequested: "low",
		});

		const { turn2, turn3 } = await runThreeTurnScenario((messages) =>
			chat.ainvoke({ messages, tools: TOOLS }, { sessionKey: SESSION_KEY }),
		);

		expect(requests).toHaveLength(3);
		for (const req of requests) {
			expect(req.tools).toEqual(requests[0]?.tools);
		}
		assertExactArrayPrefix(
			requests[0]?.messages as unknown[],
			requests[1]?.messages as unknown[],
			"zai turn1->turn2",
		);
		assertExactArrayPrefix(
			requests[1]?.messages as unknown[],
			requests[2]?.messages as unknown[],
			"zai turn2->turn3(reloaded)",
		);
		// Audit baseline: Z.ai serializer currently drops reasoning_content on replay.
		const zaiTurn2Messages = (requests[1]?.messages ?? []) as Array<{
			role: string;
			reasoning_content?: string;
		}>;
		const replayedAssistant = zaiTurn2Messages[2];
		expect(replayedAssistant?.reasoning_content).toBeUndefined();
		expect(turn2.usage?.input_cached_tokens).toBe(1700);
		expect(turn3.usage?.input_cached_tokens).toBe(1880);
	});

	test("xai (grok-4.7): preserves instructions, tools, prompt_cache_key, and encrypted reasoning across turns and reload", async () => {
		const requests: Array<Record<string, unknown>> = [];
		const outputs = makeResponsesTurnOutputs("xai");
		const client = {
			responses: {
				stream: (body: Record<string, unknown>) => {
					const idx = requests.length;
					requests.push(structuredClone(body));
					return buildResponsesSdkStream(
						buildResponsesResponse({
							id: `resp_xai_${idx + 1}`,
							model: "grok-4.7",
							output: outputs[idx] ?? [],
							inputTokens: 2050 + idx * 260,
							cachedTokens: idx === 0 ? 0 : 1950 + (idx - 1) * 260,
							outputTokens: 45,
						}),
					);
				},
			},
		};
		const chat = new ChatXai({
			model: "grok-4.7",
			reasoningEffort: "low",
			client: client as never,
		});

		const { turn2, turn3 } = await runThreeTurnScenario((messages) =>
			chat.ainvoke({ messages, tools: TOOLS }, { sessionKey: SESSION_KEY }),
		);

		expect(requests).toHaveLength(3);
		for (const req of requests) {
			expect(req.instructions).toBe(requests[0]?.instructions);
			expect(req.tools).toEqual(requests[0]?.tools);
			expect(req.prompt_cache_key).toBe(SESSION_KEY);
		}
		assertExactArrayPrefix(
			requests[0]?.input as unknown[],
			requests[1]?.input as unknown[],
			"xai turn1->turn2",
		);
		assertExactArrayPrefix(
			requests[1]?.input as unknown[],
			requests[2]?.input as unknown[],
			"xai turn2->turn3(reloaded)",
		);
		const xaiTurn2Input = (requests[1]?.input ?? []) as Array<{
			type?: string;
			id?: string;
		}>;
		expect(
			xaiTurn2Input.some(
				(item) => item.type === "reasoning" && item.id === "rs_xai_1",
			),
		).toBe(true);
		expect(turn2.usage?.input_cached_tokens).toBe(1950);
		expect(turn3.usage?.input_cached_tokens).toBe(2210);
	});

	test("openrouter (openai/gpt-6-luna): preserves instructions, tools, prompt_cache_key, session_id header, and documents reasoning drop baseline", async () => {
		const requests: Array<{
			body: Record<string, unknown>;
			headers?: Record<string, string>;
		}> = [];
		const outputs = makeResponsesTurnOutputs("or");
		const client = {
			responses: {
				stream: (
					body: Record<string, unknown>,
					options?: { headers?: Record<string, string> },
				) => {
					const idx = requests.length;
					requests.push({
						body: structuredClone(body),
						headers: options?.headers,
					});
					return buildResponsesSdkStream(
						buildResponsesResponse({
							id: `resp_or_${idx + 1}`,
							model: "openai/gpt-6-luna",
							output: outputs[idx] ?? [],
							inputTokens: 2000 + idx * 240,
							cachedTokens: idx === 0 ? 0 : 1880 + (idx - 1) * 240,
							outputTokens: 40,
						}),
					);
				},
			},
		};
		const chat = new ChatOpenRouter({
			model: "openai/gpt-6-luna",
			reasoningEffort: "low",
			client: client as never,
		});

		const { turn2, turn3 } = await runThreeTurnScenario((messages) =>
			chat.ainvoke({ messages, tools: TOOLS }, { sessionKey: SESSION_KEY }),
		);

		expect(requests).toHaveLength(3);
		for (const req of requests) {
			expect(req.body.instructions).toBe(requests[0]?.body.instructions);
			expect(req.body.tools).toEqual(requests[0]?.body.tools);
			expect(req.body.prompt_cache_key).toBe(SESSION_KEY);
			expect(req.headers?.session_id).toBe(SESSION_KEY);
		}
		assertExactArrayPrefix(
			requests[0]?.body.input as unknown[],
			requests[1]?.body.input as unknown[],
			"openrouter turn1->turn2",
		);
		assertExactArrayPrefix(
			requests[1]?.body.input as unknown[],
			requests[2]?.body.input as unknown[],
			"openrouter turn2->turn3(reloaded)",
		);
		// Audit baseline: OpenRouter serializer currently skips reasoning items on replay.
		const orTurn2Input = (requests[1]?.body.input ?? []) as Array<{
			type?: string;
		}>;
		expect(orTurn2Input.some((item) => item.type === "reasoning")).toBe(false);
		expect(turn2.usage?.input_cached_tokens).toBe(1880);
		expect(turn3.usage?.input_cached_tokens).toBe(2120);
	});

	test("deferred MCP discovery (static tool_search + mcp_call): preserves OpenAI and Anthropic bound-thinking prefixes across schema lookup, execution, and list_changed reminder", async () => {
		const deferredTools: ToolDefinition[] = [
			...TOOLS,
			{
				type: "function",
				name: "tool_search",
				description: "Search deferred MCP tools and return JSON input schemas.",
				parameters: {
					type: "object",
					properties: {
						query: { type: "string" },
						server: { type: "string" },
					},
				},
			},
			{
				type: "function",
				name: "mcp_call",
				description: "Execute a deferred MCP tool by server and tool name.",
				parameters: {
					type: "object",
					properties: {
						server: { type: "string" },
						tool: { type: "string" },
						arguments: { type: "object" },
					},
					required: ["server", "tool"],
				},
			},
		];
		const deferredSystem = `${SYSTEM_PROMPT}\n\n<mcp_context>\n<mcp_catalog scope="initial" truncated="false">\n  <server id="github" transport="http" state="ready" loading="deferred" tools="50" />\n</mcp_catalog>\n</mcp_context>`;

		// Verify Anthropic bound-thinking (claude-haiku-5-5): tools[] stays invariant so
		// startPrefix({ system, tools }) SHA-256 continues matching across tool_search -> mcp_call -> list_changed.
		const anthRequests: Array<Record<string, unknown>> = [];
		const anthResponses = [
			{
				id: "msg_def_1",
				type: "message",
				role: "assistant",
				model: "claude-haiku-5-5",
				stop_reason: "tool_use",
				content: [
					{
						type: "thinking",
						thinking: "Search for github issue creation schema first.",
						signature: "sig_def_1",
					},
					{
						type: "tool_use",
						id: "toolu_def_1",
						name: "tool_search",
						input: { server: "github", query: "create issue" },
					},
				],
				usage: {
					input_tokens: 120,
					cache_creation_input_tokens: 2400,
					cache_read_input_tokens: 0,
					output_tokens: 35,
				},
			},
			{
				id: "msg_def_2",
				type: "message",
				role: "assistant",
				model: "claude-haiku-5-5",
				stop_reason: "tool_use",
				content: [
					{
						type: "thinking",
						thinking: "Schema loaded in tool_result; call mcp_call now.",
						signature: "sig_def_2",
					},
					{
						type: "tool_use",
						id: "toolu_def_2",
						name: "mcp_call",
						input: {
							server: "github",
							tool: "create_issue",
							arguments: { title: "Bug" },
						},
					},
				],
				usage: {
					input_tokens: 90,
					cache_creation_input_tokens: 180,
					cache_read_input_tokens: 2520,
					output_tokens: 40,
				},
			},
			{
				id: "msg_def_3",
				type: "message",
				role: "assistant",
				model: "claude-haiku-5-5",
				stop_reason: "end_turn",
				content: [{ type: "text", text: "Created issue #42." }],
				usage: {
					input_tokens: 60,
					cache_creation_input_tokens: 110,
					cache_read_input_tokens: 2790,
					output_tokens: 18,
				},
			},
		];
		const anthChat = new ChatAnthropic({
			model: "claude-haiku-5-5",
			client: {
				messages: {
					stream: (body: Record<string, unknown>) => {
						const idx = anthRequests.length;
						anthRequests.push(structuredClone(body));
						return {
							async *[Symbol.asyncIterator]() {},
							finalMessage: async () => anthResponses[idx],
						};
					},
				},
			} as never,
		});

		const history: BaseMessage[] = [
			{ role: "system", content: deferredSystem },
			{ role: "user", content: "Create a GitHub issue titled Bug." },
		];
		const t1 = await anthChat.ainvoke(
			{ messages: history, tools: deferredTools },
			{ sessionKey: SESSION_KEY },
		);
		history.push(...t1.messages, {
			role: "tool",
			tool_call_id: "toolu_def_1",
			tool_name: "tool_search",
			content: JSON.stringify({
				results: [
					{
						server: "github",
						tool: "create_issue",
						input_schema: {
							type: "object",
							properties: { title: { type: "string" } },
							required: ["title"],
						},
					},
				],
			}),
		});
		const t2 = await anthChat.ainvoke(
			{ messages: history, tools: deferredTools },
			{ sessionKey: SESSION_KEY },
		);
		history.push(...t2.messages, {
			role: "tool",
			tool_call_id: "toolu_def_2",
			tool_name: "mcp_call",
			content: '{"number":42}',
		});
		const resumed = reloadDurableHistory(history);
		resumed.push({
			role: "user",
			content:
				'<system-reminder type="mcp.tools.changed">MCP server github updated tools (+1).</system-reminder>',
		});
		await anthChat.ainvoke(
			{ messages: resumed, tools: deferredTools },
			{ sessionKey: SESSION_KEY },
		);

		expect(anthRequests).toHaveLength(3);
		for (const req of anthRequests) {
			expect(req.system).toBe(anthRequests[0]?.system);
			expect(req.tools).toEqual(anthRequests[0]?.tools);
		}
		assertExactArrayPrefix(
			anthRequests[0]?.messages as unknown[],
			anthRequests[1]?.messages as unknown[],
			"anthropic deferred turn1->turn2",
		);
		assertExactArrayPrefix(
			anthRequests[1]?.messages as unknown[],
			anthRequests[2]?.messages as unknown[],
			"anthropic deferred turn2->turn3(reloaded+list_changed)",
		);
		const anthTurn3Messages = anthRequests[2]?.messages as Array<{
			role: string;
			content: Array<{ type: string; signature?: string }>;
		}>;
		const preservedSignatures = anthTurn3Messages
			.flatMap((m) => m.content)
			.filter((b) => b.type === "thinking")
			.map((b) => b.signature);
		expect(preservedSignatures).toEqual(["sig_def_1", "sig_def_2"]);
	});
});
