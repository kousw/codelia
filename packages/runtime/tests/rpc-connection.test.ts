import { expect, spyOn, test } from "bun:test";
import type { RpcMessage } from "@codelia/protocol";
import { requestClientToolCall } from "../src/rpc/client-tool-requests";
import { ClientConnection } from "../src/rpc/connection";
import { sendResult } from "../src/rpc/transport";
import { requestUiPrompt } from "../src/rpc/ui-requests";
import { RuntimeState } from "../src/runtime-state";

const result = (id: string): RpcMessage => ({
	jsonrpc: "2.0",
	id,
	result: { ok: true },
});

const toolParams = {
	run_id: "run",
	name: "fixture",
	arguments: {},
	raw_arguments: "{}",
};

const delta = (
	type: "text.delta" | "reasoning.delta",
	content = "token",
): RpcMessage => ({
	jsonrpc: "2.0",
	method: "agent.event",
	params: { event: { type, delta: content } },
});

function slowConnection(maxQueuedFrames?: number, maxQueuedBytes?: number) {
	const written: RpcMessage[] = [];
	const complete: Array<(error?: Error) => void> = [];
	const closed: string[] = [];
	const connection = new ClientConnection(
		{
			write: (line, done) => {
				written.push(JSON.parse(line));
				complete.push(done);
				return false;
			},
			close: (reason) => closed.push(reason),
		},
		{ maxDeltaQueuedFrames: 2, maxQueuedFrames, maxQueuedBytes },
	);
	return { connection, written, complete, closed };
}

test("slow connections discard provisional frames while preserving authoritative order", async () => {
	const { connection, written, complete, closed } = slowConnection(2);
	const first = connection.sendAsync(result("first"));
	const evicted = connection.sendAsync(delta("reasoning.delta"));
	const status: RpcMessage = {
		jsonrpc: "2.0",
		method: "run.status",
		params: { run_id: "run", status: "completed" },
	};
	connection.send(status);
	await connection.sendAsync(delta("text.delta"));
	const last = connection.sendAsync(result("last"));
	await evicted;

	expect(written).toEqual([result("first")]);
	expect(connection.stats).toEqual({
		backpressure_events: 1,
		dropped_delta_events: 2,
	});
	for (let index = 0; index < 3; index++) complete[index]();
	await Promise.all([first, last]);
	expect(written).toEqual([result("first"), status, result("last")]);
	expect(connection.stats.backpressure_events).toBe(3);
	expect(closed).toEqual([]);
});

test("byte limits count UTF-8 and authoritative overflow closes only the slow connection", async () => {
	const frame = delta("text.delta", "雪".repeat(128));
	const maxBytes = JSON.stringify(frame).length + 1;
	const { connection, written, complete, closed } = slowConnection(2, maxBytes);
	const blocked = connection.sendAsync(result("in-flight"));
	await connection.sendAsync(frame);
	const queued = connection.sendAsync(result("queued"));
	const pendingRequest = connection
		.request({ jsonrpc: "2.0", id: "ui_1", method: "client.tool.call" })
		.catch((error) => error.message);
	await connection.sendAsync(result("overflow"));
	await Promise.all([blocked, queued]);
	expect(await pendingRequest).toBe("client disconnected");
	complete[0]();
	expect(written).toEqual([result("in-flight")]);
	expect(connection.stats.dropped_delta_events).toBe(1);
	expect(closed).toEqual(["resync_required"]);
});

test("a failed write closes the stream and settles work waiting on output", async () => {
	const { connection, written, complete, closed } = slowConnection(2);
	const pending = connection.sendAsync(result("first"));
	connection.send(result("queued"));
	complete[0](new Error("pipe closed"));
	await pending;
	expect(written).toEqual([result("first")]);
	expect(closed).toEqual(["write_failed"]);
});

