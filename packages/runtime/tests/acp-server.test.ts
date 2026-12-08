import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type {
	RpcNotification,
	RpcRequest,
	RpcResponse,
} from "@codelia/protocol";
import {
	createAcpServer,
	type RuntimeBridge,
	type RuntimeBridgeConnectOptions,
	type RuntimeClientMessageHandler,
} from "../src/acp";

type FakeRuntimeController = {
	options: RuntimeBridgeConnectOptions;
	handler: RuntimeClientMessageHandler | null;
	closed: boolean;
	requests: Array<{ method: string; params: unknown }>;
	uiReplies: RpcResponse[];
	emitNotification: (notification: RpcNotification) => void;
	emitServerRequest: (request: RpcRequest) => void;
};

const createAcpHarness = (
	onRequest: (
		ctrl: FakeRuntimeController,
		method: string,
		params: unknown,
	) => Promise<unknown> | unknown,
) => {
	const clientToServer = new PassThrough();
	const serverToClient = new PassThrough();
	const controllers: FakeRuntimeController[] = [];
	const received: Array<Record<string, unknown>> = [];
	let buffer = "";

	serverToClient.setEncoding("utf8");
	serverToClient.on("data", (chunk: string) => {
		buffer += chunk;
		let nl = buffer.indexOf("\n");
		while (nl >= 0) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (line) received.push(JSON.parse(line) as Record<string, unknown>);
			nl = buffer.indexOf("\n");
		}
	});

	const server = createAcpServer({
		input: clientToServer,
		output: serverToClient,
		registerSignalHandlers: false,
		connectRuntime: async (options): Promise<RuntimeBridge> => {
			const ctrl: FakeRuntimeController = {
				options,
				handler: null,
				closed: false,
				requests: [],
				uiReplies: [],
				emitNotification: (notification) => {
					ctrl.handler?.onNotification(notification);
				},
				emitServerRequest: (request) => {
					ctrl.handler?.onServerRequest(request);
				},
			};
			controllers.push(ctrl);
			return {
				request: async <T = unknown>(method: string, params?: unknown) => {
					ctrl.requests.push({ method, params });
					return (await onRequest(ctrl, method, params)) as T;
				},
				notify: () => {},
				reply: (response: RpcResponse) => {
					ctrl.uiReplies.push(response);
				},
				close: () => {
					ctrl.closed = true;
				},
				setHandler: (handler) => {
					ctrl.handler = handler;
				},
			};
		},
	});

	const send = (message: Record<string, unknown>) => {
		clientToServer.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	};

	const waitFor = async (
		predicate: (msg: Record<string, unknown>) => boolean,
		timeoutMs = 2_000,
	): Promise<Record<string, unknown>> => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const found = received.find(predicate);
			if (found) return found;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error(
			`Timed out waiting for ACP message; received=${JSON.stringify(received)}`,
		);
	};

	return {
		server,
		clientToServer,
		controllers,
		received,
		send,
		waitFor,
	};
};

