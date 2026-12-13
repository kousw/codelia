import crypto from "node:crypto";
import type { AgentMessage, TaskProgress } from "@codelia/shared-types";
import {
	type TaskRecord,
	TaskRegistryStore,
	type TaskResult,
} from "@codelia/storage";
import { log } from "../logger";
import { getProcessIdentity } from "../subagents/process-identity";
import type { PreparedTaskExecution } from "./prepared";
import {
	defaultTaskProcessController,
	type TaskProcessController,
	type TaskProcessSignal,
} from "./process-control";
import {
	isTerminalTaskState,
	type RecordWorktreeFinalization,
	type TaskExecutionHandle,
	type TaskExecutionInputResult,
	type TaskExecutionMetadata,
	type TaskExecutionOutputStream,
	type TaskExecutionResult,
	type TaskExecutionStartContext,
	type TaskLiveOutputSnapshot,
	type TaskSpawnInput,
} from "./types";

const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_GRACE_PERIOD_MS = 2_000;
const OWNER_EXIT_REASON = "owner runtime exited unexpectedly";
const OWNER_SHUTDOWN_REASON = "cancelled on owner exit";

const nowIso = (): string => new Date().toISOString();

const sleepDefault = async (ms: number): Promise<void> => {
	await new Promise((resolve) => setTimeout(resolve, ms));
};

const toErrorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const isErrnoCode = (error: unknown, code: string): boolean =>
	error instanceof Error && "code" in error && error.code === code;

const toTaskResult = (
	current: TaskRecord,
	outcome?: TaskExecutionResult,
): TaskResult | undefined => {
	if (outcome?.result) {
		return {
			...current.result,
			...outcome.result,
		};
	}
	if (current.kind === "subagent" && outcome) {
		return {
			...current.result,
			termination_reason:
				outcome.state === "cancelled" ? "cancelled" : "execution_error",
		};
	}
	return current.result;
};

const abortedError = (): Error => new Error("task wait aborted");

const withAbort = async <T>(
	promise: Promise<T>,
	signal?: AbortSignal,
): Promise<T> => {
	if (!signal) return promise;
	if (signal.aborted) throw abortedError();
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			signal.removeEventListener("abort", onAbort);
			reject(abortedError());
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
};

export class TaskManagerError extends Error {
	readonly code:
		| "task_not_found"
		| "task_owned_by_other_runtime"
		| "manager_shutting_down"
		| "invalid_task_id"
		| "task_input_unavailable"
		| "task_owned_by_other_session"
		| "unsupported_workspace_mode";

	constructor(
		code:
			| "task_not_found"
			| "task_owned_by_other_runtime"
			| "manager_shutting_down"
			| "invalid_task_id"
			| "task_input_unavailable"
			| "task_owned_by_other_session"
			| "unsupported_workspace_mode",
		message: string,
	) {
		super(message);
		this.code = code;
		this.name = "TaskManagerError";
	}
}

type ActiveTaskExecution = {
	handle: TaskExecutionHandle;
	settled: Promise<TaskRecord>;
};

type TaskManagerOptions = {
	reconcileOrphanedWorktree?: (
		task: TaskRecord,
		recordWorktree: RecordWorktreeFinalization,
		options?: { preserveReason?: string },
	) => Promise<
		| { result: Partial<TaskResult>; cleanupReason?: string }
		| Partial<TaskResult>
		| undefined
	>;
	registry?: TaskRegistryStore;
	runtimeId?: string;
	ownerPid?: number;
	now?: () => string;
	randomId?: () => string;
	sleep?: (ms: number) => Promise<void>;
	pollIntervalMs?: number;
	gracePeriodMs?: number;
	processController?: TaskProcessController;
};

