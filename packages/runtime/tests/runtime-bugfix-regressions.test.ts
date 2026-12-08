import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@codelia/core";
import type { AttachmentStore, StoredAttachment } from "@codelia/storage";
import { AttachmentTransferService } from "../src/attachments/service";
import { SERVER_NAME, SERVER_VERSION } from "../src/constants";
import type { McpClient } from "../src/mcp/client";
import { McpManager } from "../src/mcp/manager";
import { createMcpToolAdapter } from "../src/mcp/tooling";
import { ApprovalDispatcher } from "../src/permissions/dispatch";
import { requireLocalShellEvidence } from "../src/permissions/review-evidence";
import { ReviewFailureError } from "../src/permissions/review-failure";
import { clipUtf8 } from "../src/permissions/review-inspector";
import {
	hasDisallowedReviewControls,
	isPrivateReviewFileUrl,
} from "../src/permissions/review-privacy";
import { ClientConnection } from "../src/rpc/connection";
import { createSkillsHandlers } from "../src/rpc/skills";
import { withRpcConnection } from "../src/rpc/transport";
import { RuntimeState } from "../src/runtime-state";
import { SkillsResolver } from "../src/skills/resolver";
import { createSearchTool } from "../src/tools/search";
import {
	getTodosForSession,
	setTodosForSession,
} from "../src/tools/todo-store";
import { createWebfetchTool } from "../src/tools/webfetch";

const createToolCtx = (signal?: AbortSignal): ToolContext => ({
	deps: Object.create(null),
	resolve: async (key) => key.create(),
	signal,
	now: () => new Date(),
});

const createTempDir = async (prefix: string): Promise<string> =>
	fs.mkdtemp(path.join(os.tmpdir(), prefix));

describe("Issue #35 regressions", () => {
	test("#35.1 inspection-round review_evidence_credential preserves private_evidence confirmation fallback", async () => {
		let sawPrivacyWithheld = false;
		const dispatcher = new ApprovalDispatcher({
			review: {
				categories: ["local_shell"],
				buildEvidence: async () => ({ command: "echo hello" }),
				review: async () => {
					throw new ReviewFailureError(
						"review_evidence_credential",
						undefined,
						"reviewer_packet",
					);
				},
			},
			confirmation: {
				confirm: async (prompt) => {
					if (prompt.reviewWithheldForPrivacy) {
						sawPrivacyWithheld = true;
					}
					return { requestId: prompt.requestId, choice: "allow_once" };
				},
			},
		});
		const result = await dispatcher.dispatch({
			request: {
				id: "req-inspect-cred",
				owner: "sess-1",
				origin: "parent_agent",
				subject: "shell",
				registration: "shell",
				input: JSON.stringify({ command: "echo hello" }),
				authorityVersion: "v1",
				intentVersion: "i1",
				connectionGeneration: "c1",
			},
			evaluate: () => ({
				valid: true,
				owned: true,
				registered: true,
				enforceable: true,
				profile: "development",
				requested: [],
				ceiling: [],
				granted: [],
				reviewCategory: "local_shell",
			}),
			stillCurrent: () => true,
			preview: () => "echo hello",
			execute: () => "executed",
		});

		expect(sawPrivacyWithheld).toBe(true);
		expect(result).toBe("executed");
	});

	test("#35.2 clipUtf8 never splits UTF-16 surrogate pairs", () => {
		// Each grinning face emoji is 4 UTF-8 bytes (2 UTF-16 code units).
		const text = "a😀b😀c";
		for (let limit = 0; limit <= Buffer.byteLength(text, "utf8") + 2; limit++) {
			const clipped = clipUtf8(text, limit);
			expect(Buffer.byteLength(clipped.text, "utf8")).toBeLessThanOrEqual(
				limit,
			);
			// Verify no lone high or low surrogates remain
			for (let i = 0; i < clipped.text.length; i++) {
				const code = clipped.text.charCodeAt(i);
				if (code >= 0xd800 && code <= 0xdbff) {
					const next = clipped.text.charCodeAt(i + 1);
					expect(next).toBeGreaterThanOrEqual(0xdc00);
					expect(next).toBeLessThanOrEqual(0xdfff);
					i += 1;
				} else {
					expect(code < 0xdc00 || code > 0xdfff).toBe(true);
				}
			}
		}
		expect(clipUtf8("a😀", 4)).toEqual({ text: "a", clipped: true });
		expect(clipUtf8("😀😀", 5)).toEqual({ text: "😀", clipped: true });
	});

	test("#35.3 privacy predicate parity rejects U+2028/U+2029 and fails closed on invalid file:// URLs", () => {
		expect(hasDisallowedReviewControls("hello\u2028world")).toBe(true);
		expect(hasDisallowedReviewControls("hello\u2029world")).toBe(true);
		expect(hasDisallowedReviewControls("hello\t\r\nworld")).toBe(false);

		// Malformed non-local file:// URL fails closed
		expect(
			isPrivateReviewFileUrl(
				new URL("file://remote-host/etc/passwd"),
				() => false,
			),
		).toBe(true);

		// requireLocalShellEvidence enforces the same \p{Zl}/\p{Zp} and fail-closed file:// rules
		const intent = {
			original: "run echo",
			corrections: [],
			earlierGoalSteers: [],
		};
		expect(() =>
			requireLocalShellEvidence(
				{
					id: "req-zl",
					owner: "sess-1",
					origin: "parent_agent",
					subject: "shell",
					registration: "shell",
					input: JSON.stringify({ command: "echo line1\u2028line2" }),
					authorityVersion: "v1",
					intentVersion: "i1",
					connectionGeneration: "c1",
				},
				os.tmpdir(),
				intent,
			),
		).toThrow();
		expect(() =>
			requireLocalShellEvidence(
				{
					id: "req-file-url",
					owner: "sess-1",
					origin: "parent_agent",
					subject: "shell",
					registration: "shell",
					input: JSON.stringify({ command: "cat file://remote-host/secret" }),
					authorityVersion: "v1",
					intentVersion: "i1",
					connectionGeneration: "c1",
				},
				os.tmpdir(),
				intent,
			),
		).toThrow();
	});
});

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

			// Second start with requestOAuthTokens must NOT recreate/leak the already-ready stdio client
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

		const responses: string[] = [];
		const connection = new ClientConnection({
			write: (line, done) => {
				responses.push(line);
				done();
				return true;
			},
		});
		try {
			const { handleSkillsList } = createSkillsHandlers({
				state,
				log: () => {},
			});
			await withRpcConnection(connection, () =>
				handleSkillsList("req-skills-b", { cwd: workspaceB }),
			);

			expect(JSON.parse(responses[0] ?? "{}")).toEqual(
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

		// Two instances each get their own max_staged_bytes quota without interfering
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

			// Instance B is unaffected by Instance A's staged bytes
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

			// bindDraft / discardDraft return promises serialized with other operations
			await svcA.bindDraft("sess-a");
			await svcB.discardDraft();
		} finally {
			await svcA.close();
			await svcB.close();
		}

		// Two RuntimeState instances have independent todoStore maps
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

	test("#36.4 invalidateAgentCache increments agentCacheEpoch and clears derived state", () => {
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
	});
});

