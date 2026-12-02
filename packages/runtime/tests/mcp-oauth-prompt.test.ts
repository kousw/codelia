import { describe, expect, test } from "bun:test";
import type { RpcRequest } from "@codelia/protocol";
import { requestMcpOAuthTokens as requestRuntimeMcpOAuthTokens } from "../src/agent-factory";
import {
	type McpOAuthPromptGateway,
	requestMcpOAuthTokens,
} from "../src/mcp/oauth-prompt";
import { ClientConnection } from "../src/rpc/connection";
import { RuntimeState } from "../src/runtime-state";

const createGateway = (
	overrides: Partial<McpOAuthPromptGateway> = {},
): McpOAuthPromptGateway => ({
	supportsPrompt: () => false,
	waitForConfirmSupport: async () => true,
	confirm: async () => null,
	prompt: async () => null,
	shouldAutoOpenBrowser: () => false,
	openBrowser: () => {},
	log: () => {},
	...overrides,
});

describe("requestMcpOAuthTokens", () => {
	test("an OAuth request waiting for SSH initialize accepts a pasted callback", async () => {
		const confirmation = Promise.withResolvers<RpcRequest>();
		const callback = Promise.withResolvers<RpcRequest>();
		const connection = new ClientConnection({
			write: (line, done) => {
				const request: RpcRequest = JSON.parse(line);
				if (request.method === "ui.confirm.request")
					confirmation.resolve(request);
				if (request.method === "ui.prompt.request") callback.resolve(request);
				done();
				return true;
			},
		});
		const state = new RuntimeState(connection);
		state.effectiveEnvironment.config.source = "disabled";
		const controller = new AbortController();
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			Response.json({
				access_token: "fixture-access",
				refresh_token: "fixture-refresh",
			})) as unknown as typeof fetch;
		const pending = requestRuntimeMcpOAuthTokens(
			state,
			"fixture",
			{
				authorization_url: "https://example.test/authorize",
				token_url: "https://example.test/token",
				client_id: "fixture-client",
			},
			"authorization required",
			controller.signal,
		);
		try {
			state.setUiCapabilities({
				supports_confirm: true,
				supports_prompt: true,
				can_open_local_browser: false,
			});
			const confirm = await confirmation.promise;
			expect(confirm.params).toMatchObject({ confirm_label: "I opened it" });
			const message = (confirm.params as { message: string }).message;
			expect(message).toContain("paste the full URL in the next step");
			const authorizationUrl = new URL(message.split("\n").at(-1) ?? "");
			connection.resolveUiResponse({
				jsonrpc: "2.0",
				id: confirm.id,
				result: { ok: true },
			});
			const prompt = await callback.promise;
			expect(prompt.params).toMatchObject({ secret: true });
			connection.resolveUiResponse({
				jsonrpc: "2.0",
				id: prompt.id,
				result: {
					value: `code=fixture-code&state=${authorizationUrl.searchParams.get("state")}`,
				},
			});
			expect(await pending).toMatchObject({ access_token: "fixture-access" });
		} finally {
			controller.abort();
			connection.endInput();
			await pending;
			globalThis.fetch = originalFetch;
		}
	});

	test("stops before creating an OAuth session when confirm is unsupported", async () => {
		const result = await requestMcpOAuthTokens(
			createGateway({ waitForConfirmSupport: async () => false }),
			"example",
			{
				authorization_url: "https://example.test/authorize",
				token_url: "https://example.test/token",
			},
			"authorization required",
		);

		expect(result).toBeNull();
	});

	test("reports incomplete OAuth metadata without opening UI", async () => {
		const messages: string[] = [];
		let confirmed = false;
		const result = await requestMcpOAuthTokens(
			createGateway({
				confirm: async () => {
					confirmed = true;
					return null;
				},
				log: (message) => messages.push(message),
			}),
			"example",
			{},
			"authorization required",
		);

		expect(result).toBeNull();
		expect(confirmed).toBe(false);
		expect(messages).toEqual([
			"mcp oauth skipped (example): missing authorization/token endpoint",
		]);
	});

	test("cancels dynamic client registration during shutdown", async () => {
		const originalFetch = globalThis.fetch;
		const controller = new AbortController();
		let started = false;
		let confirmed = false;
		globalThis.fetch = ((_input, options) =>
			new Promise((_resolve, reject) => {
				started = true;
				options?.signal?.addEventListener(
					"abort",
					() => reject(new Error("aborted")),
					{ once: true },
				);
			})) as typeof fetch;
		try {
			const pending = requestMcpOAuthTokens(
				createGateway({
					confirm: async () => {
						confirmed = true;
						return null;
					},
				}),
				"example",
				{
					authorization_url: "https://example.test/authorize",
					token_url: "https://example.test/token",
					registration_url: "https://example.test/register",
				},
				"authorization required",
				controller.signal,
			);
			for (let attempt = 0; attempt < 100 && !started; attempt++)
				await Bun.sleep(10);
			expect(started).toBe(true);
			controller.abort();
			expect(await pending).toBeNull();
			expect(confirmed).toBe(false);
		} finally {
			controller.abort();
			globalThis.fetch = originalFetch;
		}
	});

	test("cancels MCP OAuth registration when the client connection disconnects", async () => {
		const connection = new ClientConnection({
			write: (_line, done) => {
				done();
				return true;
			},
		});
		const state = new RuntimeState(connection);
		state.effectiveEnvironment.config.source = "disabled";
		state.setUiCapabilities({
			supports_confirm: true,
			supports_prompt: true,
			can_open_local_browser: false,
		});
		const started = Promise.withResolvers<void>();
		let aborted = false;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = ((_input, init) => {
			started.resolve();
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						reject(init.signal?.reason ?? new Error("aborted"));
					},
					{ once: true },
				);
			});
		}) as typeof fetch;
		try {
			const pending = requestRuntimeMcpOAuthTokens(
				state,
				"fixture",
				{
					authorization_url: "https://example.test/authorize",
					token_url: "https://example.test/token",
					registration_url: "https://example.test/register",
				},
				"authorization required",
			);
			await started.promise;
			connection.endInput();
			expect(await pending).toBeNull();
			expect(aborted).toBe(true);
		} finally {
			connection.endInput();
			globalThis.fetch = originalFetch;
		}
	});
});
