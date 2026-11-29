# Task Orchestration Spec (background tasks + subagents)

Status: `Mixed`. The task/shell substrate and fresh subagents in live workspaces
or dedicated worktrees are implemented. Aggregate-budget enforcement is planned.

This spec defines a unified orchestration model for runtime-managed long-running shell work and delegated child-agent execution while keeping the main Codelia session usable.

---

## Shared-workspace revision (2026-09-05)

The user-approved [collaboration contract](subagent-collaboration.md) supersedes
the original read-only-only and mandatory-worktree design. Implemented:
shared live-workspace writing, parent/child/sibling messaging and
optimistic edit guards. Existing lifecycle/lineage/deadline guarantees remain.

## 0. Motivation

Background and delegated work is split across current and proposed surfaces:

- Bang shell background execution is implemented on the shared task model
  (`shell.*` compatibility RPCs over `TaskManager`).
- Fresh subagents run as bounded, runtime-owned child tasks in a shared workspace
  or a dedicated Git worktree.

The missing piece is a single orchestration model that answers:

1. What is the public noun: `task`, `job`, or `agent`?
2. How can background work continue while the main session keeps running?
3. How should long-running shared-workspace writes such as install/setup be handled safely?
4. How are child sessions isolated from the parent session?
5. How are running child processes cleaned up so they do not linger after runtime exit?

Persistent services that must survive runtime exit are intentionally out of scope for this model; they should be started with explicit shell-native out-of-process techniques instead of task ownership.

This spec proposes a common substrate and public terminology that shell background execution and subagent execution can share.

### 0.1 Implementation status

| Area | Status | Current evidence / gap |
| --- | --- | --- |
| task registry and lifecycle | Implemented | `packages/runtime/src/tasks/manager.ts`, `packages/storage/src/task-registry.ts` |
| shell task executor | Implemented | task-backed `shell.*`, PID/PGID ownership, wait/cancel/result retention |
| subagent execution | Implemented MVP | `packages/runtime/src/subagents/`, `tools/task.ts`, `rpc/task.ts`; fresh, read-write by default, depth 1 |
| cancellable bootstrap | Implemented | `spawnPrepared` registers the handle before launch; process identity is persisted before the manifest gate opens |
| owner-runtime cleanup | Implemented | liveness-pipe EOF, parent transport EOF/shutdown cancellation, verified process identity during dead-owner recovery |
| child session bootstrap | Implemented | dedicated entrypoint; child session saved before `run.start` acknowledges `{ run_id, session_id }` |
| capability negotiation | Implemented | `supported_task_kinds`, optional `max_subagent_depth=1`; unavailable factories do not advertise subagents |
| delegated permission evaluator | Implemented MVP | parent policy and delegated tool caps; parent UI confirmation; parent-owned shell; no child UI, MCP or client tools |
| shared-workspace communication | Implemented | session-scoped durable mailbox; parent/child/sibling tools; safe-boundary injection; task waits wake on unread questions |
| session-owned child lifetime | Implemented | parent turn abort detaches waits; explicit `task_cancel`, `task_cancel_all`, and runtime shutdown stop children |
| structured terminal reason | Implemented | `normal`, `max_steps`, `timeout`, `cancelled`, `startup_error`, `execution_error` persist with bounded summary/cache references |
| lineage and limits | Implemented MVP | retained task records carry tree/node/session/depth/spawn index; serialized admission enforces active capacity and per-child steps/optional deadline; lifetime spawns are not capped |
| usage accounting | Partial | cumulative child usage is saved at completed steps/final result; task records retain usage across turns; root+child ledger, token/cost enforcement, renewal, and cross-runtime atomic admission remain follow-ups |
| worktree subagents | Implemented | explicit `workspace_mode: "worktree"` with a registered lease and structured worktree result |
| recursive / resume / fork | Not implemented | rejected at spawn; delegated child sessions cannot be resumed as unrestricted root sessions |

Implementation boundaries:

- The default process factory runs only for uncustomized `tui-local` on macOS/Linux.
  Other hosts inject `RuntimeAdapters.subagentExecutorFactory` with runtime-owned
  task/process support enabled; its `prepare`
  must be side-effect-free and its `wait` must settle only after executor cleanup.
  Windows local execution is unavailable until verified process identity/cleanup
  has a backend. Capabilities also require a workspace and task manager.
- Defaults: 8 active children per coordinator and 50 steps per child, with no
  lifetime spawn cap and no execution deadline unless explicitly supplied.
  Active capacity is capped at 16 and steps at 200; optional deadlines accept 1–3600 seconds.
  `subagent.max_concurrent` configures active capacity (1–16), with project config
  overriding global config. Capacity counts all owner sessions in the runtime.
  Persisted task records retain lineage, names and usage history; spawn indices
  are audit metadata, not a consumable admission budget.
- Child read/edit/write tools check workspace paths, reject symlinks and bound
  content. Edit/write require optimistic content hashes. Writable children also
  expose parent-authorized shell commands; this is not an OS filesystem sandbox.
  Parent/child/sibling messages coordinate shared work at Agent safe boundaries.
- `task_cancel_all` is the explicit model/tool-call bulk surface. A dedicated
  bulk RPC and TUI task dashboard remain follow-ups. Completion does not start
  another parent turn automatically.
- Progress retains cumulative provider-reported usage, not raw child events in
  the parent transcript. Abrupt exit may lose the current unfinished step's
  usage/partial prose. Full recorded child events remain in the child run log.
- Parent-visible step progress (`TaskProgress`: model step count, phase,
  current/last tool name, tool-call count) is relayed over the internal
  `subagent.progress` IPC, kept in memory by the parent `TaskManager` (never
  persisted), exposed as `TaskSummary.progress`, and streamed as the opt-in
  `task.progress` notification (`dev-docs/specs/ui-protocol.md` 5.20). Tool
  arguments and results never leave the child session.
- Validation uses mock models and real local process peers; live provider
  integration is opt-in and has not been exercised for this implementation.


---

## 1. Naming decision

### 1.1 Public term: `task`

Use `task` as the primary public/user-facing orchestration noun.

Rationale:

- `job` sounds implementation-centric and process-centric.
- `agent` is already overloaded with the LLM execution entity itself.
- `task` matches user intent better: "run this in the background", "delegate this", "check task status".

Examples:

- `Started background task <task_id>`
- `/tasks`
- `task_spawn`, `task_status`, `task_wait`, `task_cancel`

### 1.2 Internal term: `task`

Use `task` internally as well.

Rationale:

- Using `task` in both the public API and internal orchestration model keeps storage, manager, and UI vocabulary aligned.
- Avoiding a separate internal noun like `job` reduces translation overhead when debugging state transitions.
- A future retry/restart model can still be expressed as multiple attempts within one task record without renaming the primary abstraction.

Examples:

- `TaskRecord`
- `TaskManager`
- `task_id`
- `task.state`

### 1.3 Executor term: `TaskExecutor`

Use `TaskExecutor` (or concrete names like `shell executor` / `subagent executor`) for the implementation that runs a task.

Examples:

- `ShellTaskExecutor`
- `SubagentTaskExecutor`
- `child runtime process`

`TaskExecutor` is an implementation-side term and should not replace `task` as the main persisted/runtime abstraction.

### 1.4 Reserved term: `agent`

Use `agent` only for the LLM executor kind or runtime entity.

Examples:

- `task.kind = "subagent"`
- `child runtime process running an agent`
- `Agent` class / runtime session

---

## 2. Scope / Non-goals

### In scope

- A shared task substrate for background shell work and delegated subagents.
- Public lifecycle operations for tasks (`spawn/list/status/wait/cancel/result`).
- Session ownership rules for parent and child execution.
- Concurrency rules for multiple running tasks.
- Cleanup/shutdown behavior so owned child processes do not linger.
- Shared live-workspace and dedicated worktree delegation with read-write/read-only caps.
- A runtime-wide capacity gate and finite per-child execution budgets.
- Host-aware child-runtime bootstrap and capability negotiation.

