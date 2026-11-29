import { z } from "zod";
import { configuredProviders } from "../auth/resolver";
import { matchToolRule } from "../permissions/utils";
import {
	READ_ONLY_TOOLS,
	type SubagentLaunchInput,
	type SubagentParentContext,
	WRITABLE_TOOLS,
} from "./contracts";
import { subagentModelSelectionSchema } from "./model";
import { subagentNameSchema } from "./names";

export const subagentSpawnSchema = z
	.object({
		kind: z.literal("subagent").default("subagent"),
		prompt: z
			.string()
			.trim()
			.min(1)
			.max(32_768)
			.describe(
				"Self-contained delegated task; child has no parent conversation. Maximum 32768 characters.",
			),
		name: subagentNameSchema.describe(
			"Choose a short, distinctive agent code name; vary freely using invented words or combinations instead of a fixed roster or numbered sequence. Required, 1-48 characters; start with a letter and use letters, digits, spaces, periods, apostrophes or hyphens. Unique in this parent session, including completed tasks; parent is reserved. On collision choose another name. Use label for the assignment and task_id for addressing.",
		),
		profile: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.optional()
			.describe(
				"Configured purpose-specific model profile from <subagent_model_profiles>. Use when requested by the user or when its described purpose matches the delegated work. Mutually exclusive with model. Unknown profiles fail; no fallback.",
			),
		model: subagentModelSelectionSchema
			.optional()
			.describe(
				"Use the user-requested model for this child. Omit model and profile to use the configured default_profile, or the parent model if unconfigured. Do not combine model with profile. An explicit selection replaces model settings; no credential/model probe or automatic fallback. Authentication and provider errors return through the task result.",
			),
		label: z
			.string()
			.max(80)
			.optional()
			.describe(
				"Work assignment, such as API implementation; separate from the child's agent name.",
			),
		background: z
			.boolean()
			.optional()
			.describe(
				"Default true: return task_id immediately. False attaches a cancellable wait; the child survives parent-turn stop.",
			),
		context_mode: z
			.literal("fresh")
			.optional()
			.describe("Only fresh sessions are supported."),
		workspace_mode: z
			.enum(["live_workspace", "worktree"])
			.optional()
			.describe(
				"Default live_workspace shares the parent's checkout. Worktree requires a primary checkout or verified managed worktree root. Subdirectories are unsupported. Confined child shells leave edits uncommitted because shared Git metadata writes (git add, commit, stash) are blocked. The parent can inspect or apply the diff from git -C <worktree_path> diff and clean up through /worktree or codelia worktree remove.",
			),
		workspace_access: z
			.enum(["read-only", "read-write"])
			.optional()
			.describe(
				"Default read-write in the shared workspace. For read-only research choose read-only and omit tool_allowlist: read, read_line, list_files, search_files and own-session conversation_search/conversation_read remain available. Read-only never permits edit, write, or shell (even for read-only commands).",
			),
		tool_allowlist: z
			.array(z.enum(WRITABLE_TOOLS))
			.max(WRITABLE_TOOLS.length)
			.optional()
			.describe(
				"Usually omit: workspace_access selects the complete allowed tool set. Supply only to restrict it further. Read-only permits read, read_line, list_files, search_files, conversation_search, conversation_read; read-write additionally permits edit, write, shell. Messages are always available; no recursive delegation.",
			),
		max_steps: z
			.number()
			.int()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Child iteration limit; default 50. Exhaustion returns failed/max_steps with partial results.",
			),
		timeout_seconds: z
			.number()
			.int()
			.min(1)
			.max(3600)
			.optional()
			.describe(
				"Optional execution deadline in seconds (1–3600), covering bootstrap through final result. Omit for no time limit; separate from the parent's wait timeout.",
			),
	})
	.strict()
	.superRefine((input, ctx) => {
		if (input.workspace_access !== "read-only") return;
		const unsupported = input.tool_allowlist?.filter(
			(tool) => !(READ_ONLY_TOOLS as readonly string[]).includes(tool),
		);
		if (unsupported?.length) {
			ctx.addIssue({
				code: "custom",
				path: ["tool_allowlist"],
				message: `workspace_access=read-only does not allow: ${unsupported.join(", ")}. Omit tool_allowlist to use read, read_line, list_files, search_files, conversation_search, conversation_read, or remove the listed tools. Shell is not read-only, even for search commands. Keep read-only access for read-only work.`,
			});
		}
	});

export function resolveSubagentSpawnPermission(
	parent: SubagentParentContext,
	{
		workspace_mode,
		workspace_access,
		tool_allowlist,
		max_steps,
		timeout_seconds,
	}: z.infer<typeof subagentSpawnSchema>,
): SubagentLaunchInput["permission"] {
	const readonly = parent.sandbox_mode === "readonly";
	const workspaceAccess =
		workspace_access ?? (readonly ? "read-only" : "read-write");
	if (readonly && workspaceAccess === "read-write")
		throw new Error("Sandbox mode is readonly");
	const allowed =
		workspaceAccess === "read-only" ? READ_ONLY_TOOLS : WRITABLE_TOOLS;
	const allowlist = [...new Set(tool_allowlist ?? allowed)];
	if (allowlist.some((tool) => !allowed.some((entry) => entry === tool)))
		throw new Error("Requested tools exceed the delegated workspace access");
	if (
		parent.permissions?.deny?.some((rule) =>
			allowlist.some(
				(tool) => tool !== "shell" && matchToolRule(rule, tool, "{}"),
			),
		)
	)
		throw new Error("delegated tool denied by parent policy");
	return {
		tool_allowlist: allowlist,
		workspace_access: workspaceAccess,
		...(parent.approval_mode ? { approval_mode: parent.approval_mode } : {}),
		...(workspace_mode === "worktree"
			? {
					sandbox_mode:
						workspaceAccess === "read-only" ? "readonly" : "workspace-write",
				}
			: parent.sandbox_mode
				? { sandbox_mode: parent.sandbox_mode }
				: {}),
		parent_permissions: parent.permissions,
		max_steps: max_steps ?? 50,
		...(timeout_seconds !== undefined ? { timeout_seconds } : {}),
	};
}

export function resolveSubagentModelSelection(
	parent: SubagentParentContext,
	{
		model,
		profile,
	}: Pick<z.infer<typeof subagentSpawnSchema>, "model" | "profile">,
): {
	selectedModel: z.infer<typeof subagentModelSelectionSchema> | undefined;
	selectedProvider: SubagentParentContext["model"]["provider"];
} {
	const profileName = model
		? undefined
		: (profile ?? parent.subagent?.default_profile);
	const profiles = parent.subagent?.profiles;
	if (profileName && (!profiles || !Object.hasOwn(profiles, profileName))) {
		throw new Error(`Unknown subagent model profile: ${profileName}`);
	}
	const requestedModel =
		model ?? (profileName ? profiles?.[profileName].model : undefined);
	const selectedModel = requestedModel
		? subagentModelSelectionSchema.parse(requestedModel)
		: undefined;
	const selectedProvider = selectedModel?.provider ?? parent.model.provider;
	if (
		selectedProvider &&
		!configuredProviders(parent.model.providers).includes(selectedProvider)
	) {
		throw new Error(`Unsupported subagent provider: ${selectedProvider}`);
	}
	return { selectedModel, selectedProvider };
}
