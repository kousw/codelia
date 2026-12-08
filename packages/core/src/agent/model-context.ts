import type { ProviderName } from "../llm/base";
import type { ModelRegistry } from "../models/registry";
import { parseQualifiedModelId, resolveModel } from "../models/registry";
import type { ChatInvokeUsage } from "../types/llm/invoke";

export type ContextLeftInput = {
	usage: ChatInvokeUsage | null;
	modelRegistry: ModelRegistry;
	provider: ProviderName;
	model: string;
};

/** Input limit of the usage's model (falls back to the configured model). */
export const resolveContextLimitTokens = ({
	usage,
	modelRegistry,
	provider,
	model,
}: ContextLeftInput): number | null => {
	const usageModelSpec = usage?.model
		? resolveModelWithQualifiedFallback(modelRegistry, provider, usage.model)
		: undefined;
	const modelSpec =
		usageModelSpec ??
		resolveModelWithQualifiedFallback(modelRegistry, provider, model);
	const contextLimit =
		modelSpec?.maxInputTokens ?? modelSpec?.contextWindow ?? null;
	return contextLimit && contextLimit > 0 ? contextLimit : null;
};

export const calculateContextLeftPercent = (
	input: ContextLeftInput,
): number | null => {
	const { usage } = input;
	if (!usage) {
		return null;
	}
	const contextLimit = resolveContextLimitTokens(input);
	if (!contextLimit) {
		return null;
	}
	const used = usage.total_tokens;
	if (!Number.isFinite(used) || used <= 0) {
		return 100;
	}
	const leftRatio = 1 - used / contextLimit;
	const percent = Math.round(leftRatio * 100);
	return Math.max(0, Math.min(100, percent));
};

const resolveModelWithQualifiedFallback = (
	modelRegistry: ModelRegistry,
	provider: ProviderName,
	modelId: string,
) => {
	const direct = resolveModel(modelRegistry, modelId, provider);
	if (direct) return direct;
	const qualified = parseQualifiedModelId(modelId);
	if (!qualified) return resolveModel(modelRegistry, modelId);
	return (
		resolveModel(modelRegistry, qualified.modelId, qualified.provider) ??
		resolveModel(
			modelRegistry,
			`${qualified.provider}/${qualified.modelId}`,
			qualified.provider,
		)
	);
};
