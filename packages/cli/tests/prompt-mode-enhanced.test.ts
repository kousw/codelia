import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	extractJsonFromModelOutput,
	loadJsonSchemaOption,
	validateAgainstJsonSchema,
} from "../src/json-schema";
import {
	combinePromptAndStdin,
	parsePromptCliArgs,
} from "../src/prompt-options";

const CLI_ENTRY = path.join(import.meta.dir, "../src/index.ts");

const fakeHeadlessRuntime = `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const trace = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  methods: [],
  uiReplies: [],
};
let runSeq = 0;
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");

const scenario = process.env.SCENARIO ?? "basic";
const summary = {
  total_calls: 1,
  total_tokens: 150,
  total_input_tokens: 100,
  total_output_tokens: 50,
  total_output_reasoning_tokens: 0,
  total_cached_input_tokens: 0,
  total_cache_creation_tokens: 0,
  total_input_image_tokens: 0,
  cache_hit_calls: 0,
  cache_miss_calls: 1,
  cache_unknown_calls: 0,
  total_cost_usd: 0.0125,
  retry_count: 0,
  retry_wait_ms: 0,
  tool_calls: 1,
  tool_errors: 0,
  tool_exec_ms: 15,
  tool_approval_wait_ms: 0,
  compaction_count: 0,
  compaction_duration_ms: 0,
  by_model: {},
};

const flushTrace = () => {
  if (process.env.TRACE_FILE) {
    writeFileSync(process.env.TRACE_FILE, JSON.stringify(trace, null, 2));
  }
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (!msg.method && msg.id) {
    trace.uiReplies.push(msg);
    if (scenario === "approval-test" && trace.uiReplies.length === 3) {
      const run_id = "run-1";
      send({ method: "agent.event", params: { run_id, seq: 1, event: { type: "final", content: "Approvals processed" } } });
      send({ method: "run.summary", params: { run_id, duration_ms: 42, run: summary, session: summary } });
      send({ method: "run.status", params: { run_id, status: "completed" } });
      flushTrace();
    }
    return;
  }
  trace.methods.push({ method: msg.method, params: msg.params });
  flushTrace();
  switch (msg.method) {
    case "initialize":
      send({
        id: msg.id,
        result: {
          protocol_version: "0",
          server: { name: "fake-runtime", version: "0.1.0" },
          model_providers: ["openai", "anthropic", "openrouter"],
          sandbox_mode: { value: process.env.REPORTED_SANDBOX ?? "workspace-write", source: "cli" },
          server_capabilities: {
            supports_structured_approval: true,
            supports_text_delta: true,
            supports_session_open: true,
          },
        },
      });
      break;
    case "session.open":
      send({ id: msg.id, result: { session_id: msg.params.session_id } });
      break;
    case "model.list":
      send({
        id: msg.id,
        result: { provider: "openai", models: ["gpt-5"], current: "gpt-5" },
      });
      break;
    case "model.set":
      send({
        id: msg.id,
        result: {
          provider: msg.params.provider,
          name: msg.params.name,
          source: msg.params.scope ?? "session",
          ...(msg.params.reasoning ? { reasoning: msg.params.reasoning } : {}),
        },
      });
      break;
    case "run.start": {
      runSeq += 1;
      const run_id = "run-" + runSeq;
      const session_id = msg.params.session_id ?? "sess-new-1";
      send({ id: msg.id, result: { run_id, session_id } });

      if (scenario === "approval-test") {
        const uuid = "75b1341f-d51e-48d5-bb34-28c89ea14e07";
        send({
          id: "ui_1",
          method: "ui.pick.request",
          params: {
            run_id,
            approval: true,
            title: "Approve shell?",
            items: [
              { id: uuid + "/save_project", label: "Save" },
              { id: uuid + "/allow_once", label: "Allow once" },
            ],
          },
        });
        send({
          id: "ui_2",
          method: "ui.pick.request",
          params: {
            run_id,
            approval: true,
            escalation: "unsandboxed",
            title: "Run shell without sandbox?",
            items: [{ id: uuid + "/allow_once", label: "Run once without sandbox" }],
          },
        });
        send({
          id: "ui_3",
          method: "ui.pick.request",
          params: {
            run_id,
            approval: true,
            title: "Save this command allowance?",
            items: [{ id: uuid + "/save_project", label: "Save" }],
          },
        });
        return;
      }

      if (scenario === "budget-exceeded") {
        send({ method: "run.summary", params: { run_id, duration_ms: 25, run: summary, session: summary } });
        send({
          method: "run.status",
          params: {
            run_id,
            status: "error",
            message: "Run exceeded max_budget_usd limit ($0.0125 >= $0.0100)",
            error: {
              name: "BudgetExceededError",
              message: "Run exceeded max_budget_usd limit ($0.0125 >= $0.0100)",
              kind: "budget",
              code: "budget_exceeded",
            },
          },
        });
        return;
      }

      if (scenario === "schema-repair") {
        const reply = runSeq === 1 ? "not json at all" : '{\\"status\\":\\"ok\\",\\"count\\":2}';
        send({ method: "agent.event", params: { run_id, seq: 1, event: { type: "final", content: reply } } });
        send({ method: "run.summary", params: { run_id, duration_ms: 10, run: summary, session: summary } });
        send({ method: "run.status", params: { run_id, status: "completed" } });
        return;
      }

      if (scenario === "schema-fail") {
        send({ method: "agent.event", params: { run_id, seq: 1, event: { type: "final", content: '{"wrong":true}' } } });
        send({ method: "run.summary", params: { run_id, duration_ms: 10, run: summary, session: summary } });
        send({ method: "run.status", params: { run_id, status: "completed" } });
        return;
      }

      if (scenario === "stream") {
        send({ method: "agent.event", params: { run_id, seq: 0, event: { type: "text.delta", delta: "Chunk ", stream_id: "s1", index: 0 } } });
        send({ method: "agent.event", params: { run_id, seq: 1, event: { type: "tool_call", tool: "read", args: { file_path: "a.ts" }, tool_call_id: "tc-1" } } });
        send({ method: "agent.event", params: { run_id, seq: 2, event: { type: "tool_result", tool: "read", tool_call_id: "tc-1", result: "file contents" } } });
        send({ method: "run.metrics", params: { run_id, seq: 1, output_tokens_per_second: 50, cost_usd: 0.0125 } });
        send({ method: "agent.event", params: { run_id, seq: 3, event: { type: "final", content: "Streamed answer" } } });
        send({ method: "run.summary", params: { run_id, duration_ms: 33, run: summary, session: summary } });
        send({ method: "run.status", params: { run_id, status: "completed" } });
        return;
      }

      const finalText = process.env.FINAL_TEXT ?? ("Echo: " + msg.params.input.text);
      send({ method: "agent.event", params: { run_id, seq: 1, event: { type: "final", content: finalText } } });
      send({ method: "run.summary", params: { run_id, duration_ms: 19, run: summary, session: summary } });
      send({ method: "run.status", params: { run_id, status: "completed" } });
      break;
    }
  }
});
`;

