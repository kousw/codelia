// Shell, tasks, tool.call, MCP, skills, context and ui.context.update
// (Phase 2).
import { group, invalid, type Sample, typed } from "./helpers";

const truncated = { stdout: false, stderr: false, combined: false };
const shellTask = {
	task_id: "task-1",
	state: "completed",
	command_preview: "echo hi",
	created_at: "2026-11-22T00:00:00.000Z",
	updated_at: "2026-11-22T00:00:01.000Z",
	exit_code: 0,
	stdout: "hi\n",
	stderr: "",
	truncated,
	duration_ms: 12.5,
};
const task = {
	task_id: "task-2",
	key: "build-1234abcd",
	kind: "subagent",
	workspace_mode: "live_workspace",
	state: "running",
	name: "Mika",
	created_at: "2026-11-22T00:00:00.000Z",
	updated_at: "2026-11-22T00:00:01.000Z",
	exit_code: null,
	duration_ms: null,
	usage: { total_tokens: 1200, total_cost_usd: 0.02 },
	progress: {
		step: 2,
		phase: "tool",
		current_tool: {
			name: "read",
			tool_call_id: "call-1",
			started_at: "2026-11-22T00:00:01.000Z",
		},
		tool_calls: 3,
		updated_at: "2026-11-22T00:00:01.000Z",
	},
	subagent: {
		tree_id: "tree-1",
		node_id: "node-1",
		parent_node_id: "root",
		owner_session_id: "session-1",
		depth: 1,
		spawn_index: 0,
		context_mode: "fresh",
		effective_policy_id: "policy-1",
		workspace_lease_id: "lease-1",
	},
};
const usage = {
	provider: "openai",
	model: "gpt-6.1-sol",
	limit_tokens: 270000,
	used_tokens: 12000,
	input_tokens: 11000,
	left_percent: 95.5,
	basis: "provider",
	breakdown: [
		{ category: "messages", tokens: 9000 },
		{ category: "images", tokens: 500, count: 1 },
	],
};

