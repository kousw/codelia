import type { ModelSpec } from "./registry";

export const MOONSHOT_DEFAULT_MODEL = "kimi-k3";
export const MOONSHOT_K3_2_FLASH = "kimi-k3.2-flash";
export const MOONSHOT_K3_1_MODELS = new Set<string>([
	"kimi-k3.1-pro",
	"kimi-k3.1-pro-highspeed",
]);

export const MOONSHOT_K3_TOKEN_LIMIT = 1_048_576;

export const MOONSHOT_MODELS: ModelSpec[] = [
	...MOONSHOT_K3_1_MODELS,
	MOONSHOT_K3_2_FLASH,
	MOONSHOT_DEFAULT_MODEL,
].map((id) => ({
	id,
	provider: "moonshot",
	...(id === MOONSHOT_DEFAULT_MODEL ? { aliases: ["default"] } : {}),
	contextWindow: MOONSHOT_K3_TOKEN_LIMIT,
	maxInputTokens: MOONSHOT_K3_TOKEN_LIMIT,
	maxOutputTokens: MOONSHOT_K3_TOKEN_LIMIT,
	supportsTools: true,
	supportsVision: true,
	supportsReasoning: true,
	supportsJsonSchema: true,
}));
