import {
	type GoogleImageAspectRatio,
	type GoogleImageOutputFormat,
	type GoogleImageSize,
	getGoogleImageModelCapabilities,
} from "@codelia/config";
import { z } from "zod";
import { acceptsParameter, type ImageEndpoint } from "./catalog";
import { ImageGenerationError } from "./http";
import type { ImageRoute } from "./route";

export const IMAGE_RESOLUTIONS = ["512", "1K", "2K", "4K", "8K"] as const;
export type ImageResolution = (typeof IMAGE_RESOLUTIONS)[number];

export const OPENAI_IMAGE_SIZES = [
	"auto",
	"1024x1024",
	"1536x1024",
	"1024x1536",
] as const;
export type OpenAiImageSize = (typeof OPENAI_IMAGE_SIZES)[number];

export const IMAGE_QUALITIES = ["auto", "low", "medium", "high"] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];

export const GOOGLE_IMAGE_OUTPUT_FORMATS = ["png", "jpeg"] as const;

const ASPECT_RATIO_PATTERN = /^(auto|[1-9][0-9]?:[1-9][0-9]?)$/;
const STRICT_ASPECT_RATIO_PATTERN = /^[1-9][0-9]?:[1-9][0-9]?$/;

export const imageAspectRatioSchema = z
	.string()
	.regex(
		ASPECT_RATIO_PATTERN,
		"Use 'auto' or an aspect ratio like '1:1' or '16:9'.",
	);

export const imageResolutionSchema = z.enum(IMAGE_RESOLUTIONS);

export const imageCallProviderOptionsSchema = z
	.object({
		openai: z
			.object({
				size: z.enum(OPENAI_IMAGE_SIZES).optional(),
				quality: z.enum(IMAGE_QUALITIES).optional(),
			})
			.strict()
			.optional(),
		google: z
			.object({
				image_size: z.enum(["1K", "2K", "4K", "8K"]).optional(),
				aspect_ratio: z
					.string()
					.regex(
						STRICT_ASPECT_RATIO_PATTERN,
						"Use an aspect ratio like '1:1' or '16:9' (or top-level aspect_ratio='auto').",
					)
					.optional(),
				output_format: z.enum(GOOGLE_IMAGE_OUTPUT_FORMATS).optional(),
			})
			.strict()
			.optional(),
		openrouter: z
			.object({
				quality: z.enum(IMAGE_QUALITIES).optional(),
				resolution: z.enum(IMAGE_RESOLUTIONS).optional(),
				aspect_ratio: z
					.string()
					.regex(
						ASPECT_RATIO_PATTERN,
						"Use 'auto' or an aspect ratio like '1:1' or '16:9'.",
					)
					.optional(),
			})
			.strict()
			.optional(),
	})
	.strict();

export type ImageCallProviderOptions = z.infer<
	typeof imageCallProviderOptionsSchema
>;

export type ImageBackground = "auto" | "transparent" | "opaque";

export type ImageRequestOptions = {
	aspect_ratio?: string;
	resolution?: ImageResolution;
	provider_options?: ImageCallProviderOptions;
	background?: ImageBackground;
};

export type ResolvedImageOptions = {
	/** Effective wire options for OpenAI/Codex/OpenRouter, or Google's resolved keys. */
	options: Record<string, string>;
};

const OPENAI_ASPECT_RATIO_TO_SIZE: Record<string, OpenAiImageSize> = {
	auto: "auto",
	"1:1": "1024x1024",
	"3:2": "1536x1024",
	"2:3": "1024x1536",
};

const OPENROUTER_USER_OPTION_KEYS = [
	"aspect_ratio",
	"resolution",
	"quality",
] as const;

const sanitizeText = (value: string): string =>
	[...value]
		.filter((c) => {
			const code = c.charCodeAt(0);
			return code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f);
		})
		.join("");

