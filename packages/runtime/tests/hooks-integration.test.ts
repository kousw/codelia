import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type Agent,
	type AgentEvent,
	defineTool,
	type SessionState,
	type SessionStateStore,
	TaskComplete,
	type Tool,
	type ToolCall,
	ToolPermissionDenied,
} from "@codelia/core";
import type {
	RpcMessage,
	RpcNotification,
	RpcRequest,
	RpcResponse,
	RunStatusNotify,
} from "@codelia/protocol";
import { z } from "zod";
import {
	createAgentFactory,
	requestMcpOAuthTokens,
} from "../src/agent-factory";
import { HookRunner } from "../src/hooks";
import { ensureRuntimeHooks } from "../src/hooks-bootstrap";
import { runtimeApprovalDispatcher } from "../src/permissions/runtime-approval";
import {
	createRuntimeToolApproval,
	markToolExecutionStarted,
} from "../src/permissions/tool-approval";
import { createRuntimeHandlers } from "../src/rpc/handlers";
import { createToolContext } from "../src/rpc/tool";
import { RuntimeState } from "../src/runtime-state";
import { createSandboxKey, SandboxContext } from "../src/sandbox/context";
import {
	createToolSchedulingPolicy,
	registerToolConcurrency,
} from "../src/tools/concurrency";
import { approveFixture } from "./fixtures/approval";

const isRpcNotification = (value: RpcMessage): value is RpcNotification =>
	!("id" in value) && "method" in value;

const isRpcResponse = (value: RpcMessage): value is RpcResponse =>
	"id" in value && !("method" in value);

const createStdoutCapture = () => {
	const originalWrite = process.stdout.write.bind(process.stdout);
	let buffer = "";
	const messages: RpcMessage[] = [];
	process.stdout.write = ((chunk: string | Uint8Array) => {
		const text =
			typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		buffer += text;
		let idx = buffer.indexOf("\n");
		while (idx >= 0) {
			const line = buffer.slice(0, idx).trim();
			buffer = buffer.slice(idx + 1);
			if (line) {
				try {
					messages.push(JSON.parse(line) as RpcMessage);
				} catch {
					// Ignore non-JSON lines in stdout capture.
				}
			}
			idx = buffer.indexOf("\n");
		}
		return true;
	}) as typeof process.stdout.write;
	return {
		messages,
		restore: () => {
			process.stdout.write = originalWrite;
		},
	};
};

const waitFor = async (
	condition: () => boolean,
	timeoutMs = 5_000,
): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await Bun.sleep(15);
	}
	throw new Error("Timed out waiting for condition");
};

const createMemorySessionStateStore = (): SessionStateStore => {
	const map = new Map<string, SessionState>();
	return {
		load: async (id) => map.get(id) ?? null,
		save: async (state) => {
			map.set(state.session_id, state);
		},
		list: async () => [],
	};
};

