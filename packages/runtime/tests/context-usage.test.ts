import { describe, expect, test } from "bun:test";
import type {
	BaseChatModel,
	ChatInvokeInput,
	RunEventStoreFactory,
	SessionState,
	SessionStateStore,
} from "@codelia/core";
import { Agent } from "@codelia/core";
import type { RpcMessage, RunStartResult } from "@codelia/protocol";
import { CONTEXT_USAGE_SESSION_META_KEY } from "../src/rpc/context-usage";
import { createRuntimeHandlers } from "../src/rpc/handlers";
import { RuntimeState } from "../src/runtime-state";

class TwoStepModel implements BaseChatModel {
	readonly provider = "anthropic" as const;
	readonly model = "claude-opus-5";
	private calls = 0;
	async ainvoke(_input: ChatInvokeInput) {
		this.calls += 1;
		const first = this.calls % 2 === 1;
		return {
			messages: [
				first
					? {
							role: "assistant" as const,
							content: null,
							tool_calls: [
								{
									id: `call-${this.calls}`,
									type: "function" as const,
									function: { name: "missing_tool", arguments: "{}" },
								},
							],
						}
					: { role: "assistant" as const, content: "done" },
			],
			usage: {
				model: "claude-opus-5",
				input_tokens: first ? 100 : 400,
				output_tokens: 10,
				total_tokens: first ? 110 : 410,
			},
		};
	}
}

class DeferredModel implements BaseChatModel {
	readonly provider = "anthropic" as const;
	readonly model = "claude-opus-5";
	readonly started: Promise<void>;
	private resolveStarted!: () => void;
	private release!: () => void;
	private gate: Promise<void>;
	private failWith?: Error;

	constructor(options?: { failWith?: Error }) {
		this.failWith = options?.failWith;
		this.started = new Promise<void>((resolve) => {
			this.resolveStarted = resolve;
		});
		this.gate = new Promise<void>((resolve) => {
			this.release = resolve;
		});
	}

	unblock(): void {
		this.release();
	}

	async ainvoke(_input: ChatInvokeInput) {
		this.resolveStarted();
		await this.gate;
		if (this.failWith) throw this.failWith;
		return {
			messages: [{ role: "assistant" as const, content: "resumed ok" }],
			usage: {
				model: "claude-opus-5",
				input_tokens: 600,
				output_tokens: 20,
				total_tokens: 620,
			},
		};
	}
}

const createMemorySessionStore = (options?: {
	loadDelayMs?: number;
}): {
	sessions: Map<string, SessionState>;
	store: SessionStateStore;
} => {
	const sessions = new Map<string, SessionState>();
	const store: SessionStateStore = {
		load: async (sessionId) => {
			if (options?.loadDelayMs) await Bun.sleep(options.loadDelayMs);
			const saved = sessions.get(sessionId);
			return saved ? structuredClone(saved) : null;
		},
		save: async (snapshot) => {
			sessions.set(snapshot.session_id, structuredClone(snapshot));
		},
		list: async () => [],
	};
	return { sessions, store };
};

const stores = (
	sessionStateStore?: SessionStateStore,
): {
	runEventStoreFactory: RunEventStoreFactory;
	sessionStateStore: SessionStateStore;
} => ({
	runEventStoreFactory: { create: () => ({ append: () => {} }) },
	sessionStateStore: sessionStateStore ?? {
		load: async () => null,
		save: async () => undefined,
		list: async () => [],
	},
});

type Message = {
	id?: string;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { code: number };
};

