import { expect, spyOn, test } from "bun:test";
import { PassThrough, Readable } from "node:stream";
import { attachRpcInput } from "../src/rpc/input";
import { readStartupEnvelopeFromStream } from "../src/startup-envelope";

test("reads the envelope across UTF-8 chunks and leaves following RPC bytes on the stream", async () => {
	const input = new PassThrough();
	const value = {
		type: "runtime.startup",
		cwd: "/tmp/雪 $project",
		sandbox_mode: "readonly",
	} as const;
	const rpc = '{"jsonrpc":"2.0","id":"1","method":"initialize"}\n';
	const bytes = Buffer.from(`${JSON.stringify(value)}\r\n${rpc}`);
	const split = bytes.indexOf(Buffer.from("雪")) + 1;
	const startup = readStartupEnvelopeFromStream(input);
	input.write(bytes.subarray(0, split));
	await new Promise(setImmediate);
	input.end(bytes.subarray(split));
	expect(await startup).toEqual(value);
	const pending: Buffer[] = [];
	for await (const chunk of input) pending.push(chunk);
	expect(Buffer.concat(pending).toString("utf8")).toBe(rpc);
});

test.each([
	"{broken}\n",
	'{"type":"initialize","cwd":"/tmp"}\n',
	'{"type":"runtime.startup","cwd":"/tmp","sandbox_mode":"other"}\n',
	'{"type":"runtime.startup","cwd":"/tmp","unknown":true}\n',
	'{"type":"runtime.startup","cwd":"   "}\n',
	'{"type":"runtime.startup","cwd":"file\\u0000path"}\n',
	'{"type":"runtime.startup","cwd":"/tmp"}',
	" ".repeat(64 * 1024 + 1),
])("rejects malformed startup input %#", async (line) => {
	await expect(
		readStartupEnvelopeFromStream(Readable.from([Buffer.from(line)])),
	).rejects.toThrow(/runtime startup envelope/i);
});

test("stream errors remain handled between startup and RPC and after input detaches", async () => {
	const input = new PassThrough();
	const startup = readStartupEnvelopeFromStream(input);
	input.write('{"type":"runtime.startup","cwd":"/tmp"}\n');
	await startup;
	expect(() => input.emit("error", new Error("startup handoff"))).not.toThrow();
	const reasons: string[] = [];
	attachRpcInput(
		input,
		() => {},
		(reason) => reasons.push(reason),
	);
	input.emit("error", new Error("active read"));
	expect(reasons).toEqual(["stdin.error"]);
	expect(() => input.emit("error", new Error("after detach"))).not.toThrow();
});

test("RPC input distinguishes malformed JSON from a handler failure and keeps reading", async () => {
	const input = new PassThrough();
	const ended = Promise.withResolvers<string>();
	const diagnostics: string[] = [];
	const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
		diagnostics.push(String(chunk));
		return true;
	});
	const processed: unknown[] = [];
	try {
		attachRpcInput(
			input,
			(message) => {
				if (message === 1) throw new Error("fixture dispatch detail");
				processed.push(message);
			},
			ended.resolve,
		);
		input.end("{broken}\n1\n2\n");
		expect(await ended.promise).toBe("stdin.end");
	} finally {
		stderr.mockRestore();
	}
	expect(processed).toEqual([2]);
	expect(diagnostics).toEqual([
		expect.stringContaining("invalid JSON-RPC input"),
		expect.stringContaining(
			"JSON-RPC input handler failed: Error: fixture dispatch detail",
		),
	]);
});
