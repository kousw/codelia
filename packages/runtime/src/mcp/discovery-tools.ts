import {
	defineTool,
	type Tool,
	type ToolContext,
	type ToolResult,
} from "@codelia/core";

type JsonValue = Extract<ToolResult, { type: "json" }>["value"];

import { z } from "zod";
import type { ResolvedMcpToolDiscoveryConfig } from "../config";
import { registerToolConcurrency } from "../tools/concurrency";
import { clipLine } from "../tools/display-helpers";
import {
	computeMcpToolSchemaFingerprint,
	type McpCatalogServerSnapshot,
	type McpCatalogSnapshot,
	type McpCatalogToolEntry,
	searchMcpCatalog,
	validateMcpToolArguments,
} from "./catalog";

export const MCP_TOOL_SEARCH_NAME = "tool_search";
export const MCP_CALL_TOOL_NAME = "mcp_call";

export type McpInvocationAuthorizer = <T>(params: {
	serverId: string;
	toolName: string;
	publicName: string;
	serverSource?: "global" | "project";
	rawArgs: string;
	wrapperToolName?: string;
	stillCurrent?: () => boolean;
	ctx: ToolContext;
	execute: () => T | Promise<T>;
}) => Promise<T>;

export const createMcpToolSearchTool = (deps: {
	getCatalogSnapshot: () => McpCatalogSnapshot;
	config: ResolvedMcpToolDiscoveryConfig;
	isToolDenied?: (
		publicName: string,
		mcpContext: { serverId: string; toolName: string },
	) => boolean;
}): Tool => {
	const tool = defineTool({
		name: MCP_TOOL_SEARCH_NAME,
		description:
			"Search deferred MCP tools by keyword, server id, or exact tool names and return their full JSON input schemas for mcp_call.",
		input: z.object({
			query: z
				.string()
				.min(1)
				.optional()
				.describe(
					"Search keywords matched against MCP server id, tool name, description, and top-level parameter names.",
				),
			server: z
				.string()
				.min(1)
				.optional()
				.describe("Optional exact MCP server id filter."),
			names: z
				.array(z.string().min(1))
				.max(20)
				.optional()
				.describe(
					"Optional exact tool names (`tool`, `server/tool`, or `mcp_*`) to fetch full schemas for.",
				),
			limit: z
				.number()
				.int()
				.positive()
				.optional()
				.describe(
					"Optional max results to return. Defaults to config default_limit and clamps to max_limit.",
				),
			include_schema: z
				.boolean()
				.optional()
				.describe(
					"Include normalized JSON input_schema for each match. Default true.",
				),
		}),
		formatCallDisplay: (args) => {
			const query =
				typeof args.query === "string" && args.query.trim()
					? args.query.trim()
					: undefined;
			const server =
				typeof args.server === "string" && args.server.trim()
					? args.server.trim()
					: undefined;
			const detail =
				server && query
					? `${server}: ${query}`
					: server
						? `server=${server}`
						: (query ?? "all MCP tools");
			return {
				label: "ToolSearch",
				summary: clipLine(detail, 160),
				target_kind: "query",
				target: clipLine(detail, 160),
				category: "mcp",
			};
		},
		execute: async (input): Promise<ToolResult> => {
			const snapshot = deps.getCatalogSnapshot();
			const result = searchMcpCatalog(snapshot, input, deps.config);
			const count = result.results.length;
			return {
				type: "json",
				value: {
					...result,
					results: result.results.map((entry) => ({
						...entry,
						...(deps.isToolDenied?.(entry.public_name, {
							serverId: entry.server,
							toolName: entry.tool,
						})
							? { blocked_by_policy: true }
							: {}),
					})),
				} as unknown as JsonValue,
				display: {
					kind: "generic",
					summary: `Found ${count} MCP tool${count === 1 ? "" : "s"}`,
				},
			};
		},
	});
	return registerToolConcurrency(tool, () => "shared");
};

