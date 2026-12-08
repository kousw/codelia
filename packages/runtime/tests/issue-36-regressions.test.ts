import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	Agent,
	RunEventStoreFactory,
	SessionState,
	SessionStateStore,
} from "@codelia/core";
import type { AttachmentStore, StoredAttachment } from "@codelia/storage";
import { createAgentFactory } from "../src/agent-factory";
import { AttachmentTransferService } from "../src/attachments/service";
import { SERVER_NAME, SERVER_VERSION } from "../src/constants";
import type { McpClient } from "../src/mcp/client";
import { McpManager } from "../src/mcp/manager";
import { createAuthLogoutHandler } from "../src/rpc/auth";
import { ClientConnection } from "../src/rpc/connection";
import { createRunHandlers } from "../src/rpc/run";
import { createSkillsHandlers } from "../src/rpc/skills";
import { withRpcConnection } from "../src/rpc/transport";
import { RuntimeState } from "../src/runtime-state";
import {
	getTodosForSession,
	setTodosForSession,
} from "../src/tools/todo-store";

const createTempDir = async (prefix: string): Promise<string> =>
	fs.mkdtemp(path.join(os.tmpdir(), prefix));

const createCapturingConnection = () => {
	const lines: string[] = [];
	const connection = new ClientConnection({
		write: (line, done) => {
			lines.push(line);
			done();
			return true;
		},
	});
	return { connection, lines };
};