### Non-goals (initial)

- Recursive subagents (`child -> grandchild`).
- Arbitrary DAG scheduling / task dependencies.
- Full PTY attach for generic tasks.
- Cross-machine distributed execution.
- Perfect locking against human edits outside Codelia.

---

## 3. Design summary

Use a shared runtime-owned `TaskManager` as the generic lifecycle substrate.
Subagent-specific tree policy composes above it through
`AgentTreeCoordinator`, as detailed in section 3.5.

```text
Codelia Runtime
  -> TaskManager
      -> TaskRegistryStore
      -> ShellTaskExecutor
      -> SubagentTaskExecutor
  -> AgentTreeCoordinator
      -> WorktreeService (workspace_mode=worktree)
```

Key rules:

1. Every long-running backgroundable execution is represented as a `task`.
2. The main session stays usable while a task is running.
3. Phase 3 creates a fresh child session; later resume/fork modes are explicit
   context modes and preserve their original lineage.
4. Live-workspace subagents default to read-write and coordinate edits through messages and optimistic hashes.
5. Subagent execution is advertised only when runtime can construct a child with the same effective host/environment boundary.
6. Runtime applies concurrency and step limits, plus an optional explicit execution deadline, before it creates a task record.
7. Runtime owns the executor processes it creates and must clean them on exit.

### 3.1 Class diagram (MVP substrate)

```mermaid
classDiagram
  class Runtime {
    +runtime_id
    +owner_pid
    +recoverOrphanedTasks()
    +shutdown()
  }

  class TaskManager {
    +spawn()
    +list()
    +status()
    +wait()
    +cancel()
    +result()
    +writeInput()
    +recoverOrphanedTasks()
    +shutdown()
  }

  class TaskRegistryStore {
    +list()
    +get(task_id)
    +upsert(record)
    +patch(task_id, patch)
  }

  class TaskRecord {
    +task_id
    +kind
    +workspace_mode
    +state
    +owner_runtime_id
    +owner_pid
    +executor_pid
    +executor_pgid
    +created_at
    +started_at
    +ended_at
    +result
    +failure_message
    +cancellation_reason
    +cleanup_reason
  }

  class TaskExecutionHandle {
    +metadata
    +wait
    +readOutput()
    +writeInput()
    +cancel()
  }

  class ShellTaskExecutor {
    +start(task) TaskExecutionHandle
  }

  class SubagentTaskExecutor {
    +start(task) TaskExecutionHandle
  }

  Runtime --> TaskManager : owns
  Runtime --> AgentTreeCoordinator : owns
  TaskManager --> TaskRegistryStore : persists via
  TaskRegistryStore --> TaskRecord : stores
  TaskManager --> TaskExecutionHandle : tracks active
  TaskManager ..> ShellTaskExecutor : delegates shell tasks
  TaskManager ..> SubagentTaskExecutor : delegates subagent tasks
  AgentTreeCoordinator ..> WorktreeService : provisions worktree lease
```

### 3.2 Sequence diagram: spawn -> wait -> complete

```mermaid
sequenceDiagram
  participant U as User/UI
  participant R as Runtime
  participant TM as TaskManager
  participant TR as TaskRegistryStore
  participant EX as TaskExecutor

  U->>R: start long-running shell/subagent work
  R->>TM: spawn(input, startExecution)
  TM->>TR: upsert(task state=queued)
  TM->>EX: start(task)
  EX-->>TM: TaskExecutionHandle(metadata, wait, cancel)
  TM->>TR: patch(task state=running, started_at, executor ids)
  TM-->>R: task_id
  R-->>U: started task / optionally attach wait

  U->>R: task_wait(task_id)
  R->>TM: wait(task_id)
  EX-->>TM: terminal outcome
  TM->>TR: patch(task terminal state, ended_at, result)
  TM-->>R: terminal TaskRecord
  R-->>U: summary/result
```

### 3.3 Sequence diagram: task-backed `shell.exec`

This is the Phase 2 compatibility path: the external `shell.exec` RPC response stays the same, but runtime executes it as `spawn(shell task) + wait(task)` underneath.

```mermaid
sequenceDiagram
  participant UI as TUI / bang mode
  participant R as Runtime shell.exec handler
  participant TM as TaskManager
  participant TR as TaskRegistryStore
  participant SE as ShellTaskExecutor
  participant OC as ToolOutputCacheStore

  UI->>R: shell.exec { command, timeout_seconds?, cwd? }
  R->>TM: spawn(kind="shell", workspace_mode="live_workspace")
  TM->>TR: upsert(task state=queued)
  TM->>SE: startShellTask(task_id, command, cwd, timeout)
  SE-->>TM: TaskExecutionHandle(metadata, wait, cancel)
  TM->>TR: patch(task state=running, started_at, executor ids)
  R->>TM: wait(task_id)
  SE->>OC: save large stdout/stderr when needed
  SE-->>TM: terminal outcome(result stdout/stderr/cache refs/truncated)
  TM->>TR: patch(task terminal state, ended_at, result)
  TM-->>R: terminal TaskRecord
  R-->>UI: ShellExecResult (unchanged RPC shape)
```

### 3.4 Sequence diagram: startup recovery of orphaned tasks

Recovery is cleanup-only. It must not re-run shell commands or restart child agents.

```mermaid
sequenceDiagram
  participant NR as New Runtime
  participant TM as TaskManager
  participant TR as TaskRegistryStore
  participant OS as OS / process table

  NR->>TM: recoverOrphanedTasks()
  TM->>TR: list()
  loop each queued/running task
    TM->>OS: is owner_pid alive?
    alt owner still alive
      TM-->>TM: leave task unchanged
    else owner is dead
      opt executor_pid / executor_pgid persisted
        TM->>OS: best-effort terminate executor
      end
      TM->>TR: patch task -> cancelled + owner-exit cleanup reason
    end
  end
```

### 3.5 Stable agent-tree architecture

Phase 3 intentionally ships a single child level, but the persisted and
composition boundaries must already represent a tree. Treating a child as only
`TaskRecord.child_session_id` would make recursion, resume, shared budgets, and
cross-runtime recovery require a later data migration.

The root delegation tree belongs to the parent session across turns. A root run
is an execution turn of that root node, not a new tree or budget. Persist
`owner_session_id` on the tree, alongside runtime execution ownership on tasks;
retain `parent_run_id` as immutable spawn provenance. Session ownership grants
later turns result/control access without changing the child's original lineage.

```mermaid
flowchart LR
  Parent["Parent run / agent node"] --> Coordinator["AgentTreeCoordinator"]
  Coordinator --> Guard["SpawnGuard"]
  Coordinator --> Budget["TreeBudget + CapacityLease"]
  Coordinator --> Policy["EffectiveDelegationPolicy"]
  Coordinator --> Workspace["WorkspaceLease"]
  Coordinator --> Tasks["TaskManager"]
  Tasks --> Executor["SubagentExecutorFactory"]
  Executor --> Child["Child runtime + child session"]
  Child --> Events["Child activity / transcript store"]
  Child --> Result["Bounded structured result"]
  Result --> Tasks
  Tasks --> Parent
```

Responsibilities:

- `TaskManager` owns generic task persistence, state transitions, wait/cancel,
  executor ownership, and terminal result retention.
- `AgentTreeCoordinator` owns agent lineage, spawn eligibility, aggregate
  capacity/budgets, descendant cancellation, and the relationship between a
  task and a child session.
- `SubagentExecutorFactory` owns host-specific child construction and transport.
  The tree coordinator must not depend on whether the child uses a local
  process, channel, or future remote backend.
- `EffectiveDelegationPolicy` and `WorkspaceLease` are resolved before launch
  and are immutable inputs to the child.

Minimum persisted lineage:

```ts
type AgentNodeRecord = {
  tree_id: string;
  node_id: string;
  parent_node_id?: string;
  depth: number;
  spawn_index: number;
  task_id: string;
  child_session_id?: string;
  context_mode: "fresh" | "resume" | "fork";
  effective_policy_id: string;
  workspace_lease_id: string;
  created_at: string;
};
```

