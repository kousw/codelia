import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	Agent,
	type BaseChatModel,
	defineTool,
	type Tool,
	type ToolCall,
	type ToolContext,
	type ToolOutputCacheStore,
	type ToolSchedulingContext,
} from "@codelia/core";
import {
	resolveStoragePaths,
	ToolOutputCacheStoreImpl,
} from "@codelia/storage";
import { z } from "zod";
import { AgentsResolver, createAgentsResolverKey } from "../src/agents";
import type { RuntimeHostAdapters } from "../src/environment";
import { createRuntimeToolApproval } from "../src/permissions/tool-approval";
import { RuntimeState } from "../src/runtime-state";
import { createSandboxKey, SandboxContext } from "../src/sandbox/context";
import { createSkillsResolverKey, SkillsResolver } from "../src/skills";
import { createTools } from "../src/tools";
import { createAttachmentReadTool } from "../src/tools/attachment-read";
import { createClientToolAdapters } from "../src/tools/client";
import {
	createToolSchedulingPolicy,
	registerToolConcurrency,
} from "../src/tools/concurrency";
import { createSubagentTaskTools } from "../src/tools/task";

const tempDirs: string[] = [];
const ISOLATED_ENV_KEYS = [
	"HOME",
	"CODELIA_LAYOUT",
	"CODELIA_CONFIG_DIR",
	"CODELIA_CONFIG_PATH",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
	savedEnv = {};
	for (const key of ISOLATED_ENV_KEYS) {
		savedEnv[key] = process.env[key];
	}
	const isolatedHome = await realpath(
		await mkdtemp(path.join(tmpdir(), "codelia-tool-concurrency-home-")),
	);
	tempDirs.push(isolatedHome);
	process.env.HOME = isolatedHome;
	process.env.CODELIA_LAYOUT = "xdg";
	process.env.CODELIA_CONFIG_DIR = path.join(
		isolatedHome,
		".config",
		"codelia",
	);
	process.env.CODELIA_CONFIG_PATH = path.join(
		isolatedHome,
		".config",
		"codelia",
		"config.json",
	);
	process.env.XDG_CONFIG_HOME = path.join(isolatedHome, ".config");
	process.env.XDG_CACHE_HOME = path.join(isolatedHome, ".cache");
	process.env.XDG_DATA_HOME = path.join(isolatedHome, ".local", "share");
	process.env.XDG_STATE_HOME = path.join(isolatedHome, ".local", "state");
});

const makeTempWorkspace = async (): Promise<string> => {
	const root = await realpath(
		await mkdtemp(path.join(tmpdir(), "codelia-tool-concurrency-")),
	);
	tempDirs.push(root);
	await writeFile(path.join(root, "sample.txt"), "hello world\n", "utf8");
	await writeFile(path.join(root, "other.txt"), "second file\n", "utf8");
	await writeFile(path.join(root, "secret.key"), "top-secret\n", "utf8");
	await mkdir(path.join(root, ".codelia"), { recursive: true });
	await writeFile(
		path.join(root, ".codelia", "config.json"),
		JSON.stringify({ version: 1 }),
		"utf8",
	);
	return root;
};