export const createMcpCallTool = (deps: {
	findTool: (
		serverId: string,
		toolName: string,
	) =>
		| { server: McpCatalogServerSnapshot; tool?: McpCatalogToolEntry }
		| undefined;
	ensureServerReady?: (serverId: string, signal?: AbortSignal) => Promise<void>;
	getServerGeneration?: (serverId: string) => number;
	invokeTool: (
		serverId: string,
		toolName: string,
		args: Record<string, unknown>,
		ctx: ToolContext,
	) => Promise<ToolResult>;
	authorizeInvocation: McpInvocationAuthorizer;
}): Tool =>
	defineTool({
		name: MCP_CALL_TOOL_NAME,
		description:
			"Execute a deferred MCP tool by exact server id and tool name. Inspect input_schema with tool_search before calling.",
		input: z.object({
			server: z
				.string()
				.min(1)
				.describe("Exact MCP server id from <mcp_context> or tool_search."),
			tool: z
				.string()
				.min(1)
				.describe("Exact MCP tool name exposed by that server."),
			arguments: z
				.record(z.string(), z.unknown())
				.optional()
				.describe("Arguments object matching the tool's input_schema."),
		}),
		formatCallDisplay: (args) => {
			const server =
				typeof args.server === "string" && args.server.trim()
					? args.server.trim()
					: "?";
			const targetTool =
				typeof args.tool === "string" && args.tool.trim()
					? args.tool.trim()
					: "?";
			const target = clipLine(`${server}/${targetTool}`, 160);
			return {
				label: "MCP",
				summary: target,
				target_kind: "mcp",
				target,
				category: "mcp",
			};
		},
		execute: async (input, ctx): Promise<ToolResult> => {
			const serverId = input.server.trim();
			const toolName = input.tool.trim();
			let lookup = deps.findTool(serverId, toolName);
			if (!lookup) {
				const error = `Unknown MCP server: ${serverId}. Use tool_search to inspect available servers and tools.`;
				return {
					type: "json",
					value: {
						ok: false,
						error,
					},
					display: { kind: "generic", summary: clipLine(error, 200) },
					display_is_error: true,
				};
			}
			if (!lookup.server.enabled) {
				const error = `MCP server '${serverId}' is disabled.`;
				return {
					type: "json",
					value: {
						ok: false,
						error,
					},
					display: { kind: "generic", summary: clipLine(error, 200) },
					display_is_error: true,
				};
			}
			if (
				!lookup.tool &&
				lookup.server.transport === "stdio" &&
				lookup.server.state !== "ready" &&
				deps.ensureServerReady
			) {
				await deps.ensureServerReady(serverId, ctx.signal);
				lookup = deps.findTool(serverId, toolName);
			}
			if (!lookup?.tool) {
				const error =
					lookup && lookup.server.state !== "ready"
						? `MCP server '${serverId}' is not ready (state=${lookup.server.state}) and tool '${toolName}' is unavailable.`
						: `Unknown MCP tool '${toolName}' on server '${serverId}'. Use tool_search with server="${serverId}" to find valid tool names.`;
				return {
					type: "json",
					value: {
						ok: false,
						error,
					},
					display: { kind: "generic", summary: clipLine(error, 200) },
					display_is_error: true,
				};
			}

			const args = input.arguments ?? {};
			const validation = validateMcpToolArguments(
				lookup.tool.inputSchema,
				args,
			);
			if (!validation.ok) {
				const error = `Invalid arguments for MCP ${serverId}/${toolName}`;
				return {
					type: "json",
					value: {
						ok: false,
						error,
						validation_errors: validation.errors,
						expected_schema: lookup.tool.inputSchema as unknown as JsonValue,
					},
					display: {
						kind: "generic",
						summary: clipLine(error, 200),
						...(validation.errors.length > 0
							? {
									detail_lines: validation.errors
										.slice(0, 4)
										.map((line) => clipLine(line, 200)),
								}
							: {}),
					},
					display_is_error: true,
				};
			}

			const expectedSchemaFingerprint = computeMcpToolSchemaFingerprint(
				lookup.tool.inputSchema,
			);
			const expectedPublicName = lookup.tool.publicName;
			const expectedGeneration = deps.getServerGeneration?.(serverId);
			const isBindingStillCurrent = (): boolean => {
				if (
					expectedGeneration !== undefined &&
					deps.getServerGeneration?.(serverId) !== expectedGeneration
				) {
					return false;
				}
				const latest = deps.findTool(serverId, toolName);
				if (!latest?.server.enabled || !latest.tool) return false;
				return (
					latest.tool.publicName === expectedPublicName &&
					computeMcpToolSchemaFingerprint(latest.tool.inputSchema) ===
						expectedSchemaFingerprint
				);
			};

			return deps.authorizeInvocation({
				serverId,
				toolName,
				publicName: expectedPublicName,
				serverSource: lookup.server.source,
				rawArgs: JSON.stringify(args),
				wrapperToolName: MCP_CALL_TOOL_NAME,
				stillCurrent: isBindingStillCurrent,
				ctx,
				execute: () => {
					if (!isBindingStillCurrent()) {
						throw new Error("approval_expired");
					}
					return deps.invokeTool(serverId, toolName, args, ctx);
				},
			});
		},
	});
