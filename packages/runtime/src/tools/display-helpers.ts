import type {
	ContentPart,
	ToolPermissionDecision,
	ToolResult,
	ToolResultDisplay,
} from "@codelia/core";
import type { ToolResultDisplayPermissionDenied } from "@codelia/shared-types";

const MODEL_DIRECTIVE_SENTENCE_PATTERN =
	/(?:^|\s+)(?:Do not (?:repeat|retry|pursue|call|attempt|bypass|work around)|Wait for the user|Ask the user before)[^.!?\n]*[.!?]?/gi;

const REVIEW_EVIDENCE_CODE_PATTERN = /(?:^|:\s*)review_evidence_/i;
const REVIEW_PREFIX_PATTERN =
	/^(?:confirmation_required:\s*)?(?:review_denied|review_not_delegated|review_evidence_[a-z_]+|review_unavailable|review_inconclusive|review_user_decision_required):\s*/i;
const EARLIER_OMITTED_MARKER = "... (earlier output omitted) ...";

/** Collapse whitespace to a single line and clip to `maxChars` code points. */
export const clipLine = (text: string, maxChars = 200): string => {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (!normalized || maxChars <= 0) return "";
	const chars = Array.from(normalized);
	if (chars.length <= maxChars) return normalized;
	if (maxChars <= 3) return chars.slice(0, maxChars).join("");
	return `${chars.slice(0, maxChars - 3).join("")}...`;
};

const clipUtf8ToBytes = (value: string, maxBytes: number): string => {
	if (maxBytes <= 0 || !value) return "";
	let out = "";
	let used = 0;
	for (const ch of value) {
		const chBytes = Buffer.byteLength(ch, "utf8");
		if (used + chBytes > maxBytes) break;
		out += ch;
		used += chBytes;
	}
	return out;
};

const boundLinesByBytes = (
	lines: readonly string[],
	maxBytes: number,
	preferTail: boolean,
	maxLines?: number,
): { lines: string[]; truncated: boolean } => {
	if (preferTail) {
		const kept: string[] = [];
		let usedBytes = 0;
		const markerBytes = Buffer.byteLength(EARLIER_OMITTED_MARKER, "utf8");
		for (let i = lines.length - 1; i >= 0; i -= 1) {
			const line = lines[i] ?? "";
			const sep = kept.length > 0 ? 1 : 0;
			const lineBytes = Buffer.byteLength(line, "utf8");
			if (usedBytes + sep + lineBytes <= maxBytes) {
				kept.push(line);
				usedBytes += sep + lineBytes;
				continue;
			}
			const remaining = maxBytes - usedBytes - sep;
			if (kept.length === 0 && remaining > 3) {
				kept.push(`${clipUtf8ToBytes(line, remaining - 3)}...`);
			}
			const result = kept.reverse();
			const hasInlineOmission = result.some(
				(entry) => entry.startsWith("... (") && entry.endsWith("omitted) ..."),
			);
			if (
				!hasInlineOmission &&
				result.length > 0 &&
				(maxLines === undefined || result.length < maxLines) &&
				usedBytes + 1 + markerBytes <= maxBytes
			) {
				result.unshift(EARLIER_OMITTED_MARKER);
			}
			return { lines: result, truncated: true };
		}
		return { lines: kept.reverse(), truncated: false };
	}

	const kept: string[] = [];
	let usedBytes = 0;
	for (const line of lines) {
		const sep = kept.length > 0 ? 1 : 0;
		const lineBytes = Buffer.byteLength(line, "utf8");
		if (usedBytes + sep + lineBytes <= maxBytes) {
			kept.push(line);
			usedBytes += sep + lineBytes;
			continue;
		}
		const remaining = maxBytes - usedBytes - sep;
		if (remaining > 3) {
			kept.push(`${clipUtf8ToBytes(line, remaining - 3)}...`);
		}
		return { lines: kept, truncated: true };
	}
	return { lines: kept, truncated: false };
};

/**
 * Bound multi-line preview text by line count and UTF-8 byte size.
 * Uses head+tail selection when `maxLines >= 6` so trailing build/test errors stay visible.
 */
