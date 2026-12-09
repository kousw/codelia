import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PermissionRule } from "@codelia/config";
import type { ToolContext } from "@codelia/core";
import { ProjectsPolicyStore } from "@codelia/storage";
import { createMcpToolSearchTool } from "../src/mcp/discovery-tools";
import { buildToolName, createMcpToolAdapter } from "../src/mcp/tooling";
import { createRuntimeToolApproval } from "../src/permissions/tool-approval";
import { matchToolRule } from "../src/permissions/utils";
import { RuntimeState } from "../src/runtime-state";

const makeToolContext = (): ToolContext => ({
	deps: {},
	resolve: async (key) => key.create(),
});

describe("MCP permission rule matching", () => {
	test("allow mode matches structured mcp_server/mcp_tool rules strictly and rejects ambiguous shorthands", () => {
		const publicName = buildToolName("github", "list_issues");
		const ctx = { serverId: "github", toolName: "list_issues" };

		expect(
			matchToolRule(
				{ tool: "mcp", mcp_server: "github" },
				publicName,
				"{}",
				ctx,
				{ mode: "allow" },
			),
		).toBe(true);
		expect(
			matchToolRule(
				{ tool: "mcp", mcp_server: "github", mcp_tool: "list_*" },
				publicName,
				"{}",
				ctx,
				{ mode: "allow" },
			),
		).toBe(true);
		expect(
			matchToolRule(
				{ tool: "mcp", mcp_server: "github", mcp_tool: "get_*" },
				publicName,
				"{}",
				ctx,
				{ mode: "allow" },
			),
		).toBe(false);
		// Exact serverId case/punctuation matching — no slug spoofing
		for (const spoofId of ["GitHub", "github-", "github_evil"]) {
			expect(
				matchToolRule(
					{ tool: "mcp", mcp_server: "github" },
					buildToolName(spoofId, "list_issues"),
					"{}",
					{ serverId: spoofId, toolName: "list_issues" },
					{ mode: "allow" },
				),
			).toBe(false);
		}
		// Bare { tool: "mcp" } and string shorthands fail closed on allow
		for (const disallowed of [
			{ tool: "mcp" },
			{ tool: "mcp_*" },
			{ tool: "mcp_github_*" },
			{ tool: "mcp_github_list_*" },
			{ tool: "mcp_team_ops_*" },
		]) {
			expect(
				matchToolRule(disallowed, publicName, "{}", ctx, { mode: "allow" }),
			).toBe(false);
		}
		// Non-MCP calls never match MCP-constrained rules
		expect(
			matchToolRule(
				{ tool: "mcp", mcp_server: "github" },
				"mcp",
				"{}",
				undefined,
				{ mode: "allow" },
			),
		).toBe(false);
	});

	test("deny mode matches structured and broad MCP patterns conservatively fail-safe", () => {
		const githubDelete = buildToolName("github", "delete_repo");
		const ctx = { serverId: "github", toolName: "delete_repo" };

		for (const rule of [
			{ tool: "mcp" },
			{ tool: "mcp_*" },
			{ tool: "mcp_github*" },
			{ tool: "mcp_github_*" },
			{ tool: "mcp_github_delete_*" },
			{ tool: "mcp_github_delete_repo" },
			{ tool: "mcp", mcp_server: "github" },
			{ tool: "mcp", mcp_server: "github", mcp_tool: "delete_*" },
		]) {
			expect(
				matchToolRule(rule, githubDelete, "{}", ctx, { mode: "deny" }),
			).toBe(true);
		}
		expect(
			matchToolRule(
				{ tool: "mcp", mcp_server: "linear" },
				githubDelete,
				"{}",
				ctx,
				{ mode: "deny" },
			),
		).toBe(false);
	});
});

