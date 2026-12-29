#!/usr/bin/env node

import { spawn } from "node:child_process";
import {
	copyFile,
	mkdir,
	readdir,
	readFile,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
	parseSandboxOption,
	sandboxModeForLegacyApproval,
} from "./sandbox-mode.mjs";

const nowIso = () => new Date().toISOString();

const SUPPORTED_REASONING_LEVELS = new Set([
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);
const SUPPORTED_EXPERIMENTAL_OPENAI_WEBSOCKET_MODES = new Set([
	"off",
	"auto",
	"on",
]);

const parseArgs = (argv) => {
	const out = {
		prompt: "",
		approvalMode: undefined,
		sandboxMode: undefined,
		artifactsRoot: path.resolve("tmp/terminal-bench"),
		datasetId: "terminal-bench/terminal-bench@4.1.0",
		taskId: undefined,
		modelProvider: undefined,
		modelName: undefined,
		reasoning: undefined,
		experimentalOpenaiWebsocketMode: undefined,
		runtimeCmd: process.env.CODELIA_TERMINAL_BENCH_RUNTIME_CMD ?? "bun",
		runtimeArgs:
			process.env.CODELIA_TERMINAL_BENCH_RUNTIME_ARGS ??
			"packages/runtime/src/index.ts",
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = argv[i + 1];
		if (arg === "--prompt") {
			out.prompt = next ?? "";
			i += 1;
			continue;
		}
		if (arg.startsWith("--prompt=")) {
			out.prompt = arg.slice("--prompt=".length);
			continue;
		}
		const sandboxOption = parseSandboxOption(arg, next);
		if (sandboxOption) {
			out[sandboxOption.key] = sandboxOption.value;
			if (sandboxOption.consumesNext) i += 1;
			continue;
		}
		if (arg === "--artifacts-root") {
			out.artifactsRoot = path.resolve(next ?? "");
			i += 1;
			continue;
		}
		if (arg.startsWith("--artifacts-root=")) {
			out.artifactsRoot = path.resolve(arg.slice("--artifacts-root=".length));
			continue;
		}
		if (arg === "--dataset") {
			out.datasetId = next ?? out.datasetId;
			i += 1;
			continue;
		}
		if (arg.startsWith("--dataset=")) {
			out.datasetId = arg.slice("--dataset=".length);
			continue;
		}
		if (arg === "--task-id") {
			out.taskId = next ?? undefined;
			i += 1;
			continue;
		}
		if (arg.startsWith("--task-id=")) {
			out.taskId = arg.slice("--task-id=".length);
			continue;
		}
		if (arg === "--model-provider") {
			out.modelProvider = next ?? undefined;
			i += 1;
			continue;
		}
		if (arg.startsWith("--model-provider=")) {
			out.modelProvider = arg.slice("--model-provider=".length);
			continue;
		}
		if (arg === "--model-name") {
			out.modelName = next ?? undefined;
			i += 1;
			continue;
		}
		if (arg.startsWith("--model-name=")) {
			out.modelName = arg.slice("--model-name=".length);
			continue;
		}
		if (arg === "--reasoning") {
			out.reasoning = next ?? undefined;
			i += 1;
			continue;
		}
		if (arg.startsWith("--reasoning=")) {
			out.reasoning = arg.slice("--reasoning=".length);
			continue;
		}
		if (arg === "--experimental-openai-websocket-mode") {
			out.experimentalOpenaiWebsocketMode = next ?? undefined;
			i += 1;
			continue;
		}
		if (arg.startsWith("--experimental-openai-websocket-mode=")) {
			out.experimentalOpenaiWebsocketMode = arg.slice(
				"--experimental-openai-websocket-mode=".length,
			);
			continue;
		}
		if (arg === "--runtime-cmd") {
			out.runtimeCmd = next ?? out.runtimeCmd;
			i += 1;
			continue;
		}
		if (arg.startsWith("--runtime-cmd=")) {
			out.runtimeCmd = arg.slice("--runtime-cmd=".length);
			continue;
		}
		if (arg === "--runtime-args") {
			out.runtimeArgs = next ?? out.runtimeArgs;
			i += 1;
			continue;
		}
		if (arg.startsWith("--runtime-args=")) {
			out.runtimeArgs = arg.slice("--runtime-args=".length);
			continue;
		}
		if (arg === "-h" || arg === "--help") {
			printHelp();
			process.exit(0);
		}
	}

	if (!out.prompt || out.prompt.trim().length === 0) {
		throw new Error("--prompt is required");
	}
	const hasProvider = !!(
		out.modelProvider && out.modelProvider.trim().length > 0
	);
	const hasName = !!(out.modelName && out.modelName.trim().length > 0);
	if (hasProvider !== hasName) {
		throw new Error(
			"--model-provider and --model-name must be provided together",
		);
	}

	if (typeof out.reasoning === "string") {
		const normalized = out.reasoning.trim().toLowerCase();
		if (!normalized) {
			out.reasoning = undefined;
		} else if (!SUPPORTED_REASONING_LEVELS.has(normalized)) {
			throw new Error("--reasoning must be one of: low|medium|high|xhigh|max");
		} else {
			out.reasoning = normalized;
		}
	}

	if (typeof out.experimentalOpenaiWebsocketMode === "string") {
		const normalized = out.experimentalOpenaiWebsocketMode.trim().toLowerCase();
		if (!normalized) {
			out.experimentalOpenaiWebsocketMode = undefined;
		} else if (!SUPPORTED_EXPERIMENTAL_OPENAI_WEBSOCKET_MODES.has(normalized)) {
			throw new Error(
				"--experimental-openai-websocket-mode must be one of: off|auto|on",
			);
		} else {
			out.experimentalOpenaiWebsocketMode = normalized;
		}
	}

	const hasAdditionalOverrides = !!(
		out.reasoning || out.experimentalOpenaiWebsocketMode
	);
	if (hasAdditionalOverrides && !hasProvider) {
		throw new Error(
			"--reasoning and --experimental-openai-websocket-mode require --model-provider and --model-name",
		);
	}

	return out;
};

const printHelp = () => {
	console.log("usage: run-benchmark.mjs --prompt <text> [options]");
	console.log("");
	console.log("options:");
	console.log(
		"  --sandbox-mode <readonly|workspace-write|full-access>  (default: workspace-write)",
	);
	console.log(
		"  --approval-mode <minimal|trusted|full-access>  (legacy; does not disable isolation)",
	);
	console.log(
		"  --artifacts-root <path>                         (default: tmp/terminal-bench)",
	);
	console.log(
		"  --dataset <id>                                  (default: terminal-bench/terminal-bench@4.1.0)",
	);
	console.log("  --task-id <id>");
	console.log("  --model-provider <name>");
	console.log("  --model-name <name>");
	console.log("  --reasoning <low|medium|high|xhigh|max>");
	console.log("  --experimental-openai-websocket-mode <off|auto|on>");
	console.log(
		"  --runtime-cmd <cmd>                             (default: bun)",
	);
	console.log(
		"  --runtime-args <args>                           (default: packages/runtime/src/index.ts)",
	);
};

const splitArgs = (value) => {
	const out = [];
	let current = "";
	let quote = null;
	let escaping = false;
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i];
		if (escaping) {
			current += ch;
			escaping = false;
			continue;
		}
		if (ch === "\\" && quote !== "single") {
			escaping = true;
			continue;
		}
		if (quote === "single") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (quote === "double") {
			if (ch === '"') quote = null;
			else current += ch;
			continue;
		}
		if (ch === "'") {
			quote = "single";
			continue;
		}
		if (ch === '"') {
			quote = "double";
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				out.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current.length > 0) out.push(current);
	return out;
};