export const previewLines = (
	text: string,
	maxLines: number,
	maxBytes: number,
): { text: string; truncated: boolean } => {
	const cleaned = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
	if (!cleaned) {
		return { text: "", truncated: false };
	}
	const lines = cleaned.split("\n");
	const totalBytes = Buffer.byteLength(cleaned, "utf8");
	if (lines.length <= maxLines && totalBytes <= maxBytes) {
		return { text: cleaned, truncated: false };
	}

	let candidate: string[];
	let lineTruncated = false;
	const useHeadTail = maxLines >= 6;
	if (lines.length > maxLines && useHeadTail) {
		// Reserve one line for the middle omission marker so output never exceeds maxLines.
		const contentBudget = maxLines - 1;
		const headCount = Math.max(1, Math.floor(contentBudget / 3));
		const tailCount = Math.max(1, contentBudget - headCount);
		const omitted = lines.length - headCount - tailCount;
		candidate = [
			...lines.slice(0, headCount),
			`... (${omitted} lines omitted) ...`,
			...lines.slice(lines.length - tailCount),
		];
		lineTruncated = true;
	} else if (lines.length > maxLines) {
		candidate = lines.slice(0, maxLines);
		lineTruncated = true;
	} else {
		candidate = lines;
	}

	const bounded = boundLinesByBytes(candidate, maxBytes, useHeadTail, maxLines);
	return {
		text: bounded.lines.join("\n"),
		truncated: lineTruncated || bounded.truncated,
	};
};

/** Format an HTTP(S) URL for UI display with credentials, query, and fragment removed. */
export const compactDisplayUrl = (rawUrl: string, maxChars = 160): string => {
	const trimmed = rawUrl.trim();
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return "(unsupported url)";
		}
		const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
		return clipLine(`${parsed.host}${pathname}`, maxChars);
	} catch {
		return "(invalid url)";
	}
};

export const formatByteSize = (bytes: number): string => {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

export const formatDurationMs = (ms: number): string => {
	if (!Number.isFinite(ms) || ms < 0) return "0ms";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
};

export const stripModelDirectiveSentences = (reason: string): string => {
	const stripped = reason
		.replace(MODEL_DIRECTIVE_SENTENCE_PATTERN, " ")
		.replace(/\s+/g, " ")
		.trim();
	return stripped || clipLine(reason, 200);
};

export const textResult = (
	text: string,
	display: ToolResultDisplay,
	displayIsError?: boolean,
): ToolResult => ({
	type: "text",
	text,
	display,
	...(displayIsError ? { display_is_error: true } : {}),
});

export const jsonResult = (
	value: unknown,
	display: ToolResultDisplay,
	displayIsError?: boolean,
): ToolResult => ({
	type: "json",
	value,
	display,
	...(displayIsError ? { display_is_error: true } : {}),
});

export const partsResult = (
	parts: ContentPart[],
	display: ToolResultDisplay,
	displayIsError?: boolean,
): ToolResult => ({
	type: "parts",
	parts,
	display,
	...(displayIsError ? { display_is_error: true } : {}),
});

const BARE_PERMISSION_REASON_CODES = new Set([
	"user_denied",
	"confirmation_required",
	"review_denied",
	"review_inconclusive",
	"review_unavailable",
	"review_not_delegated",
	"review_user_decision_required",
]);

export const buildPermissionDeniedDisplay = (
	toolName: string,
	decision: ToolPermissionDecision,
): ToolResultDisplayPermissionDenied => {
	const rawReason = decision.reason?.trim() ?? "";
	const isClarification =
		decision.clarification !== undefined ||
		rawReason === "review_user_decision_required" ||
		rawReason.startsWith("review_user_decision_required:");
	const isReviewEvidence = REVIEW_EVIDENCE_CODE_PATTERN.test(rawReason);
	const isReviewHeld =
		!isClarification &&
		(isReviewEvidence ||
			rawReason === "review_inconclusive" ||
			rawReason.startsWith("review_inconclusive:") ||
			rawReason === "review_unavailable" ||
			rawReason.startsWith("review_unavailable:") ||
			rawReason === "review_not_delegated" ||
			rawReason.startsWith("review_not_delegated:"));
	const isReviewDenied =
		rawReason === "review_denied" || rawReason.startsWith("review_denied:");
	const isConfirmationRequired = rawReason === "confirmation_required";
	const category: ToolResultDisplayPermissionDenied["category"] =
		isClarification
			? "clarification_required"
			: isReviewHeld
				? "review_held"
				: "denied";
	const summary = isClarification
		? "Clarification required"
		: isReviewEvidence && toolName === "shell"
			? "Shell: command held before review"
			: isReviewHeld
				? "Auto approve could not decide"
				: isReviewDenied
					? "Auto approve denied"
					: isConfirmationRequired
						? "Confirmation required"
						: "Permission denied";
	const strippedReason = BARE_PERMISSION_REASON_CODES.has(rawReason)
		? ""
		: rawReason.replace(REVIEW_PREFIX_PATTERN, "");
	const cleanedReason = strippedReason
		? stripModelDirectiveSentences(strippedReason)
		: "";
	// Preserve the original tool_call summary (target file/tool/command) by default,
	// only replacing it when shell review evidence flagged potentially sensitive content.
	const preserveCallSummary = !(toolName === "shell" && isReviewEvidence);
	return {
		kind: "permission_denied",
		summary,
		...(cleanedReason ? { reason: clipLine(cleanedReason, 240) } : {}),
		category,
		...(preserveCallSummary ? { preserve_call_summary: true } : {}),
	};
};