export class TaskManager {
	private readonly registry: TaskRegistryStore;
	private readonly runtimeId: string;
	private readonly ownerPid: number;
	private readonly now: () => string;
	private readonly randomId: () => string;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly pollIntervalMs: number;
	private readonly gracePeriodMs: number;
	private readonly processController: TaskProcessController;
	private readonly reconcileOrphanedWorktree: TaskManagerOptions["reconcileOrphanedWorktree"];
	private readonly orphanReconciliations = new Map<
		string,
		Promise<TaskRecord>
	>();
	private readonly activeTasks = new Map<string, ActiveTaskExecution>();
	private mutationQueue = Promise.resolve();
	private shuttingDown = false;
	/** Latest child progress per task; in-memory only (children are session-owned). */
	private readonly progressByTask = new Map<string, TaskProgress>();
	private readonly updateListeners = new Set<(task: TaskRecord) => void>();
	private readonly terminalTaskIds = new Set<string>();

	constructor(options: TaskManagerOptions = {}) {
		this.reconcileOrphanedWorktree = options.reconcileOrphanedWorktree;
		this.registry =
			options.registry ?? new TaskRegistryStore(undefined, { onWarning: log });
		this.runtimeId = options.runtimeId ?? crypto.randomUUID();
		this.ownerPid = options.ownerPid ?? process.pid;
		this.now = options.now ?? nowIso;
		this.randomId = options.randomId ?? (() => crypto.randomUUID());
		this.sleep = options.sleep ?? sleepDefault;
		this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.gracePeriodMs = options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
		this.processController =
			options.processController ?? defaultTaskProcessController;
	}

	get ownerRuntimeId(): string {
		return this.runtimeId;
	}

	/** Subscribe to record writes and progress updates; returns an unsubscribe. */
	onTaskUpdate(listener: (task: TaskRecord) => void): () => void {
		this.updateListeners.add(listener);
		return () => {
			this.updateListeners.delete(listener);
		};
	}

	getProgress(taskId: string): TaskProgress | undefined {
		return this.progressByTask.get(taskId);
	}

	private notifyUpdate(task: TaskRecord): void {
		if (isTerminalTaskState(task.state)) this.terminalTaskIds.add(task.task_id);
		for (const listener of this.updateListeners) {
			try {
				listener(task);
			} catch {
				// Listeners are UI observers; one failing must not break task bookkeeping.
			}
		}
	}

	private async reportProgress(
		taskId: string,
		progress: TaskProgress,
	): Promise<void> {
		// Record synchronously so updates keep their arrival order; listeners read the latest.
		if (this.terminalTaskIds.has(taskId)) return;
		this.progressByTask.set(taskId, progress);
		const task = await this.registry.get(taskId);
		// Finalization may land during the read; never report a stale running state.
		if (
			!task ||
			isTerminalTaskState(task.state) ||
			this.terminalTaskIds.has(taskId)
		)
			return;
		this.notifyUpdate(task);
	}

	private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.mutationQueue.then(fn, fn);
		this.mutationQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private async updateTask(
		taskId: string,
		updater: (current: TaskRecord) => TaskRecord,
	): Promise<TaskRecord> {
		return this.enqueueMutation(async () => {
			const current = await this.registry.get(taskId);
			if (!current) {
				throw new TaskManagerError(
					"task_not_found",
					`Task not found: ${taskId}`,
				);
			}
			const next = updater(current);
			if (next !== current) {
				await this.registry.upsert(next);
				this.notifyUpdate(next);
			}
			return next;
		});
	}

	private async finalizeTask(
		taskId: string,
		outcome: TaskExecutionResult,
	): Promise<TaskRecord> {
		return this.updateTask(taskId, (current) => {
			if (isTerminalTaskState(current.state)) {
				const { worktree_path, branch, base_sha, head_sha, has_changes } =
					outcome.result ?? {};
				if (
					current.workspace_mode !== "worktree" ||
					current.result?.has_changes !== undefined ||
					worktree_path !== current.result?.worktree_path ||
					has_changes === undefined
				)
					return current;
				return {
					...current,
					updated_at: this.now(),
					result: {
						...current.result,
						worktree_path,
						branch,
						base_sha,
						head_sha,
						has_changes,
					},
				};
			}
			const endedAt = this.now();
			return {
				...current,
				state: outcome.state,
				updated_at: endedAt,
				ended_at: current.ended_at ?? endedAt,
				result: toTaskResult(current, outcome),
				failure_message: outcome.failure_message ?? current.failure_message,
				cancellation_reason:
					outcome.cancellation_reason ?? current.cancellation_reason,
				cleanup_reason: outcome.cleanup_reason ?? current.cleanup_reason,
			};
		});
	}

