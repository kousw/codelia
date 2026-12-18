import { getGoogleImageModelCapabilities } from "@codelia/config";
import type { GeneratedImageMetadata } from "@codelia/shared-types";
import { IMAGE_MAX_BYTES } from "@codelia/storage";
import { z } from "zod";
import { acceptsParameter, ImageCatalog, type ImageEndpoint } from "./catalog";
import { requestCodexImage } from "./codex";
import { generateGoogleImage } from "./google";
import { type ImageFetch, ImageGenerationError, imageJson } from "./http";
import {
	type ImageBackground,
	type ImageCallProviderOptions,
	type ImageRequestOptions,
	type ImageResolution,
	imageRequestOptionsKey,
	resolveImageRequestOptions,
} from "./options";
import {
	IMAGE_REFERENCE_MAX_COUNT,
	IMAGE_REFERENCE_TOTAL_BYTES,
	type ImageReference,
	type ImageReferenceInfo,
	imageReferenceDataUrl,
	validateImageReferenceInfo,
} from "./references";
import type { ImageRoute } from "./route";

export type {
	ImageBackground,
	ImageCallProviderOptions,
	ImageRequestOptions,
	ImageResolution,
};
export type ImageGenerationPrepareOptions = ImageRequestOptions & {
	hasMask?: boolean;
};
export type ImageGenerationCallOptions = ImageRequestOptions & {
	mask?: ImageReference;
	timeoutMs?: number;
};
const OPENAI_MASK_MAX_BYTES = 4 * 1024 * 1024;
const IMAGE_GENERATION_RESPONSE_MAX_BYTES =
	Math.ceil(IMAGE_MAX_BYTES / 3) * 4 + 1024 * 1024;

function maxInputImagesForRoute(route: ImageRoute): number {
	if (route.authMode === "codex_oauth") return 5;
	if (route.provider === "google") return 14;
	return IMAGE_REFERENCE_MAX_COUNT;
}

function routeSupportsEditControls(route: ImageRoute): boolean {
	if (route.provider === "openai" && route.authMode === "api_key") return true;
	if (route.provider === "google")
		return getGoogleImageModelCapabilities(route.model).supportsEditControls;
	return false;
}

function expectedMaskDimensions(
	route: ImageRoute,
	baseInfo: ImageReferenceInfo | undefined,
): { width: number; height: number } | undefined {
	if (!baseInfo) return undefined;
	const swappedForExif =
		route.provider === "google" &&
		baseInfo.orientation !== undefined &&
		baseInfo.orientation >= 5 &&
		baseInfo.orientation <= 8;
	return swappedForExif
		? { width: baseInfo.height, height: baseInfo.width }
		: { width: baseInfo.width, height: baseInfo.height };
}

function validateMaskReference(
	route: ImageRoute,
	mask: ImageReference,
	baseInfo: ImageReferenceInfo | undefined,
): void {
	const validatedMask = validateImageReferenceInfo(mask.bytes);
	if (validatedMask.media_type !== mask.media_type)
		throw new ImageGenerationError(
			"Image mask media type mismatch; no generation was attempted.",
		);
	if (validatedMask.media_type !== "image/png")
		throw new ImageGenerationError(
			"Image mask must be a lossless PNG; no generation was attempted.",
		);
	const expected = expectedMaskDimensions(route, baseInfo);
	if (
		!expected ||
		validatedMask.width !== expected.width ||
		validatedMask.height !== expected.height
	)
		throw new ImageGenerationError(
			"Image mask dimensions must exactly match the first reference image; no generation was attempted.",
		);
	if (route.provider === "openai" && mask.bytes.length >= OPENAI_MASK_MAX_BYTES)
		throw new ImageGenerationError(
			"OpenAI image mask must be less than 4 MiB; no generation was attempted.",
		);
}

const responseSchema = z.object({
	data: z
		.array(
			z.object({
				b64_json: z
					.string()
					.min(1)
					.max(Math.ceil(IMAGE_MAX_BYTES / 3) * 4),
				media_type: z.literal("image/png").optional(),
			}),
		)
		.length(1),
	model: z
		.string()
		.max(160)
		.regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/)
		.optional(),
	usage: z
		.object({
			input_tokens: z.number().finite().nonnegative().optional(),
			output_tokens: z.number().finite().nonnegative().optional(),
			prompt_tokens: z.number().finite().nonnegative().optional(),
			completion_tokens: z.number().finite().nonnegative().optional(),
			cost: z.number().finite().nonnegative().optional(),
		})
		.optional(),
});
/** Resolve endpoint capabilities once, before reading references or charging. */
export async function prepareImageGeneration(
	route: ImageRoute,
	referenceCount: number,
	signal?: AbortSignal,
	fetcher: ImageFetch = fetch,
	requestOptions?: ImageGenerationPrepareOptions,
): Promise<
	(
		prompt: string,
		references: ImageReference[],
		options?: ImageGenerationCallOptions,
	) => ReturnType<typeof sendImage>
