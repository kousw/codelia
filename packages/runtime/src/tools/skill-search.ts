import type { DependencyKey, Tool } from "@codelia/core";
import { defineTool } from "@codelia/core";
import { z } from "zod";
import type { SkillsResolver } from "../skills";
import { getSkillsResolver } from "../skills";
import { clipLine, jsonResult, textResult } from "./display-helpers";

export const createSkillSearchTool = (
	skillsResolverKey: DependencyKey<SkillsResolver>,
): Tool =>
	defineTool({
		name: "skill_search",
		description: "Search installed local skills by name, description, or path.",
		input: z.object({
			query: z.string().min(1).describe("Search query text."),
			limit: z
				.number()
				.int()
				.positive()
				.optional()
				.describe(
					"Optional max result count. Higher values may be clamped by config.",
				),
			scope: z
				.enum(["repo", "user"])
				.optional()
				.describe("Optional scope filter."),
		}),
		formatCallDisplay: (args) => {
			const query = typeof args.query === "string" ? args.query.trim() : "";
			return {
				label: "SkillSearch",
				...(query
					? {
							summary: clipLine(query, 160),
							target: clipLine(query, 160),
							target_kind: "query" as const,
						}
					: {}),
				category: "skill",
			};
		},
		execute: async (input, ctx) => {
			try {
				const resolver = await getSkillsResolver(ctx, skillsResolverKey);
				const result = await resolver.search(input);
				return jsonResult(
					{
						query: input.query,
						count: result.results.length,
						truncated: result.truncated,
						results: result.results.map((entry) => ({
							score: entry.score,
							reason: entry.reason,
							skill: entry.skill,
						})),
					},
					{
						kind: "generic",
						summary: `Found ${result.results.length} skill${result.results.length === 1 ? "" : "s"}`,
						...(result.truncated ? { truncated: true } : {}),
					},
				);
			} catch (error) {
				const message = `Error searching skills: ${String(error)}`;
				return textResult(
					message,
					{ kind: "generic", summary: clipLine(message, 200) },
					true,
				);
			}
		},
	});
