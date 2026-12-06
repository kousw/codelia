import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Agent } from "../src/agent/agent";
import type { BaseChatModel } from "../src/llm/base";
import { defineTool } from "../src/tools/define";
import { HARD_MAX_PARALLEL_TOOLS } from "../src/tools/scheduling";
import type { AgentEvent } from "../src/types/events";
import type { BaseMessage } from "../src/types/llm";
import type { ChatInvokeCompletion } from "../src/types/llm/invoke";
import type { ToolCall } from "../src/types/llm/tools";
import type { AgentSession, SessionRecord } from "../src/types/session-store";

class ScriptedChatModel implements BaseChatModel {
	readonly provider = "openai" as const;
	readonly model = "mock";
	private readonly script: ChatInvokeCompletion[];

	constructor(script: ChatInvokeCompletion[]) {
		this.script = [...script];
	}

	async ainvoke(): Promise<ChatInvokeCompletion> {
		const next = this.script.shift();
		if (!next) throw new Error("ScriptedChatModel: no response left");
		return next;
	}
}

type Deferred<T = void> = {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
};

const createDeferred = <T = void>(): Deferred<T> => {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

const tc = (
	id: string,
	name: string,
	args: Record<string, unknown>,
): ToolCall => ({
	id,
	type: "function",
	function: { name, arguments: JSON.stringify(args) },
});

const assistantToolCalls = (toolCalls: ToolCall[]): ChatInvokeCompletion => ({
	messages: [{ role: "assistant", content: null, tool_calls: toolCalls }],
});

const assistantFinal = (content: string): ChatInvokeCompletion => ({
	messages: [{ role: "assistant", content }],
});

describe("Agent parallel tool execution", () => {
	test("defaults to strictly serial execution when toolScheduling is omitted", async () => {
		let active = 0;
		let maxActive = 0;
		const order: string[] = [];

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				active += 1;
				maxActive = Math.max(maxActive, active);
				order.push(`start:${id}`);
				await Promise.resolve();
				await Promise.resolve();
				order.push(`end:${id}`);
				active -= 1;
				return `ok:${id}`;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
			assistantFinal("done"),
		]);

		const agent = new Agent({ llm, tools: [readTool] });
		expect(await agent.run("go")).toBe("done");
		expect(maxActive).toBe(1);
		expect(order).toEqual(["start:1", "end:1", "start:2", "end:2"]);
	});

	test("runs consecutive shared calls in parallel and releases events, history, archive, and session output in original order", async () => {
		const started1 = createDeferred();
		const started2 = createDeferred();
		const gate1 = createDeferred();
		const gate2 = createDeferred();

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				if (id === "1") {
					started1.resolve();
					await gate1.promise;
				} else {
					started2.resolve();
					await gate2.promise;
				}
				return `result:${id}`;
			},
		});

		const records: SessionRecord[] = [];
		const originals: BaseMessage[] = [];
		const session: AgentSession = {
			run_id: "run-1",
			session_id: "sess-1",
			append: (record) => records.push(record),
			recordMessages: async (messages) => {
				originals.push(...messages);
			},
		};

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
			assistantFinal("all done"),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: {
				classify: () => "shared",
				maxParallel: 4,
			},
		});

		const events: AgentEvent[] = [];
		const streamPromise = (async () => {
			for await (const event of agent.runStream("go", { session })) {
				events.push(event);
			}
		})();

		// Both calls must start concurrently before either finishes.
		await Promise.all([started1.promise, started2.promise]);
		// Finish call 2 BEFORE call 1.
		gate2.resolve();
		await Promise.resolve();
		gate1.resolve();
		await streamPromise;

		const lifecycle = events
			.filter((e) =>
				["step_start", "tool_call", "tool_result", "step_complete"].includes(
					e.type,
				),
			)
			.map((e) => {
				if (e.type === "step_start")
					return `start:${e.step_id}:${e.step_number}`;
				if (e.type === "tool_call") return `call:${e.tool_call_id}`;
				if (e.type === "tool_result")
					return `result:${e.tool_call_id}:${e.result}`;
				if (e.type === "step_complete") return `complete:${e.step_id}`;
				return e.type;
			});

		expect(lifecycle).toEqual([
			"start:c1:1",
			"call:c1",
			"result:c1:result:1",
			"complete:c1",
			"start:c2:2",
			"call:c2",
			"result:c2:result:2",
			"complete:c2",
		]);

		const toolMessages = agent
			.getHistoryMessages()
			.filter((m) => m.role === "tool")
			.map((m) => m.tool_call_id);
		expect(toolMessages).toEqual(["c1", "c2"]);

		const originalToolIds = originals
			.filter((m) => m.role === "tool")
			.map((m) => m.tool_call_id);
		expect(originalToolIds).toEqual(["c1", "c2"]);

		const outputRecordIds = records
			.filter((r) => r.type === "tool.output")
			.map((r) => r.tool_call_id);
		expect(outputRecordIds).toEqual(["c1", "c2"]);
	});

	test("partitions segments around exclusive barriers and defers classification until prior exclusive completes", async () => {
		const timeline: string[] = [];
		const classifiedCalls: string[] = [];
		let mutated = false;

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				timeline.push(`read:${id}:mutated=${String(mutated)}`);
				return `r:${id}:${String(mutated)}`;
			},
		});

		const editTool = defineTool({
			name: "edit",
			description: "edit",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				timeline.push(`edit:${id}:start`);
				await Promise.resolve();
				mutated = true;
				timeline.push(`edit:${id}:end`);
				return `e:${id}`;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
				tc("c3", "edit", { id: "3" }),
				tc("c4", "read", { id: "4" }),
				tc("c5", "read", { id: "5" }),
			]),
			assistantFinal("ok"),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool, editTool],
			toolScheduling: {
				classify: (call) => {
					classifiedCalls.push(`${call.id}:mutated=${String(mutated)}`);
					return call.function.name === "read" ? "shared" : "exclusive";
				},
			},
		});

		expect(await agent.run("go")).toBe("ok");

		// c1, c2, c3 classified once before edit runs; c3 is NOT re-classified;
		// c4, c5 are classified only AFTER edit finishes.
		expect(classifiedCalls).toEqual([
			"c1:mutated=false",
			"c2:mutated=false",
			"c3:mutated=false",
			"c4:mutated=true",
			"c5:mutated=true",
		]);
		expect(timeline.indexOf("edit:3:start")).toBeGreaterThan(
			timeline.indexOf("read:1:mutated=false"),
		);
		expect(timeline.indexOf("edit:3:start")).toBeGreaterThan(
			timeline.indexOf("read:2:mutated=false"),
		);
		expect(timeline.indexOf("read:4:mutated=true")).toBeGreaterThan(
			timeline.indexOf("edit:3:end"),
		);
		expect(timeline.indexOf("read:5:mutated=true")).toBeGreaterThan(
			timeline.indexOf("edit:3:end"),
		);
	});

	test("enforces maxParallel overall cap and HARD_MAX_PARALLEL_TOOLS ceiling", async () => {
		let active = 0;
		let peak = 0;
		const gates = new Map<string, Deferred>();
		const started: string[] = [];
		const initialBatchStarted = createDeferred();

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				active += 1;
				peak = Math.max(peak, active);
				started.push(id);
				const gate = createDeferred();
				gates.set(id, gate);
				if (started.length === HARD_MAX_PARALLEL_TOOLS) {
					initialBatchStarted.resolve();
				}
				await gate.promise;
				active -= 1;
				return id;
			},
		});

		const calls = Array.from({ length: 10 }, (_, idx) =>
			tc(`c${idx}`, "read", { id: String(idx) }),
		);

		// Request 99 -> must clamp to HARD_MAX_PARALLEL_TOOLS (8).
		const llm = new ScriptedChatModel([
			assistantToolCalls(calls),
			assistantFinal("done"),
		]);
		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: {
				classify: () => "shared",
				maxParallel: 99,
			},
		});

		const runPromise = agent.run("go");
		await initialBatchStarted.promise;
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(peak).toBe(HARD_MAX_PARALLEL_TOOLS);
		expect(started.length).toBe(HARD_MAX_PARALLEL_TOOLS);

		// Release all as slots open up.
		while (started.length < calls.length || gates.size > 0) {
			for (const [id, gate] of [...gates.entries()]) {
				gate.resolve();
				gates.delete(id);
			}
			await new Promise((resolve) => setTimeout(resolve, 1));
		}

		expect(await runPromise).toBe("done");
		expect(peak).toBe(HARD_MAX_PARALLEL_TOOLS);
	});

	test("enforces subgroup concurrency cap without blocking other shared tools", async () => {
		let shellActive = 0;
		let shellPeak = 0;
		let totalPeak = 0;
		let totalActive = 0;
		const gates = new Map<string, Deferred>();
		const started: string[] = [];
		const fourStarted = createDeferred();
		const thirdShellStarted = createDeferred();

		const makeTool = (name: string) =>
			defineTool({
				name,
				description: name,
				input: z.object({ id: z.string() }),
				execute: async ({ id }) => {
					totalActive += 1;
					totalPeak = Math.max(totalPeak, totalActive);
					if (name === "shell") {
						shellActive += 1;
						shellPeak = Math.max(shellPeak, shellActive);
					}
					const key = `${name}:${id}`;
					started.push(key);
					const gate = createDeferred();
					gates.set(key, gate);
					if (started.length === 4) fourStarted.resolve();
					if (key === "shell:3") thirdShellStarted.resolve();
					await gate.promise;
					if (name === "shell") shellActive -= 1;
					totalActive -= 1;
					return key;
				},
			});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("s1", "shell", { id: "1" }),
				tc("s2", "shell", { id: "2" }),
				tc("s3", "shell", { id: "3" }),
				tc("r1", "read", { id: "1" }),
				tc("r2", "read", { id: "2" }),
			]),
			assistantFinal("ok"),
		]);

		const agent = new Agent({
			llm,
			tools: [makeTool("shell"), makeTool("read")],
			toolScheduling: {
				maxParallel: 4,
				classify: (call) =>
					call.function.name === "shell"
						? { mode: "shared", group: "shell", maxParallel: 2 }
						: "shared",
			},
		});

		const runPromise = agent.run("go");
		await fourStarted.promise;
		await new Promise((resolve) => setTimeout(resolve, 10));

		// 2 shells + 2 reads should run concurrently while shell:3 waits for a shell slot.
		expect(shellPeak).toBe(2);
		expect(totalPeak).toBe(4);
		expect(started).toEqual(["shell:1", "shell:2", "read:1", "read:2"]);

		gates.get("shell:1")?.resolve();
		await thirdShellStarted.promise;
		expect(started).toContain("shell:3");
		expect(shellPeak).toBe(2);

		for (const gate of gates.values()) gate.resolve();
		expect(await runPromise).toBe("ok");
	});

	test("falls back fail-closed to exclusive when classifier throws or returns invalid values", async () => {
		let active = 0;
		let peak = 0;
		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				active += 1;
				peak = Math.max(peak, active);
				await Promise.resolve();
				active -= 1;
				return id;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
			assistantFinal("done"),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: {
				classify: (call) => {
					if (call.id === "c1") throw new Error("boom");
					return { mode: "shared", group: "shell", maxParallel: 0 };
				},
			},
		});

		expect(await agent.run("go")).toBe("done");
		expect(peak).toBe(1);
	});

	test("records actual execution duration_ms rather than release wait time", async () => {
		let now = 1000;
		const gate1 = createDeferred();
		const gate2 = createDeferred();
		const started1 = createDeferred();
		const started2 = createDeferred();

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				if (id === "1") {
					started1.resolve();
					await gate1.promise;
				} else {
					started2.resolve();
					await gate2.promise;
				}
				return id;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
			assistantFinal("done"),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			services: { monotonicNowMs: () => now },
			toolScheduling: { classify: () => "shared" },
		});

		const events: AgentEvent[] = [];
		const streamPromise = (async () => {
			for await (const event of agent.runStream("go")) {
				events.push(event);
			}
		})();

		await Promise.all([started1.promise, started2.promise]);
		// c2 finishes at t=1025 (25ms), c1 finishes later at t=1200 (200ms).
		now = 1025;
		gate2.resolve();
		await new Promise((resolve) => setTimeout(resolve, 10));
		now = 1200;
		gate1.resolve();
		await streamPromise;

		const completions = events.filter((e) => e.type === "step_complete");
		expect(completions).toHaveLength(2);
		expect(completions[0]?.step_id).toBe("c1");
		expect(completions[0]?.duration_ms).toBe(200);
		expect(completions[1]?.step_id).toBe("c2");
		expect(completions[1]?.duration_ms).toBe(25);
	});

	test("does not cancel siblings on ordinary tool error", async () => {
		const started1 = createDeferred();
		const started2 = createDeferred();
		const gate2 = createDeferred();
		let siblingAborted = false;

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }, ctx) => {
				if (id === "1") {
					started1.resolve();
					throw new Error("missing file");
				}
				ctx.signal?.addEventListener("abort", () => {
					siblingAborted = true;
				});
				started2.resolve();
				await gate2.promise;
				return "ok-2";
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
			assistantFinal("recovered"),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: { classify: () => "shared" },
		});

		const events: AgentEvent[] = [];
		const streamPromise = (async () => {
			for await (const event of agent.runStream("go")) {
				events.push(event);
			}
		})();

		await Promise.all([started1.promise, started2.promise]);
		gate2.resolve();
		await streamPromise;

		expect(siblingAborted).toBe(false);
		const results = events.filter((e) => e.type === "tool_result");
		expect(results.map((r) => [r.tool_call_id, Boolean(r.is_error)])).toEqual([
			["c1", true],
			["c2", false],
		]);
	});

	test("aborts and drains siblings before yielding final on deny_stop", async () => {
		const siblingStarted = createDeferred();
		let siblingAborted = false;
		let siblingDrained = false;

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }, ctx) => {
				if (id === "2") {
					siblingStarted.resolve();
					await new Promise<void>((resolve) => {
						ctx.signal?.addEventListener(
							"abort",
							() => {
								siblingAborted = true;
								setTimeout(() => {
									siblingDrained = true;
									resolve();
								}, 10);
							},
							{ once: true },
						);
					});
				}
				return `ok:${id}`;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			canExecuteTool: async (call) => {
				if (call.id === "c1") {
					await siblingStarted.promise;
					return { decision: "deny", reason: "user denied", stop_turn: true };
				}
				return { decision: "allow" };
			},
			toolScheduling: { classify: () => "shared" },
		});

		const events: AgentEvent[] = [];
		let drainedAtFinal = false;
		for await (const event of agent.runStream("go")) {
			events.push(event);
			if (event.type === "final") {
				drainedAtFinal = siblingDrained;
			}
		}

		expect(siblingAborted).toBe(true);
		expect(drainedAtFinal).toBe(true);
		const recordedToolIds = agent
			.getHistoryMessages()
			.filter((m) => m.role === "tool")
			.map((m) => m.tool_call_id);
		expect(recordedToolIds).toEqual(["c1"]);
	});

	test("aborts queued items without starting them when parent signal aborts", async () => {
		const controller = new AbortController();
		const started: string[] = [];
		const startedFirstTwo = [createDeferred(), createDeferred()];

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }, ctx) => {
				started.push(id);
				const idx = Number(id) - 1;
				if (idx < 2) startedFirstTwo[idx].resolve();
				await new Promise<void>((_, reject) => {
					const onAbort = () => {
						const err = new Error("Operation aborted");
						err.name = "AbortError";
						reject(err);
					};
					if (ctx.signal?.aborted) onAbort();
					else ctx.signal?.addEventListener("abort", onAbort, { once: true });
				});
				return id;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
				tc("c3", "read", { id: "3" }),
			]),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: { classify: () => "shared", maxParallel: 2 },
		});

		const consume = (async () => {
			for await (const _event of agent.runStream("go", {
				signal: controller.signal,
			})) {
				// consume
			}
		})();

		await Promise.all(startedFirstTwo.map((d) => d.promise));
		controller.abort();

		await expect(consume).rejects.toThrow("Operation aborted");
		expect(started).toEqual(["1", "2"]);
	});

	test("aborts and drains running siblings when consumer breaks out of runStream (generator.return)", async () => {
		const siblingStarted = createDeferred();
		let siblingAborted = false;
		let siblingFinished = false;

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }, ctx) => {
				if (id === "2") {
					siblingStarted.resolve();
					await new Promise<void>((resolve) => {
						ctx.signal?.addEventListener(
							"abort",
							() => {
								siblingAborted = true;
								setTimeout(() => {
									siblingFinished = true;
									resolve();
								}, 10);
							},
							{ once: true },
						);
					});
					return "aborted-2";
				}
				await siblingStarted.promise;
				return "ok-1";
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: { classify: () => "shared" },
		});

		for await (const event of agent.runStream("go")) {
			if (event.type === "tool_call" && event.tool_call_id === "c1") {
				await siblingStarted.promise;
				break;
			}
		}

		expect(siblingAborted).toBe(true);
		expect(siblingFinished).toBe(true);
	});

	test("rethrows fatal ConversationPersistenceError and drains siblings", async () => {
		const siblingStarted = createDeferred();
		let siblingDrained = false;

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }, ctx) => {
				if (id === "2") {
					siblingStarted.resolve();
					await new Promise<void>((resolve) => {
						ctx.signal?.addEventListener(
							"abort",
							() => {
								setTimeout(() => {
									siblingDrained = true;
									resolve();
								}, 10);
							},
							{ once: true },
						);
					});
					return "2";
				}
				await siblingStarted.promise;
				return "1";
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
		]);

		let toolRecordAttempts = 0;
		const session: AgentSession = {
			run_id: "run-1",
			session_id: "sess-1",
			append: () => {},
			recordMessages: async (messages) => {
				if (messages.some((m) => m.role === "tool")) {
					toolRecordAttempts += 1;
					throw new Error("disk full");
				}
			},
		};

		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: { classify: () => "shared" },
		});

		await expect(agent.run("go", { session })).rejects.toThrow(
			"Could not persist original conversation messages",
		);
		expect(toolRecordAttempts).toBe(1);
		expect(siblingDrained).toBe(true);
	});

	test("prevents queued later siblings from starting after deny_stop settles", async () => {
		const started: string[] = [];
		const gate2 = createDeferred();
		const started2 = createDeferred();

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }, ctx) => {
				started.push(id);
				if (id === "2") {
					started2.resolve();
					await new Promise<void>((resolve) => {
						ctx.signal?.addEventListener("abort", () => resolve(), {
							once: true,
						});
						void gate2.promise.then(resolve);
					});
				}
				return `ok:${id}`;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
				tc("c3", "read", { id: "3" }),
			]),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			canExecuteTool: async (call) => {
				if (call.id === "c1") {
					await started2.promise;
					return { decision: "deny", reason: "stop now", stop_turn: true };
				}
				return { decision: "allow" };
			},
			toolScheduling: { classify: () => "shared", maxParallel: 2 },
		});

		await agent.run("go");
		expect(started).toEqual(["2"]);
	});

	test("does not reclassify a boundary call that threw on initial classification", async () => {
		let c2Classifications = 0;
		let active = 0;
		let c2c3Parallel = false;

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				active += 1;
				if ((id === "2" || id === "3") && active > 1) {
					c2c3Parallel = true;
				}
				await new Promise((resolve) => setTimeout(resolve, 10));
				active -= 1;
				return id;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
				tc("c3", "read", { id: "3" }),
			]),
			assistantFinal("done"),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: {
				classify: async (call) => {
					if (call.id === "c2") {
						c2Classifications += 1;
						if (c2Classifications === 1) throw new Error("transient error");
					}
					return "shared" as const;
				},
			},
		});

		expect(await agent.run("go")).toBe("done");
		expect(c2Classifications).toBe(1);
		expect(c2c3Parallel).toBe(false);
	});

	test("records all already-started calls in order on parent abort even when an earlier slot was skipped, and always throws AbortError", async () => {
		const controller = new AbortController();
		const startedA = createDeferred();
		const startedC = createDeferred();
		const started: string[] = [];

		const makeTool = (name: string) =>
			defineTool({
				name,
				description: name,
				input: z.object({ id: z.string() }),
				execute: async ({ id }, ctx) => {
					started.push(id);
					if (id === "a") startedA.resolve();
					if (id === "c") startedC.resolve();
					await new Promise<void>((resolve) => {
						if (ctx.signal?.aborted) resolve();
						else
							ctx.signal?.addEventListener("abort", () => resolve(), {
								once: true,
							});
					});
					return `finished:${id}`;
				},
			});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("a", "shell", { id: "a" }),
				tc("b", "shell", { id: "b" }),
				tc("c", "read", { id: "c" }),
			]),
		]);

		const agent = new Agent({
			llm,
			tools: [makeTool("shell"), makeTool("read")],
			toolScheduling: {
				maxParallel: 2,
				classify: (call) =>
					call.function.name === "shell"
						? { mode: "shared", group: "shell", maxParallel: 1 }
						: "shared",
			},
		});

		const runPromise = agent.run("go", { signal: controller.signal });
		await Promise.all([startedA.promise, startedC.promise]);
		controller.abort(new Error("user cancelled"));

		await expect(runPromise).rejects.toThrow("Operation aborted");
		expect(started).toEqual(["a", "c"]);
		const recordedToolIds = agent
			.getHistoryMessages()
			.filter((m) => m.role === "tool")
			.map((m) => m.tool_call_id);
		expect(recordedToolIds).toEqual(["a", "c"]);
	});

	test("throws AbortError after parent abort even when all parallel slots were already running", async () => {
		const controller = new AbortController();
		const started1 = createDeferred();
		const started2 = createDeferred();
		const reasons: unknown[] = [];

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }, ctx) => {
				if (id === "1") started1.resolve();
				if (id === "2") started2.resolve();
				await new Promise<void>((resolve) => {
					ctx.signal?.addEventListener(
						"abort",
						() => {
							reasons.push(ctx.signal?.reason);
							resolve();
						},
						{ once: true },
					);
				});
				return `done:${id}`;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
			assistantFinal("should not reach"),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			toolScheduling: { classify: () => "shared", maxParallel: 4 },
		});

		const abortReason = new Error("stop run");
		const runPromise = agent.run("go", { signal: controller.signal });
		await Promise.all([started1.promise, started2.promise]);
		controller.abort(abortReason);

		await expect(runPromise).rejects.toThrow("Operation aborted");
		expect(reasons).toEqual([abortReason, abortReason]);
	});

	test("uses minimum subgroup cap across same group and treats groupless maxParallel as exclusive", async () => {
		let active = 0;
		let peak = 0;

		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				active += 1;
				peak = Math.max(peak, active);
				await new Promise((resolve) => setTimeout(resolve, 10));
				active -= 1;
				return id;
			},
		});

		// Same group with mixed caps (1 and 2) -> effective cap must be 1.
		const llmMixed = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
			assistantFinal("ok"),
		]);
		const agentMixed = new Agent({
			llm: llmMixed,
			tools: [readTool],
			toolScheduling: {
				maxParallel: 4,
				classify: (call) => ({
					mode: "shared",
					group: call.id === "c1" ? "shell" : " shell ",
					maxParallel: call.id === "c1" ? 1 : 2,
				}),
			},
		});
		expect(await agentMixed.run("go")).toBe("ok");
		expect(peak).toBe(1);

		// Groupless maxParallel object must fail-closed to exclusive.
		peak = 0;
		const llmGroupless = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
			assistantFinal("ok"),
		]);
		const agentGroupless = new Agent({
			llm: llmGroupless,
			tools: [readTool],
			toolScheduling: {
				maxParallel: 4,
				classify: () => ({ mode: "shared", maxParallel: 2 }) as never,
			},
		});
		expect(await agentGroupless.run("go")).toBe("ok");
		expect(peak).toBe(1);
	});

	test("still terminates turn on deny_stop even if non-fatal commit processing fails", async () => {
		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => `ok:${id}`,
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
			assistantFinal("should not run second turn"),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			canExecuteTool: async (call) =>
				call.id === "c1"
					? { decision: "deny", reason: "nope", stop_turn: true }
					: { decision: "allow" },
			toolScheduling: { classify: () => "shared", maxParallel: 2 },
		});

		// Force processToolMessage to throw a non-fatal error once.
		const origProcess = (
			agent as unknown as {
				processToolMessage: (m: unknown) => Promise<unknown>;
			}
		).processToolMessage.bind(agent);
		let failedOnce = false;
		(
			agent as unknown as {
				processToolMessage: (m: unknown) => Promise<unknown>;
			}
		).processToolMessage = async (message) => {
			if (!failedOnce) {
				failedOnce = true;
				throw new Error("transient cache failure");
			}
			return origProcess(message);
		};

		const events: AgentEvent[] = [];
		for await (const event of agent.runStream("go")) {
			events.push(event);
		}

		expect(events.some((e) => e.type === "final")).toBe(true);
		const results = events.filter((e) => e.type === "tool_result");
		expect(results.map((r) => r.tool_call_id)).toEqual(["c1"]);
	});

	test("stays serial when maxParallel is <= 1 or NaN, and treats unknown tools as exclusive barriers", async () => {
		let active = 0;
		let peak = 0;
		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: async ({ id }) => {
				active += 1;
				peak = Math.max(peak, active);
				await new Promise((resolve) => setTimeout(resolve, 10));
				active -= 1;
				return id;
			},
		});

		for (const maxParallel of [0, 1, Number.NaN]) {
			peak = 0;
			const llm = new ScriptedChatModel([
				assistantToolCalls([
					tc("c1", "read", { id: "1" }),
					tc("c2", "read", { id: "2" }),
				]),
				assistantFinal("ok"),
			]);
			const agent = new Agent({
				llm,
				tools: [readTool],
				toolScheduling: { classify: () => "shared", maxParallel },
			});
			expect(await agent.run("go")).toBe("ok");
			expect(peak).toBe(1);
		}

		// Unknown tool in the middle acts as an exclusive barrier.
		const events: AgentEvent[] = [];
		const llmUnknown = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "missing_tool", {}),
				tc("c3", "read", { id: "3" }),
			]),
			assistantFinal("ok"),
		]);
		const agentUnknown = new Agent({
			llm: llmUnknown,
			tools: [readTool],
			toolScheduling: { classify: () => "shared", maxParallel: 4 },
		});
		for await (const event of agentUnknown.runStream("go")) {
			events.push(event);
		}
		expect(
			events
				.filter((e) => e.type === "tool_result")
				.map((e) => [e.tool_call_id, Boolean(e.is_error)]),
		).toEqual([
			["c1", false],
			["c2", true],
			["c3", false],
		]);
	});

	test("single shared/exclusive deny_stop still halts turn when result processing fails transiently", async () => {
		const executed: string[] = [];
		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: ({ id }) => {
				executed.push(`read:${id}`);
				return "x".repeat(500);
			},
		});
		const writeTool = defineTool({
			name: "write",
			description: "write",
			input: z.object({ id: z.string() }),
			execute: ({ id }) => {
				executed.push(`write:${id}`);
				return `wrote:${id}`;
			},
		});

		let saveAttempts = 0;
		const flakyCacheStore = {
			save: async () => {
				saveAttempts += 1;
				if (saveAttempts === 1) {
					throw new Error("transient cache write failure");
				}
				return { id: "ref-1", byte_size: 10, line_count: 1 };
			},
		};

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "write", { id: "2" }),
			]),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool, writeTool],
			services: {
				toolOutputCacheStore: flakyCacheStore,
			},
			toolOutputCache: {
				maxMessageBytes: 10,
			},
			canExecuteTool: (call) =>
				call.id === "c1"
					? {
							decision: "deny",
							reason: "stopped by user",
							stop_turn: true,
						}
					: { decision: "allow" },
			toolScheduling: {
				maxParallel: 4,
				classify: (call) =>
					call.function.name === "read" ? "shared" : "exclusive",
			},
		});

		const events: AgentEvent[] = [];
		for await (const event of agent.runStream("go")) {
			events.push(event);
		}

		// Trailing `write` MUST NOT execute after `c1` returned `stop_turn: true`,
		// even though `c1` went through the single-item execution path and its
		// first result-commit attempt threw!
		expect(saveAttempts).toBeGreaterThanOrEqual(1);
		expect(executed).toEqual([]);
		const finals = events.filter((e) => e.type === "final");
		expect(finals).toHaveLength(1);
		expect(finals[0]?.content).toContain("Permission request was denied");
	});

	test("parent abort takes precedence over done/deny_stop final emission in parallel batch", async () => {
		const controller = new AbortController();
		const executed: string[] = [];
		const readTool = defineTool({
			name: "read",
			description: "read",
			input: z.object({ id: z.string() }),
			execute: ({ id }) => {
				executed.push(id);
				return `ok:${id}`;
			},
		});

		const llm = new ScriptedChatModel([
			assistantToolCalls([
				tc("c1", "read", { id: "1" }),
				tc("c2", "read", { id: "2" }),
			]),
		]);

		const agent = new Agent({
			llm,
			tools: [readTool],
			canExecuteTool: (call) =>
				call.id === "c1"
					? {
							decision: "deny",
							reason: "stop",
							stop_turn: true,
							final_message: "Should not emit final when aborted",
						}
					: { decision: "allow" },
			toolScheduling: { maxParallel: 2, classify: () => "shared" },
		});

		const events: AgentEvent[] = [];
		const run = (async () => {
			for await (const event of agent.runStream("go", {
				signal: controller.signal,
			})) {
				events.push(event);
				if (event.type === "tool_call" && event.tool_call_id === "c1") {
					controller.abort(new Error("parent aborted"));
				}
			}
		})();

		await expect(run).rejects.toThrow("Operation aborted");
		expect(events.filter((e) => e.type === "final")).toHaveLength(0);
	});
});