export function describeOpenRouterEndpointOptions(
	endpoint: ImageEndpoint,
): string {
	const parts: string[] = [];
	for (const key of OPENROUTER_USER_OPTION_KEYS) {
		const rule = endpoint.supported_parameters[key];
		if (!rule) continue;
		if (rule.type === "enum") {
			const values = rule.values.slice(0, 20).map(sanitizeText);
			parts.push(
				`${key}: ${values.join(", ")}${rule.values.length > 20 ? ", ..." : ""}`,
			);
		} else if (rule.type === "range") {
			parts.push(`${key}: ${rule.min}..${rule.max}`);
		} else {
			parts.push(`${key}: supported`);
		}
	}
	if (!parts.length) {
		return "This endpoint advertises no configurable aspect_ratio, resolution, or quality parameters; omit optional parameters.";
	}
	return `Supported endpoint options: ${parts.join("; ")}.`;
}

function formatConfiguredDefaults(route: ImageRoute): string {
	const entries = Object.entries(route.options);
	if (!entries.length) return "";
	return ` Configured defaults: ${entries.map(([k, v]) => `${k}=${v}`).join(", ")}.`;
}

/** Concise one-line capability summary embedded into `image_generate.description`. */
export function describeRouteCapabilities(route: ImageRoute): string {
	const defaults = formatConfiguredDefaults(route);
	if (route.provider === "openai") {
		if (route.authMode === "codex_oauth") {
			return `Supported options for this route: aspect_ratio (auto, 1:1, 3:2, 2:3), provider_options.openai (size: auto|1024x1024|1536x1024|1024x1536, quality: auto|low|medium|high). background, mask, and resolution are unsupported. Omit optional fields for route defaults.${defaults}`;
		}
		return `Supported options for this route: aspect_ratio (auto, 1:1, 3:2, 2:3), background (auto, transparent, opaque), mask (PNG < 4 MiB), provider_options.openai (size: auto|1024x1024|1536x1024|1024x1536, quality: auto|low|medium|high). resolution is unsupported. Omit optional fields for route defaults.${defaults}`;
	}
	if (route.provider === "google") {
		const caps = getGoogleImageModelCapabilities(route.model);
		const defaultSize = route.options.image_size ?? "1K";
		const sizesText = caps.sizes.length
			? `${caps.sizes.join(", ")}; default ${defaultSize}`
			: "none";
		const ratiosText = caps.aspectRatios.length
			? `auto, ${caps.aspectRatios.join(", ")}`
			: "none";
		const formatsText = caps.outputFormats.length
			? caps.outputFormats.join("|")
			: "default";
		const editText = caps.supportsEditControls
			? ", background (auto, transparent, opaque), mask (hard PNG mask)"
			: ", background and mask are unsupported";
		const highResTiers = caps.sizes.filter((s) => s === "4K" || s === "8K");
		const highResNote = highResTiers.length
			? ` Request ${highResTiers.join("/")} only when the user asks for high resolution.`
			: "";
		return `Supported options for this route: aspect_ratio (${ratiosText}), resolution (${sizesText})${editText}, provider_options.google (image_size, aspect_ratio, output_format: ${formatsText}). Omit optional fields for route defaults.${highResNote}${defaults}`;
	}
	return `Supported options for this route depend on pinned endpoint "${route.endpoint}": aspect_ratio, resolution, and provider_options.openrouter (quality, resolution, aspect_ratio) are validated against the endpoint before charging (errors list valid options). background and mask are unsupported. Omit optional fields for endpoint defaults.${defaults}`;
}

export function imageRequestOptionsKey(
	options: (ImageRequestOptions & { hasMask?: boolean }) | undefined,
): string {
	const po = options?.provider_options;
	return JSON.stringify({
		background: options?.background ?? null,
		hasMask: Boolean(options?.hasMask),
		aspect_ratio: options?.aspect_ratio ?? null,
		resolution: options?.resolution ?? null,
		openai: po?.openai
			? {
					size: po.openai.size ?? null,
					quality: po.openai.quality ?? null,
				}
			: null,
		google: po?.google
			? {
					image_size: po.google.image_size ?? null,
					aspect_ratio: po.google.aspect_ratio ?? null,
					output_format: po.google.output_format ?? null,
				}
			: null,
		openrouter: po?.openrouter
			? {
					quality: po.openrouter.quality ?? null,
					resolution: po.openrouter.resolution ?? null,
					aspect_ratio: po.openrouter.aspect_ratio ?? null,
				}
			: null,
	});
}

