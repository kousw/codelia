import type { ResponsesProviderConfig } from "@codelia/config";
import {
	applyModelMetadata,
	DEFAULT_MODEL_REGISTRY,
	isUsableModelSpec,
	listModels,
	type ModelEntry,
	type ModelRegistry,
	resolveModel,
	resolveProviderModelId,
	type SessionStateStore,
} from "@codelia/core";
import { ModelMetadataServiceImpl } from "@codelia/model-metadata";
import {
	type ModelListDetails,
	type ModelListResult,
	type ModelSetResult,
	RPC_ERROR_CODE,
} from "@codelia/protocol";
import {
	isModelFastMode,
	type ModelFastMode,
	type ModelReasoningLevel,
} from "@codelia/shared-types";
import { configuredProviders, SUPPORTED_PROVIDERS } from "../auth/resolver";
import {
	AuthStore,
	getChatProviderAuth,
	getStoredProviderApiKey,
} from "../auth/store";
import {
	normalizeModelLevel,
	readEnvValue,
	resolveReasoningEffort,
} from "../config";
import {
	clearSessionModelOverride,
	mergeModelOverride,
	mergeSessionModelOverrideIntoMeta,
	resolveEffectiveModelConfig,
	setSessionModelOverride,
} from "../effective-model";
import {
	createEnvironmentAuthResolver,
	resolveEnvironmentModelConfig,
	updateEnvironmentModel,
} from "../environment-services";
import { effectiveFastMode } from "../model-fast";
import {
	buildConfiguredModelRegistry,
	getResponsesProvider,
	resolveConfiguredReasoning,
} from "../responses-provider";
import type { RuntimeState } from "../runtime-state";
import { parseRequestParams, sendRequestResult } from "./protocol";
import { sendError } from "./transport";

export type ModelHandlersDeps = {
	state: RuntimeState;
	log: (message: string) => void;
	sessionStateStore?: SessionStateStore;
};

type SupportedModelProvider = string;
type StaticModelProvider = string;

const isSupportedProvider = (
	provider: string,
	providers?: Record<string, ResponsesProviderConfig>,
): boolean =>
	(SUPPORTED_PROVIDERS as readonly string[]).includes(provider) ||
	Boolean(providers && Object.hasOwn(providers, provider));

const resolveProviderModelEntry = (
	providerEntries: Record<string, ModelEntry> | null,
	provider: StaticModelProvider,
	model: string,
): ModelEntry | null => {
	if (!providerEntries) {
		return null;
	}
	const providerModelId =
		resolveProviderModelId(DEFAULT_MODEL_REGISTRY, model, provider) ?? model;
	const candidates = [
		model,
		`${provider}/${model}`,
		providerModelId,
		`${provider}/${providerModelId}`,
	].filter((value, index, array) => array.indexOf(value) === index);
	for (const candidate of candidates) {
		const entry = providerEntries[candidate];
		if (entry) {
			return entry;
		}
	}
	return null;
};

const parseReleaseTimestamp = (entry: ModelEntry | null): number | null => {
	const releaseDate = entry?.releaseDate?.trim();
	if (!releaseDate) return null;
	const timestamp = Date.parse(releaseDate);
	if (Number.isNaN(timestamp)) return null;
	return timestamp;
};

const normalizeUsdPer1M = (value: number | undefined): number | undefined => {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return undefined;
	}
	return value;
};