	/** Save evidence before cleanup can remove the checkout, including across a runtime crash. */
	private worktreeRecorder(taskId: string): RecordWorktreeFinalization {
		return async (result) => {
			await this.updateTask(taskId, (current) => {
				if (
					current.workspace_mode !== "worktree" ||
					current.result?.worktree_path !== result.worktree_path
				)
					throw new Error("Worktree finalization does not match the task");
				if (
					current.result.head_sha === result.head_sha &&
					current.result.has_changes === result.has_changes
				)
					return current;
				return {
					...current,
					updated_at: this.now(),
					result: { ...current.result, ...result },
				};
			});
		};
	}

	private async markRunning(taskId: string): Promise<TaskRecord> {
		return this.updateTask(taskId, (current) => {
			if (isTerminalTaskState(current.state)) {
				return current;
			}
			if (current.state === "running") {
				return current;
			}
			const startedAt = this.now();
			return {
				...current,
				state: "running",
				updated_at: startedAt,
				started_at: current.started_at ?? startedAt,
			};
		});
	}

	private async applyMetadata(
		taskId: string,
		metadata: TaskExecutionMetadata,
	): Promise<TaskRecord> {
		return this.updateTask(taskId, (current) => {
			if (isTerminalTaskState(current.state)) {
				return current;
			}
			return {
				...current,
				updated_at: this.now(),
				executor_identity:
					metadata.executor_identity ?? current.executor_identity,
				executor_pid: metadata.executor_pid ?? current.executor_pid,
				executor_pgid: metadata.executor_pgid ?? current.executor_pgid,
				child_session_id: metadata.child_session_id ?? current.child_session_id,
				result:
					metadata.worktree_path || metadata.usage
						? {
								...current.result,
								usage: metadata.usage ?? current.result?.usage,
								worktree_path:
									metadata.worktree_path ?? current.result?.worktree_path,
							}
						: current.result,
			};
		});
	}

	private async settleExecution(
		taskId: string,
		handle: TaskExecutionHandle & Pick<PreparedTaskExecution, "finalize">,
	): Promise<TaskRecord> {
		try {
			let outcome = await handle.wait.catch(
				(error): TaskExecutionResult => ({
					state: "failed",
					failure_message: toErrorMessage(error),
				}),
			);
			if (handle.finalize)
				outcome = await handle.finalize(outcome, this.worktreeRecorder(taskId));
			return await this.finalizeTask(taskId, outcome);
		} finally {
			this.activeTasks.delete(taskId);
		}
	}

