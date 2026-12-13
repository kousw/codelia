import type { DependencyKey, Tool } from "@codelia/core";
import { defineTool } from "@codelia/core";
import { z } from "zod";
import type { SkillsResolver } from "../skills";
import { getSkillsResolver } from "../skills";
import { clipLine, jsonResult } from "./display-helpers";

const SkillLoadInputSchema = z
	.object({
		name: z.string().min(1).optional().describe("Exact skill name to load."),
		path: z
			.string()
			.min(1)
			.optional()
			.describe("Absolute or workspace-relative path to SKILL.md."),
	})
	.refine((value) => !!value.name || !!value.path, {
		message: "name or path is required",
		path: ["name"],
	});

export const createSkillLoadTool = (
	skillsResolverKey: DependencyKey<SkillsResolver>,
	allowsSkill?: (name: string) => boolean,
): Tool =>
	defineTool({
		name: "skill_load",
		description: "Load full SKILL.md content by exact name or path.",
		input: SkillLoadInputSchema,
		formatCallDisplay: (args) => {
			const target =
				typeof args.name === "string" && args.name.trim()
					? args.name.trim()
					: typeof args.path === "string" && args.path.trim()
						? args.path.trim()
						: "";
			return {
				label: "SkillLoad",
				...(target
					? {
							summary: clipLine(target, 160),
							target: clipLine(target, 160),
							target_kind: "skill" as const,
						}
					: {}),
				category: "skill",
			};
		},
		execute: async (input, ctx) => {
			try {
				const resolver = await getSkillsResolver(ctx, skillsResolverKey);
				const result = await resolver.load(input, allowsSkill);
				if (!result.ok) {
					return jsonResult(
						{
							ok: false,
							error: result.message,
							ambiguous_paths: result.ambiguous_paths ?? [],
							already_loaded: null,
							skill: null,
							content: null,
							files: [],
							files_truncated: false,
						},
						{
							kind: "generic",
							summary: clipLine(result.message, 200),
						},
						true,
					);
				}
				const skillName =
					result.skill?.name ?? input.name ?? input.path ?? "skill";
				return jsonResult(
					{
						ok: true,
						error: null,
						ambiguous_paths: [],
						already_loaded: result.already_loaded,
						skill: result.skill,
						content: result.content,
						files: result.files,
						files_truncated: result.files_truncated,
					},
					{
						kind: "generic",
						summary: result.already_loaded
							? `Skill already loaded: ${clipLine(skillName, 120)}`
							: `Loaded skill: ${clipLine(skillName, 120)}`,
					},
				);
			} catch (error) {
				const message = `Error loading skill: ${String(error)}`;
				return jsonResult(
					{
						ok: false,
						error: message,
						ambiguous_paths: [],
						already_loaded: null,
						skill: null,
						content: null,
						files: [],
						files_truncated: false,
					},
					{
						kind: "generic",
						summary: clipLine(message, 200),
					},
					true,
				);
			}
		},
	});
