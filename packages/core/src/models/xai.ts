import type { ModelSpec } from "./registry";

export const XAI_DEFAULT_MODEL = "grok-4.5";
export const XAI_DEFAULT_REASONING_EFFORT = "high" as const;

export const XAI_GROK_5_BETA = "grok-5-beta";
export const XAI_GROK_5_BETA_BASE_URL = "https://api.grok.com/v1";
export const XAI_GROK_5_BETA_EFFORTS = [
	"low",
	"medium",
	"high",
	"max",
] as const;

export const XAI_MODELS: ModelSpec[] = [
	{
		id: "grok-4.7",
		provider: "xai",
		contextWindow: 500_000,
		maxInputTokens: 200_000,
		supportsTools: true,
		supportsVision: true,
		supportsReasoning: true,
		supportsJsonSchema: true,
	},
	{
		id: XAI_DEFAULT_MODEL,
		provider: "xai",
		aliases: ["grok-4.5-latest", "grok-build-latest"],
		contextWindow: 500_000,
		maxInputTokens: 200_000,
		supportsTools: true,
		supportsVision: true,
		supportsReasoning: true,
		supportsJsonSchema: true,
	},
	{
		id: XAI_GROK_5_BETA,
		provider: "xai",
		contextWindow: 576_000,
		// Codelia compaction budget. Long-context prices start at 256k inclusive.
		maxInputTokens: 255_999,
		maxOutputTokens: 128_000,
		supportsTools: true,
		supportsVision: true,
		supportsReasoning: true,
	},
];