	private reconcileOrphan(task: TaskRecord): Promise<TaskRecord> {
		const pending = this.orphanReconciliations.get(task.task_id);
		if (pending) return pending;
		const work = (async () => {
			const latest = await this.registry.get(task.task_id);
			if (!latest)
				throw new TaskManagerError("task_not_found", "Orphaned task missing");
			if (isTerminalTaskState(latest.state)) return latest;
			const worktreeTask = latest.workspace_mode === "worktree";
			if (worktreeTask && !this.reconcileOrphanedWorktree) return latest;

			await this.terminatePersistedTask(latest, "SIGTERM");
			const isAlive = () => this.persistedExecutorIsAlive(latest);
			await this.forceTerminateIfStillAlive(latest, isAlive);
			if ((worktreeTask || latest.kind === "shell") && (await isAlive())) {
				await this.sleep(this.pollIntervalMs);
				if (await isAlive())
					throw new Error("Orphaned task executor exit could not be confirmed");
			}
			let worktree: Partial<TaskResult> | undefined;
			let worktreeCleanupReason: string | undefined;
			if (worktreeTask && this.reconcileOrphanedWorktree) {
				let preserveReason: string | undefined;
				for (const shell of await this.registry.list()) {
					if (
						shell.kind !== "shell" ||
						shell.parent_tool_call_id !== latest.task_id ||
						shell.parent_session_id !== latest.parent_session_id
					)
						continue;
					if (isTerminalTaskState(shell.state)) {
						if (
							shell.cancellation_reason === OWNER_EXIT_REASON &&
							shell.executor_pid === undefined &&
							shell.executor_pgid === undefined
						) {
							preserveReason =
								"Delegated shell process exit could not be verified (missing executor PID); worktree preserved on disk.";
						}
						continue;
					}
					if (this.activeTasks.has(shell.task_id)) {
						await this.cancel(shell.task_id, { reason: OWNER_EXIT_REASON });
					} else {
						if (await this.processController.isProcessAlive(shell.owner_pid))
							throw new Error("Delegated shell is owned by a live runtime");
						if (
							shell.executor_pid === undefined &&
							shell.executor_pgid === undefined
						) {
							preserveReason =
								"Delegated shell process exit could not be verified (missing executor PID); worktree preserved on disk.";
						}
						await this.reconcileOrphan(shell);
					}
				}
				const reconciled = await this.reconcileOrphanedWorktree(
					latest,
					this.worktreeRecorder(latest.task_id),
					preserveReason ? { preserveReason } : undefined,
				);
				if (reconciled && "result" in reconciled && reconciled.result) {
					worktree = reconciled.result;
					worktreeCleanupReason = reconciled.cleanupReason;
				} else if (reconciled) {
					worktree = reconciled as Partial<TaskResult>;
				}
			}
			const cleanupReason = worktreeCleanupReason
				? `${OWNER_EXIT_REASON}; ${worktreeCleanupReason}`
				: OWNER_EXIT_REASON;
			return this.finalizeTask(latest.task_id, {
				state: "cancelled",
				cancellation_reason: OWNER_EXIT_REASON,
				cleanup_reason: cleanupReason,
				result: worktree && { ...worktree, termination_reason: "cancelled" },
			});
		})().finally(() => this.orphanReconciliations.delete(task.task_id));
		this.orphanReconciliations.set(task.task_id, work);
		return work;
	}

	private async reconcileObservedTask(task: TaskRecord): Promise<TaskRecord> {
		if (isTerminalTaskState(task.state)) {
			return task;
		}
		if (this.activeTasks.has(task.task_id)) {
			return task;
		}
		if (task.owner_runtime_id !== this.runtimeId) {
			const ownerAlive = await this.processController.isProcessAlive(
				task.owner_pid,
			);
			if (ownerAlive) {
				return task;
			}
			return this.reconcileOrphan(task);
		}
		if (task.state !== "running") {
			return task;
		}
		if (typeof task.executor_pid === "number") {
			const executorAlive = await this.processController.isProcessAlive(
				task.executor_pid,
			);
			if (executorAlive) {
				return task;
			}
		}
		if (task.workspace_mode === "worktree") return this.reconcileOrphan(task);
		const cleanupReason = "task executor exited without reporting final state";
		return this.finalizeTask(task.task_id, {
			state: "failed",
			failure_message: cleanupReason,
			cleanup_reason: cleanupReason,
		});
	}

	private async requireTask(taskId: string): Promise<TaskRecord> {
		const record = await this.status(taskId);
		if (!record) {
			throw new TaskManagerError("task_not_found", `Task not found: ${taskId}`);
		}
		return record;
	}

	private async terminatePersistedTask(
		task: TaskRecord,
		signal: TaskProcessSignal,
	): Promise<void> {
		if (task.kind === "subagent" && task.executor_pid) {
			if (!(await this.processController.isProcessAlive(task.executor_pid)))
				return;
			const identity = await getProcessIdentity(task.executor_pid);
			if (!identity || identity !== task.executor_identity)
				throw new Error("Subagent executor identity could not be verified");
		}
		if (typeof task.executor_pgid === "number") {
			try {
				await this.processController.terminateProcessGroup(
					task.executor_pgid,
					signal,
				);
			} catch (error) {
				if (!isErrnoCode(error, "ESRCH")) {
					throw error;
				}
			}
			return;
		}
		if (typeof task.executor_pid === "number") {
			try {
				await this.processController.terminateProcess(
					task.executor_pid,
					signal,
				);
			} catch (error) {
				if (!isErrnoCode(error, "ESRCH")) {
					throw error;
				}
			}
		}
	}

