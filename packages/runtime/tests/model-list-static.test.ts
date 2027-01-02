import { describe, expect, test } from "bun:test";
import type { ModelEntry } from "@codelia/core";
import { buildProviderModelList } from "../src/rpc/model";

describe("model.list static providers", () => {
	test.each([
		"gemini-4-carbon",
		"gemini-4-hydrogen",
		"gemini-4-neon",
		"gemini-helium",
	])(
		"lists %s with synchronous budgets without external metadata",
		async (model) => {
			const result = await buildProviderModelList({
				provider: "google",
				includeDetails: true,
				log: () => {},
				providerEntriesOverride: {},
			});
			expect(result.models).toContain(model);
			expect(result.details?.[model]).toEqual({
				context_window: 1_048_576,
				max_input_tokens: 983_040,
				max_output_tokens: 65_536,
			});
		},
	);

	test("lists only the two DeepSeek models with static limits", async () => {
		const result = await buildProviderModelList({
			provider: "deepseek",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: null,
		});
		expect(result.models.sort()).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
		for (const model of result.models)
			expect(result.details?.[model]).toEqual({
				context_window: 1_000_000,
				max_input_tokens: 1_000_000,
				max_output_tokens: 384_000,
			});
	});
	test("lists GPT-6.3 Astra with Codelia's input budget when metadata advertises the full API limit", async () => {
		const model = "gpt-6.3-astra";
		const result = await buildProviderModelList({
			provider: "openai",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: {
				[model]: {
					provider: "openai",
					modelId: model,
					limits: { inputTokens: 922_000 },
				},
			},
		});
		expect(result.models).toContain(model);
		expect(result.details?.[model]).toMatchObject({
			context_window: 1_050_000,
			max_input_tokens: 270_000,
			max_output_tokens: 128_000,
		});
	});

	test("lists Claude Fable 5 from static metadata", async () => {
		const result = await buildProviderModelList({
			provider: "anthropic",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: {},
		});

		expect(result.models).toContain("claude-fable-5");
		expect(result.details?.["claude-fable-5"]).toEqual({
			context_window: 1_000_000,
			max_input_tokens: 1_000_000,
			max_output_tokens: 128_000,
		});
	});

	test("lists Claude Opus 5 from static metadata", async () => {
		const result = await buildProviderModelList({
			provider: "anthropic",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: {},
		});

		expect(result.models).toContain("claude-opus-5");
		expect(result.details?.["claude-opus-5"]).toEqual({
			context_window: 1_000_000,
			max_input_tokens: 1_000_000,
			max_output_tokens: 128_000,
		});
	});

	test.each([
		"claude-opus-5-6",
		"claude-sonnet-5-6",
		"claude-fable-5-2",
		"claude-fable-5-1",
		"claude-opus-5-5",
		"claude-sonnet-5",
		"claude-sonnet-5-5",
		"claude-haiku-5-5",
	])("lists %s from static metadata", async (model) => {
		const result = await buildProviderModelList({
			provider: "anthropic",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: {},
		});
		expect(result.models).toContain(model);
		expect(result.details?.[model]).toEqual({
			context_window: 1_000_000,
			max_input_tokens: 1_000_000,
			max_output_tokens: 128_000,
		});
	});

	test("details follow merged runtime registry for static providers", async () => {
		const providerEntries: Record<string, ModelEntry> = {
			"gpt-5.6": {
				provider: "openai",
				modelId: "gpt-5.6",
				limits: {
					contextWindow: 1_050_000,
					inputTokens: 922_000,
					outputTokens: 128_000,
				},
				releaseDate: "2026-07-09",
			},
			"gpt-5.6-sol": {
				provider: "openai",
				modelId: "gpt-5.6-sol",
				limits: {
					contextWindow: 1_050_000,
					inputTokens: 922_000,
					outputTokens: 128_000,
				},
				releaseDate: "2026-07-09",
			},
			"gpt-5.6-terra": {
				provider: "openai",
				modelId: "gpt-5.6-terra",
				limits: {
					contextWindow: 1_050_000,
					inputTokens: 922_000,
					outputTokens: 128_000,
				},
				releaseDate: "2026-07-09",
			},
			"gpt-5.6-luna": {
				provider: "openai",
				modelId: "gpt-5.6-luna",
				limits: {
					contextWindow: 1_050_000,
					inputTokens: 922_000,
					outputTokens: 128_000,
				},
				releaseDate: "2026-07-09",
			},
			"gpt-5.5": {
				provider: "openai",
				modelId: "gpt-5.5",
				limits: {
					contextWindow: 400_000,
					inputTokens: 350_000,
					outputTokens: 16_000,
				},
				releaseDate: "2026-04-23",
			},
			"gpt-5.4": {
				provider: "openai",
				modelId: "gpt-5.4",
				limits: {
					contextWindow: 300_000,
					inputTokens: 250_000,
					outputTokens: 16_000,
				},
				releaseDate: "2026-03-01",
			},
			"gpt-5.3-codex": {
				provider: "openai",
				modelId: "gpt-5.3-codex",
				limits: {
					contextWindow: 500_000,
					inputTokens: 450_000,
					outputTokens: 32_000,
				},
				releaseDate: "2026-02-01",
			},
			"gpt-5.3-codex-spark": {
				provider: "openai",
				modelId: "gpt-5.3-codex-spark",
				releaseDate: "2026-02-12",
			},
			"gpt-5.4-pro": {
				provider: "openai",
				modelId: "gpt-5.4-pro",
				limits: {
					contextWindow: 1_050_000,
					inputTokens: 922_000,
					outputTokens: 128_000,
				},
				releaseDate: "2026-03-05",
			},
			"gpt-5.4-mini": {
				provider: "openai",
				modelId: "gpt-5.4-mini",
				limits: {
					contextWindow: 400_000,
					inputTokens: 272_000,
					outputTokens: 128_000,
				},
				releaseDate: "2026-03-17",
			},
			"gpt-5.4-nano": {
				provider: "openai",
				modelId: "gpt-5.4-nano",
				limits: {
					contextWindow: 400_000,
					inputTokens: 272_000,
					outputTokens: 128_000,
				},
				releaseDate: "2026-03-17",
			},
		};

		const result = await buildProviderModelList({
			provider: "openai",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: providerEntries,
		});

		for (const model of [
			"gpt-5.6",
			"gpt-5.6-sol",
			"gpt-5.6-terra",
			"gpt-5.6-luna",
		]) {
			expect(result.details?.[model]).toEqual({
				release_date: "2026-07-09",
				context_window: 1_050_000,
				max_input_tokens: 270_000,
				max_output_tokens: 128_000,
			});
		}
		expect(result.details?.["gpt-5.6-1M"]).toBeUndefined();
		expect(result.details?.["gpt-5.6-sol-full"]).toBeUndefined();
		expect(result.details?.["gpt-5.5"]).toEqual({
			release_date: "2026-04-23",
			context_window: 1_050_000,
			max_input_tokens: 270_000,
			max_output_tokens: 130_000,
		});
		expect(result.details?.["gpt-5.5-1M"]).toEqual({
			release_date: "2026-04-23",
			context_window: 1_050_000,
			max_input_tokens: 920_000,
			max_output_tokens: 130_000,
		});
		expect(result.details?.["gpt-5.4"]).toEqual({
			release_date: "2026-03-01",
			context_window: 1_050_000,
			max_input_tokens: 272_000,
			max_output_tokens: 128_000,
		});
		expect(result.details?.["gpt-5.4-1M"]).toEqual({
			release_date: "2026-03-01",
			context_window: 1_050_000,
			max_input_tokens: 942_000,
			max_output_tokens: 128_000,
		});
		expect(result.details?.["gpt-5.4-pro"]).toEqual({
			release_date: "2026-03-05",
			context_window: 1_050_000,
			max_input_tokens: 922_000,
			max_output_tokens: 128_000,
		});
		expect(result.details?.["gpt-5.4-mini"]).toEqual({
			release_date: "2026-03-17",
			context_window: 400_000,
			max_input_tokens: 272_000,
			max_output_tokens: 128_000,
		});
		expect(result.details?.["gpt-5.4-nano"]).toEqual({
			release_date: "2026-03-17",
			context_window: 400_000,
			max_input_tokens: 272_000,
			max_output_tokens: 128_000,
		});
		expect(result.details?.["gpt-5.3-codex"]).toEqual({
			release_date: "2026-02-01",
			context_window: 500_000,
			max_input_tokens: 450_000,
			max_output_tokens: 32_000,
		});
		expect(result.details?.["gpt-5.3-codex-spark"]).toEqual({
			release_date: "2026-02-12",
			context_window: 128_000,
		});
	});

	test("filters static provider models without usable limits when metadata is missing", async () => {
		const result = await buildProviderModelList({
			provider: "openai",
			includeDetails: false,
			log: () => {},
			providerEntriesOverride: {},
		});

		expect(result.models).toContain("gpt-6.1-terra");
		expect(result.models).toContain("gpt-6.1-sol");
		expect(result.models).toContain("gpt-6-astra");
		expect(result.models).toContain("gpt-6-sol");
		expect(result.models).toContain("gpt-6-luna");
		expect(result.models).toContain("gpt-5.6");
		expect(result.models).toContain("gpt-5.6-sol");
		expect(result.models).toContain("gpt-5.6-terra");
		expect(result.models).toContain("gpt-5.6-luna");
		expect(result.models).not.toContain("gpt-5.6-1M");
		expect(result.models).not.toContain("gpt-5.6-sol-1M");
		expect(result.models).not.toContain("gpt-5.6-terra-full");
		expect(result.models).not.toContain("gpt-5.6-luna-1m");
		expect(result.models).toContain("gpt-5.5");
		expect(result.models).toContain("gpt-5.5-1M");
		expect(result.models).toContain("gpt-5.4-pro");
		expect(result.models).toContain("gpt-5.4-mini");
		expect(result.models).toContain("gpt-5.4-nano");
		expect(result.models).not.toContain("gpt-5.5-pro");
		expect(result.models).not.toContain("gpt-5.3-codex");
	});

	test("omits details for non-Z.ai static providers when metadata is unavailable", async () => {
		const result = await buildProviderModelList({
			provider: "openai",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: null,
		});

		expect(result.models).toContain("gpt-5.5");
		expect(result.details).toBeUndefined();
	});

	test("lists static zai model details without dynamic metadata", async () => {
		const result = await buildProviderModelList({
			provider: "zai",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: {},
		});

		expect(result.models).toEqual([
			"glm-5.3",
			"glm-5.2",
			"glm-5.1",
			"glm-5",
			"glm-5-turbo",
			"glm-4.7",
		]);
		expect(result.details?.["glm-5.2"]).toEqual({
			context_window: 1_000_000,
			max_input_tokens: 1_000_000,
			max_output_tokens: 131_072,
		});
		expect(result.details?.["glm-5.1"]).toEqual({
			context_window: 200_000,
			max_input_tokens: 200_000,
			max_output_tokens: 131_072,
		});
	});

	test("lists static Moonshot Kimi K3 details without dynamic metadata", async () => {
		const result = await buildProviderModelList({
			provider: "moonshot",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: {},
		});

		expect(result.models).toEqual([
			"kimi-k3.1-pro",
			"kimi-k3.1-pro-highspeed",
			"kimi-k3.2-flash",
			"kimi-k3",
		]);
		expect(result.details?.["kimi-k3"]).toEqual({
			context_window: 1_048_576,
			max_input_tokens: 1_048_576,
			max_output_tokens: 1_048_576,
		});
	});

	test("lists static xAI Grok 4.5 details without dynamic metadata", async () => {
		const result = await buildProviderModelList({
			provider: "xai",
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: {},
		});

		expect(result.models).toEqual(["grok-4.7", "grok-4.5", "grok-5-beta"]);
		expect(result.details?.["grok-4.5"]).toEqual({
			context_window: 500_000,
			max_input_tokens: 200_000,
		});
	});
});

test.each([
	["xai", "grok-5-beta", 576_000, 255_999, 128_000],
	["xai", "grok-4.7", 500_000, 200_000, undefined],
	["moonshot", "kimi-k3.2-flash", 1_048_576, 1_048_576, 1_048_576],
	["moonshot", "kimi-k3.1-pro", 1_048_576, 1_048_576, 1_048_576],
	["moonshot", "kimi-k3.1-pro-highspeed", 1_048_576, 1_048_576, 1_048_576],
	["zai", "glm-5.3", 1_000_000, 1_000_000, 131_072],
] as const)(
	"lists %s/%s without external metadata",
	async (provider, model, context_window, max_input_tokens, max_output_tokens) => {
		const result = await buildProviderModelList({
			provider,
			includeDetails: true,
			log: () => {},
			providerEntriesOverride: {},
		});
		expect(result.models).toContain(model);
		expect(result.details?.[model]).toMatchObject({
			context_window,
			max_input_tokens,
			...(max_output_tokens ? { max_output_tokens } : {}),
		});
	},
);
