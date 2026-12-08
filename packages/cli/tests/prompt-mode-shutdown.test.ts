import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { harborUiResponse, shutdownChildProcess } from "../src/prompt-mode";

describe("Issue #38 prompt-mode regressions", () => {
	test("harborUiResponse matches structured approval_subject and rejects escalation/non-shell", () => {
		const reqId = "75b1341f-d51e-48d5-bb34-28c89ea14e07";
		const items = [
			{ id: `${reqId}/save_project`, label: "Always allow" },
			{ id: `${reqId}/allow_once`, label: "Allow once" },
		];

		// Structured approval_subject="shell" matches regardless of display title
		expect(
			harborUiResponse(
				{
					jsonrpc: "2.0",
					id: "ui_1",
					method: "ui.pick.request",
					params: {
						run_id: "run-1",
						approval: true,
						approval_subject: "shell",
						title: "Custom localized shell prompt",
						items,
					},
				},
				"run-1",
				true,
			),
		).toEqual({
			jsonrpc: "2.0",
			id: "ui_1",
			result: { ids: [`${reqId}/allow_once`] },
		});

		// Unsandboxed escalation is never auto-approved
		expect(
			harborUiResponse(
				{
					jsonrpc: "2.0",
					id: "ui_2",
					method: "ui.pick.request",
					params: {
						run_id: "run-1",
						approval: true,
						approval_subject: "shell",
						escalation: "unsandboxed",
						title: "Run shell without sandbox?",
						items,
					},
				},
				"run-1",
				true,
			),
		).toEqual({
			jsonrpc: "2.0",
			id: "ui_2",
			result: { ids: [] },
		});

		// Non-shell subject is declined even if title is spoofed
		expect(
			harborUiResponse(
				{
					jsonrpc: "2.0",
					id: "ui_3",
					method: "ui.pick.request",
					params: {
						run_id: "run-1",
						approval: true,
						approval_subject: "apply_patch",
						title: "Approve shell?",
						items,
					},
				},
				"run-1",
				true,
			),
		).toEqual({
			jsonrpc: "2.0",
			id: "ui_3",
			result: { ids: [] },
		});
	});

	test("prompt mode closes runtime stdin (EOF) gracefully and ignores non-protocol run.end", async () => {
		const root = await mkdtemp(path.join(tmpdir(), "codelia-prompt-shutdown-"));
		try {
			const runtimeScript = path.join(root, "fake-runtime.mjs");
			const markerPath = path.join(root, "eof-clean.txt");
			await writeFile(
				runtimeScript,
				[
					'import { writeFileSync } from "node:fs";',
					'import { createInterface } from "node:readline";',
					'const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");',
					"const rl = createInterface({ input: process.stdin });",
					'rl.on("line", (line) => {',
					"  const { id, method } = JSON.parse(line);",
					'  if (method === "initialize") {',
					'    send({ id, result: { sandbox_mode: { value: "workspace-write" } } });',
					'  } else if (method === "run.start") {',
					'    send({ id, result: { run_id: "r1" } });',
					'    send({ method: "run.end", params: { run_id: "r1", final: "STALE_RUN_END" } });',
					'    send({ method: "agent.event", params: { run_id: "r1", event: { type: "final", content: "CANONICAL_FINAL" } } });',
					'    send({ method: "run.status", params: { run_id: "r1", status: "completed" } });',
					"  }",
					"});",
					'rl.on("close", () => {',
					"  setTimeout(() => {",
					'    writeFileSync(process.env.EOF_MARKER, "drained-on-eof");',
					"    process.exit(0);",
					"  }, 40);",
					"});",
				].join("\n"),
			);

			const cli = Bun.spawn(
				[
					process.execPath,
					path.join(import.meta.dir, "../src/index.ts"),
					"-p",
					"hello",
				],
				{
					env: {
						PATH: process.env.PATH,
						CODELIA_RUNTIME_CMD: process.execPath,
						CODELIA_RUNTIME_ARGS: JSON.stringify(runtimeScript),
						EOF_MARKER: markerPath,
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [exitCode, stdout, stderr] = await Promise.all([
				cli.exited,
				new Response(cli.stdout).text(),
				new Response(cli.stderr).text(),
			]);
			expect(exitCode, stderr).toBe(0);
			expect(stdout.trim()).toBe("CANONICAL_FINAL");
			expect(await readFile(markerPath, "utf8")).toBe("drained-on-eof");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("shutdownChildProcess escalates to SIGKILL when child ignores SIGTERM", async () => {
		const child = spawn(
			process.execPath,
			[
				"-e",
				'process.on("SIGTERM", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 10_000);',
			],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		let closed = false;
		const closedPromise = new Promise<void>((resolve) => {
			child.once("close", () => {
				closed = true;
				resolve();
			});
		});
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("child did not emit ready")),
				3000,
			);
			child.stdout.once("data", () => {
				clearTimeout(timer);
				resolve();
			});
		});

		await shutdownChildProcess(child, closedPromise, {
			isClosed: () => closed,
			gracefulTimeoutMs: 40,
			forceKillWaitMs: 80,
		});

		expect(closed).toBe(true);
		expect(child.signalCode).toBe("SIGKILL");
	});
});
