import { describe, expect, test } from "bun:test";
import type { BaseChatModel, ModelEntry } from "@codelia/core";
import { resolveModel } from "@codelia/core";
import { buildModelRegistry } from "../src/model-registry";

const buildLlm = (
	provider: BaseChatModel["provider"],
	model: string,
): BaseChatModel => ({
	provider,
	model,
	ainvoke: async () => ({
		messages: [{ role: "assistant", content: "ok" }],
	}),
});

const buildMetadataService = (
	entries: Record<string, Record<string, ModelEntry>>,
): NonNullable<
	Parameters<typeof buildModelRegistry>[1]
>["metadataService"] => ({
	getAllModelEntries: async () => entries,
	refreshAllModelEntries: async () => entries,
});

describe("buildModelRegistry strict fallback", () => {
	test("keeps normal GPT-5.6 family models below long-context pricing", async () => {
		const registry = await buildModelRegistry(buildLlm("openai", "gpt-5.6"), {
			strict: true,
			metadataService: buildMetadataService({
				openai: {
					"gpt-5.6": {
						provider: "openai",
						modelId: "gpt-5.6",
						limits: {
							contextWindow: 1_050_000,
							inputTokens: 922_000,
							outputTokens: 128_000,
						},
					},
				},
			}),
		});

		const spec = resolveModel(registry, "gpt-5.6", "openai");
		expect(spec?.contextWindow).toBe(1_050_000);
		expect(spec?.maxInputTokens).toBe(270_000);
		expect(spec?.maxOutputTokens).toBe(128_000);
	});

	test("rejects removed GPT-5.6 synthetic aliases", async () => {
		await expect(
			buildModelRegistry(buildLlm("openai", "gpt-5.6-terra-1M"), {
				strict: true,
				metadataService: buildMetadataService({ openai: {} }),
			}),
		).rejects.toThrow(
			"Usable model metadata not found for openai/gpt-5.6-terra-1M",
		);
	});

	test("keeps static GPT-5.5 capped context when metadata is missing", async () => {
		const registry = await buildModelRegistry(buildLlm("openai", "gpt-5.5"), {
			strict: true,
			metadataService: buildMetadataService({ openai: {} }),
		});

		const spec = resolveModel(registry, "gpt-5.5", "openai");
		expect(spec?.contextWindow).toBe(1_050_000);
		expect(spec?.maxInputTokens).toBe(270_000);
		expect(spec?.maxOutputTokens).toBe(130_000);
	});

	test("resolves GPT-5.5 full-context alias to provider model", async () => {
		const registry = await buildModelRegistry(
			buildLlm("openai", "gpt-5.5-1M"),
			{
				strict: true,
				metadataService: buildMetadataService({ openai: {} }),
			},
		);

		const spec = resolveModel(registry, "gpt-5.5-full", "openai");
		expect(spec?.providerModelId).toBe("gpt-5.5");
		expect(spec?.contextWindow).toBe(1_050_000);
		expect(spec?.maxInputTokens).toBe(920_000);
		expect(spec?.maxOutputTokens).toBe(130_000);
	});

	test("does not throw when metadata is missing but model exists in default registry", async () => {
		const registry = await buildModelRegistry(
			buildLlm("openai", "openai/gpt-5.4"),
			{
				strict: true,
				metadataService: buildMetadataService({ openai: {} }),
			},
		);
		const spec = resolveModel(registry, "gpt-5.4", "openai");
		expect(spec?.provider).toBe("openai");
	});

	test("keeps static Z.ai GLM-5.2 limits when metadata is missing", async () => {
		const registry = await buildModelRegistry(buildLlm("zai", "glm-5.2"), {
			strict: true,
			metadataService: buildMetadataService({ zai: {} }),
		});

		const spec = resolveModel(registry, "glm-5.2", "zai");
		expect(spec?.provider).toBe("zai");
		expect(spec?.contextWindow).toBe(1_000_000);
		expect(spec?.maxInputTokens).toBe(1_000_000);
		expect(spec?.maxOutputTokens).toBe(131_072);
	});

	test("keeps static Moonshot Kimi K3 limits when metadata is missing", async () => {
		const registry = await buildModelRegistry(buildLlm("moonshot", "kimi-k3"), {
			strict: true,
			metadataService: buildMetadataService({ moonshot: {} }),
		});
		const spec = resolveModel(registry, "kimi-k3", "moonshot");
		expect(spec?.contextWindow).toBe(1_048_576);
		expect(spec?.maxOutputTokens).toBe(1_048_576);
	});

	test("keeps static xAI Grok 4.5 limits when metadata is missing", async () => {
		const registry = await buildModelRegistry(buildLlm("xai", "grok-4.5"), {
			strict: true,
			metadataService: buildMetadataService({ xai: {} }),
		});
		const spec = resolveModel(registry, "grok-4.5", "xai");
		expect(spec?.contextWindow).toBe(500_000);
		expect(spec?.maxInputTokens).toBe(200_000);
	});

	test("keeps additional static Z.ai model limits when metadata is missing", async () => {
		const registry = await buildModelRegistry(buildLlm("zai", "glm-5.1"), {
			strict: true,
			metadataService: buildMetadataService({ zai: {} }),
		});

		const spec = resolveModel(registry, "glm-5.1", "zai");
		expect(spec?.provider).toBe("zai");
		expect(spec?.contextWindow).toBe(200_000);
		expect(spec?.maxInputTokens).toBe(200_000);
		expect(spec?.maxOutputTokens).toBe(131_072);
	});

	test("throws in strict mode for unknown Z.ai models", async () => {
		await expect(
			buildModelRegistry(buildLlm("zai", "glm-next"), {
				strict: true,
				metadataService: buildMetadataService({ zai: {} }),
			}),
		).rejects.toThrow("Usable model metadata not found for zai/glm-next");
	});

	test("keeps static GPT-5.4 small model limits when metadata is missing", async () => {
		const registry = await buildModelRegistry(
			buildLlm("openai", "gpt-5.4-mini"),
			{
				strict: true,
				metadataService: buildMetadataService({ openai: {} }),
			},
		);

		const mini = resolveModel(registry, "gpt-5.4-mini", "openai");
		expect(mini?.contextWindow).toBe(400_000);
		expect(mini?.maxInputTokens).toBe(272_000);
		expect(mini?.maxOutputTokens).toBe(128_000);

		const nano = resolveModel(registry, "gpt-5.4-nano", "openai");
		expect(nano?.contextWindow).toBe(400_000);
		expect(nano?.maxInputTokens).toBe(272_000);
		expect(nano?.maxOutputTokens).toBe(128_000);
	});

	test("throws in strict mode when fallback static spec lacks required limits", async () => {
		await expect(
			buildModelRegistry(buildLlm("openai", "gpt-5.5-pro"), {
				strict: true,
				metadataService: buildMetadataService({ openai: {} }),
			}),
		).rejects.toThrow("Usable model metadata not found for openai/gpt-5.5-pro");
	});

	test("still throws in strict mode when model is unknown to both metadata and default registry", async () => {
		await expect(
			buildModelRegistry(buildLlm("openai", "openai/not-a-real-model"), {
				strict: true,
				metadataService: buildMetadataService({ openai: {} }),
			}),
		).rejects.toThrow(
			"Usable model metadata not found for openai/openai/not-a-real-model after refresh",
		);
	});
});

describe("buildModelRegistry openrouter dynamic model", () => {
	test("registers current openrouter model from metadata with case-insensitive lookup", async () => {
		const entries: Record<string, Record<string, ModelEntry>> = {
			openrouter: {
				"moonshotai/Kimi-K2.5": {
					provider: "openrouter",
					modelId: "moonshotai/Kimi-K2.5",
					limits: {
						contextWindow: 262_144,
						inputTokens: 262_144,
						outputTokens: 65_535,
					},
				},
			},
		};
		const registry = await buildModelRegistry(
			buildLlm("openrouter", "moonshotai/kimi-k2.5"),
			{
				strict: false,
				metadataService: buildMetadataService(entries),
			},
		);

		const direct = resolveModel(registry, "moonshotai/kimi-k2.5", "openrouter");
		const prefixed = resolveModel(
			registry,
			"openrouter/moonshotai/kimi-k2.5",
			"openrouter",
		);
		expect(direct?.maxInputTokens).toBe(262_144);
		expect(direct?.maxOutputTokens).toBe(65_535);
		expect(prefixed?.id).toBe("moonshotai/kimi-k2.5");
	});
});
