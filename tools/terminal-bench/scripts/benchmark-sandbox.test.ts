import { expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const fakeRuntime = [
	'import { createInterface } from "node:readline";',
	'const sandbox = process.argv[process.argv.indexOf("--sandbox-mode") + 1];',
	'const write = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));',
	'createInterface({ input: process.stdin }).on("line", (line) => {',
	"  const { id, method, params } = JSON.parse(line);",
	'  if (method === "initialize" && params.client_mode !== "headless") throw Error("expected headless mode");',
	'  if (method === "initialize") write({ id, result: { sandbox_mode: { value: sandbox } } });',
	'  if (method === "run.start") {',
	'    write({ id, result: { run_id: "fixture" } });',
	'    write({ method: "run.status", params: { run_id: "fixture", status: "completed" } });',
	"  }",
	"});",
].join("\n");

const runScript = async (argv: string[], root: string) => {
	const result = Bun.spawn(argv, {
		env: {
			PATH: process.env.PATH,
			CODELIA_LAYOUT: "xdg",
			XDG_STATE_HOME: path.join(root, "state"),
			CODELIA_SANDBOX_MODE: "full-access",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		result.exited,
		new Response(result.stdout).text(),
		new Response(result.stderr).text(),
	]);
	expect(exitCode, stdout + stderr).toBe(0);
};

test.each([
	{ args: [], legacy: null, expected: "workspace-write", useLocalScript: true },
	{
		args: ["--sandbox-mode=full-access"],
		legacy: null,
		expected: "full-access",
	},
	{
		args: ["--approval-mode", "full-access"],
		legacy: "full-access",
		expected: "workspace-write",
	},
	{
		args: ["--approval-mode=minimal"],
		legacy: "minimal",
		expected: "readonly",
	},
	{
		args: ["--approval-mode=full-access", "--sandbox-mode", "readonly"],
		legacy: "full-access",
		expected: "readonly",
	},
])(
	"the headless harness records the mode it launches ($expected)",
	async ({ args, legacy, expected, useLocalScript }) => {
		const root = await mkdtemp(path.join(tmpdir(), "codelia-bench-mode-"));
		try {
			const runtime = path.join(root, "runtime.mjs");
			const artifacts = path.join(root, "artifacts");
			await writeFile(runtime, fakeRuntime);
			const launcher =
				useLocalScript && process.platform !== "win32"
					? ["bash", path.join(import.meta.dir, "run-local.sh")]
					: [process.execPath, path.join(import.meta.dir, "run-benchmark.mjs")];
			await runScript(
				[
					...launcher,
					"--prompt",
					"Fixture task.",
					"--runtime-cmd",
					process.execPath,
					"--runtime-args",
					JSON.stringify(runtime),
					"--artifacts-root",
					artifacts,
					...args,
				],
				root,
			);
			const [run] = await readdir(artifacts);
			const metadata = await Bun.file(
				path.join(artifacts, run, "run-metadata.json"),
			).json();
			expect(metadata).toMatchObject({
				approval_mode: legacy,
				sandbox_mode_requested: expected,
				sandbox_mode: expected,
				sandbox_backend: expected === "full-access" ? "none" : null,
				runtime_args: [runtime, "--sandbox-mode", expected],
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test("quick-subset keeps explicit sandbox selections and removes conflicting inherited kwargs", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "codelia-bench-subset-mode-"));
	const job = path.join(root, "job");
	const trial = path.join(job, "trial");
	const configPath = path.join(job, "config.json");
	const time = "2026-11-21T00:00:00Z";
	try {
		await mkdir(trial, { recursive: true });
		for (const [directory, result] of [
			[job, { finished_at: time, n_total_trials: 1 }],
			[
				trial,
				{
					task_name: "fixture",
					started_at: time,
					finished_at: time,
					agent_execution: { started_at: time, finished_at: time },
					verifier_result: { reward: 1 },
				},
			],
		] as const) {
			await writeFile(
				path.join(directory, "result.json"),
				JSON.stringify(result),
			);
		}
		for (const [baseKwargs, override, selectedKwargs] of [
			[{ approval_mode: "full-access" }, [], { approval_mode: "full-access" }],
			[
				{ approval_mode: "full-access" },
				["--sandbox-mode", "readonly"],
				{ sandbox_mode: "readonly" },
			],
			[
				{ sandbox_mode: "full-access" },
				["--approval-mode=full-access"],
				{ approval_mode: "full-access" },
			],
		] as const) {
			await writeFile(
				configPath,
				JSON.stringify({
					datasets: [{ name: "fixture", version: "1" }],
					agents: [{ kwargs: baseKwargs }],
				}),
			);
			const out = path.join(root, "out.json");
			await runScript(
				[
					process.execPath,
					path.join(import.meta.dir, "quick-subset.mjs"),
					"--jobs-dir",
					root,
					"--base-job",
					job,
					"--output-config",
					out,
					"--min-runs",
					"1",
					"--max-success-rate",
					"1",
					...override,
				],
				root,
			);
			const result = JSON.parse(await readFile(out, "utf8"));
			expect(result.agents[0].kwargs).toEqual(selectedKwargs);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("quick-subset and rerun-subset handle Terminal-Bench 4.1 DatasetConfig fields, org/name Hub task IDs, and dataset isolation", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "codelia-bench-tb41-"));
	const job40 = path.join(root, "2026-09-01__job-40");
	const job41 = path.join(root, "2026-11-10__job-41");
	const job41OtherRef = path.join(root, "2026-11-11__job-41-other-ref");
	const time = "2026-11-10T00:00:00Z";
	const longTaskName =
		"a-very-long-terminal-bench-task-name-exceeding-32-chars";
	const truncatedTrialDir = `${longTaskName.slice(0, 32)}__abc123`;
	try {
		await mkdir(path.join(job40, "task-a__1"), { recursive: true });
		await mkdir(path.join(job40, "task-40-only__1"), { recursive: true });
		await mkdir(path.join(job41, "task-a__1"), { recursive: true });
		await mkdir(path.join(job41, truncatedTrialDir), { recursive: true });
		await mkdir(path.join(job41OtherRef, "task-other-ref__1"), {
			recursive: true,
		});

		await writeFile(
			path.join(job40, "config.json"),
			JSON.stringify({
				datasets: [
					{
						name: "terminal-bench/terminal-bench",
						version: "4.0.0",
						ref: "sha256:400",
						registry_url: "https://hub.harborframework.com",
					},
				],
				agents: [{ kwargs: { sandbox_mode: "full-access" } }],
			}),
		);
		await writeFile(
			path.join(job40, "result.json"),
			JSON.stringify({ finished_at: time, n_total_trials: 2 }),
		);
		await writeFile(
			path.join(job40, "task-a__1", "result.json"),
			JSON.stringify({
				task_name: "task-a",
				task_id: { org: "terminal-bench", name: "task-a" },
				started_at: time,
				finished_at: time,
				agent_execution: { started_at: time, finished_at: time },
				verifier_result: { rewards: { reward: 0 } },
			}),
		);
		await writeFile(
			path.join(job40, "task-40-only__1", "result.json"),
			JSON.stringify({
				task_name: "task-40-only",
				task_id: { org: "terminal-bench", name: "task-40-only" },
				started_at: time,
				finished_at: time,
				agent_execution: { started_at: time, finished_at: time },
				verifier_result: { rewards: { reward: 1 } },
			}),
		);

		await writeFile(
			path.join(job41OtherRef, "config.json"),
			JSON.stringify({
				datasets: [
					{
						name: "terminal-bench/terminal-bench",
						version: "4.1.0",
						ref: "sha256:other",
						registry_url: "https://mirror.example.com",
					},
				],
				agents: [{ kwargs: { sandbox_mode: "full-access" } }],
			}),
		);
		await writeFile(
			path.join(job41OtherRef, "result.json"),
			JSON.stringify({ finished_at: time, n_total_trials: 1 }),
		);
		await writeFile(
			path.join(job41OtherRef, "task-other-ref__1", "result.json"),
			JSON.stringify({
				task_name: "task-other-ref",
				task_id: { org: "terminal-bench", name: "task-other-ref" },
				started_at: time,
				finished_at: time,
				agent_execution: { started_at: time, finished_at: time },
				verifier_result: { rewards: { reward: 1 } },
			}),
		);

		await writeFile(
			path.join(job41, "config.json"),
			JSON.stringify({
				datasets: [
					{
						name: "terminal-bench/terminal-bench",
						version: "4.1.0",
						ref: "sha256:410",
						registry_url: "https://hub.harborframework.com",
					},
				],
				agents: [{ kwargs: { sandbox_mode: "full-access" } }],
			}),
		);
		await writeFile(
			path.join(job41, "result.json"),
			JSON.stringify({
				finished_at: time,
				n_total_trials: 2,
				stats: {
					evals: {
						"terminal-bench@4.1.0": {
							reward_stats: { reward: { "0": [truncatedTrialDir] } },
							exception_stats: { AgentTimeoutError: [truncatedTrialDir] },
						},
					},
				},
			}),
		);
		await writeFile(
			path.join(job41, "task-a__1", "result.json"),
			JSON.stringify({
				task_name: "task-a",
				task_id: { org: "terminal-bench", name: "task-a" },
				started_at: time,
				finished_at: time,
				agent_execution: { started_at: time, finished_at: time },
				verifier_result: { rewards: { reward: 1 } },
			}),
		);
		await writeFile(
			path.join(job41, truncatedTrialDir, "result.json"),
			JSON.stringify({
				task_name: longTaskName,
				task_id: { org: "terminal-bench", name: longTaskName },
				started_at: time,
				finished_at: time,
				agent_execution: { started_at: time, finished_at: time },
				verifier_result: { rewards: { reward: 0 } },
				exception_info: { exception_type: "AgentTimeoutError" },
			}),
		);

		const subsetOut = path.join(root, "subset.json");
		await runScript(
			[
				process.execPath,
				path.join(import.meta.dir, "quick-subset.mjs"),
				"--jobs-dir",
				root,
				"--base-job",
				job41,
				"--output-config",
				subsetOut,
				"--min-runs",
				"1",
				"--min-success-rate",
				"0.9",
				"--max-success-rate",
				"1",
				"--max-timeouts",
				"0",
			],
			root,
		);
		const subsetConfig = JSON.parse(await readFile(subsetOut, "utf8"));
		expect(subsetConfig.datasets[0].version).toBe("4.1.0");
		expect(subsetConfig.datasets[0].ref).toBeNull();
		// min-success-rate=0.9 ensures job40's task-a (reward 0) cannot mix in,
		// and neither task-40-only nor task-other-ref leaks across dataset boundaries.
		expect(subsetConfig.datasets[0].task_names).toEqual([
			"terminal-bench/task-a",
		]);

		const rerunOut = path.join(root, "rerun.json");
		await runScript(
			[
				process.execPath,
				path.join(import.meta.dir, "rerun-subset.mjs"),
				"--job",
				job41,
				"--scope",
				"failed",
				"--output-config",
				rerunOut,
			],
			root,
		);
		const rerunConfig = JSON.parse(await readFile(rerunOut, "utf8"));
		expect(rerunConfig.datasets[0].version).toBe("4.1.0");
		expect(rerunConfig.datasets[0].ref).toBeNull();
		// Resolves full org/name from per-trial result.json instead of truncated trial dir.
		expect(rerunConfig.datasets[0].task_names).toEqual([
			`terminal-bench/${longTaskName}`,
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("quick-subset writes Harbor schema v2 overrides to top-level fields and agents[0].name", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "codelia-bench-schema-v2-"));
	const job = path.join(root, "2026-12-29__schema-v2");
	const time = "2026-12-29T10:00:00Z";
	try {
		await mkdir(path.join(job, "task-a__1"), { recursive: true });
		await writeFile(
			path.join(job, "config.json"),
			JSON.stringify({
				schema_version: 2,
				n_samples: 1,
				n_concurrent_trials: 2,
				retry: { max_retries: 0 },
				datasets: [
					{
						name: "terminal-bench/terminal-bench",
						version: null,
						ref: "sha256:5881c1b1",
					},
				],
				agents: [
					{
						name: "tools.terminal_bench_python_adapter.codelia_agent:CodeliaInstalledAgent",
						import_path: null,
						model_name: "openai/gpt-6.1-terra",
						kwargs: { sandbox_mode: "full-access" },
					},
				],
			}),
		);
		await writeFile(
			path.join(job, "result.json"),
			JSON.stringify({ finished_at: time, n_total_trials: 1 }),
		);
		await writeFile(
			path.join(job, "task-a__1", "result.json"),
			JSON.stringify({
				task_name: "terminal-bench/task-a",
				task_id: { org: "terminal-bench", name: "task-a" },
				started_at: time,
				finished_at: time,
				agent_execution: { started_at: time, finished_at: time },
				verifier_result: { rewards: { reward: 0 } },
			}),
		);

		const out = path.join(root, "subset-v2.json");
		await runScript(
			[
				process.execPath,
				path.join(import.meta.dir, "quick-subset.mjs"),
				"--jobs-dir",
				root,
				"--base-job",
				job,
				"--output-config",
				out,
				"--min-runs",
				"1",
				"--min-success-rate",
				"0",
				"--max-success-rate",
				"1",
				"--attempts",
				"5",
				"--n-concurrent-trials",
				"4",
				"--retries",
				"2",
				"--agent-import-path",
				"custom.mod:Agent",
			],
			root,
		);
		const config = JSON.parse(await readFile(out, "utf8"));
		expect(config.n_samples).toBe(5);
		expect(config.n_attempts).toBeUndefined();
		expect(config.n_concurrent_trials).toBe(4);
		expect(config.retry.max_retries).toBe(2);
		expect(config.orchestrator).toBeUndefined();
		expect(config.agents[0].name).toBe("custom.mod:Agent");
		expect(config.agents[0].import_path).toBeNull();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
