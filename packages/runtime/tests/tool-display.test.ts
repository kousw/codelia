import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DependencyKey, ToolContext } from "@codelia/core";
import {
	ToolCallDisplaySchema,
	ToolResultDisplaySchema,
} from "@codelia/shared-types";
import { createDecisionTool } from "../src/decisions/tool";
import { createMcpCallTool } from "../src/mcp/discovery-tools";
import { createSandboxKey, SandboxContext } from "../src/sandbox/context";
import { createApplyPatchTool } from "../src/tools/apply-patch";
import {
	buildPermissionDeniedDisplay,
	clipLine,
	compactDisplayUrl,
	previewLines,
} from "../src/tools/display-helpers";
import { createDoneTool } from "../src/tools/done";
import { createEditTool } from "../src/tools/edit";
import { createReadTool } from "../src/tools/read";
import {
	buildShellCancelDisplay,
	buildShellListDisplay,
	buildShellLogsDisplay,
	buildShellTerminalDisplay,
	formatShellRunCallDisplay,
} from "../src/tools/shell-display";
import { createSubagentTaskTools } from "../src/tools/task";
import {
	createTodoNewTool,
	createTodoPatchTool,
} from "../src/tools/todo-mutate";
import { createTodoReadTool } from "../src/tools/todo-read";
import { createToolOutputCacheGrepTool } from "../src/tools/tool-output-cache";
import { createWebfetchTool } from "../src/tools/webfetch";
import { createWriteTool } from "../src/tools/write";

const createToolContext = (): ToolContext => {
	const cache = new Map<string, unknown>();
	const deps: Record<string, unknown> = Object.create(null);
	return {
		deps,
		resolve: async <T>(key: DependencyKey<T>): Promise<T> => {
			if (cache.has(key.id)) return cache.get(key.id) as T;
			const value = await key.create();
			cache.set(key.id, value);
			return value;
		},
	};
};

describe("runtime tool display helpers", () => {
	test("clipLine normalizes whitespace and bounds length", () => {
		expect(clipLine("  hello\n\tworld  ", 20)).toBe("hello world");
		expect(clipLine("abcdefghij", 7)).toBe("abcd...");
	});

	test("previewLines preserves ref: lines and uses head+tail for large previews", () => {
		const gitHead = "ref: refs/heads/main\n";
		expect(previewLines(gitHead, 12, 1024)).toEqual({
			text: "ref: refs/heads/main",
			truncated: false,
		});

		const manyLines = Array.from(
			{ length: 20 },
			(_, i) => `line ${i + 1}`,
		).join("\n");
		const headTail = previewLines(manyLines, 6, 4096);
		expect(headTail.truncated).toBe(true);
		expect(headTail.text.split("\n")).toHaveLength(6);
		expect(headTail.text).toContain("line 1");
		expect(headTail.text).toContain("line 20");
		expect(headTail.text).toContain("lines omitted");

		const sevenLines = Array.from({ length: 7 }, (_, i) => `l${i + 1}`).join(
			"\n",
		);
		expect(previewLines(sevenLines, 6, 4096).text.split("\n")).toHaveLength(6);

		const byteBounded = previewLines("a".repeat(200), 3, 20);
		expect(byteBounded.truncated).toBe(true);
		expect(Buffer.byteLength(byteBounded.text, "utf8")).toBeLessThanOrEqual(20);
	});

	test("compactDisplayUrl removes credentials, query, fragment, and redacts non-http or malformed URLs", () => {
		expect(
			compactDisplayUrl(
				"https://user:secret@example.com/docs/page?token=abc#section",
			),
		).toBe("example.com/docs/page");
		expect(compactDisplayUrl("https://example.com/")).toBe("example.com");
		expect(compactDisplayUrl("user:s3cret@example.com/x?t=1")).toBe(
			"(unsupported url)",
		);
		expect(
			compactDisplayUrl(
				"https://user@example.com:demoPass@example.invalid:bad/path",
			),
		).toBe("(invalid url)");
		expect(compactDisplayUrl("//user:demoPass@example.invalid:bad/path")).toBe(
			"(invalid url)",
		);
		expect(compactDisplayUrl("ftp://u:p@h h/x")).toBe("(invalid url)");
	});

	test("buildPermissionDeniedDisplay preserves non-shell call summary and catches wrapped review_evidence_*", () => {
		const shellDenied = buildPermissionDeniedDisplay("shell", {
			decision: "deny",
			reason:
				"review_denied: Auto approve denied this action. Do not pursue the same effect by another means.",
		});
		expect(ToolResultDisplaySchema.parse(shellDenied)).toEqual(shellDenied);
		expect(shellDenied.category).toBe("denied");
		expect(shellDenied.preserve_call_summary).toBe(true);
		expect(shellDenied.reason).not.toContain("Do not pursue");

		const wrappedEvidence = buildPermissionDeniedDisplay("shell", {
			decision: "deny",
			reason:
				"confirmation_required: review_evidence_credential: Sensitive data.",
		});
		expect(wrappedEvidence.category).toBe("review_held");
		expect(wrappedEvidence.summary).toBe("Shell: command held before review");
		expect(wrappedEvidence.preserve_call_summary).toBeUndefined();

		const writeDenied = buildPermissionDeniedDisplay("write", {
			decision: "deny",
			reason: "User denied write",
		});
		expect(writeDenied.category).toBe("denied");
		expect(writeDenied.preserve_call_summary).toBe(true);

		const clarify = buildPermissionDeniedDisplay("write", {
			decision: "deny",
			reason:
				"review_user_decision_required: Ask the user before proposing this action again.",
			clarification: { missing: "target" },
		});
		expect(clarify.category).toBe("clarification_required");
		expect(clarify.preserve_call_summary).toBe(true);
	});
});

