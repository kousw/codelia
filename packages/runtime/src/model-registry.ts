import type { ResponsesProviderConfig } from "@codelia/config";
import type { BaseChatModel, ModelEntry, ModelRegistry } from "@codelia/core";
import {
	applyModelMetadata,
	DEFAULT_MODEL_REGISTRY,
	isUsableModelSpec,
	registerModels,
	resolveModel,
	resolveProviderModelId,
} from "@codelia/core";
import { ModelMetadataServiceImpl } from "@codelia/model-metadata";
import { StoragePathServiceImpl } from "@codelia/storage";
import { log } from "./logger";
import {
	buildConfiguredModelRegistry,
	configuredModelSpecs,
} from "./responses-provider";

type ModelRegistryMetadataService = {
	getAllModelEntries(): Promise<Record<string, Record<string, ModelEntry>>>;
	refreshAllModelEntries(): Promise<Record<string, Record<string, ModelEntry>>>;
};

const stripProviderPrefix = (provider: string, model: string): string => {
	const prefix = `${provider}/`;
	return model.startsWith(prefix) ? model.slice(prefix.length) : model;
};

const resolveProviderModelEntry = (
	providerEntries: Record<string, ModelEntry> | undefined,
	provider: BaseChatModel["provider"],
	model: string,
): ModelEntry | null => {
	if (!providerEntries) {
		return null;
	}
	const normalized = stripProviderPrefix(provider, model);
	const providerModelId =
		resolveProviderModelId(DEFAULT_MODEL_REGISTRY, model, provider) ??
		normalized;
	const providerModelNormalized = stripProviderPrefix(
		provider,
		providerModelId,
	);
	const directCandidates = [
		model,
		normalized,
		`${provider}/${normalized}`,
		providerModelId,
		providerModelNormalized,
		`${provider}/${providerModelNormalized}`,
	].filter((value, index, array) => array.indexOf(value) === index);
	for (const candidate of directCandidates) {
		const entry = providerEntries[candidate];
		if (entry) {
			return entry;
		}
	}
	const normalizedLower = normalized.toLowerCase();
	for (const [entryId, entry] of Object.entries(providerEntries)) {
		if (entryId.toLowerCase() === normalizedLower) {
			return entry;
		}
	}
	return null;
};

const toPositiveInteger = (value: unknown): number | undefined => {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	return Math.trunc(value);
};

const resolveDefaultRegistrySpec = (
	provider: BaseChatModel["provider"],
	model: string,
) => {
	const normalized = stripProviderPrefix(provider, model);
	const candidates = [model, normalized, `${provider}/${normalized}`].filter(
		(value, index, array) => array.indexOf(value) === index,
	);
	for (const candidate of candidates) {
		const spec = resolveModel(DEFAULT_MODEL_REGISTRY, candidate, provider);
		if (spec?.provider === provider) {
			return spec;
		}
	}
	const normalizedLower = normalized.toLowerCase();
	for (const spec of Object.values(DEFAULT_MODEL_REGISTRY.modelsById)) {
		if (spec.provider !== provider) continue;
		if (spec.id.toLowerCase() === normalizedLower) {
			return spec;
		}
	}
	return undefined;
};

const withOpenRouterDynamicModel = (
	registry: ModelRegistry,
	llm: BaseChatModel,
	entry: ModelEntry,
): ModelRegistry => {
	if (llm.provider !== "openrouter") {
		return registry;
	}
	const normalized = stripProviderPrefix(llm.provider, llm.model);
	if (!normalized) {
		return registry;
	}
	const contextWindow =
		toPositiveInteger(entry.limits?.contextWindow) ??
		toPositiveInteger(entry.limits?.inputTokens);
	const maxInputTokens =
		toPositiveInteger(entry.limits?.inputTokens) ?? contextWindow;
	const maxOutputTokens = toPositiveInteger(entry.limits?.outputTokens);
	if (!contextWindow && !maxInputTokens) {
		return registry;
	}
	const aliases = [llm.model, `${llm.provider}/${normalized}`]
		.filter((value) => value !== normalized)
		.filter((value, index, array) => array.indexOf(value) === index);
	const next: ModelRegistry = {
		modelsById: { ...registry.modelsById },
		aliasesByProvider: Object.fromEntries(
			Object.entries(registry.aliasesByProvider).map(([provider, aliases]) => [
				provider,
				{ ...aliases },
			]),
		),
	};
	registerModels(next, [
		{
			id: normalized,
			provider: llm.provider,
			...(aliases.length ? { aliases } : {}),
			...(contextWindow ? { contextWindow } : {}),
			...(maxInputTokens ? { maxInputTokens } : {}),
			...(maxOutputTokens ? { maxOutputTokens } : {}),
			...(entry.cost ? { cost: entry.cost } : {}),
			...(entry.capabilities?.supportsVision !== undefined
				? { supportsVision: entry.capabilities.supportsVision }
				: {}),
			...(entry.capabilities?.supportsTools !== undefined
				? { supportsTools: entry.capabilities.supportsTools }
				: {}),
		},
	]);
	return next;
};

export const buildModelRegistry = async (
	llm: BaseChatModel,
	options: {
		strict?: boolean;
		providers?: Record<string, ResponsesProviderConfig>;
		metadataService?: ModelRegistryMetadataService;
	} = {},
): Promise<ModelRegistry> => {
	if (options.providers && Object.hasOwn(options.providers, llm.provider)) {
		const registry = buildConfiguredModelRegistry(options.providers);
		if (!isUsableModelSpec(resolveModel(registry, llm.model, llm.provider)))
			throw new Error(`Unknown configured model: ${llm.provider}/${llm.model}`);
		return registry;
	}
	const strict = options.strict ?? true;
	const metadataService =
		options.metadataService ??
		new ModelMetadataServiceImpl({
			storagePathService: new StoragePathServiceImpl(),
			onWarning: log,
		});
	let entries = await metadataService.getAllModelEntries();
	let providerEntries = entries[llm.provider];
	let resolvedEntry = resolveProviderModelEntry(
		providerEntries,
		llm.provider,
		llm.model,
	);
	if (!resolvedEntry) {
		entries = await metadataService.refreshAllModelEntries();
		providerEntries = entries[llm.provider];
		resolvedEntry = resolveProviderModelEntry(
			providerEntries,
			llm.provider,
			llm.model,
		);
	}
	if (!resolvedEntry) {
		const fallbackSpec = resolveDefaultRegistrySpec(llm.provider, llm.model);
		if (strict && !isUsableModelSpec(fallbackSpec)) {
			throw new Error(
				`Usable model metadata not found for ${llm.provider}/${llm.model} after refresh; add required limits to the static ModelSpec to use it without metadata`,
			);
		}
	}
	const baseRegistry = applyModelMetadata(DEFAULT_MODEL_REGISTRY, {
		models: entries,
	});
	registerModels(baseRegistry, configuredModelSpecs(options.providers));
	return resolvedEntry
		? withOpenRouterDynamicModel(baseRegistry, llm, resolvedEntry)
		: baseRegistry;
};