	private async persistedExecutorIsAlive(task: TaskRecord): Promise<boolean> {
		if (
			task.kind === "shell" &&
			task.executor_pgid !== undefined &&
			this.processController.isProcessGroupAlive
		)
			return this.processController.isProcessGroupAlive(task.executor_pgid);
		return (
			task.executor_pid !== undefined &&
			this.processController.isProcessAlive(task.executor_pid)
		);
	}

	private async forceTerminateIfStillAlive(
		task: TaskRecord,
		isAlive = () => this.persistedExecutorIsAlive(task),
	): Promise<void> {
		if (!(await isAlive())) return;
		await this.sleep(this.gracePeriodMs);
		if (await isAlive()) await this.terminatePersistedTask(task, "SIGKILL");
	}

	private async cancelWithoutLocalHandle(
		task: TaskRecord,
		reason: string,
	): Promise<TaskRecord> {
		if (
			task.owner_runtime_id !== this.runtimeId &&
			(await this.processController.isProcessAlive(task.owner_pid))
		) {
			throw new TaskManagerError(
				"task_owned_by_other_runtime",
				`Task ${task.task_id} is owned by another live runtime.`,
			);
		}
		if (task.workspace_mode === "worktree") return this.reconcileOrphan(task);
		await this.terminatePersistedTask(task, "SIGTERM");
		await this.forceTerminateIfStillAlive(task);
		return this.finalizeTask(task.task_id, {
			state: "cancelled",
			cancellation_reason: reason,
		});
	}

	async spawn(
		input: TaskSpawnInput,
		startExecution: (
			context: TaskExecutionStartContext,
		) => TaskExecutionHandle | Promise<TaskExecutionHandle>,
	): Promise<TaskRecord> {
		if (this.shuttingDown) {
			throw new TaskManagerError(
				"manager_shutting_down",
				"Task manager is shutting down.",
			);
		}
		if (input.workspace_mode === "worktree") {
			throw new TaskManagerError(
				"unsupported_workspace_mode",
				"workspace_mode=worktree is not supported yet.",
			);
		}
		const taskId = input.task_id?.trim() || this.randomId();
		if (!taskId) {
			throw new TaskManagerError("invalid_task_id", "task_id is required.");
		}
		const createdAt = this.now();
		const queued: TaskRecord = {
			version: 1,
			task_id: taskId,
			kind: input.kind,
			workspace_mode: input.workspace_mode ?? "live_workspace",
			state: "queued",
			owner_runtime_id: this.runtimeId,
			owner_pid: this.ownerPid,
			key: input.key,
			label: input.label,
			title: input.title,
			working_directory: input.working_directory,
			parent_session_id: input.parent_session_id,
			parent_run_id: input.parent_run_id,
			parent_tool_call_id: input.parent_tool_call_id,
			child_session_id: input.child_session_id,
			created_at: createdAt,
			updated_at: createdAt,
		};
		let admitted = false;
		try {
			const handle = await this.enqueueMutation(async () => {
				if (this.shuttingDown)
					throw new Error("Task manager is shutting down.");
				if (await this.registry.get(taskId))
					throw new Error("task id already exists");
				await this.registry.upsert(queued);
				admitted = true;
				this.notifyUpdate(queued);
				const handle = await startExecution({ task: queued });
				const settled = this.settleExecution(taskId, handle);
				this.activeTasks.set(taskId, { handle, settled });
				return handle;
			});
			let running = await this.markRunning(taskId);
			if (handle.metadata) {
				const metadata = await handle.metadata;
				if (metadata) {
					running = await this.applyMetadata(taskId, metadata);
				}
			}
			return running;
		} catch (error) {
			if (!admitted) throw error;
			return await this.finalizeTask(taskId, {
				state: "failed",
				failure_message: `task startup failed: ${toErrorMessage(error)}`,
			});
		}
	}

