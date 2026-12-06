import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { startProcess } from "./standalone-test-process.mjs";

const runtimeArgs = ["runtime", "stdio"];
export const approvalClient = {
	ui_capabilities: {
		supports_structured_approval: true,
		supports_auth_management: true,
	},
};
export const tuiRuntimeArgs = [
	...runtimeArgs,
	"--sandbox-mode",
	"workspace-write",
	"--internal-env-origin=terminal",
];

export async function withRpc(
	executable,
	args,
	options,
	verify,
	{ startup, bootstrap, exit = 0, approveOnce } = {},
) {
	const process = startProcess(executable, args, {
		...options,
		fd3: bootstrap !== undefined,
	});
	const send = (value) =>
		process.child.stdin.write(`${JSON.stringify(value)}\n`);
	if (startup) send(startup);
	if (bootstrap) process.child.stdio[3].write(`${JSON.stringify(bootstrap)}\n`);
	const pending = [];
	const next = async (matches) => {
		const index = pending.findIndex(matches);
		if (index >= 0) return pending.splice(index, 1)[0];
		for (;;) {
			const line = await process.nextLine();
			const message = JSON.parse(line);
			assert.equal(message.jsonrpc, "2.0", line);
			if (
				approveOnce &&
				message.method === "ui.pick.request" &&
				message.params?.approval
			) {
				const approved = approveOnce(message.params);
				const choice = message.params.items.find(({ id }) =>
					id.endsWith("/allow_once"),
				);
				assert.ok(!approved || choice, "approval must offer allow_once");
				send({
					jsonrpc: "2.0",
					id: message.id,
					result: { ids: approved ? [choice.id] : [] },
				});
				continue;
			}
			if (matches(message)) return message;
			pending.push(message);
		}
	};
	let id = 0;
	const request = async (method, params = {}) => {
		const requestId = String(++id);
		send({ jsonrpc: "2.0", id: requestId, method, params });
		return next((message) => message.id === requestId);
	};
	const rpc = {
		request,
		async call(method, params) {
			const response = await request(method, params);
			assert.ok(
				"result" in response,
				`${method}: ${JSON.stringify(response.error)}`,
			);
			return response.result;
		},
		notification: (method, matches) =>
			next((message) => message.method === method && matches(message.params)),
		elapsed: process.elapsed,
	};

	try {
		const value = await verify(rpc);
		// run.cancel should terminate the child while both bootstrap and stdin
		// stay open, so EOF cannot account for the observed cancellation.
		if (exit === 0) process.child.stdin.end();
		await process.finish(exit);
		return value;
	} finally {
		await process.stop();
	}
}

export function withRuntime(executable, options, verify, rpcOptions) {
	return withRpc(executable, runtimeArgs, options, verify, rpcOptions);
}

export async function withResponsesFixture(verify, outputForRequest) {
	const requests = [];
	const failures = [];
	const server = createServer(async (request, response) => {
		try {
			assert.equal(request.method, "POST");
			assert.equal(request.url, "/v1/responses");
			const chunks = [];
			for await (const chunk of request) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks).toString());
			requests.push(body);

			const result = {
				id: `resp_${requests.length}`,
				object: "response",
				created_at: 0,
				status: "completed",
				model: "mock-model",
				output: outputForRequest?.(body) ?? [
					{
						type: "message",
						id: `msg_${requests.length}`,
						role: "assistant",
						status: "completed",
						content: [
							{
								type: "output_text",
								text: "Standalone run complete",
								annotations: [],
							},
						],
					},
				],
				usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
			};
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(
				`data: ${JSON.stringify({ type: "response.completed", response: result })}\n\n`,
			);
		} catch (error) {
			failures.push(error);
			response.writeHead(400);
			response.end("Invalid smoke fixture request");
		}
	});
	server.listen(0, "127.0.0.1");
	try {
		await once(server, "listening");
		const provider = {
			type: "responses",
			base_url: `http://127.0.0.1:${server.address().port}/v1`,
			api_key_env: "CODELIA_STANDALONE_SMOKE_API_KEY",
			timeout_ms: 3000,
			retry: "off",
			models: {
				"mock-model": { context_window: 131072, supports_tools: true },
			},
		};
		const result = await verify(provider, requests);
		assert.deepEqual(failures, []);
		return result;
	} catch (error) {
		if (failures.length)
			throw new AggregateError(failures, "Responses fixture failed", {
				cause: error,
			});
		throw error;
	} finally {
		server.closeAllConnections();
		if (server.listening) await new Promise((resolve) => server.close(resolve));
	}
}