Rules:

1. Root is depth `0`; a direct child is depth `1`.
2. `depth`, `tree_id`, parent lineage, effective policy, and budget ancestry are
   assigned before child startup and never recomputed from the current caller.
3. Resume and fork preserve the original depth and ancestry. They cannot regain
   spawn capacity by appearing as a new root.
4. `spawn_index` is monotonically allocated within the tree for audit, without
   imposing a lifetime spawn limit.
5. Phase 3 sets `max_depth=1` and omits the spawn tool from every child, while
   still persisting the fields above.

### 3.6 Resource leases and limits

Do not collapse all safety bounds into `max_steps` or an active-worker count.
They have different lifetimes:

| Bound | Scope | Released at terminal state? |
| --- | --- | --- |
| active execution slot | runtime/tree | after executor cleanup, exactly once |
| spawn index (audit metadata, not an admission cap) | tree | retained |
| maximum depth | lineage | no |
| per-node steps | child run | not applicable |
| optional per-node execution deadline | child run | not applicable |
| shared token/cost budget | tree | usage accumulates |
| provider concurrency/rate budget | provider/runtime | provider-policy dependent |

`AgentTreeCoordinator.reserveSpawn` performs one atomic logical operation:

1. evaluate the shared spawn guard
2. reserve active capacity
3. assign the next durable spawn index
4. create/persist lineage
5. return an idempotent `CapacityLease`

If persistence or child startup fails, active capacity is released exactly once
after proving no executor started or confirming executor shutdown (section 9.2.3).
Spawn indices and retained task history remain available for audit. They do not
limit future admission: after cleanup releases capacity, more children may start.

The current MVP retains child usage in lineage-bearing task records without
rejecting requests by token/cost. Root+child aggregate ledger enforcement is
planned. The shared tree budget initially records usage without rejecting requests. Once
enforcement is enabled, every node reports provider-normalized usage into the
same ledger. A child must not receive a fresh aggregate allowance merely because
it uses another provider or resumes in another runtime process.

### 3.7 Effective delegation policy

The child policy is a monotonic intersection:

```text
effective child policy = host cap ∩ parent cap ∩ spawn envelope ∩ workspace cap
```

Rules:

- `deny` wins over `confirm` and `allow`.
- The spawn envelope may narrow, never widen, the parent or host policy.
- A resumed child reuses the persisted effective-policy identity. New host
  policy can narrow it further but cannot restore previously denied access.
- The same `SpawnGuard` result controls both tool discovery/schema exposure and
  the runtime spawn handler. Runtime validation remains authoritative.
- The child cannot persist remembered approval rules.
- Initial headless children hard-deny operations outside the envelope. Future
  approval bubbling is an explicit parent control-plane feature, not an
  implicit callback into a UI-only permission implementation.

### 3.8 Workspace lease

Workspace separation and security isolation are different axes. A worktree
prevents normal file-edit collisions; it does not by itself confine processes,
network access, credentials, or filesystem paths.

```ts
type ChildWorkspaceBinding = Readonly<{
  taskId: string;
  mode: "live_workspace" | "worktree";
  canonicalRoot: string;
  rootIdentity: string;
}>;
```

- Subagents default to `live_workspace` with read-write access. Either workspace
  mode can request read-only access.
- A runtime authorized to manage local worktrees reserves the task name and
  capacity before provisioning. The parent must start at the primary checkout
  or a verified managed worktree root. A checkout subdirectory returns
  `subagent_worktree_requires_checkout_root`. The child starts from the parent's
  `HEAD`. Cancellation before admission rolls back provisioning.
- The parent binds every child file and shell request to the launch lease.
  Worktree requests recheck session and task ownership, directory identity and
  live Git linkage. The parent, primary and child checkout policies contribute
  their protected paths and deny rules.
- Confined shells allow ordinary OS-account reads subject to protected paths.
  Workspace writes stay inside the child checkout. Shared Git metadata remains
  read-only, so `git add`, `commit` and `stash` are unavailable to confined
  children. Capacity stays reserved through executor exit and checkout cleanup.

### 3.9 Child lifecycle, transcript, and result boundary

Task lifecycle and child-session lifecycle are related but not identical. A
task is the controllable execution attempt; a child session is durable agent
history that may be inspected or resumed later.

Required behavior:

- persist pending identity before slow child bootstrap
- persist child session identity as soon as it is created
- keep the child transcript/activity stream separate from the parent transcript
- expose structured activity with monotonic sequence/freshness metadata
- keep terminal tasks queryable for the retention window
- default to cascading cancellation when the owner runtime exits
- represent future detach/adopt behavior as an explicit ownership mode, not as
  an accidental orphan
- sanitize and redact provider/tool errors before display and persistence
- treat the child's final prose as untrusted model input; bound it, label it as
  delegated output, and never interpret instruction-shaped text as a new
  authority source

Context modes:

- `fresh`: new child session with a bounded delegation prompt; Phase 3 only
- `resume`: continue the same durable child session and original lineage
- `fork`: create a new child session from an explicit bounded parent-history
  snapshot while preserving tree ancestry

Foreground and background are waiter attachment states over this same lifecycle.
A foreground timeout detaches the wait unless the caller explicitly cancels the
task.

---

## 4. Task kinds and workspace modes

### 4.1 Task kinds

MVP task kinds:

- `shell`
- `subagent`

Notes:

- `shell` covers bang-style or future direct shell background runs.
- `subagent` covers delegated child-agent execution with bounded scope.

### 4.2 Workspace modes

Tasks declare one workspace mode.

#### `live_workspace`

- Uses the current workspace/cwd.
- Intended to behave like running multiple long shell commands in the same workspace.
- Best-effort coordination only.
- No strict conflict guarantee is provided.
- Shell tasks may write under their normal permission policy.
- Subagent tasks default to `workspace_access="read-write"`, with edit/write
  hashes and parent-authorized shell. Explicit read-only removes those tools.

#### `worktree`

- Uses a dedicated Git checkout with the lease and permission rules in §3.8.
- Separates ordinary workspace file changes. Branch refs remain shared.

### 4.3 Recommended defaults

- `shell`: default to `live_workspace`.
- `subagent`: default to `live_workspace` + `workspace_access="read-write"`.
- Explicit `workspace_access="read-only"` supports investigation-only delegation.
- Request `workspace_mode: "worktree"` to give a child a separate checkout.

Subagents support investigation and implementation. Shared-workspace
coordination serializes structured child edit/write hash checks and updates in
the parent runtime. Other writers remain outside that queue; this is not
workspace-wide atomic conflict prevention or OS isolation.

### 4.4 Foreground wait vs background detach

Long-running execution should still be task-backed even when the user experiences it as foreground work.

Rules:

1. Starting a long-running shell/subagent operation in foreground creates a `task` first.
2. Foreground behavior is implemented as `wait on task`, not as a separate non-task execution path.
3. UI may detach from that wait and send the task to background without restarting it.
4. `Ctrl+B` is the canonical in-flight detach gesture while the UI is actively waiting on a task.
5. After detach, the main session returns to normal interaction while the same task continues running.

In other words, the important split is not foreground vs background execution, but attached wait vs detached wait over the same underlying task.

---

## 5. Session policy

### 5.1 Parent session remains the main conversational session

The currently attached TUI/runtime session remains the parent session.

- It stays interactive while tasks run.
- It records only spawn/wait/result summaries for child tasks.
- It does not absorb full child history by default.

### 5.2 Child context mode

Phase 3 supports only `context_mode="fresh"`; each `subagent` task gets a new
child `session_id`. The stable contract also reserves explicit `resume` and
`fork` modes described in section 3.9.

Rationale:

- Current runtime does not support concurrent execution on the same session.
- Parent and child history must remain auditable and isolated.
- Cancellation and completion should not mutate the parent history structure unexpectedly.