const harness = (
	state: RuntimeState,
	agent: Agent | (() => Agent | null) | null,
	sessionStateStore?: SessionStateStore,
) => {
	const messages: Message[] = [];
	const write = process.stdout.write;
	process.stdout.write = ((chunk: string | Uint8Array) => {
		for (const line of String(chunk).split("\n")) {
			if (line.trim()) messages.push(JSON.parse(line) as RpcMessage as Message);
		}
		return true;
	}) as typeof process.stdout.write;
	const handlers = createRuntimeHandlers({
		state,
		log: () => {},
		getAgent: async () => {
			if (state.agent) return state.agent;
			const built = typeof agent === "function" ? agent() : agent;
			if (!built) throw new Error("no agent");
			state.agent = built;
			return built;
		},
		...stores(sessionStateStore),
	});
	const waitFor = async (predicate: (message: Message) => boolean) => {
		const deadline = Date.now() + 5000;
		for (;;) {
			const found = messages.find(predicate);
			if (found) return found;
			if (Date.now() > deadline) throw new Error("timed out");
			await Bun.sleep(5);
		}
	};
	return {
		messages,
		send: (id: string, method: string, params?: unknown) => {
			handlers.processMessage({ jsonrpc: "2.0", id, method, params });
		},
		waitForResponse: (id: string) =>
			waitFor((message) => message.id === id && !message.method),
		restore: () => {
			process.stdout.write = write;
		},
		request: async (id: string, method: string, params?: unknown) => {
			handlers.processMessage({ jsonrpc: "2.0", id, method, params });
			return waitFor((message) => message.id === id && !message.method);
		},
		waitForRunEnd: (runId: string) =>
			waitFor(
				(message) =>
					message.method === "run.status" &&
					message.params?.run_id === runId &&
					(message.params?.status === "completed" ||
						message.params?.status === "error" ||
						message.params?.status === "cancelled"),
			),
	};
};

