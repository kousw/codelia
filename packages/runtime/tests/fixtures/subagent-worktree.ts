import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { TaskRegistryStore } from "@codelia/storage";
import { authorizeRuntimeShell } from "../../src/permissions/runtime-approval";
import type { VerifyWorktreeLease } from "../../src/permissions/child-workspace";
import { directoryIdentity } from "../../src/permissions/shell-backend";
import { RuntimeState } from "../../src/runtime-state";
import type {
	SubagentChannel,
	SubagentLaunchInput,
} from "../../src/subagents/contracts";
import { AgentTreeCoordinator } from "../../src/subagents/coordinator";
import {
	provisionSubagentWorktree,
	type SubagentWorktreeProvisioner,
} from "../../src/subagents/worktree";
import { type TaskExecutionResult, TaskManager } from "../../src/tasks";
import { WorktreeService } from "../../src/worktree/service";
import { withWorktreeEnv, withWorktreeFixture } from "./worktree";

export const owner = { session_id: "operator-session" };
export const request = {
	kind: "subagent",
	name: "Juniper Scout",
	prompt: "Inspect the project",
	workspace_mode: "worktree",
} as const;
export const fixture = (
	run: (paths: {
		base: string;
		parent: string;
		baseSha: string;
		service: WorktreeService;
	}) => Promise<void>,
) =>
	withWorktreeFixture(async ({ base, parent, baseSha }) => {
		const home = path.join(base, "home");
		await mkdir(home);
		await withWorktreeEnv(
			{ HOME: home, CODELIA_LAYOUT: "home", CODELIA_CONFIG_PATH: undefined },
			() => run({ base, parent, baseSha, service: new WorktreeService() }),
		);
	});

export function controlledTree(
	base: string,
	parent: string,
	state = new RuntimeState(),
	options: {
		provision?: SubagentWorktreeProvisioner | null;
		maxConcurrent?: number;
		gracePeriodMs?: number;
	} = {},
) {
	const tasks = new TaskManager({
		registry: new TaskRegistryStore(path.join(base, "tasks")),
		gracePeriodMs: options.gracePeriodMs,
	});
	const executor = Promise.withResolvers<TaskExecutionResult>();
	const ready = Promise.withResolvers<{
		input: SubagentLaunchInput;
		channel: SubagentChannel;
	}>();
	const verify: VerifyWorktreeLease = (session, lease) =>
		tree.hasActiveWorktreeLease(session, lease);
	let prepares = 0;
	const tree = new AgentTreeCoordinator(
		tasks,
		{
			isAvailable: () => true,
			prepare(input, channel) {
				prepares++;
				if (!channel) throw new Error("missing parent channel");
				if (input.workspace_mode === "worktree")
					expect(
						verify(
							owner.session_id,
							workspaceBinding(input.task_id, input.workspace_root),
						),
					).toBe(true);
				return {
					wait: executor.promise,
					async start(control) {
						await control.running({ child_session_id: input.task_id });
						ready.resolve({ input, channel });
					},
					async cancel() {
						executor.resolve({ state: "cancelled" });
					},
				};
			},
		},
		authorizeRuntimeShell(state, verify),
		options.provision === null
			? undefined
			: (options.provision ?? provisionSubagentWorktree),
	);
	tree.configure({
		workspace_root: parent,
		model: { provider: "openai", name: "gpt-5" },
		sandbox_mode: state.sandboxMode.value,
		subagent: { max_concurrent: options.maxConcurrent ?? 1 },
	});
	return {
		tree,
		tasks,
		ready: ready.promise,
		executor,
		verify,
		prepares: () => prepares,
	};
}

export function workspaceBinding(
	taskId: string,
	canonicalRoot: string,
	mode: "worktree" | "live_workspace" = "worktree",
) {
	return {
		taskId,
		canonicalRoot,
		mode,
		rootIdentity: directoryIdentity(canonicalRoot),
	} as const;
}