const buildModelListDetail = (
	entry: ModelEntry | null,
	registry: ModelRegistry,
	provider: StaticModelProvider,
	model: string,
): ModelListDetails | null => {
	const spec = resolveModel(registry, model, provider);
	if (!entry && !spec) return null;
	const detail: ModelListDetails = {};
	if (entry?.releaseDate?.trim()) {
		detail.release_date = entry.releaseDate.trim();
	}
	if (
		typeof spec?.contextWindow === "number" &&
		Number.isFinite(spec.contextWindow) &&
		spec.contextWindow > 0
	) {
		detail.context_window = spec.contextWindow;
	}
	if (
		typeof spec?.maxInputTokens === "number" &&
		Number.isFinite(spec.maxInputTokens) &&
		spec.maxInputTokens > 0
	) {
		detail.max_input_tokens = spec.maxInputTokens;
	}
	if (
		typeof spec?.maxOutputTokens === "number" &&
		Number.isFinite(spec.maxOutputTokens) &&
		spec.maxOutputTokens > 0
	) {
		detail.max_output_tokens = spec.maxOutputTokens;
	}
	const inputCost = normalizeUsdPer1M(entry?.cost?.input);
	if (inputCost !== undefined) {
		detail.cost_per_1m_input_tokens_usd = inputCost;
	}
	const outputCost = normalizeUsdPer1M(entry?.cost?.output);
	if (outputCost !== undefined) {
		detail.cost_per_1m_output_tokens_usd = outputCost;
	}
	return Object.keys(detail).length ? detail : null;
};

const sortModelsByReleaseDate = (
	models: string[],
	provider: StaticModelProvider,
	providerEntries: Record<string, ModelEntry> | null,
): string[] => {
	const sortable = models.map((model, index) => ({
		model,
		index,
		releaseTimestamp: parseReleaseTimestamp(
			resolveProviderModelEntry(providerEntries, provider, model),
		),
	}));
	sortable.sort((left, right) => {
		if (
			left.releaseTimestamp !== null &&
			right.releaseTimestamp !== null &&
			left.releaseTimestamp !== right.releaseTimestamp
		) {
			return right.releaseTimestamp - left.releaseTimestamp;
		}
		if (left.releaseTimestamp !== null && right.releaseTimestamp === null) {
			return -1;
		}
		if (left.releaseTimestamp === null && right.releaseTimestamp !== null) {
			return 1;
		}
		return left.index - right.index;
	});
	return sortable.map((item) => item.model);
};

const loadProviderModelEntries = async (
	provider: StaticModelProvider,
	state?: RuntimeState,
): Promise<Record<string, ModelEntry> | null> => {
	if (state?.effectiveEnvironment.persistence.mode === "volatile") {
		return null;
	}
	const metadataService = new ModelMetadataServiceImpl();
	const allEntries = await metadataService.getAllModelEntries();
	return allEntries[provider] ?? null;
};

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

const parseUnixSecondsToDate = (value: unknown): string | undefined => {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	const date = new Date(Math.floor(value) * 1000);
	const timestamp = date.getTime();
	if (!Number.isFinite(timestamp)) {
		return undefined;
	}
	return date.toISOString().slice(0, 10);
};

const parsePositiveNumber = (value: unknown): number | undefined => {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	return value;
};

const buildOpenRouterHeaders = (apiKey: string): Headers => {
	const headers = new Headers();
	headers.set("Authorization", `Bearer ${apiKey}`);
	const referer = readEnvValue("OPENROUTER_HTTP_REFERER");
	if (referer) {
		headers.set("HTTP-Referer", referer);
	}
	const title = readEnvValue("OPENROUTER_X_TITLE");
	if (title) {
		headers.set("X-Title", title);
	}
	return headers;
};

const resolveOpenRouterApiKey = async (
	state?: RuntimeState,
): Promise<string | null> => {
	if (state?.effectiveEnvironment.auth.model === "host") {
		return null;
	}
	const envKey = readEnvValue("OPENROUTER_API_KEY");
	if (envKey) {
		return envKey;
	}
	const store = new AuthStore();
	const auth = await store.loadV2();
	const apiKey = getStoredProviderApiKey(auth, "openrouter")?.api_key.trim();
	return apiKey ? apiKey : null;
};