const buildModelOverrideConfig = ({
	provider,
	name,
	reasoning,
	experimentalOpenaiWebsocketMode,
}) => {
	if (!provider || !name) {
		throw new Error(
			"provider and name are required when building model override config",
		);
	}
	const config = {
		version: 1,
		model: {
			provider,
			name,
			...(reasoning ? { reasoning } : {}),
		},
	};
	if (experimentalOpenaiWebsocketMode) {
		config.experimental = {
			openai: {
				websocket_mode: experimentalOpenaiWebsocketMode,
			},
		};
	}
	return config;
};

const writeModelOverrideConfig = async (
	runDir,
	{ provider, name, reasoning, experimentalOpenaiWebsocketMode },
) => {
	const hasModelOverride = provider && name;
	const hasAdditionalOverride = reasoning || experimentalOpenaiWebsocketMode;
	if (!hasModelOverride && !hasAdditionalOverride) return null;
	if (!hasModelOverride) {
		throw new Error(
			"--reasoning and --experimental-openai-websocket-mode require --model-provider and --model-name",
		);
	}
	const configDir = path.join(runDir, "config");
	await mkdir(configDir, { recursive: true });
	const configPath = path.join(configDir, "benchmark-config.json");
	const config = buildModelOverrideConfig({
		provider,
		name,
		reasoning,
		experimentalOpenaiWebsocketMode,
	});
	await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	return configPath;
};