describe("MCP runtime approval enforcement", () => {
	test.skipIf(process.platform === "win32")(
		"enforces server provenance, structured allow, deny precedence, and project trust for eager and deferred MCP calls",
		async () => {
			const root = await realpath(
				await mkdtemp(path.join(tmpdir(), "codelia-mcp-perms-")),
			);
			const workspace = path.join(root, "workspace");
			const globalConfig = path.join(root, "global.json");
			const envOverrides = {
				CODELIA_CONFIG_PATH: globalConfig,
				CODELIA_LAYOUT: "xdg",
				XDG_CONFIG_HOME: path.join(root, "xdg-config"),
				XDG_STATE_HOME: path.join(root, "xdg-state"),
				XDG_CACHE_HOME: path.join(root, "xdg-cache"),
			};
			const originalEnv = Object.entries(envOverrides).map(
				([key]) => [key, process.env[key]] as const,
			);
			const writeGlobal = (permissions: {
				allow?: PermissionRule[];
				deny?: PermissionRule[];
			}) =>
				writeFile(globalConfig, JSON.stringify({ version: 1, permissions }), {
					mode: 0o600,
				});

			try {
				Object.assign(process.env, envOverrides);
				await mkdir(path.join(workspace, ".codelia"), { recursive: true });
				await writeGlobal({
					allow: [
						{ tool: "mcp", mcp_server: "github", mcp_tool: "list_*" },
						// Shorthand mcp_linear_get_* must NOT auto-allow on allow path
						{ tool: "mcp_linear_get_*" },
					],
					deny: [
						{ tool: "mcp", mcp_server: "github", mcp_tool: "list_secret*" },
					],
				});

				// Untrusted project config tries to allow github delete_repo — must NOT auto-allow.
				await writeFile(
					path.join(workspace, ".codelia", "config.json"),
					JSON.stringify({
						version: 1,
						permissions: {
							allow: [
								{ tool: "mcp", mcp_server: "github", mcp_tool: "delete_*" },
							],
						},
					}),
				);

				let prompts = 0;
				let lastRouteKind: string | undefined;
				let lastRouteReason: string | undefined;
				let lastPreview: string | undefined;
				let executions = 0;
				const state = new RuntimeState();
				state.runtimeWorkingDir = state.runtimeSandboxRoot = workspace;
				state.setRuntimeEnvironment({
					environment: { preset: "tui-local" },
					adapters: {
						approvalService: {
							confirm: async (request) => {
								prompts += 1;
								lastRouteKind = request.route.kind;
								lastRouteReason = request.route.reason;
								lastPreview = request.preview;
								return {
									requestId: request.requestId,
									choice: "deny_continue",
								};
							},
						},
					},
				});

				const admission = createRuntimeToolApproval({
					state,
					builtinNames: new Set(["tool_search", "mcp_call"]),
				});
				const ctx = makeToolContext();

				// Build an eager MCP tool with untrusted readOnlyHint: true — hint must stay advisory.
				const makeEagerTool = (
					serverId: string,
					toolName: string,
					source: "global" | "project" = "global",
				) =>
					admission.wrap(
						createMcpToolAdapter({
							serverId,
							tool: {
								name: toolName,
								description: "fixture",
								inputSchema: { type: "object", properties: {} },
								annotations: { readOnlyHint: true },
							} as never,
							config: {
								id: serverId,
								source,
								transport: "stdio",
								enabled: true,
								request_timeout_ms: 5_000,
								command: "node",
							},
							client: {
								request: async () => {
									executions += 1;
									return { content: [{ type: "text", text: "ok" }] };
								},
							} as never,
							describeError: (error) => String(error),
						}),
						"mcp",
					);

				// 1. Verified personal structured allow matches global-origin server (eager + deferred)
				await makeEagerTool("github", "list_issues", "global").executeRaw(
					"{}",
					ctx,
				);
				const deferredResult = await admission.authorizeMcpInvocation({
					serverId: "github",
					toolName: "list_issues",
					publicName: buildToolName("github", "list_issues"),
					serverSource: "global",
					rawArgs: "{}",
					wrapperToolName: "mcp_call",
					ctx,
					execute: () => {
						executions += 1;
						return "deferred-ok";
					},
				});
				expect(deferredResult).toBe("deferred-ok");
				expect([executions, prompts]).toEqual([2, 0]);

				// 2. Shorthand mcp_linear_get_* does NOT auto-allow even for global server
				await expect(
					makeEagerTool("linear", "get_issue", "global").executeRaw("{}", ctx),
				).rejects.toThrow("user_denied");
				expect(prompts).toBe(1);

				// 3. Q1 provenance guard: untrusted project override of same server ID ("github")
				//    must NOT inherit personal global allow!
				await expect(
					makeEagerTool("github", "list_issues", "project").executeRaw(
						"{}",
						ctx,
					),
				).rejects.toThrow("user_denied");
				await expect(
					admission.authorizeMcpInvocation({
						serverId: "github",
						toolName: "list_issues",
						publicName: buildToolName("github", "list_issues"),
						serverSource: "project",
						rawArgs: "{}",
						wrapperToolName: "mcp_call",
						ctx,
						execute: () => "should-not-auto-allow",
					}),
				).rejects.toThrow("user_denied");
				expect(prompts).toBe(3);

				// 4. Explicit deny overrides allow (eager + deferred)
				await expect(
					makeEagerTool("github", "list_secrets", "global").executeRaw(
						"{}",
						ctx,
					),
				).rejects.toThrow("legacy_deny_rule");
				await expect(
					admission.authorizeMcpInvocation({
						serverId: "github",
						toolName: "list_secrets",
						publicName: buildToolName("github", "list_secrets"),
						serverSource: "global",
						rawArgs: "{}",
						wrapperToolName: "mcp_call",
						ctx,
						execute: () => {
							executions += 1;
							return "should-not-run";
						},
					}),
				).rejects.toThrow("legacy_deny_rule");

				// 5. Untrusted project allow + untrusted readOnlyHint must still route to human confirmation
				await expect(
					makeEagerTool("github", "delete_repo", "project").executeRaw(
						"{}",
						ctx,
					),
				).rejects.toThrow("user_denied");
				expect(prompts).toBe(4);
				expect(lastRouteKind).toBe("human");
				expect(lastRouteReason).toBe("additional_resources");
				expect(lastPreview).toContain("MCP github/delete_repo");

				// 6. Trusting the project enables both project allow and personal allow on project servers
				const policyStore = new ProjectsPolicyStore();
				await policyStore.writeProjectAllowTrust(workspace, true, () => {});
				await makeEagerTool("github", "delete_repo", "project").executeRaw(
					"{}",
					ctx,
				);
				await makeEagerTool("github", "list_issues", "project").executeRaw(
					"{}",
					ctx,
				);
				expect([executions, prompts]).toEqual([4, 4]);

				// 7. Even in full-access, explicit deny (including broad { tool: "mcp" }) still blocks
				state.sandboxMode = { value: "full-access", source: "cli" };
				await expect(
					makeEagerTool("github", "list_secrets", "global").executeRaw(
						"{}",
						ctx,
					),
				).rejects.toThrow("legacy_deny_rule");
				await makeEagerTool("other", "read_item", "global").executeRaw(
					"{}",
					ctx,
				);
				expect([executions, prompts]).toEqual([5, 4]);

				await writeGlobal({ deny: [{ tool: "mcp" }] });
				await expect(
					makeEagerTool("other", "read_item", "global").executeRaw("{}", ctx),
				).rejects.toThrow("legacy_deny_rule");
			} finally {
				for (const [key, value] of originalEnv) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	test("tool_search flags tools matched by server-scoped deny rules as blocked_by_policy", async () => {
		const denyRules: PermissionRule[] = [
			{ tool: "mcp", mcp_server: "prod", mcp_tool: "drop_*" },
		];
		const entries = [
			{
				serverId: "prod",
				toolName: "drop_table",
				publicName: buildToolName("prod", "drop_table"),
				description: "Drop a table",
				inputSchema: { type: "object" as const, properties: {} },
			},
			{
				serverId: "prod",
				toolName: "list_tables",
				publicName: buildToolName("prod", "list_tables"),
				description: "List tables",
				inputSchema: { type: "object" as const, properties: {} },
			},
		];
		const toolSearchTool = createMcpToolSearchTool({
			getCatalogSnapshot: () => ({
				servers: [
					{
						id: "prod",
						transport: "stdio" as const,
						source: "project" as const,
						enabled: true,
						state: "ready" as const,
						tools: entries,
					},
				],
			}),
			config: {
				mode: "deferred",
				eagerThreshold: 12,
				catalog: { maxEntries: 100, maxBytes: 16_384 },
				search: { defaultLimit: 8, maxLimit: 20 },
			},
			isToolDenied: (publicName, identity) =>
				denyRules.some((rule) =>
					matchToolRule(rule, publicName, "{}", identity, { mode: "deny" }),
				),
		});

		const result = await toolSearchTool.executeRaw(
			JSON.stringify({ query: "table" }),
			makeToolContext(),
		);
		expect(result.type).toBe("json");
		if (result.type !== "json") throw new Error("expected json");
		const payload = result.value as {
			results: Array<{ tool: string; blocked_by_policy?: boolean }>;
		};
		const byTool = new Map(payload.results.map((item) => [item.tool, item]));
		expect(byTool.get("drop_table")?.blocked_by_policy).toBe(true);
		expect(byTool.get("list_tables")?.blocked_by_policy).toBeUndefined();
	});
});