> {
	signal?.throwIfAborted();
	const hasMask = Boolean(requestOptions?.hasMask);
	const background = requestOptions?.background;
	if (hasMask && referenceCount < 1)
		throw new ImageGenerationError(
			"Image mask editing requires at least one base image; no generation was attempted.",
		);
	const max = maxInputImagesForRoute(route);
	const inputImageCount = referenceCount + (hasMask ? 1 : 0);
	if (
		!Number.isInteger(referenceCount) ||
		referenceCount < 0 ||
		inputImageCount > max
	)
		throw new ImageGenerationError(
			hasMask
				? `Selected image route supports at most ${max} input images (including mask); no generation was attempted.`
				: `Selected image route supports at most ${max} references; no generation was attempted.`,
		);
	const supportsExtendedControls = routeSupportsEditControls(route);
	if (background !== undefined && !supportsExtendedControls)
		throw new ImageGenerationError(
			"Selected image route does not support the background option; no generation was attempted.",
		);
	if (hasMask && !supportsExtendedControls)
		throw new ImageGenerationError(
			"Selected image route does not support mask editing; no generation was attempted.",
		);
	// Validate route/conflict/foreign-namespace options before reading sources or making network calls.
	let resolved = resolveImageRequestOptions(route, requestOptions);
	let endpoint: ImageEndpoint | undefined;
	if (route.provider === "openrouter") {
		endpoint = (
			await new ImageCatalog(fetcher).endpoints(route.model, signal)
		).find((e) => e.provider_tag === route.endpoint);
		if (!endpoint)
			throw new ImageGenerationError(
				"Selected image endpoint is unavailable or explicitly excludes PNG output.",
			);
		if (endpoint.supported_parameters.n && !acceptsParameter(endpoint, "n", 1))
			throw new ImageGenerationError(
				"Selected image endpoint does not support a single image.",
			);
		resolved = resolveImageRequestOptions(route, requestOptions, endpoint);
		if (
			referenceCount &&
			!acceptsParameter(endpoint, "input_references", referenceCount)
		)
			throw new ImageGenerationError(
				"Selected image endpoint does not support this reference count; no generation was attempted.",
			);
	}
	const preparedOptionsKey = imageRequestOptionsKey(requestOptions);
	return async (prompt, references, callOptions) => {
		if (references.length !== referenceCount)
			throw new ImageGenerationError(
				"Image reference count changed after preparation; no generation was attempted.",
			);
		if (
			imageRequestOptionsKey({
				...(callOptions ?? {}),
				hasMask: Boolean(callOptions?.mask),
			}) !== preparedOptionsKey
		)
			throw new ImageGenerationError(
				"Image generation options changed after preparation; no generation was attempted.",
			);
		let total = 0;
		let baseInfo: ImageReferenceInfo | undefined;
		for (const [index, reference] of references.entries()) {
			const validated = validateImageReferenceInfo(reference.bytes);
			if (validated.media_type !== reference.media_type)
				throw new ImageGenerationError(
					"Image reference media type mismatch; no generation was attempted.",
				);
			if (index === 0) baseInfo = validated;
			total += reference.bytes.length;
		}
		if (callOptions?.mask) {
			validateMaskReference(route, callOptions.mask, baseInfo);
			total += callOptions.mask.bytes.length;
		}
		if (total > IMAGE_REFERENCE_TOTAL_BYTES)
			throw new ImageGenerationError(
				"Image references exceed the 256 MiB combined limit; no generation was attempted.",
			);
		return sendImage(
			route,
			prompt,
			references,
			resolved.options,
			signal,
			fetcher,
			endpoint,
			callOptions,
		);
	};
}

export async function generateImage(
	route: ImageRoute,
	prompt: string,
	references: ImageReference[],
	signal?: AbortSignal,
	fetcher: ImageFetch = fetch,
	options?: ImageGenerationCallOptions,
) {
	return (
		await prepareImageGeneration(route, references.length, signal, fetcher, {
			...(options?.aspect_ratio !== undefined
				? { aspect_ratio: options.aspect_ratio }
				: {}),
			...(options?.resolution !== undefined
				? { resolution: options.resolution }
				: {}),
			...(options?.provider_options !== undefined
				? { provider_options: options.provider_options }
				: {}),
			...(options?.background !== undefined
				? { background: options.background }
				: {}),
			...(options?.mask !== undefined ? { hasMask: true } : {}),
		})
	)(prompt, references, options);
}

