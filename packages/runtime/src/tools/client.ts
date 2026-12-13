import type { ContentPart, Tool, ToolResult } from "@codelia/core";
import type { ClientToolDefinition } from "@codelia/protocol";
import type { JSONSchema7 } from "json-schema";
import { requestClientToolCall } from "../rpc/client-tool-requests";
import type { RuntimeState } from "../runtime-state";
import { ATTACHMENT_READ_TOOL_NAME } from "./attachment-read";
import { clipLine, previewLines } from "./display-helpers";

const DEFAULT_TIMEOUT_MS = 60_000;
const nativeTuiNames = new Set([
	"tui_ask_user_choice",
	"tui_open_selector",
	"tui_preview_artifact",
	"tui_focus_context",
	"tui_show_progress",
]);
const nativeTuiTools = new WeakSet<Tool>();
export const isNativeTuiClientTool = (tool: Tool): boolean =>
	nativeTuiTools.has(tool);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const summarizeClientResult = (
	toolName: string,
	result: ToolResult,
): ToolResult => {
	try {
		const rawText =
			result.type === "text"
				? result.text
				: result.type === "json"
					? (JSON.stringify(result.value) ?? "")
					: result.parts
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n");
		const preview = previewLines(rawText, 3, 512);
		const lines = preview.text ? preview.text.split("\n") : [];
		return {
			...result,
			display: {
				kind: "generic",
				summary: clipLine(`${toolName} done`, 160),
				...(lines.length > 0 ? { detail_lines: lines } : {}),
				...(preview.truncated ? { truncated: true } : {}),
			},
		};
	} catch {
		// Best-effort display metadata must never turn a succeeded client tool call into an error.
		return result;
	}
};

const normalizeClientToolResult = (
	toolName: string,
	value: unknown,
): ToolResult => {
	if (typeof value === "string") {
		return summarizeClientResult(toolName, { type: "text", text: value });
	}
	if (isRecord(value)) {
		if (value.type === "text" && typeof value.text === "string") {
			return summarizeClientResult(toolName, {
				type: "text",
				text: value.text,
			});
		}
		if (value.type === "parts" && Array.isArray(value.parts)) {
			return summarizeClientResult(toolName, {
				type: "parts",
				parts: value.parts as ContentPart[],
			});
		}
		if (value.type === "json" && "value" in value) {
			return summarizeClientResult(toolName, {
				type: "json",
				value: value.value,
			});
		}
	}
	return summarizeClientResult(toolName, { type: "json", value });
};

const validateClientToolDefinition = (
	tool: ClientToolDefinition,
	existingNames: Set<string>,
): void => {
	if (tool.type !== undefined && tool.type !== "function") {
		throw new Error(`unsupported client tool type: ${String(tool.type)}`);
	}
	if (!tool.name || !/^[a-zA-Z0-9_-]+$/.test(tool.name)) {
		throw new Error(`invalid client tool name: ${tool.name}`);
	}
	if (tool.name === ATTACHMENT_READ_TOOL_NAME || existingNames.has(tool.name)) {
		throw new Error(
			`client tool name conflicts with existing tool: ${tool.name}`,
		);
	}
	if (!tool.description.trim()) {
		throw new Error(`client tool description is required: ${tool.name}`);
	}
	if (!isRecord(tool.parameters)) {
		throw new Error(
			`client tool parameters must be a JSON schema: ${tool.name}`,
		);
	}
	if (
		tool.timeout_ms !== undefined &&
		(!Number.isFinite(tool.timeout_ms) || tool.timeout_ms <= 0)
	) {
		throw new Error(`client tool timeout_ms must be positive: ${tool.name}`);
	}
};

export const createClientToolAdapters = ({
	runId,
	tools,
	state,
	existingTools,
}: {
	runId: string;
	tools?: ClientToolDefinition[];
	state: RuntimeState;
	existingTools: Tool[];
}): Tool[] => {
	if (!tools?.length) return [];
	const nativeTui =
		state.effectiveEnvironment.sourcePreset === "tui-local" &&
		state.canOpenLocalBrowser !== false &&
		state.lastClientInfo?.name === "codelia-tui" &&
		process.env.CODELIA_NATIVE_TUI_PARENT_PID === String(process.ppid);
	const existingNames = new Set(existingTools.map((tool) => tool.name));
	const clientNames = new Set<string>();
	return tools.map((clientTool) => {
		validateClientToolDefinition(clientTool, existingNames);
		if (clientNames.has(clientTool.name)) {
			throw new Error(`duplicate client tool name: ${clientTool.name}`);
		}
		clientNames.add(clientTool.name);
		const timeoutMs = clientTool.timeout_ms ?? DEFAULT_TIMEOUT_MS;
		const description = `${clientTool.description.trim()} (origin: runtime client)`;
		const adapter = {
			name: clientTool.name,
			description,
			definition: {
				name: clientTool.name,
				description,
				parameters: clientTool.parameters as JSONSchema7,
				strict: clientTool.strict ?? false,
			},
			formatCallDisplay: (args) => {
				const entries = Object.entries(args)
					.slice(0, 3)
					.map(
						([key, val]) =>
							`${key}=${typeof val === "string" ? val : JSON.stringify(val)}`,
					);
				return {
					label: clientTool.name,
					...(entries.length > 0
						? { summary: clipLine(entries.join(", "), 160) }
						: {}),
					category: "other",
				};
			},
			executeRaw: async (rawArgsJson) => {
				let args: Record<string, unknown>;
				try {
					const parsed = JSON.parse(rawArgsJson);
					args = isRecord(parsed) ? parsed : { value: parsed };
				} catch (error) {
					throw new Error(
						`Invalid tool arguments JSON for ${clientTool.name}: ${String(error)}`,
					);
				}
				const response = await requestClientToolCall(
					state,
					{
						run_id: runId,
						name: clientTool.name,
						arguments: args,
						raw_arguments: rawArgsJson,
					},
					timeoutMs,
				);
				if (!response.ok) {
					throw new Error(response.error);
				}
				return normalizeClientToolResult(clientTool.name, response.result);
			},
		} satisfies Tool;
		if (nativeTui && nativeTuiNames.has(clientTool.name))
			nativeTuiTools.add(adapter);
		return adapter;
	});
};
