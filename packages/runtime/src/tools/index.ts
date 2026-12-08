import type {
	DependencyKey,
	Tool,
	ToolCallConcurrency,
	ToolOutputCacheStore,
} from "@codelia/core";
import { ToolOutputCacheStoreImpl } from "@codelia/storage";
import type { AgentsResolver } from "../agents";
import type { SandboxContext } from "../sandbox/context";
import type { SkillsResolver } from "../skills";
import type { TaskManager } from "../tasks";
import { createAgentsResolveTool } from "./agents-resolve";
import { createApplyPatchTool } from "./apply-patch";
import { registerParsedToolConcurrency } from "./concurrency";
import { createDoneTool } from "./done";
import { createEditTool } from "./edit";
import { createReadTool } from "./read";
import { createReadLineTool } from "./read-line";
import { createSearchTool, type SearchToolOptions } from "./search";
import type { ToolSessionContext } from "./session-context";
import {
	createShellCancelTool,
	createShellListTool,
	createShellLogsTool,
	createShellResultTool,
	createShellStatusTool,
	createShellStdinWriteTool,
	createShellTool,
	createShellWaitTool,
} from "./shell";
import { createSkillLoadTool } from "./skill-load";
import { createSkillSearchTool } from "./skill-search";
import {
	createTodoAppendTool,
	createTodoClearTool,
	createTodoNewTool,
	createTodoPatchTool,
} from "./todo-mutate";
import { createTodoReadTool } from "./todo-read";
import {
	createToolOutputCacheGrepTool,
	createToolOutputCacheLineTool,
	createToolOutputCacheTool,
} from "./tool-output-cache";
import { createViewImageTool } from "./view-image";
import { createWebfetchTool } from "./webfetch";
import { createWriteTool } from "./write";

const normalizeOutputCacheRefId = (refId: string): string =>
	refId.replace(/[^a-zA-Z0-9_-]/g, "_");

const classifyOutputCacheRead = (
	store: ToolOutputCacheStore,
	refId: string,
	precedingToolCallIds: ReadonlySet<string> | undefined,
): ToolCallConcurrency => {
	if (!precedingToolCallIds || precedingToolCallIds.size === 0) {
		return "shared";
	}
	if (!(store instanceof ToolOutputCacheStoreImpl)) {
		// Custom cache stores may map tool_call_id -> ref_id arbitrarily; wait for
		// preceding calls in the same batch to commit before reading.
		return "exclusive";
	}
	if (precedingToolCallIds.has(refId)) {
		return "exclusive";
	}
	const normalizedRef = normalizeOutputCacheRefId(refId);
	for (const precedingId of precedingToolCallIds) {
		if (normalizeOutputCacheRefId(precedingId) === normalizedRef) {
			return "exclusive";
		}
	}
	return "shared";
};

