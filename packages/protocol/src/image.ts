import { ImageArtifactMetadataSchema } from "@codelia/shared-types";
import { z } from "zod";

export const ImageModelModeSchema = z
	.enum(["off", "builtin", "custom"])
	.meta({ id: "ImageModelMode" });

export const ImageModelGetParamsSchema = z
	.object({})
	.meta({ id: "ImageModelGetParams" });

export const ImageModelConfigureParamsSchema = z
	.strictObject({
		/** Omitted (with no other field) opens the interactive picker. */
		mode: ImageModelModeSchema.optional(),
		provider: z.enum(["openai", "openrouter", "google"]).optional(),
		model: z.string().optional(),
		/** OpenRouter endpoint to pin. */
		endpoint: z.string().optional(),
		api_key_env: z.string().optional(),
		/** Google only (`8K` requires `gemini-nano-banana-3`). */
		image_size: z.enum(["1K", "2K", "4K", "8K"]).optional(),
		/** Google only. */
		aspect_ratio: z.string().optional(),
		/** Google only (`png` requires `gemini-nano-banana-3`). */
		output_format: z.enum(["png", "jpeg"]).optional(),
	})
	.meta({ id: "ImageModelConfigureParams" });
export type ImageModelConfigureParams = z.infer<
	typeof ImageModelConfigureParamsSchema
>;

export const ImageModelStatusSchema = z
	.object({
		auth_mode: z.enum(["api_key", "codex_oauth"]).optional(),
		requested_mode: ImageModelModeSchema,
		state: z.enum(["disabled", "available", "unavailable"]),
		message: z.string(),
		provider: z.string().optional(),
		requested_model: z.string().optional(),
		endpoint: z.string().optional(),
	})
	.meta({ id: "ImageModelStatus" });
export type ImageModelStatus = z.infer<typeof ImageModelStatusSchema>;

/**
 * The saved route's status, or only `message` when the user left the
 * settings unchanged.
 */
export const ImageModelConfigureResultSchema = ImageModelStatusSchema.partial()
	.required({ message: true })
	.meta({ id: "ImageModelConfigureResult" });
export type ImageModelConfigureResult = z.infer<
	typeof ImageModelConfigureResultSchema
>;

export const ImageArtifactGetParamsSchema = z
	.strictObject({
		artifact_id: z.string(),
		/**
		 * Read the artifact from this session's recorded workspace image store
		 * instead of the runtime's current one (gated by
		 * `supports_image_artifact_session_scope`). The artifact must belong to
		 * that session; otherwise the request fails with
		 * `ImageArtifactGetErrorData`.
		 */
		session_id: z.string().optional(),
	})
	.meta({ id: "ImageArtifactGetParams" });
export type ImageArtifactGetParams = z.infer<
	typeof ImageArtifactGetParamsSchema
>;

export const ImageArtifactGetResultSchema = z
	.object({
		metadata: ImageArtifactMetadataSchema,
		/** Bounded inline PNG for local/SSH clients; never a runtime-host path. */
		data_url: z.string(),
	})
	.meta({ id: "ImageArtifactGetResult" });
export type ImageArtifactGetResult = z.infer<
	typeof ImageArtifactGetResultSchema
>;

export const ImageArtifactGetErrorDataSchema = z
	.object({
		reason: z.enum([
			"session_not_found",
			"session_workspace_unknown",
			"artifact_unavailable",
		]),
	})
	.meta({
		id: "ImageArtifactGetErrorData",
		description:
			"Why a session-scoped `image.artifact.get` (with `session_id`) was refused. Sent only for requests that carry `session_id`; clients branch on `reason`, not on the JSON-RPC error code. `artifact_unavailable` covers a missing or corrupt artifact, one owned by another session, and one the session's history does not reference.",
	});
export type ImageArtifactGetErrorData = z.infer<
	typeof ImageArtifactGetErrorDataSchema
>;