const resolveOpenRouterApiKeyWithPrompt = async ({
	state,
	log,
}: {
	state?: RuntimeState;
	log: (message: string) => void;
}): Promise<string> => {
	const existing = await resolveOpenRouterApiKey(state);
	if (existing) {
		return existing;
	}
	if (!state) {
		throw new Error("OpenRouter API key is required");
	}
	const authResolver = await createEnvironmentAuthResolver(state, log);
	const auth = await authResolver.resolveProviderAuth(
		"openrouter",
		state.connection.inputSignal,
	);
	if (auth.method !== "api_key") {
		throw new Error("OpenRouter API key is required");
	}
	const value = auth.api_key.trim();
	if (!value) {
		throw new Error("OpenRouter API key is required");
	}
	return value;
};

type OpenRouterModel = {
	id: string;
	created?: number;
	context_length?: number;
	top_provider?: {
		context_length?: number;
		max_completion_tokens?: number;
	};
};

const parseOpenRouterModel = (value: unknown): OpenRouterModel | null => {
	if (!value || typeof value !== "object") {
		return null;
	}
	const entry = value as Record<string, unknown>;
	const id = typeof entry.id === "string" ? entry.id.trim() : "";
	if (!id) {
		return null;
	}
	const topProvider =
		entry.top_provider && typeof entry.top_provider === "object"
			? (entry.top_provider as Record<string, unknown>)
			: null;
	return {
		id,
		created:
			typeof entry.created === "number" && Number.isFinite(entry.created)
				? entry.created
				: undefined,
		context_length: parsePositiveNumber(entry.context_length),
		top_provider: topProvider
			? {
					context_length: parsePositiveNumber(topProvider.context_length),
					max_completion_tokens: parsePositiveNumber(
						topProvider.max_completion_tokens,
					),
				}
			: undefined,
	};
};