export const createTools = (
	sandboxKey: DependencyKey<SandboxContext>,
	agentsResolverKey: DependencyKey<AgentsResolver>,
	skillsResolverKey: DependencyKey<SkillsResolver>,
	options: {
		toolOutputCacheStore?: ToolOutputCacheStore | null;
		search?: SearchToolOptions;
		todoSessionContextKey?: DependencyKey<ToolSessionContext>;
		todoStore?: import("./todo-store").TodoStore;
		taskManager?: TaskManager;
		authorizeShell?: import("../permissions/shell-approval").ShellAuthorizer;
		canEscalateShell?: boolean;
		allowsSkill?: (name: string) => boolean;
	} = {},
): Tool[] => [
	createShellTool(sandboxKey, {
		authorizeShell: options.authorizeShell,
		canEscalate: options.canEscalateShell,
		taskManager: options.taskManager,
		outputCacheStore: options.toolOutputCacheStore,
		sessionContextKey: options.todoSessionContextKey,
	}),
	createShellStdinWriteTool({
		taskManager: options.taskManager,
		outputCacheStore: options.toolOutputCacheStore,
		sessionContextKey: options.todoSessionContextKey,
	}),
	createShellListTool({
		sessionContextKey: options.todoSessionContextKey,
		taskManager: options.taskManager,
		outputCacheStore: options.toolOutputCacheStore,
	}),
	createShellStatusTool({
		sessionContextKey: options.todoSessionContextKey,
		taskManager: options.taskManager,
		outputCacheStore: options.toolOutputCacheStore,
	}),
	createShellLogsTool({
		sessionContextKey: options.todoSessionContextKey,
		taskManager: options.taskManager,
		outputCacheStore: options.toolOutputCacheStore,
	}),
	createShellWaitTool({
		sessionContextKey: options.todoSessionContextKey,
		taskManager: options.taskManager,
		outputCacheStore: options.toolOutputCacheStore,
	}),
	createShellResultTool({
		sessionContextKey: options.todoSessionContextKey,
		taskManager: options.taskManager,
		outputCacheStore: options.toolOutputCacheStore,
	}),
	createShellCancelTool({
		sessionContextKey: options.todoSessionContextKey,
		taskManager: options.taskManager,
		outputCacheStore: options.toolOutputCacheStore,
	}),
	registerParsedToolConcurrency(createReadTool(sandboxKey), () => "shared"),
	registerParsedToolConcurrency(createReadLineTool(sandboxKey), () => "shared"),
	createWriteTool(sandboxKey, options.toolOutputCacheStore),
	registerParsedToolConcurrency<{ dry_run?: boolean }>(
		createEditTool(sandboxKey, options.toolOutputCacheStore),
		(input) => (input.dry_run === true ? "shared" : "exclusive"),
	),
	registerParsedToolConcurrency<{ dry_run?: boolean }>(
		createApplyPatchTool(sandboxKey, options.toolOutputCacheStore),
		(input) => (input.dry_run === true ? "shared" : "exclusive"),
	),
	registerParsedToolConcurrency<{ file_path?: string; url?: string }>(
		createViewImageTool(sandboxKey),
		(input) =>
			typeof input.file_path === "string" && input.url === undefined
				? "shared"
				: "exclusive",
	),
	createAgentsResolveTool(sandboxKey, agentsResolverKey),
	registerParsedToolConcurrency(
		createSkillSearchTool(skillsResolverKey),
		() => "shared",
	),
	createSkillLoadTool(skillsResolverKey, options.allowsSkill),
	createWebfetchTool(),
	...(options.search ? [createSearchTool(options.search)] : []),
	...(options.toolOutputCacheStore
		? (() => {
				const cacheStore = options.toolOutputCacheStore;
				return [
					registerParsedToolConcurrency<{ ref_id: string }>(
						createToolOutputCacheTool(cacheStore),
						(input, ctx) =>
							classifyOutputCacheRead(
								cacheStore,
								input.ref_id,
								ctx.precedingToolCallIds,
							),
					),
					registerParsedToolConcurrency<{ ref_id: string }>(
						createToolOutputCacheLineTool(cacheStore),
						(input, ctx) =>
							classifyOutputCacheRead(
								cacheStore,
								input.ref_id,
								ctx.precedingToolCallIds,
							),
					),
					registerParsedToolConcurrency<{ ref_id: string }>(
						createToolOutputCacheGrepTool(cacheStore),
						(input, ctx) =>
							classifyOutputCacheRead(
								cacheStore,
								input.ref_id,
								ctx.precedingToolCallIds,
							),
					),
				];
			})()
		: []),
	registerParsedToolConcurrency(
		createTodoReadTool(
			sandboxKey,
			options.todoSessionContextKey,
			options.todoStore,
		),
		() => "shared",
	),
	createTodoNewTool(
		sandboxKey,
		options.todoSessionContextKey,
		options.todoStore,
	),
	createTodoAppendTool(
		sandboxKey,
		options.todoSessionContextKey,
		options.todoStore,
	),
	createTodoPatchTool(
		sandboxKey,
		options.todoSessionContextKey,
		options.todoStore,
	),
	createTodoClearTool(
		sandboxKey,
		options.todoSessionContextKey,
		options.todoStore,
	),
	createDoneTool(),
];