describe("Issue #36 regressions", () => {
	test("#36.1 McpManager.start serializes OAuth re-start without leaking connected clients and sends SERVER_VERSION", async () => {
		const tempRoot = await createTempDir("codelia-mcp-restart-");
		const prevConfigPath = process.env.CODELIA_CONFIG_PATH;
		const configDir = path.join(tempRoot, ".codelia");
		await fs.mkdir(configDir, { recursive: true });
		const configPath = path.join(configDir, "config.json");
		await fs.writeFile(
			configPath,
			JSON.stringify({
				version: 1,
				mcp: {
					servers: {
						local_stdio: {
							transport: "stdio",
							command: "echo",
						},
					},
				},
			}),
			"utf8",
		);
		process.env.CODELIA_CONFIG_PATH = configPath;

		let createCount = 0;
		let closeCount = 0;
		let seenClientInfo: unknown = null;
		const manager = new McpManager({
			workingDir: tempRoot,
			log: () => {},
		});
		const managerInternal = manager as unknown as {
			createClient: () => Promise<McpClient>;
		};
		managerInternal.createClient = async () => {
			createCount += 1;
			return {
				request: async (method: string, params?: unknown) => {
					if (method === "initialize") {
						seenClientInfo = (params as { clientInfo?: unknown })?.clientInfo;
						return {
							protocolVersion: "2025-11-25",
							capabilities: { tools: {} },
						};
					}
					if (method === "tools/list") {
						return { tools: [] };
					}
					return {};
				},
				notify: async () => {},
				close: async () => {
					closeCount += 1;
				},
			};
		};

		try {
			await manager.start();
			expect(createCount).toBe(1);
			expect(seenClientInfo).toEqual({
				name: SERVER_NAME,
				version: SERVER_VERSION,
			});

			await manager.start({
				requestOAuthTokens: async () => null,
			});
			expect(createCount).toBe(1);
			expect(closeCount).toBe(0);
			expect(manager.list().servers[0]?.state).toBe("ready");
		} finally {
			await manager.close();
			if (prevConfigPath === undefined) delete process.env.CODELIA_CONFIG_PATH;
			else process.env.CODELIA_CONFIG_PATH = prevConfigPath;
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
		expect(closeCount).toBe(1);
	});

	test("#36.2 skills.list with custom params.cwd does not clobber state.loadedSkillVersions", async () => {
		const tempRoot = await createTempDir("codelia-skills-cwd-");
		const workspaceA = path.join(tempRoot, "ws-a");
		const workspaceB = path.join(tempRoot, "ws-b");
		const prevHome = process.env.HOME;
		const prevConfigPath = process.env.CODELIA_CONFIG_PATH;
		const prevLayout = process.env.CODELIA_LAYOUT;
		const prevXdgConfig = process.env.XDG_CONFIG_HOME;
		const prevXdgCache = process.env.XDG_CACHE_HOME;
		const prevXdgState = process.env.XDG_STATE_HOME;
		await fs.mkdir(workspaceA, { recursive: true });
		await fs.mkdir(workspaceB, { recursive: true });
		await fs.chmod(tempRoot, 0o700);
		const configPath = path.join(tempRoot, "config.json");
		await fs.writeFile(configPath, JSON.stringify({ version: 1 }), "utf8");
		process.env.HOME = tempRoot;
		process.env.CODELIA_CONFIG_PATH = configPath;
		process.env.CODELIA_LAYOUT = "xdg";
		process.env.XDG_CONFIG_HOME = path.join(tempRoot, "xdg-config");
		process.env.XDG_CACHE_HOME = path.join(tempRoot, "xdg-cache");
		process.env.XDG_STATE_HOME = path.join(tempRoot, "xdg-state");

		const state = new RuntimeState();
		state.runtimeWorkingDir = workspaceA;
		state.loadedSkillVersions.set("/existing/skill/SKILL.md", 12345);

		const { connection, lines } = createCapturingConnection();
		try {
			const { handleSkillsList } = createSkillsHandlers({
				state,
				log: () => {},
			});
			await withRpcConnection(connection, () =>
				handleSkillsList("req-skills-b", { cwd: workspaceB }),
			);

			expect(JSON.parse(lines[0] ?? "{}")).toEqual(
				expect.objectContaining({ result: expect.any(Object) }),
			);
			expect(state.runtimeWorkingDir).toBe(workspaceA);
			expect(state.loadedSkillVersions.get("/existing/skill/SKILL.md")).toBe(
				12345,
			);
			expect(state.skillsCatalogByCwd.has(workspaceB)).toBe(true);
		} finally {
			process.env.HOME = prevHome;
			if (prevConfigPath === undefined) delete process.env.CODELIA_CONFIG_PATH;
			else process.env.CODELIA_CONFIG_PATH = prevConfigPath;
			if (prevLayout === undefined) delete process.env.CODELIA_LAYOUT;
			else process.env.CODELIA_LAYOUT = prevLayout;
			if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdgConfig;
			if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
			else process.env.XDG_CACHE_HOME = prevXdgCache;
			if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
			else process.env.XDG_STATE_HOME = prevXdgState;
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});

	test("#36.3 AttachmentTransferService staged bytes and RuntimeState todoStore are instance-scoped", async () => {
		const createMemoryStore = (): AttachmentStore => ({
			commit: async () => {},
			lookup: async (): Promise<StoredAttachment | null> => null,
			read: async () => new Uint8Array(),
		});

		const svcA = new AttachmentTransferService(createMemoryStore(), {
			max_file_bytes: 1024,
			max_staged_bytes: 1024,
		});
		const svcB = new AttachmentTransferService(createMemoryStore(), {
			max_file_bytes: 1024,
			max_staged_bytes: 1024,
		});
		try {
			const data = Buffer.alloc(1024, 0x61);
			const sha = createHash("sha256").update(data).digest("hex");
			const beginA = await svcA.begin(
				{
					upload_key: "k1",
					display_name: "a.txt",
					byte_size: 1024,
					sha256: sha,
				},
				null,
			);
			expect(beginA.upload_id).toBeTruthy();

			const beginB = await svcB.begin(
				{
					upload_key: "k2",
					display_name: "b.txt",
					byte_size: 1024,
					sha256: sha,
				},
				null,
			);
			expect(beginB.upload_id).toBeTruthy();

			await svcA.bindDraft("sess-a");
			await svcB.discardDraft();
		} finally {
			await svcA.close();
			await svcB.close();
		}

		const stateA = new RuntimeState();
		const stateB = new RuntimeState();
		setTodosForSession(
			"shared-session-id",
			[{ content: "Task A", status: "pending" }],
			stateA.todoStore,
		);
		expect(
			getTodosForSession("shared-session-id", stateA.todoStore),
		).toHaveLength(1);
		expect(
			getTodosForSession("shared-session-id", stateB.todoStore),
		).toHaveLength(0);
	});

	test("#36.4 invalidateAgentCache increments agentCacheEpoch and staged agent build does not leak state on mid-flight invalidation", async () => {
		const state = new RuntimeState();
		const before = state.agentCacheEpoch;
		state.cachedAuthProviders = new Set(["openai"]);
		state.tools = [];
		state.toolDefinitions = [];
		state.invalidateAgentCache("session");
		expect(state.agentCacheEpoch).toBe(before + 1);
		expect(state.tools).toBeNull();
		expect(state.toolDefinitions).toBeNull();
		expect(state.cachedAuthProviders.size).toBe(0);

		// Simulate mid-flight invalidation (e.g. auth revoked) during createAgentFactory build
		let releaseCredential!: () => void;
		const credentialGate = new Promise<void>((resolve) => {
			releaseCredential = resolve;
		});
		let authAttempt = 0;
		const state2 = new RuntimeState();
		state2.setRuntimeEnvironment({
			environment: { preset: "embedded-no-local-tools" },
			adapters: {
				systemPromptProvider: {
					loadSystemPrompt: () => "test prompt",
				},
				eventSink: { emit: () => {} },
				toolProviders: [],
				configProvider: {
					resolveModelConfig: async () => ({
						provider: "openai",
						name: "gpt-5.4",
						source: "host",
					}),
				},
				credentialProvider: {
					resolveProvider: async () => "openai",
					resolveProviderAuth: async () => {
						authAttempt += 1;
						if (authAttempt === 1) {
							await credentialGate;
							return { method: "api_key", api_key: "sk-test-1234" };
						}
						throw new Error("auth revoked");
					},
				},
			},
		});
		const getAgent = createAgentFactory(state2);
		const pendingBuild = getAgent();
		await new Promise((resolve) => setTimeout(resolve, 15));
		// Invalidate while build #1 is suspended inside credential lookup
		state2.invalidateAgentCache("workspace");
		releaseCredential();
		await expect(pendingBuild).rejects.toThrow("auth revoked");

		// Stale build #1 must NOT have published agent, tools, toolDefinitions, or model identity
		expect(authAttempt).toBe(2);
		expect(state2.agent).toBeNull();
		expect(state2.tools).toBeNull();
		expect(state2.toolDefinitions).toBeNull();
		expect(state2.currentModelName).toBeNull();
	});

	test("#36.5 run.start awaiting onboarding does not deadlock when onboarding acquires admission lock", async () => {
		const state = new RuntimeState();
		const { connection, lines } = createCapturingConnection();
		const sessionStateStore: SessionStateStore = {
			load: async () => null,
			save: async () => {},
			list: async () => [],
		};
		const runEventStoreFactory: RunEventStoreFactory = {
			create: () => ({ append: () => {} }),
		};
		let onboardingAcquiredLock = false;
		const { handleRunStart } = createRunHandlers({
			state,
			getAgent: async () =>
				({
					runStream: async function* () {
						yield { type: "final", content: "ok" };
					},
					getHistoryMessages: () => [],
					replaceHistoryMessages: () => {},
					getContextLeftPercent: () => null,
					getUsageSummary: () => ({
						total_calls: 0,
						total_tokens: 0,
						total_input_tokens: 0,
						total_output_tokens: 0,
						total_cached_input_tokens: 0,
						total_cache_creation_tokens: 0,
						total_reasoning_tokens: 0,
						total_cost_usd: null,
						by_model: {},
					}),
				}) as unknown as Agent,
			log: () => {},
			appendSession: () => {},
			sessionStateStore,
			runEventStoreFactory,
			beforeRunStart: async () => {
				// Simulate onboarding calling model.set under state.withAdmissionLock
				await state.withAdmissionLock(async () => {
					onboardingAcquiredLock = true;
				});
			},
		});

		await withRpcConnection(connection, () =>
			Promise.race([
				handleRunStart("req-run-1", {
					input: { type: "text", text: "hello" },
				}),
				new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error("onboarding deadlock")), 2000),
				),
			]),
		);
		expect(onboardingAcquiredLock).toBe(true);
		const firstReply = JSON.parse(lines[0] ?? "{}");
		expect(firstReply.id).toBe("req-run-1");
		expect(firstReply.result?.run_id).toBeTruthy();
	});

	test("#36.6 auth.logout aborts safely if session changes while awaiting UI confirmation", async () => {
		const { connection, lines } = createCapturingConnection();
		const state = new RuntimeState(connection);
		state.setUiCapabilities({ supports_confirm: true });
		state.sessionId = "sess-before";
		state.currentModelProvider = "openai";

		const handleAuthLogout = createAuthLogoutHandler({
			state,
			log: () => {},
		});
		const logoutPromise = withRpcConnection(connection, () =>
			handleAuthLogout("req-logout-1", { clear_session: true }),
		);

		// Wait until ui.confirm.request is emitted
		await new Promise((resolve) => setTimeout(resolve, 20));
		const confirmReq = JSON.parse(lines[0] ?? "{}");
		expect(confirmReq.method).toBe("ui.confirm.request");

		// Simulate session.open switching to a brand new session while dialog is open
		state.sessionId = "sess-new";
		state.resolveUiResponse({
			jsonrpc: "2.0",
			id: confirmReq.id,
			result: { ok: true },
		});

		await logoutPromise;
		const reply = JSON.parse(lines[lines.length - 1] ?? "{}");
		expect(reply.id).toBe("req-logout-1");
		expect(reply.error?.message).toContain("changed while awaiting logout");
		// Newly bound session must remain intact
		expect(state.sessionId).toBe("sess-new");
	});
});
