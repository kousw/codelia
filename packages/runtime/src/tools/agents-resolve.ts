import type { DependencyKey, Tool } from "@codelia/core";
import { defineTool } from "@codelia/core";
import { z } from "zod";
import type { AgentsResolver } from "../agents";
import { getAgentsResolver } from "../agents";
import { isWithin } from "../permissions/shell-backend";
import { getSandboxContext, type SandboxContext } from "../sandbox/context";
import { clipLine, jsonResult, textResult } from "./display-helpers";

export const createAgentsResolveTool = (
	sandboxKey: DependencyKey<SandboxContext>,
	agentsResolverKey: DependencyKey<AgentsResolver>,
): Tool =>
	defineTool({
		name: "agents_resolve",
		description:
			"Resolve AGENTS.md files applicable to a target path (metadata only).",
		input: z.object({
			path: z
				.string()
				.describe(
					"Target file or directory path to resolve AGENTS.md scope for.",
				),
		}),
		formatCallDisplay: (args) => {
			const targetPath = typeof args.path === "string" ? args.path.trim() : "";
			return {
				label: "AgentsResolve",
				...(targetPath
					? {
							summary: clipLine(targetPath, 160),
							target: clipLine(targetPath, 160),
							target_kind: "file" as const,
						}
					: {}),
				category: "read",
			};
		},
		execute: async (input, ctx) => {
			let resolvedPath: string;
			try {
				const sandbox = await getSandboxContext(ctx, sandboxKey);
				resolvedPath = sandbox.resolvePath(input.path, "read");
				if (
					(sandbox.hasResourceProtection ||
						sandbox.approvalMode !== "full-access") &&
					!isWithin(sandbox.rootDir, resolvedPath)
				)
					throw new Error("Path escapes the workspace");
			} catch (error) {
				throw new Error(`Security error: ${String(error)}`);
			}
			try {
				const resolver = await getAgentsResolver(ctx, agentsResolverKey);
				const files = await resolver.resolveForPath(resolvedPath);
				const payload = {
					target_path: input.path,
					resolved_path: resolvedPath,
					count: files.length,
					files: files.map((file) => ({
						path: file.path,
						mtime_ms: Math.trunc(file.mtimeMs),
						size_bytes: file.sizeBytes,
						reason: file.reason,
					})),
				};
				const summary =
					files.length === 0
						? `No AGENTS.md for ${clipLine(input.path, 120)}`
						: `Resolved ${files.length} AGENTS.md file${files.length === 1 ? "" : "s"}`;
				return jsonResult(payload, {
					kind: "agents_resolve",
					summary,
					target_path: input.path,
					count: files.length,
					files: files.map((file) => ({
						path: file.path,
						reason: file.reason,
					})),
				});
			} catch (error) {
				const message = `Error resolving AGENTS.md: ${String(error)}`;
				return textResult(
					message,
					{
						kind: "agents_resolve",
						summary: clipLine(message, 200),
						target_path: input.path,
						count: 0,
						files: [],
						error_message: clipLine(String(error), 200),
					},
					true,
				);
			}
		},
	});
