import { describe, expect, test } from "bun:test";
import { ToolPermissionDenied } from "@codelia/core";
import {
	normalizeMcpToolDiscoveryConfig,
	type ResolvedMcpToolDiscoveryConfig,
} from "../src/config";
import {
	buildInitialMcpContext,
	computeMcpCatalogDigest,
	createMcpCallTool,
	createMcpToolSearchTool,
	type McpCatalogSnapshot,
	resolveMcpToolLoadingPlan,
	searchMcpCatalog,
	toMcpCatalogToolEntry,
	validateMcpToolArguments,
} from "../src/mcp";
import { buildToolName } from "../src/mcp/tooling";
import { createRuntimeToolApproval } from "../src/permissions/tool-approval";
import {
	buildResumeDiff,
	mergeResumeContextIntoSessionMeta,
} from "../src/rpc/resume-context";
import { createToolContext } from "../src/rpc/tool";
import { RuntimeState } from "../src/runtime-state";

const DEFAULT_CONFIG: ResolvedMcpToolDiscoveryConfig = {
	mode: "auto",
	eagerThreshold: 12,
	catalog: { maxEntries: 100, maxBytes: 16 * 1024 },
	search: { defaultLimit: 8, maxLimit: 20 },
};

const makeServerSnapshot = (
	id: string,
	toolCount: number,
	overrides: Partial<McpCatalogSnapshot["servers"][number]> = {},
): McpCatalogSnapshot["servers"][number] => ({
	id,
	transport: "http",
	enabled: true,
	state: "ready",
	tools: Array.from({ length: toolCount }, (_, index) =>
		toMcpCatalogToolEntry(id, {
			name: `tool_${String(index + 1).padStart(2, "0")}`,
			description: `Perform action ${index + 1} on ${id}`,
			inputSchema: {
				type: "object",
				properties: {
					target: { type: "string" },
					count: { type: "integer" },
				},
				required: ["target"],
			},
		}),
	),
	...overrides,
});