const resolveStorageSessionsDir = () => {
	const layout = (process.env.CODELIA_LAYOUT ?? "home").toLowerCase();
	const home = os.homedir();
	if (layout === "xdg") {
		const stateRoot =
			process.env.XDG_STATE_HOME ?? path.join(home, ".local", "state");
		return path.join(stateRoot, "codelia", "sessions");
	}
	return path.join(home, ".codelia", "sessions");
};

const findRunLogFile = async (sessionsDir, runId) => {
	const walk = async (dir) => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return null;
		}
		for (const entry of entries) {
			const name = String(entry.name);
			if (
				[
					"messages",
					"state",
					"contexts",
					"diagnostics",
					"active-runs",
				].includes(name)
			)
				continue;
			const absolute = path.join(dir, name);
			if (entry.isDirectory()) {
				const found = await walk(absolute);
				if (found) return found;
				continue;
			}
			if (
				entry.isFile() &&
				(name === `${runId}.jsonl` || name === `${runId}.jsonl.gz`)
			) {
				return absolute;
			}
		}
		return null;
	};
	return walk(sessionsDir);
};

const parseSessionJsonl = async (filePath) => {
	const data = await readFile(filePath);
	const raw = (filePath.endsWith(".gz") ? gunzipSync(data) : data).toString(
		"utf8",
	);
	const out = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			// ignore malformed lines
		}
	}
	return out;
};

const asRecord = (value) =>
	typeof value === "object" && value !== null ? value : null;

const asString = (value) =>
	typeof value === "string" && value.trim().length > 0 ? value : undefined;

const stringifyContent = (value) => {
	if (typeof value === "string") return value;
	if (value == null) return "";
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
};

const normalizeTimestamp = (value) => {
	const raw = asString(value);
	if (!raw) return undefined;
	const date = new Date(raw);
	if (Number.isNaN(date.getTime())) return raw;
	return date.toISOString();
};

const extractInputText = (input) => {
	const direct = asRecord(input);
	if (!direct) return asString(input);
	if (direct.type === "text") return asString(direct.text);
	return stringifyContent(direct);
};

const extractModelName = (record) => {
	const model = asRecord(record?.model);
	return asString(model?.name) ?? asString(model?.id);
};

const extractSessionId = (header, runStart, fallbackRunId) =>
	asString(header?.session_id) ??
	asString(runStart?.session_id) ??
	asString(asRecord(runStart?.output)?.session_id) ??
	fallbackRunId;

const pushTextStep = (steps, nextStepId, source, message, timestamp, extra) => {
	if (!message?.trim()) return;
	steps.push({
		step_id: nextStepId(),
		...(timestamp ? { timestamp } : {}),
		source,
		message,
		...(extra ? { extra } : {}),
	});
};

const getOrCreateToolStep = (steps, nextStepId, callId, timestamp) => {
	const existing = steps.find((step) =>
		step.tool_calls?.some((call) => call.tool_call_id === callId),
	);
	if (existing) return existing;
	const step = {
		step_id: nextStepId(),
		...(timestamp ? { timestamp } : {}),
		source: "agent",
		message: "",
		tool_calls: [],
	};
	steps.push(step);
	return step;
};

const extractUsageMetrics = (records) =>
	records
		.map((record) => asRecord(asRecord(record.output)?.usage))
		.filter(Boolean)
		.reduce(
			(acc, usage) => {
				acc.total_prompt_tokens += Number(usage.input_tokens ?? 0);
				acc.total_completion_tokens += Number(usage.output_tokens ?? 0);
				acc.total_cached_tokens += Number(
					usage.input_cached_tokens ??
						asRecord(usage.input_tokens_details)?.cached_tokens ??
						0,
				);
				return acc;
			},
			{
				total_prompt_tokens: 0,
				total_completion_tokens: 0,
				total_cached_tokens: 0,
			},
		);