Creation contract:

1. Parent sends child `run.start` without `session_id`; the existing
   `session_id` field remains resume-only.
2. Child runtime creates the fresh session and returns both `run_id` and
   `session_id` in a revised `RunStartResult` (the current protocol does not yet
   expose `session_id`; this is a Phase 3 prerequisite).
3. Parent persists the returned id as `TaskRecord.child_session_id` before it
   reports the task as fully running.
4. A child that cannot return a session id is a startup failure; parent must not
   invent an id that the child runtime has not created.

Future mode rules:

- `resume` takes a durable child-session reference, validates the original
  parent/tree identity, and restores the persisted depth, effective policy, and
  budget ancestry.
- `fork` takes an explicit parent-history snapshot policy; it does not copy
  arbitrary ambient runtime state or approval callbacks.
- Neither mode may reset `spawn_index`, depth, or total-spawn accounting.

### 5.3 Parent-child linkage

Store linkage metadata on the task record:

- `parent_session_id`
- `parent_run_id?`
- `parent_tool_call_id?`
- `child_session_id?`

### 5.4 Result injection policy

- If the caller waits, return a structured summary/artifact result directly.
- If the task continues in background, completion does not automatically inject child history into the parent session.
- Later turns may call `task_result` or `task_wait` explicitly.

This avoids uncontrolled context pollution.

### 5.5 Subagent permission model

Subagent permission must be decided at spawn time, not interactively inside the child executor.

Rationale:

- Current permission policy defaults unknown actions to `confirm`.
- When UI confirm is unavailable, `confirm` becomes `deny`.
- A headless child runtime therefore cannot safely rely on normal nested permission prompts.

MVP rule:

- `task_spawn(kind="subagent")` establishes a delegated permission envelope.
- The parent runtime/operator approves that envelope once.
- The child executor runs non-interactively within that envelope.
- Any tool call outside the envelope is hard-denied inside the child.

The delegated permission envelope should include at minimum:

- `tool_allowlist`
- optional bash command allowlist / narrowed prefixes
- workspace mode (`live_workspace` / `worktree`)
- workspace/path scope
- step/time budget
- parent approval snapshot metadata

Policy notes:

- Child executors must not request new UI confirms on their own.
- Child executors must not widen their own permission envelope.
- Remember/allow behavior should attach to the parent `task_spawn` decision, not to hidden child-internal tool calls.
- `approval_mode=full-access` may auto-allow spawn, but the child should still be bounded by its explicit delegated envelope.

### 5.6 Delegated permission envelope (implementation sketch)

```ts
type DelegatedTaskPermission = {
  mode: "delegated";
  task_id: string;
  task_kind: "subagent";
  tool_allowlist: string[];
  workspace_access: "read-only" | "read-write";
  bash_allow?: Array<{
    command?: string;
    command_glob?: string;
  }>;
  workspace_mode: "live_workspace" | "worktree";
  workspace_root: string;
  max_steps: number;
  timeout_seconds?: number;
  parent_approval: {
    approval_mode: "minimal" | "trusted" | "full-access";
    approved_at: string;
  };
};
```

Implementation rules:

- Child runtime permission evaluation must treat this envelope as a hard cap.
- Anything outside the delegated allowlist is `deny`, not `confirm`.
- Existing explicit deny rules still win over delegated allow rules.
- Child runtime must not persist new remembered allow rules from delegated execution.
- Parent runtime is responsible for presenting a human-readable summary of the delegated envelope before approval when confirmation is required.
- Parent resolves `tool_allowlist` against the actual child tool catalog before
  spawning. Unknown or unavailable tool names reject the spawn.
- `workspace_access="read-only"` hard-denies mutation tools. Because arbitrary
  shell commands cannot be classified reliably as read-only, the Phase 3
  read-only profile does not expose `shell` at all.
- `workspace_access="read-write"` exposes edit/write/shell within the immutable
  parent permission cap. Confirm decisions use the parent channel; missing UI denies.
- Request-scoped client tools are not inherited automatically. A host-provided
  executor may re-provide explicitly selected client tools inside the same
  delegated envelope.

---

## 6. Concurrency and integrity policy

### 6.1 Runtime-level ownership

A task is owned by the runtime instance that created it.

Store ownership/persistence fields:

- `owner_runtime_id`
- `owner_pid`
- `executor_pid?`
- `executor_pgid?`
- `child_session_id?`

For runtime-owned spawned executors, `executor_pid` / `executor_pgid` must be persisted so crash recovery can identify and terminate orphaned child processes from a later runtime instance.

The owning runtime is responsible for:

- status transitions
- cancellation
- final result capture
- cleanup on exit

### 6.2 Registry update serialization

`TaskRegistryStore` writes must be coordinated through `TaskManager`, but process-local serialization alone is not sufficient.

Reason:

- Multiple tasks may finish or emit status updates concurrently inside one runtime.
- Different runtimes may also inspect/recover/update task records.
- A single shared read-modify-write JSON blob risks lost updates across runtimes.

MVP requirement:

- One in-process async write queue around registry mutation inside each runtime.
- Multi-runtime-safe persistence on top of that, for example per-task files or another compare-and-swap/storage-backed approach.
- Atomic replacement still applies at the file/object level used by the chosen persistence layout.

### 6.3 Live workspace coordination

`live_workspace` tasks are best-effort by design.

MVP rules:

1. Codelia does not promise strict conflict prevention between concurrent live-workspace shell tasks.
2. Shared-workspace subagents coordinate ownership and overlap through authenticated messages.
3. Runtime should keep task state visible and make cancellation/detach/result retrieval reliable.
4. Child edit/write require content hashes; stale content rejects. Shell effects require explicit coordination and normal parent permission.

### 6.4 Best-effort human coexistence

Codelia does not attempt to hard-lock human edits in another terminal/editor.

Policy:

- Expose active tasks clearly in UI/logs.
- Treat both human and automated concurrent mutation in the live workspace as best-effort collaboration.
- Recommend `worktree` mode when tasks need separate checkouts.

### 6.5 Subagent capacity and budgets

Subagent execution is model-triggerable and consumes both OS and model-provider
resources. Non-recursive execution alone does not bound sibling fan-out.

MVP limits:

- runtime-wide active subagent default: `8`
- config `subagent.max_concurrent`: integer `1`–`16` (project overrides global)
- no session-lifetime spawn cap; retained spawn indices are audit metadata
- Phase 3 maximum depth: `1`; future configurable hard maximum: `8`
- effective `max_steps`: default `50`, range `1..200`
- optional `timeout_seconds`: no deadline when omitted, range `1..3600` when supplied

Rules:

1. Capacity and budget validation and active-slot reservation run before
   `TaskRegistryStore.upsert`.
2. A full capacity gate rejects with `task_capacity_exceeded`; it must not leave
   a queued record behind.
3. The runtime cap applies across parent sessions in the same runtime.
4. Completed children free capacity after cleanup. Sequential spawns remain
   available across parent turns without a lifetime quota; lineage stays retained.
5. Child `Agent.maxIterations` receives the resolved `max_steps`; it is not only
   retained as protocol metadata.
6. When explicitly supplied, timeout covers child bootstrap, model execution,
   tool calls, and final result capture. Omission creates no execution timer.
   Parent waits remain bounded to 120 seconds and never cancel a child on expiry.
   Explicit cancellation or deadline expiry gets a separate process-exit grace period.
7. Depth, active slots, per-child steps/optional deadline, and aggregate
   token/cost are distinct counters; satisfying one does not bypass another.
8. Token/cost enforcement is a follow-up, but tree identity and usage must be
   retained from Phase 3 so enabling the gate does not need a storage migration.
9. Provider retry/deadline policy remains authoritative underneath the child
   deadline. A retry backoff is abortable and cannot extend the task beyond its
   effective deadline.

---

## 7. Lifecycle and shutdown semantics

### 7.1 Task states

Public task states:

- `queued`
- `running`
- `completed`
- `failed`
- `cancelled`

