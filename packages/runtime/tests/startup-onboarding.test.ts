import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Agent } from "@codelia/core";
import type { RpcMessage, RpcRequest, RpcResponse } from "@codelia/protocol";
import { AuthStore } from "../src/auth/store";
import { ClientConnection } from "../src/rpc/connection";
import { createRuntimeHandlers } from "../src/rpc/handlers";
import { RuntimeState } from "../src/runtime-state";

const TEST_TIMEOUT_MS = 5_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

const isRpcMessage = (value: unknown): value is RpcMessage =>
	isRecord(value) && value.jsonrpc === "2.0";

const isRpcResponse = (value: unknown): value is RpcResponse =>
	isRpcMessage(value) && "id" in value && !("method" in value);

const isRpcRequest = (value: unknown): value is RpcRequest =>
	isRpcMessage(value) && "id" in value && "method" in value;

const waitFor = async (
	condition: () => boolean,
	timeoutMs = TEST_TIMEOUT_MS,
): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for condition");
};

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
					if (isRpcMessage(parsed)) {
						messages.push(parsed);
					}
				} catch {
					// ignore non-JSON lines
				}
			}
			idx = buffer.indexOf("\n");
		}
		return true;
	};

	return {
		start() {
			process.stdout.write = write;
		},
		stop() {
			process.stdout.write = originalWrite;
		},
		async waitForResponse(id: string): Promise<RpcResponse> {
			let result: RpcResponse | undefined;
			await waitFor(() => {
				result = messages.find(
					(msg): msg is RpcResponse => isRpcResponse(msg) && msg.id === id,
				);
				return !!result;
			});
			if (!result) {
				throw new Error(`response not found: ${id}`);
			}
			return result;
		},
		async waitForRequest(
			method: string,
			predicate?: (request: RpcRequest) => boolean,
		): Promise<RpcRequest> {
			let result: RpcRequest | undefined;
			await waitFor(() => {
				result = messages.find((msg): msg is RpcRequest => {
					if (!isRpcRequest(msg)) return false;
					if (msg.method !== method) return false;
					if (!predicate) return true;
					return predicate(msg);
				});
				return !!result;
			});
			if (!result) {
				throw new Error(`request not found: ${method}`);
			}
			return result;
		},
	};
};

const withTempEnv = async () => {
	const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codelia-onboard-"));
	const envSnapshot = new Map<string, string | undefined>();
	const setEnv = (key: string, value: string) => {
		envSnapshot.set(key, process.env[key]);
		process.env[key] = value;
	};

	setEnv("CODELIA_LAYOUT", "xdg");
	setEnv("XDG_STATE_HOME", path.join(tempRoot, "state"));
	setEnv("XDG_CACHE_HOME", path.join(tempRoot, "cache"));
	setEnv("XDG_CONFIG_HOME", path.join(tempRoot, "config"));
	setEnv("XDG_DATA_HOME", path.join(tempRoot, "data"));

	const configPath = path.join(tempRoot, "config.json");
	setEnv("CODELIA_CONFIG_PATH", configPath);
	await fs.mkdir(path.dirname(configPath), { recursive: true });
	await fs.writeFile(
		configPath,
		JSON.stringify(
			{
				version: 1,
				model: {
					provider: "openai",
					name: "gpt-5",
				},
			},
			null,
			2,
		),
		"utf8",
	);

	return {
		configPath,
		async cleanup() {
			for (const [key, value] of envSnapshot) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
			await fs.rm(tempRoot, { recursive: true, force: true });
		},
	};
};