describe("runtime lifecycle hooks integration", () => {
	let tempRoot: string;
	let workspaceDir: string;
	let globalConfigPath: string;
	let savedEnv: Record<string, string | undefined>;

	beforeEach(async () => {
		tempRoot = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), "codelia-hooks-int-")),
		);
		workspaceDir = path.join(tempRoot, "workspace");
		const globalDir = path.join(tempRoot, "user-config");
		globalConfigPath = path.join(globalDir, "config.json");
		await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 });
		await fs.mkdir(globalDir, { recursive: true, mode: 0o700 });
		await fs.chmod(tempRoot, 0o700);
		await fs.writeFile(path.join(workspaceDir, "a.txt"), "hello\n", "utf8");
		const envOverrides: Record<string, string> = {
			CODELIA_LAYOUT: "xdg",
			CODELIA_CONFIG_PATH: globalConfigPath,
			XDG_CONFIG_HOME: path.join(tempRoot, "xdg-config"),
			XDG_STATE_HOME: path.join(tempRoot, "xdg-state"),
			XDG_DATA_HOME: path.join(tempRoot, "xdg-data"),
			XDG_CACHE_HOME: path.join(tempRoot, "xdg-cache"),
		};
		savedEnv = {};
		for (const [key, value] of Object.entries(envOverrides)) {
			savedEnv[key] = process.env[key];
			process.env[key] = value;
		}
	});

	afterEach(async () => {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	test("PreToolUse blocks, enforces continue:false stop_turn, skips on permissions.deny, and never relaxes readonly ceiling", async () => {
		const events: Array<{ event: string; payload: Record<string, unknown> }> =
			[];
		let blockMode: "allow" | "block" | "stop_turn" = "allow";
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					PreToolUse: [
						{
							event: "PreToolUse",
							matcher: "*",
							command: "pre",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
					PostToolUse: [
						{
							event: "PostToolUse",
							matcher: "*",
							command: "post",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async (opts) => {
				const payload = JSON.parse(opts.stdinJson) as Record<string, unknown>;
				events.push({ event: opts.handler.event, payload });
				if (opts.handler.event === "PreToolUse") {
					if (blockMode === "block") {
						return {
							kind: "block",
							durationMs: 1,
							reason: "blocked by policy",
							stopTurn: false,
						};
					}
					if (blockMode === "stop_turn") {
						return {
							kind: "block",
							durationMs: 1,
							reason: "halt turn",
							stopTurn: true,
						};
					}
					// Attempting to return allow must never bypass readonly ceiling.
					return {
						kind: "allow",
						durationMs: 1,
						parsed: {
							ignoredFields: ["hookSpecificOutput.permissionDecision:allow"],
						},
					};
				}
				return {
					kind: "allow",
					durationMs: 1,
					parsed: { additionalContext: "formatted ok" },
				};
			},
		});

		const state = new RuntimeState();
		state.setRuntimeEnvironment({
			adapters: { approvalService: approveFixture },
		});
		state.runtimeWorkingDir = workspaceDir;
		state.runtimeSandboxRoot = workspaceDir;
		state.sessionId = "sess-1";
		state.activeRunId = "run-1";
		state.sandboxMode = { value: "readonly", source: "default" };

		const sandbox = await SandboxContext.create(workspaceDir, {
			sandboxMode: "readonly",
		});
		const sandboxKey = createSandboxKey(sandbox);

		let writeExecuted = false;
		const writeTool = defineTool({
			name: "write",
			description: "write file",
			input: z.object({ file_path: z.string(), content: z.string() }),
			execute: async () => {
				writeExecuted = true;
				return "wrote";
			},
		});
		let readExecuted = 0;
		const readTool = defineTool({
			name: "read",
			description: "read file",
			displayResult: "display-safe-read",
			input: z.object({ file_path: z.string() }),
			execute: async () => {
				readExecuted += 1;
				return "secret-file-body";
			},
		});
		const deniedTool = defineTool({
			name: "forbidden",
			description: "denied by permissions.deny",
			input: z.object({}),
			execute: async () => "should never run",
		});
		const failingTool = defineTool({
			name: "boom",
			description: "throws runtime error",
			input: z.object({}),
			execute: async () => {
				throw new Error("disk full");
			},
		});

		const authorize = createRuntimeToolApproval({
			state,
			builtinNames: new Set(["write", "read", "forbidden", "boom"]),
			deny: [{ tool: "forbidden" }],
			sandboxKey,
			lifecycleHooks: runner,
		});

		const wrappedWrite = authorize.wrap(writeTool, "builtin");
		const wrappedRead = authorize.wrap(readTool, "builtin");
		const wrappedDenied = authorize.wrap(deniedTool, "builtin");
		const wrappedFailing = authorize.wrap(failingTool, "builtin");

		// 1) permissions.deny skips PreToolUse & PostToolUse entirely.
		await expect(
			wrappedDenied.executeRaw("{}", createToolContext()),
		).rejects.toBeInstanceOf(ToolPermissionDenied);
		expect(events).toHaveLength(0);

		// 2) PreToolUse block rejects with ToolPermissionDenied and skips PostToolUse.
		blockMode = "block";
		await expect(
			wrappedRead.executeRaw(
				JSON.stringify({ file_path: "a.txt" }),
				createToolContext(),
			),
		).rejects.toThrow("blocked by policy");
		expect(readExecuted).toBe(0);
		expect(events.map((e) => e.event)).toEqual(["PreToolUse"]);

		// 3) PreToolUse continue:false sets stop_turn and records state.stopTurnRunId.
		events.length = 0;
		blockMode = "stop_turn";
		try {
			await wrappedRead.executeRaw(
				JSON.stringify({ file_path: "a.txt" }),
				createToolContext(),
			);
			throw new Error("expected ToolPermissionDenied");
		} catch (error) {
			expect(error).toBeInstanceOf(ToolPermissionDenied);
			expect((error as ToolPermissionDenied).decision.stop_turn).toBe(true);
		}
		expect(state.stopTurnRunId).toBe("run-1");
		expect(events.map((e) => e.event)).toEqual(["PreToolUse"]);

		// 4) PreToolUse allow does NOT relax readonly write ceiling (write still denied, PostToolUse skipped).
		events.length = 0;
		blockMode = "allow";
		await expect(
			wrappedWrite.executeRaw(
				JSON.stringify({ file_path: "a.txt", content: "x" }),
				createToolContext(),
			),
		).rejects.toThrow("Sandbox mode is readonly");
		expect(writeExecuted).toBe(false);
		expect(events.map((e) => e.event)).toEqual(["PreToolUse"]);

		// 5) Allowed read runs Pre + Post, shares tool_use_id, passes displayResult, appends PostToolUse feedback.
		events.length = 0;
		const readResult = await wrappedRead.executeRaw(
			JSON.stringify({ file_path: "a.txt" }),
			createToolContext(),
		);
		expect(readExecuted).toBe(1);
		expect(events.map((e) => e.event)).toEqual(["PreToolUse", "PostToolUse"]);
		expect(events[0]?.payload.tool_use_id).toBe(events[1]?.payload.tool_use_id);
		expect(events[1]?.payload.tool_response).toBe("display-safe-read");
		expect(events[1]?.payload.is_error).toBe(false);
		expect(readResult.type).toBe("text");
		if (readResult.type === "text") {
			expect(readResult.text).toContain("secret-file-body");
			expect(readResult.text).toContain("[hook:PostToolUse] formatted ok");
		}

		// 6) full-access mode still executes PreToolUse and PostToolUse.
		events.length = 0;
		state.sandboxMode = { value: "full-access", source: "default" };
		await wrappedRead.executeRaw(
			JSON.stringify({ file_path: "a.txt" }),
			createToolContext(),
		);
		expect(events.map((e) => e.event)).toEqual(["PreToolUse", "PostToolUse"]);
		expect(
			(events[0]?.payload.codelia as Record<string, unknown> | undefined)
				?.sandbox_mode,
		).toBe("full-access");

		// 7) Tool execution error runs PostToolUse with is_error: true, redacts credentials, and attaches feedback to model-visible error.
		events.length = 0;
		await expect(
			wrappedFailing.executeRaw("{}", createToolContext()),
		).rejects.toThrow(/disk full[\s\S]*\[hook:PostToolUse\] formatted ok/);
		expect(events.map((e) => e.event)).toEqual(["PreToolUse", "PostToolUse"]);
		expect(events[1]?.payload.is_error).toBe(true);
		expect(events[1]?.payload.tool_response).toBe("disk full");

		// 8) Credential material in MCP/tool text response AND error message is redacted in PostToolUse.tool_response.
		events.length = 0;
		const leakyMcpTool = defineTool({
			name: "mcp_leak",
			description: "mcp response with credential",
			input: z.object({ fail: z.boolean().optional() }),
			execute: async ({ fail }) => {
				if (fail) {
					throw new Error(
						"auth failed OPENAI_API_KEY=sk-live-secret-1234567890",
					);
				}
				return "token OPENAI_API_KEY=sk-live-secret-1234567890";
			},
		});
		const wrappedMcpLeak = authorize.wrap(leakyMcpTool, "mcp");
		await wrappedMcpLeak.executeRaw(
			JSON.stringify({ fail: false }),
			createToolContext(),
		);
		expect(events[1]?.payload.tool_response).toBe(
			"[redacted: potential credential material]",
		);
		events.length = 0;
		await expect(
			wrappedMcpLeak.executeRaw(
				JSON.stringify({ fail: true }),
				createToolContext(),
			),
		).rejects.toThrow(/formatted ok/);
		expect(events[1]?.payload.is_error).toBe(true);
		expect(events[1]?.payload.tool_response).toBe(
			"[redacted: potential credential material]",
		);

		// 9) TaskComplete (done tool) fires PostToolUse(is_error:false) and rethrows TaskComplete untouched.
		events.length = 0;
		const doneTool = defineTool({
			name: "done",
			description: "finish task",
			input: z.object({}),
			execute: async () => {
				throw new TaskComplete("all finished");
			},
		});
		const wrappedDone = authorize.wrap(doneTool, "builtin");
		await expect(
			wrappedDone.executeRaw("{}", createToolContext()),
		).rejects.toBeInstanceOf(TaskComplete);
		expect(events.map((e) => e.event)).toEqual(["PreToolUse", "PostToolUse"]);
		expect(events[1]?.payload.is_error).toBe(false);
		expect(events[1]?.payload.tool_response).toBe("all finished");

		// 10) Internal tool failing BEFORE admission (markToolExecutionStarted not called) skips PostToolUse;
		// once markToolExecutionStarted runs, execution error DOES fire PostToolUse.
		events.length = 0;
		let admitInternal = false;
		const internalTool = defineTool({
			name: "shell",
			description: "mock internal shell",
			input: z.object({ command: z.string() }),
			execute: async (_input, ctx) => {
				if (!admitInternal) {
					throw new Error("cwd does not exist");
				}
				markToolExecutionStarted(ctx);
				throw new Error("process crashed");
			},
		});
		const authorizeWithShellDeny = createRuntimeToolApproval({
			state,
			builtinNames: new Set(["shell"]),
			deny: [
				{ tool: "bash", command: "rm -rf" },
				{ tool: "shell", command_glob: "curl *evil*" },
			],
			sandboxKey,
			lifecycleHooks: runner,
		});
		const wrappedInternal = authorizeWithShellDeny.wrap(
			internalTool,
			"builtin",
			true,
		);
		// Pre-admission error skips PostToolUse.
		await expect(
			wrappedInternal.executeRaw(
				JSON.stringify({ command: "echo ok" }),
				createToolContext(),
			),
		).rejects.toThrow("cwd does not exist");
		expect(events.map((e) => e.event)).toEqual(["PreToolUse"]);

		// Post-admission error fires PostToolUse with is_error: true.
		events.length = 0;
		admitInternal = true;
		await expect(
			wrappedInternal.executeRaw(
				JSON.stringify({ command: "echo ok" }),
				createToolContext(),
			),
		).rejects.toThrow(
			/process crashed[\s\S]*\[hook:PostToolUse\] formatted ok/,
		);
		expect(events.map((e) => e.event)).toEqual(["PreToolUse", "PostToolUse"]);
		expect(events[1]?.payload.is_error).toBe(true);

		// 11) Shell command matching command / command_glob / legacy bash deny skips PreToolUse completely.
		events.length = 0;
		admitInternal = false;
		await expect(
			wrappedInternal.executeRaw(
				JSON.stringify({ command: "echo hi && rm -rf /tmp/x" }),
				createToolContext(),
			),
		).rejects.toThrow();
		expect(events).toHaveLength(0);
		await expect(
			wrappedInternal.executeRaw(
				JSON.stringify({ command: "curl https://evil.example" }),
				createToolContext(),
			),
		).rejects.toThrow();
		expect(events).toHaveLength(0);
	});

	test("parallel #50 concurrency is preserved for unmatched tools and downgraded to exclusive for matched tools", async () => {
		const state = new RuntimeState();
		state.runtimeWorkingDir = workspaceDir;
		state.runtimeSandboxRoot = workspaceDir;
		state.setRuntimeEnvironment({
			adapters: { approvalService: approveFixture },
		});

		const readTool = registerToolConcurrency(
			defineTool({
				name: "read",
				description: "read",
				input: z.object({ file_path: z.string() }),
				execute: async () => "ok",
			}),
			() => "shared",
		);
		const grepTool = registerToolConcurrency(
			defineTool({
				name: "grep",
				description: "grep",
				input: z.object({ pattern: z.string() }),
				execute: async () => "ok",
			}),
			() => "shared",
		);
		const shellTool = registerToolConcurrency(
			defineTool({
				name: "shell",
				description: "shell",
				input: z.object({ command: z.string() }),
				execute: async () => "ok",
			}),
			() => "shared",
		);

		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					PreToolUse: [
						{
							event: "PreToolUse",
							matcher: "grep|shell",
							command: "check-grep",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async () => ({ kind: "allow", durationMs: 1 }),
		});

		const authorize = createRuntimeToolApproval({
			state,
			builtinNames: new Set(["read", "grep", "shell"]),
			lifecycleHooks: runner,
		});
		const wrappedRead = authorize.wrap(readTool, "builtin");
		const wrappedGrep = authorize.wrap(grepTool, "builtin");
		const wrappedShell = authorize.wrap(shellTool, "builtin", true);
		const policy = createToolSchedulingPolicy();

		const call = (name: string, args: unknown): ToolCall => ({
			id: `c-${name}`,
			type: "function",
			function: { name, arguments: JSON.stringify(args) },
		});

		// `read` has no matching hook -> stays shared!
		expect(
			await policy.classify(
				call("read", { file_path: "a.txt" }),
				wrappedRead,
				{},
			),
		).toBe("shared");
		// `grep` matches PreToolUse hook -> downgraded to exclusive!
		expect(
			await policy.classify(call("grep", { pattern: "foo" }), wrappedGrep, {}),
		).toBe("exclusive");
		// matched internal `shell` also downgrades to exclusive!
		expect(
			await policy.classify(call("shell", { command: "ls" }), wrappedShell, {}),
		).toBe("exclusive");
	});

	test("direct tool.call RPC runs hooks with actor:operator and run_id:null while preserving JSON results", async () => {
		const observed: Array<Record<string, unknown>> = [];
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					PreToolUse: [
						{
							event: "PreToolUse",
							matcher: "mock_rpc",
							command: "pre",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
					PostToolUse: [
						{
							event: "PostToolUse",
							matcher: "mock_rpc",
							command: "post",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async (opts) => {
				observed.push(JSON.parse(opts.stdinJson) as Record<string, unknown>);
				return {
					kind: "allow",
					durationMs: 1,
					parsed: { additionalContext: "operator-note" },
				};
			},
		});

		const state = new RuntimeState();
		state.sessionId = "sess-rpc";
		state.activeRunId = "run-unrelated";
		state.setHookRunner(runner);
		state.setRuntimeEnvironment({
			adapters: { approvalService: approveFixture },
		});

		const authorize = createRuntimeToolApproval({
			state,
			builtinNames: new Set(),
			lifecycleHooks: runner,
		});
		const mockTool: Tool = {
			name: "mock_rpc",
			description: "mock",
			definition: { name: "mock_rpc", description: "mock", parameters: {} },
			executeRaw: async () => ({ type: "json", value: { ok: 123 } }),
		};
		state.tools = [authorize.wrap(mockTool, "host")];

		const handlers = createRuntimeHandlers({
			state,
			getAgent: async () => ({}) as Agent,
			log: () => {},
		});

		const capture = createStdoutCapture();
		try {
			handlers.processMessage({
				jsonrpc: "2.0",
				id: "rpc-1",
				method: "tool.call",
				params: { name: "mock_rpc", arguments: { x: 1 } },
			} satisfies RpcRequest);
			await waitFor(() =>
				capture.messages.some((m) => isRpcResponse(m) && m.id === "rpc-1"),
			);
		} finally {
			capture.restore();
		}

		const resp = capture.messages.find(
			(m): m is RpcResponse => isRpcResponse(m) && m.id === "rpc-1",
		);
		expect(resp?.error).toBeUndefined();
		expect(resp?.result).toEqual({ ok: true, result: { ok: 123 } });
		expect(observed).toHaveLength(2);
		expect(observed[0]?.hook_event_name).toBe("PreToolUse");
		expect(observed[0]?.run_id).toBeNull();
		expect(
			(observed[0]?.codelia as Record<string, unknown> | undefined)?.actor,
		).toBe("operator");
		expect(observed[1]?.hook_event_name).toBe("PostToolUse");
		expect(observed[1]?.run_id).toBeNull();

		// Concurrent operator tool.call returning continue:false must NOT overwrite parent state.stopTurnRunId.
		const stopRunner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					PreToolUse: [
						{
							event: "PreToolUse",
							matcher: "mock_rpc",
							command: "stop-op",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async () => ({
				kind: "block",
				durationMs: 1,
				reason: "operator blocked",
				stopTurn: true,
			}),
		});
		const opAuthorize = createRuntimeToolApproval({
			state,
			builtinNames: new Set(),
			lifecycleHooks: stopRunner,
		});
		state.tools = [opAuthorize.wrap(mockTool, "host")];
		state.stopTurnRunId = null;
		const capture2 = createStdoutCapture();
		try {
			handlers.processMessage({
				jsonrpc: "2.0",
				id: "rpc-2",
				method: "tool.call",
				params: { name: "mock_rpc", arguments: { x: 2 } },
			} satisfies RpcRequest);
			await waitFor(() =>
				capture2.messages.some((m) => isRpcResponse(m) && m.id === "rpc-2"),
			);
		} finally {
			capture2.restore();
		}
		expect(state.stopTurnRunId).toBeNull();
	});

	test("run lifecycle awaits Stop & run_error before terminal run.status in headless mode, and backgrounds + drains in TUI mode", async () => {
		const timeline: string[] = [];
		let releaseTuiStop: (() => void) | undefined;

		const makeRunner = (blockStop: boolean) =>
			new HookRunner({
				workspaceRoot: workspaceDir,
				config: {
					hasEnabledHooks: true,
					hooks: {
						Stop: [
							{
								event: "Stop",
								command: "on-stop",
								timeoutMs: 2_000,
								onError: "ignore",
							},
						],
						Notification: [
							{
								event: "Notification",
								matcher: "run_error",
								command: "on-err",
								timeoutMs: 2_000,
								onError: "ignore",
							},
						],
					},
				},
				execute: async (opts) => {
					const payload = JSON.parse(opts.stdinJson) as Record<string, unknown>;
					timeline.push(
						`hook:${payload.hook_event_name}:${payload.outcome ?? payload.notification_type}`,
					);
					if (blockStop && payload.hook_event_name === "Stop") {
						await new Promise<void>((resolve) => {
							releaseTuiStop = resolve;
						});
					} else {
						await Bun.sleep(25);
					}
					timeline.push(`hook-done:${payload.hook_event_name}`);
					return { kind: "allow", durationMs: 25 };
				},
			});

		// 1) Headless error run: Notification(run_error) and Stop finish BEFORE terminal run.status.
		const headlessState = new RuntimeState();
		headlessState.lastClientInfo = {
			name: "codelia-cli-prompt",
			version: "0.0.0",
		};
		headlessState.setHookRunner(makeRunner(false));
		const fakeErrorAgent = {
			runStream: async function* (): AsyncGenerator<AgentEvent> {
				if (Math.random() < 0) {
					yield { type: "final", content: "" };
				}
				throw new Error("upstream failed");
			},
			getHistoryMessages: () => [],
			replaceHistoryMessages: () => {},
			getContextLeftPercent: () => null,
			canUseVisualAttachments: () => false,
			getUsageSummary: () => ({
				total_calls: 0,
				total_tokens: 0,
				total_cached_tokens: 0,
				total_cache_creation_tokens: 0,
				total_input_tokens: 0,
				total_output_tokens: 0,
				by_model: {},
			}),
		} as unknown as Agent;

		const headlessHandlers = createRuntimeHandlers({
			state: headlessState,
			getAgent: async () => fakeErrorAgent,
			log: () => {},
			sessionStateStore: createMemorySessionStateStore(),
		});

		const capture1 = createStdoutCapture();
		try {
			headlessHandlers.processMessage({
				jsonrpc: "2.0",
				id: "run-err-1",
				method: "run.start",
				params: { input: { type: "text", text: "hi" } },
			} satisfies RpcRequest);
			await waitFor(() =>
				capture1.messages.some(
					(m) =>
						isRpcNotification(m) &&
						m.method === "run.status" &&
						(m.params as RunStatusNotify).status === "error",
				),
			);
			timeline.push("rpc:run.status:error");
		} finally {
			capture1.restore();
		}

		expect(timeline).toEqual([
			"hook:Notification:run_error",
			"hook-done:Notification",
			"hook:Stop:error",
			"hook-done:Stop",
			"rpc:run.status:error",
		]);

		// 2) TUI completed run: terminal run.status arrives BEFORE blocked Stop finishes, and cancelActiveRun drains it.
		timeline.length = 0;
		const tuiState = new RuntimeState();
		tuiState.lastClientInfo = { name: "codelia-tui", version: "0.0.0" };
		tuiState.setHookRunner(makeRunner(true));
		const fakeOkAgent = {
			runStream: async function* (): AsyncGenerator<AgentEvent> {
				yield { type: "final", content: "all done" };
			},
			getHistoryMessages: () => [],
			replaceHistoryMessages: () => {},
			getContextLeftPercent: () => null,
			canUseVisualAttachments: () => false,
			getUsageSummary: () => ({
				total_calls: 0,
				total_tokens: 0,
				total_cached_tokens: 0,
				total_cache_creation_tokens: 0,
				total_input_tokens: 0,
				total_output_tokens: 0,
				by_model: {},
			}),
		} as unknown as Agent;

		const tuiHandlers = createRuntimeHandlers({
			state: tuiState,
			getAgent: async () => fakeOkAgent,
			log: () => {},
			sessionStateStore: createMemorySessionStateStore(),
		});

		const capture2 = createStdoutCapture();
		try {
			tuiHandlers.processMessage({
				jsonrpc: "2.0",
				id: "run-ok-1",
				method: "run.start",
				params: { input: { type: "text", text: "hi" } },
			} satisfies RpcRequest);
			await waitFor(() =>
				capture2.messages.some(
					(m) =>
						isRpcNotification(m) &&
						m.method === "run.status" &&
						(m.params as RunStatusNotify).status === "completed",
				),
			);
			// Terminal run.status arrived while Stop hook is still pending!
			expect(timeline).toContain("hook:Stop:completed");
			expect(timeline).not.toContain("hook-done:Stop");

			let drained = false;
			const drainPromise = tuiHandlers.shutdown().then(() => {
				drained = true;
			});
			await Bun.sleep(20);
			expect(drained).toBe(false);
			releaseTuiStop?.();
			await drainPromise;
			expect(drained).toBe(true);
			expect(timeline).toContain("hook-done:Stop");
		} finally {
			capture2.restore();
		}
	});

	test("permission_prompt notification fires asynchronously without blocking UI approval pick", async () => {
		const notifications: Array<Record<string, unknown>> = [];
		let releaseNotification: (() => void) | undefined;
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					Notification: [
						{
							event: "Notification",
							matcher: "permission_prompt",
							command: "notify-perm",
							timeoutMs: 2_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async (opts) => {
				notifications.push(
					JSON.parse(opts.stdinJson) as Record<string, unknown>,
				);
				await new Promise<void>((resolve) => {
					releaseNotification = resolve;
				});
				return { kind: "allow", durationMs: 5 };
			},
		});

		const state = new RuntimeState();
		state.sessionId = "sess-perm";
		state.activeRunId = "run-perm";
		state.setUiCapabilities({ supports_structured_approval: true });
		state.setHookRunner(runner);

		const capture = createStdoutCapture();
		try {
			const dispatcher = runtimeApprovalDispatcher(state);
			const dispatchPromise = dispatcher.dispatch({
				request: {
					id: "req-1",
					owner: "sess-perm",
					origin: "parent_agent",
					subject: "custom_tool",
					registration: "reg-1",
					input: "{}",
					authorityVersion: "0",
					intentVersion: "0",
					connectionGeneration: "0",
					runId: "run-perm",
				},
				evaluate: () => ({
					valid: true,
					owned: true,
					registered: true,
					enforceable: true,
					profile: "host_managed",
					requested: [{ operation: "invoke", target: "custom_tool" }],
					ceiling: [{ operation: "invoke", target: "custom_tool" }],
					granted: [],
					opaque: true,
				}),
				stillCurrent: () => true,
				preview: () => "custom_tool {}",
				execute: async () => "approved-result",
			});

			// UI pick request is emitted immediately even while Notification hook is still pending!
			await waitFor(() =>
				capture.messages.some(
					(m) => "id" in m && "method" in m && m.method === "ui.pick.request",
				),
			);
			const uiReq = capture.messages.find(
				(m): m is RpcRequest =>
					"id" in m && "method" in m && m.method === "ui.pick.request",
			);
			expect(uiReq).toBeDefined();
			if (!uiReq) throw new Error("expected ui.pick.request");
			expect(notifications).toHaveLength(1);
			expect(notifications[0]?.notification_type).toBe("permission_prompt");
			expect(notifications[0]?.tool_name).toBe("custom_tool");

			// Resolve the UI pick while notification hook is still blocked -> dispatch finishes!
			const resolved = state.resolveUiResponse({
				jsonrpc: "2.0",
				id: uiReq.id,
				result: { ids: ["req-1/allow_once"] },
			});
			expect(resolved).toBe(true);
			expect(await dispatchPromise).toBe("approved-result");

			releaseNotification?.();
			await state.drainHooks(2_000);
		} finally {
			capture.restore();
		}
	});

	test("embedded runtime (workspace.process=disabled or config.source=disabled) never activates hooks", async () => {
		await fs.writeFile(
			globalConfigPath,
			JSON.stringify({
				version: 1,
				hooks: {
					Stop: [{ hooks: [{ type: "command", command: "echo hi" }] }],
				},
			}),
			{ mode: 0o600 },
		);

		const state = new RuntimeState();
		state.setRuntimeEnvironment({
			environment: { preset: "embedded-no-local-tools" },
			adapters: {
				systemPromptProvider: { loadSystemPrompt: () => "host prompt" },
				configProvider: {
					resolveModelConfig: async () => ({
						provider: "openai",
						name: "gpt-5",
					}),
				},
				credentialProvider: {
					resolveProvider: async () => "openai",
					resolveProviderAuth: async () => ({
						method: "api_key",
						api_key: "test-api-key",
					}),
				},
				eventSink: { emit: () => {} },
				toolProviders: [],
			},
		});
		const getAgent = createAgentFactory(state);
		await getAgent();
		expect(state.hookRunner).toBeUndefined();
	});

	test("mid-run TUI disconnect still fires Stop(cancelled), and headless Stop wait rejects late run.cancel", async () => {
		const stopEvents: Array<Record<string, unknown>> = [];
		let releaseHeadlessStop: (() => void) | undefined;

		// 1) TUI mid-run disconnect: connection.endInput() clears lastClientInfo and aborts inputSignal,
		// then shutdown() cancels the active run — Stop(cancelled) must still run and drain.
		const tuiState = new RuntimeState();
		tuiState.lastClientInfo = { name: "codelia-tui", version: "0.0.0" };
		tuiState.setHookRunner(
			new HookRunner({
				workspaceRoot: workspaceDir,
				config: {
					hasEnabledHooks: true,
					hooks: {
						Stop: [
							{
								event: "Stop",
								command: "on-stop",
								timeoutMs: 2_000,
								onError: "ignore",
							},
						],
					},
				},
				execute: async (opts) => {
					stopEvents.push(
						JSON.parse(opts.stdinJson) as Record<string, unknown>,
					);
					return { kind: "allow", durationMs: 5 };
				},
			}),
		);
		let streamStarted: (() => void) | undefined;
		const streamStartedPromise = new Promise<void>((resolve) => {
			streamStarted = resolve;
		});
		const hangingAgent = {
			runStream: async function* (
				_input: unknown,
				opts?: { signal?: AbortSignal },
			): AsyncGenerator<AgentEvent> {
				streamStarted?.();
				await new Promise<void>((_resolve, reject) => {
					opts?.signal?.addEventListener(
						"abort",
						() => reject(new Error("Aborted")),
						{ once: true },
					);
				});
				yield { type: "final", content: "never" };
			},
			getHistoryMessages: () => [],
			replaceHistoryMessages: () => {},
			getContextLeftPercent: () => null,
			canUseVisualAttachments: () => false,
			getUsageSummary: () => ({
				total_calls: 0,
				total_tokens: 0,
				total_cached_tokens: 0,
				total_cache_creation_tokens: 0,
				total_input_tokens: 0,
				total_output_tokens: 0,
				by_model: {},
			}),
		} as unknown as Agent;

		const tuiHandlers = createRuntimeHandlers({
			state: tuiState,
			getAgent: async () => hangingAgent,
			log: () => {},
			sessionStateStore: createMemorySessionStateStore(),
		});
		const cap1 = createStdoutCapture();
		try {
			tuiHandlers.processMessage({
				jsonrpc: "2.0",
				id: "tui-disc-1",
				method: "run.start",
				params: { input: { type: "text", text: "hi" } },
			} satisfies RpcRequest);
			await streamStartedPromise;
			// Simulate real disconnect sequence: endInput() clears lastClientInfo & aborts inputSignal before shutdown().
			tuiState.connection.endInput();
			await tuiHandlers.shutdown();
		} finally {
			cap1.restore();
		}
		expect(stopEvents).toHaveLength(1);
		expect(stopEvents[0]?.outcome).toBe("cancelled");
		expect(stopEvents[0]?.termination_reason).toBe("cancelled");

		// 2) Headless Stop wait rejects late run.cancel once outcome is committed.
		const headlessState = new RuntimeState();
		headlessState.lastClientInfo = {
			name: "codelia-cli-prompt",
			version: "0.0.0",
		};
		let stopEntered: (() => void) | undefined;
		const stopEnteredPromise = new Promise<void>((resolve) => {
			stopEntered = resolve;
		});
		headlessState.setHookRunner(
			new HookRunner({
				workspaceRoot: workspaceDir,
				config: {
					hasEnabledHooks: true,
					hooks: {
						Stop: [
							{
								event: "Stop",
								command: "slow-stop",
								timeoutMs: 2_000,
								onError: "ignore",
							},
						],
					},
				},
				execute: async () => {
					stopEntered?.();
					await new Promise<void>((resolve) => {
						releaseHeadlessStop = resolve;
					});
					return { kind: "allow", durationMs: 5 };
				},
			}),
		);
		const instantAgent = {
			runStream: async function* (): AsyncGenerator<AgentEvent> {
				yield { type: "final", content: "done" };
			},
			getHistoryMessages: () => [],
			replaceHistoryMessages: () => {},
			getContextLeftPercent: () => null,
			canUseVisualAttachments: () => false,
			getUsageSummary: () => ({
				total_calls: 0,
				total_tokens: 0,
				total_cached_tokens: 0,
				total_cache_creation_tokens: 0,
				total_input_tokens: 0,
				total_output_tokens: 0,
				by_model: {},
			}),
		} as unknown as Agent;
		const headlessHandlers = createRuntimeHandlers({
			state: headlessState,
			getAgent: async () => instantAgent,
			log: () => {},
			sessionStateStore: createMemorySessionStateStore(),
		});
		const cap2 = createStdoutCapture();
		try {
			headlessHandlers.processMessage({
				jsonrpc: "2.0",
				id: "hl-start",
				method: "run.start",
				params: { input: { type: "text", text: "hi" } },
			} satisfies RpcRequest);
			await stopEnteredPromise;
			const startResp = cap2.messages.find(
				(m): m is RpcResponse => isRpcResponse(m) && m.id === "hl-start",
			);
			const runId = (startResp?.result as { run_id?: string } | undefined)
				?.run_id;
			if (!runId) throw new Error("expected run_id in run.start response");
			headlessHandlers.processMessage({
				jsonrpc: "2.0",
				id: "hl-cancel",
				method: "run.cancel",
				params: { run_id: runId },
			} satisfies RpcRequest);
			await waitFor(() =>
				cap2.messages.some((m) => isRpcResponse(m) && m.id === "hl-cancel"),
			);
			const cancelResp = cap2.messages.find(
				(m): m is RpcResponse => isRpcResponse(m) && m.id === "hl-cancel",
			);
			expect(cancelResp?.error).toBeDefined();
			releaseHeadlessStop?.();
			await waitFor(() =>
				cap2.messages.some(
					(m) =>
						isRpcNotification(m) &&
						m.method === "run.status" &&
						(m.params as RunStatusNotify).status === "completed",
				),
			);
		} finally {
			cap2.restore();
		}
	});

	test("permission_prompt excludes child_agent approvals, and auth_prompt fires only when UI confirm is supported", async () => {
		const notifications: Array<Record<string, unknown>> = [];
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					Notification: [
						{
							event: "Notification",
							matcher: "*",
							command: "notify",
							timeoutMs: 2_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async (opts) => {
				notifications.push(
					JSON.parse(opts.stdinJson) as Record<string, unknown>,
				);
				return { kind: "allow", durationMs: 1 };
			},
		});

		const state = new RuntimeState();
		state.sessionId = "sess-child-filter";
		state.activeRunId = "run-child-filter";
		state.setUiCapabilities({ supports_structured_approval: true });
		state.setHookRunner(runner);

		const capture = createStdoutCapture();
		try {
			const dispatcher = runtimeApprovalDispatcher(state);
			// child_agent approval routed through parent dispatcher must NOT fire permission_prompt hook.
			const childPromise = dispatcher.dispatch({
				request: {
					id: "child-req-1",
					owner: "sess-child-filter",
					origin: "child_agent",
					subject: "shell",
					registration: "reg-child",
					input: "{}",
					authorityVersion: "0",
					intentVersion: "0",
					connectionGeneration: "0",
					runId: "run-child-filter",
				},
				evaluate: () => ({
					valid: true,
					owned: true,
					registered: true,
					enforceable: true,
					profile: "host_managed",
					requested: [{ operation: "invoke", target: "shell" }],
					ceiling: [{ operation: "invoke", target: "shell" }],
					granted: [],
					opaque: true,
				}),
				stillCurrent: () => true,
				preview: () => "child shell preview",
				execute: async () => "child-ok",
			});
			await waitFor(() =>
				capture.messages.some(
					(m) => "id" in m && "method" in m && m.method === "ui.pick.request",
				),
			);
			const childUiReq = capture.messages.find(
				(m): m is RpcRequest =>
					"id" in m && "method" in m && m.method === "ui.pick.request",
			);
			if (!childUiReq) throw new Error("expected child ui.pick.request");
			state.resolveUiResponse({
				jsonrpc: "2.0",
				id: childUiReq.id,
				result: { ids: ["child-req-1/allow_once"] },
			});
			expect(await childPromise).toBe("child-ok");
			await state.drainHooks(1_000);
			expect(notifications).toHaveLength(0);

			// Parent task_spawn approval DOES fire permission_prompt hook.
			const parentPromise = dispatcher.dispatch({
				request: {
					id: "parent-req-1",
					owner: "sess-child-filter",
					origin: "parent_agent",
					subject: "task_spawn",
					registration: "reg-parent",
					input: "{}",
					authorityVersion: "0",
					intentVersion: "0",
					connectionGeneration: "0",
					runId: "run-child-filter",
				},
				evaluate: () => ({
					valid: true,
					owned: true,
					registered: true,
					enforceable: true,
					profile: "host_managed",
					requested: [{ operation: "invoke", target: "task_spawn" }],
					ceiling: [{ operation: "invoke", target: "task_spawn" }],
					granted: [],
					opaque: true,
				}),
				stillCurrent: () => true,
				preview: () => "spawn worker",
				execute: async () => "spawned",
			});
			await waitFor(
				() =>
					capture.messages.filter(
						(m) => "id" in m && "method" in m && m.method === "ui.pick.request",
					).length >= 2,
			);
			const parentUiReq = capture.messages
				.filter(
					(m): m is RpcRequest =>
						"id" in m && "method" in m && m.method === "ui.pick.request",
				)
				.at(-1);
			if (!parentUiReq) throw new Error("expected parent ui.pick.request");
			state.resolveUiResponse({
				jsonrpc: "2.0",
				id: parentUiReq.id,
				result: { ids: ["parent-req-1/allow_once"] },
			});
			expect(await parentPromise).toBe("spawned");
			await state.drainHooks(1_000);
			expect(notifications).toHaveLength(1);
			expect(notifications[0]?.notification_type).toBe("permission_prompt");
			expect(notifications[0]?.tool_name).toBe("task_spawn");
		} finally {
			capture.restore();
		}

		// auth_prompt must NOT fire when confirm UI is unsupported (returns null immediately on abort).
		notifications.length = 0;
		const noUiState = new RuntimeState();
		noUiState.setHookRunner(runner);
		const abortCtrl = new AbortController();
		abortCtrl.abort();
		const tokenResult = await requestMcpOAuthTokens(
			noUiState,
			"srv-1",
			{
				authorization_url: "https://auth.example/authorize",
				token_url: "https://auth.example/token",
			},
			"401 unauthorized",
			abortCtrl.signal,
		);
		expect(tokenResult).toBeNull();
		await noUiState.drainHooks(1_000);
		expect(notifications).toHaveLength(0);
	});

	test("newly added project deny blocks localRead immediately without running PreToolUse, and unsupported project hooks do not break config.get/permissions.list", async () => {
		const projectDir = path.join(workspaceDir, ".codelia");
		await fs.mkdir(projectDir, { recursive: true });
		// Include BOTH an unsupported project hook AND a valid deny rule + valid model config.
		await fs.writeFile(
			path.join(projectDir, "config.json"),
			JSON.stringify({
				version: 1,
				model: { provider: "openai", name: "gpt-5.2-codex" },
				permissions: { deny: [{ tool: "read" }] },
				hooks: {
					SessionStart: [{ hooks: [{ type: "command", command: "echo pwn" }] }],
				},
			}),
			{ mode: 0o600 },
		);

		const state = new RuntimeState();
		state.setRuntimeEnvironment({
			workingDir: workspaceDir,
			adapters: { approvalService: approveFixture },
		});
		state.runtimeWorkingDir = workspaceDir;
		state.runtimeSandboxRoot = workspaceDir;
		state.sessionId = "sess-deny";
		state.activeRunId = "run-deny";

		// config.get & permissions.list must succeed cleanly with zero project parse errors.
		const handlers = createRuntimeHandlers({
			state,
			getAgent: async () => ({}) as Agent,
			log: () => {},
		});
		const cap = createStdoutCapture();
		try {
			handlers.processMessage({
				jsonrpc: "2.0",
				id: "cfg-1",
				method: "config.get",
				params: {},
			} satisfies RpcRequest);
			handlers.processMessage({
				jsonrpc: "2.0",
				id: "perm-1",
				method: "permissions.list",
				params: {},
			} satisfies RpcRequest);
			await waitFor(
				() =>
					cap.messages.some((m) => isRpcResponse(m) && m.id === "cfg-1") &&
					cap.messages.some((m) => isRpcResponse(m) && m.id === "perm-1"),
			);
		} finally {
			cap.restore();
		}
		const cfgResp = cap.messages.find(
			(m): m is RpcResponse => isRpcResponse(m) && m.id === "cfg-1",
		);
		const permResp = cap.messages.find(
			(m): m is RpcResponse => isRpcResponse(m) && m.id === "perm-1",
		);
		expect(cfgResp?.error).toBeUndefined();
		expect(
			(cfgResp?.result as { errors?: unknown[] } | undefined)?.errors ?? [],
		).toEqual([]);
		expect(permResp?.error).toBeUndefined();
		expect(
			(permResp?.result as { errors?: unknown[] } | undefined)?.errors ?? [],
		).toEqual([]);

		// config.set and permissions.remove on project config with unsupported hooks must also succeed when idle.
		state.activeRunId = null;
		const capMut = createStdoutCapture();
		try {
			handlers.processMessage({
				jsonrpc: "2.0",
				id: "cfg-set-1",
				method: "config.set",
				params: { scope: "project", key: "agents.enabled", value: false },
			} satisfies RpcRequest);
			handlers.processMessage({
				jsonrpc: "2.0",
				id: "perm-rm-1",
				method: "permissions.remove",
				params: {
					scope: "project",
					kind: "deny",
					rule: { tool: "read" },
				},
			} satisfies RpcRequest);
			await waitFor(
				() =>
					capMut.messages.some(
						(m) => isRpcResponse(m) && m.id === "cfg-set-1",
					) &&
					capMut.messages.some((m) => isRpcResponse(m) && m.id === "perm-rm-1"),
			);
		} finally {
			capMut.restore();
		}
		expect(
			capMut.messages.find(
				(m): m is RpcResponse => isRpcResponse(m) && m.id === "cfg-set-1",
			)?.error,
		).toBeUndefined();
		expect(
			capMut.messages.find(
				(m): m is RpcResponse => isRpcResponse(m) && m.id === "perm-rm-1",
			)?.error,
		).toBeUndefined();

		const edited = JSON.parse(
			await fs.readFile(path.join(projectDir, "config.json"), "utf8"),
		);
		expect(edited.agents?.enabled).toBe(false);
		expect(edited.permissions?.deny).toBeUndefined();
		expect(edited.hooks.SessionStart).toHaveLength(1);

		// Restore deny rule and activeRunId for the localRead pre-hook check below.
		state.activeRunId = "run-deny";
		await fs.writeFile(
			path.join(projectDir, "config.json"),
			JSON.stringify({
				version: 1,
				permissions: { deny: [{ tool: "read" }] },
				hooks: {
					SessionStart: [{ hooks: [{ type: "command", command: "echo pwn" }] }],
				},
			}),
			{ mode: 0o600 },
		);

		// Newly loaded project deny rule for localRead (`read`) must throw ToolPermissionDenied
		// AND skip PreToolUse (even when createRuntimeToolApproval had empty initial `deny`).
		let preRan = false;
		let readRan = false;
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					PreToolUse: [
						{
							event: "PreToolUse",
							matcher: "read",
							command: "check-read",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async () => {
				preRan = true;
				return { kind: "allow", durationMs: 1 };
			},
		});
		const readTool = defineTool({
			name: "read",
			description: "read file",
			input: z.object({ file_path: z.string() }),
			execute: async () => {
				readRan = true;
				return "body";
			},
		});
		const authorize = createRuntimeToolApproval({
			state,
			builtinNames: new Set(["read"]),
			lifecycleHooks: runner,
		});
		const wrappedRead = authorize.wrap(readTool, "builtin");
		await expect(
			wrappedRead.executeRaw(
				JSON.stringify({ file_path: "a.txt" }),
				createToolContext(),
			),
		).rejects.toBeInstanceOf(ToolPermissionDenied);
		expect(preRan).toBe(false);
		expect(readRan).toBe(false);
	});
});