	/** Admit a prepared executor atomically with respect to shutdown and cancellation. */
	async spawnPrepared(
		input: TaskSpawnInput & { result?: TaskResult },
		handle: PreparedTaskExecution,
		signal?: AbortSignal,
	): Promise<TaskRecord> {
		let accepted = false;
		try {
			if (input.workspace_mode === "worktree" && input.kind !== "subagent")
				throw new TaskManagerError(
					"unsupported_workspace_mode",
					"workspace_mode=worktree requires a prepared subagent.",
				);
			return await this.enqueueMutation(async () => {
				if (this.shuttingDown || signal?.aborted)
					throw new Error("task admission stopped");
				const taskId = input.task_id ?? this.randomId();
				if (await this.registry.get(taskId))
					throw new Error("task id already exists");
				if (this.shuttingDown || signal?.aborted)
					throw new Error("task admission stopped");
				const timestamp = this.now();
				const task: TaskRecord = {
					...input,
					version: 1,
					task_id: taskId,
					workspace_mode: input.workspace_mode ?? "live_workspace",
					state: "queued",
					owner_runtime_id: this.runtimeId,
					owner_pid: this.ownerPid,
					created_at: timestamp,
					updated_at: timestamp,
				};
				// The durable write is the admission point. Abort after it does not own the child.
				await this.registry.upsert(task);
				this.notifyUpdate(task);
				accepted = true;
				const settled = this.settleExecution(taskId, handle);
				this.activeTasks.set(taskId, { handle, settled });
				// Attach an observer even if nobody waits, so persistence errors are not unhandled.
				void settled.catch(() => undefined); // wait/status retain the failure; executor already stopped.
				queueMicrotask(() => {
					void handle
						.start({
							persistExecutor: async (metadata) => {
								await this.applyMetadata(taskId, metadata);
							},
							running: async (metadata) => {
								await this.applyMetadata(taskId, metadata);
								await this.markRunning(taskId);
							},
							progress: (progress) => {
								// Advisory UI data: a registry read failure only drops this update.
								void this.reportProgress(taskId, progress).catch(
									() => undefined,
								);
							},
						})
						.catch(async () => {
							// A faulty host factory must still be stopped before a startup failure is settled.
							await handle.cancel("startup_error");
							await this.finalizeTask(taskId, {
								state: "failed",
								result: { termination_reason: "startup_error" },
								failure_message: "Subagent startup failed",
							});
						})
						.catch(() => undefined); // reconciliation remains authoritative after storage/cleanup failure.
				});
				return task;
			});
		} finally {
			if (!accepted) await handle.cancel("admission rejected");
		}
	}

	async appendMessage(taskId: string, message: AgentMessage): Promise<void> {
		await this.updateTask(taskId, (current) => {
			const messages = [...(current.messages ?? []), message];
			if (
				messages.length > 256 ||
				Buffer.byteLength(JSON.stringify(messages)) > 1024 * 1024
			)
				throw new Error("task_mailbox_full");
			if (message.recipient !== "parent" && isTerminalTaskState(current.state))
				throw new Error("recipient_finished");
			return { ...current, messages };
		});
	}

	ownsTask(task: TaskRecord, sessionId: string | null | undefined): boolean {
		if (task.kind === "subagent")
			return !!sessionId && task.subagent?.owner_session_id === sessionId;
		return (
			task.parent_session_id === (sessionId ?? undefined) &&
			(!!sessionId || task.owner_runtime_id === this.runtimeId)
		);
	}

	async list(owner?: {
		sessionId: string | null | undefined;
	}): Promise<TaskRecord[]> {
		const tasks = await this.registry.list();
		const visible = owner
			? tasks.filter((task) => this.ownsTask(task, owner.sessionId))
			: tasks;
		return Promise.all(visible.map((task) => this.reconcileObservedTask(task)));
	}

	/** Owned by, or delegating to, any of the sessions. */
	private referencesSession(
		task: TaskRecord,
		sessionIds: ReadonlySet<string>,
	): boolean {
		return [
			task.parent_session_id,
			task.subagent?.owner_session_id,
			task.child_session_id,
			task.result?.child_session_id,
		].some((id) => id !== undefined && sessionIds.has(id));
	}

