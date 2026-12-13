import crypto from "node:crypto";
import type { ContentPart, Tool, ToolContext, ToolResult } from "@codelia/core";
import type { JSONSchema7 } from "json-schema";
import type { ResolvedMcpServerConfig } from "../config";
import { clipLine, previewLines } from "../tools/display-helpers";
import type { McpClient } from "./client";

const MAX_SCHEMA_SIZE_BYTES = 64 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 100_000;
const MAX_TOOLS_LIST_PAGES = 100;
const MAX_MCP_BINARY_BYTES = 5 * 1024 * 1024;
const MAX_MCP_TOTAL_BINARY_BYTES = 10 * 1024 * 1024;
const MAX_MCP_BINARY_PARTS = 4;

type McpBinaryBudget = {
	parts: number;
	bytes: number;
};

type SupportedImageMediaType =
	| "image/png"
	| "image/jpeg"
	| "image/webp"
	| "image/gif";

const SUPPORTED_IMAGE_MEDIA_TYPES = new Set<SupportedImageMediaType>([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

const normalizeImageMediaType = (
	value: unknown,
): SupportedImageMediaType | null => {
	if (typeof value !== "string") return null;
	const normalized = value.split(";")[0]?.trim().toLowerCase() ?? "";
	if (normalized === "image/jpg") return "image/jpeg";
	return SUPPORTED_IMAGE_MEDIA_TYPES.has(normalized as SupportedImageMediaType)
		? (normalized as SupportedImageMediaType)
		: null;
};

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const normalizeValidatedBase64 = (
	raw: string,
): { data: string; bytes: number } | null => {
	const cleaned = raw.replace(/\s+/g, "");
	if (!cleaned || cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
		return null;
	}
	const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
	const bytes = Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
	if (bytes === 0) return null;
	return { data: cleaned, bytes };
};

const estimateBase64Bytes = (base64: string): number => {
	const cleaned = base64.replace(/\s+/g, "");
	if (!cleaned) return 0;
	const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
};

const reserveBinaryBudget = (
	budget: McpBinaryBudget,
	bytes: number,
): boolean => {
	if (bytes > MAX_MCP_BINARY_BYTES) return false;
	if (budget.parts + 1 > MAX_MCP_BINARY_PARTS) return false;
	if (budget.bytes + bytes > MAX_MCP_TOTAL_BINARY_BYTES) return false;
	budget.parts += 1;
	budget.bytes += bytes;
	return true;
};

export type McpToolDescriptor = {
	name: string;
	description?: string;
	inputSchema?: unknown;
	annotations?: Record<string, unknown>;
};

export type McpToolIdentity = Readonly<{
	serverId: string;
	toolName: string;
	publicName: string;
	serverSource: "global" | "project";
}>;

const mcpToolIdentities = new WeakMap<Tool, McpToolIdentity>();

export const getMcpToolIdentity = (tool: Tool): McpToolIdentity | undefined =>
	mcpToolIdentities.get(tool);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isMcpToolDescriptor = (value: unknown): value is McpToolDescriptor =>
	isRecord(value) && typeof value.name === "string";

const toSlug = (value: string): string => {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9_]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return slug || "tool";
};

const hash8 = (value: string): string =>
	crypto.createHash("sha256").update(value).digest("hex").slice(0, 8);

const clampToolName = (value: string): string => {
	if (value.length <= 63) return value;
	return value.slice(0, 63);
};

export const buildToolName = (serverId: string, toolName: string): string => {
	const serverSlug = toSlug(serverId);
	const toolSlug = toSlug(toolName);
	const fingerprint = hash8(`${serverId}:${toolName}`);
	const maxPrefixLength = 63 - (fingerprint.length + 1);
	const prefix = `mcp_${serverSlug}_${toolSlug}`.slice(0, maxPrefixLength);
	return clampToolName(`${prefix}_${fingerprint}`);
};

const fallbackSchema = (): JSONSchema7 => ({
	type: "object",
	additionalProperties: true,
});

export const normalizeSchema = (value: unknown): JSONSchema7 => {
	if (!isRecord(value)) return fallbackSchema();
	let encoded = "";
	try {
		encoded = JSON.stringify(value);
	} catch {
		return fallbackSchema();
	}
	if (!encoded || encoded.length > MAX_SCHEMA_SIZE_BYTES) {
		return fallbackSchema();
	}
	return value as JSONSchema7;
};

const convertMcpContentItem = (
	value: unknown,
	budget: McpBinaryBudget,
): { part: ContentPart; display: string } => {
	if (typeof value === "string") {
		return { part: { type: "text", text: value }, display: value };
	}
	if (!isRecord(value)) {
		const text = JSON.stringify(value) ?? String(value);
		return { part: { type: "text", text }, display: text };
	}
	const itemType = typeof value.type === "string" ? value.type : "";
	if (itemType === "image" && typeof value.data === "string") {
		const rawMime =
			typeof value.mimeType === "string"
				? value.mimeType
				: typeof value.mime_type === "string"
					? value.mime_type
					: "";
		const mediaType = normalizeImageMediaType(rawMime);
		const validated = normalizeValidatedBase64(value.data);
		const approxBytes = validated?.bytes ?? estimateBase64Bytes(value.data);
		if (
			mediaType &&
			validated &&
			reserveBinaryBudget(budget, validated.bytes)
		) {
			return {
				part: {
					type: "image_url",
					image_url: {
						url: `data:${mediaType};base64,${validated.data}`,
						media_type: mediaType,
					},
				},
				display: `[MCP image: ${mediaType}, ${validated.bytes} bytes]`,
			};
		}
		const placeholder = `[MCP image omitted: ${rawMime || "unknown"}, ${approxBytes} bytes]`;
		return { part: { type: "text", text: placeholder }, display: placeholder };
	}
	if (itemType === "audio" && typeof value.data === "string") {
		const rawMime =
			typeof value.mimeType === "string"
				? value.mimeType
				: typeof value.mime_type === "string"
					? value.mime_type
					: "audio/*";
		const approxBytes = estimateBase64Bytes(value.data);
		const placeholder = `[MCP audio: ${rawMime}, ${approxBytes} bytes]`;
		return { part: { type: "text", text: placeholder }, display: placeholder };
	}
	if (itemType === "resource" && isRecord(value.resource)) {
		const resource = value.resource;
		const uri = typeof resource.uri === "string" ? resource.uri : undefined;
		const rawMime =
			typeof resource.mimeType === "string"
				? resource.mimeType
				: typeof resource.mime_type === "string"
					? resource.mime_type
					: "";
		if (typeof resource.text === "string") {
			const text = uri
				? `[MCP resource: ${uri}]\n${resource.text}`
				: resource.text;
			return { part: { type: "text", text }, display: text };
		}
		if (typeof resource.blob === "string") {
			const validated = normalizeValidatedBase64(resource.blob);
			const approxBytes =
				validated?.bytes ?? estimateBase64Bytes(resource.blob);
			const imageMediaType = normalizeImageMediaType(rawMime);
			if (
				imageMediaType &&
				validated &&
				reserveBinaryBudget(budget, validated.bytes)
			) {
				return {
					part: {
						type: "image_url",
						image_url: {
							url: `data:${imageMediaType};base64,${validated.data}`,
							media_type: imageMediaType,
						},
					},
					display: `[MCP resource image: ${uri ?? imageMediaType}, ${validated.bytes} bytes]`,
				};
			}
			const normalizedMime = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
			if (
				normalizedMime === "application/pdf" &&
				validated &&
				reserveBinaryBudget(budget, validated.bytes)
			) {
				return {
					part: {
						type: "document",
						source: {
							data: validated.data,
							media_type: "application/pdf",
						},
					},
					display: `[MCP resource document: ${uri ?? "document.pdf"}, ${validated.bytes} bytes]`,
				};
			}
			const placeholder = `[MCP resource omitted: ${uri ?? "embedded"} (${rawMime || "application/octet-stream"}, ${approxBytes} bytes)]`;
			return {
				part: { type: "text", text: placeholder },
				display: placeholder,
			};
		}
	}
	if (typeof value.text === "string") {
		return { part: { type: "text", text: value.text }, display: value.text };
	}
	let text: string;
	try {
		text = JSON.stringify(value);
	} catch {
		text = String(value);
	}
	return { part: { type: "text", text }, display: text };
};

const truncateText = (value: string, maxChars: number): string => {
	if (value.length <= maxChars) return value;
	return `${value.slice(0, maxChars)}\n[truncated]`;
};

const convertMcpToolResult = (
	value: unknown,
): { result: ToolResult; errorText: string } => {
	if (typeof value === "string") {
		const text = truncateText(value, MAX_TOOL_OUTPUT_CHARS);
		return {
			result: { type: "text", text: text || "(empty result)" },
			errorText: text,
		};
	}
	if (!isRecord(value)) {
		let text: string;
		try {
			text = JSON.stringify(value);
		} catch {
			text = String(value);
		}
		const truncated = truncateText(text, MAX_TOOL_OUTPUT_CHARS);
		return {
			result: { type: "text", text: truncated || "(empty result)" },
			errorText: truncated,
		};
	}

	const content = Array.isArray(value.content) ? value.content : null;
	if (content?.length) {
		const binaryBudget: McpBinaryBudget = { parts: 0, bytes: 0 };
		const converted = content.map((entry) =>
			convertMcpContentItem(entry, binaryBudget),
		);
		const hasMultimodal = converted.some((entry) => entry.part.type !== "text");
		const displayText = truncateText(
			converted
				.map((entry) => entry.display)
				.join("\n")
				.trim(),
			MAX_TOOL_OUTPUT_CHARS,
		);
		if (!hasMultimodal) {
			return {
				result: { type: "text", text: displayText || "(empty result)" },
				errorText: displayText,
			};
		}
		let remainingTextChars = MAX_TOOL_OUTPUT_CHARS;
		const parts: ContentPart[] = [];
		for (const entry of converted) {
			if (entry.part.type === "text") {
				if (remainingTextChars <= 0) continue;
				const text = truncateText(entry.part.text, remainingTextChars);
				remainingTextChars = Math.max(0, remainingTextChars - text.length);
				if (text) parts.push({ type: "text", text });
			} else {
				parts.push(entry.part);
			}
		}
		return {
			result: {
				type: "parts",
				parts,
				display_content: displayText || "(multimodal MCP result)",
			},
			errorText: displayText,
		};
	}
	if (value.structuredContent !== undefined) {
		let text: string;
		try {
			text = truncateText(
				JSON.stringify(value.structuredContent),
				MAX_TOOL_OUTPUT_CHARS,
			);
		} catch {
			text = String(value.structuredContent);
		}
		return {
			result: { type: "text", text: text || "(empty result)" },
			errorText: text,
		};
	}
	let text: string;
	try {
		text = truncateText(JSON.stringify(value), MAX_TOOL_OUTPUT_CHARS);
	} catch {
		text = truncateText(String(value), MAX_TOOL_OUTPUT_CHARS);
	}
	return {
		result: { type: "text", text: text || "(empty result)" },
		errorText: text,
	};
};

const parseNextCursor = (value: unknown): string | undefined => {
	if (!isRecord(value)) return undefined;
	if (typeof value.nextCursor === "string") return value.nextCursor;
	if (typeof value.next_cursor === "string") return value.next_cursor;
	return undefined;
};

const parseToolsList = (value: unknown): McpToolDescriptor[] => {
	if (!isRecord(value) || !Array.isArray(value.tools)) return [];
	return value.tools.filter((entry): entry is McpToolDescriptor =>
		isMcpToolDescriptor(entry),
	);
};

const isCallErrorResult = (value: unknown): boolean => {
	if (!isRecord(value)) return false;
	if (value.isError === true) return true;
	if (value.is_error === true) return true;
	return false;
};

export const hasToolCapability = (value: unknown): boolean => {
	if (!isRecord(value)) return false;
	const caps = isRecord(value.capabilities) ? value.capabilities : null;
	if (!caps) return false;
	return caps.tools !== undefined;
};

export const fetchAllMcpTools = async (
	client: McpClient,
	timeoutMs: number,
): Promise<McpToolDescriptor[]> => {
	const tools: McpToolDescriptor[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page += 1) {
		const response = await client.request(
			"tools/list",
			cursor ? { cursor } : {},
			{ timeoutMs },
		);
		tools.push(...parseToolsList(response));
		const nextCursor = parseNextCursor(response);
		if (!nextCursor) break;
		cursor = nextCursor;
	}
	return tools;
};

export const executeMcpToolCall = async (params: {
	serverId: string;
	toolName: string;
	args: unknown;
	timeoutMs: number;
	client: McpClient;
	signal?: AbortSignal;
}): Promise<ToolResult> => {
	const { serverId, toolName, args, timeoutMs, client, signal } = params;
	const response = await client.request(
		"tools/call",
		{
			name: toolName,
			arguments: args,
		},
		{
			timeoutMs,
			signal,
		},
	);
	const { result, errorText } = convertMcpToolResult(response);
	if (isCallErrorResult(response)) {
		throw new Error(
			errorText || `MCP tool call failed (${serverId}/${toolName})`,
		);
	}
	const preview = previewLines(errorText, 4, 1024);
	const lines = preview.text ? preview.text.split("\n") : [];
	return {
		...result,
		display: {
			kind: "generic",
			summary: clipLine(`${serverId}/${toolName} completed`, 180),
			...(lines.length > 0 ? { detail_lines: lines } : {}),
			...(preview.truncated ? { truncated: true } : {}),
		},
	};
};

export const createMcpToolAdapter = (params: {
	serverId: string;
	tool: McpToolDescriptor;
	config: ResolvedMcpServerConfig;
	client: McpClient;
	describeError: (error: unknown) => string;
	invoke?: (args: unknown, ctx: ToolContext) => Promise<ToolResult>;
}): Tool => {
	const { serverId, tool, config, client, describeError, invoke } = params;
	const mappedName = buildToolName(serverId, tool.name);
	const descriptionBase =
		typeof tool.description === "string" && tool.description.trim().length > 0
			? tool.description.trim()
			: "MCP tool";
	const description = `${descriptionBase} (origin: MCP ${serverId}/${tool.name})`;
	const parameters = normalizeSchema(tool.inputSchema);
	const target = clipLine(`${serverId}/${tool.name}`, 160);

	const adapted: Tool = {
		name: mappedName,
		description,
		definition: {
			name: mappedName,
			description,
			parameters,
			strict: false,
		},
		formatCallDisplay: () => ({
			label: "MCP",
			summary: target,
			target_kind: "mcp",
			target,
			category: "mcp",
		}),
		executeRaw: async (rawArgsJson, ctx) => {
			let args: unknown;
			try {
				args = JSON.parse(rawArgsJson);
			} catch (error) {
				throw new Error(
					`Invalid tool arguments JSON for ${mappedName}: ${describeError(error)}`,
				);
			}
			if (invoke) {
				return invoke(args, ctx);
			}
			return executeMcpToolCall({
				serverId,
				toolName: tool.name,
				args,
				timeoutMs: config.request_timeout_ms,
				client,
				signal: ctx.signal,
			});
		},
	};
	mcpToolIdentities.set(
		adapted,
		Object.freeze({
			serverId,
			toolName: tool.name,
			publicName: mappedName,
			serverSource: config.source,
		}),
	);
	return adapted;
};