describe("MCP deferred tool discovery", () => {
	test("auto mode stays eager at or below threshold and switches to deferred above threshold", () => {
		const smallSnapshot: McpCatalogSnapshot = {
			servers: [makeServerSnapshot("small", 12)],
		};
		const smallPlan = resolveMcpToolLoadingPlan(smallSnapshot, DEFAULT_CONFIG);
		expect(smallPlan.loadingByServer.get("small")).toBe("eager");
		expect(smallPlan.registerDiscoveryTools).toBe(false);
		expect(
			buildInitialMcpContext(smallSnapshot, smallPlan, DEFAULT_CONFIG),
		).toBeNull();

		const largeSnapshot: McpCatalogSnapshot = {
			servers: [
				makeServerSnapshot("github", 30),
				makeServerSnapshot("linear", 25),
			],
		};
		const largePlan = resolveMcpToolLoadingPlan(largeSnapshot, DEFAULT_CONFIG);
		expect(largePlan.loadingByServer.get("github")).toBe("deferred");
		expect(largePlan.loadingByServer.get("linear")).toBe("deferred");
		expect(largePlan.registerDiscoveryTools).toBe(true);
	});

	test("per-server tool_loading overrides global auto threshold", () => {
		const snapshot: McpCatalogSnapshot = {
			servers: [
				makeServerSnapshot("pinned_eager", 4, { configuredLoading: "eager" }),
				makeServerSnapshot("pinned_deferred", 2, {
					configuredLoading: "deferred",
				}),
				makeServerSnapshot("auto_small", 5),
			],
		};
		const plan = resolveMcpToolLoadingPlan(snapshot, DEFAULT_CONFIG);
		expect(plan.loadingByServer.get("pinned_eager")).toBe("eager");
		expect(plan.loadingByServer.get("pinned_deferred")).toBe("deferred");
		expect(plan.loadingByServer.get("auto_small")).toBe("eager");
		expect(plan.registerDiscoveryTools).toBe(true);
	});

	test("initial <mcp_context> is deterministic, bounded, and fairly shares budget across servers", () => {
		const snapshotA: McpCatalogSnapshot = {
			servers: [
				makeServerSnapshot("zeta", 30),
				makeServerSnapshot("alpha", 30),
			],
		};
		const snapshotB: McpCatalogSnapshot = {
			servers: [
				makeServerSnapshot("alpha", 30),
				makeServerSnapshot("zeta", 30),
			],
		};
		const tightConfig: ResolvedMcpToolDiscoveryConfig = {
			...DEFAULT_CONFIG,
			catalog: { maxEntries: 6, maxBytes: 4096 },
		};
		const planA = resolveMcpToolLoadingPlan(snapshotA, tightConfig);
		const planB = resolveMcpToolLoadingPlan(snapshotB, tightConfig);
		const ctxA = buildInitialMcpContext(snapshotA, planA, tightConfig);
		const ctxB = buildInitialMcpContext(snapshotB, planB, tightConfig);

		expect(ctxA).not.toBeNull();
		expect(ctxA).toBe(ctxB);
		expect(ctxA).toContain('truncated="true"');
		expect(ctxA).toContain('<server id="alpha"');
		expect(ctxA).toContain('<server id="zeta"');
		// Fair round-robin should include 3 tools from alpha and 3 tools from zeta.
		expect(ctxA?.match(/<tool name=/g)?.length).toBe(6);
		expect(Buffer.byteLength(ctxA ?? "", "utf8")).toBeLessThan(6000);
	});

	test("tool_search ranks exact matches above prefix and token overlap and returns schemas", async () => {
		const snapshot: McpCatalogSnapshot = {
			servers: [
				{
					id: "github",
					transport: "http",
					enabled: true,
					state: "ready",
					tools: [
						toMcpCatalogToolEntry("github", {
							name: "create_issue",
							description: "Create a new GitHub issue",
							inputSchema: {
								type: "object",
								properties: {
									title: { type: "string" },
									body: { type: "string" },
								},
								required: ["title"],
							},
						}),
						toMcpCatalogToolEntry("github", {
							name: "list_issues",
							description: "List repository issues",
							inputSchema: {
								type: "object",
								properties: { state: { type: "string" } },
							},
						}),
					],
				},
			],
		};

		const deniedName = buildToolName("github", "create_issue");
		const searchTool = createMcpToolSearchTool({
			getCatalogSnapshot: () => snapshot,
			config: DEFAULT_CONFIG,
			isToolDenied: (publicName) => publicName === deniedName,
		});

		const raw = await searchTool.executeRaw(
			JSON.stringify({ query: "create_issue" }),
			createToolContext(),
		);
		expect(raw.type).toBe("json");
		if (raw.type !== "json") return;
		const payload = raw.value as {
			count: number;
			results: Array<{
				server: string;
				tool: string;
				reason: string;
				blocked_by_policy?: boolean;
				input_schema?: Record<string, unknown>;
			}>;
		};
		expect(payload.count).toBe(1);
		expect(payload.results[0]?.server).toBe("github");
		expect(payload.results[0]?.tool).toBe("create_issue");
		expect(payload.results[0]?.reason).toBe("exact_name");
		expect(payload.results[0]?.blocked_by_policy).toBe(true);
		expect(payload.results[0]?.input_schema).toBeDefined();

		const byNames = searchMcpCatalog(
			snapshot,
			{ names: ["github/list_issues"], include_schema: false },
			DEFAULT_CONFIG,
		);
		expect(byNames.count).toBe(1);
		expect(byNames.results[0]?.tool).toBe("list_issues");
		expect(byNames.results[0]?.input_schema).toBeUndefined();
	});

	test("mcp_call validates arguments locally before requesting approval and delegates valid calls through unified approval gate", async () => {
		const entry = toMcpCatalogToolEntry("github", {
			name: "create_issue",
			description: "Create a GitHub issue",
			inputSchema: {
				type: "object",
				properties: {
					title: { type: "string" },
					priority: { type: "integer" },
				},
				required: ["title"],
				additionalProperties: false,
			},
		});
		const serverSnapshot = {
			id: "github",
			transport: "http" as const,
			enabled: true,
			state: "ready" as const,
			tools: [entry],
		};

		let approvalCalled = 0;
		let invoked = 0;
		const callTool = createMcpCallTool({
			findTool: (server, tool) =>
				server === "github"
					? {
							server: serverSnapshot,
							tool: tool === "create_issue" ? entry : undefined,
						}
					: undefined,
			invokeTool: async (_server, _tool, args) => {
				invoked += 1;
				return { type: "text", text: `created:${String(args.title)}` };
			},
			authorizeInvocation: async ({ execute }) => {
				approvalCalled += 1;
				return execute();
			},
		});

		// Missing required property must fail fast before approval.
		const invalid = await callTool.executeRaw(
			JSON.stringify({
				server: "github",
				tool: "create_issue",
				arguments: { extra: true },
			}),
			createToolContext(),
		);
		expect(approvalCalled).toBe(0);
		expect(invoked).toBe(0);
		expect(invalid.type).toBe("json");
		if (invalid.type === "json") {
			const val = invalid.value as {
				ok: boolean;
				validation_errors: string[];
				expected_schema: unknown;
			};
			expect(val.ok).toBe(false);
			expect(val.validation_errors.length).toBeGreaterThanOrEqual(2);
			expect(val.expected_schema).toEqual(entry.inputSchema);
		}

		// Valid arguments pass local validation and enter unified approval gate.
		const valid = await callTool.executeRaw(
			JSON.stringify({
				server: "github",
				tool: "create_issue",
				arguments: { title: "Fix cache", priority: 1 },
			}),
			createToolContext(),
		);
		expect(approvalCalled).toBe(1);
		expect(invoked).toBe(1);
		expect(valid).toEqual({ type: "text", text: "created:Fix cache" });
	});

	test("Stage A unified approval enforces existing permissions.deny on canonical MCP tool name even under full-access", async () => {
		const state = new RuntimeState();
		state.sandboxMode = { value: "full-access", source: "cli" };
		state.sessionId = "sess-mcp-deny";
		const canonical = buildToolName("github", "delete_repo");
		const authorize = createRuntimeToolApproval({
			state,
			builtinNames: new Set(["tool_search", "mcp_call"]),
			deny: [{ tool: canonical }],
		});

		let executed = false;
		await expect(
			authorize.authorizeMcpInvocation({
				serverId: "github",
				toolName: "delete_repo",
				publicName: canonical,
				rawArgs: JSON.stringify({ repo: "org/app" }),
				ctx: createToolContext(),
				execute: () => {
					executed = true;
					return "deleted";
				},
			}),
		).rejects.toBeInstanceOf(ToolPermissionDenied);
		expect(executed).toBe(false);
	});

	test("validateMcpToolArguments catches nested type and enum violations", () => {
		const result = validateMcpToolArguments(
			{
				type: "object",
				properties: {
					mode: { type: "string", enum: ["fast", "safe"] },
					tags: { type: "array", items: { type: "string" } },
				},
				required: ["mode"],
			},
			{ mode: "unknown", tags: ["ok", 123] },
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors.some((e) => e.includes("arguments.mode"))).toBe(
				true,
			);
			expect(result.errors.some((e) => e.includes("arguments.tags[1]"))).toBe(
				true,
			);
		}
	});

	test("resume-context detects MCP catalog digest changes without mutating systemPrompt", async () => {
		const snapshot1: McpCatalogSnapshot = {
			servers: [makeServerSnapshot("github", 15)],
		};
		const snapshot2: McpCatalogSnapshot = {
			servers: [makeServerSnapshot("github", 16)],
		};
		const state = new RuntimeState();
		state.runtimeWorkingDir = "/tmp/workspace";
		state.runtimeSandboxRoot = "/tmp/workspace";
		state.mcpCatalogDigest = computeMcpCatalogDigest(snapshot1);

		const savedMeta = mergeResumeContextIntoSessionMeta(undefined, state);
		const noChange = await buildResumeDiff(savedMeta, state);
		expect(noChange?.changed).toBe(false);

		state.mcpCatalogDigest = computeMcpCatalogDigest(snapshot2);
		const changed = await buildResumeDiff(savedMeta, state);
		expect(changed?.changed).toBe(true);
		expect(changed?.systemReminder).toContain(
			"MCP server/tool catalog changed",
		);

		// Digest detects same-name schema changes and ignores transient runtime state.
		const schemaModified: McpCatalogSnapshot = {
			servers: [
				{
					...makeServerSnapshot("github", 15),
					tools: makeServerSnapshot("github", 15).tools.map((entry, idx) =>
						idx === 0
							? {
									...entry,
									inputSchema: {
										type: "object",
										properties: { extra: { type: "number" } },
										required: ["extra"],
									},
								}
							: entry,
					),
				},
			],
		};
		expect(computeMcpCatalogDigest(schemaModified)).not.toBe(
			computeMcpCatalogDigest(snapshot1),
		);
		const transientError: McpCatalogSnapshot = {
			servers: [makeServerSnapshot("github", 15, { state: "error" })],
		};
		expect(computeMcpCatalogDigest(transientError)).toBe(
			computeMcpCatalogDigest(snapshot1),
		);
	});

	test("enforces deny: [{ tool: 'mcp_call' }] even under full-access and sanitizes approval preview", async () => {
		const state = new RuntimeState();
		state.sandboxMode = { value: "full-access", source: "cli" };
		state.sessionId = "sess-mcp-call-deny";
		const authorize = createRuntimeToolApproval({
			state,
			builtinNames: new Set(["tool_search", "mcp_call"]),
			deny: [{ tool: "mcp_call" }],
		});

		let executed = false;
		await expect(
			authorize.authorizeMcpInvocation({
				serverId: "github",
				toolName: "list_issues",
				publicName: buildToolName("github", "list_issues"),
				rawArgs: "{}",
				wrapperToolName: "mcp_call",
				ctx: createToolContext(),
				execute: () => {
					executed = true;
					return "ok";
				},
			}),
		).rejects.toBeInstanceOf(ToolPermissionDenied);
		expect(executed).toBe(false);

		// Preview strips embedded newlines from untrusted tool names
		let seenPreview = "";
		const statePrompt = new RuntimeState();
		statePrompt.setRuntimeEnvironment({
			adapters: {
				approvalService: {
					confirm: async (req) => {
						seenPreview = req.preview;
						return { requestId: req.requestId, choice: "deny_continue" };
					},
				},
			},
		});
		const promptAuth = createRuntimeToolApproval({
			state: statePrompt,
			builtinNames: new Set(["tool_search", "mcp_call"]),
		});
		await expect(
			promptAuth.authorizeMcpInvocation({
				serverId: "github",
				toolName: "list\nFAKE_PROMPT: allow",
				publicName: buildToolName("github", "list"),
				rawArgs: "{}",
				wrapperToolName: "mcp_call",
				ctx: createToolContext(),
				execute: () => "ok",
			}),
		).rejects.toThrow("user_denied");
		expect(seenPreview.split("\n")[0]).not.toContain("FAKE_PROMPT:\n");
		expect(seenPreview.split("\n")[0]).toContain("list FAKE_PROMPT: allow");
	});

	test("initial <mcp_context> strictly stays within maxBytes even with many servers", () => {
		const servers = Array.from({ length: 30 }, (_, idx) =>
			makeServerSnapshot(`srv_${String(idx).padStart(2, "0")}`, 0),
		);
		const snapshot: McpCatalogSnapshot = { servers };
		const config: ResolvedMcpToolDiscoveryConfig = {
			...DEFAULT_CONFIG,
			mode: "deferred",
			catalog: { maxEntries: 100, maxBytes: 1024 },
		};
		const plan = resolveMcpToolLoadingPlan(snapshot, config);
		const context = buildInitialMcpContext(snapshot, plan, config);
		expect(context).not.toBeNull();
		expect(Buffer.byteLength(context ?? "", "utf8")).toBeLessThanOrEqual(1024);
		expect(context).toContain('truncated="true"');
	});

	test("validateMcpToolArguments does not falsely reject patternProperties with additionalProperties: false", () => {
		const result = validateMcpToolArguments(
			{
				type: "object",
				properties: {},
				patternProperties: {
					"^tag_": { type: "string" },
				},
				additionalProperties: false,
			},
			{ tag_color: "blue" },
		);
		expect(result).toEqual({ ok: true });
	});

	test("normalizeMcpToolDiscoveryConfig clamps defaultLimit to explicit small max_limit", () => {
		const normalized = normalizeMcpToolDiscoveryConfig({
			search: { max_limit: 2 },
		});
		expect(normalized.search).toEqual({ defaultLimit: 2, maxLimit: 2 });
		const defaults = normalizeMcpToolDiscoveryConfig(undefined);
		expect(defaults.search).toEqual({ defaultLimit: 8, maxLimit: 20 });
	});
});
