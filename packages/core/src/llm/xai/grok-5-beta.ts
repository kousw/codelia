import type { ModelReasoningLevel } from "@codelia/shared-types";
import OpenAI from "openai";
import {
	XAI_GROK_5_BETA_BASE_URL,
	XAI_GROK_5_BETA_EFFORTS,
} from "../../models/xai";
import { createProviderValidationError } from "../failures";
import type { ChatXaiOptions, XaiInvokeOptions } from "./chat";

export const createGrok5BetaClient = (
	options: ChatXaiOptions,
	timeout: number,
): OpenAI => {
	const {
		apiKey,
		baseURL,
		fetch: send = globalThis.fetch,
		timeout: requestTimeout,
	} = options.clientOptions ?? {};
	if (
		options.client ||
		(baseURL !== undefined &&
			baseURL?.replace(/\/+$/u, "") !== XAI_GROK_5_BETA_BASE_URL)
	) {
		throw createProviderValidationError(
			"xai",
			"grok-5-beta requires https://api.grok.com/v1. Remove conflicting XAI_BASE_URL or custom client settings.",
		);
	}
	if (typeof apiKey !== "string" || !apiKey.trim()) {
		throw createProviderValidationError(
			"xai",
			"grok-5-beta requires an explicit xAI API key",
		);
	}
	return new OpenAI({
		apiKey,
		adminAPIKey: null,
		organization: null,
		project: null,
		baseURL: XAI_GROK_5_BETA_BASE_URL,
		timeout: requestTimeout ?? timeout,
		maxRetries: 0,
		logLevel: "off",
		// The OpenAI SDK also reads OPENAI_CUSTOM_HEADERS. Only send xAI auth
		// and the Responses transport headers, even in a mixed-provider process.
		fetch: (url, init) =>
			send(url, {
				...init,
				redirect: "error",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
					Accept: "text/event-stream",
				},
			}),
	});
};

const supportedOptions = new Set([
	"max_output_tokens",
	"parallel_tool_calls",
	"prompt_cache_key",
	"temperature",
	"top_p",
	"store",
]);

export const validateGrok5BetaRequest = (
	options: Omit<XaiInvokeOptions, "reasoningEffort">,
	effort: ModelReasoningLevel,
): void => {
	if (!XAI_GROK_5_BETA_EFFORTS.some((level) => level === effort)) {
		throw createProviderValidationError(
			"xai",
			"grok-5-beta reasoning must be low, medium, high, or max",
		);
	}
	if (
		(options.store != null && options.store !== false) ||
		Object.keys(options).some((key) => !supportedOptions.has(key))
	) {
		throw createProviderValidationError(
			"xai",
			"Unsupported grok-5-beta option. Use stateless requests with max_output_tokens, parallel_tool_calls, prompt_cache_key, temperature or top_p.",
		);
	}
	const limit = options.max_output_tokens;
	if (limit != null && (!Number.isInteger(limit) || limit < 1)) {
		throw createProviderValidationError(
			"xai",
			"grok-5-beta max_output_tokens must be a positive integer",
		);
	}
};
