import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough, type Readable, Writable } from "node:stream";
import type { ToolOutputCacheStore } from "@codelia/core";
import { startShellTask } from "../src/tasks/shell-executor";
import { MAX_EXECUTION_TIMEOUT_SECONDS } from "../src/tools/bash-utils";

type FakeShellChild = EventEmitter & {
	pid: number;
	stdout: Readable;
	stderr: Readable;
	stdin: Writable;
	kill: (signal?: NodeJS.Signals | number) => boolean;
};

const createFakeChild = (options?: {
	onKill?: (
		signal: NodeJS.Signals | number | undefined,
		child: FakeShellChild,
	) => void;
}): FakeShellChild => {
	const child = new EventEmitter() as FakeShellChild;
	child.pid = 4242;
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.stdin = new PassThrough();
	child.kill = (signal) => {
		options?.onKill?.(signal, child);
		return true;
	};
	return child;
};

const noopCacheStore: ToolOutputCacheStore = {
	save: async () => ({
		id: "cache-id",
		file_path: "/tmp/cache-id",
		byte_length: 1,
		line_count: 1,
	}),
};

describe("startShellTask", () => {
	test("writes UTF-8 input through an opt-in pipe and closes it once", async () => {
		const child = createFakeChild();
		let received = "";
		child.stdin.on("data", (chunk) => {
			received += chunk.toString("utf8");
		});
		const task = startShellTask({
			taskId: "task-stdin-pipe",
			command: "read input",
			cwd: process.cwd(),
			stdinMode: "pipe",
			outputCache: noopCacheStore,
			spawnProcess: () => child as never,
		});

		const first = await task.writeInput?.({ text: "héllo", close: false });
		const second = await task.writeInput?.({ text: "\n", close: true });

		expect(first).toEqual({ bytes_written: 6, stdin_closed: false });
		expect(second).toEqual({ bytes_written: 1, stdin_closed: true });
		expect(received).toBe("héllo\n");
		await expect(
			task.writeInput?.({ text: "late", close: false }),
		).rejects.toThrow("stdin is already closed");
		child.emit("close", 0, null);
		await task.wait;
	});

	test("does not expose writes for the default closed stdin mode", () => {
		const child = createFakeChild();
		const task = startShellTask({
			taskId: "task-stdin-closed",
			command: "printf test",
			cwd: process.cwd(),
			outputCache: noopCacheStore,
			spawnProcess: () => child as never,
		});
		expect(task.writeInput).toBeUndefined();
		child.emit("close", 0, null);
	});

	test("serializes writes and times out stalled writable callbacks", async () => {
		const child = createFakeChild();
		const callbacks: Array<() => void> = [];
		child.stdin = new Writable({
			write(_chunk, _encoding, callback) {
				callbacks.push(callback);
			},
		});
		const task = startShellTask({
			taskId: "task-stdin-serialized",
			command: "read input",
			cwd: process.cwd(),
			stdinMode: "pipe",
			stdinWriteTimeoutMs: 100,
			outputCache: noopCacheStore,
			spawnProcess: () => child as never,
		});

		const first = task.writeInput?.({ text: "first", close: false });
		const second = task.writeInput?.({ text: "second", close: false });
		await Bun.sleep(0);
		expect(callbacks).toHaveLength(1);
		callbacks.shift()?.();
		await first;
		await Bun.sleep(0);
		expect(callbacks).toHaveLength(1);
		callbacks.shift()?.();
		await second;

		const stalled = task.writeInput?.({ text: "stalled", close: false });
		await expect(stalled).rejects.toThrow(
			"stdin write timed out waiting for backpressure",
		);
		child.emit("close", 0, null);
		await task.wait;
	});

	test("reports rounded non-negative duration from the injected monotonic clock", async () => {
		const child = createFakeChild();
		const clockValues = [100, 106.6];
		const task = startShellTask({
			taskId: "task-monotonic-duration",
			command: "printf test",
			cwd: process.cwd(),
			outputCache: noopCacheStore,
			monotonicNowMs: () => {
				const value = clockValues.shift();
				if (value === undefined) throw new Error("unexpected clock read");
				return value;
			},
			spawnProcess: () => child as never,
		});

		child.emit("close", 0, null);

		const result = await task.wait;
		expect(result.result?.duration_ms).toBe(7);
		expect(clockValues).toEqual([]);
	});

	test("falls back to inline result when cache save fails", async () => {
		const child = createFakeChild();
		const clockValues = [500, 490];
		const task = startShellTask({
			taskId: "task-cache-fallback",
			command: "printf test",
			cwd: process.cwd(),
			outputCache: {
				save: async () => {
					throw new Error("cache unavailable");
				},
			},
			monotonicNowMs: () => {
				const value = clockValues.shift();
				if (value === undefined) throw new Error("unexpected clock read");
				return value;
			},
			spawnProcess: () => child as never,
		});

		(child.stdout as PassThrough).write("x".repeat(70_000));
		child.emit("close", 0, null);

		const result = await task.wait;
		expect(result.state).toBe("completed");
		expect(result.result?.truncated?.stdout).toBe(true);
		expect(result.result?.stdout).toContain("...[truncated by size]...");
		expect(result.result?.stdout_cache_id).toBeUndefined();
		expect(result.result?.duration_ms).toBe(0);
		expect(clockValues).toEqual([]);
	});

	test("persists cache ids for whitespace-only truncated output", async () => {
		const child = createFakeChild();
		const rawStdout = "\n".repeat(500);
		const savedContent: string[] = [];
		const task = startShellTask({
			taskId: "task-whitespace-cache",
			command: "printf whitespace",
			cwd: process.cwd(),
			outputCache: {
				save: async (input) => {
					savedContent.push(input.content);
					return {
						id: `cache-${savedContent.length}`,
						file_path: `/tmp/cache-${savedContent.length}`,
						byte_length: Buffer.byteLength(input.content, "utf8"),
						line_count: input.content.split(/\r?\n/).length,
					};
				},
			},
			spawnProcess: () => child as never,
		});

		(child.stdout as PassThrough).end(rawStdout);
		child.emit("close", 0, null);

		const result = await task.wait;
		expect(result.state).toBe("completed");
		expect(result.result?.truncated?.stdout).toBe(true);
		expect(result.result?.stdout_cache_id).toBe("cache-1");
		expect(savedContent).toEqual([rawStdout]);
	});

	test("omitted timeout does not arm an execution timer", async () => {
		const signals: Array<string | number | undefined> = [];
		const child = createFakeChild({
			onKill: (signal, current) => {
				signals.push(signal);
				if (signal === "SIGTERM") {
					current.emit("close", null, "SIGTERM");
				}
			},
		});
		const task = startShellTask({
			taskId: "task-no-timeout",
			command: "sleep forever",
			cwd: process.cwd(),
			outputCache: noopCacheStore,
			spawnProcess: () => child as never,
		});

		await Bun.sleep(20);
		expect(signals).toEqual([]);
		expect(task.cancel).toBeDefined();
		await task.cancel?.();
		const result = await task.wait;
		expect(result.state).toBe("cancelled");
		expect(signals).toEqual(["SIGTERM"]);
	});

	test("rejects timeout values beyond Node timer range", () => {
		const child = createFakeChild();
		expect(() =>
			startShellTask({
				taskId: "task-timeout-overflow",
				command: "sleep forever",
				cwd: process.cwd(),
				timeoutSeconds: MAX_EXECUTION_TIMEOUT_SECONDS + 1,
				outputCache: noopCacheStore,
				spawnProcess: () => child as never,
			}),
		).toThrow("timer range");
	});

	test("timeout keeps force-kill armed until the hung child closes", async () => {
		const signals: Array<string | number | undefined> = [];
		const child = createFakeChild({
			onKill: (signal, current) => {
				signals.push(signal);
				if (signal === "SIGKILL") {
					current.emit("close", null, "SIGKILL");
				}
			},
		});
		const task = startShellTask({
			taskId: "task-timeout-force-kill",
			command: "sleep forever",
			cwd: process.cwd(),
			timeoutSeconds: 0.01,
			forceKillDelayMs: 1,
			outputCache: noopCacheStore,
			spawnProcess: () => child as never,
		});

		const result = await task.wait;
		expect(result.state).toBe("failed");
		expect(result.result?.signal).toBe("SIGTERM");
		await Bun.sleep(10);
		expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
	});

	test("large output beyond retained cap transitions to rolling retention without killing the child", async () => {
		const signals: Array<string | number | undefined> = [];
		const savedContent: string[] = [];
		const child = createFakeChild({
			onKill: (signal) => {
				signals.push(signal);
			},
		});
		const task = startShellTask({
			taskId: "task-rolling-no-kill",
			command: "cat huge",
			cwd: process.cwd(),
			maxOutputBytes: 64,
			spillThresholdBytes: 32,
			outputCache: {
				save: async (input) => {
					savedContent.push(input.content);
					return {
						id: "cache-rolling",
						byte_size: Buffer.byteLength(input.content, "utf8"),
						line_count: input.content.split(/\r?\n/).length,
					};
				},
			},
			spawnProcess: () => child as never,
		});

		(child.stdout as PassThrough).write("HEAD_START\n");
		(child.stdout as PassThrough).write("M".repeat(200));
		(child.stdout as PassThrough).end("\nTAIL_END\n");
		child.emit("close", 0, null);

		const result = await task.wait;
		expect(signals).toEqual([]);
		expect(result.state).toBe("completed");
		expect(result.result?.exit_code).toBe(0);
		expect(result.result?.signal).toBeNull();
		expect(result.result?.truncated?.stdout).toBe(true);
		expect(result.result?.stdout).toContain("HEAD_START");
		expect(result.result?.stdout).toContain("TAIL_END");
		expect(result.result?.stdout_cache_id).toBe("cache-rolling");
		expect(savedContent[0]).toContain("omitted from middle");
	});

	test("spills verbose output (> 10 MiB) to disk and persists via saveFile without sending SIGTERM", async () => {
		const signals: Array<string | number | undefined> = [];
		let savedFileBytes = 0;
		let savedFilePath = "";
		const child = createFakeChild({
			onKill: (signal) => {
				signals.push(signal);
			},
		});
		const task = startShellTask({
			taskId: "task-spill-over-10mib",
			command: "generate 12mib",
			cwd: process.cwd(),
			outputCache: {
				save: async () => {
					throw new Error("saveFile should be preferred for spilled output");
				},
				saveFile: async (record) => {
					savedFileBytes = record.byte_size;
					savedFilePath = record.file_path;
					const text = await Bun.file(record.file_path).text();
					expect(text.startsWith("FIRST_LINE\n")).toBe(true);
					expect(text.endsWith("LAST_LINE\n")).toBe(true);
					return {
						id: "cache-spilled-12mib",
						byte_size: record.byte_size,
						line_count: record.line_count,
					};
				},
			},
			spawnProcess: () => child as never,
		});

		const chunk = Buffer.from(`${"x".repeat(1023)}\n`, "utf8");
		(child.stdout as PassThrough).write(Buffer.from("FIRST_LINE\n", "utf8"));
		// Emit ~12 MiB (well above the legacy 10 MiB kill threshold).
		for (let index = 0; index < 12 * 1024; index += 1) {
			(child.stdout as PassThrough).write(chunk);
		}
		(child.stdout as PassThrough).end(Buffer.from("LAST_LINE\n", "utf8"));
		const liveTail = await task.readOutput?.("stdout");
		expect(liveTail).toContain("LAST_LINE");
		child.emit("close", 0, null);

		const result = await task.wait;
		expect(signals).toEqual([]);
		expect(result.state).toBe("completed");
		expect(result.result?.exit_code).toBe(0);
		expect(result.result?.truncated?.stdout).toBe(true);
		expect(result.result?.stdout_cache_id).toBe("cache-spilled-12mib");
		expect(result.result?.stdout).toContain("FIRST_LINE");
		expect(result.result?.stdout).toContain("LAST_LINE");
		expect(savedFileBytes).toBeGreaterThan(12 * 1024 * 1024);
		// Temp spill directory is cleaned up after settlement.
		expect(await Bun.file(savedFilePath).exists()).toBe(false);
	});

	test("preserves multi-byte UTF-8 characters split across stdout chunk boundaries", async () => {
		const child = createFakeChild();
		const task = startShellTask({
			taskId: "task-utf8-split",
			command: "printf utf8",
			cwd: process.cwd(),
			outputCache: noopCacheStore,
			spawnProcess: () => child as never,
		});

		const full = Buffer.from("日本語テスト🚀\n", "utf8");
		(child.stdout as PassThrough).write(full.subarray(0, 2));
		(child.stdout as PassThrough).write(full.subarray(2, 7));
		(child.stdout as PassThrough).end(full.subarray(7));
		child.emit("close", 0, null);

		const result = await task.wait;
		expect(result.state).toBe("completed");
		expect(result.result?.stdout).toBe("日本語テスト🚀\n");
	});

	test("retains spilled prefix monotonically when output exceeds maxOutputBytes and reports accurate live snapshot metadata", async () => {
		let savedContent = "";
		let savedBytes = 0;
		const child = createFakeChild();
		const task = startShellTask({
			taskId: "task-monotonic-cap",
			command: "generate past cap",
			cwd: process.cwd(),
			spillThresholdBytes: 1024,
			maxOutputBytes: 4096,
			outputCache: {
				save: async () => {
					throw new Error("saveFile should be used for spilled-capped output");
				},
				saveFile: async (record) => {
					savedContent = await Bun.file(record.file_path).text();
					savedBytes = record.byte_size;
					return {
						id: "cache-monotonic",
						byte_size: record.byte_size,
						line_count: record.line_count,
					};
				},
			},
			spawnProcess: () => child as never,
		});

		(child.stdout as PassThrough).write(Buffer.from("HEAD_MARKER\n", "utf8"));
		const line = Buffer.from(`${"a".repeat(127)}\n`, "utf8"); // 128 bytes/line
		for (let i = 0; i < 120; i += 1) {
			// ~15 KiB > 4 KiB cap
			(child.stdout as PassThrough).write(line);
		}
		(child.stdout as PassThrough).end(Buffer.from("TAIL_MARKER\n", "utf8"));

		const snapshot = await task.readOutputSnapshot?.("stdout");
		expect(snapshot).toBeDefined();
		expect(snapshot?.totalBytes).toBeGreaterThan(15_000);
		expect(snapshot?.totalLines).toBeGreaterThanOrEqual(122);
		expect(snapshot?.text).toContain("TAIL_MARKER");

		child.emit("close", 0, null);
		const result = await task.wait;
		expect(result.state).toBe("completed");
		expect(result.result?.stdout_cache_id).toBe("cache-monotonic");
		// Monotonic: full 4 KiB spilled prefix is retained (NOT discarded down to head/tail 1 KiB).
		expect(savedBytes).toBeGreaterThan(4096);
		expect(savedContent.startsWith("HEAD_MARKER\n")).toBe(true);
		expect(savedContent).toContain("output exceeded retained cap");
		expect(savedContent.endsWith("TAIL_MARKER\n")).toBe(true);
	});

	test("keeps live snapshot line counts consistent across trailing newline and non-omitted spilled tails", async () => {
		const child = createFakeChild();
		const task = startShellTask({
			taskId: "task-live-lines-newline",
			command: "emit 100 lines",
			cwd: process.cwd(),
			spillThresholdBytes: 128,
			maxOutputBytes: 64 * 1024,
			outputCache: noopCacheStore,
			spawnProcess: () => child as never,
		});

		const lines = Array.from({ length: 100 }, (_, i) => `L${i + 1}\n`).join("");
		(child.stdout as PassThrough).write(Buffer.from(lines, "utf8"));
		const snapTrailing = await task.readOutputSnapshot?.("stdout");
		expect(snapTrailing?.totalLines).toBe(100);
		expect(snapTrailing?.omittedBytes).toBe(0);
		expect(snapTrailing?.omittedLines).toBe(0);

		(child.stdout as PassThrough).end(Buffer.from("FINAL_NO_NEWLINE", "utf8"));
		const snapNoTrailing = await task.readOutputSnapshot?.("stdout");
		expect(snapNoTrailing?.totalLines).toBe(101);
		expect(snapNoTrailing?.omittedLines).toBe(0);

		child.emit("close", 0, null);
		await task.wait;
	});
});