describe("context usage RPC", () => {
	test("context.usage answers without building an agent", async () => {
		const state = new RuntimeState();
		state.currentModelProvider = "anthropic";
		state.currentModelName = "claude-opus-5";
		const rpc = harness(state, null);
		try {
			const response = await rpc.request("u1", "context.usage", {});
			expect(response.result).toEqual({
				provider: "anthropic",
				model: "claude-opus-5",
				limit_tokens: null,
				used_tokens: null,
				input_tokens: null,
				left_percent: null,
				basis: "none",
				breakdown: [],
			});
			expect(state.agent).toBeNull();
		} finally {
			rpc.restore();
		}
	});

	test("opted-in clients get one run.context.usage per model call; others get none", async () => {
		for (const optIn of [true, false]) {
			const state = new RuntimeState();
			state.setUiCapabilities({ supports_context_usage: optIn });
			const agent = new Agent({
				llm: new TwoStepModel(),
				tools: [],
				systemPrompt: "system prompt",
			});
			const rpc = harness(state, agent);
			try {
				const started = await rpc.request("run", "run.start", {
					input: { type: "text", text: "hello" },
				});
				const runId = (started.result as RunStartResult).run_id;
				await rpc.waitForRunEnd(runId);
				const notes = rpc.messages.filter(
					(message) => message.method === "run.context.usage",
				);
				if (!optIn) {
					expect(notes).toHaveLength(0);
					continue;
				}
				expect(notes.map((note) => note.params?.used_tokens)).toEqual([
					110, 410,
				]);
				expect(notes[1]?.params).toMatchObject({
					run_id: runId,
					provider: "anthropic",
					model: "claude-opus-5",
					input_tokens: 400,
					basis: "provider",
				});
				expect(typeof notes[1]?.params?.limit_tokens).toBe("number");
				const usage = await rpc.request("u2", "context.usage");
				expect(usage.result).toMatchObject({
					used_tokens: 410,
					basis: "provider",
					session_id: started.result?.session_id ?? state.sessionId,
				});
				const categories = (
					(usage.result?.breakdown ?? []) as Array<{ category: string }>
				).map((entry) => entry.category);
				expect(categories).toEqual([
					"system",
					"tools",
					"messages",
					"tool_results",
					"images",
				]);
			} finally {
				rpc.restore();
			}
		}
	});

	test("persists last provider context usage and serves it after session.open without building an agent", async () => {
		const { sessions, store } = createMemorySessionStore();
		const state1 = new RuntimeState();
		const agent1 = new Agent({
			llm: new TwoStepModel(),
			tools: [],
			systemPrompt: "system prompt",
		});
		const rpc1 = harness(state1, agent1, store);
		let sessionId = "";
		let liveUsage: Record<string, unknown> | undefined;
		try {
			const started = await rpc1.request("run-1", "run.start", {
				input: { type: "text", text: "hello" },
			});
			const runId = (started.result as RunStartResult).run_id;
			await rpc1.waitForRunEnd(runId);
			sessionId = state1.sessionId ?? "";
			expect(sessionId).not.toBe("");
			liveUsage = (await rpc1.request("u1", "context.usage", {})).result;
		} finally {
			rpc1.restore();
		}

		const saved = sessions.get(sessionId);
		expect(saved?.meta?.[CONTEXT_USAGE_SESSION_META_KEY]).toMatchObject({
			provider: "anthropic",
			model: "claude-opus-5",
			used_tokens: 410,
			input_tokens: 400,
			basis: "provider",
		});

		const state2 = new RuntimeState();
		const rpc2 = harness(state2, null, store);
		try {
			const opened = await rpc2.request("open-1", "session.open", {
				session_id: sessionId,
			});
			expect(opened.result).toEqual({ session_id: sessionId });
			expect(state2.agent).toBeNull();

			const restoredUsage = await rpc2.request("u2", "context.usage", {});
			expect(restoredUsage.result).toEqual(liveUsage);
			expect(state2.agent).toBeNull();

			const telemetry = await rpc2.request("t1", "telemetry.get", {});
			expect(telemetry.result?.context).toEqual(
				saved?.meta?.[CONTEXT_USAGE_SESSION_META_KEY],
			);
			expect(state2.agent).toBeNull();
		} finally {
			rpc2.restore();
		}
	});

	test("pipelined context.usage waits for pending session.open", async () => {
		const { sessions, store } = createMemorySessionStore({ loadDelayMs: 30 });
		const persisted = {
			provider: "anthropic",
			model: "claude-opus-5",
			limit_tokens: 200000,
			used_tokens: 12345,
			input_tokens: 12000,
			left_percent: 93.8,
			basis: "provider" as const,
			breakdown: [
				{ category: "system" as const, tokens: 100 },
				{ category: "tools" as const, tokens: 0 },
				{ category: "messages" as const, tokens: 1200 },
				{ category: "tool_results" as const, tokens: 0 },
				{ category: "images" as const, tokens: 0, count: 0 },
			],
		};
		sessions.set("sess-pipe", {
			schema_version: 1,
			session_id: "sess-pipe",
			updated_at: "2026-12-09T00:00:00.000Z",
			messages: [],
			meta: { [CONTEXT_USAGE_SESSION_META_KEY]: persisted },
		});

		const state = new RuntimeState();
		const rpc = harness(state, null, store);
		try {
			rpc.send("open-pipe", "session.open", { session_id: "sess-pipe" });
			rpc.send("usage-pipe", "context.usage", {});
			const [openResp, usageResp] = await Promise.all([
				rpc.waitForResponse("open-pipe"),
				rpc.waitForResponse("usage-pipe"),
			]);
			expect(openResp.result).toEqual({ session_id: "sess-pipe" });
			expect(usageResp.result).toEqual({
				...persisted,
				session_id: "sess-pipe",
			});
		} finally {
			rpc.restore();
		}
	});

	test("keeps persisted snapshot while resumed run awaits first provider response and preserves it on pre-response error", async () => {
		const { sessions, store } = createMemorySessionStore();
		const persisted = {
			provider: "anthropic",
			model: "claude-opus-5",
			limit_tokens: 200000,
			used_tokens: 410,
			input_tokens: 400,
			left_percent: 99.8,
			basis: "provider" as const,
			breakdown: [
				{ category: "system" as const, tokens: 10 },
				{ category: "tools" as const, tokens: 0 },
				{ category: "messages" as const, tokens: 50 },
				{ category: "tool_results" as const, tokens: 0 },
				{ category: "images" as const, tokens: 0, count: 0 },
			],
		};
		sessions.set("sess-resume", {
			schema_version: 1,
			session_id: "sess-resume",
			updated_at: "2026-12-09T00:00:00.000Z",
			messages: [{ role: "user", content: "earlier" }],
			meta: { [CONTEXT_USAGE_SESSION_META_KEY]: persisted },
		});

		const failingModel = new DeferredModel({
			failWith: new Error("upstream boom"),
		});
		const state1 = new RuntimeState();
		const rpc1 = harness(
			state1,
			() =>
				new Agent({
					llm: failingModel,
					tools: [],
					systemPrompt: "system prompt",
				}),
			store,
		);
		try {
			await rpc1.request("open-err", "session.open", {
				session_id: "sess-resume",
			});
			const started = await rpc1.request("run-err", "run.start", {
				input: { type: "text", text: "follow up" },
			});
			const runId = (started.result as RunStartResult).run_id;
			await failingModel.started;

			// Agent is built but has no provider usage yet; should not flicker to basis: "none".
			expect(state1.agent).not.toBeNull();
			const inFlight = await rpc1.request("u-inflight", "context.usage", {});
			expect(inFlight.result).toEqual({
				...persisted,
				session_id: "sess-resume",
			});

			failingModel.unblock();
			await rpc1.waitForRunEnd(runId);

			// Failed before provider response: persisted snapshot must remain intact.
			expect(
				sessions.get("sess-resume")?.meta?.[CONTEXT_USAGE_SESSION_META_KEY],
			).toEqual(persisted);
		} finally {
			rpc1.restore();
		}

		// Subsequent successful resumed run updates the persisted snapshot.
		const okModel = new DeferredModel();
		const state2 = new RuntimeState();
		const rpc2 = harness(
			state2,
			() =>
				new Agent({
					llm: okModel,
					tools: [],
					systemPrompt: "system prompt",
				}),
			store,
		);
		try {
			await rpc2.request("open-ok", "session.open", {
				session_id: "sess-resume",
			});
			const started = await rpc2.request("run-ok", "run.start", {
				input: { type: "text", text: "try again" },
			});
			const runId = (started.result as RunStartResult).run_id;
			await okModel.started;
			okModel.unblock();
			await rpc2.waitForRunEnd(runId);

			const updated = await rpc2.request("u-after", "context.usage", {});
			expect(updated.result).toMatchObject({
				used_tokens: 620,
				input_tokens: 600,
				basis: "provider",
				session_id: "sess-resume",
			});
			expect(
				sessions.get("sess-resume")?.meta?.[CONTEXT_USAGE_SESSION_META_KEY],
			).toMatchObject({
				used_tokens: 620,
				input_tokens: 600,
				basis: "provider",
			});
		} finally {
			rpc2.restore();
		}
	});

	test("preserves persisted snapshot after session-scope model.set clears state.agent", async () => {
		const { sessions, store } = createMemorySessionStore();
		const persisted = {
			provider: "anthropic",
			model: "claude-opus-5",
			limit_tokens: 200000,
			used_tokens: 410,
			input_tokens: 400,
			left_percent: 99.8,
			basis: "provider" as const,
			breakdown: [],
		};
		sessions.set("sess-model", {
			schema_version: 1,
			session_id: "sess-model",
			updated_at: "2026-12-09T00:00:00.000Z",
			messages: [],
			meta: { [CONTEXT_USAGE_SESSION_META_KEY]: persisted },
		});

		const state = new RuntimeState();
		state.setRuntimeEnvironment({
			environment: { preset: "embedded-no-local-tools" },
			adapters: {
				systemPromptProvider: { loadSystemPrompt: () => "test" },
				eventSink: { emit: () => {} },
				toolProviders: [],
				configProvider: {
					resolveModelConfig: async () => ({
						provider: "anthropic",
						name: "claude-opus-5",
					}),
				},
				credentialProvider: {
					resolveProvider: async () => "openai",
					resolveProviderAuth: async () => ({
						method: "api_key",
						api_key: "fixture",
					}),
				},
			},
		});
		const rpc = harness(state, null, store);
		try {
			await rpc.request("open-m", "session.open", { session_id: "sess-model" });
			const setResp = await rpc.request("set-m", "model.set", {
				provider: "openai",
				name: "gpt-6.1-sol",
				scope: "session",
			});
			expect(setResp.error).toBeUndefined();
			expect(state.agent).toBeNull();

			const usage = await rpc.request("u-m", "context.usage", {});
			expect(usage.result).toEqual({
				...persisted,
				session_id: "sess-model",
			});
			expect(
				sessions.get("sess-model")?.meta?.[CONTEXT_USAGE_SESSION_META_KEY],
			).toEqual(persisted);
		} finally {
			rpc.restore();
		}
	});

	test("falls back to basis: none for legacy or malformed session metadata", async () => {
		const { sessions, store } = createMemorySessionStore();
		sessions.set("sess-legacy", {
			schema_version: 1,
			session_id: "sess-legacy",
			updated_at: "2026-12-09T00:00:00.000Z",
			messages: [],
		});
		sessions.set("sess-corrupt", {
			schema_version: 1,
			session_id: "sess-corrupt",
			updated_at: "2026-12-09T00:00:00.000Z",
			messages: [],
			meta: {
				[CONTEXT_USAGE_SESSION_META_KEY]: {
					provider: "anthropic",
					used_tokens: "not-a-number",
				},
			},
		});

		const state = new RuntimeState();
		state.currentModelProvider = "anthropic";
		state.currentModelName = "claude-opus-5";
		const rpc = harness(state, null, store);
		try {
			await rpc.request("open-legacy", "session.open", {
				session_id: "sess-legacy",
			});
			const legacyUsage = await rpc.request("u-legacy", "context.usage", {});
			expect(legacyUsage.result).toEqual({
				provider: "anthropic",
				model: "claude-opus-5",
				limit_tokens: null,
				used_tokens: null,
				input_tokens: null,
				left_percent: null,
				basis: "none",
				breakdown: [],
				session_id: "sess-legacy",
			});

			await rpc.request("open-corrupt", "session.open", {
				session_id: "sess-corrupt",
			});
			const corruptUsage = await rpc.request("u-corrupt", "context.usage", {});
			expect(corruptUsage.result).toEqual({
				provider: "anthropic",
				model: "claude-opus-5",
				limit_tokens: null,
				used_tokens: null,
				input_tokens: null,
				left_percent: null,
				basis: "none",
				breakdown: [],
				session_id: "sess-corrupt",
			});
		} finally {
			rpc.restore();
		}
	});

	test("persists session history even when agent.getContextUsage throws", async () => {
		const { sessions, store } = createMemorySessionStore();
		const state = new RuntimeState();
		const agent = new Agent({
			llm: new TwoStepModel(),
			tools: [],
			systemPrompt: "system prompt",
		});
		agent.getContextUsage = () => {
			throw new Error("Invalid model image-token estimate");
		};
		const rpc = harness(state, agent, store);
		try {
			const started = await rpc.request("run-throw", "run.start", {
				input: { type: "text", text: "save me anyway" },
			});
			const runId = (started.result as RunStartResult).run_id;
			await rpc.waitForRunEnd(runId);

			const sessionId = state.sessionId ?? "";
			const saved = sessions.get(sessionId);
			expect(saved).toBeDefined();
			expect(saved?.messages.length).toBeGreaterThan(0);
			expect(saved?.meta?.[CONTEXT_USAGE_SESSION_META_KEY]).toBeUndefined();
		} finally {
			rpc.restore();
		}
	});

	test("direct run.start session switch drops cached agent so prior session usage does not leak", async () => {
		const { sessions, store } = createMemorySessionStore();
		sessions.set("sess-b", {
			schema_version: 1,
			session_id: "sess-b",
			updated_at: "2026-12-09T00:00:00.000Z",
			messages: [{ role: "user", content: "session b earlier" }],
		});

		const failingB = new DeferredModel({ failWith: new Error("b failed") });
		let builtCount = 0;
		const state = new RuntimeState();
		const rpc = harness(
			state,
			() => {
				builtCount += 1;
				return new Agent({
					llm: builtCount === 1 ? new TwoStepModel() : failingB,
					tools: [],
					systemPrompt: "system prompt",
				});
			},
			store,
		);
		try {
			// Run session A to populate cached agent with 410 provider tokens.
			const runA = await rpc.request("run-a", "run.start", {
				input: { type: "text", text: "hello a" },
			});
			await rpc.waitForRunEnd((runA.result as RunStartResult).run_id);
			expect(state.agent).not.toBeNull();

			// Switch directly to legacy session B without calling session.open.
			const runB = await rpc.request("run-b", "run.start", {
				session_id: "sess-b",
				input: { type: "text", text: "hello b" },
			});
			const runBId = (runB.result as RunStartResult).run_id;
			await failingB.started;
			expect(builtCount).toBe(2);

			const inFlightB = await rpc.request("u-b", "context.usage", {});
			expect(inFlightB.result).toMatchObject({
				session_id: "sess-b",
				basis: "none",
				used_tokens: null,
			});

			failingB.unblock();
			await rpc.waitForRunEnd(runBId);
			expect(
				sessions.get("sess-b")?.meta?.[CONTEXT_USAGE_SESSION_META_KEY],
			).toBeUndefined();
		} finally {
			rpc.restore();
		}
	});
});