	/**
	 * Non-terminal tasks that keep any of the sessions in use, across every
	 * runtime sharing this registry (orphans are reconciled first).
	 */
	async activeSessionTasks(
		sessionIds: readonly string[],
	): Promise<TaskRecord[]> {
		const ids = new Set(sessionIds);
		return (await this.list()).filter(
			(task) =>
				!isTerminalTaskState(task.state) && this.referencesSession(task, ids),
		);
	}

	/**
	 * Removes the terminal task records (lineage, mailbox, result) of deleted
	 * sessions. Active records are kept; returns how many were removed.
	 */
	async removeSessionTasks(sessionIds: readonly string[]): Promise<number> {
		const ids = new Set(sessionIds);
		return this.enqueueMutation(async () => {
			let removed = 0;
			for (const task of await this.registry.list()) {
				if (
					!this.referencesSession(task, ids) ||
					!isTerminalTaskState(task.state) ||
					this.activeTasks.has(task.task_id)
				)
					continue;
				await this.registry.remove(task.task_id);
				this.progressByTask.delete(task.task_id);
				this.terminalTaskIds.delete(task.task_id);
				removed++;
			}
			return removed;
		});
	}

	async status(
		taskId: string,
		owner?: { sessionId: string | null | undefined },
	): Promise<TaskRecord | null> {
		const task = await this.registry.get(taskId);
		if (!task || (owner && !this.ownsTask(task, owner.sessionId))) return null;
		return this.reconcileObservedTask(task);
	}

	async result(taskId: string): Promise<TaskResult | null> {
		const task = await this.requireTask(taskId);
		if (!isTerminalTaskState(task.state)) {
			return null;
		}
		return task.result ?? null;
	}

	async readOutput(
		taskId: string,
		stream: TaskExecutionOutputStream,
	): Promise<string | null> {
		const active = this.activeTasks.get(taskId);
		if (!active?.handle.readOutput) {
			return null;
		}
		return active.handle.readOutput(stream);
	}

	async readOutputSnapshot(
		taskId: string,
		stream: TaskExecutionOutputStream,
	): Promise<TaskLiveOutputSnapshot | null> {
		const active = this.activeTasks.get(taskId);
		if (active?.handle.readOutputSnapshot) {
			return active.handle.readOutputSnapshot(stream);
		}
		if (!active?.handle.readOutput) {
			return null;
		}
		const text = await active.handle.readOutput(stream);
		const totalBytes = Buffer.byteLength(text, "utf8");
		const totalLines =
			text.length === 0
				? 0
				: text.endsWith("\n")
					? text.split("\n").length - 1
					: text.split("\n").length;
		return {
			text,
			totalBytes,
			totalLines,
			omittedBytes: 0,
			omittedLines: 0,
		};
	}

	async writeInput(
		taskId: string,
		input: { text: string; close: boolean; sessionId?: string },
	): Promise<{ task: TaskRecord; result: TaskExecutionInputResult }> {
		const task = await this.registry.get(taskId);
		if (task?.kind !== "shell")
			throw new TaskManagerError("task_not_found", "Shell task not found");
		if (!this.ownsTask(task, input.sessionId))
			throw new TaskManagerError(
				"task_owned_by_other_session",
				"Shell task belongs to another session",
			);
		if (isTerminalTaskState(task.state)) {
			throw new TaskManagerError(
				"task_input_unavailable",
				`Task ${taskId} is already ${task.state}.`,
			);
		}
		if (task.owner_runtime_id !== this.runtimeId) {
			throw new TaskManagerError(
				"task_owned_by_other_runtime",
				`Task ${taskId} is owned by another runtime.`,
			);
		}
		const active = this.activeTasks.get(taskId);
		if (!active?.handle.writeInput) {
			throw new TaskManagerError(
				"task_input_unavailable",
				`Task ${taskId} has no live local stdin pipe.`,
			);
		}
		const result = await active.handle.writeInput({
			text: input.text,
			close: input.close,
		});
		return {
			task: (await this.status(taskId)) ?? task,
			result,
		};
	}