MVP keeps the public state model simple.

### 7.2 Normal completion

On success or terminal failure:

- capture final summary/result metadata
- capture output/cache refs when applicable
- mark terminal state
- record `ended_at`

### 7.3 Cancellation

`task_cancel` is best-effort and idempotent.

Cancellation behavior:

- Shell task: terminate owned process group where supported.
- Subagent task: abort through the registered handle, send `run.cancel` if a
  child run exists, then terminate the owned process group after the grace period
  (including during bootstrap; section 9.2.3).

### 7.4 Runtime shutdown

Default cleanup policy for runtime-owned tasks is `cancel_on_owner_exit`.

On normal runtime shutdown:

1. stop accepting new task spawns
2. send cancellation to all running owned tasks
3. wait up to a short grace period
4. force-kill remaining owned process groups
5. mark unfinished owned tasks as `cancelled` with cleanup reason

This avoids background tasks lingering and interfering after the parent runtime exits.

### 7.5 Crash or unclean exit recovery

On startup, `TaskManager` should scan the registry for running tasks owned by dead runtimes.

Recovery behavior:

- if owner PID is gone, mark the task terminal with a cleanup reason such as `owner runtime exited unexpectedly`
- if persisted `executor_pid` / `executor_pgid` still exists, best-effort terminate it before finalizing the record
- if executor identifiers were never persisted, crash-recovery cleanup is considered incomplete and the implementation does not satisfy this spec

The goal is that stale tasks do not remain forever in `running` state.

### 7.6 Result retention / GC

Task metadata and result references should be retained for a bounded period.

Recommended MVP policy:

- keep recent terminal tasks in the registry
- allow explicit `task_gc` later or reuse time-window pruning internally
- never delete running tasks through retention GC

### 7.7 Descendant ownership and recovery

Phase 3 has no grandchildren, but ownership semantics are defined for the later
tree:

- stopping a parent turn does not cancel accepted child tasks; selected-task,
  subtree, and all-session-task stops are explicit operations (section 7.7.1)
- parent completion does not silently promote descendants or transfer ownership
- a future `detach_descendants` / adoption policy must be explicit, persisted,
  and capability-gated
- recovery reconstructs tree lineage from persisted records before deciding
  which process/session to terminate
- capacity leases are not reconstructed as live solely from a stale `running`
  record; process/session liveness must be verified
- terminal child sessions may be resumed only through an explicit new task and
  the original lineage/policy validation

#### 7.7.1 Parent-turn and child-task lifetime (Implemented MVP)

Implemented 2026-09-05 for fresh depth-one tasks; section 0.1 lists follow-ups.

- Keep immutable spawn provenance (`parent_run_id`, tree/node ancestry) separate
  from ownership. A child task belongs to the parent session and its owning
  runtime, while a run identifies the turn that created it.
- `run.cancel` stops only that turn, including any attached wait. Normal turn
  completion also leaves accepted child tasks running. Neither action renews
  child deadlines, budgets, or permission envelopes.
- Spawn admission is the ownership boundary: cancellation of the originating
  turn before acceptance prevents the spawn; after acceptance, the child uses
  its own task abort controller, including during bootstrap. Parent-turn abort
  must not remain linked to that controller. Acceptance must durably identify
  the task/tree and reserve capacity so a lost spawn response is recoverable by
  listing the session's tasks. Cancelled-turn work cannot admit later spawns.
- `task_cancel(task_id)` stops the selected task. Explicit subtree/all-session-
  tasks operations close spawn admission for their scope before stopping the
  selected tasks, including accepted starts still in progress. A normal parent
  turn stop is never mapped to either bulk operation.
- A later turn in the same session can list, wait for, or retrieve the child
  result. UI may show completion; model consumption remains an explicit result
  read, without automatically starting another parent turn.
- Runtime shutdown retains `cancel_on_owner_exit`. Switching or closing a
  session view does not imply shutdown, task cancellation, or ownership transfer.
  Durable session deletion must not orphan active tasks: require explicit task
  cleanup before deletion. Runtime restart recovers/cleans up rather than
  automatically relaunching children.
- Delegation accounting uses the persisted session-owned tree across turns.
  Usage and spawn indices accumulate for audit, without a lifetime spawn cap.
  New turns do not reset child step budgets or change already admitted children's
  explicit deadlines or permissions. Aggregate usage enforcement remains planned.

Implementation follow-ups: dedicated bulk-stop RPC/UI and budget renewal API.
The explicit `task_cancel_all` model/tool-call operation is implemented. Their absence does not change the
default parent-turn/task separation above.

---

## 8. Public surface

### 8.1 Agent-facing tool family

Prefer a unified task tool family for model/tool-call usage:

- `task_spawn`
- `task_list`
- `task_status`
- `task_wait`
- `task_cancel`
- `task_result`

`task_wait` represents an attached wait on an already-created task. This is the primitive that foreground UX should use under the hood.

Approval boundary rule:

- `task_spawn(kind="shell")` is still an agent/tool-call path and follows normal task/tool permission evaluation.
- UI-origin shell RPCs (`shell.exec`, future `shell.start`/`shell.wait`) may keep their existing `origin=ui_bang` no-confirm exception.
- Sharing one task substrate must not allow the UI-only shell bypass to leak into agent-originated shell tasks.

`task_spawn` input sketch:

```ts
{
  kind: "shell" | "subagent";
  background?: boolean; // detach the wait from a runtime-managed task; not a persistence guarantee
  workspace_mode?: "live_workspace" | "worktree";

  // shell
  command?: string;

  // subagent
  prompt?: string;
  context_mode?: "fresh" | "resume" | "fork"; // Phase 3 accepts fresh only
  child_session_id?: string; // required only for a future resume mode
  tool_allowlist?: string[];
  workspace_access?: "read-only" | "read-write"; // default read-write
  max_steps?: number;

  timeout_seconds?: number; // subagent: no deadline by default, explicit max 3600s
}
```

### 8.2 UI/runtime RPC compatibility

For TUI bang-shell flow, `shell.*` RPC methods may remain as TUI-specific compatibility aliases, but the main orchestration surface should be `task_*` and both paths should use the same task substrate underneath.

Compatibility rule:

- `shell.start` returns `task_id` even if historical drafts called it `job_id`
- `shell.exec` may wrap `shell.start + shell.wait`
- `shell.*` should be treated as a compatibility/UI-facing path, not the primary general-purpose orchestration API

Capability negotiation:

- Keep `supports_tasks` as the generic task-surface gate.
- Add `supported_task_kinds?: Array<"shell" | "subagent">` to server
  capabilities.
- Until the field is implemented, omission is interpreted as shell-only; after
  implementation, shell-only runtime advertises `["shell"]`.
- Runtime adds `"subagent"` only when a usable `SubagentExecutorFactory`,
  delegated permission enforcement, finite capacity/budgets, and child-session
  result support are all active.
- Future recursive support must also advertise an effective maximum depth; the
  existence of `subagent` in `supported_task_kinds` promises only direct-child
  execution.
- Clients must not infer subagent support from the TypeScript `TaskKind` union or
  from `supports_tasks=true` alone.

Detach/wait wire requirement:

- `Ctrl+B` acceptance requires an explicit protocol method that detaches wait without cancelling the underlying task.
- This can be expressed as `shell.detach { task_id }` for the shell compatibility path or a future generic `task.detach { task_id }`.
- Until such a method is added to `packages/protocol`/`ui-protocol`, detach remains a planned protocol extension rather than an already-specified wire behavior.

### 8.3 Result shape

`task_result` / `task_wait` should return structured output.

