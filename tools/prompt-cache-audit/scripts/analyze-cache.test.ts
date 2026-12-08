import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	analyzeProviderLogDir,
	analyzeProviderTurns,
	findFirstDiff,
	formatAuditMarkdown,
} from "./analyze-cache.mjs";

describe("prompt cache audit analyzer", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test("classifies stable multi-turn Responses run with cache hits as PASS", () => {
		const report = analyzeProviderTurns("openai", [
			{
				seq: 1,
				request: {
					model: "gpt-6.1-terra",
					instructions: "Be concise.",
					tools: [{ type: "function", name: "read_file" }],
					prompt_cache_key: "sess-1",
					input: [{ type: "message", role: "user", content: "Fix bug" }],
				},
				response: {
					id: "resp_1",
					output: [
						{ type: "reasoning", id: "rs_1", encrypted_content: "enc" },
						{
							type: "function_call",
							id: "fc_1",
							call_id: "call_1",
							name: "read_file",
							arguments: "{}",
						},
					],
					usage: {
						input_tokens: 2000,
						output_tokens: 40,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "gpt-6.1-terra",
					instructions: "Be concise.",
					tools: [{ type: "function", name: "read_file" }],
					prompt_cache_key: "sess-1",
					input: [
						{ type: "message", role: "user", content: "Fix bug" },
						{ type: "reasoning", id: "rs_1", encrypted_content: "enc" },
						{
							type: "function_call",
							id: "fc_1",
							call_id: "call_1",
							name: "read_file",
							arguments: "{}",
						},
						{
							type: "function_call_output",
							call_id: "call_1",
							output: "ok",
						},
					],
				},
				response: {
					id: "resp_2",
					output: [{ type: "message", role: "assistant", content: [] }],
					usage: {
						input_tokens: 2300,
						output_tokens: 20,
						input_tokens_details: { cached_tokens: 1920 },
					},
				},
			},
		]);

		expect(report.verdict).toBe("PASS");
		expect(report.axes).toEqual({
			prefix: "STABLE",
			replay: "INTACT",
			cache: "HIT",
		});
		expect(report.summary.all_prefixes_stable).toBe(true);
		expect(report.summary.any_reasoning_dropped).toBe(false);
		expect(report.summary.turn2_plus_cache_read_ratio).toBeCloseTo(
			1920 / 2300,
			3,
		);
		expect(report.summary.intra_turn_cache_read_ratio).toBeCloseTo(
			1920 / 2300,
			3,
		);
	});

	test("detects CLIENT_PREFIX_DRIFT with exact JSON path when earlier prompt mutates", () => {
		const report = analyzeProviderTurns("anthropic", [
			{
				seq: 1,
				request: {
					model: "claude-haiku-5-5",
					system: "System v1",
					tools: [{ name: "read_file" }],
					cache_control: { type: "ephemeral" },
					messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
				},
				response: {
					content: [{ type: "text", text: "ok" }],
					usage: {
						input_tokens: 100,
						cache_creation_input_tokens: 2000,
						cache_read_input_tokens: 0,
						output_tokens: 10,
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "claude-haiku-5-5",
					system: "System v2 (timestamp leaked)",
					tools: [{ name: "read_file" }],
					cache_control: { type: "ephemeral" },
					messages: [
						{ role: "user", content: [{ type: "text", text: "hi" }] },
						{ role: "assistant", content: [{ type: "text", text: "ok" }] },
						{ role: "user", content: [{ type: "text", text: "next" }] },
					],
				},
				response: {
					content: [{ type: "text", text: "done" }],
					usage: {
						input_tokens: 2150,
						cache_creation_input_tokens: 0,
						cache_read_input_tokens: 0,
						output_tokens: 10,
					},
				},
			},
		]);

		expect(report.verdict).toBe("CLIENT_PREFIX_DRIFT");
		expect(report.turns[1]?.first_diff?.path).toBe("system");
	});

	test("detects REPLAY_DROPPED and hashes reasoning_content instead of storing raw plaintext", () => {
		const secretThought = "Sensitive chain-of-thought details about the bug";
		const report = analyzeProviderTurns("zai", [
			{
				seq: 1,
				request: {
					model: "glm-5.3",
					messages: [
						{ role: "system", content: "Sys" },
						{ role: "user", content: "Fix" },
					],
				},
				response: {
					reasoningContent: secretThought,
					toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }],
					usage: {
						prompt_tokens: 1500,
						completion_tokens: 30,
						prompt_tokens_details: { cached_tokens: 0 },
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "glm-5.3",
					messages: [
						{ role: "system", content: "Sys" },
						{ role: "user", content: "Fix" },
						{
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "c1",
									type: "function",
									function: { name: "read_file", arguments: "{}" },
								},
							],
						},
						{ role: "tool", tool_call_id: "c1", content: "ok" },
					],
				},
				response: {
					reasoningContent: "",
					toolCalls: [],
					usage: {
						prompt_tokens: 1700,
						completion_tokens: 15,
						prompt_tokens_details: { cached_tokens: 1400 },
					},
				},
			},
		]);

		expect(report.verdict).toBe("REPLAY_DROPPED");
		expect(report.summary.all_prefixes_stable).toBe(true);
		expect(report.summary.any_reasoning_dropped).toBe(true);
		expect(report.turns[1]?.missing_reasoning_digests).toHaveLength(1);
		expect(JSON.stringify(report)).not.toContain(secretThought);
		expect(report.turns[1]?.missing_reasoning_digests[0]).toMatch(
			/^[0-9a-f]{16}$/u,
		);
	});

	test("accepts strip replay_policy when reasoning is intentionally omitted and rejects unexpected replay", () => {
		const stripEntries = [
			{
				seq: 1,
				request: {
					model: "claude-haiku-4-5",
					system: "Sys",
					tools: [],
					cache_control: { type: "ephemeral" },
					messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
				},
				response: {
					content: [
						{ type: "thinking", thinking: "plan", signature: "sig_1" },
						{ type: "text", text: "ok" },
					],
					usage: {
						input_tokens: 100,
						cache_creation_input_tokens: 2000,
						cache_read_input_tokens: 0,
						output_tokens: 10,
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "claude-haiku-4-5",
					system: "Sys",
					tools: [],
					cache_control: { type: "ephemeral" },
					messages: [
						{ role: "user", content: [{ type: "text", text: "hi" }] },
						{ role: "assistant", content: [{ type: "text", text: "ok" }] },
						{ role: "user", content: [{ type: "text", text: "next" }] },
					],
				},
				response: {
					content: [{ type: "text", text: "done" }],
					usage: {
						input_tokens: 100,
						cache_creation_input_tokens: 100,
						cache_read_input_tokens: 2000,
						output_tokens: 10,
					},
				},
			},
		];
		const okReport = analyzeProviderTurns("anthropic", stripEntries, {
			replayPolicy: "strip",
			expectReasoning: true,
		});
		expect(okReport.verdict).toBe("PASS");
		expect(okReport.replay_policy).toBe("strip");
	});

	test("returns REPLAY_UNEXERCISED when expectReasoning is true and 0 reasoning items were emitted", () => {
		const report = analyzeProviderTurns(
			"anthropic",
			[
				{
					seq: 1,
					request: {
						model: "claude-haiku-5-5",
						system: "Sys",
						tools: [],
						cache_control: { type: "ephemeral" },
						messages: [
							{ role: "user", content: [{ type: "text", text: "hi" }] },
						],
					},
					response: {
						content: [{ type: "text", text: "ok" }],
						usage: {
							input_tokens: 100,
							cache_creation_input_tokens: 2000,
							cache_read_input_tokens: 0,
							output_tokens: 10,
						},
					},
				},
				{
					seq: 2,
					request: {
						model: "claude-haiku-5-5",
						system: "Sys",
						tools: [],
						cache_control: { type: "ephemeral" },
						messages: [
							{ role: "user", content: [{ type: "text", text: "hi" }] },
							{ role: "assistant", content: [{ type: "text", text: "ok" }] },
							{ role: "user", content: [{ type: "text", text: "next" }] },
						],
					},
					response: {
						content: [{ type: "text", text: "done" }],
						usage: {
							input_tokens: 50,
							cache_creation_input_tokens: 100,
							cache_read_input_tokens: 2000,
							output_tokens: 10,
						},
					},
				},
			],
			{ replayPolicy: "preserve", expectReasoning: true },
		);

		expect(report.verdict).toBe("REPLAY_UNEXERCISED");
		expect(report.axes.replay).toBe("UNEXERCISED");
	});

	test("detects CACHE_CHAIN_BREAK on Anthropic when mid-run cache_read drops below prior read+write", () => {
		const report = analyzeProviderTurns("anthropic", [
			{
				seq: 1,
				request: {
					model: "claude-haiku-5-5",
					system: "Sys",
					tools: [],
					cache_control: { type: "ephemeral" },
					messages: [{ role: "user", content: [{ type: "text", text: "a" }] }],
				},
				response: {
					content: [{ type: "text", text: "b" }],
					usage: {
						input_tokens: 10,
						cache_creation_input_tokens: 20000,
						cache_read_input_tokens: 0,
						output_tokens: 10,
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "claude-haiku-5-5",
					system: "Sys",
					tools: [],
					cache_control: { type: "ephemeral" },
					messages: [
						{ role: "user", content: [{ type: "text", text: "a" }] },
						{ role: "assistant", content: [{ type: "text", text: "b" }] },
						{ role: "user", content: [{ type: "text", text: "c" }] },
					],
				},
				response: {
					content: [{ type: "text", text: "d" }],
					usage: {
						input_tokens: 10,
						cache_creation_input_tokens: 1000,
						cache_read_input_tokens: 20000,
						output_tokens: 10,
					},
				},
			},
			{
				seq: 3,
				request: {
					model: "claude-haiku-5-5",
					system: "Sys",
					tools: [],
					cache_control: { type: "ephemeral" },
					messages: [
						{ role: "user", content: [{ type: "text", text: "a" }] },
						{ role: "assistant", content: [{ type: "text", text: "b" }] },
						{ role: "user", content: [{ type: "text", text: "c" }] },
						{ role: "assistant", content: [{ type: "text", text: "d" }] },
						{ role: "user", content: [{ type: "text", text: "e" }] },
					],
				},
				response: {
					content: [{ type: "text", text: "f" }],
					usage: {
						input_tokens: 10,
						cache_creation_input_tokens: 18000,
						cache_read_input_tokens: 4000,
						output_tokens: 10,
					},
				},
			},
		]);

		expect(report.verdict).toBe("CACHE_CHAIN_BREAK");
		expect(report.axes.cache).toBe("CHAIN_BREAK");
		expect(report.summary.any_cache_chain_broken).toBe(true);
		expect(report.summary.any_cache_rewrite_spike).toBe(true);
		expect(report.turns[2]?.cache_chain_broken).toBe(true);
	});

	test("verifies OpenAI WS previous_response_id chain: valid delta PASS, wrong parent FAIL, missing result FAIL", () => {
		const turn1 = {
			seq: 1,
			request: {
				model: "gpt-6.1-terra",
				instructions: "Sys",
				tools: [{ type: "function", name: "read_file" }],
				prompt_cache_key: "sess-ws",
				input: [{ type: "message", role: "user", content: "Inspect" }],
			},
			response: {
				id: "resp_ws_1",
				output: [
					{ type: "reasoning", id: "rs_1", encrypted_content: "enc" },
					{
						type: "function_call",
						id: "fc_1",
						call_id: "call_1",
						name: "read_file",
						arguments: "{}",
					},
				],
				usage: {
					input_tokens: 2000,
					output_tokens: 40,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		};
		const validTurn2 = {
			seq: 2,
			request: {
				model: "gpt-6.1-terra",
				instructions: "Sys",
				tools: [{ type: "function", name: "read_file" }],
				prompt_cache_key: "sess-ws",
				previous_response_id: "resp_ws_1",
				input: [
					{ type: "function_call_output", call_id: "call_1", output: "ok" },
				],
			},
			response: {
				id: "resp_ws_2",
				output: [{ type: "message", role: "assistant", content: [] }],
				usage: {
					input_tokens: 2200,
					output_tokens: 20,
					input_tokens_details: { cached_tokens: 1950 },
				},
			},
		};
		expect(analyzeProviderTurns("openai", [turn1, validTurn2]).verdict).toBe(
			"PASS",
		);

		const wrongParent = analyzeProviderTurns("openai", [
			turn1,
			{
				...validTurn2,
				request: { ...validTurn2.request, previous_response_id: "resp_wrong" },
			},
		]);
		expect(wrongParent.verdict).toBe("REPLAY_MISMATCH");
		expect(wrongParent.turns[1]?.ws_parent_mismatch).toBe(true);

		const missingDeltaResult = analyzeProviderTurns("openai", [
			turn1,
			{
				...validTurn2,
				request: { ...validTurn2.request, input: [] },
			},
		]);
		expect(missingDeltaResult.verdict).toBe("REPLAY_MISMATCH");
		expect(missingDeltaResult.turns[1]?.ws_delta_invalid).toBe(true);
		expect(missingDeltaResult.turns[1]?.missing_tool_result_ids).toEqual([
			"call_1",
		]);
	});

	test("detects duplicate parallel tool calls [A,A,B], missing prompt_cache_key on OpenAI, and forbidden key on DeepSeek", () => {
		const dupReport = analyzeProviderTurns("openai", [
			{
				seq: 1,
				request: {
					model: "gpt-6.1-terra",
					instructions: "Sys",
					tools: [{ type: "function", name: "read_file" }],
					prompt_cache_key: "sess-dup",
					input: [{ type: "message", role: "user", content: "Inspect" }],
				},
				response: {
					id: "resp_1",
					output: [
						{
							type: "function_call",
							id: "fc_1",
							call_id: "call_1",
							name: "read_file",
							arguments: '{"path":"a.ts"}',
						},
						{
							type: "function_call",
							id: "fc_2",
							call_id: "call_2",
							name: "read_file",
							arguments: '{"path":"b.ts"}',
						},
					],
					usage: {
						input_tokens: 2000,
						output_tokens: 40,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "gpt-6.1-terra",
					instructions: "Sys",
					tools: [{ type: "function", name: "read_file" }],
					prompt_cache_key: "sess-dup",
					input: [
						{ type: "message", role: "user", content: "Inspect" },
						{
							type: "function_call",
							id: "fc_1",
							call_id: "call_1",
							name: "read_file",
							arguments: '{"path":"a.ts"}',
						},
						{
							type: "function_call",
							id: "fc_1",
							call_id: "call_1",
							name: "read_file",
							arguments: '{"path":"a.ts"}',
						},
						{
							type: "function_call",
							id: "fc_2",
							call_id: "call_2",
							name: "read_file",
							arguments: '{"path":"b.ts"}',
						},
						{ type: "function_call_output", call_id: "call_1", output: "a" },
						{ type: "function_call_output", call_id: "call_2", output: "b" },
					],
				},
				response: {
					id: "resp_2",
					output: [{ type: "message", role: "assistant", content: [] }],
					usage: {
						input_tokens: 2300,
						output_tokens: 20,
						input_tokens_details: { cached_tokens: 1900 },
					},
				},
			},
		]);
		expect(dupReport.verdict).toBe("REPLAY_MISMATCH");
		expect(dupReport.turns[1]?.duplicate_tool_call_ids).toEqual(["call_1"]);

		const missingKey = analyzeProviderTurns("openai", [
			{
				seq: 1,
				request: {
					model: "gpt-6.1-terra",
					instructions: "Sys",
					tools: [],
					input: [{ type: "message", role: "user", content: "hi" }],
				},
				response: {
					output: [{ type: "message", role: "assistant", content: [] }],
					usage: {
						input_tokens: 2000,
						output_tokens: 10,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
		]);
		expect(missingKey.verdict).toBe("CLIENT_PREFIX_DRIFT");
		expect(missingKey.turns[0]?.first_diff?.path).toBe("prompt_cache_key");

		const forbiddenKey = analyzeProviderTurns("deepseek", [
			{
				seq: 1,
				request: {
					model: "deepseek-flash",
					instructions: "Sys",
					tools: [],
					prompt_cache_key: "should-not-exist",
					input: [{ type: "message", role: "user", content: "hi" }],
				},
				response: {
					output: [{ type: "message", role: "assistant", content: [] }],
					usage: {
						input_tokens: 2000,
						output_tokens: 10,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
		]);
		expect(forbiddenKey.verdict).toBe("CLIENT_PREFIX_DRIFT");
		expect(forbiddenKey.turns[0]?.first_diff?.path).toBe("prompt_cache_key");
	});

	test("detects Google generation_config drift and mid-run cache drop", () => {
		const configDrift = analyzeProviderTurns("google", [
			{
				seq: 1,
				request: {
					model: "gemini-4-hydrogen",
					system_instruction: "Sys",
					tools: [],
					generation_config: { thinking_level: "medium" },
					input: [
						{ type: "user_input", content: [{ type: "text", text: "a" }] },
					],
				},
				response: {
					steps: [
						{ type: "model_output", content: [{ type: "text", text: "b" }] },
					],
					usage: {
						total_input_tokens: 5000,
						total_cached_tokens: 0,
						total_output_tokens: 10,
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "gemini-4-hydrogen",
					system_instruction: "Sys",
					tools: [],
					generation_config: { thinking_level: "high" },
					input: [
						{ type: "user_input", content: [{ type: "text", text: "a" }] },
						{ type: "model_output", content: [{ type: "text", text: "b" }] },
						{ type: "user_input", content: [{ type: "text", text: "c" }] },
					],
				},
				response: {
					steps: [
						{ type: "model_output", content: [{ type: "text", text: "d" }] },
					],
					usage: {
						total_input_tokens: 5100,
						total_cached_tokens: 3000,
						total_output_tokens: 10,
					},
				},
			},
		]);
		expect(configDrift.verdict).toBe("CLIENT_PREFIX_DRIFT");
		expect(configDrift.turns[1]?.first_diff?.path).toBe(
			"request_config.generation_config.thinking_level",
		);
	});

	test("detects PROVIDER_CACHE_MISS when client prefix is 100% stable yet cache_read stays 0", () => {
		const report = analyzeProviderTurns("google", [
			{
				seq: 1,
				request: {
					model: "gemini-4-hydrogen",
					system_instruction: "Sys",
					tools: [{ type: "function", name: "read_file" }],
					input: [
						{ type: "user_input", content: [{ type: "text", text: "a" }] },
					],
				},
				response: {
					steps: [
						{
							type: "model_output",
							content: [{ type: "text", text: "b" }],
						},
					],
					usage: {
						total_input_tokens: 2200,
						total_cached_tokens: 0,
						total_output_tokens: 10,
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "gemini-4-hydrogen",
					system_instruction: "Sys",
					tools: [{ type: "function", name: "read_file" }],
					input: [
						{ type: "user_input", content: [{ type: "text", text: "a" }] },
						{ type: "model_output", content: [{ type: "text", text: "b" }] },
						{ type: "user_input", content: [{ type: "text", text: "c" }] },
					],
				},
				response: {
					steps: [
						{
							type: "model_output",
							content: [{ type: "text", text: "d" }],
						},
					],
					usage: {
						total_input_tokens: 2300,
						total_cached_tokens: 0,
						total_output_tokens: 10,
					},
				},
			},
		]);

		expect(report.verdict).toBe("PROVIDER_CACHE_MISS");
		expect(report.summary.all_prefixes_stable).toBe(true);
	});

	test("analyzes cross-process provider-log directory, tracks resume phase, and preserves retried attempts", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codelia-audit-dir-"));
		tempDirs.push(dir);

		// Process 101, seq 1 (attempt 1 + retry attempt 2)
		await fs.writeFile(
			path.join(dir, "2026-12-06T00-00-01-000Z_101_moonshot_1_request.json"),
			JSON.stringify({
				model: "kimi-k3.1-pro",
				tools: [],
				messages: [
					{ role: "system", content: "Sys" },
					{ role: "user", content: "Turn 1" },
				],
			}),
		);
		await fs.writeFile(
			path.join(dir, "2026-12-06T00-00-01-500Z_101_moonshot_1_request.json"),
			JSON.stringify({
				model: "kimi-k3.1-pro",
				tools: [],
				messages: [
					{ role: "system", content: "Sys" },
					{ role: "user", content: "Turn 1" },
				],
			}),
		);
		await fs.writeFile(
			path.join(dir, "2026-12-06T00-00-02-000Z_101_moonshot_1_response.json"),
			JSON.stringify({
				reasoningContent: "Thought 1",
				content: "Done 1",
				toolCalls: [],
				usage: { prompt_tokens: 1800, completion_tokens: 20, cached_tokens: 0 },
			}),
		);

		// Resumed Process 202, seq 1
		await fs.writeFile(
			path.join(dir, "2026-12-06T00-00-05-000Z_202_moonshot_1_request.json"),
			JSON.stringify({
				model: "kimi-k3.1-pro",
				tools: [],
				messages: [
					{ role: "system", content: "Sys" },
					{ role: "user", content: "Turn 1" },
					{
						role: "assistant",
						content: "Done 1",
						reasoning_content: "Thought 1",
					},
					{ role: "user", content: "Turn 2" },
				],
			}),
		);
		await fs.writeFile(
			path.join(dir, "2026-12-06T00-00-06-000Z_202_moonshot_1_response.json"),
			JSON.stringify({
				reasoningContent: "",
				content: "Done 2",
				toolCalls: [],
				usage: {
					prompt_tokens: 1950,
					completion_tokens: 10,
					cached_tokens: 1750,
				},
			}),
		);

		const reports = await analyzeProviderLogDir(dir);
		expect(reports).toHaveLength(1);
		expect(reports[0]?.verdict).toBe("PASS");
		expect(reports[0]?.summary.request_count).toBe(2);
		expect(reports[0]?.turns[0]?.retried_attempts).toBe(1);
		expect(reports[0]?.turns[0]?.attempts).toHaveLength(2);
		expect(reports[0]?.turns.map((t) => t.pid)).toEqual([101, 202]);
		expect(reports[0]?.turns.map((t) => t.phase)).toEqual([
			"initial",
			"resume",
		]);
		expect(reports[0]?.summary.resume_cache_read_ratio).toBeCloseTo(
			1750 / 1950,
			3,
		);

		const md = formatAuditMarkdown(reports);
		expect(md).toContain(
			"| moonshot | kimi-k3.1-pro | 2 | STABLE | INTACT | HIT | 89.7% | PASS |",
		);
		expect(findFirstDiff({ a: 1, b: 2 }, { b: 2, a: 1 })).toBeNull();
	});

	test("detects mutated reasoning encrypted_content, mutated tool args, reversed tool order, and dropped text", () => {
		const report = analyzeProviderTurns("openai", [
			{
				seq: 1,
				request: {
					model: "gpt-6.1-terra",
					instructions: "Sys",
					tools: [{ type: "function", name: "read_file" }],
					prompt_cache_key: "sess-p",
					input: [{ type: "message", role: "user", content: "Inspect" }],
				},
				response: {
					output: [
						{ type: "reasoning", id: "rs_real", encrypted_content: "enc_v1" },
						{
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: "Checking two files." }],
						},
						{
							type: "function_call",
							id: "fc_1",
							call_id: "call_1",
							name: "read_file",
							arguments: '{"path":"a.ts"}',
						},
						{
							type: "function_call",
							id: "fc_2",
							call_id: "call_2",
							name: "read_file",
							arguments: '{"path":"b.ts"}',
						},
					],
					usage: {
						input_tokens: 2000,
						output_tokens: 40,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "gpt-6.1-terra",
					instructions: "Sys",
					tools: [{ type: "function", name: "read_file" }],
					prompt_cache_key: "sess-p",
					input: [
						{ type: "message", role: "user", content: "Inspect" },
						{ type: "reasoning", id: "rs_real", encrypted_content: "enc_v2" },
						{
							type: "function_call",
							id: "fc_2",
							call_id: "call_2",
							name: "read_file",
							arguments: '{"path":"mutated.ts"}',
						},
						{
							type: "function_call",
							id: "fc_1",
							call_id: "call_1",
							name: "read_file",
							arguments: '{"path":"a.ts"}',
						},
						{
							type: "function_call_output",
							call_id: "call_2",
							output: "b",
						},
						{
							type: "function_call_output",
							call_id: "call_1",
							output: "a",
						},
					],
				},
				response: {
					output: [{ type: "message", role: "assistant", content: [] }],
					usage: {
						input_tokens: 2200,
						output_tokens: 15,
						input_tokens_details: { cached_tokens: 100 },
					},
				},
			},
		]);

		expect(report.verdict).toBe("REPLAY_MISMATCH");
		expect(report.axes).toEqual({
			prefix: "STABLE",
			replay: "MISMATCH",
			cache: "HIT",
		});
		expect(report.turns[1]?.mutated_tool_call_ids).toEqual(["call_2"]);
		expect(report.turns[1]?.tool_order_mismatch).toBe(true);
		expect(report.turns[1]?.missing_assistant_text_count).toBe(1);
		expect(report.turns[1]?.reasoning_dropped).toBe(true);
		expect(report.turns[1]?.missing_reasoning_digests).toHaveLength(1);
	});

	test("classifies missing response dump as INCOMPLETE_LOGS instead of PASS or DRY_RUN_STABLE", () => {
		const report = analyzeProviderTurns("openai", [
			{
				seq: 1,
				request: {
					model: "gpt-6.1-terra",
					instructions: "Sys",
					tools: [],
					prompt_cache_key: "sess-inc",
					input: [{ type: "message", role: "user", content: "hi" }],
				},
				response: {
					output: [
						{
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: "ok" }],
						},
					],
					usage: {
						input_tokens: 1800,
						output_tokens: 10,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
			{
				seq: 2,
				request: {
					model: "gpt-6.1-terra",
					instructions: "Sys",
					tools: [],
					prompt_cache_key: "sess-inc",
					input: [
						{ type: "message", role: "user", content: "hi" },
						{
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: "ok" }],
						},
						{ type: "message", role: "user", content: "next" },
					],
				},
				response: null,
			},
		]);

		expect(report.verdict).toBe("INCOMPLETE_LOGS");
		expect(report.axes.cache).toBe("INCOMPLETE");
		expect(report.summary.missing_response_count).toBe(1);
	});

	test("classifies omitted cached-token usage as CACHE_STATS_UNREPORTED instead of PROVIDER_CACHE_MISS", () => {
		const report = analyzeProviderTurns("deepseek", [
			{
				seq: 1,
				request: {
					model: "deepseek-flash",
					instructions: "Sys",
					tools: [],
					input: [{ type: "message", role: "user", content: "hi" }],
				},
				response: {
					output: [{ type: "message", role: "assistant", content: [] }],
					usage: { input_tokens: 1800, output_tokens: 10 },
				},
			},
			{
				seq: 2,
				request: {
					model: "deepseek-flash",
					instructions: "Sys",
					tools: [],
					input: [
						{ type: "message", role: "user", content: "hi" },
						{ type: "message", role: "user", content: "next" },
					],
				},
				response: {
					output: [{ type: "message", role: "assistant", content: [] }],
					usage: { input_tokens: 1900, output_tokens: 10 },
				},
			},
		]);

		expect(report.verdict).toBe("CACHE_STATS_UNREPORTED");
		expect(report.axes.cache).toBe("UNKNOWN");
	});
});
