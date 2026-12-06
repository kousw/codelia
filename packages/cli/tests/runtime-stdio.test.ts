import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveTopLevelAction } from "../src/basic-options";
import { parseRuntimeStdioArgs } from "../src/commands/runtime";

test("runtime stdio dispatches independently of TUI flags and parses workspace options", () => {
	expect(resolveTopLevelAction(["runtime", "stdio", "--cwd=-p"])).toBe(
		"runtime",
	);
	expect(
		parseRuntimeStdioArgs([
			"--cwd",
			"/tmp/work tree",
			"--sandbox-mode=readonly",
		]),
	).toEqual({
		startupFromStdin: false,
		options: { workingDir: "/tmp/work tree", sandboxMode: "readonly" },
	});
	expect(parseRuntimeStdioArgs(["--startup-from-stdin"]).startupFromStdin).toBe(
		true,
	);
	expect(
		parseRuntimeStdioArgs(["--internal-env-origin", "headless"]).options,
	).toEqual({ shellSnapshotEnvOrigin: "headless" });
});

test.each([
	{ args: ["--cwd"] },
	{ args: ["--sandbox-mode", "unknown"] },
	{ args: ["--startup-from-stdin", "--cwd", "/tmp"] },
	{ args: ["--cwd=one", "--cwd=two"] },
	{ args: ["--internal-env-origin"] },
	{ args: ["--internal-env-origin=unknown"] },
	{
		args: [
			"--internal-env-origin=terminal",
			"--internal-env-origin",
			"headless",
		],
	},
	{ args: ["--startup-from-stdin", "--internal-env-origin=headless"] },
	{ args: ["--unknown"] },
])("runtime stdio rejects invalid or ambiguous flags %#", ({ args }) => {
	expect(() => parseRuntimeStdioArgs(args)).toThrow();
});

const spawnRuntimeStdio = (
	cwd: string,
	flags: string[],
	env: NodeJS.ProcessEnv = {},
) =>
	Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "../src/index.ts"),
			"runtime",
			"stdio",
			...flags,
		],
		{
			cwd,
			env: {
				...process.env,
				HOME: cwd,
				USERPROFILE: cwd,
				CODELIA_LAYOUT: "home",
				CODELIA_CONFIG_PATH: undefined,
				CODELIA_SANDBOX_MODE: "workspace-write",
				CODELIA_SANDBOX_ROOT: undefined,
				...env,
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5_000,
			killSignal: "SIGKILL",
		},
	);

test("runtime stdio initializes with the flags forwarded by the TUI", async () => {
	const temp = await mkdtemp(path.join(tmpdir(), "codelia-runtime-tui-flags-"));
	try {
		const flags = [
			"--sandbox-mode",
			"workspace-write",
			"--internal-env-origin=terminal",
		];
		expect(parseRuntimeStdioArgs(flags).options).toEqual({
			sandboxMode: "workspace-write",
			shellSnapshotEnvOrigin: "terminal",
		});
		const child = spawnRuntimeStdio(temp, flags);
		child.stdin.write(
			'{"jsonrpc":"2.0","id":"init","method":"initialize","params":{}}\n',
		);
		child.stdin.end();
		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(exit, stderr).toBe(0);
		expect(
			stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toContainEqual(
			expect.objectContaining({
				jsonrpc: "2.0",
				id: "init",
				result: expect.objectContaining({
					sandbox_mode: expect.objectContaining({
						value: "workspace-write",
						source: "cli",
					}),
					server_capabilities: expect.objectContaining({
						supports_shell_snapshot: expect.any(Boolean),
					}),
				}),
			}),
		);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}, 8_000);

test.each(["--cwd", "--startup-from-stdin"])(
	"%s sets the workspace for relative runtime paths and reports CLI sandbox provenance",
	async (mode) => {
		const temp = await mkdtemp(path.join(tmpdir(), "codelia-runtime-stdio-"));
		try {
			const workspace = "workspace 雪 ' ` $";
			const cwd = path.join(temp, workspace);
			await mkdir(cwd);
			const git = Bun.spawnSync(["git", "init", "--quiet", cwd]);
			if (git.exitCode !== 0) throw new Error(git.stderr.toString());
			const config = "relative-config.json";
			await writeFile(
				path.join(cwd, config),
				JSON.stringify({
					version: 1,
					tui: { theme: "ocean" },
				}),
			);
			const child = spawnRuntimeStdio(
				temp,
				mode === "--cwd"
					? [mode, workspace, "--sandbox-mode=readonly"]
					: [mode],
				{ CODELIA_CONFIG_PATH: config },
			);
			const lines = [
				...(mode === "--startup-from-stdin"
					? [
							{
								type: "runtime.startup",
								cwd: `~/${workspace}`,
								sandbox_mode: "readonly",
							},
						]
					: []),
				{ jsonrpc: "2.0", id: "root", method: "worktree.list" },
				{ jsonrpc: "2.0", id: "mode", method: "sandbox.get" },
				{ jsonrpc: "2.0", id: "config", method: "initialize", params: {} },
			].map((message) => JSON.stringify(message));
			child.stdin.write(`${lines.join("\n")}\n`);
			child.stdin.end();
			const [exit, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			if (exit !== 0) throw new Error(stderr);
			const messages: Array<{ id: string; result: unknown }> = stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(messages.find(({ id }) => id === "root")?.result).toMatchObject({
				current_workspace_root: await realpath(cwd),
			});
			expect(messages.find(({ id }) => id === "mode")?.result).toMatchObject({
				effective: { value: "readonly", source: "cli" },
				project: { writable: false, reason: "cli_override" },
			});
			expect(messages.find(({ id }) => id === "config")?.result).toMatchObject({
				tui: { theme: "ocean" },
			});
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	},
	8_000,
);

test.each([
	[
		"unsupported home user",
		`${JSON.stringify({ type: "runtime.startup", cwd: "~someuser/work" })}\n`,
		"~user is unsupported",
	],
	["malformed", "{broken}\n", "Invalid runtime startup envelope"],
	[
		"oversized",
		" ".repeat(64 * 1024 + 1),
		"Runtime startup envelope exceeds 64 KiB",
	],
])(
	"runtime stdio exits with stdin still open on %s startup failure",
	async (_case, line, message) => {
		const temp = await mkdtemp(
			path.join(tmpdir(), "codelia-runtime-bad-startup-"),
		);
		try {
			const child = spawnRuntimeStdio(temp, ["--startup-from-stdin"]);
			child.stdin.write(line);
			child.stdin.flush();
			const [exit, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exit).toBe(1);
			expect(stdout).toBe("");
			expect(stderr).toContain(message);
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	},
	8_000,
);
