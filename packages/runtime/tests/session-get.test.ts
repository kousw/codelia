import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionStateStore } from "@codelia/core";
import {
	RPC_ERROR_CODE,
	type RpcMessage,
	type RpcResponse,
	type SessionGetResult,
} from "@codelia/protocol";
import {
	deleteStoredSessions,
	ensureStorageDirs,
	resolveStoragePaths,
	SessionStateStoreImpl,
	SessionStoreWriterImpl,
} from "@codelia/storage";
import { ClientConnection } from "../src/rpc/connection";
import { createRuntimeHandlers } from "../src/rpc/handlers";
import { createSessionGetHandler } from "../src/rpc/session-get";
import { withRpcConnection } from "../src/rpc/transport";
import { RuntimeState } from "../src/runtime-state";
import { VolatileSessionStateStore } from "../src/volatile-stores";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

const isRpcResponse = (value: RpcMessage): value is RpcResponse =>
	"id" in value && !Object.hasOwn(value, "method");

const createStdoutCapture = () => {
	const originalWrite = process.stdout.write.bind(process.stdout);
	let buffer = "";
	const messages: RpcMessage[] = [];

	const write = (chunk: string | Uint8Array): boolean => {
		const text =
			typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		buffer += text;
		let idx = buffer.indexOf("\n");
		while (idx >= 0) {
			const line = buffer.slice(0, idx).trim();
			buffer = buffer.slice(idx + 1);
			if (line) {
				try {
					const parsed = JSON.parse(line) as unknown;
					if (isRecord(parsed) && parsed.jsonrpc === "2.0") {
						messages.push(parsed as RpcMessage);
					}
				} catch {
					// Ignore non-JSON test stdout lines.
				}
			}
			idx = buffer.indexOf("\n");
		}
		return true;
	};

	const connection = new ClientConnection({
		write: (line, done) => {
			write(line);
			done();
			return true;
		},
	});
	return {
		run: <T>(action: () => T) => withRpcConnection(connection, action),
		start() {
			process.stdout.write = write;
		},
		stop() {
			process.stdout.write = originalWrite;
		},
		response(id: string): RpcResponse | undefined {
			return messages.find(
				(msg): msg is RpcResponse => isRpcResponse(msg) && msg.id === id,
			);
		},
		async waitForResponse(id: string): Promise<RpcResponse> {
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				const found = this.response(id);
				if (found) return found;
				await Bun.sleep(10);
			}
			throw new Error(`Timed out waiting for response ${id}`);
		},
	};
};

const makeContextUsage = () => ({
	provider: "openai",
	model: "gpt-6.3-astra",
	limit_tokens: 1_000_000,
	used_tokens: 300_000,
	input_tokens: 298_000,
	left_percent: 70,
	basis: "provider" as const,
	breakdown: [
		{ category: "system" as const, tokens: 9_000 },
		{ category: "tools" as const, tokens: 31_000 },
		{ category: "messages" as const, tokens: 204_000 },
	],
});

const withTempStorage = async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "codelia-session-get-"));
	const paths = resolveStoragePaths({ rootOverride: root });
	await ensureStorageDirs(paths);
	return {
		root,
		paths,
		cleanup: () => fs.rm(root, { recursive: true, force: true }),
	};
};

