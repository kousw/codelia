import { containsReviewCredential } from "../permissions/review-privacy";

export const HOOK_MAX_STDIN_BYTES = 128 * 1024;
export const HOOK_MAX_TOOL_RESPONSE_BYTES = 64 * 1024;
export const HOOK_MAX_NOTIFICATION_TITLE_BYTES = 512;
export const HOOK_MAX_NOTIFICATION_MESSAGE_BYTES = 4 * 1024;
export const HOOK_MAX_FEEDBACK_PER_HOOK_BYTES = 4 * 1024;
export const HOOK_MAX_FEEDBACK_TOTAL_BYTES = 8 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const sliceUtf8Boundary = (value: string, maxBytes: number): string => {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(value, "utf8");
	if (buf.length <= maxBytes) return value;
	const sliced = buf.subarray(0, maxBytes);
	// Locate the start byte of the final UTF-8 code point in `sliced`.
	let lastCharStart = sliced.length - 1;
	while (lastCharStart > 0 && (sliced[lastCharStart] & 0xc0) === 0x80) {
		lastCharStart -= 1;
	}
	let end = sliced.length;
	if (lastCharStart >= 0 && (sliced[lastCharStart] & 0x80) !== 0) {
		const lead = sliced[lastCharStart];
		const expectedLen =
			(lead & 0xe0) === 0xc0
				? 2
				: (lead & 0xf0) === 0xe0
					? 3
					: (lead & 0xf8) === 0xf0
						? 4
						: 1;
		if (sliced.length - lastCharStart < expectedLen) {
			end = lastCharStart;
		}
	}
	return sliced.subarray(0, end).toString("utf8");
};

export const clipUtf8 = (value: string, maxBytes: number): string => {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	const suffix = "...[truncated]";
	const suffixBytes = Buffer.byteLength(suffix, "utf8");
	if (maxBytes <= suffixBytes) {
		return sliceUtf8Boundary(value, maxBytes);
	}
	return `${sliceUtf8Boundary(value, maxBytes - suffixBytes)}${suffix}`;
};

const isUnsafeControlOrBidiChar = (code: number): boolean =>
	// C0 controls (except \t and \n), DEL, C1 controls (including U+009B CSI)
	(code < 0x20 && code !== 0x09 && code !== 0x0a) ||
	code === 0x7f ||
	(code >= 0x80 && code <= 0x9f) ||
	// Unicode bidi marks/overrides/isolates
	code === 0x061c ||
	code === 0x200e ||
	code === 0x200f ||
	(code >= 0x202a && code <= 0x202e) ||
	(code >= 0x2066 && code <= 0x2069);

const stripUnsafeControlChars = (value: string): string => {
	let out = "";
	for (const char of value) {
		const code = char.codePointAt(0) ?? 0;
		if (!isUnsafeControlOrBidiChar(code)) {
			out += char;
		}
	}
	return out;
};

export const sanitizeFeedbackText = (
	raw: string | undefined,
	maxBytes: number,
): string | undefined => {
	if (!raw) return undefined;
	const cleaned = stripUnsafeControlChars(raw).trim();
	if (!cleaned) return undefined;
	if (containsReviewCredential(cleaned)) {
		return clipUtf8("[redacted: potential credential material]", maxBytes);
	}
	return clipUtf8(cleaned, maxBytes);
};

export const sanitizeToolResponse = (
	value: string,
	maxBytes: number,
): string => {
	if (containsReviewCredential(value)) {
		return "[redacted: potential credential material]";
	}
	return clipUtf8(value, maxBytes);
};

export const parseToolInputObject = (
	rawArgs: string,
): Record<string, unknown> => {
	try {
		const parsed: unknown = JSON.parse(rawArgs);
		if (isRecord(parsed)) return parsed;
	} catch {
		// Fall through to raw wrapper when arguments are not a JSON object.
	}
	return { _raw: rawArgs };
};

/**
 * Compact only oversized string leaf values while preserving complete object
 * keys and array cardinality (never drops paths or elements).
 */
const compactStringLeaves = (
	value: unknown,
	maxStringBytes: number,
): { value: unknown; truncated: boolean } => {
	if (typeof value === "string") {
		if (Buffer.byteLength(value, "utf8") <= maxStringBytes) {
			return { value, truncated: false };
		}
		return { value: clipUtf8(value, maxStringBytes), truncated: true };
	}
	if (Array.isArray(value)) {
		let truncated = false;
		const items = value.map((item) => {
			const next = compactStringLeaves(item, maxStringBytes);
			if (next.truncated) truncated = true;
			return next.value;
		});
		return { value: items, truncated };
	}
	if (isRecord(value)) {
		let truncated = false;
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			const next = compactStringLeaves(entry, maxStringBytes);
			if (next.truncated) truncated = true;
			out[key] = next.value;
		}
		return { value: out, truncated };
	}
	return { value, truncated: false };
};

export const serializeHookPayload = (
	payload: Record<string, unknown>,
	maxBytes: number = HOOK_MAX_STDIN_BYTES,
): { ok: true; json: string } | { ok: false; code: string } => {
	const raw = JSON.stringify(payload);
	if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
		return { ok: true, json: raw };
	}

	if ("tool_input" in payload) {
		for (const maxStringBytes of [1024, 128] as const) {
			const compacted = compactStringLeaves(payload.tool_input, maxStringBytes);
			const nextPayload: Record<string, unknown> = {
				...payload,
				tool_input: compacted.value,
				...(compacted.truncated ? { tool_input_truncated: true } : {}),
			};
			if (
				typeof nextPayload.tool_response === "string" &&
				Buffer.byteLength(nextPayload.tool_response, "utf8") > 8 * 1024
			) {
				nextPayload.tool_response = clipUtf8(
					nextPayload.tool_response,
					8 * 1024,
				);
			}
			const serialized = JSON.stringify(nextPayload);
			if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
				return { ok: true, json: serialized };
			}
		}
	}

	return { ok: false, code: "stdin_payload_too_large" };
};