```ts
{
  task_id: string;
  kind: "shell" | "subagent";
  state: "completed" | "failed" | "cancelled";
  // Required for terminal subagent results in Phase 3; shell shape unchanged.
  termination_reason?: "normal" | "max_steps" | "timeout" | "cancelled"
    | "startup_error" | "execution_error";
  summary?: string;
  summary_cache_id?: string;
  stdout?: string;
  stderr?: string;
  stdout_cache_id?: string;
  stderr_cache_id?: string;
  child_session_id?: string;
  worktree_path?: string;
  branch?: string | null;
  base_sha?: string;
  head_sha?: string | null;
  has_changes?: boolean;
  artifacts?: Array<{
    type: "file" | "patch" | "json";
    path?: string;
    ref?: string;
    description?: string;
  }>;
  usage?: {
    total_tokens: number;
    total_cost_usd?: number | null;
  };
}
```

MVP for subagent may return summary-only content, but the inline summary is
bounded to 64 KiB UTF-8. Larger final output is truncated with an explicit
marker and the full value is retained through `summary_cache_id`. Parent-facing
`task_wait` / `task_result` never inject the child transcript automatically.

#### 8.3.1 Structured termination (Implemented, Phase 3 MVP)

| Reason | Task state | Meaning |
| --- | --- | --- |
| `normal` | `completed` | Child loop ended normally; this is not independent verification of its claims |
| `max_steps` | `failed` | Iteration allowance exhausted; retain bounded partial summary/artifacts |
| `timeout` | `failed` | Execution deadline expired, including bootstrap or result capture |
| `cancelled` | `cancelled` | Explicit task stop or owner shutdown; retain structured cancellation origin |
| `startup_error` | `failed` | Bootstrap/identity/permission setup failed before a usable child run |
| `execution_error` | `failed` | Terminal provider, transport, tool, or result-persistence failure after startup |

Phase 3 must carry the typed reason from Agent termination through the child
runtime's terminal event, executor outcome, stored task result, and both wait
and result projections. Preserve it on replay. Do not infer it from final prose,
`[Max Iterations Reached]`, process exit code, or provider `stop_reason`.
The field is optional in the shared sketch only for shell compatibility;
terminal subagent results require it even if no summary was produced.

The core loop calls `generateFinalResponse` after `maxIterations` and now emits
`final.termination_reason="max_steps"`; the child maps this to `failed`. The final
summary call is outside the iteration count but inside the child deadline and
usage accounting. Summary failure preserves `max_steps`, and an already-aborted
signal prevents starting that call. Root run status behavior is unchanged.

Settlement chooses the first accepted terminal cause under the task lifecycle
serialization boundary. Deadline-triggered abort maps to `timeout`, not user
cancellation. A late normal completion or cleanup error cannot overwrite an
accepted stop/limit cause; cleanup errors are recorded separately. A recoverable
tool error does not by itself terminate the task.

### 8.4 Agent-facing tool UX follow-up requirements

Early feedback on agent-autonomous task tool usage shows that the raw substrate is useful for one-off long-running commands and a few parallel tasks, but becomes harder for the model to manage once multiple retained tasks accumulate.

Follow-up tool UX requirements:

1. `task_id` remains the canonical storage key, but the tool surface should not force the model to carry only raw ids across multiple follow-up calls.
2. Tasks should support an optional short `label` that is distinct from the generated `title` / command preview.
3. Agent-facing follow-up calls should accept either `task_id` or an unambiguous short label/reference; ambiguous references must fail with a disambiguation hint rather than guessing.
4. Task list/status responses should prioritize compact machine-readable summaries: state, label/reference, concise title/command preview, with long command text kept secondary.
5. The tool surface should make it cheap to retrieve only active/running tasks rather than repeatedly forcing the model to scan all retained history.
6. `completed` / `failed` / `cancelled` must remain explicit and easy for the model to distinguish without parsing long free-form text.

Field intent:

- `title`: auto-generated preview of the command/prompt, safe to truncate.
- `label`: short caller-supplied alias intended for repeated lookup and recall.

### 8.5 Log tail/follow and freshness requirements

`task_status` / `task_result` alone are not sufficient for long-running shell work. Agents need a cheap way to inspect the latest output without loading the full retained log payload on every follow-up call.

Requirements:

1. Shell-backed tasks should support a recent-tail view (for example "last N lines" or bounded recent bytes) as a first-class operation.
2. The tool surface should support follow-like incremental log consumption, whether implemented by repeated polling, cursors, or another bounded continuation mechanism.
3. The recent-tail path should be cheap enough for frequent refresh while a task is running.
4. Running-task status and running-task log reads should share a monotonic freshness signal (for example `output_updated_at`, `log_seq`, or equivalent snapshot/version metadata) so the caller can detect when logs are newer than a previously fetched status snapshot.
5. If exact synchronization is not possible, the API should expose freshness/staleness explicitly instead of silently presenting inconsistent progress.

This does not require the generic task substrate to stream full logs forever; the important contract is reliable `tail` + follow-style incremental monitoring for active tasks and reliable retained output lookup after completion.

---

## 9. Executor-specific behavior

### 9.1 ShellTaskExecutor

- Reuse current shell runner and sandbox rules.
- Capture stdout/stderr incrementally.
- Persist large output via tool-output cache.
- Support wait and later result retrieval.

### 9.2 SubagentTaskExecutor

Use a child runtime process, not an in-process nested run.

Rationale:

- Current runtime is single-active-run oriented.
- Child history/session separation is simpler.
- Cleanup ownership is explicit.
- Parent session remains free to continue.

MVP rules:

- child runtime is non-recursive for `task_spawn`
- child session uses `context_mode="fresh"`
- child uses explicit tool allowlist and bounded budgets
- parent receives only summary/result metadata, not child event stream replay
- child startup uses an explicit host-aware launch contract; invoking the normal
  runtime entrypoint with omitted options is not a valid subagent bootstrap
- tree lineage, effective policy, active capacity, and workspace lease are
  resolved by `AgentTreeCoordinator` before the executor factory starts

#### 9.2.1 Executor factory and child bootstrap

Runtime receives a `SubagentExecutorFactory` from composition:

```ts
type SubagentExecutorFactory = {
  isAvailable(): boolean;
  prepare(input: SubagentLaunchInput): SubagentExecutionHandle;
};

// Proposed extension; current TaskExecutionHandle/TaskManager do not implement it.
type SubagentExecutionHandle = TaskExecutionHandle & {
  cancel(reason?: string): Promise<void>;
  start(control: {
    signal: AbortSignal;
    persistExecutor(metadata: TaskExecutionMetadata): Promise<void>;
  }): Promise<{ run_id: string; session_id: string }>;
};

type SubagentLaunchInput = {
  task_id: string;
  agent_node: AgentNodeRecord;
  prompt: string;
  parent: {
    session_id: string;
    run_id?: string;
    tool_call_id?: string;
  };
  environment: {
    workspace_root: string;
    source_preset?: "tui-local";
    model: { provider: string; name: string; reasoning?: string };
  };
  permission: DelegatedTaskPermission;
  workspace: WorkspaceLease;
};
```

Composition rules:

- `prepare` is synchronous and starts no process, model, tool, or remote work.
  It returns a cancellable handle for registration before `start` is invoked.
  `start` is single-use; cancellation is sticky even before it is invoked.
  The handle's `wait` covers startup failure as well as execution and cleanup.
- `tui-local` provides a default process-backed factory and a dedicated child
  entrypoint.
- Custom/embedded hosts must inject a factory that can re-establish their auth,
  tools, stores, and event boundary. Host adapters are not assumed to be
  serializable.
- If the effective environment has no usable factory, runtime omits `subagent`
  from `supported_task_kinds` and rejects direct requests.
- The default process-backed factory sends the serialized bootstrap manifest
  over a dedicated inherited pipe before normal JSON-RPC initialization. Do not
  place the manifest in process arguments or environment variables.
- The manifest carries no raw credential. Local child runtime resolves auth
  through the same configured auth store; host factories own equivalent secure
  credential delivery.
- Child validates the manifest and installs the delegated permission evaluator
  before constructing `Agent` or exposing any model-callable tool.
- Child does not start MCP, client tools, project config, or persistence outside
  the effective launch contract.