	async wait(
		taskId: string,
		options: { signal?: AbortSignal; pollIntervalMs?: number } = {},
	): Promise<TaskRecord> {
		const active = this.activeTasks.get(taskId);
		if (active) {
			return withAbort(active.settled, options.signal);
		}
		const intervalMs = options.pollIntervalMs ?? this.pollIntervalMs;
		while (true) {
			const task = await this.requireTask(taskId);
			if (isTerminalTaskState(task.state)) {
				return task;
			}
			await withAbort(this.sleep(intervalMs), options.signal);
		}
	}

	async cancel(
		taskId: string,
		options: { reason?: string } = {},
	): Promise<TaskRecord> {
		const reason = options.reason ?? "cancelled";
		const task = await this.requireTask(taskId);
		if (isTerminalTaskState(task.state)) {
			return task;
		}
		const active = this.activeTasks.get(taskId);
		if (active?.handle.cancel) {
			await active.handle.cancel(reason);
			return this.wait(taskId);
		}
		return this.cancelWithoutLocalHandle(task, reason);
	}

	async recoverOrphanedTasks(): Promise<{
		recovered: number;
		errors: Array<{ task_id: string; error: string }>;
	}> {
		const tasks = await this.registry.list();
		let recovered = 0;
		const errors: Array<{ task_id: string; error: string }> = [];
		for (const task of tasks) {
			if (isTerminalTaskState(task.state)) {
				continue;
			}
			const ownerAlive = await this.processController.isProcessAlive(
				task.owner_pid,
			);
			if (ownerAlive) {
				continue;
			}
			try {
				const record = await this.reconcileOrphan(task);
				if (isTerminalTaskState(record.state)) recovered += 1;
			} catch (error) {
				errors.push({ task_id: task.task_id, error: toErrorMessage(error) });
			}
		}
		return { recovered, errors };
	}

	private async listActiveOwnedTasks(): Promise<TaskRecord[]> {
		return (await this.registry.list()).filter(
			(task) =>
				task.owner_runtime_id === this.runtimeId &&
				!isTerminalTaskState(task.state),
		);
	}

	async activeOwnedTaskCount(): Promise<number> {
		return (await this.listActiveOwnedTasks()).length;
	}

	async shutdown(): Promise<{
		cancelled: number;
		errors: Array<{ task_id: string; error: string }>;
	}> {
		this.shuttingDown = true;
		await this.enqueueMutation(async () => undefined);
		const tasks = await this.listActiveOwnedTasks();
		let cancelled = 0;
		const errors: Array<{ task_id: string; error: string }> = [];
		for (const task of tasks) {
			try {
				const worktree =
					task.workspace_mode === "worktree"
						? this.activeTasks.get(task.task_id)
						: undefined;
				const cancellation = this.cancel(task.task_id, {
					reason: OWNER_SHUTDOWN_REASON,
				});
				const beforeGrace = [
					cancellation.then(() => true),
					this.sleep(this.gracePeriodMs).then(() => false),
				];
				// Executor exit ends the grace period even if checkout finalization is slow.
				const executorExited = worktree?.handle.wait.then(
					() => true,
					() => true,
				);
				if (executorExited) beforeGrace.push(executorExited);
				const exited = await Promise.race(beforeGrace);
				if (!exited) {
					const refreshed = await this.requireTask(task.task_id);
					if (!isTerminalTaskState(refreshed.state))
						await this.terminatePersistedTask(refreshed, "SIGKILL");
					if (!worktree) {
						const record = await this.finalizeTask(task.task_id, {
							state: "cancelled",
							cancellation_reason: OWNER_SHUTDOWN_REASON,
							cleanup_reason: OWNER_SHUTDOWN_REASON,
						});
						if (record.state === "cancelled") cancelled += 1;
						continue;
					}
					const killed = await Promise.race([
						executorExited,
						this.sleep(this.gracePeriodMs).then(() => false),
					]);
					if (!killed)
						throw new Error("Worktree executor exit could not be confirmed");
				}
				const record = await (worktree?.settled ?? cancellation);
				if (record.state === "cancelled") cancelled += 1;
			} catch (error) {
				errors.push({ task_id: task.task_id, error: toErrorMessage(error) });
			}
		}
		return { cancelled, errors };
	}
}
