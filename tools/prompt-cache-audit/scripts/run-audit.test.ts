import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRuntimeSession } from "./rpc-client.mjs";
import {
	buildAuditRuntimeConfig,
	buildFailClosedUiResponse,
	buildTargetRuntimeEnv,
	buildVerifierEnv,
	formatBatchSummaryMarkdown,
	isAuditRecordPassing,
	parseArgs,
	resolveScenario,
	resolveTargets,
} from "./run-audit.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(SCRIPT_DIR, "../config/providers.json");

describe("prompt-cache-audit runner helpers", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("curated providers.json matches balanced medium-reasoning matrix and replay policies for all 8 providers", async () => {
		const catalog = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
		const options = parseArgs([]);
		const targets = resolveTargets(catalog, options, {});
		const map = Object.fromEntries(
			targets.map((t) => [
				t.id,
				`${t.model}:${t.reasoning}:${t.replay_policy}`,
			]),
		);

		expect(map).toEqual({
			openai: "gpt-6.1-terra:medium:preserve",
			anthropic: "claude-haiku-5-5:medium:preserve",
			google: "gemini-4-hydrogen:medium:preserve",
			deepseek: "deepseek-flash:medium:preserve",
			moonshot: "kimi-k3.1-pro:medium:preserve",
			zai: "glm-5.3:medium:strip",
			xai: "grok-4.7:medium:preserve",
			openrouter: "openai/gpt-6-luna:medium:strip",
		});
	});

	test("resolves --all-configured, --include-legacy, --scenario, --websocket-mode, --config=, --model and --reasoning overrides", async () => {
		const catalog = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
		const options = parseArgs([
			"--all-configured",
			"--include-legacy",
			"--scenario=thinking-parallel",
			"--websocket-mode=on",
			"--config=/tmp/custom-providers.json",
			"--model",
			"openai=gpt-6.2-sol",
			"--reasoning=deepseek=high",
		]);
		expect(options.configPath).toBe(path.resolve("/tmp/custom-providers.json"));
		expect(options.scenario).toBe("thinking-parallel");
		expect(options.websocketMode).toBe("on");
		expect(resolveScenario("resume-cwd-diff").resumeChangeCwd).toBe(true);

		const targets = resolveTargets(catalog, options, {
			OPENAI_API_KEY: "sk-test",
			ANTHROPIC_API_KEY: "sk-ant-test",
			GEMINI_API_KEY: "gm-test",
			DEEPSEEK_API_KEY: "ds-test",
		});

		expect(targets.map((t) => t.id)).toEqual([
			"openai",
			"anthropic",
			"anthropic-legacy",
			"google",
			"deepseek",
		]);
		expect(targets.find((t) => t.id === "openai")?.model).toBe("gpt-6.2-sol");
		expect(targets.find((t) => t.id === "deepseek")?.reasoning).toBe("high");
		expect(
			targets.find((t) => t.id === "anthropic-legacy")?.replay_policy,
		).toBe("strip");

		const openaiCfg = buildAuditRuntimeConfig(
			{ provider: "openai", model: "gpt-6.1-terra", reasoning: "medium" },
			options,
		);
		expect(openaiCfg.experimental).toEqual({
			openai: { websocket_mode: "on" },
		});
		const anthropicCfg = buildAuditRuntimeConfig(
			{ provider: "anthropic", model: "claude-haiku-5-5", reasoning: "medium" },
			options,
		);
		expect(anthropicCfg.experimental).toBeUndefined();
	});

	test("supports positional targets, 'all' shorthand, and --full preset", () => {
		const multi = parseArgs(["openai", "anthropic,google", "--full"]);
		expect(multi.providers).toEqual(["openai", "anthropic", "google"]);
		expect(multi.scenario).toBe("thinking-parallel");
		expect(multi.resumeProcess).toBe(true);
		expect(multi.websocketMode).toBe("on");

		const all = parseArgs(["all"]);
		expect(all.allConfigured).toBe(true);
		expect(all.providers).toEqual([]);
	});

	test("rejects invalid --scenario, invalid --websocket-mode, and combining --providers with --all-configured", () => {
		expect(() =>
			parseArgs(["--providers", "openai", "--all-configured"]),
		).toThrow("Cannot combine --providers with --all-configured");
		expect(() => parseArgs(["--scenario", "does-not-exist"])).toThrow(
			"Unknown scenario",
		);
		expect(() => parseArgs(["--websocket-mode", "invalid"])).toThrow(
			"Invalid --websocket-mode",
		);
	});

	test("buildTargetRuntimeEnv keeps only active target credentials and strips CODELIA_SANDBOX_ROOT", () => {
		const baseEnv = {
			PATH: "/usr/bin",
			OPENAI_API_KEY: "sk-openai",
			OPENAI_BASE_URL: "https://openai.example",
			ANTHROPIC_API_KEY: "sk-anthropic",
			ANTHROPIC_BASE_URL: "https://anthropic.example",
			DEEPSEEK_API_KEY: "sk-deepseek",
			CODELIA_SANDBOX_ROOT: "/some/host/repo",
		};
		const runtimeEnv = buildTargetRuntimeEnv(
			baseEnv,
			{ provider: "openai", api_key_envs: ["OPENAI_API_KEY"] },
			{ CODELIA_LAYOUT: "xdg" },
		);

		expect(runtimeEnv.OPENAI_API_KEY).toBe("sk-openai");
		expect(runtimeEnv.OPENAI_BASE_URL).toBe("https://openai.example");
		expect(runtimeEnv.ANTHROPIC_API_KEY).toBeUndefined();
		expect(runtimeEnv.ANTHROPIC_BASE_URL).toBeUndefined();
		expect(runtimeEnv.DEEPSEEK_API_KEY).toBeUndefined();
		expect(runtimeEnv.CODELIA_SANDBOX_ROOT).toBeUndefined();
		expect(runtimeEnv.CODELIA_LAYOUT).toBe("xdg");

		const verifierEnv = buildVerifierEnv(baseEnv);
		expect(verifierEnv.OPENAI_API_KEY).toBeUndefined();
		expect(verifierEnv.ANTHROPIC_API_KEY).toBeUndefined();
		expect(verifierEnv.DEEPSEEK_API_KEY).toBeUndefined();
		expect(verifierEnv.OPENAI_BASE_URL).toBeUndefined();
		expect(verifierEnv.CODELIA_SANDBOX_ROOT).toBeUndefined();
		expect(verifierEnv.PATH).toBe("/usr/bin");
	});

	test("unexpected UI prompts always fail closed under full-access native bypass", () => {
		const allowOnceId = "123e4567-e89b-12d3-a456-426614174000/allow_once";
		const pickReq = {
			jsonrpc: "2.0",
			id: "ui_1",
			method: "ui.pick.request",
			params: {
				run_id: "run_1",
				approval: true,
				items: [{ id: allowOnceId, label: "Allow once" }],
			},
		};
		expect(buildFailClosedUiResponse(pickReq)).toEqual({
			jsonrpc: "2.0",
			id: "ui_1",
			result: { ids: [] },
		});
		expect(
			buildFailClosedUiResponse({
				jsonrpc: "2.0",
				id: "ui_2",
				method: "ui.confirm.request",
				params: {},
			}),
		).toEqual({
			jsonrpc: "2.0",
			id: "ui_2",
			result: { ok: false },
		});
	});

	test("isAuditRecordPassing requires PASS verdict with zero missing responses", () => {
		const passing = {
			run_error: null,
			turn1: { status: "completed" },
			turn2: { status: "completed" },
			verifier: { task_passed: true },
			cache_report: {
				verdict: "PASS",
				summary: { missing_response_count: 0 },
			},
		};
		expect(isAuditRecordPassing(passing)).toBe(true);
		expect(
			isAuditRecordPassing({ ...passing, turn2: { status: "error" } }),
		).toBe(false);
		expect(
			isAuditRecordPassing({
				...passing,
				cache_report: {
					verdict: "REPLAY_UNEXERCISED",
					summary: { missing_response_count: 0 },
				},
			}),
		).toBe(false);
		expect(
			isAuditRecordPassing({
				...passing,
				cache_report: {
					verdict: "CACHE_CHAIN_BREAK",
					summary: { missing_response_count: 0 },
				},
			}),
		).toBe(false);
		expect(
			isAuditRecordPassing({
				...passing,
				cache_report: {
					verdict: "PASS",
					summary: { missing_response_count: 1 },
				},
			}),
		).toBe(false);
	});

	test("formats cross-provider summary markdown table with 3-axis status", () => {
		const md = formatBatchSummaryMarkdown([
			{
				target_id: "openai",
				provider: "openai",
				model: "gpt-6.1-terra",
				reasoning: "medium",
				run_error: null,
				verifier: { task_passed: true },
				cache_report: {
					verdict: "PASS",
					axes: { prefix: "STABLE", replay: "INTACT", cache: "HIT" },
					summary: {
						request_count: 5,
						turn2_plus_cache_read_ratio: 0.842,
					},
				},
			},
		]);
		expect(md).toContain(
			"| openai | openai | gpt-6.1-terra | medium | PASS | 5 | STABLE/INTACT/HIT | 84.2% | PASS |",
		);
	});

	test("startRuntimeSession spawns in workdir without --cwd, handles same-chunk run.status, and flushes stderr on close", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "codelia-rpc-test-"));
		tempDirs.push(dir);
		const workdir = await realpath(dir);
		const mockRuntime = path.join(workdir, "mock-runtime.mjs");
		const stderrFile = path.join(workdir, "runtime.stderr.log");

		await writeFile(
			mockRuntime,
			`
			import readline from "node:readline";
			process.stderr.write("argv=" + JSON.stringify(process.argv.slice(2)) + "\\n");
			process.stderr.write("cwd=" + process.cwd() + "\\n");
			const rl = readline.createInterface({ input: process.stdin });
			rl.on("line", (line) => {
				const msg = JSON.parse(line);
				if (msg.method === "initialize") {
					if (msg.params.client_mode !== "headless") throw Error("expected headless mode");
					process.stdout.write(JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: { sandbox_mode: { value: "full-access" } }
					}) + "\\n");
				} else if (msg.method === "run.start") {
					process.stdout.write(
						JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { run_id: "run_fast", session_id: "sess_1" }
						}) + "\\n" +
						JSON.stringify({
							jsonrpc: "2.0",
							method: "run.status",
							params: { run_id: "run_fast", status: "completed", message: "done" }
						}) + "\\n"
					);
				}
			});
			process.on("SIGTERM", () => {
				process.stderr.write("clean-exit\\n");
				process.exit(0);
			});
			`,
			"utf8",
		);

		const session = await startRuntimeSession({
			runtimeCmd: "bun",
			runtimeEntry: mockRuntime,
			workdir,
			sandboxMode: "full-access",
			env: buildVerifierEnv(process.env),
			stderrFile,
			rpcTimeoutMs: 5_000,
		});
		const outcome = await session.runPrompt("hello", 5_000);
		await session.close();

		expect(outcome.runId).toBe("run_fast");
		expect(outcome.status).toBe("completed");
		const stderr = await readFile(stderrFile, "utf8");
		expect(stderr).toContain('argv=["--sandbox-mode","full-access"]');
		expect(stderr).not.toContain("--cwd");
		expect(stderr).toContain(`cwd=${workdir}`);
		expect(stderr).toContain("clean-exit");
	});

	test("startRuntimeSession rejects immediately if runtime exits before initialize responds", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "codelia-rpc-crash-"));
		tempDirs.push(dir);
		const crashingRuntime = path.join(dir, "crash-runtime.mjs");
		await writeFile(crashingRuntime, "process.exit(42);\n", "utf8");

		await expect(
			startRuntimeSession({
				runtimeCmd: "bun",
				runtimeEntry: crashingRuntime,
				workdir: dir,
				sandboxMode: "full-access",
				env: buildVerifierEnv(process.env),
				rpcTimeoutMs: 5_000,
			}),
		).rejects.toThrow("runtime exited unexpectedly");
	});
});
