import {
	type ContentPart,
	defineTool,
	type Tool,
	type ToolContext,
	ToolPermissionDenied,
	type ToolPermissionHook,
} from "@codelia/core";
import type {
	ImageArtifactMetadata,
	ImageArtifactRef,
} from "@codelia/shared-types";
import {
	type ImageArtifactStore,
	ImageModelViewUnavailableError,
} from "@codelia/storage";
import { z } from "zod";
import { clipLine, partsResult, textResult } from "../tools/display-helpers";
import { prepareImageGeneration } from "./adapter";
import { type ImageFetch, ImageGenerationError } from "./http";
import {
	describeRouteCapabilities,
	GOOGLE_IMAGE_OUTPUT_FORMATS,
	IMAGE_QUALITIES,
	IMAGE_RESOLUTIONS,
	imageAspectRatioSchema,
	imageCallProviderOptionsSchema,
	imageResolutionSchema,
	OPENAI_IMAGE_SIZES,
} from "./options";
import {
	imageArtifactId as artifactId,
	IMAGE_REFERENCE_MAX_COUNT,
	type ImageSource,
	type ImageSourceReader,
	imageSourceSchema,
	resolveImageSources,
} from "./references";
import type { ImageRoute } from "./route";

const originalReference = ({
	artifact_id,
	sha256,
	media_type,
	byte_size,
	width,
	height,
}: ImageArtifactMetadata): ImageArtifactRef => ({
	artifact_id,
	sha256,
	media_type,
	byte_size,
	width,
	height,
});

const MODEL_INPUT_MAX_SIDE = 8_000;
const MODEL_INPUT_MAX_PIXELS = 20_000_000;
const MODEL_INPUT_MAX_BYTES = 32 * 1024 * 1024;

const exceedsModelInputDimensions = (m: ImageArtifactMetadata): boolean =>
	m.width > MODEL_INPUT_MAX_SIDE ||
	m.height > MODEL_INPUT_MAX_SIDE ||
	m.width * m.height > MODEL_INPUT_MAX_PIXELS;

const effectiveRefBytes = (ref: ImageArtifactRef): number =>
	ref.model_view?.byte_size ?? ref.byte_size;

const artifactProvenance = (m: ImageArtifactMetadata): string =>
	m.kind === "attachment"
		? "Source: user attachment (not generated)."
		: `Provider: ${m.provider}; requested model: ${m.requested_model}; effective model: ${m.effective_model ?? "unknown"}. Cost: ${m.usage?.cost_usd === undefined ? "unknown" : `${m.usage.cost_usd} USD`}.`;

const outputOnlyParts = (m: ImageArtifactMetadata): ContentPart[] => [
	{
		type: "text",
		text: `Image artifact: ${m.artifact_id}\n${m.width}x${m.height}, ${m.byte_size} bytes, ${m.media_type}\n${artifactProvenance(m)}\nPreview: /image-artifact ${m.artifact_id}\nOutput-only artifact: exceeds conversation model input limits (8000px per side, 20 MP, or 32 MiB), so no inline image was attached to conversation history. Use /image-artifact ${m.artifact_id} to preview or image_export to save to the workspace. Original is immutable.\n`,
	},
];