const toAtif = (records, runId) => {
	const header = records.find((record) => record.type === "header");
	const runStart = records.find((record) => record.type === "run.start");
	const modelName = extractModelName(header);
	const steps = [];
	let nextId = 1;
	const nextStepId = () => nextId++;

	pushTextStep(
		steps,
		nextStepId,
		"user",
		extractInputText(asRecord(runStart?.input)),
		normalizeTimestamp(runStart?.ts),
		{ source_record: "run.start" },
	);

	for (const record of records) {
		if (record.type !== "agent.event") continue;
		const event = asRecord(record.event);
		if (!event) continue;
		const timestamp = normalizeTimestamp(record.ts);

		if (event.type === "text") {
			pushTextStep(
				steps,
				nextStepId,
				"agent",
				asString(event.content),
				timestamp,
				{ source_record: "agent.event.text" },
			);
			continue;
		}
		if (event.type === "reasoning") {
			const content = asString(event.content);
			if (!content) continue;
			steps.push({
				step_id: nextStepId(),
				...(timestamp ? { timestamp } : {}),
				source: "agent",
				message: "",
				reasoning_content: content,
				extra: { source_record: "agent.event.reasoning" },
			});
			continue;
		}
		if (event.type === "tool_call") {
			const callId =
				asString(event.tool_call_id) ?? `tool_call_${String(steps.length + 1)}`;
			const step = getOrCreateToolStep(steps, nextStepId, callId, timestamp);
			step.tool_calls ??= [];
			step.tool_calls.push({
				tool_call_id: callId,
				function_name: asString(event.tool) ?? "unknown",
				arguments: asRecord(event.args) ?? {},
			});
			continue;
		}
		if (event.type === "tool_result") {
			const callId = asString(event.tool_call_id);
			const step = callId
				? getOrCreateToolStep(steps, nextStepId, callId, timestamp)
				: {
						step_id: nextStepId(),
						...(timestamp ? { timestamp } : {}),
						source: "agent",
						message: "",
					};
			if (!callId) steps.push(step);
			step.observation ??= { results: [] };
			step.observation.results.push({
				...(callId ? { source_call_id: callId } : {}),
				content: stringifyContent(event.result),
			});
			continue;
		}
		if (event.type === "final") {
			pushTextStep(
				steps,
				nextStepId,
				"agent",
				asString(event.content),
				timestamp,
				{ source_record: "agent.event.final" },
			);
		}
	}

	if (steps.length === 0) {
		steps.push({
			step_id: nextStepId(),
			source: "user",
			message: "(no prompt captured)",
			extra: { source_record: "fallback" },
		});
	}

	const compactUsage = records.filter((record) => record.type === "llm.usage");
	const compactSequences = new Set(compactUsage.map((record) => record.seq));
	const usage = extractUsageMetrics([
		...compactUsage,
		...records.filter(
			(record) =>
				record.type === "llm.response" && !compactSequences.has(record.seq),
		),
	]);

	return {
		schema_version: "ATIF-v1.6",
		session_id: extractSessionId(header, runStart, runId),
		agent: {
			name: "codelia",
			version: "unknown",
			...(modelName ? { model_name: modelName } : {}),
		},
		steps,
		final_metrics: {
			...usage,
			total_steps: steps.length,
		},
		extra: {
			run_id: runId,
			source: "codelia-session-jsonl",
			conversion: "session-records-to-atif-v1.6",
		},
	};
};

