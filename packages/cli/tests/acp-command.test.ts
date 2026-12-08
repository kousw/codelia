import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveTopLevelAction } from "../src/basic-options";
import { parseAcpCommandArgs } from "../src/commands/acp";

const CLI_ENTRY = path.join(import.meta.dir, "../src/index.ts");

describe("codelia acp command", () => {
	test("routes acp top-level action and validates CLI flags", () => {
		expect(resolveTopLevelAction(["acp"])).toBe("acp");
		expect(resolveTopLevelAction(["acp", "--help"])).toBe("acp");
		expect(parseAcpCommandArgs(["--help"]).help).toBe(true);
		expect(
			parseAcpCommandArgs(["--cwd", "/tmp", "--sandbox-mode", "readonly"]),
		).toEqual({
			help: false,
			options: {
				defaultCwd: "/tmp",
				sandboxMode: "readonly",
				sandboxModeSource: "cli",
			},
		});
		expect(() => parseAcpCommandArgs(["--sandbox-mode", "invalid"])).toThrow(
			"Invalid --sandbox-mode",
		);
	});

	test("runs end-to-end ACP stdio handshake and session/new over subprocess", async () => {
		const workspace = await mkdtemp(path.join(tmpdir(), "codelia-acp-cli-"));
		const home = await mkdtemp(path.join(tmpdir(), "codelia-acp-home-"));
		try {
			const proc = Bun.spawn(
				[process.execPath, CLI_ENTRY, "acp", "--sandbox-mode", "readonly"],
				{
					env: {
						PATH: process.env.PATH ?? "",
						HOME: home,
						CODELIA_CONFIG_DIR: path.join(home, ".codelia"),
						CODELIA_DATA_DIR: path.join(home, ".codelia-data"),
						CODELIA_AUTH_STORAGE: "file",
					},
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				},
			);

			const received: Array<Record<string, unknown>> = [];
			const reader = proc.stdout.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			const pump = (async () => {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					let nl = buffer.indexOf("\n");
					while (nl >= 0) {
						const line = buffer.slice(0, nl).trim();
						buffer = buffer.slice(nl + 1);
						if (line) {
							received.push(JSON.parse(line) as Record<string, unknown>);
						}
						nl = buffer.indexOf("\n");
					}
				}
			})();

			const send = (msg: Record<string, unknown>) => {
				proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
			};
			const waitFor = async (
				predicate: (msg: Record<string, unknown>) => boolean,
				timeoutMs = 5_000,
			) => {
				const deadline = Date.now() + timeoutMs;
				while (Date.now() < deadline) {
					const found = received.find(predicate);
					if (found) return found;
					await new Promise((resolve) => setTimeout(resolve, 15));
				}
				throw new Error(
					`Timed out waiting for ACP response: ${JSON.stringify(received)}`,
				);
			};

			send({
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: 1,
					clientInfo: { name: "acp-e2e-test", version: "1.0.0" },
				},
			});
			const initResp = await waitFor((m) => m.id === 1);
			expect(
				(initResp.result as { protocolVersion: number }).protocolVersion,
			).toBe(1);
			expect(
				(initResp.result as { agentInfo: { name: string } }).agentInfo.name,
			).toBe("codelia");

			send({
				id: 2,
				method: "session/new",
				params: { cwd: workspace, mcpServers: [] },
			});
			const newResp = await waitFor((m) => m.id === 2);
			const result = newResp.result as {
				sessionId: string;
				modes?: { currentModeId: string };
			};
			expect(typeof result.sessionId).toBe("string");
			expect(result.modes?.currentModeId).toBe("readonly");

			send({
				id: 3,
				method: "session/list",
				params: { cwd: workspace },
			});
			const listResp = await waitFor((m) => m.id === 3);
			expect(
				Array.isArray((listResp.result as { sessions: unknown[] }).sessions),
			).toBe(true);

			proc.stdin.end();
			const [exitCode, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stderr).text(),
				pump,
			]);
			expect(exitCode, stderr).toBe(0);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(home, { recursive: true, force: true });
		}
	});
});