test("server UI and client tool requests use the originating connection outside RPC dispatch", async () => {
	const frames: RpcMessage[] = [];
	const connection = new ClientConnection({
		write: (line, done) => {
			frames.push(JSON.parse(line));
			done();
			return true;
		},
	});
	const state = new RuntimeState(connection);
	const prompt = requestUiPrompt(state, { title: "Test", message: "Test" });
	const tool = requestClientToolCall(state, toolParams);
	expect(frames).toMatchObject([
		{ method: "ui.prompt.request", id: "ui_1" },
		{ method: "client.tool.call", id: "ui_2" },
	]);
	connection.resolveUiResponse({
		jsonrpc: "2.0",
		id: "ui_2",
		result: { ok: true, result: "tool output" },
	});
	connection.resolveUiResponse({
		jsonrpc: "2.0",
		id: "ui_1",
		result: { value: "answer" },
	});
	expect(await prompt).toEqual({ value: "answer" });
	expect(await tool).toMatchObject({ ok: true, result: "tool output" });
});

test("a confirmed burst can exceed the provisional frame limit", () => {
	const { connection, written, complete, closed } = slowConnection();
	const burst = Array.from({ length: 600 }, (_, index) =>
		result(String(index)),
	);
	for (const message of burst) connection.send(message);
	for (let index = 0; index < burst.length; index++) complete[index]();
	expect(written).toEqual(burst);
	expect(closed).toEqual([]);
});

test("EOF cancels queued server requests and flushes replies in order", async () => {
	const { connection, written, complete, closed } = slowConnection();
	const state = new RuntimeState(connection);
	const original = connection.sendAsync(result("in-flight"));
	const tool = requestClientToolCall(state, toolParams).catch(
		(error) => error.message,
	);
	const prompt = requestUiPrompt(state, { title: "Test", message: "Test" });
	const reply = connection.sendAsync(result("queued"));
	connection.endInput();
	expect(await tool).toBe("client disconnected");
	expect(await prompt).toBeNull();
	await expect(requestClientToolCall(state, toolParams)).rejects.toThrow(
		"client disconnected",
	);
	expect(
		await requestUiPrompt(state, { title: "Late", message: "Late" }),
	).toBeNull();
	for (let index = 0; index < 2; index++) complete[index]();
	await Promise.all([original, reply]);
	expect(written).toEqual([result("in-flight"), result("queued")]);
	expect(closed).toEqual([]);
});

test("a timed-out queued client tool call is never delivered when writes resume", async () => {
	const { connection, written, complete } = slowConnection(1);
	const state = new RuntimeState(connection);
	connection.send(result("blocked"));
	await expect(requestClientToolCall(state, toolParams, 10)).rejects.toThrow(
		"ui request timed out",
	);
	connection.send(result("next"));
	complete[0]();
	complete[1]();
	expect(written).toEqual([result("blocked"), result("next")]);
});

test("a timed-out client tool call whose write started still sends cancellation", async () => {
	const { connection, written, complete } = slowConnection(1);
	const state = new RuntimeState(connection);
	await expect(requestClientToolCall(state, toolParams, 10)).rejects.toThrow(
		"ui request timed out",
	);
	expect(written).toMatchObject([{ method: "client.tool.call", id: "ui_1" }]);
	complete[0]();
	complete[1]();
	expect(written[1]).toMatchObject({
		method: "client.tool.cancel",
		params: { request_id: "ui_1", reason: "timeout" },
	});
});

test("an aborted UI prompt is removed from the write queue", async () => {
	const { connection, written, complete } = slowConnection();
	const state = new RuntimeState(connection);
	const controller = new AbortController();
	connection.send(result("blocked"));
	const prompt = requestUiPrompt(
		state,
		{ title: "Test", message: "Test" },
		controller.signal,
	);
	controller.abort();
	expect(await prompt).toBeNull();
	complete[0]();
	expect(written).toEqual([result("blocked")]);
});

test("an unbound RPC reply is diagnosed without writing to host stdout", () => {
	const stdout = spyOn(process.stdout, "write").mockReturnValue(true);
	const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		sendResult("unbound", { ok: true });
		expect(stdout).not.toHaveBeenCalled();
		expect(stderr).toHaveBeenCalledWith(
			expect.stringContaining("transport.unbound label=result:unbound"),
		);
	} finally {
		stdout.mockRestore();
		stderr.mockRestore();
	}
});