const fetchOpenRouterModels = async (
	apiKey: string,
): Promise<OpenRouterModel[]> => {
	const response = await fetch(`${OPENROUTER_BASE_URL}/models`, {
		headers: buildOpenRouterHeaders(apiKey),
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		const snippet = body ? body.slice(0, 300) : "(empty)";
		throw new Error(
			`OpenRouter models request failed (${response.status}): ${snippet}`,
		);
	}
	const payload = (await response.json()) as unknown;
	if (!payload || typeof payload !== "object") {
		throw new Error("OpenRouter models response is not an object");
	}
	const data = (payload as { data?: unknown }).data;
	if (!Array.isArray(data)) {
		throw new Error("OpenRouter models response has no data array");
	}
	const models = data
		.map((entry) => parseOpenRouterModel(entry))
		.filter((entry): entry is OpenRouterModel => !!entry);
	models.sort((left, right) => {
		const leftCreated = left.created ?? 0;
		const rightCreated = right.created ?? 0;
		if (leftCreated !== rightCreated) {
			return rightCreated - leftCreated;
		}
		return left.id.localeCompare(right.id);
	});
	return models;
};

const buildOpenRouterModelList = async ({
	includeDetails,
	state,
	log,
}: {
	includeDetails: boolean;
	state?: RuntimeState;
	log: (message: string) => void;
}): Promise<Pick<ModelListResult, "models" | "details">> => {
	const apiKey = await resolveOpenRouterApiKeyWithPrompt({ state, log });
	const models = await fetchOpenRouterModels(apiKey);
	const ids = models.map((model) => model.id);
	if (!includeDetails) {
		return { models: ids };
	}
	const details: NonNullable<ModelListResult["details"]> = {};
	for (const model of models) {
		const detail: ModelListDetails = {};
		const releaseDate = parseUnixSecondsToDate(model.created);
		if (releaseDate) {
			detail.release_date = releaseDate;
		}
		const contextWindow =
			model.context_length ?? model.top_provider?.context_length;
		if (contextWindow && contextWindow > 0) {
			detail.context_window = contextWindow;
			detail.max_input_tokens = contextWindow;
		}
		const maxOutputTokens = model.top_provider?.max_completion_tokens;
		if (maxOutputTokens && maxOutputTokens > 0) {
			detail.max_output_tokens = maxOutputTokens;
		}
		if (Object.keys(detail).length) {
			details[model.id] = detail;
		}
	}
	return Object.keys(details).length
		? { models: ids, details }
		: { models: ids };
};

export const buildProviderModelList = async ({
	provider,
	includeDetails,
	state,
	log,
	providerEntriesOverride,
	providers,
}: {
	provider: SupportedModelProvider;
	includeDetails: boolean;
	state?: RuntimeState;
	log: (message: string) => void;
	providerEntriesOverride?: Record<string, ModelEntry> | null;
	providers?: Record<string, ResponsesProviderConfig>;
}): Promise<Pick<ModelListResult, "models" | "details">> => {
	const effectiveProviders =
		providers ??
		(state
			? (
					await resolveEnvironmentModelConfig(
						state,
						state.lastUiContext?.cwd ?? state.runtimeWorkingDir ?? undefined,
					)
				).providers
			: undefined);
	const endpoint = getResponsesProvider(
		{ providers: effectiveProviders },
		provider,
	);
	if (endpoint) {
		const models = Object.keys(endpoint.models);
		const details = includeDetails
			? Object.fromEntries(
					models.map((model) => {
						const spec = endpoint.models[model];
						return [
							model,
							{
								context_window: spec.context_window,
								max_input_tokens: spec.max_input_tokens,
								max_output_tokens: spec.max_output_tokens,
							},
						];
					}),
				)
			: undefined;
		return { models, ...(details ? { details } : {}) };
	}
	if (provider === "openrouter") {
		return buildOpenRouterModelList({ includeDetails, state, log });
	}

	let providerEntries: Record<string, ModelEntry> | null = null;
	if (providerEntriesOverride !== undefined) {
		providerEntries = providerEntriesOverride;
	} else {
		try {
			providerEntries = await loadProviderModelEntries(provider, state);
		} catch (error) {
			if (includeDetails) {
				log(`model.list details error: ${error}`);
			}
		}
	}

	const mergedRegistry = applyModelMetadata(DEFAULT_MODEL_REGISTRY, {
		models: {
			openai: provider === "openai" ? (providerEntries ?? {}) : {},
			anthropic: provider === "anthropic" ? (providerEntries ?? {}) : {},
			openrouter: {},
			google: provider === "google" ? (providerEntries ?? {}) : {},
			deepseek: provider === "deepseek" ? (providerEntries ?? {}) : {},
			moonshot: provider === "moonshot" ? (providerEntries ?? {}) : {},
			zai: provider === "zai" ? (providerEntries ?? {}) : {},
			xai: provider === "xai" ? (providerEntries ?? {}) : {},
		},
	});
	const models = sortModelsByReleaseDate(
		listModels(DEFAULT_MODEL_REGISTRY, provider)
			.filter((model) =>
				isUsableModelSpec(resolveModel(mergedRegistry, model.id, provider)),
			)
			.map((model) => model.id),
		provider,
		providerEntries,
	);
	if (
		!includeDetails ||
		(!providerEntries &&
			provider !== "moonshot" &&
			provider !== "google" &&
			provider !== "deepseek" &&
			provider !== "zai" &&
			provider !== "xai")
	) {
		return { models };
	}
	const details: NonNullable<ModelListResult["details"]> = {};
	for (const model of models) {
		const detail = buildModelListDetail(
			resolveProviderModelEntry(providerEntries, provider, model),
			mergedRegistry,
			provider,
			model,
		);
		if (detail) {
			details[model] = detail;
		}
	}
	return Object.keys(details).length ? { models, details } : { models };
};

export const createModelHandlers = ({
	state,
	log,
	sessionStateStore,
}: ModelHandlersDeps): {
	handleModelList: (id: string, raw: unknown) => Promise<void>;
	handleModelSet: (id: string, raw: unknown) => Promise<void>;
} => {
	const validateFastSelection = async (
		provider: string,
		name: string,
		fast: ModelFastMode | undefined,
	): Promise<ModelFastMode> => {
		const effectiveFast = effectiveFastMode({
			provider,
			model: name,
			requested: fast,
		});
		if (fast !== "ultrafast") return effectiveFast;

		// Read saved auth without runtime-owned prompts or writes. Hosts own
		// credential lookup through their adapter.
		const { auth: authPolicy, adapters } = state.effectiveEnvironment;
		const credentials =
			authPolicy.model === "host"
				? await adapters.credentialProvider?.resolveProviderAuth(provider)
				: (getChatProviderAuth(await new AuthStore().loadV2(), provider) ??
					readEnvValue("OPENAI_API_KEY"));
		if (!credentials) {
			throw new Error(
				"Ultrafast requires OpenAI API-key or ChatGPT sign-in credentials.",
			);
		}
		return effectiveFast;
	};

	const persistSessionModelOverride = async (): Promise<void> => {
		const sessionId = state.sessionId;
		const snapshot =
			sessionId && sessionStateStore
				? await sessionStateStore.load(sessionId)
				: null;
		const nextMeta = mergeSessionModelOverrideIntoMeta(
			snapshot?.meta ?? state.sessionMeta ?? undefined,
			state.sessionModelOverride,
		);
		state.sessionMeta = nextMeta ?? null;
		if (!snapshot || !sessionStateStore) return;
		await sessionStateStore.save({
			...snapshot,
			updated_at: new Date().toISOString(),
			meta: nextMeta,
		});
	};

	const handleModelList = async (id: string, raw: unknown): Promise<void> => {
		const parsed = parseRequestParams("model.list", raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		const params = parsed.params;
		const requestedProvider = params?.provider;
		const includeDetails = params?.include_details ?? false;
		let providers: Record<string, ResponsesProviderConfig> | undefined;
		let current: string | undefined;
		let source: "config" | "session" = "config";
		let configuredProvider: string | undefined;
		let configuredReasoning: ModelReasoningLevel | undefined;
		let configuredFast: ModelFastMode | undefined;
		try {
			const workingDir =
				state.lastUiContext?.cwd ?? state.runtimeWorkingDir ?? undefined;
			const config = await resolveEffectiveModelConfig(state, workingDir);
			providers = config.providers;
			source = config.source;
			configuredProvider = config.provider ?? "openai";
			configuredReasoning = resolveReasoningEffort(config.reasoning);
			if (!requestedProvider || requestedProvider === configuredProvider) {
				current = config.name;
			}
			if (
				config.fast !== undefined &&
				config.name &&
				isSupportedProvider(configuredProvider)
			) {
				configuredFast = effectiveFastMode({
					provider: configuredProvider,
					model: config.name,
					requested: config.fast,
				});
			}
		} catch (error) {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
				message: String(error),
			});
			return;
		}
		const provider = requestedProvider ?? configuredProvider ?? "openai";
		if (!isSupportedProvider(provider, providers)) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: `unsupported provider: ${provider}`,
			});
			return;
		}
		let models: string[];
		let details: Record<string, ModelListDetails> | undefined;
		try {
			const result = await buildProviderModelList({
				provider,
				includeDetails,
				providers,
				state,
				log,
			});
			models = result.models;
			details = result.details;
		} catch (error) {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
				message: String(error),
			});
			return;
		}
		if (current && !models.includes(current)) {
			current = undefined;
		}
		const endpoint = getResponsesProvider({ providers }, provider);
		const reasoningLevels: ModelListResult["reasoning_levels"] = endpoint
			? Object.fromEntries(
					Object.entries(endpoint.models).map(([name, spec]) => [
						name,
						spec.supports_reasoning
							? (spec.reasoning_levels ??
								(["low", "medium", "high"] as ModelReasoningLevel[]))
							: [],
					]),
				)
			: undefined;
		const result: ModelListResult = {
			...(reasoningLevels ? { reasoning_levels: reasoningLevels } : {}),
			provider,
			providers: configuredProviders(providers),
			models,
			current,
			source,
			...(configuredReasoning ? { reasoning: configuredReasoning } : {}),
			...(configuredFast !== undefined ? { fast: configuredFast } : {}),
			...(details ? { details } : {}),
		};
		sendRequestResult("model.list", id, result);
	};

	const handleModelSet = async (id: string, raw: unknown): Promise<void> =>
		state.withAdmissionLock(async () => {
			if (state.activeRunId) {
				sendError(id, {
					code: RPC_ERROR_CODE.RUNTIME_BUSY,
					message: "runtime busy",
				});
				return;
			}
			// Preserve the version 0 reasoning input before canonical validation.
			if (
				raw &&
				typeof raw === "object" &&
				!Array.isArray(raw) &&
				"reasoning" in raw &&
				typeof raw.reasoning === "string"
			) {
				raw = {
					...raw,
					reasoning: raw.reasoning
						? normalizeModelLevel(raw.reasoning)
						: undefined,
				};
			}
			const parsed = parseRequestParams("model.set", raw);
			if (!parsed.ok) return sendError(id, parsed.error);
			const params = parsed.params;
			const scope = params?.scope ?? "config";
			if (scope !== "config" && scope !== "session") {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: `unsupported model scope: ${scope}`,
				});
				return;
			}
			const workingDir =
				state.lastUiContext?.cwd ?? state.runtimeWorkingDir ?? process.cwd();
			if (params?.reset) {
				if (scope !== "session") {
					sendError(id, {
						code: RPC_ERROR_CODE.INVALID_PARAMS,
						message: "model reset is only supported for session scope",
					});
					return;
				}
				try {
					const config = await resolveEnvironmentModelConfig(state, workingDir);
					const provider = config.provider ?? "openai";
					const name = config.name;
					if (!name) {
						sendError(id, {
							code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
							message: "configured model name is missing",
						});
						return;
					}
					let effectiveReasoning: ModelReasoningLevel | undefined;
					let effectiveFast: ModelFastMode;
					try {
						effectiveReasoning = getResponsesProvider(config, provider)
							? resolveConfiguredReasoning(config, provider, name)
							: resolveReasoningEffort(config.reasoning);
						effectiveFast = await validateFastSelection(
							provider,
							name,
							config.fast,
						);
					} catch (error) {
						sendError(id, {
							code: RPC_ERROR_CODE.INVALID_PARAMS,
							message: String(error),
						});
						return;
					}
					clearSessionModelOverride(state);
					await persistSessionModelOverride();
					state.currentModelProvider = provider;
					state.currentModelName = name;
					state.currentModelSource = "config";
					state.invalidateAgentCache("session");
					const result: ModelSetResult = {
						provider,
						name,
						source: "config",
						...(effectiveReasoning ? { reasoning: effectiveReasoning } : {}),
						...(config.fast !== undefined ? { fast: effectiveFast } : {}),
					};
					sendRequestResult("model.set", id, result);
					log(`model.set reset session override -> ${provider}/${name}`);
				} catch (error) {
					sendError(id, {
						code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
						message: String(error),
					});
				}
				return;
			}
			const provider = params?.provider ?? "openai";
			let name = params?.name?.trim();
			if (!name) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: "model name is required",
				});
				return;
			}
			let reasoning: ModelReasoningLevel | undefined;
			if (params?.reasoning !== undefined) {
				try {
					reasoning = resolveReasoningEffort(params.reasoning);
				} catch (error) {
					sendError(id, {
						code: RPC_ERROR_CODE.INVALID_PARAMS,
						message: String(error),
					});
					return;
				}
			}
			const configured = await resolveEnvironmentModelConfig(state, workingDir);
			const endpoint = getResponsesProvider(configured, provider);
			if (!isSupportedProvider(provider, configured.providers)) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: `unsupported provider: ${provider}`,
				});
				return;
			}
			if (provider !== "openrouter") {
				const spec = resolveModel(
					buildConfiguredModelRegistry(configured.providers),
					name,
					provider,
				);
				if (!spec) {
					sendError(id, {
						code: RPC_ERROR_CODE.INVALID_PARAMS,
						message: `unknown model: ${name}`,
					});
					return;
				}
				if (provider === "deepseek") name = spec.id;
			}
			const baseConfig =
				scope === "session"
					? mergeModelOverride(configured, state.sessionModelOverride)
					: configured;
			const inheritedUnsupportedFast =
				["google", "deepseek"].includes(provider) &&
				params.fast === undefined &&
				baseConfig.fast === true;
			const candidate = {
				...baseConfig,
				provider,
				name,
				reasoning: reasoning ?? baseConfig.reasoning,
				fast: inheritedUnsupportedFast
					? false
					: (params.fast ?? baseConfig.fast),
			};
			// Validate the exact inherited values that will be persisted.
			try {
				if (["google", "deepseek"].includes(provider) && params.fast === true)
					throw new Error(
						`${provider === "google" ? "Google" : "DeepSeek"} models do not support Fast mode`,
					);
				if (endpoint) {
					if (reasoning && !endpoint.models[name]?.supports_reasoning)
						throw new Error(`Reasoning is disabled for ${provider}/${name}`);
					resolveConfiguredReasoning(candidate, provider, name);
				}
				candidate.reasoning = resolveReasoningEffort(candidate.reasoning);
				if (params.fast !== undefined && !isModelFastMode(params.fast)) {
					throw new Error('model.fast must be true, false, or "ultrafast"');
				}
				await validateFastSelection(provider, name, candidate.fast);
			} catch (error) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: String(error),
				});
				return;
			}
			try {
				let target: Awaited<ReturnType<typeof updateEnvironmentModel>> | null =
					null;
				if (scope === "config") {
					target = await updateEnvironmentModel(state, workingDir, {
						provider,
						name,
						...(reasoning ? { reasoning } : {}),
						...(params.fast !== undefined || inheritedUnsupportedFast
							? { fast: candidate.fast }
							: {}),
					});
					clearSessionModelOverride(state);
					await persistSessionModelOverride();
				} else {
					setSessionModelOverride(state, configured, {
						provider,
						name,
						reasoning: resolveReasoningEffort(candidate.reasoning),
						fast: candidate.fast,
					});
					await persistSessionModelOverride();
				}
				state.currentModelProvider = provider;
				state.currentModelName = name;
				state.currentModelSource = scope;
				state.invalidateAgentCache(
					scope === "session" ? "session" : "workspace",
				);
				const updatedConfig = await resolveEffectiveModelConfig(
					state,
					workingDir,
				);
				const effectiveReasoning = resolveReasoningEffort(
					updatedConfig.reasoning,
				);
				const effectiveFast = effectiveFastMode({
					provider,
					model: name,
					requested: updatedConfig.fast,
				});
				const result: ModelSetResult = {
					provider,
					name,
					source: scope,
					...(effectiveReasoning ? { reasoning: effectiveReasoning } : {}),
					...(updatedConfig.fast !== undefined ? { fast: effectiveFast } : {}),
				};
				sendRequestResult("model.set", id, result);
				const persistence =
					scope === "config" && target
						? ` scope=${target.scope} path=${target.path}`
						: " scope=session";
				log(
					`model.set ${provider}/${name}${effectiveReasoning ? ` reasoning=${effectiveReasoning}` : ""}${persistence}`,
				);
			} catch (error) {
				sendError(id, {
					code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
					message: String(error),
				});
			}
		});

	return { handleModelList, handleModelSet };
};
