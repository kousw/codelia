import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { bunIsolationArgs, resolveBunEmptyConfigPath } from "@codelia/storage";
import { TUI_LAUNCH_CONTEXT_FLAG } from "../src/tui/launch-args";

const cliPackageRoot = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(cliPackageRoot, "..", "..");
const cliSrcEntry = path.join(cliPackageRoot, "src", "index.ts");
const runtimeSrcEntry = path.join(
	repoRoot,
	"packages",
	"runtime",
	"src",
	"index.ts",
);
const emptyBunfig = path.join(
	repoRoot,
	"packages",
	"storage",
	"bunfig.empty.toml",
);

const extractLaunchContext = (args: string[]): Record<string, unknown> => {
	const flag = args.find((arg) =>
		arg.startsWith(`${TUI_LAUNCH_CONTEXT_FLAG}=`),
	);
	if (!flag) {
		throw new Error(`Missing ${TUI_LAUNCH_CONTEXT_FLAG} in args: ${args}`);
	}
	return JSON.parse(flag.slice(`${TUI_LAUNCH_CONTEXT_FLAG}=`.length));
};

describe("Bun source CLI launch & isolation", () => {
	test("bunIsolationArgs resolves packages/storage/bunfig.empty.toml", () => {
		expect(resolveBunEmptyConfigPath()).toBe(emptyBunfig);
		expect(bunIsolationArgs()).toEqual([
			"--no-env-file",
			`--config=${emptyBunfig}`,
		]);
	});

	test("bun src/index.ts resolves runtime to packages/runtime/src/index.ts with isolation flags on runtime and update_control and strips CODELIA_TUI_CMD", () => {
		const tempDir = mkdtempSync(path.join(os.tmpdir(), "codelia-cli-src-"));
		try {
			const fakeTui = path.join(tempDir, "fake-tui.ts");
			writeFileSync(
				fakeTui,
				`console.log(JSON.stringify({
	args: process.argv.slice(2),
	tuiCmd: process.env.CODELIA_TUI_CMD ?? null,
	tuiArgs: process.env.CODELIA_TUI_ARGS ?? null,
}));
`,
				"utf8",
			);

			const result = Bun.spawnSync(
				[
					process.execPath,
					"--no-env-file",
					`--config=${emptyBunfig}`,
					cliSrcEntry,
				],
				{
					cwd: tempDir,
					env: {
						...process.env,
						CODELIA_TUI_CMD: process.execPath,
						CODELIA_TUI_ARGS: fakeTui,
						CODELIA_HOME: path.join(tempDir, "codelia-home"),
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);

			expect(result.exitCode).toBe(0);
			const payload = JSON.parse(result.stdout.toString("utf8").trim()) as {
				args: string[];
				tuiCmd: string | null;
				tuiArgs: string | null;
			};
			expect(payload.tuiCmd).toBeNull();
			expect(payload.tuiArgs).toBeNull();

			const context = extractLaunchContext(payload.args) as {
				runtime?: { command: string; args: string[] };
				update_control?: {
					node: string;
					runtime_args?: string[];
					entry?: string;
				};
			};
			expect(context.runtime?.command).toBe(process.execPath);
			expect(context.runtime?.args).toEqual([
				"--no-env-file",
				`--config=${emptyBunfig}`,
				runtimeSrcEntry,
			]);
			expect(context.update_control).toEqual({
				node: process.execPath,
				runtime_args: ["--no-env-file", `--config=${emptyBunfig}`],
				entry: cliSrcEntry,
			});
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("prompt mode (-p) strips CODELIA_TUI_CMD and CODELIA_TUI_ARGS from the runtime environment", () => {
		const tempDir = mkdtempSync(path.join(os.tmpdir(), "codelia-prompt-env-"));
		try {
			const markerPath = path.join(tempDir, "runtime-env.json");
			const fakeRuntime = path.join(tempDir, "fake-runtime.ts");
			writeFileSync(
				fakeRuntime,
				`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({
	tuiCmd: process.env.CODELIA_TUI_CMD ?? null,
	tuiArgs: process.env.CODELIA_TUI_ARGS ?? null,
}), "utf8");
process.exit(0);
`,
				"utf8",
			);

			const result = Bun.spawnSync(
				[
					process.execPath,
					"--no-env-file",
					`--config=${emptyBunfig}`,
					cliSrcEntry,
					"-p",
					"hello",
				],
				{
					cwd: tempDir,
					env: {
						...process.env,
						CODELIA_TUI_CMD: "/dev/debug-tui",
						CODELIA_TUI_ARGS: "--dev-flag",
						CODELIA_RUNTIME_CMD: process.execPath,
						CODELIA_RUNTIME_ARGS: `--no-env-file --config=${JSON.stringify(emptyBunfig)} ${JSON.stringify(fakeRuntime)}`,
						CODELIA_HOME: path.join(tempDir, "codelia-home"),
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);

			// Fake runtime exits before JSON-RPC initialize completes; we only care
			// that it started with CODELIA_TUI_CMD/_ARGS stripped.
			expect(existsSync(markerPath)).toBe(true);
			const recorded = JSON.parse(readFileSync(markerPath, "utf8"));
			expect(recorded).toEqual({
				tuiCmd: null,
				tuiArgs: null,
			});
			expect(result.exitCode).not.toBe(0);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("isolation flags prevent Bun and the real runtime entrypoint from loading cwd .env and bunfig.toml preload", () => {
		const tempDir = mkdtempSync(path.join(os.tmpdir(), "codelia-bun-iso-"));
		try {
			const poisonMarker = path.join(tempDir, "preload-ran.txt");
			writeFileSync(
				path.join(tempDir, ".env"),
				"CODELIA_SANDBOX_ROOT=./\nCODELIA_TEST_DOTENV_MARKER=leaked\n",
				"utf8",
			);
			writeFileSync(
				path.join(tempDir, "poison.ts"),
				`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(poisonMarker)}, "ran", "utf8");
`,
				"utf8",
			);
			writeFileSync(
				path.join(tempDir, "bunfig.toml"),
				'preload = ["./poison.ts"]\n',
				"utf8",
			);

			const probeScript = path.join(tempDir, "probe.ts");
			writeFileSync(
				probeScript,
				`console.log(JSON.stringify({
	sandboxRoot: process.env.CODELIA_SANDBOX_ROOT ?? null,
	dotenvMarker: process.env.CODELIA_TEST_DOTENV_MARKER ?? null,
}));
`,
				"utf8",
			);

			const cleanEnv: NodeJS.ProcessEnv = {
				...process.env,
				HOME: tempDir,
				CODELIA_HOME: path.join(tempDir, "codelia-home"),
			};
			delete cleanEnv.CODELIA_SANDBOX_ROOT;
			delete cleanEnv.CODELIA_TEST_DOTENV_MARKER;

			// Isolated invocation (exact flags passed to CLI and runtime): neither .env nor preload runs.
			const isolated = Bun.spawnSync(
				[process.execPath, ...bunIsolationArgs(), probeScript],
				{
					cwd: tempDir,
					env: cleanEnv,
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			expect(isolated.exitCode).toBe(0);
			expect(JSON.parse(isolated.stdout.toString("utf8").trim())).toEqual({
				sandboxRoot: null,
				dotenvMarker: null,
			});
			expect(existsSync(poisonMarker)).toBe(false);

			// Real runtime entrypoint with immediate EOF on stdin also does not execute cwd preload.
			const realRuntime = Bun.spawnSync(
				[process.execPath, ...bunIsolationArgs(), runtimeSrcEntry],
				{
					cwd: tempDir,
					env: cleanEnv,
					stdin: new Uint8Array(),
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			expect(realRuntime.exitCode).toBe(0);
			expect(existsSync(poisonMarker)).toBe(false);

			// Negative control: plain bun in the same directory loads both .env and bunfig.toml preload.
			const unisolated = Bun.spawnSync([process.execPath, probeScript], {
				cwd: tempDir,
				env: cleanEnv,
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(unisolated.exitCode).toBe(0);
			expect(JSON.parse(unisolated.stdout.toString("utf8").trim())).toEqual({
				sandboxRoot: "./",
				dotenvMarker: "leaked",
			});
			expect(existsSync(poisonMarker)).toBe(true);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