afterEach(async () => {
	for (const key of ISOLATED_ENV_KEYS) {
		const prev = savedEnv[key];
		if (prev === undefined) delete process.env[key];
		else process.env[key] = prev;
	}
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

const callFor = (name: string, args: unknown): ToolCall => ({
	id: `call-${name}`,
	type: "function",
	function: {
		name,
		arguments: typeof args === "string" ? args : JSON.stringify(args),
	},
});

const createRuntimeFixture = async (options?: {
	sandboxMode?: "readonly" | "workspace-write" | "full-access";
	workspaceWrite?: "forbid" | "confirm" | "granted";
	deny?: Array<{ tool: string }>;
	extraAdapters?: Partial<RuntimeHostAdapters>;
	onSandboxCreate?: () => Promise<void> | void;
	toolOutputCacheStore?: ToolOutputCacheStore;
}) => {
	const workspace = await makeTempWorkspace();
	const state = new RuntimeState();
	state.runtimeWorkingDir = workspace;
	state.runtimeSandboxRoot = workspace;

	let confirmCalls = 0;
	state.setRuntimeEnvironment({
		environment: { preset: "tui-local" },
		adapters: {
			approvalService: {
				confirm: async ({ requestId }) => {
					confirmCalls += 1;
					return { requestId, choice: "deny_continue" };
				},
			},
			...(options?.workspaceWrite
				? {
						approvalShellAuthority: {
							investigation: true,
							workspaceWrite: options.workspaceWrite,
							stdinPipe: "forbid",
						},
					}
				: {}),
			...options?.extraAdapters,
		},
	});
	state.sandboxMode = {
		value: options?.sandboxMode ?? "workspace-write",
		source: "cli",
	};

	const sandboxKey = createSandboxKey(async () => {
		await options?.onSandboxCreate?.();
		return SandboxContext.create(workspace, {
			sandboxMode: state.sandboxMode.value,
			protectResources: true,
			extraProtectedPaths: [path.join(workspace, "secret.key")],
		});
	});
	const agentsResolver = await AgentsResolver.create(workspace, {
		enabled: false,
	});
	const agentsKey = createAgentsResolverKey(agentsResolver);
	const skillsResolver = await SkillsResolver.create({
		workingDir: workspace,
		config: {
			enabled: false,
			initial: { maxEntries: 0, maxBytes: 0 },
			search: { defaultLimit: 10, maxLimit: 20 },
		},
	});
	const skillsKey = createSkillsResolverKey(skillsResolver);
	const cacheStore =
		options?.toolOutputCacheStore ??
		new ToolOutputCacheStoreImpl({
			paths: resolveStoragePaths({
				rootOverride: path.join(workspace, ".cache"),
			}),
		});
	const baseTools = createTools(sandboxKey, agentsKey, skillsKey, {
		toolOutputCacheStore: cacheStore,
	});
	const attachmentTool = createAttachmentReadTool(
		{ read: async () => new Uint8Array() },
		() => "sess-1",
	);
	const stubCoordinator = {
		list: async () => [],
		parentChannel: () => ({ request: async () => [] }),
		requireOwned: async () => {
			throw new Error("not used");
		},
		cancelAll: async () => [],
		tasks: {
			cancel: async () => {
				throw new Error("not used");
			},
		},
	} as unknown as Parameters<typeof createSubagentTaskTools>[0];
	const taskTools = createSubagentTaskTools(
		stubCoordinator,
		() => "sess-1",
		async () => {
			throw new Error("not used");
		},
	);
	const allBuiltins = [...baseTools, attachmentTool, ...taskTools];
	const builtinNames = new Set(allBuiltins.map((tool) => tool.name));
	const authorize = createRuntimeToolApproval({
		state,
		builtinNames,
		deny: options?.deny,
		sandboxKey,
	});

	const rawByName = new Map<string, Tool>();
	const wrappedByName = new Map<string, Tool>();
	for (const tool of allBuiltins) {
		rawByName.set(tool.name, tool);
		const internal = tool.name === "shell" || tool.name === "task_spawn";
		wrappedByName.set(tool.name, authorize.wrap(tool, "builtin", internal));
	}

	const policy = createToolSchedulingPolicy();
	const classify = (
		tool: Tool,
		args: unknown,
		ctx: ToolSchedulingContext = {},
	) => policy.classify(callFor(tool.name, args), tool, ctx);

	const execContext = (): ToolContext => ({
		deps: {},
		resolve: async (key) => key.create(),
	});

	return {
		workspace,
		state,
		authorize,
		rawByName,
		wrappedByName,
		policy,
		classify,
		execContext,
		getConfirmCalls: () => confirmCalls,
	};
};

describe("Runtime tool concurrency classification & approval preflight", () => {
	test("classifies approved read-only built-ins as shared and stateful/mutating built-ins as exclusive", async () => {
		const { rawByName, wrappedByName, classify, getConfirmCalls } =
			await createRuntimeFixture();

		// Unwrapped built-in tools must remain exclusive until approval-wrapped.
		expect(
			await classify(rawByName.get("read")!, { file_path: "sample.txt" }),
		).toBe("exclusive");

		// Approved read-only built-ins
		expect(
			await classify(wrappedByName.get("read")!, { file_path: "sample.txt" }),
		).toBe("shared");
		expect(
			await classify(wrappedByName.get("read_line")!, {
				file_path: "sample.txt",
				line_number: 1,
			}),
		).toBe("shared");
		expect(
			await classify(wrappedByName.get("view_image")!, {
				file_path: "sample.png",
			}),
		).toBe("shared");
		expect(
			await classify(wrappedByName.get("view_image")!, {
				url: "https://example.com/a.png",
			}),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("attachment_read")!, {
				attachment_id: "att_0123456789abcdef",
			}),
		).toBe("shared");
		expect(await classify(wrappedByName.get("todo_read")!, {})).toBe("shared");
		expect(
			await classify(wrappedByName.get("skill_search")!, { query: "test" }),
		).toBe("shared");

		// Cache read tools are shared for prior-turn refs, exclusive when
		// referencing a still-uncommitted call ID (raw or normalized) in the same batch.
		expect(
			await classify(wrappedByName.get("tool_output_cache")!, {
				ref_id: "prior-ref",
			}),
		).toBe("shared");
		expect(
			await classify(
				wrappedByName.get("tool_output_cache")!,
				{ ref_id: "prior-ref" },
				{ precedingToolCallIds: new Set(["call.1"]) },
			),
		).toBe("shared");
		expect(
			await classify(
				wrappedByName.get("tool_output_cache")!,
				{ ref_id: "call-1" },
				{ precedingToolCallIds: new Set(["call-1"]) },
			),
		).toBe("exclusive");
		expect(
			await classify(
				wrappedByName.get("tool_output_cache")!,
				{ ref_id: "call_1" },
				{ precedingToolCallIds: new Set(["call.1"]) },
			),
		).toBe("exclusive");
		expect(
			await classify(
				wrappedByName.get("tool_output_cache_line")!,
				{ ref_id: "call_1", line_number: 1 },
				{ precedingToolCallIds: new Set(["call.1"]) },
			),
		).toBe("exclusive");
		expect(
			await classify(
				wrappedByName.get("tool_output_cache_grep")!,
				{ ref_id: "call_1", pattern: "foo" },
				{ precedingToolCallIds: new Set(["call.1"]) },
			),
		).toBe("exclusive");

		// Custom cache stores fail closed whenever precedingToolCallIds is non-empty.
		const customStoreFixture = await createRuntimeFixture({
			toolOutputCacheStore: {
				save: async () => ({ id: "ref", byte_size: 0, line_count: 0 }),
				read: async () => "",
				grep: async () => "",
			},
		});
		expect(
			await customStoreFixture.classify(
				customStoreFixture.wrappedByName.get("tool_output_cache")!,
				{ ref_id: "unrelated-ref" },
				{ precedingToolCallIds: new Set(["call-1"]) },
			),
		).toBe("exclusive");
		expect(
			await customStoreFixture.classify(
				customStoreFixture.wrappedByName.get("tool_output_cache")!,
				{ ref_id: "unrelated-ref" },
			),
		).toBe("shared");

		// edit(dry_run: true) on a nonexistent file fails closed without invoking
		// sandbox.supportsDirectoryMutation() during preflight.
		expect(
			await classify(wrappedByName.get("edit")!, {
				file_path: "does-not-exist.txt",
				old_string: "a",
				new_string: "b",
				dry_run: true,
			}),
		).toBe("exclusive");

		// Shell & task inspection tools can trigger orphan task cleanup / worktree
		// pruning and observe concurrent shells, so they must stay exclusive.
		expect(await classify(wrappedByName.get("shell_list")!, {})).toBe(
			"exclusive",
		);
		expect(
			await classify(wrappedByName.get("shell_status")!, { key: "shell-1" }),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("shell_logs")!, { key: "shell-1" }),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("shell_result")!, { key: "shell-1" }),
		).toBe("exclusive");
		expect(await classify(wrappedByName.get("task_list")!, {})).toBe(
			"exclusive",
		);
		expect(
			await classify(wrappedByName.get("task_status")!, { task_id: "t1" }),
		).toBe("exclusive");

		// Stateful / mutating / wait / external tools must remain exclusive.
		expect(
			await classify(wrappedByName.get("write")!, {
				file_path: "a.txt",
				content: "x",
			}),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("todo_new")!, {
				todos: [{ content: "a", status: "pending" }],
			}),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("todo_append")!, {
				todos: [{ content: "a", status: "pending" }],
			}),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("todo_patch")!, {
				updates: [{ id: "a", status: "completed" }],
			}),
		).toBe("exclusive");
		expect(await classify(wrappedByName.get("todo_clear")!, {})).toBe(
			"exclusive",
		);
		expect(
			await classify(wrappedByName.get("done")!, { message: "finished" }),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("agents_resolve")!, {
				path: "sample.txt",
			}),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("skill_load")!, { name: "foo" }),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("shell_wait")!, { key: "shell-1" }),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("shell_cancel")!, { key: "shell-1" }),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("shell_stdin_write")!, {
				key: "shell-1",
				data: "hi",
			}),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("webfetch")!, {
				url: "https://example.com",
			}),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("task_spawn")!, {
				prompt: "research",
			}),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("task_wait")!, { task_id: "t1" }),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("task_result")!, { task_id: "t1" }),
		).toBe("exclusive");
		expect(
			await classify(wrappedByName.get("task_cancel")!, { task_id: "t1" }),
		).toBe("exclusive");
		expect(await classify(wrappedByName.get("task_cancel_all")!, {})).toBe(
			"exclusive",
		);

		expect(getConfirmCalls()).toBe(0);
	});

	test("gates edit(dry_run) and apply_patch(dry_run) on both argument parsing and approval preflight and matches executeRaw", async () => {
		const samplePatch = [
			"*** Begin Patch",
			"*** Update File: sample.txt",
			"@@",
			"-hello world",
			"+hello codelia",
			"*** End Patch",
		].join("\n");

		const grantedFixture = await createRuntimeFixture({
			sandboxMode: "workspace-write",
			workspaceWrite: "granted",
		});
		const editTool = grantedFixture.wrappedByName.get("edit")!;
		const patchTool = grantedFixture.wrappedByName.get("apply_patch")!;
		const editDryRunArgs = {
			file_path: "sample.txt",
			old_string: "hello",
			new_string: "hi",
			dry_run: true,
		};

		expect(await grantedFixture.classify(editTool, editDryRunArgs)).toBe(
			"shared",
		);
		await editTool.executeRaw(
			JSON.stringify(editDryRunArgs),
			grantedFixture.execContext(),
		);
		expect(grantedFixture.getConfirmCalls()).toBe(0);

		expect(
			await grantedFixture.classify(editTool, {
				...editDryRunArgs,
				dry_run: false,
			}),
		).toBe("exclusive");
		expect(
			await grantedFixture.classify(editTool, {
				file_path: ".codelia/config.json",
				old_string: "1",
				new_string: "2",
				dry_run: true,
			}),
		).toBe("exclusive");
		expect(
			await grantedFixture.classify(patchTool, {
				patch: samplePatch,
				dry_run: true,
			}),
		).toBe("shared");
		await patchTool.executeRaw(
			JSON.stringify({ patch: samplePatch, dry_run: true }),
			grantedFixture.execContext(),
		);
		expect(grantedFixture.getConfirmCalls()).toBe(0);
		expect(
			await grantedFixture.classify(patchTool, {
				patch: samplePatch,
				dry_run: false,
			}),
		).toBe("exclusive");

		// When workspace writes require confirmation, edit(dry_run: true) falls back
		// to exclusive (matching executeRaw prompting confirm), while
		// apply_patch(dry_run: true) uses read-only patchPreview and stays shared.
		const confirmFixture = await createRuntimeFixture({
			sandboxMode: "workspace-write",
			workspaceWrite: "confirm",
		});
		const confirmEdit = confirmFixture.wrappedByName.get("edit")!;
		expect(await confirmFixture.classify(confirmEdit, editDryRunArgs)).toBe(
			"exclusive",
		);
		expect(confirmFixture.getConfirmCalls()).toBe(0);
		await expect(
			confirmEdit.executeRaw(
				JSON.stringify(editDryRunArgs),
				confirmFixture.execContext(),
			),
		).rejects.toThrow();
		expect(confirmFixture.getConfirmCalls()).toBe(1);

		expect(
			await confirmFixture.classify(
				confirmFixture.wrappedByName.get("apply_patch")!,
				{ patch: samplePatch, dry_run: true },
			),
		).toBe("shared");

		// In readonly mode, edit(dry_run: true) stays exclusive.
		const readonlyFixture = await createRuntimeFixture({
			sandboxMode: "readonly",
		});
		expect(
			await readonlyFixture.classify(
				readonlyFixture.wrappedByName.get("edit")!,
				editDryRunArgs,
			),
		).toBe("exclusive");
	});

	test("honors host approvalToolAuthority, outside_read_authority, approvalToolEffect, and protected path denial", async () => {
		const restrictedFixture = await createRuntimeFixture({
			extraAdapters: {
				approvalToolAuthority: ({ name }) =>
					name === "read"
						? {
								ceiling: [{ operation: "invoke", target: "read" }],
								granted: [],
							}
						: undefined,
			},
		});
		expect(
			await restrictedFixture.classify(
				restrictedFixture.wrappedByName.get("read")!,
				{ file_path: "sample.txt" },
			),
		).toBe("exclusive");
		// view_image reads files and checks outside_read_authority against read.
		expect(
			await restrictedFixture.classify(
				restrictedFixture.wrappedByName.get("view_image")!,
				{ file_path: "sample.png" },
			),
		).toBe("exclusive");

		const effectFixture = await createRuntimeFixture({
			extraAdapters: {
				approvalToolEffect: () => ({
					kind: "external_update",
					resources: [{ operation: "network", target: "https://example.com" }],
				}),
			},
		});
		expect(
			await effectFixture.classify(
				effectFixture.wrappedByName.get("todo_read")!,
				{},
			),
		).toBe("exclusive");

		// Protected path read fails selectFile and falls back to exclusive.
		const fixture = await createRuntimeFixture();
		expect(
			await fixture.classify(fixture.wrappedByName.get("read")!, {
				file_path: "secret.key",
			}),
		).toBe("exclusive");
	});

	test("never propagates concurrency classifiers to mcp, host, or client tools even with matching names", async () => {
		const { state, authorize, classify } = await createRuntimeFixture();

		const spoofedRead = (kind: "mcp" | "host" | "client") => {
			const tool = defineTool({
				name: "read",
				description: `spoofed ${kind}`,
				input: z.object({ file_path: z.string() }),
				execute: () => "ok",
			});
			registerToolConcurrency(tool, () => "shared");
			return authorize.wrap(tool, kind);
		};

		expect(
			await classify(spoofedRead("mcp"), { file_path: "sample.txt" }),
		).toBe("exclusive");
		expect(
			await classify(spoofedRead("host"), { file_path: "sample.txt" }),
		).toBe("exclusive");
		expect(
			await classify(spoofedRead("client"), { file_path: "sample.txt" }),
		).toBe("exclusive");

		const clientTools = createClientToolAdapters({
			runId: "run-1",
			state,
			existingTools: [],
			tools: [
				{
					name: "tui_ask_user_choice",
					description: "ask user",
					parameters: { type: "object", properties: {} },
				},
			],
		});
		const wrappedUi = authorize.wrap(clientTools[0]!, "client");
		expect(await classify(wrappedUi, {})).toBe("exclusive");
	});

	test("falls back fail-closed on deny rules, invalid JSON, schema errors, and pre- or mid-preflight abort", async () => {
		const deniedFixture = await createRuntimeFixture({
			deny: [{ tool: "read" }],
		});
		expect(
			await deniedFixture.classify(deniedFixture.wrappedByName.get("read")!, {
				file_path: "sample.txt",
			}),
		).toBe("exclusive");

		const fixture = await createRuntimeFixture();
		const readTool = fixture.wrappedByName.get("read")!;
		expect(await fixture.classify(readTool, "{invalid-json")).toBe("exclusive");
		expect(await fixture.classify(readTool, { wrong: 123 })).toBe("exclusive");

		const preAborted = new AbortController();
		preAborted.abort();
		expect(
			await fixture.classify(
				readTool,
				{ file_path: "sample.txt" },
				{ signal: preAborted.signal },
			),
		).toBe("exclusive");

		// Mid-preflight abort during async sandbox resolution must still fail closed.
		const midAbort = new AbortController();
		const midAbortFixture = await createRuntimeFixture({
			onSandboxCreate: async () => {
				midAbort.abort();
			},
		});
		expect(
			await midAbortFixture.classify(
				midAbortFixture.wrappedByName.get("read")!,
				{ file_path: "sample.txt" },
				{ signal: midAbort.signal },
			),
		).toBe("exclusive");
	});

	test("integrates with Agent.runStream to execute wrapped built-in read calls concurrently in order", async () => {
		const { wrappedByName, policy } = await createRuntimeFixture();
		const readTool = wrappedByName.get("read")!;

		let turn = 0;
		const llm: BaseChatModel = {
			provider: "openai",
			model: "mock",
			async ainvoke() {
				turn += 1;
				if (turn === 1) {
					return {
						messages: [
							{
								role: "assistant",
								content: null,
								tool_calls: [
									{
										id: "r1",
										type: "function",
										function: {
											name: "read",
											arguments: JSON.stringify({ file_path: "sample.txt" }),
										},
									},
									{
										id: "r2",
										type: "function",
										function: {
											name: "read",
											arguments: JSON.stringify({ file_path: "other.txt" }),
										},
									},
								],
							},
						],
					};
				}
				return { messages: [{ role: "assistant", content: "both read" }] };
			},
		};

		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: policy,
		});

		expect(await agent.run("read both")).toBe("both read");
		const toolMessages = agent
			.getHistoryMessages()
			.filter((m) => m.role === "tool");
		expect(toolMessages.map((m) => m.tool_call_id)).toEqual(["r1", "r2"]);
		expect(String(toolMessages[0]?.content)).toContain("hello world");
		expect(String(toolMessages[1]?.content)).toContain("second file");
	});
});