describe("runtime tool display payloads", () => {
	test("shell-display produces schema-valid call/terminal/logs/list payloads", () => {
		const call = formatShellRunCallDisplay({
			command: "bun run test",
			detached_wait: true,
			escalation: "unsandboxed",
		});
		expect(ToolCallDisplaySchema.parse(call)).toMatchObject({
			label: "Shell",
			target_kind: "command",
			badges: ["detached wait", "unsandboxed"],
		});

		const task = {
			version: 1 as const,
			owner_runtime_id: "rt-1",
			owner_pid: 1234,
			task_id: "t1",
			kind: "shell" as const,
			workspace_mode: "live_workspace" as const,
			state: "completed" as const,
			title: "false",
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:01Z",
			result: {
				exit_code: 1,
				duration_ms: 42,
				stdout: "out\n",
				stderr: "boom\n",
			},
		};
		const terminal = buildShellTerminalDisplay(task, "shell-1", "run", {
			stdout: "out",
			stderr: "boom",
			includeStderr: true,
		});
		expect(terminal.isError).toBe(true);
		expect(ToolResultDisplaySchema.parse(terminal.display)).toMatchObject({
			kind: "shell",
			exit_code: 1,
			stdout_preview: "out",
			stderr_preview: "boom",
		});

		const logs = buildShellLogsDisplay({
			key: "shell-1",
			stream: "stderr",
			source: "live",
			content: "a\nb\nc",
		});
		expect(ToolResultDisplaySchema.parse(logs)).toMatchObject({
			kind: "shell_logs",
			stream: "stderr",
			source: "live",
		});

		const list = buildShellListDisplay([task], () => "shell-1", false);
		expect(ToolResultDisplaySchema.parse(list)).toMatchObject({
			kind: "shell_list",
			running_count: 0,
		});
	});

	test("read, write, edit emit schema-valid displays and UI-only error flags", async () => {
		const tempRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "codelia-display-test-"),
		);
		try {
			const sandbox = await SandboxContext.create(tempRoot);
			const sandboxKey = createSandboxKey(sandbox);
			const ctx = createToolContext();

			const writeTool = createWriteTool(sandboxKey);
			expect(
				ToolCallDisplaySchema.parse(
					writeTool.formatCallDisplay?.({ file_path: "a.txt", content: "hi" }),
				),
			).toMatchObject({ label: "Write", target: "a.txt", target_kind: "file" });

			const writeRes = await writeTool.executeRaw(
				JSON.stringify({ file_path: "a.txt", content: "hello\n" }),
				ctx,
			);
			expect(writeRes.type).toBe("json");
			expect(writeRes.display_is_error).toBeUndefined();
			expect(ToolResultDisplaySchema.parse(writeRes.display)).toMatchObject({
				kind: "diff",
				file_path: "a.txt",
			});

			const readTool = createReadTool(sandboxKey);
			const missing = await readTool.executeRaw(
				JSON.stringify({ file_path: "missing.txt" }),
				ctx,
			);
			expect(missing.type).toBe("text");
			if (missing.type === "text") {
				expect(missing.text).toBe("File not found: missing.txt");
			}
			expect(missing.display_is_error).toBe(true);
			expect(ToolResultDisplaySchema.parse(missing.display)).toMatchObject({
				kind: "generic",
			});

			const editTool = createEditTool(sandboxKey);
			const editRes = await editTool.executeRaw(
				JSON.stringify({
					file_path: "a.txt",
					old_string: "hello",
					new_string: "world",
					dry_run: true,
				}),
				ctx,
			);
			expect(ToolResultDisplaySchema.parse(editRes.display)).toMatchObject({
				kind: "diff",
				file_path: "a.txt",
				dry_run: true,
			});
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});

	test("todo tools emit structured todo displays and error flags on bad patch", async () => {
		const tempRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "codelia-todo-display-"),
		);
		try {
			const sandbox = await SandboxContext.create(tempRoot);
			const sandboxKey = createSandboxKey(sandbox);
			const ctx = createToolContext();

			const todoNew = createTodoNewTool(sandboxKey);
			const created = await todoNew.executeRaw(
				JSON.stringify({
					todos: [{ id: "1", content: "Ship it", status: "in_progress" }],
				}),
				ctx,
			);
			expect(created.display_is_error).toBeUndefined();
			expect(ToolResultDisplaySchema.parse(created.display)).toMatchObject({
				kind: "todo",
				operation: "new",
				stats: { pending: 0, in_progress: 1, completed: 0 },
			});

			const todoRead = createTodoReadTool(sandboxKey);
			const readRes = await todoRead.executeRaw("{}", ctx);
			expect(ToolResultDisplaySchema.parse(readRes.display)).toMatchObject({
				kind: "todo",
				operation: "read",
				next_id: "1",
			});

			const todoPatch = createTodoPatchTool(sandboxKey);
			const badPatch = await todoPatch.executeRaw(
				JSON.stringify({ updates: [{ id: "missing", status: "completed" }] }),
				ctx,
			);
			expect(badPatch.display_is_error).toBe(true);
			expect(ToolResultDisplaySchema.parse(badPatch.display)).toMatchObject({
				kind: "todo",
				operation: "patch",
			});
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});

	test("webfetch sanitizes URL in display and marks errors with display_is_error", async () => {
		const tool = createWebfetchTool();
		expect(
			ToolCallDisplaySchema.parse(
				tool.formatCallDisplay?.({
					url: "https://example.com/a?secret=1#top",
				}),
			),
		).toMatchObject({
			label: "WebFetch",
			target: "example.com/a",
		});

		const invalid = await tool.executeRaw(
			JSON.stringify({
				url: "https://user:secret@example.invalid:bad/path?token=demo#frag",
			}),
			createToolContext(),
		);
		expect(invalid.display_is_error).toBe(true);
		const invalidDisplay = ToolResultDisplaySchema.parse(invalid.display);
		expect(invalidDisplay.kind).toBe("webfetch");
		expect(invalidDisplay.summary).not.toContain("token=demo");
		expect(invalidDisplay.summary).not.toContain("secret");
		expect(invalidDisplay.summary).not.toContain("#frag");

		const done = createDoneTool();
		expect(
			ToolCallDisplaySchema.parse(done.formatCallDisplay?.({ message: "ok" })),
		).toMatchObject({ label: "Done", silent: true });
	});

	test("shell_cancel, task_spawn, tool_output_cache_grep, and mcp_call displays match contracts", async () => {
		const cancelledTask = {
			version: 1 as const,
			owner_runtime_id: "rt-1",
			owner_pid: 1234,
			task_id: "t2",
			kind: "shell" as const,
			workspace_mode: "live_workspace" as const,
			state: "cancelled" as const,
			title: "sleep 30",
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:01Z",
			cancellation_reason: "cancelled",
		};
		// Explicit shell_cancel treats cancelled state as expected (non-error); only failed is error.
		const cancelDisplay = buildShellCancelDisplay(cancelledTask, "shell-2");
		expect(cancelDisplay.isError).toBe(false);
		expect(ToolResultDisplaySchema.parse(cancelDisplay.display)).toMatchObject({
			kind: "shell",
			operation: "cancel",
			state: "cancelled",
		});

		const taskTools = createSubagentTaskTools(
			{} as never,
			() => "sess-1",
			async () => cancelledTask,
		);
		const spawnTool = taskTools.find((t) => t.name === "task_spawn");
		const spawnCall = ToolCallDisplaySchema.parse(
			spawnTool?.formatCallDisplay?.({
				name: "Maple",
				label: "Review parser",
				workspace_mode: "worktree",
				workspace_access: "read-only",
				background: false,
			}),
		);
		expect(spawnCall).toMatchObject({
			label: "Agent",
			summary: "Maple — Review parser",
			badges: ["worktree", "read-only", "foreground"],
		});

		const grepTool = createToolOutputCacheGrepTool({
			save: async () => {
				throw new Error("unused");
			},
			grep: async () => "No matches for: needle",
		});
		const grepRes = await grepTool.executeRaw(
			JSON.stringify({ ref_id: "r1", pattern: "needle" }),
			createToolContext(),
		);
		expect(ToolResultDisplaySchema.parse(grepRes.display)).toMatchObject({
			kind: "generic",
			summary: 'No matches for "needle"',
		});

		const mcpCall = createMcpCallTool({
			findTool: () => undefined,
			invokeTool: async () => ({ type: "text", text: "ok" }),
			authorizeInvocation: async ({ execute }) => execute(),
		});
		const mcpErr = await mcpCall.executeRaw(
			JSON.stringify({ server: "missing", tool: "ping" }),
			createToolContext(),
		);
		expect(mcpErr.display_is_error).toBe(true);
		expect(ToolResultDisplaySchema.parse(mcpErr.display)).toMatchObject({
			kind: "generic",
		});
	});

	test("handles round-2 edge cases: partial apply_patch, emoji task ids, task_cancel_all, decision, todo validation, and bare permission codes", async () => {
		const bareUserDenied = buildPermissionDeniedDisplay("write", {
			decision: "deny",
			reason: "user_denied",
		});
		expect(bareUserDenied).toMatchObject({
			kind: "permission_denied",
			summary: "Permission denied",
			preserve_call_summary: true,
		});
		expect(bareUserDenied.reason).toBeUndefined();

		const bareConfirm = buildPermissionDeniedDisplay("shell", {
			decision: "deny",
			reason: "confirmation_required",
		});
		expect(bareConfirm).toMatchObject({
			kind: "permission_denied",
			summary: "Confirmation required",
			preserve_call_summary: true,
		});
		expect(bareConfirm.reason).toBeUndefined();

		const tempRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "codelia-r2-display-"),
		);
		try {
			const sandbox = await SandboxContext.create(tempRoot);
			const sandboxKey = createSandboxKey(sandbox);
			const applyPatch = createApplyPatchTool(sandboxKey);
			const patchErrDisplay = ToolResultDisplaySchema.parse(
				applyPatch.formatErrorDisplay?.(
					new Error(
						[
							"Error applying patch: failed on M b.ts: EACCES",
							"Patch apply state: 1 applied, 1 failed, 1 remaining",
							"Applied:",
							"- M a.ts",
							"Failed:",
							"- M b.ts: EACCES",
							"Remaining (not applied):",
							"- A c.ts",
						].join("\n"),
					),
					"{}",
				),
			);
			expect(patchErrDisplay).toMatchObject({
				kind: "generic",
				summary: "Error applying patch: failed on M b.ts: EACCES",
			});
			if (patchErrDisplay.kind === "generic") {
				expect(patchErrDisplay.detail_lines).toContain("Applied:");
				expect(patchErrDisplay.detail_lines).toContain("- M a.ts");
				expect(patchErrDisplay.detail_lines).toContain(
					"Remaining (not applied):",
				);
				expect(patchErrDisplay.detail_lines).toContain("- A c.ts");
			}

			const todoNew = createTodoNewTool(sandboxKey);
			const todoValidationDisplay = todoNew.formatErrorDisplay?.(
				new Error("Tool input validation failed for todo_new: bad status"),
				"{}",
			);
			expect(todoValidationDisplay).toMatchObject({
				kind: "todo",
				summary: "Invalid todo input",
			});
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}

		// Surrogate-safe short task IDs and repeat task_cancel_all counting
		const existingCancelled = {
			version: 1 as const,
			owner_runtime_id: "rt-1",
			owner_pid: 1234,
			task_id: "t-done",
			kind: "subagent" as const,
			workspace_mode: "live_workspace" as const,
			state: "cancelled" as const,
			title: "already stopped",
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:01Z",
			subagent: {
				owner_session_id: "sess-1",
				name: "Cedar",
				workspace_access: "read-only" as const,
			},
		};
		const taskTools = createSubagentTaskTools(
			{
				list: async () => [existingCancelled],
				cancelAll: async () => [existingCancelled],
				parentChannel: () => ({ request: async () => ({}) }),
			} as never,
			() => "sess-1",
			async () => existingCancelled as never,
		);
		const statusTool = taskTools.find((t) => t.name === "task_status");
		const emojiCall = ToolCallDisplaySchema.parse(
			statusTool?.formatCallDisplay?.({ task_id: "1234567😀rest" }),
		);
		expect(emojiCall.summary).toBe("1234567😀");
		expect(Buffer.from(emojiCall.summary ?? "", "utf8").toString("utf8")).toBe(
			emojiCall.summary ?? "",
		);

		const sendTool = taskTools.find((t) => t.name === "task_send_message");
		const emojiSend = ToolCallDisplaySchema.parse(
			sendTool?.formatCallDisplay?.({
				recipient: "1234567😀rest",
				content: "hi",
			}),
		);
		expect(emojiSend.summary).toBe("to 1234567😀");

		const cancelAllTool = taskTools.find((t) => t.name === "task_cancel_all");
		const repeatCancel = await cancelAllTool?.executeRaw(
			"{}",
			createToolContext(),
		);
		const repeatDisplay = ToolResultDisplaySchema.parse(repeatCancel?.display);
		expect(repeatDisplay).toMatchObject({
			kind: "subagent_list",
			summary: "Cancelled: 0 new (1/1 already cancelled)",
		});
		if (repeatDisplay.kind === "subagent_list") {
			expect(repeatDisplay.tasks[0]?.is_error).toBe(false);
		}

		// Decision formatCallDisplay uses questions array
		const decisionTool = createDecisionTool({
			authorize: async () => ({ decision: "allow" }),
			auth: { storedKey: async () => undefined, env: () => undefined },
			store: {} as never,
		});
		const singleDecisionCall = ToolCallDisplaySchema.parse(
			decisionTool.formatCallDisplay?.({
				provider: "openai",
				questions: [
					{ name: "is_safe", type: "predicate", instructions: "ok?" },
				],
			}),
		);
		expect(singleDecisionCall.summary).toBe("openai: is_safe");

		const multiDecisionCall = ToolCallDisplaySchema.parse(
			decisionTool.formatCallDisplay?.({
				provider: "google",
				questions: [
					{ name: "q1", type: "predicate", instructions: "a" },
					{ name: "q2", type: "predicate", instructions: "b" },
				],
			}),
		);
		expect(multiDecisionCall.summary).toBe("google: 2 questions (q1, q2)");

		// Shell logs counts actual content lines, not omission marker
		const manyLogLines = Array.from({ length: 50 }, (_, i) => `log-${i}`).join(
			"\n",
		);
		const logsDisplay = buildShellLogsDisplay({
			key: "shell-1",
			stream: "stdout",
			source: "live",
			content: manyLogLines,
		});
		expect(logsDisplay.summary).toBe(
			"shell-1 stdout (live, 50 lines, truncated)",
		);
		expect(logsDisplay.content_preview?.split("\n")).toHaveLength(40);

		// Webfetch schemeless credentials and bad redirect never leak secrets
		const webfetch = createWebfetchTool({
			resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
			fetchImpl: (async () =>
				new Response(null, {
					status: 302,
					headers: {
						location: "//user:demoPass@example.invalid:bad/path",
					},
				})) as unknown as typeof fetch,
		});
		const schemeless = await webfetch.executeRaw(
			JSON.stringify({ url: "user:s3cret@example.com/x?t=1" }),
			createToolContext(),
		);
		expect(JSON.stringify(schemeless.display)).not.toContain("s3cret");
		expect(JSON.stringify(schemeless.display)).not.toContain("user:");

		const badRedirect = await webfetch.executeRaw(
			JSON.stringify({ url: "https://example.com/start" }),
			createToolContext(),
		);
		expect(JSON.stringify(badRedirect.display)).not.toContain("demoPass");
	});
});