describe("session.get RPC", () => {
	test("returns persisted summary, context_usage, model_override, and last_run_model without binding runtime", async () => {
		const env = await withTempStorage();
		const store = new SessionStateStoreImpl({ paths: env.paths });
		const capture = createStdoutCapture();
		capture.start();
		try {
			const usage = makeContextUsage();
			await store.save({
				schema_version: 1,
				session_id: "sess-full",
				updated_at: "2026-12-13T01:20:00.000Z",
				run_id: "run-2",
				messages: [{ role: "user", content: "latest prompt" }],
				meta: {
					codelia_workspace_root: "/tmp/repo-a",
					codelia_context_usage: usage,
					codelia_model_override: {
						provider: "openai",
						name: "gpt-6.3-astra",
						reasoning: "high",
						fast: "ultrafast",
					},
					internal_secret_key: "must-not-leak",
				},
			});
			await store.updateMetadata("sess-full", { pinned: true });

			const run1 = new SessionStoreWriterImpl({
				runId: "run-1",
				startedAt: "2026-12-13T01:00:00.000Z",
				paths: env.paths,
				runIndex: store,
			});
			await run1.append({
				type: "header",
				schema_version: 1,
				run_id: "run-1",
				session_id: "sess-full",
				started_at: "2026-12-13T01:00:00.000Z",
				model: {
					provider: "anthropic",
					name: "claude-opus-5-5",
					reasoning: "medium",
					source: "config",
				},
			});
			const run2 = new SessionStoreWriterImpl({
				runId: "run-2",
				startedAt: "2026-12-13T01:20:00.000Z",
				paths: env.paths,
				runIndex: store,
			});
			await run2.append({
				type: "header",
				schema_version: 1,
				run_id: "run-2",
				session_id: "sess-full",
				started_at: "2026-12-13T01:20:00.000Z",
				model: {
					provider: "openai",
					name: "gpt-6.3-astra",
					reasoning: "high",
					fast: true,
					source: "session",
				},
			});

			const state = new RuntimeState();
			state.sessionId = "bound-other";
			state.activeRunId = "active-run-1";
			const handlers = createRuntimeHandlers({
				state,
				getAgent: async () => {
					throw new Error("session.get must not construct an Agent");
				},
				log: () => {},
				sessionStateStore: store,
			});

			handlers.processMessage({
				jsonrpc: "2.0",
				id: "init-1",
				method: "initialize",
				params: { protocol_version: "0" },
			});
			handlers.processMessage({
				jsonrpc: "2.0",
				id: "get-1",
				method: "session.get",
				params: { session_id: "sess-full" },
			});

			const initRes = await capture.waitForResponse("init-1");
			expect(
				(
					initRes.result as {
						server_capabilities?: { supports_session_get?: boolean };
					}
				)?.server_capabilities?.supports_session_get,
			).toBe(true);

			const res = await capture.waitForResponse("get-1");
			expect(res.error).toBeUndefined();
			const result = res.result as SessionGetResult;
			expect(result.session.session_id).toBe("sess-full");
			expect(result.session.pinned).toBe(true);
			expect(result.session.workspace_root).toBe("/tmp/repo-a");
			expect(result.session.last_user_message).toBe("latest prompt");
			expect(result.context_usage).toEqual(usage);
			expect(result.model_override).toEqual({
				provider: "openai",
				name: "gpt-6.3-astra",
				reasoning: "high",
				fast: "ultrafast",
			});
			expect(result.last_run_model).toEqual({
				provider: "openai",
				name: "gpt-6.3-astra",
				reasoning: "high",
				fast: true,
				source: "session",
			});
			// Never leaks raw meta and never alters bound runtime state.
			expect("meta" in result).toBe(false);
			expect("internal_secret_key" in result).toBe(false);
			expect(state.sessionId).toBe("bound-other");
			expect(state.sessionMeta).toBeNull();
			expect(state.sessionModelOverride).toBeNull();
			expect(state.agent).toBeNull();
		} finally {
			capture.stop();
			await store.close();
			await env.cleanup();
		}
	});

	test("keeps model_override distinct from last_run_model and supports delegated/archived sessions", async () => {
		const env = await withTempStorage();
		const store = new SessionStateStoreImpl({ paths: env.paths });
		const capture = createStdoutCapture();
		capture.start();
		try {
			await store.save({
				schema_version: 1,
				session_id: "sess-default-model",
				updated_at: "2026-12-13T01:30:00.000Z",
				run_id: "run-cfg",
				messages: [{ role: "user", content: "hi" }],
				meta: {
					codelia_subagent: {
						owner_session_id: "parent-1",
						depth: 1,
					},
					codelia_context_usage: {
						provider: "openai",
						model: "gpt-6.3-astra",
						limit_tokens: null,
						used_tokens: null,
						input_tokens: null,
						left_percent: null,
						basis: "none",
						breakdown: [],
					},
				},
			});
			await store.updateMetadata("sess-default-model", { archived: true });

			const run = new SessionStoreWriterImpl({
				runId: "run-cfg",
				startedAt: "2026-12-13T01:30:00.000Z",
				paths: env.paths,
				runIndex: store,
			});
			await run.append({
				type: "header",
				schema_version: 1,
				run_id: "run-cfg",
				session_id: "sess-default-model",
				started_at: "2026-12-13T01:30:00.000Z",
				model: {
					provider: "openai",
					name: "gpt-6.3-astra",
					reasoning: "legacy-invalid-level",
					source: "config",
				},
			});

			const handleSessionGet = createSessionGetHandler({
				sessionStateStore: store,
				log: () => {},
			});
			await capture.run(() =>
				handleSessionGet("get-2", { session_id: "sess-default-model" }),
			);

			const res = capture.response("get-2");
			expect(res?.error).toBeUndefined();
			const result = res?.result as SessionGetResult;
			expect(result.session.archived_at).toBeTruthy();
			expect(result.context_usage).toBeUndefined();
			expect(result.model_override).toBeUndefined();
			// Invalid reasoning is stripped instead of breaking wire schema.
			expect(result.last_run_model).toEqual({
				provider: "openai",
				name: "gpt-6.3-astra",
				source: "config",
			});
		} finally {
			capture.stop();
			await store.close();
			await env.cleanup();
		}
	});

	test("returns INVALID_PARAMS, SESSION_NOT_FOUND (missing/deleted), and SESSION_LOAD_FAILED", async () => {
		const env = await withTempStorage();
		const store = new SessionStateStoreImpl({ paths: env.paths });
		const capture = createStdoutCapture();
		const logs: string[] = [];
		capture.start();
		try {
			await store.save({
				schema_version: 1,
				session_id: "sess-deleted",
				updated_at: "2026-12-13T01:40:00.000Z",
				messages: [{ role: "user", content: "bye" }],
			});
			await deleteStoredSessions({
				paths: env.paths,
				sessions: store,
				sessionIds: ["sess-deleted"],
			});

			const handleSessionGet = createSessionGetHandler({
				sessionStateStore: store,
				log: (msg) => logs.push(msg),
			});
			await capture.run(async () => {
				await handleSessionGet("bad-empty", { session_id: "" });
				await handleSessionGet("bad-trav", { session_id: "../etc/passwd" });
				await handleSessionGet("missing", { session_id: "does-not-exist" });
				await handleSessionGet("deleted", { session_id: "sess-deleted" });
			});

			expect(capture.response("bad-empty")?.error?.code).toBe(
				RPC_ERROR_CODE.INVALID_PARAMS,
			);
			expect(capture.response("bad-trav")?.error?.code).toBe(
				RPC_ERROR_CODE.INVALID_PARAMS,
			);
			expect(capture.response("missing")?.error?.code).toBe(
				RPC_ERROR_CODE.SESSION_NOT_FOUND,
			);
			expect(capture.response("deleted")?.error?.code).toBe(
				RPC_ERROR_CODE.SESSION_NOT_FOUND,
			);

			const failingStore: SessionStateStore = {
				load: async () => {
					throw new Error("sqlite failure with sk-secret-token");
				},
				save: async () => {},
				list: async () => [],
			};
			const failingGet = createSessionGetHandler({
				sessionStateStore: failingStore,
				readRunLogs: false,
				log: (msg) => logs.push(msg),
			});
			await capture.run(() => failingGet("load-err", { session_id: "sess-1" }));
			expect(capture.response("load-err")?.error?.code).toBe(
				RPC_ERROR_CODE.SESSION_LOAD_FAILED,
			);
			expect(capture.response("load-err")?.error?.message).toBe(
				"session load failed",
			);
			// Logs record only the safe error name/code, never raw exception messages or secrets.
			expect(logs.some((line) => line.includes("Error"))).toBe(true);
			expect(logs.join("\n")).not.toContain("sk-secret-token");
		} finally {
			capture.stop();
			await store.close();
			await env.cleanup();
		}
	});

	test("works with VolatileSessionStateStore without touching disk", async () => {
		const store = new VolatileSessionStateStore();
		const usage = makeContextUsage();
		await store.save({
			schema_version: 1,
			session_id: "volatile-1",
			updated_at: "2026-12-13T02:00:00.000Z",
			messages: [{ role: "user", content: "in memory" }],
			meta: {
				codelia_context_usage: usage,
				codelia_model_override: {
					provider: "openai",
					name: "gpt-6.3-astra",
				},
			},
		});
		const capture = createStdoutCapture();
		capture.start();
		try {
			const handleSessionGet = createSessionGetHandler({
				sessionStateStore: store,
				readRunLogs: false,
				log: () => {},
			});
			await capture.run(() =>
				handleSessionGet("vol-1", { session_id: "volatile-1" }),
			);
			const result = capture.response("vol-1")?.result as SessionGetResult;
			expect(result.session.session_id).toBe("volatile-1");
			expect(result.context_usage).toEqual(usage);
			expect(result.model_override).toEqual({
				provider: "openai",
				name: "gpt-6.3-astra",
			});
			expect(result.last_run_model).toBeUndefined();
		} finally {
			capture.stop();
		}
	});

	test("logs corrupt newest run header and falls back to previous readable indexed run", async () => {
		const env = await withTempStorage();
		const store = new SessionStateStoreImpl({ paths: env.paths });
		const capture = createStdoutCapture();
		const logs: string[] = [];
		capture.start();
		try {
			await store.save({
				schema_version: 1,
				session_id: "sess-fallback",
				updated_at: "2026-12-13T02:10:00.000Z",
				run_id: "run-bad",
				messages: [{ role: "user", content: "hi" }],
			});
			const goodRun = new SessionStoreWriterImpl({
				runId: "run-good",
				startedAt: "2026-12-13T02:00:00.000Z",
				paths: env.paths,
				runIndex: store,
			});
			await goodRun.append({
				type: "header",
				schema_version: 1,
				run_id: "run-good",
				session_id: "sess-fallback",
				started_at: "2026-12-13T02:00:00.000Z",
				model: {
					provider: "anthropic",
					name: "claude-opus-5-5",
					source: "config",
				},
			});
			const badRun = new SessionStoreWriterImpl({
				runId: "run-bad",
				startedAt: "2026-12-13T02:10:00.000Z",
				paths: env.paths,
				runIndex: store,
			});
			await badRun.append({
				type: "header",
				schema_version: 1,
				run_id: "run-bad",
				session_id: "sess-fallback",
				started_at: "2026-12-13T02:10:00.000Z",
			});
			// Corrupt the newest run log header.
			await fs.writeFile(badRun.filePath, "{broken-json\n", "utf8");

			const handleSessionGet = createSessionGetHandler({
				sessionStateStore: store,
				log: (msg) => logs.push(msg),
			});
			await capture.run(() =>
				handleSessionGet("fb-1", { session_id: "sess-fallback" }),
			);

			const result = capture.response("fb-1")?.result as SessionGetResult;
			expect(result.last_run_model).toEqual({
				provider: "anthropic",
				name: "claude-opus-5-5",
				source: "config",
			});
			expect(logs.some((line) => line.includes("run header parse error"))).toBe(
				true,
			);
		} finally {
			capture.stop();
			await store.close();
			await env.cleanup();
		}
	});

	test("strips extra fields from custom store summaries and falls back when list() fails", async () => {
		const storedState = {
			schema_version: 1 as const,
			session_id: "custom-1",
			updated_at: "2026-12-13T02:20:00.000Z",
			messages: [{ role: "user" as const, content: "remember me" }],
			meta: {
				codelia_workspace_root: "/tmp/custom-ws",
				secret_meta: "never-expose",
			},
		};
		const leakyStore: SessionStateStore = {
			load: async (id) => (id === "custom-1" ? storedState : null),
			save: async () => {},
			// Structural subtyping allows returning full SessionState objects from list().
			list: async () => [storedState as unknown as never],
		};
		const failingListStore: SessionStateStore = {
			load: async (id) => (id === "custom-1" ? storedState : null),
			save: async () => {},
			list: async () => {
				throw new Error("list exploded with secret-token");
			},
		};
		const capture = createStdoutCapture();
		const logs: string[] = [];
		capture.start();
		try {
			const h1 = createSessionGetHandler({
				sessionStateStore: leakyStore,
				readRunLogs: false,
				log: (msg) => logs.push(msg),
			});
			const h2 = createSessionGetHandler({
				sessionStateStore: failingListStore,
				readRunLogs: false,
				log: (msg) => logs.push(msg),
			});
			await capture.run(async () => {
				await h1("custom-strip", { session_id: "custom-1" });
				await h2("custom-fallback", { session_id: "custom-1" });
			});

			const res1 = capture.response("custom-strip")?.result as SessionGetResult;
			expect(res1.session.session_id).toBe("custom-1");
			expect("meta" in res1.session).toBe(false);
			expect("messages" in res1.session).toBe(false);

			const res2 = capture.response("custom-fallback")
				?.result as SessionGetResult;
			expect(res2.session.session_id).toBe("custom-1");
			expect(res2.session.last_user_message).toBe("remember me");
			expect(res2.session.workspace_root).toBe("/tmp/custom-ws");
			expect(logs.join("\n")).not.toContain("secret-token");
		} finally {
			capture.stop();
		}
	});

	test("omits last_run_model when newest valid header has no model or when run index fails", async () => {
		const env = await withTempStorage();
		const store = new SessionStateStoreImpl({ paths: env.paths });
		const capture = createStdoutCapture();
		const logs: string[] = [];
		capture.start();
		try {
			await store.save({
				schema_version: 1,
				session_id: "sess-nomodel",
				updated_at: "2026-12-13T02:30:00.000Z",
				run_id: "run-new-nomodel",
				messages: [{ role: "user", content: "hi" }],
			});
			const older = new SessionStoreWriterImpl({
				runId: "run-old-model",
				startedAt: "2026-12-13T02:20:00.000Z",
				paths: env.paths,
				runIndex: store,
			});
			await older.append({
				type: "header",
				schema_version: 1,
				run_id: "run-old-model",
				session_id: "sess-nomodel",
				started_at: "2026-12-13T02:20:00.000Z",
				model: { provider: "openai", name: "gpt-6.3-astra", source: "config" },
			});
			const newer = new SessionStoreWriterImpl({
				runId: "run-new-nomodel",
				startedAt: "2026-12-13T02:30:00.000Z",
				paths: env.paths,
				runIndex: store,
			});
			await newer.append({
				type: "header",
				schema_version: 1,
				run_id: "run-new-nomodel",
				session_id: "sess-nomodel",
				started_at: "2026-12-13T02:30:00.000Z",
			});

			const hNoModel = createSessionGetHandler({
				sessionStateStore: store,
				log: (msg) => logs.push(msg),
			});
			const hIndexErr = createSessionGetHandler({
				sessionStateStore: store,
				runIndex: {
					sessionsDir: env.paths.sessionsDir,
					listIndexedSessionRuns: async () => {
						throw new Error("index busy secret-detail");
					},
				},
				log: (msg) => logs.push(msg),
			});
			await capture.run(async () => {
				await hNoModel("no-model-1", { session_id: "sess-nomodel" });
				await hIndexErr("idx-err-1", { session_id: "sess-nomodel" });
			});

			const resNoModel = capture.response("no-model-1")
				?.result as SessionGetResult;
			expect(resNoModel.last_run_model).toBeUndefined();

			const resIdxErr = capture.response("idx-err-1")
				?.result as SessionGetResult;
			expect(resIdxErr.session.session_id).toBe("sess-nomodel");
			expect(resIdxErr.last_run_model).toBeUndefined();
			expect(logs.some((line) => line.includes("run index error"))).toBe(true);
			expect(logs.join("\n")).not.toContain("secret-detail");
		} finally {
			capture.stop();
			await store.close();
			await env.cleanup();
		}
	});
});