describe("startup onboarding", () => {
	test.each(["EOF", "shutdown"] as const)(
		"%s cancels device-code onboarding before credentials can be saved",
		async (reason) => {
			const env = await withTempEnv();
			const capture = createStdoutCapture();
			const originalFetch = globalThis.fetch;
			const state = new RuntimeState();
			const handlers = createRuntimeHandlers({
				state,
				getAgent: async () => {
					throw new Error("onboarding must not create an agent");
				},
				log: () => {},
				buildProviderModelList: async () => {
					modelListRequested = true;
					return { models: [] };
				},
			});
			let modelListRequested = false;
			const requests: string[] = [];
			let pendingFetch:
				| { signal?: AbortSignal | null; resolve: (response: Response) => void }
				| undefined;
			globalThis.fetch = (async (input, init) => {
				const endpoint = new URL(String(input)).pathname;
				requests.push(endpoint);
				if (endpoint.endsWith("/usercode")) {
					return Response.json({
						device_auth_id: "fixture",
						user_code: "FIXTURE",
						interval: 60,
					});
				}
				if (endpoint.endsWith("/deviceauth/token") && reason === "shutdown") {
					return Response.json({
						authorization_code: "fixture-code",
						code_challenge: "fixture-challenge",
						code_verifier: "fixture-verifier",
					});
				}
				return new Promise<Response>((resolve) => {
					pendingFetch = { signal: init?.signal, resolve };
				});
			}) as typeof fetch;
			capture.start();
			try {
				await handlers.processMessage({
					jsonrpc: "2.0",
					id: "init-device-code",
					method: "initialize",
					params: {
						client: { name: "test", version: "1.0.0" },
						ui_capabilities: {
							can_open_local_browser: false,
							supports_confirm: true,
							supports_pick: true,
							supports_prompt: true,
						},
					},
				} satisfies RpcRequest);
				const provider = await capture.waitForRequest("ui.pick.request");
				await handlers.processMessage({
					jsonrpc: "2.0",
					id: provider.id,
					result: { ids: ["openai"] },
				});
				const method = await capture.waitForRequest(
					"ui.pick.request",
					(request) => request.id !== provider.id,
				);
				await handlers.processMessage({
					jsonrpc: "2.0",
					id: method.id,
					result: { ids: ["device_code"] },
				});
				const confirm = await capture.waitForRequest("ui.confirm.request");
				await handlers.processMessage({
					jsonrpc: "2.0",
					id: confirm.id,
					result: { ok: true },
				});
				await waitFor(() => !!pendingFetch);
				const request = pendingFetch!;
				if (reason === "EOF") state.connection.endInput();
				else void handlers.shutdown();
				expect(request.signal?.aborted).toBe(true);
				request.resolve(
					reason === "EOF"
						? new Response(null, { status: 404 })
						: Response.json({
								access_token: "fixture-access",
								refresh_token: "fixture-refresh",
							}),
				);
				await handlers.shutdown();
				expect(requests).toEqual([
					"/api/accounts/deviceauth/usercode",
					"/api/accounts/deviceauth/token",
					...(reason === "shutdown" ? ["/oauth/token"] : []),
				]);
				expect(
					(await new AuthStore().loadV2()).providers.openai,
				).toBeUndefined();
				expect(modelListRequested).toBe(false);
			} finally {
				state.connection.endInput();
				pendingFetch?.resolve(new Response(null, { status: 404 }));
				await handlers.shutdown();
				capture.stop();
				globalThis.fetch = originalFetch;
				await env.cleanup();
			}
		},
	);

	test("EOF during initialize preserves the reply and leaves onboarding inactive", async () => {
		const env = await withTempEnv();
		try {
			const reply = Promise.withResolvers<RpcResponse>();
			const requests: RpcRequest[] = [];
			const connection = new ClientConnection({
				write: (line, done) => {
					const message: RpcMessage = JSON.parse(line);
					if (isRpcResponse(message)) reply.resolve(message);
					if (isRpcRequest(message)) requests.push(message);
					done();
					return true;
				},
			});
			const state = new RuntimeState(connection);
			let initialized = false;
			const handlers = createRuntimeHandlers({
				state,
				getAgent: async () => {
					throw new Error("initialize must not create an agent");
				},
				log: () => {},
				onInitialized: () => {
					initialized = true;
				},
			});
			handlers.processMessage({
				jsonrpc: "2.0",
				id: "init",
				method: "initialize",
				params: {
					client: { name: "test", version: "1.0.0" },
					client_mode: "interactive",
					ui_capabilities: {
						can_open_local_browser: false,
						supports_pick: true,
						supports_prompt: true,
					},
				},
			} satisfies RpcRequest);
			// Browser capability is recorded synchronously before the config reads.
			expect(state.canOpenLocalBrowser).toBe(false);
			connection.endInput();
			expect(await reply.promise).toMatchObject({ id: "init", result: {} });
			expect(state.lastClientInfo).toBeNull();
			expect(state.connection.clientMode).toBeUndefined();
			expect(state.uiCapabilities).toBeNull();
			expect(state.approvalConnectionGeneration).toBe(0);
			expect(initialized).toBe(false);
			expect(requests).toEqual([]);
		} finally {
			await env.cleanup();
		}
	});

	test("client mode is declared per connection and cleared on reinitialization or EOF", async () => {
		const env = await withTempEnv();
		const capture = createStdoutCapture();
		capture.start();
		try {
			const state = new RuntimeState();
			const handlers = createRuntimeHandlers({
				state,
				getAgent: async () => ({}) as Agent,
				log: () => {},
			});
			for (const mode of ["interactive", undefined, "headless"] as const) {
				const id = `init-${mode}`;
				handlers.processMessage({
					jsonrpc: "2.0",
					id,
					method: "initialize",
					params: {
						client: { name: "same-client", version: "1" },
						client_mode: mode,
					},
				} satisfies RpcRequest);
				expect((await capture.waitForResponse(id)).error).toBeUndefined();
				expect(state.connection.clientMode).toBe(mode);
			}
			state.connection.endInput();
			expect(state.connection.clientMode).toBeUndefined();
		} finally {
			capture.stop();
			await env.cleanup();
		}
	});

	test("initialize includes resolved tui theme from config", async () => {
		const env = await withTempEnv();
		const capture = createStdoutCapture();
		capture.start();
		try {
			await fs.writeFile(
				env.configPath,
				JSON.stringify(
					{
						version: 1,
						tui: { theme: "ocean" },
					},
					null,
					2,
				),
				"utf8",
			);
			const state = new RuntimeState();
			const handlers = createRuntimeHandlers({
				state,
				getAgent: async () => ({}) as Agent,
				log: () => {},
			});

			handlers.processMessage({
				jsonrpc: "2.0",
				id: "init-theme-1",
				method: "initialize",
				params: {
					client: { name: "test", version: "1.0.0" },
				},
			} satisfies RpcRequest);
			const response = await capture.waitForResponse("init-theme-1");
			expect(response.result).toMatchObject({
				tui: {
					theme: "ocean",
				},
			});
		} finally {
			capture.stop();
			await env.cleanup();
		}
	});

	test("does not update model config when model selection is cancelled", async () => {
		const env = await withTempEnv();
		const logs: string[] = [];
		const capture = createStdoutCapture();
		capture.start();
		try {
			const state = new RuntimeState();
			const handlers = createRuntimeHandlers({
				state,
				getAgent: async () => ({}) as Agent,
				log: (message) => logs.push(message),
				buildProviderModelList: async () => ({
					models: ["claude-sonnet-4-5"],
				}),
			});

			handlers.processMessage({
				jsonrpc: "2.0",
				id: "init-1",
				method: "initialize",
				params: {
					client: { name: "test", version: "1.0.0" },
					ui_capabilities: {
						supports_pick: true,
						supports_prompt: true,
					},
				},
			} satisfies RpcRequest);
			await capture.waitForResponse("init-1");

			const providerPick = await capture.waitForRequest(
				"ui.pick.request",
				(request) =>
					typeof (request.params as { title?: unknown } | undefined)?.title ===
						"string" &&
					((request.params as { title?: string }).title?.includes("provider") ??
						false),
			);
			handlers.processMessage({
				jsonrpc: "2.0",
				id: providerPick.id,
				result: { ids: ["anthropic"] },
			} satisfies RpcResponse);

			const apiKeyPrompt = await capture.waitForRequest("ui.prompt.request");
			handlers.processMessage({
				jsonrpc: "2.0",
				id: apiKeyPrompt.id,
				result: { value: "test-anthropic-key" },
			} satisfies RpcResponse);

			const modelPick = await capture.waitForRequest(
				"ui.pick.request",
				(request) =>
					typeof (request.params as { title?: unknown } | undefined)?.title ===
						"string" &&
					((request.params as { title?: string }).title?.includes(
						"Select model",
					) ??
						false),
			);
			handlers.processMessage({
				jsonrpc: "2.0",
				id: modelPick.id,
				result: { ids: [] },
			} satisfies RpcResponse);

			await waitFor(() =>
				logs.some((message) =>
					message.includes("startup onboarding skipped (model not selected)"),
				),
			);

			const config = JSON.parse(await fs.readFile(env.configPath, "utf8")) as {
				model?: { provider?: string; name?: string };
			};
			expect(config.model).toEqual({ provider: "openai", name: "gpt-5" });
			expect(
				logs.some((message) =>
					message.includes("startup onboarding completed"),
				),
			).toBeFalse();
		} finally {
			capture.stop();
			await env.cleanup();
		}
	});

	test("syncs current model state when startup onboarding completes", async () => {
		const env = await withTempEnv();
		const logs: string[] = [];
		const capture = createStdoutCapture();
		capture.start();
		try {
			const state = new RuntimeState();
			const handlers = createRuntimeHandlers({
				state,
				getAgent: async () => ({}) as Agent,
				log: (message) => logs.push(message),
				buildProviderModelList: async () => ({
					models: ["claude-sonnet-4-5"],
				}),
			});

			handlers.processMessage({
				jsonrpc: "2.0",
				id: "init-success-1",
				method: "initialize",
				params: {
					client: { name: "test", version: "1.0.0" },
					ui_capabilities: {
						supports_pick: true,
						supports_prompt: true,
					},
				},
			} satisfies RpcRequest);
			await capture.waitForResponse("init-success-1");

			const providerPick = await capture.waitForRequest(
				"ui.pick.request",
				(request) =>
					typeof (request.params as { title?: unknown } | undefined)?.title ===
						"string" &&
					((request.params as { title?: string }).title?.includes("provider") ??
						false),
			);
			handlers.processMessage({
				jsonrpc: "2.0",
				id: providerPick.id,
				result: { ids: ["anthropic"] },
			} satisfies RpcResponse);

			const apiKeyPrompt = await capture.waitForRequest("ui.prompt.request");
			handlers.processMessage({
				jsonrpc: "2.0",
				id: apiKeyPrompt.id,
				result: { value: "test-anthropic-key" },
			} satisfies RpcResponse);

			const modelPick = await capture.waitForRequest(
				"ui.pick.request",
				(request) =>
					typeof (request.params as { title?: unknown } | undefined)?.title ===
						"string" &&
					((request.params as { title?: string }).title?.includes(
						"Select model",
					) ??
						false),
			);
			handlers.processMessage({
				jsonrpc: "2.0",
				id: modelPick.id,
				result: { ids: ["claude-sonnet-4-5"] },
			} satisfies RpcResponse);

			await waitFor(() =>
				logs.some((message) =>
					message.includes("startup onboarding completed"),
				),
			);
			expect(state.currentModelProvider).toBe("anthropic");
			expect(state.currentModelName).toBe("claude-sonnet-4-5");
			expect(state.agent).toBeNull();
		} finally {
			capture.stop();
			await env.cleanup();
		}
	});
});
