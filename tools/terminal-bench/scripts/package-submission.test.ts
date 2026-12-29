import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { packageSubmission, validateJobConfig } from "./package-submission.mjs";

const tempDirs = [];

afterEach(async () => {
	await Promise.all(
		tempDirs
			.splice(0)
			.map((dirPath) => rm(dirPath, { recursive: true, force: true })),
	);
});

const createTempDir = async () => {
	const dirPath = await mkdtemp(path.join(os.tmpdir(), "codelia-tb-package-"));
	tempDirs.push(dirPath);
	return dirPath;
};

const writeJson = async (filePath, value) => {
	await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};

const createJob = async ({
	jobsRoot,
	jobName,
	taskName,
	suffix,
	modelProvider = "openai",
	modelName = "gpt-5.3-codex",
	maxRetries = 0,
	timeoutMultiplier = 1.0,
}) => {
	const jobDir = path.join(jobsRoot, jobName);
	const trialName = `${taskName}__${suffix}`;
	const trialDir = path.join(jobDir, trialName);
	await mkdir(path.join(trialDir, "agent"), { recursive: true });
	await mkdir(path.join(trialDir, "verifier"), { recursive: true });

	await writeJson(path.join(jobDir, "config.json"), {
		timeout_multiplier: timeoutMultiplier,
		orchestrator: { retry: { max_retries: maxRetries } },
		environment: {
			override_cpus: null,
			override_memory_mb: null,
			override_storage_mb: null,
		},
		verifier: {
			override_timeout_sec: null,
			max_timeout_sec: null,
		},
		agents: [
			{
				override_timeout_sec: null,
				max_timeout_sec: null,
			},
		],
	});
	await writeJson(path.join(jobDir, "result.json"), {
		finished_at: "2026-03-21T00:00:00Z",
	});
	await writeJson(path.join(trialDir, "result.json"), {
		task_name: taskName,
		finished_at: "2026-03-21T00:00:00Z",
		agent_info: {
			model_info: {
				provider: modelProvider,
				name: modelName,
			},
		},
		config: {
			agent: {
				model_name: `${modelProvider}/${modelName}`,
			},
		},
	});
	await writeFile(path.join(trialDir, "agent", "codelia-output.log"), "ok\n");
	await writeFile(path.join(trialDir, "verifier", "reward.txt"), "1.0\n");

	return jobDir;
};