describe("prompt-options & json-schema unit tests", () => {
	test("parses headless options and preserves flag-injection safety after -p", () => {
		expect(
			parsePromptCliArgs([
				"-p",
				"Review this",
				"--output-format",
				"stream-json",
				"--model",
				"anthropic/claude-sonnet-4",
				"--reasoning",
				"high",
				"--cwd",
				"/tmp",
				"--resume",
				"sess-1",
				"--max-turns",
				"5",
				"--max-budget-usd",
				"1.25",
				"--approval-policy",
				"approve-once",
				"--sandbox-mode",
				"workspace-write",
			]),
		).toEqual({
			inlinePrompt: "Review this",
			explicitStdin: false,
			outputFormat: "stream-json",
			model: "anthropic/claude-sonnet-4",
			reasoning: "high",
			cwd: "/tmp",
			resumeSessionId: "sess-1",
			maxTurns: 5,
			maxBudgetUsd: 1.25,
			approvalPolicy: "approve-once",
			sandboxMode: "workspace-write",
			harborShellApproval: false,
		});

		// Security invariant: token right after -p is prompt text, never a privilege flag.
		const injected = parsePromptCliArgs([
			"-p",
			"--approval-policy=approve-once",
		]);
		expect(injected.inlinePrompt).toBe("--approval-policy=approve-once");
		expect(injected.approvalPolicy).toBe("deny");

		// Explicit stdin modes
		expect(
			parsePromptCliArgs(["--output-format", "json", "-p"]).explicitStdin,
		).toBe(true);
		expect(
			parsePromptCliArgs(["-p", "-", "--output-format", "json"]).explicitStdin,
		).toBe(true);
		expect(combinePromptAndStdin("Review diff:", "+ const a = 1;")).toBe(
			"Review diff:\n\n+ const a = 1;",
		);
		expect(combinePromptAndStdin(undefined, "From stdin")).toBe("From stdin");
		expect(() => combinePromptAndStdin("", "   ")).toThrow(
			"Prompt is required via -p/--prompt or stdin",
		);
	});

	test("validates JSON Schema extraction, refs, and errors", () => {
		const schema = {
			type: "object",
			required: ["status", "items"],
			additionalProperties: false,
			$defs: {
				item: { type: "integer", minimum: 1 },
			},
			properties: {
				status: { enum: ["ok", "fail"] },
				items: { type: "array", items: { $ref: "#/$defs/item" }, minItems: 1 },
			},
		};
		const fenced = extractJsonFromModelOutput(
			'```json\n{"status": "ok", "items": [1, 2]}\n```',
		);
		expect(fenced.ok).toBe(true);
		if (fenced.ok) {
			expect(validateAgainstJsonSchema(fenced.value, schema)).toEqual([]);
		}

		const invalidErrors = validateAgainstJsonSchema(
			{ status: "bad", items: [0], extra: 1 },
			schema,
		);
		expect(invalidErrors.length).toBeGreaterThanOrEqual(3);
	});
});

