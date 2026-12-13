import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ResolvedWorktreeConfig,
	resolveRuntimeEnvironment,
	type ShellProtection,
	WorktreeService,
} from "@codelia/runtime/sdk";
import { resolveStoragePaths, SessionStateStoreImpl } from "@codelia/storage";
import {
	resolveTopLevelAction,
	TOP_LEVEL_HELP_TEXT,
} from "../src/basic-options";
import { runWorktreeCommand } from "../src/commands/worktree";
import { launchManagedWorktree } from "../src/tui/worktree-launch";
import { parseWorktreeLaunchArgs } from "../src/tui/worktree-options";

describe("worktree options", () => {
	test.each([
		{ args: ["-w"], options: {}, forwarded: [] },
		{ args: ["-w", "feat"], options: { name: "feat" }, forwarded: [] },
		{ args: ["--worktree=feat"], options: { name: "feat" }, forwarded: [] },
		{ args: ["-w", "--detach"], options: { detach: true }, forwarded: [] },
		{
			args: ["--base", "main", "-w"],
			options: { baseRef: "main" },
			forwarded: [],
		},
		{
			args: ["-w", "--base=main"],
			options: { baseRef: "main" },
			forwarded: [],
		},
		{
			args: ["-w", "--resume"],
			options: { resumePickerIndex: 0 },
			forwarded: ["--resume"],
		},
		...["--repo", "--worktrees"].map((scope) => ({
			args: ["-w", "--resume", scope],
			options: { resumePickerIndex: 0 },
			forwarded: ["--resume", scope],
		})),
		{
			args: ["-w", "--", "--resume", "sess-1"],
			options: { resumeId: "sess-1" },
			forwarded: ["--", "--resume", "sess-1"],
		},
		{
			args: [
				"-w",
				"--initial-message",
				"--resume=sess-1",
				"--",
				"--internal-launch-context",
				"--resume=ignored",
			],
			options: {},
			forwarded: [
				"--initial-message",
				"--resume=sess-1",
				"--",
				"--internal-launch-context",
				"--resume=ignored",
			],
		},
		{
			args: ["-w", "--resume", "sess-1"],
			options: { resumeId: "sess-1" },
			forwarded: ["--resume", "sess-1"],
		},
		{
			args: ["-r", "sess-1", "-w", "--initial-message", "message"],
			options: { resumeId: "sess-1" },
			forwarded: ["-r", "sess-1", "--initial-message", "message"],
		},
		{
			args: ["-w", "--resume=sess-1", "--", "--base", "main"],
			options: { resumeId: "sess-1" },
			forwarded: ["--resume=sess-1", "--", "--base", "main"],
		},
	])(
		"parses $args and forwards the TUI arguments",
		({ args, options, forwarded }) => {
			expect(parseWorktreeLaunchArgs(args)).toEqual({
				worktree: {
					name: undefined,
					baseRef: undefined,
					detach: false,
					resumeId: undefined,
					...options,
				},
				forwardedArgs: [...forwarded],
			});
		},
	);

	test.each([
		[["--detach"], "require -w/--worktree"],
		[["--base", "main"], "require -w/--worktree"],
		[["-w", "--base"], "requires a Git ref"],
		[["-w", "--base", "--detach"], "requires a Git ref"],
		[["-w", "--base="], "requires a Git ref"],
		[["-w", "-p", "question"], "cannot be used with -p/--prompt"],
		[["--prompt=question", "-w"], "cannot be used with -p/--prompt"],
	] as const)("rejects %j", (args, message) => {
		expect(() => parseWorktreeLaunchArgs(args)).toThrow(message);
	});

	test("preserves flag-shaped values and everything after --", () => {
		const args = [
			"--initial-message",
			"-p",
			"--sandbox-mode",
			"--detach",
			"--initial-user-message",
			"-w",
			"--",
			"-w",
		];
		expect(resolveTopLevelAction(args)).toBe("tui");
		expect(parseWorktreeLaunchArgs(args)).toEqual({ forwardedArgs: args });
		expect(parseWorktreeLaunchArgs(["-p", "-w"]).worktree).toBeUndefined();
		expect(resolveTopLevelAction(["worktree", "list"])).toBe("worktree");
		for (const flag of [
			"--initial-message",
			"--worktree [name]",
			"--detach",
			"--base <ref>",
		])
			expect(TOP_LEVEL_HELP_TEXT).toContain(flag);
	});
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync(
		"git",
		["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

async function initRepo(cwd: string): Promise<void> {
	await mkdir(cwd);
	git(cwd, "init", "-b", "main");
	git(cwd, "config", "user.name", "Worktree test");
	git(cwd, "config", "user.email", "worktree@example.invalid");
	git(cwd, "config", "commit.gpgsign", "false");
	await writeFile(path.join(cwd, "tracked.txt"), "original\n");
	await writeFile(path.join(cwd, ".gitignore"), "*.local\n");
	git(cwd, "add", ".");
	git(cwd, "commit", "-m", "initial");
}

async function fixture() {
	const root = await realpath(
		await mkdtemp(path.join(os.tmpdir(), "codelia-cli-worktree-")),
	);
	const cwd = path.join(root, "repo");
	try {
		await initRepo(cwd);
	} catch (error) {
		await rm(root, { recursive: true, force: true });
		throw error;
	}
	const storage = resolveStoragePaths({
		rootOverride: path.join(root, ".codelia"),
	});
	const service = new WorktreeService(storage);
	const output: string[] = [];
	const errors: string[] = [];
	const report = (message: string) => output.push(message);
	const run = (args: string[], workingDir = cwd) =>
		runWorktreeCommand(args, {
			storage,
			workingDir,
			log: report,
			error: (message) => errors.push(message),
		});
	const launch = (
		args: string[],
		runner: Parameters<typeof launchManagedWorktree>[2],
		options: Parameters<typeof launchManagedWorktree>[3] = {},
	) => {
		const { worktree, forwardedArgs } = parseWorktreeLaunchArgs(args);
		if (!worktree) throw new Error("Test requires -w");
		return launchManagedWorktree(worktree, forwardedArgs, runner, {
			cwd,
			storage,
			report,
			loadConfig: async () => ({}),
			prompt: null,
			...options,
		});
	};
	const saveSession = (
		workspaceRoot: string,
		sessionId = "sess-1",
		updated = new Date().toISOString(),
		lastUserMessage?: string,
	) =>
		new SessionStateStoreImpl({ paths: storage }).save({
			schema_version: 1,
			session_id: sessionId,
			updated_at: updated,
			messages: lastUserMessage
				? [{ role: "user", content: lastUserMessage }]
				: [],
			meta: { codelia_workspace_root: workspaceRoot },
		});
	return {
		root,
		cwd,
		storage,
		service,
		output,
		errors,
		run,
		launch,
		saveSession,
		states: () => readdir(path.join(storage.root, "worktree-state")),
		remove: () => rm(root, { recursive: true, force: true }),
	};
}

const worktreeTest = (
	name: string,
	run: (repo: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) =>
	test.skipIf(process.platform === "win32")(
		name,
		async () => {
			const repo = await fixture();
			try {
				await run(repo);
			} finally {
				await repo.remove();
			}
		},
		15_000,
	);

const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

function subprocessEnv(root: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		HOME: root,
		CODELIA_LAYOUT: "home",
		CODELIA_CONFIG_PATH: "",
		CODELIA_AUTO_UPDATE: "off",
		CODELIA_SANDBOX_ROOT: "",
		CODELIA_TUI_ARGS: "",
	};
}

async function waitForMarker(file: string): Promise<string> {
	const deadline = Date.now() + 6_000;
	while (Date.now() < deadline) {
		if (existsSync(file)) {
			const value = (await readFile(file, "utf8")).trim();
			if (value) return value;
		}
		await Bun.sleep(20);
	}
	throw new Error(`Subprocess did not write ${path.basename(file)}`);
}

worktreeTest(
	"list displays checkout status and exposes the same information in JSON",
	async ({ cwd, service, run, output }) => {
		const { worktreePath } = await service.create({
			workingDir: cwd,
			detach: true,
			pid: process.pid,
		});
		await writeFile(path.join(worktreePath, "tracked.txt"), "modified");
		git(cwd, "worktree", "lock", worktreePath);
		expect(await run(["list"], worktreePath)).toBe(0);
		expect(output[0]).toContain("main [main]");
		expect(output[1]).toContain(
			`${worktreePath} detached HEAD [current] [managed] [active pid=${process.pid}] [locked] [dirty]`,
		);
		expect(await run(["list", "--json"], worktreePath)).toBe(0);
		expect(JSON.parse(output[2])).toMatchObject([
			{ worktreePath: cwd, main: true, current: false, branch: "main" },
			{
				worktreePath,
				main: false,
				current: true,
				detached: true,
				active: true,
				clean: false,
				locked: true,
			},
		]);
	},
);

worktreeTest(
	"remove requires a target, protects the caller's checkout, and honors --force",
	async ({ cwd, service, run, output, errors }) => {
		const { worktreePath, createdBranch } = await service.create({
			workingDir: cwd,
			name: "remove",
		});
		await mkdir(path.join(worktreePath, "nested"));
		await writeFile(path.join(worktreePath, "tracked.txt"), "modified");
		expect(await run(["remove", "--help"])).toBe(0);
		expect(output[0]).toContain("remove <name|path>");
		expect(await run(["remove"])).toBe(1);
		expect(errors[0]).toContain("requires one worktree name or path");
		expect(
			await run(
				["remove", worktreePath, "--force"],
				path.join(worktreePath, "nested"),
			),
		).toBe(1);
		expect(errors[1]).toContain("current checkout");
		expect(await run(["remove", worktreePath])).toBe(1);
		expect(errors[2]).toContain("--force");
		expect(await run(["remove", path.basename(worktreePath), "--force"])).toBe(
			0,
		);
		expect(output.slice(1)).toEqual([
			`Removed worktree ${worktreePath}`,
			`Deleted branch ${createdBranch}`,
		]);
		expect(existsSync(worktreePath)).toBe(false);
	},
);

worktreeTest(
	"prune removes orphan state and reports counts in both modes",
	async ({ cwd, service, run, output }) => {
		const { worktreePath } = await service.create({
			workingDir: cwd,
			detach: true,
		});
		await rm(worktreePath, { recursive: true });
		git(cwd, "config", "gc.worktreePruneExpire", "now");
		expect(await run(["list"])).toBe(0);
		expect(output[1]).toContain("[prunable]");
		expect(await run(["prune", "--json"])).toBe(0);
		expect(JSON.parse(output[2])).toEqual({
			prunedStateCount: 1,
			clearedPidCount: 0,
			removedEmptyContainers: 1,
		});
		expect(await run(["prune"])).toBe(0);
		expect(output[3]).toContain("Pruned 0 state files");
	},
);

worktreeTest(
	"worktree commands use the same human-readable diagnostic outside Git",
	async ({ root, run, errors }) => {
		const diagnostic = "The current directory is outside a Git repository.";
		for (const args of [["list"], ["remove", "example"], ["prune"]]) {
			expect(await run(args, root)).toBe(1);
			expect(errors.at(-1)).toEndWith(diagnostic);
		}
		const result = Bun.spawnSync([process.execPath, cliEntry, "-w"], {
			cwd: root,
			env: subprocessEnv(root),
		});
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString().trim()).toBe(diagnostic);
	},
);

worktreeTest(
	"a sandbox-root override is rejected before Git creates a worktree",
	async ({ cwd, storage, launch, service }) => {
		await expect(
			launch(
				["-w"],
				async () => {
					throw new Error("TUI should not start");
				},
				{ env: { CODELIA_SANDBOX_ROOT: ` ${cwd} ` } },
			),
		).rejects.toThrow(
			"--worktree cannot be used while CODELIA_SANDBOX_ROOT is set",
		);
		expect(await service.list({ workingDir: cwd })).toHaveLength(1);
		expect(existsSync(storage.worktreesDir)).toBe(false);
	},
);

worktreeTest(
	"clean TUI exit removes the checkout, created branch and state file",
	async ({ cwd, service, launch, output, states }) => {
		let checkout: string | undefined;
		const exit = await launch(
			["-w", "test", "--initial-message", "--resume=message"],
			async (args, options) => {
				checkout = options.cwd;
				expect(args).toEqual(["--initial-message", "--resume=message"]);
				expect((await service.list({ workingDir: cwd }))[1]).toMatchObject({
					worktreePath: checkout,
					pid: process.pid,
					active: true,
				});
				expect(await states()).toHaveLength(1);
				return 7;
			},
		);
		expect(exit).toBe(7);
		expect(output).toEqual([`Removed clean worktree ${checkout}`]);
		expect(existsSync(checkout ?? "")).toBe(false);
		expect(git(cwd, "branch", "--list", "codelia/*")).toBe("");
		expect(await states()).toEqual([]);
	},
);

for (const changed of ["dirty", "committed"] as const) {
	worktreeTest(
		`a ${changed} checkout stays available without an active PID`,
		async ({ cwd, service, launch, output }) => {
			expect(
				await launch(["-w"], async (_args, { cwd: checkout }) => {
					if (!checkout) throw new Error("Missing checkout");
					await writeFile(path.join(checkout, "tracked.txt"), "changed");
					if (changed === "committed")
						git(checkout, "commit", "-am", "preserve");
					return 0;
				}),
			).toBe(0);
			const [, entry] = await service.list({ workingDir: cwd });
			expect(entry).toMatchObject({ clean: false, pid: null, active: false });
			expect(git(cwd, "branch", "--list", entry.branch ?? "")).toContain(
				entry.branch ?? "",
			);
			expect(output[0]).toContain(
				`Preserved worktree ${entry.worktreePath} (${entry.branch})`,
			);
			expect(output[0]).toContain("codelia --resume");
		},
	);
}

worktreeTest(
	"copying repo-selected files requires consent unless user-global policy already opted in",
	async ({ cwd, launch }) => {
		await writeFile(path.join(cwd, ".worktreeinclude"), "repo.local\n");
		await writeFile(path.join(cwd, "repo.local"), "repo");
		await writeFile(path.join(cwd, "global.local"), "global");
		for (const answer of ["", "y"] as const) {
			const questions: string[] = [];
			expect(
				await launch(
					["-w"],
					async (_args, { cwd: checkout }) => {
						expect(existsSync(path.join(checkout ?? "", "repo.local"))).toBe(
							answer === "y",
						);
						expect(existsSync(path.join(checkout ?? "", "global.local"))).toBe(
							true,
						);
						return 0;
					},
					{
						loadConfig: async () => ({ include_files: ["global.local"] }),
						prompt: async (question) => {
							questions.push(question);
							return answer;
						},
					},
				),
			).toBe(0);
			expect(questions[0]).toContain(".worktreeinclude? [y/N]");
		}
	},
);

worktreeTest(
	"include copy errors roll back clean worktrees before launch",
	async ({ cwd, service, launch, states }) => {
		await writeFile(
			path.join(cwd, ".worktreeinclude"),
			"x".repeat(128 * 1024 + 1),
		);
		await expect(
			launch(
				["-w"],
				async () => {
					throw new Error("TUI should not start");
				},
				{
					loadConfig: async () => ({ use_worktreeinclude: true }),
				},
			),
		).rejects.toThrow("worktree_include_too_large");
		expect(await service.list({ workingDir: cwd })).toHaveLength(1);
		expect(git(cwd, "branch", "--list", "codelia/*")).toBe("");
		expect(await states()).toHaveLength(0);
	},
);

const setupConfig = (command: string): ResolvedWorktreeConfig => ({
	setup_command: { command, source: "project" },
});

worktreeTest(
	"setup is skipped on non-TTY input or by an explicit interactive choice",
	async ({ launch, output }) => {
		const loadConfig = async () => setupConfig("printf ran > setup.local");
		const questions: string[] = [];
		for (const answer of [null, "3", ""] as const) {
			const prompt =
				answer === null
					? null
					: async (question: string) => {
							questions.push(question);
							return answer;
						};
			expect(
				await launch(
					["-w"],
					async (_args, { cwd }) => {
						expect(existsSync(path.join(cwd ?? "", "setup.local"))).toBe(false);
						return 0;
					},
					{ loadConfig, prompt },
				),
			).toBe(0);
		}
		expect(output[0]).toContain("Skipped worktree setup");
		expect(output.join("\n")).not.toContain("Config source:");
		for (const question of questions) {
			expect(question).toContain("Config source: project");
			expect(question).toContain("Base commit:");
			expect(question).toContain("Worktree:");
			expect(question).toContain("printf ran > setup.local");
			expect(question).toContain("[2] Run on host (unconfined)");
			expect(question).toContain("[3] Skip (default)");
		}
	},
);

worktreeTest(
	"confined setup requires explicit consent and a host choice cannot bypass runtime gating",
	async ({ launch }) => {
		const launches: ShellProtection[] = [];
		const environment = resolveRuntimeEnvironment({
			adapters: {
				shellProtectionBackend: {
					supportsReadOnlyPaths: true,
					supports: () => true,
					launch: (_invocation, protection) => {
						launches.push(protection);
						return spawn(process.execPath, ["-e", "process.exit(0)"], {
							stdio: ["ignore", "pipe", "pipe"],
						});
					},
				},
			},
		});
		const answers = ["2", "1"];
		const questions: string[] = [];
		expect(
			await launch(["-w"], async () => 0, {
				loadConfig: async () => setupConfig("printf confined"),
				prompt: async (question) => {
					questions.push(question);
					return answers.shift();
				},
				environment,
			}),
		).toBe(0);
		expect(launches).toEqual([
			expect.objectContaining({ profile: "development" }),
		]);
		expect(questions[0]).not.toContain("[2] Run on host");
		expect(questions[1]).toContain("Choose 1 or 3 [3]");
	},
);

worktreeTest(
	"explicit host setup runs in the worktree and setup failures report both tails",
	async ({ launch, output, service, cwd }) => {
		expect(
			await launch(
				["-w"],
				async (_args, { cwd: checkout }) => {
					expect(existsSync(path.join(checkout ?? "", "setup.local"))).toBe(
						true,
					);
					return 0;
				},
				{
					loadConfig: async () => setupConfig("printf host > setup.local"),
					prompt: async () => "2",
				},
			),
		).toBe(0);
		await expect(
			launch(
				["-w"],
				async () => {
					throw new Error("TUI should not start");
				},
				{
					loadConfig: async () =>
						setupConfig("printf out; printf err >&2; exit 4"),
					prompt: async () => "2",
				},
			),
		).rejects.toThrow("Worktree setup failed (exit 4)");
		expect(output.join("\n")).toContain("Setup stdout (tail):\nout");
		expect(output.join("\n")).toContain("Setup stderr (tail):\nerr");
		expect(await service.list({ workingDir: cwd })).toHaveLength(1);
	},
);

worktreeTest(
	"setup escapes BiDi and tab characters in the prompt and passes the original command to the shell",
	async ({ launch }) => {
		const payload =
			"left\t\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069right";
		const command = `printf '%s' '${payload}' > setup.local`;
		expect(
			await launch(
				["-w"],
				async (_args, { cwd }) => {
					expect(
						await readFile(path.join(cwd ?? "", "setup.local"), "utf8"),
					).toBe(payload);
					return 0;
				},
				{
					loadConfig: async () => setupConfig(command),
					prompt: async (question) => {
						expect(question).not.toContain(payload);
						const escaped =
							"left\\t\\u{61c}\\u{200e}\\u{200f}\\u{202a}\\u{202b}\\u{202c}\\u{202d}\\u{202e}\\u{2066}\\u{2067}\\u{2068}\\u{2069}right";
						expect(question).toContain(
							`printf '%s' '${escaped}' > setup.local`,
						);
						return "2";
					},
				},
			),
		).toBe(0);
	},
);

worktreeTest(
	"include diagnostics identify skipped files and ignored configuration sources",
	async ({ cwd, launch, output }) => {
		await symlink("tracked.txt", path.join(cwd, "alias.local"));
		await launch(["-w"], async () => 0, {
			loadConfig: async () => ({
				include_files: ["alias.local"],
				ignoredProjectIncludePolicy: true,
				untrustedGlobalIncludePolicy: true,
			}),
		});
		const diagnostics = output.join("\n");
		expect(diagnostics).toContain("Skipped worktree include alias.local");
		expect(diagnostics).toContain("Ignored include policy from project config");
		expect(diagnostics).toContain(
			"Ignored include policy from an untrusted user-global config source",
		);
	},
);

worktreeTest(
	"resume claims the saved worktree and rejects conflicting create options",
	async ({ cwd, service, launch, saveSession }) => {
		const { worktreePath } = await service.create({
			workingDir: cwd,
			name: "feature",
		});
		await writeFile(path.join(worktreePath, "tracked.txt"), "preserve");
		await saveSession(worktreePath);
		for (const args of [
			["-w", "other"],
			["-w", "--base", "main"],
			["-w", "--detach"],
		]) {
			await expect(
				launch([...args, "--resume", "sess-1"], async () => {
					throw new Error("TUI should not start");
				}),
			).rejects.toThrow("already has a managed worktree");
		}
		expect(
			await launch(
				["-w", "FEATURE", "--resume", "sess-1"],
				async (args, options) => {
					expect(args).toEqual(["--resume", "sess-1"]);
					expect(options.cwd).toBe(worktreePath);
					const entries = await service.list({ workingDir: cwd });
					expect(entries).toHaveLength(2);
					expect(entries[1].pid).toBe(process.pid);
					return 0;
				},
			),
		).toBe(0);
		expect((await service.list({ workingDir: cwd }))[1]).toMatchObject({
			worktreePath,
			pid: null,
		});
	},
);

worktreeTest(
	"a saved subdirectory reuses its managed checkout and falls back if that directory was removed",
	async ({ cwd, service, launch, output, saveSession }) => {
		const { worktreePath } = await service.create({ workingDir: cwd });
		const subdir = path.join(worktreePath, "packages", "sub");
		await mkdir(subdir, { recursive: true });
		await writeFile(path.join(worktreePath, "tracked.txt"), "preserve");
		await saveSession(subdir);
		for (const expectedCwd of [subdir, worktreePath]) {
			expect(
				await launch(
					["-w", "--", "--resume", "sess-1"],
					async (args, options) => {
						expect(args).toEqual(["--", "--resume", "sess-1"]);
						expect(options.cwd).toBe(expectedCwd);
						const entries = await service.list({ workingDir: cwd });
						expect(entries).toHaveLength(2);
						expect(entries[1]).toMatchObject({
							worktreePath,
							pid: process.pid,
						});
						return 0;
					},
				),
			).toBe(0);
			if (expectedCwd === subdir) await rm(subdir, { recursive: true });
		}
		expect(output[0]).toContain("codelia -w --resume sess-1");
	},
);

worktreeTest(
	"bare resume lists preserved, primary and deleted workspace sessions and reattaches the chosen checkout",
	async ({ cwd, root, storage, service, launch, saveSession }) => {
		const unexpected = async () => {
			throw new Error("TUI should not start");
		};
		await expect(launch(["-w", "--resume"], unexpected)).rejects.toThrow(
			"requires a terminal",
		);
		await expect(
			launch(["-w", "--resume"], unexpected, { prompt: async () => "1" }),
		).rejects.toThrow("No sessions found");
		expect(await service.list({ workingDir: cwd })).toHaveLength(1);
		const { worktreePath } = await service.create({ workingDir: cwd });
		await writeFile(path.join(worktreePath, "tracked.txt"), "preserve");
		const cleaned = (await service.create({ workingDir: cwd })).worktreePath;
		await service.remove({ workingDir: cwd, target: cleaned });
		await saveSession(
			worktreePath,
			"preserved-id",
			"2026-11-20T12:00:00.000Z",
			"Previous request",
		);
		await saveSession(
			cwd,
			"main-id",
			"2026-11-21T12:00:00.000Z",
			"Latest message",
		);
		const sessions = new SessionStateStoreImpl({ paths: storage });
		try {
			await sessions.replaceTitle("main-id", null, "  Main task  ");
			await sessions.replaceTitle("preserved-id", null, "   ");
		} finally {
			await sessions.close();
		}
		await saveSession(
			path.join(cleaned, "nested"),
			"cleaned-id",
			"2026-11-22T12:00:00.000Z",
		);
		const other = path.join(root, "other");
		await initRepo(other);
		await saveSession(other, "unrelated-id");
		expect(
			await launch(["-w", "--resume"], unexpected, { prompt: async () => "" }),
		).toBe(0);
		expect(
			await launch(
				["-w", "--", "--resume", "--repo"],
				async (args, options) => {
					expect(args).toEqual(["--", "--resume", "preserved-id", "--repo"]);
					expect(options.cwd).toBe(worktreePath);
					expect((await service.list({ workingDir: cwd }))[1].pid).toBe(
						process.pid,
					);
					return 0;
				},
				{
					prompt: async (question) => {
						expect(question).toContain(
							"1. cleaned-id · Untitled session · 2026-11-22T12:00:00.000Z [cleaned]",
						);
						expect(question).toContain(
							"2. main-id · Main task · 2026-11-21T12:00:00.000Z [main]",
						);
						expect(question).toContain(
							"3. preserved-id · Previous request · 2026-11-20T12:00:00.000Z [preserved]",
						);
						expect(question).not.toContain("unrelated-id");
						return "3";
					},
				},
			),
		).toBe(0);
		expect(await service.list({ workingDir: cwd })).toHaveLength(2);
	},
);

worktreeTest(
	"resume provisions a fresh worktree for an unmanaged or different repository root",
	async ({ root, cwd, service, launch, saveSession }) => {
		const other = path.join(root, "other");
		await initRepo(other);
		const { worktreePath } = await service.create({ workingDir: other });
		for (const savedRoot of [cwd, worktreePath]) {
			await saveSession(savedRoot);
			expect(
				await launch(["-w", "--resume", "sess-1"], async (args, options) => {
					expect(args).toEqual(["--resume", "sess-1"]);
					expect(options.cwd).not.toBe(savedRoot);
					expect(
						(await service.list({ workingDir: cwd }))[1].worktreePath,
					).toBe(options.cwd ?? "");
					return 0;
				}),
			).toBe(0);
		}
	},
);

worktreeTest(
	"resume preserves a managed checkout whose state file is missing",
	async ({ cwd, storage, service, launch, saveSession, states, output }) => {
		const { worktreePath } = await service.create({ workingDir: cwd });
		await saveSession(worktreePath);
		const [state] = await states();
		await rm(path.join(storage.root, "worktree-state", state));
		expect(
			await launch(["-w", "--resume=sess-1"], async (_args, options) => {
				expect(options.cwd).toBe(worktreePath);
				return 0;
			}),
		).toBe(0);
		expect(existsSync(worktreePath)).toBe(true);
		expect(output.join("\n")).toContain("Worktree state is missing");
	},
);

worktreeTest(
	"SIGTERM during setup cancels the child and cleans up before returning",
	async ({ cwd, launch, service, states }) => {
		const environment = resolveRuntimeEnvironment({
			adapters: {
				shellProtectionBackend: {
					supportsReadOnlyPaths: true,
					supports: () => true,
					launch: () => {
						const child = spawn(
							process.execPath,
							["-e", "console.log('ready'); setInterval(() => {}, 1000)"],
							{ stdio: ["ignore", "pipe", "pipe"], detached: true },
						);
						child.stdout.once("data", () => process.emit("SIGTERM"));
						return child;
					},
				},
			},
		});
		expect(
			await launch(
				["-w"],
				async () => {
					throw new Error("TUI should not start");
				},
				{
					environment,
					loadConfig: async () => setupConfig("printf setup"),
					prompt: async () => "1",
				},
			),
		).toBe(143);
		expect(await service.list({ workingDir: cwd })).toHaveLength(1);
		expect(await states()).toHaveLength(0);
	},
);

worktreeTest(
	"a managed launcher preserves its clean checkout while a second plain launcher owns it",
	async ({ root, cwd, service }) => {
		const makeLauncher = async (label: string) => {
			const marker = path.join(root, `${label}-ready`);
			const finish = path.join(root, `${label}-finish`);
			const script = path.join(root, `${label}-tui.ts`);
			await writeFile(
				script,
				`
				import { existsSync, writeFileSync } from "node:fs";
				writeFileSync(${JSON.stringify(marker)}, process.cwd());
				while (!existsSync(${JSON.stringify(finish)})) await Bun.sleep(20);
			`,
			);
			return {
				start: (workingDir: string, args: string[]) =>
					Bun.spawn([process.execPath, cliEntry, ...args], {
						cwd: workingDir,
						env: {
							...subprocessEnv(root),
							CODELIA_TUI_CMD: process.execPath,
							CODELIA_TUI_ARGS: script,
						},
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					}),
				ready: () => waitForMarker(marker),
				finish: () => writeFile(finish, ""),
			};
		};
		const managed = await makeLauncher("managed");
		const plain = await makeLauncher("plain");
		const first = managed.start(cwd, ["-w"]);
		try {
			const checkout = await managed.ready();
			const second = plain.start(checkout, []);
			try {
				expect(await plain.ready()).toBe(checkout);
				expect((await service.list({ workingDir: cwd }))[1]).toMatchObject({
					pid: first.pid,
					active: true,
				});
				await managed.finish();
				expect(await first.exited).toBe(0);
				expect(existsSync(checkout)).toBe(true);
				expect((await service.list({ workingDir: cwd }))[1]).toMatchObject({
					pid: second.pid,
					active: true,
					clean: true,
				});
				await expect(
					service.remove({ workingDir: cwd, target: checkout }),
				).rejects.toMatchObject({ code: "active_worktree" });
				await plain.finish();
				expect(await second.exited).toBe(0);
				expect((await service.list({ workingDir: cwd }))[1]).toMatchObject({
					pid: null,
					active: false,
				});
				await service.remove({ workingDir: cwd, target: checkout });
				expect(existsSync(checkout)).toBe(false);
			} finally {
				await plain.finish();
				await second.exited;
			}
		} finally {
			await managed.finish();
			await first.exited;
		}
	},
);

worktreeTest(
	"a normal resume owns its checkout until the TUI exits and forwards SIGHUP to the TUI",
	async ({ root, cwd, service }) => {
		const { worktreePath } = await service.create({ workingDir: cwd });
		const subdir = path.join(worktreePath, "nested");
		await mkdir(subdir);
		const ready = path.join(root, "tui-ready");
		const tui = path.join(root, "fake-tui.ts");
		await writeFile(
			tui,
			`
			import { writeFileSync } from "node:fs";
			process.on("SIGHUP", () => { console.log("received SIGHUP"); process.exit(0); });
			writeFileSync(${JSON.stringify(ready)}, "ready");
			setInterval(() => {}, 1_000);
		`,
		);
		const env = {
			...subprocessEnv(root),
			CODELIA_TUI_CMD: process.execPath,
			CODELIA_TUI_ARGS: tui,
		};
		const launched = Bun.spawn([process.execPath, cliEntry, "--resume"], {
			cwd: subdir,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			await waitForMarker(ready);
			expect((await service.list({ workingDir: cwd }))[1]).toMatchObject({
				active: true,
				pid: launched.pid,
			});
			const blocked = Bun.spawnSync(
				[process.execPath, cliEntry, "worktree", "remove", worktreePath],
				{ cwd, env },
			);
			expect(blocked.exitCode).toBe(1);
			expect(blocked.stderr.toString()).toContain(`PID ${launched.pid}`);
			expect(blocked.stderr.toString()).toContain("--force");
			launched.kill("SIGHUP");
			expect(await launched.exited).toBe(129);
			expect(await new Response(launched.stdout).text()).toContain(
				"received SIGHUP",
			);
			expect((await service.list({ workingDir: cwd }))[1]).toMatchObject({
				active: false,
				pid: null,
			});
			const allowed = Bun.spawnSync(
				[process.execPath, cliEntry, "worktree", "remove", worktreePath],
				{ cwd, env },
			);
			expect(allowed.exitCode).toBe(0);
		} finally {
			launched.kill("SIGKILL");
			await launched.exited;
		}
	},
);

worktreeTest(
	"a real SIGHUP during setup stops the setup subprocess and removes the checkout before exit 129",
	async ({ root, cwd, storage, service, states }) => {
		const ready = path.join(root, "setup-pid");
		const setup = `printf '%s\\n' "$$" > '${ready}'; exec sleep 20`;
		const launchModule = new URL(
			"../src/tui/worktree-launch.ts",
			import.meta.url,
		).href;
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			import { launchManagedWorktree } from ${JSON.stringify(launchModule)};
			process.exitCode = await launchManagedWorktree({ detach: false }, [], async () => {
				throw new Error("TUI should not start");
			}, {
				storage: ${JSON.stringify(storage)},
				loadConfig: async () => ({ setup_command: { source: "project", command: ${JSON.stringify(setup)} } }),
				prompt: async () => "2",
			});
		`,
			],
			{ cwd, env: subprocessEnv(root), stdout: "pipe", stderr: "pipe" },
		);
		try {
			const setupPid = Number(await waitForMarker(ready));
			expect(setupPid).toBeGreaterThan(1);
			child.kill("SIGHUP");
			expect(await child.exited).toBe(129);
			expect(() => process.kill(setupPid, 0)).toThrow();
			expect(await service.list({ workingDir: cwd })).toHaveLength(1);
			expect(await states()).toEqual([]);
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	},
);

worktreeTest(
	"CLI dispatch starts the TUI process in the worktree and awaits its exit before cleanup",
	async ({ cwd, root }) => {
		const tui = path.join(root, "fake-tui.ts");
		const runtimeEntry = fileURLToPath(
			new URL("../../runtime/src/index.ts", import.meta.url),
		);
		await writeFile(
			tui,
			`
			if (!(await Bun.file("copied.local").exists())) process.exit(9);
			const runtime = Bun.spawn([process.execPath, ${JSON.stringify(runtimeEntry)}], {
				stdin: "pipe", stdout: "pipe", stderr: "inherit",
			});
			runtime.stdin.write(JSON.stringify({jsonrpc: "2.0", id: "probe", method: "worktree.list", params: {}}) + "\\n");
			const reader = runtime.stdout.getReader();
			const decoder = new TextDecoder();
			let reply = "";
			while (!reply.includes("\\n")) {
				const chunk = await reader.read();
				if (chunk.done) break;
				reply += decoder.decode(chunk.value, { stream: true });
			}
			runtime.stdin.end();
			await runtime.exited;
			console.log(process.cwd());
			console.log(JSON.parse(reply.trim()).result.current_workspace_root);
			for (const arg of process.argv.slice(2)) console.log(arg);
			process.exitCode = 7;
			`,
		);
		await writeFile(path.join(cwd, ".worktreeinclude"), "copied.local\n");
		await writeFile(path.join(cwd, "copied.local"), "fixture\n");
		const configDir = path.join(root, "config");
		const homeStorage = {
			CODELIA_LAYOUT: "xdg",
			XDG_CACHE_HOME: path.join(root, "cache"),
			XDG_CONFIG_HOME: configDir,
			XDG_DATA_HOME: path.join(root, "data"),
			XDG_STATE_HOME: path.join(root, "state"),
		};
		const configFile = path.join(configDir, "codelia", "config.json");
		await mkdir(path.dirname(configFile), { recursive: true });
		await writeFile(
			configFile,
			JSON.stringify({
				version: 1,
				update: { mode: "off" },
				worktree: {
					use_worktreeinclude: true,
					setup_command: "printf fixture",
				},
			}),
			{ mode: 0o600 },
		);
		const subprocess = Bun.spawn(
			[
				process.execPath,
				cliEntry,
				"-w",
				"--detach",
				"--base",
				"main",
				"--initial-message",
				"start here",
			],
			{
				cwd,
				env: {
					...subprocessEnv(root),
					...homeStorage,
					CODELIA_CONFIG_PATH: configFile,
					CODELIA_TUI_CMD: process.execPath,
					CODELIA_TUI_ARGS: tui,
					CODELIA_SANDBOX_ROOT: " \t ",
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [exit, stdout, stderr] = await Promise.all([
			subprocess.exited,
			new Response(subprocess.stdout).text(),
			new Response(subprocess.stderr).text(),
		]);
		expect(exit).toBe(7);
		const [worktree, runtimeRoot, context, ...args] = stdout
			.trimEnd()
			.split("\n");
		expect(worktree).toStartWith(
			path.join(homeStorage.XDG_DATA_HOME, "codelia", "worktrees") + path.sep,
		);
		expect(runtimeRoot).toBe(worktree);
		expect(context).toStartWith("--internal-launch-context=");
		const parsedContext = JSON.parse(
			context.slice("--internal-launch-context=".length),
		) as { startup_notices?: string[] };
		expect(parsedContext.startup_notices).toEqual([
			"Skipped worktree setup because stdin and stdout must be terminals to confirm it.",
		]);
		expect(args).toEqual(["--initial-message", "start here"]);
		expect(stderr).toContain("Skipped worktree setup");
		expect(stderr).toContain(`Removed clean worktree ${worktree}`);
		expect(existsSync(worktree)).toBe(false);
	},
);

worktreeTest(
	"launchManagedWorktree forwards bounded skipped-include notices to runTui",
	async ({ cwd, storage }) => {
		const { resolveRuntimeEnvironment } = await import("@codelia/runtime/sdk");
		const { buildTuiLaunchContext } = await import("../src/tui/launcher");
		const { launchManagedWorktree } = await import(
			"../src/tui/worktree-launch"
		);
		const secretsDir = path.join(cwd, "secrets");
		await writeFile(path.join(cwd, ".gitignore"), "secrets/\n");
		await writeFile(path.join(cwd, ".worktreeinclude"), "secrets/**\n");
		git(cwd, "add", ".gitignore", ".worktreeinclude");
		git(cwd, "commit", "-m", "add worktreeinclude");
		await import("node:fs/promises").then(async ({ mkdir }) => {
			await mkdir(secretsDir, { recursive: true });
			for (let i = 1; i <= 7; i += 1) {
				await writeFile(path.join(secretsDir, `k${i}.txt`), `secret-${i}\n`);
			}
		});
		const baseEnvironment = resolveRuntimeEnvironment();
		const environment = {
			...baseEnvironment,
			adapters: {
				...baseEnvironment.adapters,
				approvalProtectedPaths: [secretsDir],
			},
		};

		let receivedNotices: readonly string[] | undefined;
		const exitCode = await launchManagedWorktree(
			{ name: "notice-wt", detach: false },
			[],
			async (_args, options) => {
				receivedNotices = options?.startupNotices;
				return 0;
			},
			{
				cwd,
				storage,
				environment,
				loadConfig: async () => ({ use_worktreeinclude: true }),
				report: () => {},
			},
		);
		expect(exitCode).toBe(0);
		expect(receivedNotices).toHaveLength(6);
		expect(receivedNotices?.[0]).toContain("(protected_path).");
		expect(receivedNotices?.[5]).toBe(
			"Skipped 2 additional worktree include(s).",
		);
		const launchCtx = buildTuiLaunchContext({
			env: {},
			startupNotices: receivedNotices,
		});
		expect(launchCtx.startup_notices).toEqual(receivedNotices);
	},
);

for (const kind of ["repository", "linked worktree"]) {
	worktreeTest(
		`plain launcher inside an ignored nested ${kind} claims the enclosing managed checkout`,
		async ({ cwd, service, storage }) => {
			const { launchWithWorktreeOwnership } = await import(
				"../src/tui/worktree-launch"
			);
			await writeFile(path.join(cwd, ".gitignore"), "nested-repo/\n");
			git(cwd, "add", ".gitignore");
			git(cwd, "commit", "-m", "ignore nested repo");
			const { worktreePath } = await service.create({ workingDir: cwd });
			const nestedRepo = path.join(worktreePath, "nested-repo");
			if (kind === "repository") await initRepo(nestedRepo);
			else git(cwd, "worktree", "add", "--detach", nestedRepo);
			await launchWithWorktreeOwnership(
				[],
				async () => {
					await expect(
						service.remove({ workingDir: cwd, target: worktreePath }),
					).rejects.toMatchObject({ code: "active_worktree" });
					return 0;
				},
				nestedRepo,
				storage,
			);
			await service.remove({ workingDir: cwd, target: worktreePath });
			expect(existsSync(worktreePath)).toBe(false);
		},
	);
}