- A local child initially waits behind a bootstrap gate. Before `initialize` or
  `run.start`, `start` must await `persistExecutor` with its PID/PGID and verified
  process identity. Registration failure or an aborted signal closes the gate
  and terminates the child. PID alone is not an identity proof for recovery.
- A dedicated parent-liveness pipe must not be inherited by tool subprocesses.
  EOF makes the child stop; a finite bootstrap watchdog handles a parent lost
  before registration/acknowledgement. This covers the process-create/PID-save
  crash window, where registry recovery alone cannot find the child. Host
  factories must provide an equivalent owner-loss mechanism.

#### 9.2.2 Parent-side execution flow

1. Parent runtime receives `task_spawn(kind="subagent")`.
2. Parent preflights the prompt, tools, and requested policy, allocates `task_id`,
   and resolves any required approval. Coordinator revalidates the spawn guard,
   reserves capacity, and persists lineage/budget ancestry under that identity.
3. Parent resolves the immutable delegated envelope and workspace lease, persists
   `queued`, and obtains the side-effect-free `prepare` handle.
4. Under the same admission boundary as task cancellation/shutdown, parent registers
   the handle and its abort controller. If already stopped, it cancels the handle
   without launching. If supplied, arm the deadline before asynchronous bootstrap starts.
5. Factory `start` creates the gated child, records its identity through the
   durable callback, then rechecks cancellation before opening the gate.
6. Factory sends `initialize`, then `run.start` without `session_id`, and consumes
   events from the start so an immediate terminal event cannot be lost.
7. Child returns `{ run_id, session_id }`; parent persists the session identity
   before marking `running`. A prior cancellation prevents this transition and
   triggers cleanup even if the acknowledgement arrives late.
8. Parent captures typed termination, bounded summary/cache, and usage. It waits
   for executor cleanup before releasing active capacity exactly once.

The implemented `TaskManager.spawnPrepared` path provides this ordering. The
existing shell `spawn` path retains its compatibility behavior; new child
executors must use the prepared path rather than copying shell startup.

#### 9.2.3 Cancellation and failure handling

- `task_cancel` first latches cancellation and aborts startup/attached execution.
  Send child `run.cancel` only when a child run id exists; otherwise stop through
  the registered handle. No cancellation path waits indefinitely for `start`.
- After a bounded grace period, force-kill the owned process group and confirm
  exit. `wait` settles after cleanup; `start` rejection alone is not cleanup.
- Missing session id, failed identity persistence, or bootstrap failure must
  stop any created executor and settle with the reason in section 8.3.1.
- Registration, task cancellation, shutdown, metadata updates, and terminal settlement
  share an authoritative lifecycle boundary. Late handles/acknowledgements are
  stopped, never installed as running work after a terminal decision.
- Release capacity only once no executor was created or shutdown is confirmed.
  If cleanup cannot be confirmed, retain a reconciliation record and capacity
  reservation, report cleanup failure, and keep retrying bounded cleanup; do not
  advertise a free slot while an executor might still run. Result-persistence
  failure must not skip process cleanup.
- If parent runtime exits, normal shutdown policy applies (`cancel_on_owner_exit`).

### 9.3 Worktree-backed subagent execution (implemented)

Explicit worktree spawns follow the lease rules in §3.8. Worktree results include
`worktree_path`, `branch`, `base_sha`, `head_sha`, and `has_changes`.
`branch` records the provisioned branch. The protocol reserves `branch: null`
for future detached subagent checkouts.

On completion, cancellation or timeout, the runtime records HEAD and checks for
working-tree and branch changes before cleanup can remove the checkout. Shutdown waits for finalization after the
executor stops. Startup and on-demand orphan recovery also finalize worktrees
owned by dead runtimes and clear their PID. Cleanup removes clean checkouts
without force and preserves dirty or committed checkouts. An unreadable HEAD
produces `head_sha: null` and preserves the checkout.

The parent can inspect changes with `git -C <worktree_path> diff` and use
`/worktree` or `codelia worktree remove` to clean up after integrating them.

---

## 10. Relationship with operator worktree management

Subagent tasks and the operator-facing `worktree.*` RPCs share
[`WorktreeService`](./worktree.md). Task orchestration owns child capacity,
permissions, cancellation, and result handling. Operators manage checkouts
through `codelia worktree` or `/worktree`.

---

## 11. Resolved design decisions

- Naming: use `task` everywhere as the primary orchestration noun.
- Foreground detach model: all long-running execution is task-backed; foreground is attached wait over a task.
- Public MVP surface: `task_*` is the main orchestration API. `shell.*` remains only as TUI/bang compatibility aliases.
- Workspace mode: `live_workspace` is the default with best-effort edit coordination. Explicit `worktree` mode provisions a separate checkout.
- Subagent permission: use spawn-time delegated permission envelopes.
- Session policy: Phase 3 accepts explicit `fresh` mode only; `resume` and `fork`
  are future modes that preserve lineage, policy, and budget ancestry.
- Tree model: persist parent/depth/spawn lineage in Phase 3 even though the
  effective maximum depth is `1`.
- Resource model: active slots, total spawns, depth, per-child limits, and the
  tree usage ledger remain separate.
- Child ownership: parent session across turns; `parent_run_id` records spawn
  provenance. Parent-turn completion/cancellation leaves accepted children alive.
- Cancellation scope: selected task or explicit subtree/session-wide stop;
  runtime exit still stops all runtime-owned children.
- Tree accounting: session-owned across turns, with no automatic budget reset.
- Policy model: effective child access is the immutable intersection of host,
  parent, spawn-envelope, and workspace caps.
- Worktree failure policy: explicit worktree requests fail closed; never silently
  change a requested isolation mode to shared live-workspace execution.
- Live-workspace coordination: messages plus optimistic edit hashes; no strict conflict-prevention guarantee.
- Shutdown policy: `cancel_on_owner_exit`.

## 12. Rollout plan

### Phase 1: Task substrate (implemented)

- `TaskRegistryStore`
- `TaskManager`
- `TaskExecutionHandle` / executor ownership tracking
- state transitions
- cancel/wait/status/result retention
- owner-runtime cleanup on exit/startup recovery

### Phase 2: Shell tasks (implemented)

- `shell.start/list/status/output/cancel/wait` as TUI/bang compatibility aliases over the task substrate
- implement on top of task substrate
- make `shell.exec` a wrapper
- foreground shell wait is task-backed, not a separate code path
- `Ctrl+B` detaches active wait to background
- TUI `/tasks` or equivalent later

### Phase 2b: Agent task tool UX polish

- optional short task labels separate from command-derived titles
- compact task list/status responses focused on active tasks and clear terminal-state signaling
- cheap recent-tail log reads (`last N lines` / bounded tail)
- follow-style incremental log reads for active tasks
- freshness metadata or shared snapshot/version semantics so status does not appear older than newer logs

### Phase 3: Subagent tasks (MVP implemented; see section 0.1)

- `task_spawn/list/status/wait/cancel/result` for `kind="subagent"`
- session-owned `AgentTreeCoordinator`, persisted lineage, spawn guard, and separate
  active/total/depth counters
- independent child-task abort controllers and later-turn result/control access
- host-aware `SubagentExecutorFactory` + dedicated child runtime entrypoint
- register a cancellable handle before launch, persist executor identity before
  opening the bootstrap gate, and verify cleanup before releasing capacity
- non-recursive
- shared read-write live workspace with explicit read-only option
- durable parent/child/sibling mailboxes and safe-boundary message delivery
- explicit tool allowlist + delegated permission hard cap
- runtime capacity gate + finite step budgets and optional execution deadlines
- extend `RunStartResult` so child-created fresh session id is returned by
  `run.start`
- add `supported_task_kinds` capability negotiation
- bounded summary/cache/usage result initially
- typed terminal reasons across core, protocol, executor, and storage; preserve
  partial output at step/deadline limits without reporting normal completion

### Phase 4: Worktree-backed subagents (implemented)

- `workspace_mode="worktree"`
- shared `WorktreeService` and a registered workspace lease
- structured worktree and branch result metadata