describe("package-submission", () => {
	test("writes leaderboard metadata.yaml using the official schema", async () => {
		const tempRoot = await createTempDir();
		const jobsRoot = path.join(tempRoot, "jobs");
		const outDir = path.join(tempRoot, "out");
		await mkdir(jobsRoot, { recursive: true });

		const jobs = await Promise.all(
			Array.from({ length: 5 }, (_, index) =>
				createJob({
					jobsRoot,
					jobName: `job-${index + 1}`,
					taskName: "headless-terminal",
					suffix: `trial${index + 1}`,
				}),
			),
		);

		const result = await packageSubmission({
			jobs,
			outDir,
			benchmark: "terminal-bench",
			version: "2.0",
			agentName: "Codelia",
			agentDisplayName: "Codelia CLI",
			agentOrgDisplayName: "Codelia",
			agentUrl: "https://github.com/kousw/codelia",
			modelName: undefined,
			modelProvider: undefined,
			modelDisplayName: undefined,
			modelOrgDisplayName: undefined,
			notes: "",
		});

		expect(result.warnings).toEqual([]);

		const metadataYaml = await readFile(
			path.join(result.submissionDir, "metadata.yaml"),
			"utf8",
		);
		expect(metadataYaml).toContain(
			'agent_url: "https://github.com/kousw/codelia"',
		);
		expect(metadataYaml).toContain('agent_display_name: "Codelia CLI"');
		expect(metadataYaml).toContain('agent_org_display_name: "Codelia"');
		expect(metadataYaml).toContain("models:");
		expect(metadataYaml).toContain('model_name: "gpt-5.3-codex"');
		expect(metadataYaml).toContain('model_provider: "openai"');
		expect(metadataYaml).toContain('model_org_display_name: "OpenAI"');
		expect(metadataYaml).not.toContain("agent_name:");
		expect(metadataYaml).not.toContain('model_name: "openai/gpt-5.3-codex"');
	});

	test("warns on aggregate per-task trial counts and does not warn on retries alone", async () => {
		const tempRoot = await createTempDir();
		const jobsRoot = path.join(tempRoot, "jobs");
		const outDir = path.join(tempRoot, "out");
		await mkdir(jobsRoot, { recursive: true });

		const jobs = await Promise.all(
			Array.from({ length: 2 }, (_, index) =>
				createJob({
					jobsRoot,
					jobName: `job-${index + 1}`,
					taskName: "distribution-search",
					suffix: `trial${index + 1}`,
					maxRetries: 2,
				}),
			),
		);

		const result = await packageSubmission({
			jobs,
			outDir,
			benchmark: "terminal-bench",
			version: "2.0",
			agentName: "Codelia",
			agentDisplayName: "Codelia",
			agentOrgDisplayName: "Codelia",
			agentUrl: "https://github.com/kousw/codelia",
			modelName: undefined,
			modelProvider: undefined,
			modelDisplayName: undefined,
			modelOrgDisplayName: undefined,
			notes: "",
		});

		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain("task distribution-search");
		expect(result.warnings[0]).toContain("2 completed trial(s)");
		expect(result.warnings[0]).not.toContain("max_retries");
	});

	test("validateJobConfig only flags published leaderboard constraints", () => {
		expect(
			validateJobConfig(
				{
					timeout_multiplier: 1.0,
					orchestrator: { retry: { max_retries: 2 } },
					environment: {
						override_cpus: null,
						override_memory_mb: null,
						override_storage_mb: null,
						override_gpus: null,
					},
					verifier: {
						override_timeout_sec: null,
						max_timeout_sec: null,
					},
					agents: [
						{
							override_timeout_sec: null,
							max_timeout_sec: null,
						},
					],
				},
				"/tmp/job",
			),
		).toEqual([]);
	});

	test("validateJobConfig warns on GPU overrides, phase timeout multipliers, and setup timeout overrides", () => {
		const warnings = validateJobConfig(
			{
				timeout_multiplier: 1.0,
				agent_timeout_multiplier: 2.0,
				verifier_timeout_multiplier: 1.5,
				agent_setup_timeout_multiplier: 2.0,
				environment_build_timeout_multiplier: 2.0,
				environment: {
					override_gpus: 1,
				},
				agents: [{ override_setup_timeout_sec: 600 }],
			},
			"/tmp/job",
		);
		expect(warnings).toHaveLength(6);
		expect(warnings.some((w) => w.includes("agent_timeout_multiplier"))).toBe(
			true,
		);
		expect(
			warnings.some((w) => w.includes("verifier_timeout_multiplier")),
		).toBe(true);
		expect(
			warnings.some((w) => w.includes("agent_setup_timeout_multiplier")),
		).toBe(true);
		expect(
			warnings.some((w) => w.includes("environment_build_timeout_multiplier")),
		).toBe(true);
		expect(warnings.some((w) => w.includes("resource override"))).toBe(true);
		expect(warnings.some((w) => w.includes("agent timeout overrides"))).toBe(
			true,
		);
	});

	test("auto-detects Terminal-Bench 4.1 and 2.1, requires explicit --version on content-hash refs, and rejects path traversal", async () => {
		const tempRoot = await createTempDir();
		const jobsRoot = path.join(tempRoot, "jobs");
		const outDir = path.join(tempRoot, "out");
		await mkdir(jobsRoot, { recursive: true });

		const jobs41 = await Promise.all(
			Array.from({ length: 5 }, async (_, index) => {
				const jobDir = await createJob({
					jobsRoot,
					jobName: `job-41-${index + 1}`,
					taskName: "tb41-task",
					suffix: `trial${index + 1}`,
				});
				const configPath = path.join(jobDir, "config.json");
				const config = JSON.parse(await readFile(configPath, "utf8"));
				config.datasets = [
					{
						name: "terminal-bench/terminal-bench",
						version: "4.1.0",
					},
				];
				await writeJson(configPath, config);
				return jobDir;
			}),
		);

		const result41 = await packageSubmission({
			jobs: jobs41,
			outDir,
			benchmark: undefined,
			version: undefined,
			agentName: "Codelia",
			agentDisplayName: "Codelia",
			agentOrgDisplayName: "Codelia",
			agentUrl: "https://github.com/kousw/codelia",
			modelName: undefined,
			modelProvider: undefined,
			modelDisplayName: undefined,
			modelOrgDisplayName: undefined,
			notes: "",
		});

		expect(result41.warnings).toEqual([]);
		expect(result41.submissionDir).toBe(
			path.join(
				outDir,
				"submissions",
				"terminal-bench",
				"4.1.0",
				"Codelia__openai-gpt-5.3-codex",
			),
		);

		const jobHashRef = await createJob({
			jobsRoot,
			jobName: "job-hash-ref",
			taskName: "tb41-task",
			suffix: "trial1",
		});
		const hashConfigPath = path.join(jobHashRef, "config.json");
		const hashConfig = JSON.parse(await readFile(hashConfigPath, "utf8"));
		hashConfig.datasets = [
			{
				name: "terminal-bench/terminal-bench",
				version: null,
				ref: "sha256:0123456789abcdef0123456789abcdef",
			},
		];
		await writeJson(hashConfigPath, hashConfig);

		await expect(
			packageSubmission({
				jobs: [jobHashRef],
				outDir,
				benchmark: undefined,
				version: undefined,
				agentName: "Codelia",
				agentDisplayName: "Codelia",
				agentOrgDisplayName: "Codelia",
				agentUrl: "https://github.com/kousw/codelia",
				modelName: undefined,
				modelProvider: undefined,
				modelDisplayName: undefined,
				modelOrgDisplayName: undefined,
				notes: "",
			}),
		).rejects.toThrow("pass --version explicitly");

		const resultHashExplicit = await packageSubmission({
			jobs: [jobHashRef],
			outDir,
			benchmark: undefined,
			version: "4.1.0",
			agentName: "Codelia",
			agentDisplayName: "Codelia",
			agentOrgDisplayName: "Codelia",
			agentUrl: "https://github.com/kousw/codelia",
			modelName: undefined,
			modelProvider: undefined,
			modelDisplayName: undefined,
			modelOrgDisplayName: undefined,
			notes: "",
		});
		expect(resultHashExplicit.submissionDir).toBe(
			path.join(
				outDir,
				"submissions",
				"terminal-bench",
				"4.1.0",
				"Codelia__openai-gpt-5.3-codex",
			),
		);

		const job21 = await createJob({
			jobsRoot,
			jobName: "job-21",
			taskName: "tb21-task",
			suffix: "trial1",
		});
		const config21Path = path.join(job21, "config.json");
		const config21 = JSON.parse(await readFile(config21Path, "utf8"));
		config21.datasets = [
			{ name: "terminal-bench/terminal-bench-2-1", version: null },
		];
		await writeJson(config21Path, config21);

		const result21 = await packageSubmission({
			jobs: [job21],
			outDir,
			benchmark: undefined,
			version: undefined,
			agentName: "Codelia",
			agentDisplayName: "Codelia",
			agentOrgDisplayName: "Codelia",
			agentUrl: "https://github.com/kousw/codelia",
			modelName: undefined,
			modelProvider: undefined,
			modelDisplayName: undefined,
			modelOrgDisplayName: undefined,
			notes: "",
		});
		expect(result21.submissionDir).toBe(
			path.join(
				outDir,
				"submissions",
				"terminal-bench",
				"2.1",
				"Codelia__openai-gpt-5.3-codex",
			),
		);

		const job21Resolved = await createJob({
			jobsRoot,
			jobName: "job-21-resolved",
			taskName: "tb21-task",
			suffix: "trial2",
		});
		const config21ResolvedPath = path.join(job21Resolved, "config.json");
		const config21Resolved = JSON.parse(
			await readFile(config21ResolvedPath, "utf8"),
		);
		config21Resolved.datasets = [
			{
				name: "terminal-bench/terminal-bench-2-1",
				version: null,
				ref: "sha256:0123456789abcdef0123456789abcdef",
			},
		];
		await writeJson(config21ResolvedPath, config21Resolved);

		const result21Resolved = await packageSubmission({
			jobs: [job21Resolved],
			outDir,
			benchmark: undefined,
			version: "2.1",
			agentName: "Codelia",
			agentDisplayName: "Codelia",
			agentOrgDisplayName: "Codelia",
			agentUrl: "https://github.com/kousw/codelia",
			modelName: undefined,
			modelProvider: undefined,
			modelDisplayName: undefined,
			modelOrgDisplayName: undefined,
			notes: "",
		});
		expect(result21Resolved.submissionDir).toBe(
			path.join(
				outDir,
				"submissions",
				"terminal-bench",
				"2.1",
				"Codelia__openai-gpt-5.3-codex",
			),
		);

		for (const [jobName, datasets] of [
			["job-empty-datasets", []],
			["job-local-only", [{ path: "local" }]],
		] as const) {
			const jobEmpty = await createJob({
				jobsRoot,
				jobName,
				taskName: "tb-task",
				suffix: "trial1",
			});
			const cfgPath = path.join(jobEmpty, "config.json");
			const cfg = JSON.parse(await readFile(cfgPath, "utf8"));
			cfg.datasets = datasets;
			await writeJson(cfgPath, cfg);
			await expect(
				packageSubmission({
					jobs: [jobEmpty],
					outDir,
					benchmark: undefined,
					version: undefined,
					agentName: "Codelia",
					agentDisplayName: "Codelia",
					agentOrgDisplayName: "Codelia",
					agentUrl: "https://github.com/kousw/codelia",
					modelName: undefined,
					modelProvider: undefined,
					modelDisplayName: undefined,
					modelOrgDisplayName: undefined,
					notes: "",
				}),
			).rejects.toThrow("pass --version explicitly");
		}

		const jobTraversal = await createJob({
			jobsRoot,
			jobName: "job-traversal",
			taskName: "tb41-task",
			suffix: "trial1",
		});
		const traversalConfigPath = path.join(jobTraversal, "config.json");
		const traversalConfig = JSON.parse(
			await readFile(traversalConfigPath, "utf8"),
		);
		traversalConfig.datasets = [
			{ name: "terminal-bench/terminal-bench", version: "../escape" },
		];
		await writeJson(traversalConfigPath, traversalConfig);

		await expect(
			packageSubmission({
				jobs: [jobTraversal],
				outDir,
				benchmark: undefined,
				version: undefined,
				agentName: "Codelia",
				agentDisplayName: "Codelia",
				agentOrgDisplayName: "Codelia",
				agentUrl: "https://github.com/kousw/codelia",
				modelName: undefined,
				modelProvider: undefined,
				modelDisplayName: undefined,
				modelOrgDisplayName: undefined,
				notes: "",
			}),
		).rejects.toThrow("invalid version path segment");

		await expect(
			packageSubmission({
				jobs: [jobHashRef],
				outDir,
				benchmark: "../evil",
				version: "4.1.0",
				agentName: "Codelia",
				agentDisplayName: "Codelia",
				agentOrgDisplayName: "Codelia",
				agentUrl: "https://github.com/kousw/codelia",
				modelName: undefined,
				modelProvider: undefined,
				modelDisplayName: undefined,
				modelOrgDisplayName: undefined,
				notes: "",
			}),
		).rejects.toThrow("invalid benchmark path segment");
	});

	test("warns when packaged jobs mix distinct dataset versions or a single job contains multiple datasets", async () => {
		const tempRoot = await createTempDir();
		const jobsRoot = path.join(tempRoot, "jobs");
		const outDir = path.join(tempRoot, "out");
		await mkdir(jobsRoot, { recursive: true });

		const jobMulti = await createJob({
			jobsRoot,
			jobName: "job-multi",
			taskName: "shared-task",
			suffix: "trial1",
		});
		const multiConfigPath = path.join(jobMulti, "config.json");
		const multiConfig = JSON.parse(await readFile(multiConfigPath, "utf8"));
		multiConfig.datasets = [
			{ name: "terminal-bench/terminal-bench", version: "4.1.0" },
			{ path: "local" },
		];
		await writeJson(multiConfigPath, multiConfig);

		const result = await packageSubmission({
			jobs: [jobMulti],
			outDir,
			benchmark: undefined,
			version: "4.1.0",
			agentName: "Codelia",
			agentDisplayName: "Codelia",
			agentOrgDisplayName: "Codelia",
			agentUrl: "https://github.com/kousw/codelia",
			modelName: undefined,
			modelProvider: undefined,
			modelDisplayName: undefined,
			modelOrgDisplayName: undefined,
			notes: "",
		});

		expect(
			result.warnings.some((warning) =>
				warning.includes("config.json contains multiple datasets"),
			),
		).toBe(true);
		expect(
			result.warnings.some((warning) => warning.includes("multiple datasets")),
		).toBe(true);
	});
});
