import {
	type GoogleImageAspectRatio,
	type GoogleImageOutputFormat,
	type GoogleImageSize,
	getGoogleImageModelCapabilities,
} from "@codelia/config";
import type { GeneratedImageMetadata } from "@codelia/shared-types";
import { IMAGE_MAX_BYTES } from "@codelia/storage";
import { GoogleGenAI } from "@google/genai";
import { type ImageFetch, ImageGenerationError } from "./http";
import type { ImageReference } from "./references";
import type { ImageRoute } from "./route";

type GoogleImageRoute = ImageRoute & {
	provider: "google";
	authMode: "api_key";
};
export type GoogleImageRequestOptions = {
	background?: "auto" | "transparent" | "opaque";
	mask?: ImageReference;
	timeoutMs?: number;
	resolvedOptions?: Record<string, string>;
};
const MAX_GOOGLE_RESPONSE_BYTES = 384 * 1024 * 1024;
const MAX_GOOGLE_INLINE_REQUEST_BYTES = 100 * 1000 * 1000;
const MAX_GOOGLE_OUTPUT_IMAGES = 8;
const GOOGLE_IMAGE_TIMEOUT_MS = 180_000;
const GOOGLE_NANO_BANANA_3_TIMEOUT_MS = 300_000;

/** Bound SDK buffering before it parses base64 JSON from a paid response. */
export async function boundedGoogleImageFetch(
	input: RequestInfo | URL,
	init?: RequestInit,
	fetcher: ImageFetch = fetch,
): Promise<Response> {
	const response =
		fetcher === fetch
			? await fetch(input, { ...init, redirect: "error" })
			: await (async () => {
					const request = new Request(input, init);
					return fetcher(request.url, {
						method: request.method,
						headers: request.headers,
						...(request.body ? { body: await request.arrayBuffer() } : {}),
						signal: request.signal,
						redirect: "error",
					});
				})();
	if (!response.ok) {
		await response.body?.cancel();
		throw new ImageGenerationError(
			`Google image request failed (HTTP ${response.status}); no fallback or automatic retry was attempted.`,
		);
	}
	if (!response.body) return response;
	if (
		Number(response.headers.get("content-length") ?? 0) >
		MAX_GOOGLE_RESPONSE_BYTES
	) {
		await response.body.cancel();
		throw new ImageGenerationError(
			"Google image response exceeded the transport limit.",
		);
	}
	const reader = response.body.getReader();
	let bytes = 0;
	const bounded = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = await reader.read();
			if (next.done) {
				controller.close();
				return;
			}
			bytes += next.value.byteLength;
			if (bytes > MAX_GOOGLE_RESPONSE_BYTES) {
				await reader.cancel();
				controller.error(
					new ImageGenerationError(
						"Google image response exceeded the transport limit.",
					),
				);
				return;
			}
			controller.enqueue(next.value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
	return new Response(bounded, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}
export type GoogleImageResult = {
	images: Array<{ bytes: Buffer; media_type: "image/png" | "image/jpeg" }>;
	effective_model?: string;
	usage?: GeneratedImageMetadata["usage"];
};

/** Parse all final model output blocks; thought images are not deliverables. */
export function parseGoogleImageInteraction(raw: unknown): GoogleImageResult {
	const response = raw as {
		status?: unknown;
		model?: unknown;
		steps?: Array<{
			type?: unknown;
			content?: Array<{ type?: unknown; mime_type?: unknown; data?: unknown }>;
		}>;
		usage?: { total_input_tokens?: unknown; total_output_tokens?: unknown };
	};
	if (response?.status !== "completed" || !Array.isArray(response.steps))
		throw new ImageGenerationError(
			"Google image interaction did not complete.",
		);
	const images: GoogleImageResult["images"] = [];
	for (const step of response.steps) {
		if (step?.type !== "model_output") continue;
		for (const part of step.content ?? []) {
			if (part?.type !== "image") continue;
			if (
				(part.mime_type !== "image/png" && part.mime_type !== "image/jpeg") ||
				typeof part.data !== "string" ||
				part.data.length > Math.ceil((IMAGE_MAX_BYTES / 3) * 4)
			)
				throw new ImageGenerationError(
					"Google returned an unsupported image format or size.",
				);
			const bytes = Buffer.from(part.data, "base64");
			if (
				!bytes.length ||
				bytes.length > IMAGE_MAX_BYTES ||
				bytes.toString("base64") !== part.data
			)
				throw new ImageGenerationError(
					"Google returned malformed image bytes.",
				);
			images.push({ bytes, media_type: part.mime_type });
			if (images.length > MAX_GOOGLE_OUTPUT_IMAGES)
				throw new ImageGenerationError(
					"Google returned too many image outputs.",
				);
		}
	}
	if (!images.length)
		throw new ImageGenerationError("Google returned no final image.");
	const number = (v: unknown): number | undefined =>
		typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
	const inputTokens = number(response.usage?.total_input_tokens);
	const outputTokens = number(response.usage?.total_output_tokens);
	return {
		images,
		...(typeof response.model === "string"
			? { effective_model: response.model }
			: {}),
		...(inputTokens !== undefined || outputTokens !== undefined
			? {
					usage: {
						...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
						...(outputTokens !== undefined
							? { output_tokens: outputTokens }
							: {}),
					},
				}
			: {}),
	};
}

type GoogleImageAnnotationType = "base_image" | "mask";

function toGoogleImageBlock(
	reference: ImageReference,
	referenceType?: GoogleImageAnnotationType,
) {
	return {
		type: "image" as const,
		mime_type: reference.media_type,
		data: Buffer.from(reference.bytes).toString("base64"),
		...(referenceType
			? {
					annotations: [
						{
							type: "image_metadata" as const,
							reference_type: referenceType,
						},
					],
				}
			: {}),
	};
}

/**
 * Keep images[0..N-1] in exact 1-based user order; tag base_image and mask
 * via image_metadata annotations and place mask after extra references so
 * 1-based reference numbering matches OpenAI's separate mask field.
 */
function buildGoogleImageInput(
	prompt: string,
	references: ImageReference[],
	mask?: ImageReference,
) {
	if (!mask) {
		return [
			{ type: "text" as const, text: prompt },
			...references.map((reference) => toGoogleImageBlock(reference)),
		];
	}
	const [base, ...extraReferences] = references;
	return [
		toGoogleImageBlock(base, "base_image"),
		...extraReferences.map((reference) => toGoogleImageBlock(reference)),
		toGoogleImageBlock(mask, "mask"),
		{ type: "text" as const, text: prompt },
	];
}

/** Compute exact UTF-8 byte length of JSON.stringify(value) without allocating. */
export function jsonStringUtf8ByteLength(value: string): number {
	let bytes = 2; // opening and closing quotes
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (
			code === 0x22 || // "
			code === 0x5c || // \
			code === 0x08 || // \b
			code === 0x0c || // \f
			code === 0x0a || // \n
			code === 0x0d || // \r
			code === 0x09 // \t
		) {
			bytes += 2;
		} else if (code < 0x20) {
			bytes += 6; // \u00XX
		} else if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i++;
			} else {
				bytes += 6; // lone high surrogate -> \uXXXX
			}
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			bytes += 6; // lone low surrogate -> \uXXXX
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

export async function generateGoogleImage(
	route: GoogleImageRoute,
	prompt: string,
	references: ImageReference[],
	signal?: AbortSignal,
	fetcher: ImageFetch = fetch,
	options?: GoogleImageRequestOptions,
): Promise<GoogleImageResult> {
	const caps = getGoogleImageModelCapabilities(route.model);
	const effectiveOptions = options?.resolvedOptions ?? route.options;
	const size = (effectiveOptions.image_size ?? "1K") as GoogleImageSize;
	if (!caps.sizes.includes(size))
		throw new ImageGenerationError(
			`Selected Google image model does not support ${size}; no generation was attempted.`,
		);
	if (
		effectiveOptions.aspect_ratio !== undefined &&
		!caps.aspectRatios.includes(
			effectiveOptions.aspect_ratio as GoogleImageAspectRatio,
		)
	)
		throw new ImageGenerationError(
			`Selected Google image model does not support aspect_ratio "${effectiveOptions.aspect_ratio}"; no generation was attempted.`,
		);
	const mask = options?.mask;
	const background = options?.background;
	if (references.length + (mask ? 1 : 0) > 14)
		throw new ImageGenerationError(
			"Google image models accept at most 14 references.",
		);
	if ((background !== undefined || mask) && !caps.supportsEditControls)
		throw new ImageGenerationError(
			"Selected Google image model does not support background or mask editing; no generation was attempted.",
		);
	if (mask && !references.length)
		throw new ImageGenerationError(
			"Image mask editing requires at least one base image; no generation was attempted.",
		);
	if (background === "transparent" && effectiveOptions.output_format === "jpeg")
		throw new ImageGenerationError(
			"Transparent background cannot be combined with JPEG output format; no generation was attempted.",
		);
	const requestedFormat = (effectiveOptions.output_format ??
		(background === "transparent" ? "png" : undefined)) as
		| GoogleImageOutputFormat
		| undefined;
	if (requestedFormat && !caps.outputFormats.includes(requestedFormat))
		throw new ImageGenerationError(
			`Selected Google image model does not support explicit ${requestedFormat.toUpperCase()} output format; no generation was attempted.`,
		);
	const estimatedInlineBytes =
		jsonStringUtf8ByteLength(prompt) +
		4096 +
		references.reduce(
			(sum, ref) => sum + Math.ceil(ref.bytes.length / 3) * 4 + 256,
			0,
		) +
		(mask ? Math.ceil(mask.bytes.length / 3) * 4 + 256 : 0);
	if (estimatedInlineBytes > MAX_GOOGLE_INLINE_REQUEST_BYTES)
		throw new ImageGenerationError(
			"Google inline image request exceeds the 100 MB payload limit; no generation was attempted.",
		);
	signal?.throwIfAborted();
	const client = new GoogleGenAI({
		apiKey: route.apiKey,
		httpOptions: {
			fetch: (input, init) => boundedGoogleImageFetch(input, init, fetcher),
		},
	});
	const input = buildGoogleImageInput(prompt, references, mask);
	const responseFormat = {
		type: "image" as const,
		image_size: size,
		...(effectiveOptions.aspect_ratio
			? { aspect_ratio: effectiveOptions.aspect_ratio }
			: {}),
		...(requestedFormat ? { mime_type: `image/${requestedFormat}` } : {}),
		...(background ? { background } : {}),
	};
	// @google/genai@2.32.0 serializes interactions.create bodies verbatim to
	// v1beta/interactions, though its generated types predate Nano Banana 3's
	// background and image_metadata annotations fields.
	type CreateParams = Parameters<typeof client.interactions.create>[0];
	const timeoutMs =
		options?.timeoutMs ??
		(caps.supportsEditControls
			? GOOGLE_NANO_BANANA_3_TIMEOUT_MS
			: GOOGLE_IMAGE_TIMEOUT_MS);
	// @google/genai@2.32.0 skips timeout_ms whenever options.signal is present,
	// so combine caller cancellation and deadline explicitly via AbortSignal.any.
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const requestSignal = signal
		? AbortSignal.any([signal, timeoutSignal])
		: timeoutSignal;
	try {
		const response = await client.interactions.create(
			{
				model: route.model,
				store: false,
				automatic_continuation: false,
				input: input as CreateParams["input"],
				response_format: responseFormat as CreateParams["response_format"],
			},
			{
				signal: requestSignal,
				retries: { strategy: "none" },
				timeout_ms: timeoutMs,
			},
		);
		signal?.throwIfAborted();
		const parsed = parseGoogleImageInteraction(response);
		const requestedMime = requestedFormat
			? `image/${requestedFormat}`
			: undefined;
		if (
			requestedMime &&
			parsed.images.some((image) => image.media_type !== requestedMime)
		)
			throw new ImageGenerationError(
				"Google returned an image format different from the requested format; no conversion was performed.",
			);
		return parsed;
	} catch (error) {
		let current: unknown = error;
		for (let depth = 0; depth < 6 && current; depth++) {
			if (current instanceof ImageGenerationError) throw current;
			current =
				typeof current === "object" && "cause" in current
					? (current as { cause?: unknown }).cause
					: undefined;
		}
		if (signal?.aborted)
			throw new ImageGenerationError(
				"Google image request cancelled; usage may have been incurred.",
			);
		if (timeoutSignal.aborted)
			throw new ImageGenerationError(
				"Google image request timed out; usage may have been incurred.",
			);
		throw new ImageGenerationError(
			"Google image request failed; no fallback or automatic retry was attempted.",
		);
	}
}