### Phase 5: Richer artifacts (planned)

- artifact manifests, patch refs, checkpoint metadata

---

## 13. Acceptance criteria

1. A long-running shell task can continue while the main session remains usable.
2. A delegated subagent task can continue while the main session remains usable.
3. Foreground wait for a long-running task is implemented as attached wait over a task-backed execution, not a separate execution path.
4. The user can detach an active wait with `Ctrl+B` and continue using the main session while the same task keeps running.
5. Runtime-owned background tasks do not remain indefinitely after normal runtime exit.
6. Stale running tasks from dead runtimes are recoverable and do not remain forever in `running` state.
7. Live-workspace task execution is explicitly documented as best-effort and does not promise strict conflict prevention.
8. Subagent tasks do not execute concurrently in the same child session as the parent.
9. Parent session receives bounded summaries/results rather than uncontrolled child transcript injection.
10. Agent-facing task follow-up calls do not require the model to rely on memorized full command strings alone.
11. Agent-facing task/log calls can inspect only the recent tail of a running task cheaply, without fetching the entire retained log.
12. Agent-facing task/log calls support follow-style incremental monitoring of a running task's latest output.
13. Completed / failed / cancelled remain explicit and easy for the caller to distinguish from structured task responses.
14. Status and live-log/task-log responses do not silently present inconsistent freshness; if one side is newer, the API exposes that fact.
15. `run.start` creates the child session and returns its `session_id`; a caller-supplied unknown resume id is not used as a create operation.
16. Runtime advertises `subagent` only when a usable executor factory and all Phase 3 safety gates are active.
17. Read-only subagents cannot call mutation tools or shell; writable children remain bounded by the parent policy.
18. Repeated spawn calls cannot exceed the runtime-wide active subagent cap and rejected requests leave no task record.
19. Effective `max_steps` reaches `Agent.maxIterations`; only explicitly time-bounded child executions receive an execution timer.
20. A child cannot request UI confirmation, remember a rule, widen its delegated envelope, or inherit unselected client/MCP tools.
21. Every terminal/startup-failure path cleans up its executor and releases
    capacity once and only once; unresolved cleanup retains reconciliation state.
22. Inline subagent summaries are bounded; oversized content is retained behind a cache reference.
23. Phase 3 persists tree/node/parent/depth/spawn lineage even though children
    cannot recursively spawn.
24. Schema exposure and runtime spawn validation use the same effective spawn
    guard, with runtime enforcement authoritative.
25. A resumed/forked child cannot reset depth, policy, spawn count, or shared
    budget ancestry.
26. An explicitly worktree-scoped spawn fails when its lease cannot be established;
    it never falls back to shared-workspace writes.
27. Child summaries and errors are redacted, bounded, and treated as untrusted
    delegated output before parent display or persistence.
28. Cancellation during bootstrap cannot leave a late-starting child running;
    the handle is registered before any execution side effect.
29. Parent loss before executor identity persistence closes the bootstrap gate
    and stops the child through the liveness/watchdog mechanism.
30. Terminal subagent results carry a typed reason through wait/result/replay;
    iteration/deadline exhaustion is distinguishable from normal completion.
31. Parent-turn cancellation or completion leaves accepted children running;
    cancellation before spawn admission cannot create a child afterward.
32. Later turns recover accepted children by session ownership, even when the
    spawning turn never received its response; counters and deadlines persist.
33. Explicit bulk stop fences admission and includes accepted bootstrapping
    children without cancelling unrelated sessions' tasks.

---

## 14. Phase 3 verification scenarios

- Given an available executor and empty capacity, when a read-only subagent is
  spawned, then tree lineage and capacity are reserved, child `run.start`
  returns a new session id, and the task reaches `running` with those identities
  persisted.
- Given an unknown caller-supplied `session_id`, when normal `run.start` is used,
  then runtime keeps resume semantics and returns `SESSION_NOT_FOUND`.
- Given a read-only delegated envelope, when child requests `shell`, `write`,
  `edit`, or `apply_patch`, then execution is hard-denied without a UI request.
- Given a tool name absent from the child catalog, when parent validates spawn,
  then spawn fails before task persistence or process creation.
- Given the active subagent cap is reached, when another spawn is requested,
  then runtime returns `task_capacity_exceeded` and creates no task record.
- Given `max_steps` and timeout are omitted, when child Agent is constructed,
  then the 50-step default applies and no executor timer is armed.
- Given more than 32 children have completed, when capacity is available,
  then another child may start while preserving lineage and name uniqueness.
- Given child ignores `run.cancel`, when the exit grace period elapses, then the
  process group is force-killed and the task becomes `cancelled` once.
- Given parent runtime exits with a live child, when orphan recovery runs, then
  the persisted executor is terminated and capacity is not reconstructed as
  active work.
- Given a host-owned runtime without a subagent executor factory, when
  `initialize` responds, then `supported_task_kinds` omits `subagent`.
- Given final child output exceeds 64 KiB, when result is persisted, then inline
  summary is truncated explicitly and the full output has a cache id.
- Given a child reaches the Phase 3 depth boundary, when its tool catalog is
  built, then the spawn tool is absent; if a raw spawn request is still sent,
  the runtime rejects it with the same spawn-guard reason.
- Given child bootstrap fails after capacity reservation, when cleanup runs,
  then the active lease is released exactly once while the durable spawn attempt
  remains auditable.
- Given a worktree-required spawn and worktree setup failure, when launch is
  evaluated, then no child starts in `live_workspace`.
- Given provider errors include credentials or organization identifiers, when
  child failure is returned, then display, transcript metadata, and task result
  contain only redacted structured failure data.
- Given explicit task cancellation before `start`, during identity persistence, or during
  `run.start`, when startup resumes, then no model/tool work starts after the
  accepted stop, the executor exits, and capacity is released exactly once.
- Given parent shutdown races with handle registration, when admission closes,
  then every accepted handle is included in cleanup and no late child escapes.
- Given parent death between process creation and identity persistence, when
  the liveness pipe closes or bootstrap watchdog expires, then the child exits
  without model/tool work even though registry recovery has no PID.
- Given executor identity/session persistence fails, when bootstrap rejects,
  then the executor is stopped and the failure is queryable if storage recovers;
  no failed write is reported as a durable success.
- Given cleanup cannot confirm exit, when a spawn requests the occupied slot,
  then capacity is not reused until reconciliation confirms shutdown.
- Given iteration exhaustion with a partial result, when the child emits its
  final event, then wait/result/replay report `failed` + `max_steps`, regardless
  of summary wording or summary generation failure.
- Given a deadline fires during bootstrap, model/tool work, or result capture,
  when abort propagates, then the cause is `timeout`, not ordinary cancellation.
- Given cancellation and normal completion race, when terminal state is stored,
  then the first accepted cause is retained and late events cannot overwrite it.
- Given parent-turn cancellation before spawn admission, when a pending approval
  or validation resolves, then no child is admitted for that cancelled turn.
- Given an accepted child is bootstrapping or running, when the parent turn
  completes or is cancelled, then only its wait stops; the child retains its own
  deadline and policy, and a later turn can list and retrieve its result.
- Given an accepted spawn response is lost when the parent turn stops, when the
  next turn lists session tasks, then it finds the existing task and lineage.
- Given many children have completed, when another parent turn or resumed
  session requests a child, then available concurrency permits admission.
- Given explicit all-session-task stop races with bootstrap/new admission, when
  the stop fence is installed, then accepted tasks are stopped and no pending
  spawn in that scope escapes; unrelated session tasks continue.

---

## 15. Related docs

- `dev-docs/specs/shell-background-execution.md`
- [Worktree management](./worktree.md)
- `dev-docs/specs/tui-bang-shell-mode.md`
- `dev-docs/specs/ui-protocol.md`
- `dev-docs/specs/backlog.md` (`B-030`, `B-035`)
- `dev-docs/comparisons/subagent-implementations.md`