describe("ACP server pseudo-client integration", () => {
	test("handles initialize, session/new, prompt streaming, permissions, mode/model set, and EOF shutdown", async () => {
		const workspace = await mkdtemp(path.join(tmpdir(), "codelia-acp-test-"));
		try {
			const harness = createAcpHarness(async (ctrl, method, params) => {
				switch (method) {
					case "initialize":
						return {
							protocol_version: "0",
							server: { name: "codelia-runtime", version: "0.1.0" },
							model_providers: ["openai", "anthropic"],
							sandbox_mode: { value: "workspace-write", source: "fallback" },
							server_capabilities: {
								supports_sandbox_mode_management: true,
								supports_structured_approval: true,
								supports_text_delta: true,
							},
						};
					case "sandbox.get":
						return {
							effective: { value: "workspace-write", source: "fallback" },
							project: { writable: true },
							choices: [
								{ id: "readonly", label: "Read only", description: "RO" },
								{
									id: "workspace-write",
									label: "Workspace write",
									description: "WW",
								},
								{ id: "full-access", label: "Full access", description: "FA" },
							],
						};
					case "sandbox.set":
						return {
							effective: {
								value: (params as { mode: string }).mode,
								source: "project",
							},
						};
					case "model.list":
						return {
							provider: "openai",
							models: ["gpt-5", "gpt-5-mini"],
							current: "gpt-5",
						};
					case "model.set":
						return {
							provider: (params as { provider: string }).provider,
							name: (params as { name: string }).name,
							source: "session",
						};
					case "run.start": {
						const run_id = "run-acp-1";
						setTimeout(() => {
							ctrl.emitNotification({
								jsonrpc: "2.0",
								method: "agent.event",
								params: {
									run_id,
									seq: 1,
									event: {
										type: "reasoning.delta",
										delta: "Thinking...",
										stream_id: "s1",
										index: 0,
									},
								},
							});
							ctrl.emitNotification({
								jsonrpc: "2.0",
								method: "agent.event",
								params: {
									run_id,
									seq: 2,
									event: {
										type: "tool_call",
										tool: "shell",
										args: { command: "bun test" },
										tool_call_id: "tc-1",
									},
								},
							});
							ctrl.emitServerRequest({
								jsonrpc: "2.0",
								id: "ui_1",
								method: "ui.pick.request",
								params: {
									run_id,
									approval: true,
									title: "Approve shell?",
									message: "Command: bun test",
									items: [
										{ id: "uuid-1/allow_once", label: "Run once" },
										{ id: "uuid-1/deny_continue", label: "Skip" },
									],
								},
							});
						}, 10);
						return { run_id, session_id: ctrl.options.initialSessionId };
					}
					default:
						return {};
				}
			});

			// Reject calls before initialize.
			harness.send({
				id: 0,
				method: "session/new",
				params: { cwd: workspace },
			});
			const preInit = await harness.waitFor((m) => m.id === 0);
			expect((preInit.error as { code: number }).code).toBe(-32600);

			// Initialize preserves numeric id.
			harness.send({
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: 1,
					clientInfo: { name: "zed-test", version: "1.0.0" },
				},
			});
			const initResp = await harness.waitFor((m) => m.id === 1);
			expect(
				(initResp.result as { protocolVersion: number }).protocolVersion,
			).toBe(1);
			expect(
				(initResp.result as { agentCapabilities: { loadSession: boolean } })
					.agentCapabilities.loadSession,
			).toBe(true);

			// session/new binds cwd and returns sessionId, modes, models.
			harness.send({
				id: 2,
				method: "session/new",
				params: { cwd: workspace },
			});
			const newResp = await harness.waitFor((m) => m.id === 2);
			const sessionId = (newResp.result as { sessionId: string }).sessionId;
			expect(sessionId).toBeTruthy();
			expect(
				(newResp.result as { modes: { currentModeId: string } }).modes
					.currentModeId,
			).toBe("workspace-write");
			expect(
				(newResp.result as { models: { currentModelId: string } }).models
					.currentModelId,
			).toBe("openai/gpt-5");

			// session/set_mode and session/set_model
			harness.send({
				id: 3,
				method: "session/set_mode",
				params: { sessionId, modeId: "readonly" },
			});
			await harness.waitFor((m) => m.id === 3);
			await harness.waitFor(
				(m) =>
					m.method === "session/update" &&
					(m.params as { update?: { sessionUpdate?: string } })?.update
						?.sessionUpdate === "current_mode_update",
			);

			harness.send({
				id: 4,
				method: "session/set_model",
				params: { sessionId, modelId: "anthropic/claude-sonnet-4" },
			});
			await harness.waitFor((m) => m.id === 4);
			expect(
				harness.controllers[0].requests.find((r) => r.method === "model.set")
					?.params,
			).toEqual({
				provider: "anthropic",
				name: "claude-sonnet-4",
				scope: "session",
			});

			// session/prompt with permission roundtrip + streaming deltas.
			harness.send({
				id: 5,
				method: "session/prompt",
				params: {
					sessionId,
					prompt: [{ type: "text", text: "Run tests" }],
				},
			});
			const permReq = await harness.waitFor(
				(m) => m.method === "session/request_permission",
			);
			harness.send({
				id: permReq.id as string,
				result: {
					outcome: { outcome: "selected", optionId: "uuid-1/allow_once" },
				},
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(harness.controllers[0].uiReplies[0]).toEqual({
				jsonrpc: "2.0",
				id: "ui_1",
				result: { ids: ["uuid-1/allow_once"] },
			});

			// Complete tool and stream final response.
			const ctrl = harness.controllers[0];
			ctrl.emitNotification({
				jsonrpc: "2.0",
				method: "agent.event",
				params: {
					run_id: "run-acp-1",
					seq: 3,
					event: {
						type: "tool_result",
						tool: "shell",
						tool_call_id: "tc-1",
						result: "all tests passed",
					},
				},
			});
			ctrl.emitNotification({
				jsonrpc: "2.0",
				method: "agent.event",
				params: {
					run_id: "run-acp-1",
					seq: 4,
					event: {
						type: "text.delta",
						delta: "All tests passed!",
						stream_id: "s2",
						index: 0,
					},
				},
			});
			ctrl.emitNotification({
				jsonrpc: "2.0",
				method: "agent.event",
				params: {
					run_id: "run-acp-1",
					seq: 5,
					event: { type: "final", content: "All tests passed!" },
				},
			});
			ctrl.emitNotification({
				jsonrpc: "2.0",
				method: "run.status",
				params: { run_id: "run-acp-1", status: "completed" },
			});

			const promptResp = await harness.waitFor((m) => m.id === 5);
			expect((promptResp.result as { stopReason: string }).stopReason).toBe(
				"end_turn",
			);

			// Verify streamed text was NOT duplicated by final event.
			const textChunks = harness.received.filter(
				(m) =>
					m.method === "session/update" &&
					(m.params as { update?: { sessionUpdate?: string } })?.update
						?.sessionUpdate === "agent_message_chunk",
			);
			expect(textChunks).toHaveLength(1);

			// EOF shutdown closes runtime bridges cleanly.
			harness.clientToServer.end();
			await harness.server.closed;
			expect(ctrl.closed).toBe(true);
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});

	test("handles session/load history replay and session/cancel", async () => {
		const workspace = await mkdtemp(path.join(tmpdir(), "codelia-acp-load-"));
		try {
			const harness = createAcpHarness(async (ctrl, method) => {
				switch (method) {
					case "initialize":
						return {
							protocol_version: "0",
							server: { name: "codelia-runtime", version: "0.1.0" },
							sandbox_mode: { value: "readonly", source: "cli" },
							server_capabilities: {},
						};
					case "model.list":
						return { provider: "openai", models: ["gpt-5"], current: "gpt-5" };
					case "session.open":
						return { session_id: "sess-hist-1" };
					case "session.history":
						ctrl.emitNotification({
							jsonrpc: "2.0",
							method: "agent.event",
							params: {
								run_id: "old-run",
								seq: -1,
								meta: { replayed: true },
								event: { type: "hidden_user_message", content: "Old question" },
							},
						});
						ctrl.emitNotification({
							jsonrpc: "2.0",
							method: "agent.event",
							params: {
								run_id: "old-run",
								seq: 1,
								meta: { replayed: true },
								event: { type: "final", content: "Old answer" },
							},
						});
						return { runs: 1, events_sent: 2 };
					case "run.start":
						return { run_id: "run-cancel-me", session_id: "sess-hist-1" };
					case "run.cancel":
						ctrl.emitNotification({
							jsonrpc: "2.0",
							method: "run.status",
							params: { run_id: "run-cancel-me", status: "cancelled" },
						});
						return { ok: true };
					default:
						return {};
				}
			});

			harness.send({
				id: 1,
				method: "initialize",
				params: { protocolVersion: 1 },
			});
			await harness.waitFor((m) => m.id === 1);

			harness.send({
				id: 2,
				method: "session/load",
				params: { sessionId: "sess-hist-1", cwd: workspace },
			});
			await harness.waitFor((m) => m.id === 2);

			const updates = harness.received
				.filter((m) => m.method === "session/update")
				.map(
					(m) =>
						(
							m.params as {
								update: {
									sessionUpdate: string;
									content?: { type: string; text: string };
								};
							}
						).update,
				);
			expect(updates).toEqual([
				{
					sessionUpdate: "user_message_chunk",
					content: { type: "text", text: "Old question" },
				},
				{
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Old answer" },
				},
			]);

			// Start prompt and cancel it.
			harness.send({
				id: 3,
				method: "session/prompt",
				params: {
					sessionId: "sess-hist-1",
					prompt: [{ type: "text", text: "Long task" }],
				},
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			harness.send({
				method: "session/cancel",
				params: { sessionId: "sess-hist-1" },
			});
			const cancelResp = await harness.waitFor((m) => m.id === 3);
			expect((cancelResp.result as { stopReason: string }).stopReason).toBe(
				"cancelled",
			);

			harness.clientToServer.end();
			await harness.server.closed;
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});
});