async function sendImage(
	route: ImageRoute,
	prompt: string,
	references: ImageReference[],
	resolvedOptions: Record<string, string>,
	signal?: AbortSignal,
	fetcher: ImageFetch = fetch,
	endpoint?: ImageEndpoint,
	options?: ImageGenerationCallOptions,
): Promise<{
	bytes: Buffer;
	media_type?: "image/png" | "image/jpeg";
	images?: Array<{ bytes: Buffer; media_type: "image/png" | "image/jpeg" }>;
	effective_model?: string;
	usage?: GeneratedImageMetadata["usage"];
}> {
	if (route.provider === "google") {
		const result = await generateGoogleImage(
			route,
			prompt,
			references,
			signal,
			fetcher,
			{ ...options, resolvedOptions },
		);
		const primary = result.images.at(-1);
		if (!primary)
			throw new ImageGenerationError("Google returned no final image.");
		return { ...primary, ...result };
	}
	if (route.authMode === "codex_oauth")
		return parseImageResponse(
			await requestCodexImage(
				route,
				prompt,
				references,
				signal,
				fetcher,
				resolvedOptions,
			),
		);
	let url = route.endpoint;
	let body: BodyInit;
	const headers: Record<string, string> = {
		Authorization: `Bearer ${route.apiKey}`,
	};
	if (route.provider === "openai" && references.length) {
		url = "https://api.openai.com/v1/images/edits";
		const form = new FormData();
		form.set("model", route.model);
		form.set("prompt", prompt);
		form.set("n", "1");
		form.set("output_format", "png");
		if (options?.background) form.set("background", options.background);
		for (const [key, value] of Object.entries(resolvedOptions))
			form.set(key, value);
		for (const [i, reference] of references.entries())
			form.append(
				"image[]",
				new Blob([new Uint8Array(reference.bytes)], {
					type: reference.media_type,
				}),
				`reference-${i}.${reference.media_type.split("/")[1]}`,
			);
		if (options?.mask)
			form.set(
				"mask",
				new Blob([new Uint8Array(options.mask.bytes)], { type: "image/png" }),
				"mask.png",
			);
		body = form;
	} else {
		const fields: Record<string, unknown> = {
			model: route.model,
			prompt,
			n: 1,
			output_format: "png",
			...(options?.background ? { background: options.background } : {}),
			...resolvedOptions,
		};
		if (route.provider === "openrouter") {
			url = "https://openrouter.ai/api/v1/images";
			if (!endpoint)
				throw new ImageGenerationError(
					"Selected image endpoint is unavailable or explicitly excludes PNG output.",
				);
			if (!endpoint.supported_parameters.output_format)
				delete fields.output_format;
			if (!endpoint.supported_parameters.n) delete fields.n;
			fields.provider = { only: [route.endpoint], allow_fallbacks: false };
			if (references.length) {
				fields.input_references = references.map((reference) => ({
					type: "image_url",
					image_url: {
						url: imageReferenceDataUrl(reference),
					},
				}));
			}
		}
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(fields);
	}
	signal?.throwIfAborted();
	return parseImageResponse(
		await imageJson(
			url,
			{ method: "POST", headers, body, signal },
			fetcher,
			IMAGE_GENERATION_RESPONSE_MAX_BYTES,
		),
	);
}

function parseImageResponse(raw: unknown): {
	bytes: Buffer;
	effective_model?: string;
	usage?: GeneratedImageMetadata["usage"];
} {
	const parsed = responseSchema.safeParse(raw);
	if (!parsed.success)
		throw new ImageGenerationError(
			"Image API returned no complete supported image; generation was not recorded as successful.",
		);
	const base64 = parsed.data.data[0]?.b64_json ?? "";
	const bytes = Buffer.from(base64, "base64");
	if (
		!bytes.length ||
		bytes.length > IMAGE_MAX_BYTES ||
		bytes.toString("base64") !== base64
	)
		throw new ImageGenerationError(
			"Image API returned invalid or oversized base64.",
		);
	const u = parsed.data.usage;
	const usage = u
		? {
				input_tokens: u.input_tokens ?? u.prompt_tokens,
				output_tokens: u.output_tokens ?? u.completion_tokens,
				cost_usd: u.cost,
			}
		: undefined;
	return {
		bytes,
		...(parsed.data.model ? { effective_model: parsed.data.model } : {}),
		...(usage ? { usage } : {}),
	};
}