describe("Issue #45 regressions", () => {
	test("#45.1 SkillsResolver discovers symlinked skill dirs/files and resists symlink cycles", async () => {
		const tempRoot = await createTempDir("codelia-skills-symlink-");
		const homeDir = path.join(tempRoot, "home");
		const repoDir = path.join(tempRoot, "repo");
		const sharedSkills = path.join(tempRoot, "shared-skills");

		await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
		await fs.mkdir(path.join(repoDir, ".agents", "skills"), {
			recursive: true,
		});
		await fs.mkdir(path.join(sharedSkills, "linked-dir"), { recursive: true });
		await fs.writeFile(
			path.join(sharedSkills, "linked-dir", "SKILL.md"),
			`---\nname: linked-dir\ndescription: Symlinked skill dir.\n---\nBody`,
			"utf8",
		);
		await fs.symlink(
			path.join(sharedSkills, "linked-dir"),
			path.join(repoDir, ".agents", "skills", "linked-dir"),
		);

		// Symlinked SKILL.md inside a real directory
		const linkedFileSkillDir = path.join(
			repoDir,
			".agents",
			"skills",
			"linked-file",
		);
		await fs.mkdir(linkedFileSkillDir, { recursive: true });
		const targetFile = path.join(sharedSkills, "standalone-skill.md");
		await fs.writeFile(
			targetFile,
			`---\nname: linked-file\ndescription: Symlinked SKILL.md.\n---\nBody`,
			"utf8",
		);
		await fs.symlink(targetFile, path.join(linkedFileSkillDir, "SKILL.md"));

		// Symlink cycle inside skills tree
		await fs.symlink(
			path.join(repoDir, ".agents", "skills"),
			path.join(repoDir, ".agents", "skills", "loop-back"),
		);

		try {
			const resolver = await SkillsResolver.create({
				workingDir: repoDir,
				config: {
					enabled: true,
					initial: { maxEntries: 200, maxBytes: 32_768 },
					search: { defaultLimit: 8, maxLimit: 20 },
				},
				markers: [".git"],
				env: { ...process.env, HOME: homeDir },
			});
			const catalog = await resolver.getCatalog();
			const names = catalog.skills.map((s) => s.name).sort();
			expect(names).toEqual(["linked-dir", "linked-file"]);
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});

	test("#45.2 webfetch blocks private/SSRF targets & redirects and propagates AbortSignal; search honors AbortSignal & timeout", async () => {
		const webfetch = createWebfetchTool();

		// Direct private/local targets blocked before fetch
		for (const blockedUrl of [
			"http://127.0.0.1:8080/admin",
			"http://169.254.169.254/latest/meta-data/",
			"http://localhost:3000/",
			"http://[::1]/",
			"http://10.0.0.5/internal",
		]) {
			const result = await webfetch.executeRaw(
				JSON.stringify({ url: blockedUrl }),
				createToolCtx(),
			);
			expect(result.type).toBe("text");
			if (result.type === "text") {
				expect(result.text.toLowerCase()).toContain("blocked");
			}
		}

		// Redirect from public host to private host is blocked
		const origFetch = globalThis.fetch;
		try {
			globalThis.fetch = (async () =>
				new Response(null, {
					status: 302,
					headers: { location: "http://169.254.169.254/latest/meta-data/" },
				})) as unknown as typeof fetch;
			const redirectResult = await webfetch.executeRaw(
				JSON.stringify({ url: "https://93.184.216.34/redirect" }),
				createToolCtx(),
			);
			expect(redirectResult.type).toBe("text");
			if (redirectResult.type === "text") {
				expect(redirectResult.text.toLowerCase()).toContain("blocked");
			}

			// AbortSignal cancellation propagates as AbortError instead of timeout text
			const controller = new AbortController();
			globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
				return new Promise((_resolve, reject) => {
					const fail = () => {
						const err = new Error("aborted");
						err.name = "AbortError";
						reject(err);
					};
					if (init?.signal?.aborted) {
						fail();
						return;
					}
					init?.signal?.addEventListener("abort", fail, { once: true });
				});
			}) as unknown as typeof fetch;
			const pending = webfetch.executeRaw(
				JSON.stringify({ url: "https://93.184.216.34/slow", timeout_ms: 5000 }),
				createToolCtx(controller.signal),
			);
			controller.abort();
			await expect(pending).rejects.toMatchObject({ name: "AbortError" });

			// search propagates AbortSignal as AbortError and enforces bounded timeout
			const search = createSearchTool({
				defaultBackend: "ddg",
				braveApiKeyEnv: "BRAVE_API_KEY",
				timeoutMs: 30,
			});
			const searchAbort = new AbortController();
			const pendingSearch = search.executeRaw(
				JSON.stringify({ query: "codelia" }),
				createToolCtx(searchAbort.signal),
			);
			searchAbort.abort();
			await expect(pendingSearch).rejects.toMatchObject({ name: "AbortError" });

			const timedOutSearch = await search.executeRaw(
				JSON.stringify({ query: "codelia" }),
				createToolCtx(),
			);
			expect(timedOutSearch.type).toBe("text");
			if (timedOutSearch.type === "text") {
				expect(timedOutSearch.text).toContain("timed out");
			}
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	test("#45.3 MCP tool adapter preserves multimodal image/document parts and summarizes audio without raw base64 dumps", async () => {
		const fakeClient: McpClient = {
			request: async () => ({
				content: [
					{ type: "text", text: "Captured screenshot" },
					{
						type: "image",
						data: "iVBORw0KGgo=",
						mimeType: "image/png",
					},
					{
						type: "audio",
						data: "UklGRg==",
						mimeType: "audio/wav",
					},
					{
						type: "resource",
						resource: {
							uri: "file:///report.pdf",
							mimeType: "application/pdf",
							blob: "JVBERi0xLjQK",
						},
					},
				],
			}),
			notify: async () => {},
			close: async () => {},
		};
		const tool = createMcpToolAdapter({
			serverId: "browser",
			tool: { name: "capture", description: "Capture page" },
			config: {
				id: "browser",
				transport: "stdio",
				command: "echo",
				args: [],
				enabled: true,
				request_timeout_ms: 5000,
				source: "global",
			},
			client: fakeClient,
			describeError: (err) => String(err),
		});

		const result = await tool.executeRaw("{}", createToolCtx());
		expect(result.type).toBe("parts");
		if (result.type !== "parts") throw new Error("expected parts result");
		expect(result.parts).toEqual([
			{ type: "text", text: "Captured screenshot" },
			{
				type: "image_url",
				image_url: {
					url: "data:image/png;base64,iVBORw0KGgo=",
					media_type: "image/png",
				},
			},
			{ type: "text", text: "[MCP audio: audio/wav, 4 bytes]" },
			{
				type: "document",
				source: { data: "JVBERi0xLjQK", media_type: "application/pdf" },
			},
		]);
		expect(result.display_content).not.toContain("iVBORw0KGgo=");
		expect(result.display_content).not.toContain("UklGRg==");
	});
});