function rejectForeignProviderOptions(
	route: ImageRoute,
	providerOptions: ImageCallProviderOptions | undefined,
	endpoint?: ImageEndpoint,
): void {
	if (!providerOptions) return;
	for (const [key, value] of Object.entries(providerOptions)) {
		if (key !== route.provider && value !== undefined) {
			const hint =
				route.provider === "openrouter" && endpoint
					? describeOpenRouterEndpointOptions(endpoint)
					: describeRouteCapabilities(route);
			throw new ImageGenerationError(
				`provider_options.${sanitizeText(key)} is not valid for the active ${route.provider}/${route.model} route. ${hint} No generation was attempted.`,
			);
		}
	}
}

/**
 * Resolve and validate effective image generation options before reading sources
 * or sending a paid request. Call-level options override configured route defaults.
 */
export function resolveImageRequestOptions(
	route: ImageRoute,
	requestOptions?: ImageRequestOptions,
	endpoint?: ImageEndpoint,
): ResolvedImageOptions {
	const po = requestOptions?.provider_options;
	rejectForeignProviderOptions(route, po, endpoint);

	if (route.provider === "openai") {
		if (requestOptions?.resolution !== undefined) {
			throw new ImageGenerationError(
				`Selected OpenAI image route (${route.model}) does not support tiered resolution ("${requestOptions.resolution}"). Use aspect_ratio (auto, 1:1, 3:2, 2:3) or provider_options.openai.size (${OPENAI_IMAGE_SIZES.join(", ")}) instead. No generation was attempted.`,
			);
		}
		let mappedSize: OpenAiImageSize | undefined;
		if (requestOptions?.aspect_ratio !== undefined) {
			mappedSize = Object.hasOwn(
				OPENAI_ASPECT_RATIO_TO_SIZE,
				requestOptions.aspect_ratio,
			)
				? OPENAI_ASPECT_RATIO_TO_SIZE[requestOptions.aspect_ratio]
				: undefined;
			if (!mappedSize) {
				throw new ImageGenerationError(
					`Selected OpenAI image route (${route.model}) does not support aspect_ratio "${requestOptions.aspect_ratio}". Supported aspect_ratio values: auto, 1:1 (1024x1024), 3:2 (1536x1024), 2:3 (1024x1536). No generation was attempted.`,
				);
			}
		}
		const explicitSize = po?.openai?.size;
		if (
			explicitSize !== undefined &&
			!(OPENAI_IMAGE_SIZES as readonly string[]).includes(explicitSize)
		) {
			throw new ImageGenerationError(
				`Selected OpenAI image route (${route.model}) does not support size "${explicitSize}". Supported size values: ${OPENAI_IMAGE_SIZES.join(", ")}. No generation was attempted.`,
			);
		}
		if (mappedSize && explicitSize && mappedSize !== explicitSize) {
			throw new ImageGenerationError(
				`Conflicting aspect_ratio ("${requestOptions?.aspect_ratio}" -> ${mappedSize}) and provider_options.openai.size ("${explicitSize}"). Specify one or matching values. No generation was attempted.`,
			);
		}
		const effectiveSize = explicitSize ?? mappedSize ?? route.options.size;
		if (
			effectiveSize !== undefined &&
			!(OPENAI_IMAGE_SIZES as readonly string[]).includes(effectiveSize)
		) {
			throw new ImageGenerationError(
				`Selected OpenAI image route (${route.model}) does not support size "${effectiveSize}". Supported size values: ${OPENAI_IMAGE_SIZES.join(", ")}. No generation was attempted.`,
			);
		}
		const effectiveQuality = po?.openai?.quality ?? route.options.quality;
		if (
			effectiveQuality !== undefined &&
			!(IMAGE_QUALITIES as readonly string[]).includes(effectiveQuality)
		) {
			throw new ImageGenerationError(
				`Selected OpenAI image route (${route.model}) does not support quality "${effectiveQuality}". Supported quality values: ${IMAGE_QUALITIES.join(", ")}. No generation was attempted.`,
			);
		}
		const options: Record<string, string> = {
			...(effectiveSize ? { size: effectiveSize } : {}),
			...(effectiveQuality ? { quality: effectiveQuality } : {}),
		};
		return { options };
	}

	if (route.provider === "google") {
		const caps = getGoogleImageModelCapabilities(route.model);
		const googleOpts = po?.google;
		if (
			requestOptions?.resolution !== undefined &&
			googleOpts?.image_size !== undefined &&
			requestOptions.resolution !== googleOpts.image_size
		) {
			throw new ImageGenerationError(
				`Conflicting resolution ("${requestOptions.resolution}") and provider_options.google.image_size ("${googleOpts.image_size}"). Specify one or matching values. No generation was attempted.`,
			);
		}
		if (
			requestOptions?.aspect_ratio !== undefined &&
			googleOpts?.aspect_ratio !== undefined &&
			requestOptions.aspect_ratio !== googleOpts.aspect_ratio
		) {
			throw new ImageGenerationError(
				`Conflicting aspect_ratio ("${requestOptions.aspect_ratio}") and provider_options.google.aspect_ratio ("${googleOpts.aspect_ratio}"). Specify one or matching values. No generation was attempted.`,
			);
		}
		const effectiveSize =
			googleOpts?.image_size ??
			requestOptions?.resolution ??
			route.options.image_size ??
			"1K";
		if (!caps.sizes.includes(effectiveSize as GoogleImageSize)) {
			throw new ImageGenerationError(
				`Selected Google image model (${route.model}) does not support resolution "${effectiveSize}". Supported resolutions: ${caps.sizes.join(", ")}. No generation was attempted.`,
			);
		}
		let effectiveAspectRatio: string | undefined;
		if (
			requestOptions?.aspect_ratio === "auto" &&
			googleOpts?.aspect_ratio === undefined
		) {
			// Explicit "auto" clears any configured default aspect_ratio so Google chooses automatically.
			effectiveAspectRatio = undefined;
		} else {
			effectiveAspectRatio =
				googleOpts?.aspect_ratio ??
				requestOptions?.aspect_ratio ??
				route.options.aspect_ratio;
			if (
				effectiveAspectRatio !== undefined &&
				!caps.aspectRatios.includes(
					effectiveAspectRatio as GoogleImageAspectRatio,
				)
			) {
				throw new ImageGenerationError(
					`Selected Google image model (${route.model}) does not support aspect_ratio "${effectiveAspectRatio}". Supported aspect_ratio values: auto, ${caps.aspectRatios.join(", ")}. No generation was attempted.`,
				);
			}
		}
		const effectiveOutputFormat =
			googleOpts?.output_format ?? route.options.output_format;
		if (
			effectiveOutputFormat !== undefined &&
			!caps.outputFormats.includes(
				effectiveOutputFormat as GoogleImageOutputFormat,
			)
		) {
			throw new ImageGenerationError(
				`Selected Google image model (${route.model}) does not support explicit output_format "${effectiveOutputFormat}". Supported explicit formats: ${caps.outputFormats.join(", ")} (or omit for Google default). No generation was attempted.`,
			);
		}
		if (
			requestOptions?.background === "transparent" &&
			effectiveOutputFormat === "jpeg"
		) {
			const overrideHint =
				googleOpts?.output_format === undefined &&
				route.options.output_format === "jpeg" &&
				caps.outputFormats.includes("png")
					? ' Pass provider_options.google.output_format="png" to override the configured default.'
					: "";
			throw new ImageGenerationError(
				`Transparent background cannot be combined with JPEG output format; no generation was attempted.${overrideHint}`,
			);
		}
		const options: Record<string, string> = {
			image_size: effectiveSize,
			...(effectiveAspectRatio ? { aspect_ratio: effectiveAspectRatio } : {}),
			...(effectiveOutputFormat
				? { output_format: effectiveOutputFormat }
				: {}),
		};
		return { options };
	}

	// OpenRouter
	const orOpts = po?.openrouter;
	if (
		requestOptions?.resolution !== undefined &&
		orOpts?.resolution !== undefined &&
		requestOptions.resolution !== orOpts.resolution
	) {
		throw new ImageGenerationError(
			`Conflicting resolution ("${requestOptions.resolution}") and provider_options.openrouter.resolution ("${orOpts.resolution}"). Specify one or matching values. No generation was attempted.`,
		);
	}
	if (
		requestOptions?.aspect_ratio !== undefined &&
		orOpts?.aspect_ratio !== undefined &&
		requestOptions.aspect_ratio !== orOpts.aspect_ratio
	) {
		throw new ImageGenerationError(
			`Conflicting aspect_ratio ("${requestOptions.aspect_ratio}") and provider_options.openrouter.aspect_ratio ("${orOpts.aspect_ratio}"). Specify one or matching values. No generation was attempted.`,
		);
	}
	const effectiveResolution =
		orOpts?.resolution ??
		requestOptions?.resolution ??
		route.options.resolution;
	if (
		effectiveResolution !== undefined &&
		!(IMAGE_RESOLUTIONS as readonly string[]).includes(effectiveResolution)
	) {
		throw new ImageGenerationError(
			`Selected OpenRouter image route (${route.model}) does not support resolution "${sanitizeText(effectiveResolution)}". Supported resolution values: ${IMAGE_RESOLUTIONS.join(", ")}. No generation was attempted.`,
		);
	}
	const effectiveQuality = orOpts?.quality ?? route.options.quality;
	if (
		effectiveQuality !== undefined &&
		!(IMAGE_QUALITIES as readonly string[]).includes(effectiveQuality)
	) {
		throw new ImageGenerationError(
			`Selected OpenRouter image route (${route.model}) does not support quality "${sanitizeText(effectiveQuality)}". Supported quality values: ${IMAGE_QUALITIES.join(", ")}. No generation was attempted.`,
		);
	}
	const requestedAspectRatio =
		orOpts?.aspect_ratio ?? requestOptions?.aspect_ratio;
	if (
		requestedAspectRatio !== undefined &&
		!ASPECT_RATIO_PATTERN.test(requestedAspectRatio)
	) {
		throw new ImageGenerationError(
			`Selected OpenRouter image route (${route.model}) does not support aspect_ratio "${sanitizeText(requestedAspectRatio)}". Use 'auto' or an aspect ratio like '1:1' or '16:9'. No generation was attempted.`,
		);
	}
	let effectiveAspectRatio: string | undefined;
	if (requestedAspectRatio === "auto") {
		const ratioRule = endpoint?.supported_parameters.aspect_ratio;
		// Only send literal "auto" when explicitly listed in an enum descriptor;
		// otherwise omit aspect_ratio so boolean/unenumerated endpoints use their default.
		effectiveAspectRatio =
			ratioRule?.type === "enum" && ratioRule.values.includes("auto")
				? "auto"
				: undefined;
	} else {
		effectiveAspectRatio = requestedAspectRatio ?? route.options.aspect_ratio;
	}
	if (
		effectiveAspectRatio !== undefined &&
		!ASPECT_RATIO_PATTERN.test(effectiveAspectRatio)
	) {
		throw new ImageGenerationError(
			`Selected OpenRouter image route (${route.model}) does not support aspect_ratio "${sanitizeText(effectiveAspectRatio)}". Use 'auto' or an aspect ratio like '1:1' or '16:9'. No generation was attempted.`,
		);
	}
	const options: Record<string, string> = {
		...(effectiveQuality ? { quality: effectiveQuality } : {}),
		...(effectiveResolution ? { resolution: effectiveResolution } : {}),
		...(effectiveAspectRatio ? { aspect_ratio: effectiveAspectRatio } : {}),
	};
	if (endpoint) {
		for (const [key, value] of Object.entries(options)) {
			if (!acceptsParameter(endpoint, key, value)) {
				throw new ImageGenerationError(
					`Selected OpenRouter endpoint (${route.endpoint}) does not support ${key}="${sanitizeText(value)}". ${describeOpenRouterEndpointOptions(endpoint)} No generation was attempted.`,
				);
			}
		}
	}
	return { options };
}
