import type { SessionRecord } from "@codelia/core";
import {
	type UserMessageImagePart,
	UserMessageImagePartSchema,
} from "@codelia/shared-types";

/**
 * Inline image bytes replayed per user message. Kept well below the
 * `ClientConnection` 16 MiB queued-bytes cap so one replayed message cannot
 * force a `resync_required` disconnect on a backpressured transport.
 */
export const MAX_REPLAYED_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

const RASTER_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,/;
const IMAGE_ARTIFACT_ID = /^codelia-image-[0-9a-f-]{36}$/;

export type ReplayedUserMessage = {
	content: string;
	/** Empty unless images were requested. */
	images: UserMessageImagePart[];
};

type RunStartInput = Extract<SessionRecord, { type: "run.start" }>["input"];

/**
 * Replayable image of a persisted input part: an `image_ref` artifact (from
 * run admission or an uploaded image attachment) or an inline raster data URL.
 * Remote/other URLs and malformed parts are not replayed; the text
 * placeholder stays.
 */
const projectUserImage = (part: unknown): UserMessageImagePart | null => {
	const parsed = UserMessageImagePartSchema.safeParse(part);
	if (!parsed.success) return null;
	const image = parsed.data;
	if (image.type === "image_ref")
		return IMAGE_ARTIFACT_ID.test(image.image_ref.artifact_id) ? image : null;
	return RASTER_DATA_URL.test(image.image_url.url) ? image : null;
};

/**
 * Builds the replayed `hidden_user_message` for a persisted `run.start`
 * input. `content` always renders images as `[image]` and files as
 * `[File: name]`; `images` is filled only when `includeImages` is set.
 */
export const runStartInputToHiddenMessage = (
	input: RunStartInput | undefined,
	includeImages: boolean,
): ReplayedUserMessage => {
	const images: UserMessageImagePart[] = [];
	if (!input) return { content: "", images };
	if (input.type === "text") return { content: input.text, images };
	if (!Array.isArray(input.parts)) return { content: "", images };
	let message = "";
	let inlineBytes = 0;
	const addImage = (part: unknown) => {
		if (!includeImages) return;
		const image = projectUserImage(part);
		if (!image) return;
		if (image.type === "image_url") {
			inlineBytes += image.image_url.url.length;
			if (inlineBytes > MAX_REPLAYED_INLINE_IMAGE_BYTES) return;
		}
		images.push(image);
	};
	for (const part of input.parts) {
		if (!part || typeof part !== "object") continue;
		if (part.type === "text") {
			message += part.text;
			continue;
		}
		if (part.type === "attachment_ref") {
			const name = part.attachment_ref?.display_name;
			message += typeof name === "string" ? `[File: ${name}]` : "[file]";
			if (part.image_ref)
				addImage({ type: "image_ref", image_ref: part.image_ref });
			continue;
		}
		if (part.type === "image_url" || part.type === "image_ref") {
			message += "[image]";
			addImage(part);
		}
	}
	return { content: message, images };
};
