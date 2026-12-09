import { wireInt } from "@codelia/shared-types";
import { z } from "zod";

export const McpListScopeSchema = z
	.enum(["loaded", "configured"])
	.meta({ id: "McpListScope" });
export type McpListScope = z.infer<typeof McpListScopeSchema>;

export const McpServerTransportSchema = z
	.enum(["http", "stdio"])
	.meta({ id: "McpServerTransport" });
export type McpServerTransport = z.infer<typeof McpServerTransportSchema>;

export const McpServerStateSchema = z
	.enum([
		"disabled",
		"unloaded",
		"connecting",
		"auth_required",
		"ready",
		"error",
	])
	.meta({ id: "McpServerState" });
export type McpServerState = z.infer<typeof McpServerStateSchema>;

export const McpServerToolLoadingSchema = z
	.enum(["eager", "deferred"])
	.meta({ id: "McpServerToolLoading" });
export type McpServerToolLoading = z.infer<typeof McpServerToolLoadingSchema>;

export const McpListParamsSchema = z
	.object({ scope: McpListScopeSchema.optional() })
	.meta({ id: "McpListParams" });
export type McpListParams = z.infer<typeof McpListParamsSchema>;

export const McpListServerSchema = z
	.object({
		id: z.string(),
		transport: McpServerTransportSchema,
		source: z.enum(["project", "global"]).optional(),
		enabled: z.boolean(),
		state: McpServerStateSchema,
		/** True when this server is loaded into the active runtime manager. */
		loaded: z.boolean().optional(),
		/** Effective tool loading mode for this server when resolved. */
		tool_loading: McpServerToolLoadingSchema.optional(),
		/** True when server catalog changes are pending application. */
		dirty: z.boolean().optional(),
		/** Number of tools the server exposes once connected. */
		tools: wireInt().optional(),
		last_error: z.string().optional(),
		last_connected_at: z.string().optional(),
	})
	.meta({ id: "McpListServer" });
export type McpListServer = z.infer<typeof McpListServerSchema>;

export const McpListResultSchema = z
	.object({ servers: z.array(McpListServerSchema) })
	.meta({ id: "McpListResult" });
export type McpListResult = z.infer<typeof McpListResultSchema>;

export const McpReloadParamsSchema = z
	.object({ server_id: z.string().optional() })
	.meta({ id: "McpReloadParams" });
export type McpReloadParams = z.infer<typeof McpReloadParamsSchema>;

export const McpReloadResultSchema = z
	.object({
		servers: z.array(McpListServerSchema),
		reloaded: z.array(z.string()),
		deferred_agent_update: z.boolean().optional(),
	})
	.meta({ id: "McpReloadResult" });
export type McpReloadResult = z.infer<typeof McpReloadResultSchema>;
