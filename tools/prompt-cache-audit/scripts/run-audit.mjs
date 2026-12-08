#!/usr/bin/env bun

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
	analyzeProviderLogDir,
	formatAuditMarkdown,
} from "./analyze-cache.mjs";
import {
	buildFailClosedUiResponse,
	startRuntimeSession,
} from "./rpc-client.mjs";
import { resolveScenario, SCENARIOS } from "./scenarios.mjs";

export { buildFailClosedUiResponse, resolveScenario, SCENARIOS };

const execFileAsync = promisify(execFile);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_DIR = path.resolve(SCRIPT_DIR, "..");
const REPO_ROOT = path.resolve(TOOL_DIR, "../..");
const DEFAULT_CONFIG_PATH = path.join(TOOL_DIR, "config/providers.json");
const FIXTURE_DIR = path.join(TOOL_DIR, "fixtures/mini-bugfix");

const SUPPORTED_REASONING_LEVELS = new Set([
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

const SUPPORTED_WS_MODES = new Set(["off", "auto", "on"]);

export const ALL_PROVIDER_API_KEY_ENVS = [
	"OPENAI_API_KEY",
	"ANTHROPIC_API_KEY",
	"GOOGLE_API_KEY",
	"GEMINI_API_KEY",
	"DEEPSEEK_API_KEY",
	"MOONSHOT_API_KEY",
	"ZAI_API_KEY",
	"XAI_API_KEY",
	"OPENROUTER_API_KEY",
];

export const PROVIDER_BASE_URL_ENVS = {
	openai: ["OPENAI_BASE_URL"],
	anthropic: ["ANTHROPIC_BASE_URL"],
	google: ["GOOGLE_BASE_URL"],
	deepseek: ["DEEPSEEK_BASE_URL"],
	moonshot: ["MOONSHOT_BASE_URL"],
	zai: ["ZAI_BASE_URL"],
	xai: ["XAI_BASE_URL"],
	openrouter: ["OPENROUTER_BASE_URL"],
};

const ALL_PROVIDER_BASE_URL_ENVS = Array.from(
	new Set(Object.values(PROVIDER_BASE_URL_ENVS).flat()),
);

const sha256File = async (filePath) => {
	const buf = await readFile(filePath);
	return createHash("sha256").update(buf).digest("hex");
};

const parseOverridePair = (raw, flagName) => {
	const eq = raw.indexOf("=");
	if (eq <= 0 || eq === raw.length - 1) {
		throw new Error(`${flagName} expects <target_id>=<value>, got: ${raw}`);
	}
	return [raw.slice(0, eq).trim(), raw.slice(eq + 1).trim()];
};

export const parseArgs = (argv) => {
	const out = {
		providers: [],
		allConfigured: false,
		includeLegacy: false,
		dryRun: false,
		resumeProcess: false,
		scenario: "mini-bugfix",
		websocketMode: null,
		verifyOnlyDir: null,
		modelOverrides: {},
		reasoningOverrides: {},
		configPath: DEFAULT_CONFIG_PATH,
		artifactsRoot: path.join(REPO_ROOT, "tmp/prompt-cache-audit"),
		timeoutMs: 300_000,
		sandboxMode: "full-access",
		runtimeCmd: "bun",
		runtimeEntry: path.join(REPO_ROOT, "packages/runtime/src/index.ts"),
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = argv[i + 1];
		if (arg === "--providers" && next) {
			out.providers.push(
				...next
					.split(",")
					.map((v) => v.trim())
					.filter(Boolean),
			);
			i += 1;
			continue;
		}
		if (arg.startsWith("--providers=")) {
			out.providers.push(
				...arg
					.slice("--providers=".length)
					.split(",")
					.map((v) => v.trim())
					.filter(Boolean),
			);
			continue;
		}
		if (arg === "--all-configured") {
			out.allConfigured = true;
			continue;
		}
		if (arg === "--include-legacy") {
			out.includeLegacy = true;
			continue;
		}
		if (arg === "--dry-run") {
			out.dryRun = true;
			continue;
		}
		if (arg === "--resume-process") {
			out.resumeProcess = true;
			continue;
		}
		if (arg === "--full") {
			out.scenario = "thinking-parallel";
			out.resumeProcess = true;
			out.websocketMode ??= "on";
			continue;
		}
		if (arg === "--scenario" && next) {
			out.scenario = next.trim();
			i += 1;
			continue;
		}
		if (arg.startsWith("--scenario=")) {
			out.scenario = arg.slice("--scenario=".length).trim();
			continue;
		}
		if (arg === "--websocket-mode" && next) {
			if (!SUPPORTED_WS_MODES.has(next)) {
				throw new Error(`Invalid --websocket-mode: ${next}`);
			}
			out.websocketMode = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--websocket-mode=")) {
			const val = arg.slice("--websocket-mode=".length);
			if (!SUPPORTED_WS_MODES.has(val)) {
				throw new Error(`Invalid --websocket-mode: ${val}`);
			}
			out.websocketMode = val;
			continue;
		}
		if (arg === "--verify-only" && next) {
			out.verifyOnlyDir = path.resolve(next);
			i += 1;
			continue;
		}
		if (arg.startsWith("--verify-only=")) {
			out.verifyOnlyDir = path.resolve(arg.slice("--verify-only=".length));
			continue;
		}
		if (arg === "--model" && next) {
			const [id, model] = parseOverridePair(next, "--model");
			out.modelOverrides[id] = model;
			i += 1;
			continue;
		}
		if (arg.startsWith("--model=")) {
			const [id, model] = parseOverridePair(
				arg.slice("--model=".length),
				"--model",
			);
			out.modelOverrides[id] = model;
			continue;
		}
		if (arg === "--reasoning" && next) {
			const [id, level] = parseOverridePair(next, "--reasoning");
			if (!SUPPORTED_REASONING_LEVELS.has(level)) {
				throw new Error(`Unsupported reasoning level for ${id}: ${level}`);
			}
			out.reasoningOverrides[id] = level;
			i += 1;
			continue;
		}
		if (arg.startsWith("--reasoning=")) {
			const [id, level] = parseOverridePair(
				arg.slice("--reasoning=".length),
				"--reasoning",
			);
			if (!SUPPORTED_REASONING_LEVELS.has(level)) {
				throw new Error(`Unsupported reasoning level for ${id}: ${level}`);
			}
			out.reasoningOverrides[id] = level;
			continue;
		}
		if (arg === "--artifacts-root" && next) {
			out.artifactsRoot = path.resolve(next);
			i += 1;
			continue;
		}
		if (arg.startsWith("--artifacts-root=")) {
			out.artifactsRoot = path.resolve(arg.slice("--artifacts-root=".length));
			continue;
		}
		if (arg === "--timeout-ms" && next) {
			const parsed = Number(next);
			if (!Number.isFinite(parsed) || parsed < 1000) {
				throw new Error(`Invalid --timeout-ms: ${next}`);
			}
			out.timeoutMs = parsed;
			i += 1;
			continue;
		}
		if (arg.startsWith("--timeout-ms=")) {
			const parsed = Number(arg.slice("--timeout-ms=".length));
			if (!Number.isFinite(parsed) || parsed < 1000) {
				throw new Error(`Invalid --timeout-ms: ${arg}`);
			}
			out.timeoutMs = parsed;
			continue;
		}
		if (arg === "--config" && next) {
			out.configPath = path.resolve(next);
			i += 1;
			continue;
		}
		if (arg.startsWith("--config=")) {
			out.configPath = path.resolve(arg.slice("--config=".length));
			continue;
		}
		if (arg === "-h" || arg === "--help") {
			printHelp();
			process.exit(0);
		}
		if (!arg.startsWith("-")) {
			const parts = arg
				.split(",")
				.map((v) => v.trim())
				.filter(Boolean);
			for (const part of parts) {
				if (part === "all") {
					out.allConfigured = true;
				} else {
					out.providers.push(part);
				}
			}
			continue;
		}
		throw new Error(`Unknown argument: ${arg}`);
	}

	if (out.providers.length > 0 && out.allConfigured) {
		throw new Error("Cannot combine --providers with --all-configured");
	}
	resolveScenario(out.scenario);

	return out;
};

const printHelp = () => {
	console.log("usage: bun run cache:audit [targets...|all] [options]");
	console.log("");
	console.log("examples:");
	console.log("  bun run cache:audit openai");
	console.log("  bun run cache:audit openai anthropic google --full");
	console.log("  bun run cache:audit all");
	console.log("  bun run cache:audit --dry-run");
	console.log("");
	console.log("options:");
	console.log(
		"  --providers <id1,id2,...>     Targets from config/providers.json (or pass as positional args)",
	);
	console.log(
		"  --all-configured              Run all default targets whose API key env var is set (or pass 'all')",
	);
	console.log(
		"  --full                        Preset: --scenario thinking-parallel --resume-process --websocket-mode on",
	);
	console.log(
		"  --no-build                    Skip Docker image rebuild when invoked via run-docker.sh",
	);
	console.log(
		"  --include-legacy              Include default_enabled=false targets (e.g. anthropic-legacy)",
	);
	console.log(
		`  --scenario <id>               Scenario (${Object.keys(SCENARIOS).join("|")}; default: mini-bugfix)`,
	);
	console.log(
		"  --websocket-mode <mode>       Set experimental.openai.websocket_mode (off|auto|on)",
	);
	console.log("  --model <id>=<model>          Override model for a target");
	console.log(
		"  --reasoning <id>=<level>      Override reasoning level (low|medium|high|xhigh|max)",
	);
	console.log(
		"  --resume-process              Run Turn 2 in a fresh runtime process via session.open",
	);
	console.log(
		"  --dry-run                     Print resolved target matrix and key presence without API calls",
	);
	console.log(
		"  --verify-only <log-dir>       Analyze an existing provider-log directory ($0)",
	);
	console.log(
		"  --config <path>               Custom providers catalog JSON path",
	);
	console.log(
		"  --artifacts-root <dir>        Output directory (default: tmp/prompt-cache-audit)",
	);
	console.log(
		"  --timeout-ms <ms>             Per-turn timeout in milliseconds (default: 300000)",
	);
};

export const hasAnyEnv = (envNames, env = process.env) =>
	envNames.some(
		(name) => typeof env[name] === "string" && env[name].trim().length > 0,
	);

export const resolveTargets = (catalog, options, env = process.env) => {
	const byId = new Map(catalog.targets.map((t) => [t.id, t]));
	let selected;
	if (options.providers.length > 0) {
		selected = options.providers.map((id) => {
			const entry = byId.get(id);
			if (!entry) {
				throw new Error(
					`Unknown target '${id}'. Available: ${catalog.targets.map((t) => t.id).join(", ")}`,
				);
			}
			return entry;
		});
	} else if (options.allConfigured) {
		selected = catalog.targets.filter(
			(t) =>
				(options.includeLegacy || t.default_enabled !== false) &&
				hasAnyEnv(t.api_key_envs, env),
		);
	} else {
		selected = catalog.targets.filter(
			(t) => options.includeLegacy || t.default_enabled !== false,
		);
	}

	return selected.map((target) => ({
		...target,
		model: options.modelOverrides[target.id] ?? target.model,
		reasoning: options.reasoningOverrides[target.id] ?? target.reasoning,
		replay_policy: target.replay_policy ?? "preserve",
		expect_reasoning: target.expect_reasoning ?? true,
		configured: hasAnyEnv(target.api_key_envs, env),
	}));
};

/**
 * Strips all provider API keys, base URLs, and `CODELIA_SANDBOX_ROOT` from
 * the inherited environment, then restores ONLY the active target's API keys
 * and base URL. Prevents `full-access` tool shells from seeing other
 * providers' credentials or being redirected outside `workdir`.
 */
export const buildTargetRuntimeEnv = (baseEnv, target, overrides = {}) => {
	const env = { ...baseEnv };
	for (const key of ALL_PROVIDER_API_KEY_ENVS) {
		delete env[key];
	}
	for (const key of ALL_PROVIDER_BASE_URL_ENVS) {
		delete env[key];
	}
	delete env.CODELIA_SANDBOX_ROOT;

	for (const key of target.api_key_envs ?? []) {
		if (typeof baseEnv[key] === "string" && baseEnv[key].trim().length > 0) {
			env[key] = baseEnv[key];
		}
	}
	for (const key of PROVIDER_BASE_URL_ENVS[target.provider] ?? []) {
		if (typeof baseEnv[key] === "string" && baseEnv[key].trim().length > 0) {
			env[key] = baseEnv[key];
		}
	}

	return { ...env, ...overrides };
};

/**
 * Strips all provider API keys, base URLs, and `CODELIA_SANDBOX_ROOT` before
 * running the fixture verifier (`bun test`) on agent-edited code.
 */
export const buildVerifierEnv = (baseEnv) => {
	const env = { ...baseEnv };
	for (const key of ALL_PROVIDER_API_KEY_ENVS) {
		delete env[key];
	}
	for (const key of ALL_PROVIDER_BASE_URL_ENVS) {
		delete env[key];
	}
	delete env.CODELIA_SANDBOX_ROOT;
	return env;
};

export const buildAuditRuntimeConfig = (target, options) => ({
	version: 1,
	model: {
		provider: target.provider,
		name: target.model,
		reasoning: target.reasoning,
	},
	...(options.websocketMode && target.provider === "openai"
		? {
				experimental: {
					openai: { websocket_mode: options.websocketMode },
				},
			}
		: {}),
});

export const isAuditRecordPassing = (rec) =>
	!rec.run_error &&
	rec.turn1?.status === "completed" &&
	rec.turn2?.status === "completed" &&
	rec.verifier?.task_passed === true &&
	rec.cache_report?.verdict === "PASS" &&
	(rec.cache_report?.summary?.missing_response_count ?? 0) === 0;

const verifyFixture = async (workdir, originalTestSha) => {
	const currentTestSha = await sha256File(
		path.join(workdir, "src/ledger.test.ts"),
	);
	const testFileUnmodified = currentTestSha === originalTestSha;
	let testsPassed = false;
	let verifierOutput = "";
	try {
		const { stdout, stderr } = await execFileAsync("bun", ["test"], {
			cwd: workdir,
			env: buildVerifierEnv(process.env),
			timeout: 30_000,
		});
		testsPassed = true;
		verifierOutput = `${stdout}\n${stderr}`.trim();
	} catch (error) {
		verifierOutput =
			`${error.stdout ?? ""}\n${error.stderr ?? ""}\n${error.message ?? ""}`.trim();
	}
	return {
		test_file_unmodified: testFileUnmodified,
		tests_passed: testsPassed,
		task_passed: testFileUnmodified && testsPassed,
		output_excerpt: verifierOutput.slice(0, 600),
	};
};

const runSingleTarget = async (target, batchDir, options, scenario) => {
	const targetDir = path.join(batchDir, target.id);
	const providerLogDir = path.join(targetDir, "provider-log");
	const isolatedRoot = path.join(
		os.tmpdir(),
		`codelia-cache-audit-${target.id}-${Date.now()}`,
	);
	await mkdir(isolatedRoot, { recursive: true });
	const workdir = path.join(isolatedRoot, "workdir");
	const workdirResume = scenario.resumeChangeCwd
		? path.join(isolatedRoot, "workdir-resumed")
		: workdir;
	const xdgConfig = path.join(isolatedRoot, "xdg-config");
	const xdgState = path.join(isolatedRoot, "xdg-state");
	const xdgCache = path.join(isolatedRoot, "xdg-cache");
	const configPath = path.join(isolatedRoot, "config.json");

	await mkdir(providerLogDir, { recursive: true });
	await mkdir(xdgConfig, { recursive: true });
	await mkdir(xdgState, { recursive: true });
	await mkdir(xdgCache, { recursive: true });
	await cp(FIXTURE_DIR, workdir, { recursive: true });
	if (scenario.resumeChangeCwd) {
		await cp(FIXTURE_DIR, workdirResume, { recursive: true });
	}

	const originalTestSha = await sha256File(
		path.join(workdir, "src/ledger.test.ts"),
	);
	await writeFile(
		configPath,
		`${JSON.stringify(buildAuditRuntimeConfig(target, options), null, 2)}\n`,
		"utf8",
	);

	const runtimeEnv = buildTargetRuntimeEnv(process.env, target, {
		CODELIA_LAYOUT: "xdg",
		CODELIA_CONFIG_PATH: configPath,
		XDG_CONFIG_HOME: xdgConfig,
		XDG_STATE_HOME: xdgState,
		XDG_CACHE_HOME: xdgCache,
		CODELIA_DEBUG: "provider-log",
		CODELIA_DEBUG_DIR: providerLogDir,
		CODELIA_BENCHMARK_MODE: "1",
	});

	const useResumeProcess = options.resumeProcess || scenario.resumeProcess;
	let turn1 = null;
	let turn2 = null;
	let verifier = null;
	let runError = null;

	try {
		const session1 = await startRuntimeSession({
			runtimeCmd: options.runtimeCmd,
			runtimeEntry: options.runtimeEntry,
			workdir,
			sandboxMode: options.sandboxMode,
			env: runtimeEnv,
			stderrFile: path.join(targetDir, "runtime-turn1.stderr.log"),
		});
		try {
			turn1 = await session1.runPrompt(scenario.turn1Prompt, options.timeoutMs);
			verifier = await verifyFixture(workdir, originalTestSha);

			if (!useResumeProcess && turn1.status === "completed") {
				turn2 = await session1.runPrompt(
					scenario.turn2Prompt,
					options.timeoutMs,
				);
			}
		} finally {
			await session1.close();
		}

		if (useResumeProcess && turn1?.status === "completed" && turn1.sessionId) {
			const session2 = await startRuntimeSession({
				runtimeCmd: options.runtimeCmd,
				runtimeEntry: options.runtimeEntry,
				workdir: workdirResume,
				sandboxMode: options.sandboxMode,
				env: runtimeEnv,
				stderrFile: path.join(targetDir, "runtime-turn2.stderr.log"),
			});
			try {
				await session2.openSession(turn1.sessionId);
				turn2 = await session2.runPrompt(
					scenario.turn2Prompt,
					options.timeoutMs,
				);
			} finally {
				await session2.close();
			}
		}
	} catch (error) {
		runError = error instanceof Error ? error.message : String(error);
	} finally {
		// Clean up ephemeral fixture workdir/state inside /tmp; logs stay in targetDir.
		await rm(isolatedRoot, { recursive: true, force: true });
	}

	const analysisPolicy = {
		replayPolicy: target.replay_policy ?? "preserve",
		expectReasoning:
			Boolean(scenario.expectReasoning) &&
			Boolean(target.expect_reasoning) &&
			target.replay_policy !== "strip",
	};
	const cacheReports = await analyzeProviderLogDir(
		providerLogDir,
		analysisPolicy,
	);
	const cacheReport =
		cacheReports.find((r) => r.provider === target.provider) ??
		cacheReports[0] ??
		null;

	const record = {
		target_id: target.id,
		scenario: scenario.id,
		provider: target.provider,
		model: target.model,
		reasoning: target.reasoning,
		replay_policy: analysisPolicy.replayPolicy,
		resume_process: useResumeProcess,
		websocket_mode: target.provider === "openai" ? options.websocketMode : null,
		run_error: runError,
		turn1,
		turn2,
		verifier,
		cache_report: cacheReport,
	};

	await writeFile(
		path.join(targetDir, "audit-report.json"),
		`${JSON.stringify(record, null, 2)}\n`,
		"utf8",
	);
	await writeFile(
		path.join(targetDir, "audit-report.md"),
		formatAuditMarkdown(cacheReports),
		"utf8",
	);
	return record;
};

export const formatBatchSummaryMarkdown = (records) => {
	const lines = [
		"# Cross-Provider Prompt Cache Audit Summary",
		"",
		"| Target | Provider | Model | Reasoning | Task Pass | Requests | Axes (P/R/C) | Turn 2+ Cache Hit | Verdict |",
		"| --- | --- | --- | --- | --- | ---: | --- | ---: | --- |",
	];
	for (const rec of records) {
		const summary = rec.cache_report?.summary;
		const axes = rec.cache_report?.axes;
		const taskCell = rec.run_error
			? "ERROR"
			: rec.verifier?.task_passed
				? "PASS"
				: "FAIL";
		const reqCount = summary?.request_count ?? 0;
		const axesCell = axes ? `${axes.prefix}/${axes.replay}/${axes.cache}` : "-";
		const hitPct = summary
			? `${(summary.turn2_plus_cache_read_ratio * 100).toFixed(1)}%`
			: "-";
		const verdict = rec.run_error
			? "RUN_ERROR"
			: (rec.cache_report?.verdict ?? "NO_DATA");
		lines.push(
			`| ${rec.target_id} | ${rec.provider} | ${rec.model} | ${rec.reasoning} | ${taskCell} | ${reqCount} | ${axesCell} | ${hitPct} | ${verdict} |`,
		);
	}
	lines.push("");
	return `${lines.join("\n")}\n`;
};

const main = async () => {
	const options = parseArgs(process.argv.slice(2));
	const scenario = resolveScenario(options.scenario);

	if (options.verifyOnlyDir) {
		const reports = await analyzeProviderLogDir(options.verifyOnlyDir);
		console.log(formatAuditMarkdown(reports));
		const failed =
			reports.length === 0 || reports.some((r) => r.verdict !== "PASS");
		process.exit(failed ? 1 : 0);
	}

	const catalog = JSON.parse(await readFile(options.configPath, "utf8"));
	const targets = resolveTargets(catalog, options);

	if (options.dryRun) {
		console.log(
			`# Prompt Cache Audit Dry-Run Matrix (scenario=${scenario.id})\n`,
		);
		console.log(
			"| Target | Provider | Model | Reasoning | Policy | Key Env Present |",
		);
		console.log("| --- | --- | --- | --- | --- | --- |");
		for (const t of targets) {
			console.log(
				`| ${t.id} | ${t.provider} | ${t.model} | ${t.reasoning} | ${t.replay_policy} | ${t.configured ? "yes" : `no (${t.api_key_envs.join("/")})`} |`,
			);
		}
		process.exit(0);
	}

	if (targets.length === 0) {
		console.error(
			"No audit targets selected (check --providers or set provider API key env vars with --all-configured).",
		);
		process.exit(2);
	}

	const missingKeys = targets.filter((t) => !t.configured);
	if (missingKeys.length > 0) {
		console.error(
			`Missing API key env vars for: ${missingKeys.map((t) => `${t.id} (${t.api_key_envs.join("/")})`).join(", ")}`,
		);
		process.exit(2);
	}

	const batchStamp = new Date().toISOString().replace(/[:.]/g, "-");
	const batchDir = path.join(options.artifactsRoot, batchStamp);
	await mkdir(batchDir, { recursive: true });

	const records = [];
	for (const target of targets) {
		console.error(
			`[cache-audit] running ${target.id} (scenario=${scenario.id}, ${target.provider}/${target.model}, reasoning=${target.reasoning}, policy=${target.replay_policy})...`,
		);
		const rec = await runSingleTarget(target, batchDir, options, scenario);
		records.push(rec);
		console.error(
			`[cache-audit] finished ${target.id}: task=${rec.verifier?.task_passed ? "PASS" : "FAIL"} verdict=${rec.run_error ? "RUN_ERROR" : (rec.cache_report?.verdict ?? "NO_DATA")}`,
		);
	}

	const summaryMd = formatBatchSummaryMarkdown(records);
	await writeFile(
		path.join(batchDir, "summary.json"),
		`${JSON.stringify({ timestamp_utc: new Date().toISOString(), scenario: scenario.id, records }, null, 2)}\n`,
		"utf8",
	);
	await writeFile(path.join(batchDir, "summary.md"), summaryMd, "utf8");
	console.log(summaryMd);
	console.error(`[cache-audit] artifacts written to ${batchDir}`);

	const hasFailure = records.some((rec) => !isAuditRecordPassing(rec));
	process.exit(hasFailure ? 1 : 0);
};

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
