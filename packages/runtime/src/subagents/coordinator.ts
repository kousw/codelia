import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { SUBAGENT_MAX_CONCURRENT_LIMIT } from "@codelia/config";
import type { ToolOutputCacheStore } from "@codelia/core";
import type { TaskSpawnParams } from "@codelia/protocol";
import type { SubagentLineage } from "@codelia/shared-types";
import type { TaskRecord } from "@codelia/storage";
import { z } from "zod";
import { log } from "../logger";
import { directoryIdentity } from "../permissions/shell-backend";
import type { TaskManager } from "../tasks";
import type {
	ChildWorkspaceBinding,
	SubagentApproval,
	SubagentChannel,
	SubagentExecutorFactory,
	SubagentLaunchInput,
	SubagentParentContext,
} from "./contracts";
import { AgentMailbox } from "./mailbox";
import {
	createParentChannel,
	type SubagentFileAdmission,
} from "./parent-channel";
import {
	resolveSubagentModelSelection,
	resolveSubagentSpawnPermission,
	subagentSpawnSchema,
} from "./spawn-input";
import type { SubagentWorktreeProvisioner } from "./worktree";

const DEFAULT_MAX_CONCURRENT = 8;

export class AgentTreeCoordinator {
	private queue: Promise<unknown> = Promise.resolve();
	private readonly active = new Map<
		string,
		{ owner: string; name: string; spawnIndex: number }
	>();
	private readonly leases = new Map<string, ChildWorkspaceBinding>();
	private readonly stopping = new Set<string>();
	private readonly stopGenerations = new Map<string, number>();
	private parent?: SubagentParentContext;
	readonly mailbox: AgentMailbox;
	private approval?: SubagentApproval;
	private fileAdmission?: SubagentFileAdmission;
	setFileAdmission(admission: SubagentFileAdmission): void {
		this.fileAdmission = admission;
	}
	private outputCache?: ToolOutputCacheStore;
	setOutputCache(cache: ToolOutputCacheStore | null): void {
		this.outputCache = cache ?? undefined;
	}
	setApproval(approval: SubagentApproval): void {
		this.approval = approval;
	}
	parentChannel(owner: string): SubagentChannel {
		return createParentChannel({
			tasks: this.tasks,
			mailbox: this.mailbox,
			owner,
			sender: "parent",
		});
	}
	constructor(
		readonly tasks: TaskManager,
		readonly factory: SubagentExecutorFactory,
		private readonly authorizeShell?: import("../permissions/shell-approval").ShellAuthorizer,
		private readonly provisionWorktree?: SubagentWorktreeProvisioner,
	) {
		this.mailbox = new AgentMailbox(tasks);
	}
	configure(parent: SubagentParentContext): void {
		// Host config providers may bypass the file parser.
		z.number()
			.int()
			.min(1)
			.max(SUBAGENT_MAX_CONCURRENT_LIMIT)
			.parse(parent.subagent?.max_concurrent ?? DEFAULT_MAX_CONCURRENT);
		this.parent = structuredClone(parent);
	}
	isAvailable(): boolean {
		return this.factory.isAvailable();
	}
	hasActiveWorktreeLease(
		owner: string,
		binding: ChildWorkspaceBinding,
	): boolean {
		const lease = this.leases.get(binding.taskId);
		return (
			lease?.mode === "worktree" &&
			binding.mode === lease.mode &&
			binding.canonicalRoot === lease.canonicalRoot &&
			binding.rootIdentity === lease.rootIdentity &&
			this.active.get(binding.taskId)?.owner === owner
		);
	}
	activeWorktreeRoots(): readonly string[] {
		return [...this.leases.values()]
			.filter(({ mode }) => mode === "worktree")
			.map(({ canonicalRoot }) => canonicalRoot);
	}
	getPerfStats(): { active: number; maxConcurrent: number } {
		return {
			active: this.active.size,
			maxConcurrent:
				this.parent?.subagent?.max_concurrent ?? DEFAULT_MAX_CONCURRENT,
		};
	}
	private serialize<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.queue.then(fn, fn);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}
	async spawn(
		raw: TaskSpawnParams,
		owner: {
			session_id: string;
			run_id?: string;
			tool_call_id?: string;
			signal?: AbortSignal;
			onAdmitted?: () => void;
		},
	): Promise<TaskRecord> {
		const input = subagentSpawnSchema.parse(raw);
		if (input.model && input.profile)
			throw new Error("Specify either model or profile, not both");
		const parent = this.parent && structuredClone(this.parent);
		const approval = this.approval;
		if (!parent || !this.isAvailable())
			throw new Error("subagent executor unavailable");
		const mode = input.workspace_mode ?? "live_workspace";
		const provision = this.provisionWorktree;
		if (mode === "worktree" && !provision)
			throw new Error("subagent_worktree_management_unavailable");
		const session = owner.session_id;
		const generation = this.stopGenerations.get(session) ?? 0;
		const checkAdmission = () => {
			if (
				!session ||
				owner.signal?.aborted ||
				this.stopping.has(session) ||
				generation !== (this.stopGenerations.get(session) ?? 0)
			)
				throw new Error("task admission stopped");
		};
		checkAdmission();
		const permission = resolveSubagentSpawnPermission(parent, input);
		const { selectedModel, selectedProvider } = resolveSubagentModelSelection(
			parent,
			input,
		);
		const task_id = randomUUID();
		const name = input.name.toLowerCase();
		const spawnIndex = await this.serialize(async () => {
			checkAdmission();
			if (
				this.active.size >=
				(parent.subagent?.max_concurrent ?? DEFAULT_MAX_CONCURRENT)
			)
				throw new Error("task_capacity_exceeded");
			const previous = (await this.tasks.list()).filter(
				(task) => task.subagent?.owner_session_id === session,
			);
			const pending = [...this.active.values()].filter(
				(task) => task.owner === session,
			);
			if (
				previous.some((task) => task.subagent?.name?.toLowerCase() === name) ||
				pending.some((task) => task.name === name)
			)
				throw new Error("subagent_name_in_use");
			checkAdmission();
			const previousIndex = previous.reduce(
				(max, task) => Math.max(max, task.subagent?.spawn_index ?? 0),
				0,
			);
			const spawnIndex =
				pending.reduce(
					(max, task) => Math.max(max, task.spawnIndex),
					previousIndex,
				) + 1;
			this.active.set(task_id, { owner: session, name, spawnIndex });
			return spawnIndex;
		});
		owner.onAdmitted?.();
		const release = () => {
			this.leases.delete(task_id);
			this.active.delete(task_id);
		};
		let worktree: Awaited<ReturnType<SubagentWorktreeProvisioner>> | undefined;
		try {
			if (mode === "worktree")
				worktree = await provision?.(parent, input.name, owner.signal);
			const root =
				worktree?.result.worktree_path ?? realpathSync(parent.workspace_root);
			const protectedPaths = worktree?.protectedPaths ?? parent.protected_paths;
			const lease: ChildWorkspaceBinding = Object.freeze({
				taskId: task_id,
				mode,
				canonicalRoot: root,
				rootIdentity: worktree?.rootIdentity ?? directoryIdentity(root),
			});
			const lineage: SubagentLineage = {
				name: input.name,
				tree_id: `codelia-tree-${owner.session_id}`,
				node_id: task_id,
				parent_node_id: `codelia-root-${owner.session_id}`,
				owner_session_id: owner.session_id,
				depth: 1,
				spawn_index: spawnIndex,
				context_mode: "fresh",
				effective_policy_id: createHash("sha256")
					.update(
						JSON.stringify({
							permission,
							root,
							protected_paths: protectedPaths,
						}),
					)
					.digest("hex"),
				workspace_lease_id: task_id,
			};
			const launch: SubagentLaunchInput = {
				version: 1,
				task_id,
				lineage,
				prompt: input.prompt,
				workspace_root: root,
				workspace_mode: mode,
				protected_paths: protectedPaths,
				model: selectedModel
					? {
							...selectedModel,
							...(parent.model.providers
								? { providers: parent.model.providers }
								: {}),
							provider: selectedProvider,
						}
					: parent.model,
				permission,
			};
			const channel = createParentChannel({
				tasks: this.tasks,
				mailbox: this.mailbox,
				owner: owner.session_id,
				sender: task_id,
				launch,
				workspace: lease,
				approval,
				outputCache: this.outputCache,
				authorizeShell: this.authorizeShell,
				parentRunId: owner.run_id,
				fileAdmission: this.fileAdmission,
			});
			return await this.serialize(async () => {
				checkAdmission();
				this.leases.set(task_id, lease);
				const handle = this.factory.prepare(structuredClone(launch), channel);
				const checkout = worktree;
				return this.tasks.spawnPrepared(
					{
						task_id,
						kind: "subagent",
						subagent: lineage,
						parent_session_id: owner.session_id,
						parent_run_id: owner.run_id,
						parent_tool_call_id: owner.tool_call_id,
						workspace_mode: mode,
						working_directory: root,
						result: checkout?.result,
						title: input.label ?? input.prompt.slice(0, 120),
						label: input.label,
					},
					{
						...handle,
						start: async (control) => {
							await checkout?.activate();
							await handle.start(control);
						},
						cancel: async (reason) => handle.cancel(reason),
						finalize: async (outcome, recordWorktree) => {
							try {
								return checkout
									? await checkout.finalize(outcome, recordWorktree)
									: outcome;
							} finally {
								release();
							}
						},
					},
					owner.signal,
				);
			});
		} catch (error) {
			try {
				await worktree?.rollback();
			} catch {
				// Keep the admission error if the checkout needs manual cleanup.
				log("Subagent worktree provisioning rollback failed");
			} finally {
				release();
			}
			checkAdmission();
			throw error;
		}
	}

	async list(sessionId: string): Promise<TaskRecord[]> {
		return (await this.tasks.list()).filter(
			(t) => t.subagent?.owner_session_id === sessionId,
		);
	}
	async requireOwned(taskId: string, sessionId: string): Promise<TaskRecord> {
		const task = await this.tasks.status(taskId);
		if (!task || task.subagent?.owner_session_id !== sessionId)
			throw new Error("task_not_found");
		return task;
	}
	async cancelAll(sessionId: string): Promise<TaskRecord[]> {
		this.stopping.add(sessionId);
		const generation = (this.stopGenerations.get(sessionId) ?? 0) + 1;
		this.stopGenerations.set(sessionId, generation);
		try {
			const tasks = await this.serialize(() => this.list(sessionId));
			return await Promise.all(
				tasks.map((task) => this.tasks.cancel(task.task_id)),
			);
		} finally {
			if (this.stopGenerations.get(sessionId) === generation)
				this.stopping.delete(sessionId);
		}
	}
}