export const taskSamples: Sample[] = [
	...group("ui_to_runtime_request", "shell.exec", [
		typed("with timeout", { command: "ls", timeout_seconds: 30 }),
		invalid("missing command", { timeout_seconds: 30 }),
	]),
	...group("runtime_to_ui_response", "shell.exec", [
		{
			// `signal: null` collapses to absent in Rust.
			case: "finished",
			value: {
				command_preview: "ls",
				exit_code: 0,
				signal: null,
				stdout: "a\n",
				stderr: "",
				truncated: { ...truncated, stdout: true },
				duration_ms: 4,
				stdout_cache_id: "cache-1",
			},
			expect: "typed",
			ts: "valid",
			lossy: true,
		},
		invalid("missing exit code key", {
			command_preview: "ls",
			stdout: "",
			stderr: "",
			truncated,
			duration_ms: 1,
		}),
	]),
	...group("ui_to_runtime_request", "shell.start", [
		typed("start", { command: "bun run build" }),
		invalid("missing command", {}),
	]),
	...group("runtime_to_ui_response", "shell.start", [
		typed("queued", {
			...shellTask,
			state: "queued",
			exit_code: null,
			duration_ms: null,
		}),
		invalid("missing task state", { ...shellTask, state: undefined }),
	]),
	...group("ui_to_runtime_request", "shell.wait", [
		typed("bounded wait", { task_id: "task-1", wait_timeout_seconds: 120 }),
		invalid("missing task id", {}),
	]),
	...group("runtime_to_ui_response", "shell.wait", [
		typed("finished task", shellTask),
		typed("still running", {
			...shellTask,
			state: "running",
			still_running: true,
		}),
		typed("detached", { task_id: "task-1", detached: true, state: "running" }),
		{
			// An added optional field must not steer the branch choice: the
			// task branch fails (no updated_at), so this is still a detach.
			case: "detached with an extra created_at",
			value: {
				task_id: "task-1",
				detached: true,
				state: "running",
				created_at: "2026-11-22T00:00:00.000Z",
			},
			expect: "typed",
			ts: "valid",
			lossy: true,
		},
		invalid("neither task nor detach", { task_id: "task-1", state: "running" }),
	]),
	...group("ui_to_runtime_request", "shell.detach", [
		typed("detach", { task_id: "task-1" }),
		invalid("missing task id", {}),
	]),
	...group("runtime_to_ui_response", "shell.detach", [
		typed("detached", { task_id: "task-1", detached: true, state: "running" }),
		invalid("not detached", {
			task_id: "task-1",
			detached: false,
			state: "running",
		}),
	]),
	...group("ui_to_runtime_request", "shell.output", [
		typed("one line", {
			task_id: "task-1",
			stream: "stdout",
			line_number: 3,
			char_limit: 200,
		}),
		invalid("missing task id", {}),
	]),
	...group("runtime_to_ui_response", "shell.output", [
		typed("cached output", {
			task_id: "task-1",
			stream: "stderr",
			cached: true,
			ref_id: "cache-2",
			content: "warning",
		}),
		invalid("missing output state", {}),
	]),
	...group("ui_to_runtime_request", "shell.list", [
		typed("limit", { limit: 20 }),
		{
			// Truncated by the runtime, as before the catalog existed.
			case: "fractional limit",
			value: { limit: 2.5 },
			expect: "error",
			ts: "valid",
		},
		invalid("invalid limit", { limit: "many" }),
	]),
	...group("runtime_to_ui_response", "shell.list", [
		typed("tasks", { tasks: [shellTask] }),
		invalid("missing tasks", {}),
	]),
	...group("ui_to_runtime_request", "task.spawn", [
		typed("subagent with model", {
			kind: "subagent",
			name: "Mika",
			prompt: "Review the parser",
			workspace_mode: "worktree",
			model: { provider: "openai", name: "gpt-6.1-sol", fast: true },
			workspace_access: "read-only",
			max_steps: 40,
		}),
		invalid("missing kind", { prompt: "x" }),
	]),
	...group("runtime_to_ui_response", "task.spawn", [
		typed("summary", task),
		typed("finished shell task", {
			...task,
			kind: "shell",
			state: "completed",
			exit_code: 0,
			duration_ms: 30,
			stdout: "ok",
			truncated,
			artifacts: [{ type: "patch", ref: "patch-1" }],
			subagent: undefined,
			progress: undefined,
		}),
		invalid("missing task id", { ...task, task_id: undefined }),
	]),
	...group("ui_to_runtime_request", "task.list", [
		typed("running subagents", { kind: "subagent", state: "running" }),
		typed("defaults", {}),
		invalid("invalid limit", { limit: "many" }),
	]),
	...group("runtime_to_ui_response", "task.list", [
		typed("tasks", { tasks: [task] }),
		typed("empty session with other-session runtime tasks", {
			tasks: [],
			runtime_active_count: 2,
		}),
		invalid("task without workspace mode", {
			tasks: [{ ...task, workspace_mode: undefined }],
		}),
	]),
	...group("ui_to_runtime_request", "task.status", [
		typed("by id", { task_id: "task-2" }),
		invalid("missing task id", {}),
	]),
	...group("runtime_to_ui_response", "task.status", [
		typed("task", task),
		{
			...typed("task with a detached worktree", {
				...task,
				workspace_mode: "worktree",
				worktree_path: "/worktrees/project/example",
				branch: null,
			}),
			// Rust collapses the optional nullable branch to None.
			lossy: true,
		},
		{
			// An unknown cost may be sent as `null`, which collapses in Rust.
			case: "unknown cost",
			value: { ...task, usage: { total_tokens: 5, total_cost_usd: null } },
			expect: "typed",
			ts: "valid",
			lossy: true,
		},
		invalid("missing task state", { ...task, state: undefined }),
	]),
	...group("runtime_to_ui_response", "task.result", [
		typed("not finished", null),
		typed("finished", { ...task, state: "completed", summary: "Done" }),
		typed("finished worktree", {
			...task,
			workspace_mode: "worktree",
			state: "completed",
			working_directory: "/worktrees/parser",
			worktree_path: "/worktrees/parser",
			branch: "codelia/parser",
			base_sha: "a".repeat(40),
			head_sha: "b".repeat(40),
			has_changes: true,
		}),
		{
			case: "finished detached worktree with unavailable HEAD",
			value: {
				...task,
				workspace_mode: "worktree",
				state: "failed",
				worktree_path: "/worktrees/parser",
				branch: null,
				base_sha: "a".repeat(40),
				head_sha: null,
				has_changes: true,
			},
			expect: "typed",
			ts: "valid",
			lossy: true,
		},
		invalid("invalid task result", {}),
	]),
	...group("ui_to_runtime_request", "tool.call", [
		typed("with arguments", { name: "todo_read", arguments: {} }),
		invalid("array arguments", { name: "todo_read", arguments: [] }),
	]),
	...group("runtime_to_ui_response", "tool.call", [
		typed("tool output", { ok: true, result: "Todo list is empty" }),
		typed("failed with null output", { ok: false, result: null }),
		invalid("result key missing", { ok: true }),
	]),
	...group("ui_to_runtime_request", "mcp.list", [
		typed("configured", { scope: "configured" }),
		invalid("invalid scope", { scope: 1 }),
	]),
	...group("runtime_to_ui_response", "mcp.list", [
		typed("servers", {
			servers: [
				{
					id: "docs",
					transport: "http",
					source: "project",
					enabled: true,
					state: "auth_required",
					tools: 0,
					last_error: "401",
				},
			],
		}),
		invalid("missing servers", {}),
	]),
	...group("ui_to_runtime_request", "skills.list", [
		typed("reload", { force_reload: true }),
		invalid("invalid reload flag", { force_reload: 1 }),
	]),
	...group("runtime_to_ui_response", "skills.list", [
		typed("catalog", {
			skills: [
				{
					id: "s1",
					name: "review",
					description: "Review code",
					path: "/skills/review/SKILL.md",
					dir: "/skills/review",
					scope: "repo",
					mtime_ms: 1767225600000,
				},
			],
			errors: [{ path: "/skills/bad/SKILL.md", message: "missing name" }],
			truncated: false,
		}),
		invalid("missing skills", {}),
	]),
	...group("ui_to_runtime_request", "context.inspect", [
		typed("everything", { include_agents: true, include_skills: true }),
		invalid("invalid include skills", { include_skills: 1 }),
	]),
	...group("runtime_to_ui_response", "context.inspect", [
		typed("snapshot", {
			runtime_working_dir: "/work",
			ui_context: { cwd: "/work", active_file_path: "src/main.rs" },
			runtime_environment: { preset: "tui-local" },
			agents: {
				enabled: true,
				root_dir: "/work",
				working_dir: "/work",
				covered_dirs: ["/work"],
				initial_files: [
					{ path: "/work/AGENTS.md", mtime_ms: 1, size_bytes: 100 },
				],
				loaded_files: [],
			},
			skills: {
				root_dir: "/work",
				working_dir: "/work",
				catalog: { skills: [], errors: [], truncated: false },
				loaded_versions: [{ path: "/skills/review/SKILL.md", mtime_ms: 2 }],
			},
		}),
		invalid("invalid working directory", { runtime_working_dir: 1 }),
	]),
	...group("ui_to_runtime_request", "context.usage", [
		typed("no params", {}),
		invalid("not an object", []),
	]),
	...group("runtime_to_ui_response", "context.usage", [
		typed("provider usage", { ...usage, session_id: "session-1" }),
		typed("no agent yet", {
			provider: null,
			model: null,
			limit_tokens: null,
			used_tokens: null,
			input_tokens: null,
			left_percent: null,
			basis: "none",
			breakdown: [],
		}),
		invalid("missing used tokens key", { ...usage, used_tokens: undefined }),
	]),
	...group("ui_to_runtime_request", "telemetry.get", [
		typed("no params", {}),
		invalid("not an object", []),
	]),
	...group("runtime_to_ui_response", "telemetry.get", [
		typed("snapshot", {
			session_id: "session-1",
			active_run_id: null,
			context: usage,
			session_summary: {
				total_calls: 1,
				total_tokens: 150,
				total_input_tokens: 100,
				total_output_tokens: 50,
				total_output_reasoning_tokens: 0,
				total_cached_input_tokens: 20,
				total_cache_creation_tokens: 0,
				total_input_image_tokens: 0,
				cache_hit_calls: 1,
				cache_miss_calls: 0,
				cache_unknown_calls: 0,
				total_cost_usd: 0.004,
				retry_count: 0,
				retry_wait_ms: 0,
				tool_calls: 0,
				tool_errors: 0,
				tool_exec_ms: 0,
				tool_approval_wait_ms: 0,
				compaction_count: 0,
				compaction_duration_ms: 0,
				by_model: {},
			},
			run_summary: null,
			recent_calls: [],
			recent_tools: [],
			runtime: {
				startup_phases: [{ name: "sandbox_mode", duration_ms: 3 }],
				agent_init_phases: [{ name: "mcp_tools", duration_ms: 18 }],
				active_subagents: 0,
				max_concurrent_subagents: 8,
				backpressure_events: 0,
				memory: {
					rss_bytes: 50_000_000,
					heap_used_bytes: 20_000_000,
					heap_total_bytes: 30_000_000,
					external_bytes: 1_000_000,
					array_buffers_bytes: 500_000,
				},
			},
		}),
		invalid("missing runtime snapshot", { context: usage }),
	]),
	...group("ui_to_runtime_notification", "ui.context.update", [
		typed("selection", {
			cwd: "/work",
			workspace_root: "/work",
			active_file: { path: "src/main.rs", language_id: "rust" },
			selection: {
				path: "src/main.rs",
				range: {
					start: { line: 1, column: 0 },
					end: { line: 1, column: 10 },
				},
				selected_text: "fn main()",
			},
		}),
		{
			// wireCount(): the runtime accepts any number; Rust only sends integers.
			case: "fractional line",
			value: {
				selection: {
					path: "a",
					range: {
						start: { line: 0.5, column: 0 },
						end: { line: 1, column: 0 },
					},
				},
			},
			expect: "error",
			ts: "valid",
		},
		invalid("invalid working directory", { cwd: 42 }),
	]),
	...[
		"shell.status",
		"shell.cancel",
		"task.wait",
		"task.cancel",
		"task.result",
	].flatMap((method) =>
		group("ui_to_runtime_request", method, [
			typed("by id", { task_id: "task-1" }),
			invalid("missing task id", {}),
		]),
	),
	...["shell.status", "shell.cancel", "task.wait", "task.cancel"].flatMap(
		(method) => {
			const info = method.startsWith("shell.") ? shellTask : task;
			return group("runtime_to_ui_response", method, [
				typed(
					"task",
					method.endsWith(".cancel") ? { ...info, state: "cancelled" } : info,
				),
				invalid("missing task state", { ...info, state: undefined }),
			]);
		},
	),
];