const run = async () => {
	const options = parseArgs(process.argv.slice(2));
	const runtimeArgs = splitArgs(options.runtimeArgs);
	if (
		runtimeArgs.some((arg) => /^--(?:sandbox|approval)-mode(?:=|$)/u.test(arg))
	) {
		throw new Error(
			"Specify --sandbox-mode or --approval-mode on run-benchmark.mjs, outside --runtime-args",
		);
	}
	if (runtimeArgs.length === 0) {
		runtimeArgs.push("packages/runtime/src/index.ts");
	}
	const requestedSandbox =
		options.sandboxMode ??
		sandboxModeForLegacyApproval(options.approvalMode) ??
		"workspace-write";
	runtimeArgs.push("--sandbox-mode", requestedSandbox);
	const startedAtMs = Date.now();
	const runStamp = nowIso()
		.replaceAll(":", "-")
		.replaceAll(".", "-")
		.replaceAll("Z", "Z-run");
	const runDir = path.join(options.artifactsRoot, runStamp);
	const rawDir = path.join(runDir, "raw");
	const atifDir = path.join(runDir, "atif");
	await mkdir(rawDir, { recursive: true });
	await mkdir(atifDir, { recursive: true });

	console.error(`[terminal-bench] starting run`);
	console.error(`[terminal-bench] artifacts: ${runDir}`);
	console.error(
		`[terminal-bench] model: ${options.modelProvider ?? "(default provider)"}/${options.modelName ?? "(default model)"}`,
	);
	console.error(
		`[terminal-bench] reasoning: ${options.reasoning ?? "(default)"}`,
	);
	console.error(
		`[terminal-bench] experimental.openai.websocket_mode: ${options.experimentalOpenaiWebsocketMode ?? "(default)"}`,
	);

	const modelOverrideConfigPath = await writeModelOverrideConfig(runDir, {
		provider: options.modelProvider,
		name: options.modelName,
		reasoning: options.reasoning,
		experimentalOpenaiWebsocketMode: options.experimentalOpenaiWebsocketMode,
	});

	const runtimeEnv = {
		...process.env,
		CODELIA_BENCHMARK_MODE: "1",
	};
	if (modelOverrideConfigPath) {
		runtimeEnv.CODELIA_CONFIG_PATH = modelOverrideConfigPath;
		console.error(
			`[terminal-bench] config override: ${modelOverrideConfigPath}`,
		);
	}

	console.error(
		`[terminal-bench] runtime: ${options.runtimeCmd} ${runtimeArgs.join(" ")}`,
	);

	const child = spawn(options.runtimeCmd, runtimeArgs, {
		stdio: ["pipe", "pipe", "pipe"],
		env: runtimeEnv,
	});

	let stdoutRaw = "";
	let stderrRaw = "";
	let parseBuffer = "";
	let runId = null;
	let sandboxMode = null;
	let finalText = "";
	let terminalStatus = null;
	let terminalMessage = null;
	let lastRunStatus = null;
	let processError = null;

	const pending = new Map();
	const failAll = (error) => {
		if (processError) return;
		processError = error;
		for (const handler of pending.values()) {
			handler.reject(error);
		}
		pending.clear();
	};

	const waitResponse = (id) =>
		new Promise((resolve, reject) => {
			if (processError) {
				reject(processError);
				return;
			}
			pending.set(id, { resolve, reject });
		});

	const sendRequest = (message) => {
		if (processError) throw processError;
		child.stdin.write(`${JSON.stringify(message)}\n`);
	};

	child.on("error", (error) => {
		failAll(error instanceof Error ? error : new Error(String(error)));
	});
	child.on("close", (code, signal) => {
		if (terminalStatus) return;
		failAll(
			new Error(
				`runtime exited early (code=${String(code)} signal=${String(signal)})`,
			),
		);
	});
	child.stdin.on("error", (error) => {
		failAll(error instanceof Error ? error : new Error(String(error)));
	});

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdoutRaw += chunk;
		parseBuffer += chunk;
		let idx = parseBuffer.indexOf("\n");
		while (idx >= 0) {
			const line = parseBuffer.slice(0, idx).trim();
			parseBuffer = parseBuffer.slice(idx + 1);
			if (line.length > 0) {
				try {
					const parsed = JSON.parse(line);
					if (
						parsed &&
						typeof parsed === "object" &&
						"id" in parsed &&
						!parsed.method
					) {
						const key = String(parsed.id);
						const waiter = pending.get(key);
						if (waiter) {
							pending.delete(key);
							if (
								key === "run-1" &&
								typeof parsed.result?.run_id === "string"
							) {
								runId = parsed.result.run_id;
							}
							waiter.resolve(parsed);
						}
					}
					if (parsed?.method === "run.status") {
						const p = parsed.params ?? {};
						if (runId && p.run_id === runId) {
							const status = typeof p.status === "string" ? p.status : null;
							if (status && status !== lastRunStatus) {
								lastRunStatus = status;
								console.error(`[terminal-bench] run.status: ${status}`);
							}
							if (
								status === "completed" ||
								status === "error" ||
								status === "cancelled"
							) {
								terminalStatus = status;
								terminalMessage =
									typeof p.message === "string" ? p.message : null;
							}
						}
					}
					if (parsed?.method === "run.end") {
						const p = parsed.params ?? {};
						if (runId && p.run_id === runId && typeof p.final === "string") {
							finalText = p.final;
						}
					}
					if (parsed?.method === "agent.event") {
						const p = parsed.params ?? {};
						if (runId && p.run_id === runId) {
							const event = p.event ?? {};
							if (event.type === "final" && typeof event.content === "string") {
								finalText = event.content;
							}
						}
					}
				} catch {
					// ignore parser failures
				}
			}
			idx = parseBuffer.indexOf("\n");
		}
	});

	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderrRaw += chunk;
	});

	try {
		sendRequest({
			jsonrpc: "2.0",
			id: "init-1",
			method: "initialize",
			params: {
				protocol_version: "0",
				client: { name: "codelia-terminal-bench", version: "0.1.0" },
				client_mode: "headless",
				ui_capabilities: {
					supports_confirm: false,
					supports_prompt: false,
					supports_pick: false,
				},
			},
		});
		const initRes = await waitResponse("init-1");
		if (initRes.error) {
			throw new Error(`initialize failed: ${initRes.error.message}`);
		}
		sandboxMode = initRes.result?.sandbox_mode?.value ?? null;
		console.error("[terminal-bench] initialize: ok");

		sendRequest({
			jsonrpc: "2.0",
			id: "run-1",
			method: "run.start",
			params: {
				input: { type: "text", text: options.prompt },
			},
		});
		const runRes = await waitResponse("run-1");
		if (runRes.error) {
			throw new Error(`run.start failed: ${runRes.error.message}`);
		}
		if (!runId) {
			throw new Error("run.start did not return run_id");
		}

		await new Promise((resolve, reject) => {
			const timer = setInterval(() => {
				if (terminalStatus) {
					clearInterval(timer);
					resolve();
					return;
				}
				if (processError) {
					clearInterval(timer);
					reject(processError);
				}
			}, 50);
		});
	} catch (error) {
		await writeFile(
			path.join(rawDir, "runtime-stdout.ndjson"),
			stdoutRaw,
			"utf8",
		);
		await writeFile(path.join(rawDir, "runtime-stderr.log"), stderrRaw, "utf8");
		throw error;
	} finally {
		if (!child.killed) {
			child.kill();
		}
	}

	await writeFile(
		path.join(rawDir, "runtime-stdout.ndjson"),
		stdoutRaw,
		"utf8",
	);
	await writeFile(path.join(rawDir, "runtime-stderr.log"), stderrRaw, "utf8");

	const sessionsDir = resolveStorageSessionsDir();
	const runLogPath = runId ? await findRunLogFile(sessionsDir, runId) : null;
	let atifPath = null;
	if (runLogPath && runId) {
		const copiedSessionLog = path.join(rawDir, `${runId}.jsonl`);
		if (runLogPath.endsWith(".gz"))
			await writeFile(copiedSessionLog, gunzipSync(await readFile(runLogPath)));
		else await copyFile(runLogPath, copiedSessionLog);
		const records = await parseSessionJsonl(runLogPath);
		const atif = toAtif(records, runId);
		atifPath = path.join(atifDir, "trajectory.json");
		await writeFile(atifPath, `${JSON.stringify(atif, null, 2)}\n`, "utf8");
	}

	const summary = {
		run_id: runId,
		status: terminalStatus ?? "error",
		message: terminalMessage,
		final: finalText,
		duration_ms: Date.now() - startedAtMs,
	};
	await writeFile(
		path.join(runDir, "summary.json"),
		`${JSON.stringify(summary, null, 2)}\n`,
		"utf8",
	);

	const metadata = {
		timestamp_utc: nowIso(),
		dataset_id: options.datasetId,
		task_id: options.taskId,
		model_provider: options.modelProvider,
		model_name: options.modelName,
		model_reasoning: options.reasoning,
		experimental_openai_websocket_mode: options.experimentalOpenaiWebsocketMode,
		model_override_config_path: modelOverrideConfigPath,
		approval_mode: options.approvalMode ?? null,
		sandbox_mode_requested: requestedSandbox,
		sandbox_mode: sandboxMode,
		sandbox_backend: sandboxMode === "full-access" ? "none" : null,
		run_id: runId,
		run_log_path: runLogPath,
		atif_path: atifPath,
		runtime_cmd: options.runtimeCmd,
		runtime_args: runtimeArgs,
		runtime_config_path: runtimeEnv.CODELIA_CONFIG_PATH,
		exit_status: terminalStatus ?? "error",
		prompt_chars: options.prompt.length,
	};
	await writeFile(
		path.join(runDir, "run-metadata.json"),
		`${JSON.stringify(metadata, null, 2)}\n`,
		"utf8",
	);

	if (summary.status === "completed") {
		if (finalText.trim()) {
			console.log(finalText);
		}
		console.error(`[terminal-bench] artifacts: ${runDir}`);
		return 0;
	}

	if (terminalMessage) {
		console.error(terminalMessage);
	}
	console.error(`[terminal-bench] artifacts: ${runDir}`);
	return summary.status === "cancelled" ? 130 : 1;
};

run()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error) => {
		console.error(
			`[terminal-bench] failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	});