describe("headless CLI integration", () => {
	const runCliFixture = async (
		args: string[],
		options: {
			stdin?: string;
			env?: Record<string, string>;
		} = {},
	) => {
		const root = await mkdtemp(path.join(tmpdir(), "codelia-headless-test-"));
		const runtimePath = path.join(root, "fake-runtime.mjs");
		const tracePath = path.join(root, "trace.json");
		await writeFile(runtimePath, fakeHeadlessRuntime);
		const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
			env: {
				PATH: process.env.PATH ?? "",
				CODELIA_RUNTIME_CMD: process.execPath,
				CODELIA_RUNTIME_ARGS: JSON.stringify(runtimePath),
				TRACE_FILE: tracePath,
				...(options.env ?? {}),
			},
			stdin:
				options.stdin !== undefined ? new Response(options.stdin) : "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		let trace: {
			argv: string[];
			cwd: string;
			methods: Array<{ method: string; params: Record<string, unknown> }>;
			uiReplies: Array<{ jsonrpc: string; id: string; result: unknown }>;
		} | null = null;
		try {
			trace = await Bun.file(tracePath).json();
		} catch {
			trace = null;
		}
		return {
			root,
			exitCode,
			stdout,
			stderr,
			trace,
			cleanup: () => rm(root, { recursive: true, force: true }),
		};
	};

	test("reads piped stdin alone and combined with inline prompt", async () => {
		const stdinOnly = await runCliFixture(["-p"], {
			stdin: "hello from pipe\n",
		});
		try {
			expect(stdinOnly.exitCode, stdinOnly.stderr).toBe(0);
			expect(stdinOnly.stdout.trim()).toBe("Echo: hello from pipe");
		} finally {
			await stdinOnly.cleanup();
		}

		const combined = await runCliFixture(["-p", "Review this:"], {
			stdin: "diff --git a/x b/x\n",
		});
		try {
			expect(combined.exitCode, combined.stderr).toBe(0);
			expect(combined.stdout.trim()).toBe(
				"Echo: Review this:\n\ndiff --git a/x b/x",
			);
		} finally {
			await combined.cleanup();
		}
	});

	test("outputs structured JSON with resume -> session.open before model.set, cwd, max-turns, and max-budget-usd", async () => {
		const targetCwd = await mkdtemp(path.join(tmpdir(), "codelia-cwd-"));
		const realCwd = await realpath(targetCwd);
		const run = await runCliFixture(
			[
				"-p",
				"Check repo",
				"--output-format",
				"json",
				"--cwd",
				targetCwd,
				"--resume",
				"sess-existing",
				"--model",
				"anthropic/claude-sonnet-4",
				"--reasoning",
				"high",
				"--max-turns",
				"4",
				"--max-budget-usd",
				"0.5",
				"--sandbox-mode",
				"readonly",
			],
			{ env: { REPORTED_SANDBOX: "readonly" } },
		);
		try {
			expect(run.exitCode, run.stderr).toBe(0);
			const payload = JSON.parse(run.stdout);
			expect(payload.schema_version).toBe(1);
			expect(payload.status).toBe("completed");
			expect(payload.session_id).toBe("sess-existing");
			expect(payload.cost_usd).toBe(0.0125);
			expect(payload.usage.total_tokens).toBe(150);
			expect(payload.model).toEqual({
				provider: "anthropic",
				name: "claude-sonnet-4",
				reasoning: "high",
			});
			expect(payload.sandbox_mode).toEqual({
				requested: "readonly",
				applied: "readonly",
			});
			expect(run.trace?.cwd).toBe(realCwd);
			expect(run.trace?.argv).toContain("--cwd");
			expect(run.trace?.argv).toContain(realCwd);
			const methodOrder = run.trace?.methods.map((m) => m.method);
			expect(methodOrder).toEqual([
				"initialize",
				"session.open",
				"model.list",
				"model.set",
				"run.start",
			]);
			const runStartParams = run.trace?.methods.find(
				(m) => m.method === "run.start",
			)?.params;
			expect(runStartParams?.max_steps).toBe(4);
			expect(runStartParams?.max_budget_usd).toBe(0.5);
		} finally {
			await run.cleanup();
			await rm(targetCwd, { recursive: true, force: true });
		}
	});

	test("streams NDJSON events in stream-json format", async () => {
		const run = await runCliFixture(
			["-p", "Stream please", "--output-format", "stream-json"],
			{ env: { SCENARIO: "stream" } },
		);
		try {
			expect(run.exitCode, run.stderr).toBe(0);
			const frames = run.stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { type: string });
			expect(frames.map((f) => f.type)).toEqual([
				"init",
				"delta",
				"event",
				"event",
				"metrics",
				"event",
				"result",
			]);
		} finally {
			await run.cleanup();
		}
	});

	test("enforces --approval-policy approve-once while denying unsandboxed escalation and rule saves", async () => {
		const run = await runCliFixture(
			[
				"-p",
				"Run safe tests",
				"--output-format",
				"stream-json",
				"--sandbox-mode",
				"workspace-write",
				"--approval-policy",
				"approve-once",
			],
			{ env: { SCENARIO: "approval-test" } },
		);
		try {
			expect(run.exitCode, run.stderr).toBe(0);
			expect(run.trace?.uiReplies).toEqual([
				{
					jsonrpc: "2.0",
					id: "ui_1",
					result: { ids: ["75b1341f-d51e-48d5-bb34-28c89ea14e07/allow_once"] },
				},
				{
					jsonrpc: "2.0",
					id: "ui_2",
					result: { ids: [] },
				},
				{
					jsonrpc: "2.0",
					id: "ui_3",
					result: { ids: [] },
				},
			]);
			const approvalEvents = run.stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.filter((frame) => frame.type === "approval");
			expect(approvalEvents.map((e) => [e.decision, e.reason])).toEqual([
				["allow_once", "approval_policy_approve_once"],
				["deny", "unsandboxed_escalation_denied"],
				["deny", "no_allow_once_choice"],
			]);
		} finally {
			await run.cleanup();
		}
	});

	test("handles --json-schema repair and schema failure, plus budget_exceeded", async () => {
		const schemaDir = await mkdtemp(path.join(tmpdir(), "codelia-schema-"));
		const schemaFile = path.join(schemaDir, "out.schema.json");
		const schema = {
			type: "object",
			required: ["status", "count"],
			properties: {
				status: { const: "ok" },
				count: { type: "integer", minimum: 1 },
			},
			additionalProperties: false,
		};
		await writeFile(schemaFile, JSON.stringify(schema));
		expect(await loadJsonSchemaOption(`@${schemaFile}`)).toEqual(schema);

		const repaired = await runCliFixture(
			[
				"-p",
				"Produce json",
				"--output-format",
				"json",
				"--json-schema",
				`@${schemaFile}`,
			],
			{ env: { SCENARIO: "schema-repair" } },
		);
		try {
			expect(repaired.exitCode, repaired.stderr).toBe(0);
			const payload = JSON.parse(repaired.stdout);
			expect(payload.structured_output).toEqual({ status: "ok", count: 2 });
			expect(payload.result).toBe('{"status":"ok","count":2}');
		} finally {
			await repaired.cleanup();
		}

		const failed = await runCliFixture(
			[
				"-p",
				"Produce json",
				"--output-format",
				"json",
				"--json-schema",
				JSON.stringify(schema),
			],
			{ env: { SCENARIO: "schema-fail" } },
		);
		try {
			expect(failed.exitCode).toBe(1);
			const payload = JSON.parse(failed.stdout);
			expect(payload.is_error).toBe(true);
			expect(payload.termination_reason).toBe("schema_validation_failed");
		} finally {
			await failed.cleanup();
			await rm(schemaDir, { recursive: true, force: true });
		}

		const budget = await runCliFixture(
			[
				"-p",
				"Spend money",
				"--output-format",
				"json",
				"--max-budget-usd",
				"0.01",
			],
			{ env: { SCENARIO: "budget-exceeded" } },
		);
		try {
			expect(budget.exitCode).toBe(1);
			const payload = JSON.parse(budget.stdout);
			expect(payload.termination_reason).toBe("budget_exceeded");
			expect(payload.error.info.code).toBe("budget_exceeded");
		} finally {
			await budget.cleanup();
		}
	});
});