const imageParts = (
	m: ImageArtifactMetadata,
	ref: ImageArtifactRef,
): ContentPart[] => {
	if (
		exceedsModelInputDimensions(m) ||
		effectiveRefBytes(ref) > MODEL_INPUT_MAX_BYTES
	)
		return outputOnlyParts(m);
	return [
		{
			type: "text",
			text: `Image artifact: ${m.artifact_id}\n${m.width}x${m.height}, ${m.byte_size} bytes, ${m.media_type}\n${artifactProvenance(m)}\nPreview: /image-artifact ${m.artifact_id}\nUse image_inspect to revisit; image_generate images with type=artifact to edit. Original is immutable.${ref.model_view ? " Model input uses a fixed JPEG quality-90 view; inspect with original=true for exact pixels." : ""}\n`,
		},
		{ type: "image_ref", image_ref: ref },
	];
};
export function createImageTools(input: {
	store: ImageArtifactStore;
	route: ImageRoute | null;
	authorize: ToolPermissionHook;
	fetcher?: ImageFetch;
	readSource?: ImageSourceReader;
	readSourceForContext?: (ctx: ToolContext) => Promise<ImageSourceReader>;
	exportImage?: (
		outputPath: string,
		bytes: Buffer,
		mediaType: "image/png" | "image/jpeg",
		ctx: ToolContext,
	) => Promise<string>;
}): Tool[] {
	const tools: Tool[] = [
		defineTool({
			name: "image_inspect",
			description:
				"Revisit one saved image artifact in this workspace without generating or charging. Generated opaque images use a smaller fixed JPEG view by default. Use original=true for exact pixels or fine text; this does not replace earlier images. Attachments and transparent images keep originals. Artifacts exceeding 8000px/side, 20 MP, or 32 MiB are output-only (metadata text only, no inline model image).",
			input: z.object({
				artifact_id: artifactId.describe(
					"Saved codelia-image artifact id from a prior image result.",
				),
				original: z
					.boolean()
					.optional()
					.describe(
						"Use original pixels for this inspection instead of the generated-image JPEG view.",
					),
			}),
			formatCallDisplay: (args) => {
				const id =
					typeof args.artifact_id === "string" ? args.artifact_id.trim() : "";
				return {
					label: "ImageInspect",
					...(id
						? {
								summary: clipLine(id, 120),
								target: clipLine(id, 120),
								target_kind: "artifact" as const,
							}
						: {}),
					...(args.original === true ? { badges: ["original"] } : {}),
					category: "image",
				};
			},
			execute: async ({ artifact_id, original }) => {
				const { metadata } = await input.store.read(artifact_id);
				const summary = `Inspected ${artifact_id} (${metadata.width}x${metadata.height})`;
				if (exceedsModelInputDimensions(metadata))
					return partsResult(outputOnlyParts(metadata), {
						kind: "generic",
						summary: `${summary} (metadata only)`,
					});
				try {
					return partsResult(
						imageParts(
							metadata,
							await input.store.modelReference(artifact_id, original),
						),
						{ kind: "generic", summary },
					);
				} catch (error) {
					if (!(error instanceof ImageModelViewUnavailableError)) throw error;
					if (metadata.byte_size > MODEL_INPUT_MAX_BYTES)
						return partsResult(outputOnlyParts(metadata), {
							kind: "generic",
							summary: `${summary} (metadata only)`,
						});
					return partsResult(
						[
							...imageParts(metadata, originalReference(metadata)),
							{
								type: "text",
								text: "Warning: The JPEG model view helper is unavailable. This inspection uses the original pixels. Use image_inspect with original=true to request the original directly.",
							},
						],
						{ kind: "generic", summary: `${summary} (original pixels)` },
					);
				}
			},
		}),
	];
	const exportImage = input.exportImage;
	if (exportImage)
		tools.push(
			defineTool({
				name: "image_export",
				description:
					"Export immutable original PNG or JPEG bytes to a new matching-extension file in the runtime workspace. No generation or charge; never overwrites an existing file. Parent directory must exist. SSH paths remain runtime-host paths.",
				input: z.object({
					artifact_id: artifactId.describe("Saved image artifact id."),
					output_path: z
						.string()
						.min(1)
						.max(4096)
						.describe(
							"New .png, .jpg, or .jpeg file matching the artifact format inside the runtime workspace; parent directory must already exist.",
						),
				}),
				formatCallDisplay: (args) => {
					const outputPath =
						typeof args.output_path === "string" ? args.output_path.trim() : "";
					return {
						label: "ImageExport",
						...(outputPath
							? {
									summary: clipLine(outputPath, 160),
									target: clipLine(outputPath, 160),
									target_kind: "file" as const,
								}
							: {}),
						category: "image",
					};
				},
				execute: async (args, ctx) => {
					const raw = JSON.stringify(args);
					const decision = await input.authorize(
						{
							id: "codelia-image-export",
							type: "function",
							function: { name: "image_export", arguments: raw },
						},
						raw,
						ctx,
					);
					if (decision.decision !== "allow")
						throw new ToolPermissionDenied(decision);
					ctx.signal?.throwIfAborted();
					const { bytes, metadata } = await input.store.read(args.artifact_id);
					if (
						metadata.media_type !== "image/png" &&
						metadata.media_type !== "image/jpeg"
					)
						throw new ImageGenerationError(
							"Only PNG/JPEG originals can be exported. No conversion was performed.",
						);
					const exportedPath = await exportImage(
						args.output_path,
						bytes,
						metadata.media_type,
						ctx,
					);
					return textResult(
						`Image exported (runtime host path): ${exportedPath}\nOriginal artifact unchanged: ${args.artifact_id}`,
						{
							kind: "generic",
							summary: `Exported image to ${clipLine(exportedPath, 160)}`,
						},
					);
				},
			}),
		);
	const route = input.route;
	if (!route) return tools;
	const billing =
		route.authMode === "codex_oauth"
			? "current Codex OAuth account; image usage/limits apply; no public API-key billing fallback"
			: "chargeable image API; price unknown unless reported";
	let busy = false;
	tools.push(
		defineTool({
			name: "image_generate",
			description: `Generate or edit images using selected ${route.provider}/${route.model} (${route.endpoint}); ${billing}. Only use when the user requests images. Supply images explicitly; viewing an image does not select it. Returns immutable artifacts (and inline image inputs when <= 8000px/side, 20 MP, and 32 MiB; larger outputs such as 8K are saved as output-only artifacts). No automatic retry or fallback; timeout may consume usage. PNG/JPEG output max 128 MiB/24576px/70 MP. ${describeRouteCapabilities(route)}`,
			input: z
				.object({
					prompt: z
						.string()
						.trim()
						.min(1)
						.max(16000)
						.describe(
							"Image generation/edit instruction; refer to images by their 1-based order (mask is excluded from numbering) and describe what to preserve/change. Do not include credentials or unrelated private data.",
						),
					images: z
						.array(imageSourceSchema)
						.max(IMAGE_REFERENCE_MAX_COUNT)
						.optional()
						.describe(
							"Ordered reference images (URL/file/artifact); omit for text-only generation. Up to 16 total, further limited by route: Codex 5, Google 14, OpenRouter endpoint-specific. PNG/JPEG/WebP, max 128 MiB each/256 MiB combined, 24576px per side/70 MP. Original bytes are acquired after approval; failure aborts generation. Cannot combine with reference_artifact_ids.",
						),
					reference_artifact_ids: z
						.array(artifactId)
						.max(IMAGE_REFERENCE_MAX_COUNT)
						.optional()
						.describe(
							"Legacy artifact-only alternative to images, subject to the same route/count/byte limits. Do not combine with images; prefer images with type=artifact.",
						),
					aspect_ratio: imageAspectRatioSchema
						.optional()
						.describe(
							"Optional output aspect ratio ('auto' or 'W:H' such as '1:1', '16:9', '9:16', '3:2', '2:3'). Omit or use 'auto' for route default (clearing any configured static ratio). Validated against the active route before charging.",
						),
					resolution: imageResolutionSchema
						.optional()
						.describe(
							"Optional resolution tier ('512', '1K', '2K', '4K', '8K') for routes that support tiered sizes (Google, OpenRouter). Omit for route default (1K on Google). Request 4K/8K only when the user asks for high resolution; rejected on unsupported routes before charging.",
						),
					background: z
						.enum(["auto", "transparent", "opaque"])
						.optional()
						.describe(
							"Optional background mode for supported routes (public OpenAI API and Google gemini-nano-banana-3). Transparent outputs RGBA PNG (cannot combine with an effective Google output_format=jpeg); rejected on unsupported routes.",
						),
					mask: imageSourceSchema
						.optional()
						.describe(
							"Optional lossless PNG mask matching exact dimensions of the first image in images/reference_artifact_ids (excluded from 1-based images numbering; public OpenAI API and Google gemini-nano-banana-3 only; counts toward reference count and 256 MiB total). Not auto-converted: Google hard mask edits white (#FFFFFF) and preserves black (#000000) on an opaque base image (EXIF-rotated dimensions); OpenAI edits transparent pixels (alpha=0, under 4 MiB).",
						),
					provider_options: imageCallProviderOptionsSchema
						.optional()
						.describe(
							"Optional provider-specific per-call overrides namespaced by active provider (openai: size/quality; google: image_size/aspect_ratio/output_format; openrouter: quality/resolution/aspect_ratio). Foreign provider keys, conflicting values, and unsupported route options are rejected before charging.",
						),
				})
				.refine(
					(args) =>
						args.images === undefined ||
						args.reference_artifact_ids === undefined,
					"Provide images or reference_artifact_ids, not both",
				)
				.refine(
					(args) =>
						args.mask === undefined ||
						(args.images?.length ?? 0) > 0 ||
						(args.reference_artifact_ids?.length ?? 0) > 0,
					"mask requires at least one base image in images or reference_artifact_ids",
				),
			formatCallDisplay: (args) => {
				const prompt =
					typeof args.prompt === "string" ? args.prompt.trim() : "";
				const pickAllowed = (
					value: unknown,
					allowed: readonly string[],
				): string | undefined =>
					typeof value === "string" && allowed.includes(value)
						? value
						: undefined;
				const pickAspectRatio = (value: unknown): string | undefined =>
					typeof value === "string" &&
					imageAspectRatioSchema.safeParse(value).success
						? value
						: undefined;
				const badges: string[] = [];
				const poAll =
					args.provider_options && typeof args.provider_options === "object"
						? (args.provider_options as Record<
								string,
								Record<string, unknown> | undefined
							>)
						: undefined;
				const po = poAll?.[route.provider];
				const sizeBadge =
					route.provider === "openai"
						? pickAllowed(po?.size, OPENAI_IMAGE_SIZES)
						: route.provider === "google"
							? (pickAllowed(args.resolution, IMAGE_RESOLUTIONS) ??
								pickAllowed(po?.image_size, IMAGE_RESOLUTIONS))
							: (pickAllowed(args.resolution, IMAGE_RESOLUTIONS) ??
								pickAllowed(po?.resolution, IMAGE_RESOLUTIONS));
				if (sizeBadge) badges.push(sizeBadge);
				const ratioBadge =
					route.provider === "openai"
						? sizeBadge
							? undefined
							: pickAspectRatio(args.aspect_ratio)
						: (pickAspectRatio(args.aspect_ratio) ??
							pickAspectRatio(po?.aspect_ratio));
				if (ratioBadge) badges.push(ratioBadge);
				const formatBadge =
					route.provider === "google"
						? pickAllowed(po?.output_format, GOOGLE_IMAGE_OUTPUT_FORMATS)
						: undefined;
				if (formatBadge) badges.push(formatBadge);
				const qualityBadge =
					route.provider === "openai" || route.provider === "openrouter"
						? pickAllowed(po?.quality, IMAGE_QUALITIES)
						: undefined;
				if (qualityBadge) badges.push(`quality:${qualityBadge}`);
				const bgBadge = pickAllowed(args.background, ["transparent", "opaque"]);
				if (bgBadge) badges.push(bgBadge);
				return {
					label: "ImageGenerate",
					...(prompt ? { summary: clipLine(prompt, 160) } : {}),
					...(badges.length ? { badges } : {}),
					category: "image",
				};
			},
			execute: async (args, ctx) => {
				if (busy)
					throw new ImageGenerationError(
						"An image generation request is already active; wait for it rather than retrying.",
					);
				busy = true;
				try {
					// Place route identity and compact per-call options before images,
					// mask, and prompt so long URLs/paths/prompts never truncate
					// cost/size options out of approval previews.
					const {
						prompt: promptArg,
						images: imagesArg,
						reference_artifact_ids: referenceArtifactIdsArg,
						mask: maskArg,
						...compactOptions
					} = args;
					const raw = {
						provider: route.provider,
						requested_model: route.model,
						endpoint: route.endpoint,
						auth_mode: route.authMode,
						billing,
						...compactOptions,
						...(imagesArg !== undefined ? { images: imagesArg } : {}),
						...(referenceArtifactIdsArg !== undefined
							? { reference_artifact_ids: referenceArtifactIdsArg }
							: {}),
						...(maskArg !== undefined ? { mask: maskArg } : {}),
						prompt: promptArg,
					};
					const decision = await input.authorize(
						{
							id: "codelia-image-generation",
							type: "function",
							function: {
								name: "image_generate",
								arguments: JSON.stringify(raw),
							},
						},
						JSON.stringify(raw),
						ctx,
					);
					if (decision.decision !== "allow")
						throw new ToolPermissionDenied(decision);
					ctx.signal?.throwIfAborted();
					const sources: ImageSource[] =
						args.images ??
						(args.reference_artifact_ids ?? []).map((artifact_id) => ({
							type: "artifact",
							artifact_id,
						}));
					const requestOptions = {
						...(args.aspect_ratio !== undefined
							? { aspect_ratio: args.aspect_ratio }
							: {}),
						...(args.resolution !== undefined
							? { resolution: args.resolution }
							: {}),
						...(args.provider_options !== undefined
							? { provider_options: args.provider_options }
							: {}),
						...(args.background !== undefined
							? { background: args.background }
							: {}),
					};
					const generate = await prepareImageGeneration(
						route,
						sources.length,
						ctx.signal,
						input.fetcher,
						{
							...requestOptions,
							...(args.mask !== undefined ? { hasMask: true } : {}),
						},
					);
					const allSources = args.mask ? [...sources, args.mask] : sources;
					const resolved = await resolveImageSources(
						allSources,
						input.store,
						(await input.readSourceForContext?.(ctx)) ?? input.readSource,
						ctx.signal,
					);
					const mask = args.mask ? resolved.pop() : undefined;
					const references = resolved;
					const ids = allSources.flatMap((source) =>
						source.type === "artifact" ? [source.artifact_id] : [],
					);
					const result = await generate(args.prompt, references, {
						...requestOptions,
						...(mask ? { mask } : {}),
					});
					ctx.signal?.throwIfAborted();
					const outputs = result.images ?? [
						{
							bytes: result.bytes,
							media_type: result.media_type ?? "image/png",
						},
					];
					const parts: ContentPart[] = [];
					for (const output of outputs) {
						const metadata = await input.store.save(
							output.bytes,
							{
								provider: route.provider,
								requested_model: route.model,
								endpoint: route.endpoint,
								parent_artifact_ids: ids,
								...(result.effective_model
									? { effective_model: result.effective_model }
									: {}),
								...(result.usage ? { usage: result.usage } : {}),
							},
							output.media_type,
						);
						if (exceedsModelInputDimensions(metadata)) {
							parts.push(...outputOnlyParts(metadata));
							continue;
						}
						try {
							parts.push(
								...imageParts(
									metadata,
									await input.store.modelReference(metadata.artifact_id),
								),
							);
						} catch {
							if (metadata.byte_size > MODEL_INPUT_MAX_BYTES) {
								parts.push(...outputOnlyParts(metadata));
							} else {
								parts.push(
									...imageParts(metadata, originalReference(metadata)),
								);
								parts.push({
									type: "text",
									text: "JPEG model view could not be prepared. Generation succeeded and the original is saved; this new reference uses original pixels. Do not regenerate.",
								});
							}
						}
					}
					return partsResult(parts, {
						kind: "generic",
						summary: `Generated ${outputs.length} image${outputs.length === 1 ? "" : "s"}`,
					});
				} catch (error) {
					if (
						error instanceof ToolPermissionDenied ||
						error instanceof ImageGenerationError
					)
						throw error;
					throw new ImageGenerationError(
						"Image generation or artifact persistence failed. No fallback or automatic retry was attempted; the provider may already have charged. Check runtime storage and selected route.",
					);
				} finally {
					busy = false;
				}
			},
		}),
	);
	return tools;
}
