import { expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	buildCliDevInvocation,
	collectMissingNativeCompanionWarnings,
	resolveDebugTuiBinaryPath,
	stripBunEnv,
} from "./run-cli-dev.mjs";

const rootDir = path.resolve(import.meta.dir, "..");
const runCliDevScript = path.join(rootDir, "scripts", "run-cli-dev.mjs");
const emptyBunfig = path.join(
	rootDir,
	"packages",
	"storage",
	"bunfig.empty.toml",
);

test("stripBunEnv removes BUN_* variables while preserving unrelated env vars", () => {
	expect(
		stripBunEnv(
			{
				PATH: "/usr/bin",
				BUN_OPTIONS: "--preload=bad.ts",
				BUN_BE_BUN: "1",
				CODELIA_DEBUG: "rpc",
			},
			"darwin",
		),
	).toEqual({
		PATH: "/usr/bin",
		CODELIA_DEBUG: "rpc",
	});
});

test("buildCliDevInvocation sets debug TUI, isolation flags, defines, respects CARGO_TARGET_DIR and CODELIA_TUI_CMD", () => {
	const defaultRun = buildCliDevInvocation({
		cliArgs: ["--help"],
		env: { BUN_OPTIONS: "--evil" },
		repoRoot: rootDir,
		platform: "darwin",
		bunExecutable: "/opt/bun",
		versionMeta: { version: "1.2.3", build: "deadbeef-src" },
	});

	expect(defaultRun.command).toBe("/opt/bun");
	expect(defaultRun.env.CODELIA_TUI_CMD).toBe(
		resolveDebugTuiBinaryPath(rootDir, "darwin", {}),
	);
	expect(defaultRun.env.BUN_OPTIONS).toBeUndefined();
	expect(defaultRun.args).toEqual([
		"--no-env-file",
		`--config=${emptyBunfig}`,
		"--define",
		'__CODELIA_CLI_VERSION__="1.2.3"',
		"--define",
		'__CODELIA_CLI_BUILD__="deadbeef-src"',
		path.join(rootDir, "packages", "cli", "src", "index.ts"),
		"--help",
	]);

	const customTargetDir = path.join(os.tmpdir(), "custom-cargo-target");
	const customTarget = buildCliDevInvocation({
		env: { CARGO_TARGET_DIR: customTargetDir },
		repoRoot: rootDir,
		platform: "darwin",
		bunExecutable: "/opt/bun",
		versionMeta: { version: "1.2.3", build: "src" },
	});
	expect(customTarget.env.CODELIA_TUI_CMD).toBe(
		path.join(customTargetDir, "debug", "codelia-tui"),
	);

	const overridden = buildCliDevInvocation({
		env: { CODELIA_TUI_CMD: "/custom/tui" },
		repoRoot: rootDir,
		platform: "darwin",
		bunExecutable: "/opt/bun",
		versionMeta: { version: "1.2.3", build: "src" },
	});
	expect(overridden.env.CODELIA_TUI_CMD).toBe("/custom/tui");
});

test("collectMissingNativeCompanionWarnings reports missing helper and Linux MXC launcher", () => {
	const missingLinux = collectMissingNativeCompanionWarnings({
		repoRoot: "/repo",
		platform: "linux",
		arch: "x64",
		env: {},
		existsSync: () => false,
	});
	expect(missingLinux).toHaveLength(2);
	expect(missingLinux[0]).toContain("bun run helper:build");
	expect(missingLinux[1]).toContain("bun run mxc:build");

	const presentDarwin = collectMissingNativeCompanionWarnings({
		repoRoot: "/repo",
		platform: "darwin",
		arch: "arm64",
		env: {},
		existsSync: () => true,
	});
	expect(presentDarwin).toEqual([]);
});

test("run-cli-dev preserves caller cwd, injects version defines, works via symlink, and ignores cwd .env/bunfig.toml", () => {
	const tempDir = mkdtempSync(path.join(os.tmpdir(), "codelia-run-cli-dev-"));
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

		const fakeTui = path.join(tempDir, "fake-tui.ts");
		writeFileSync(
			fakeTui,
			`console.log(JSON.stringify({
	cwd: process.cwd(),
	args: process.argv.slice(2),
	tuiCmd: process.env.CODELIA_TUI_CMD ?? null,
	sandboxRoot: process.env.CODELIA_SANDBOX_ROOT ?? null,
	dotenvMarker: process.env.CODELIA_TEST_DOTENV_MARKER ?? null,
}));
`,
			"utf8",
		);

		const env = {
			...process.env,
			CODELIA_TUI_CMD: process.execPath,
			CODELIA_TUI_ARGS: `--no-env-file --config=${emptyBunfig} ${fakeTui}`,
			CODELIA_HOME: path.join(tempDir, "codelia-home"),
		};
		delete env.CODELIA_SANDBOX_ROOT;
		delete env.CODELIA_TEST_DOTENV_MARKER;

		const symlinkPath = path.join(tempDir, "run-cli-dev-link.mjs");
		symlinkSync(runCliDevScript, symlinkPath);

		const result = Bun.spawnSync(
			[
				process.execPath,
				"--no-env-file",
				`--config=${emptyBunfig}`,
				symlinkPath,
			],
			{
				cwd: tempDir,
				env,
				stdout: "pipe",
				stderr: "pipe",
			},
		);

		expect(result.exitCode).toBe(0);
		const payload = JSON.parse(result.stdout.toString("utf8").trim());
		expect(path.basename(payload.cwd)).toBe(path.basename(tempDir));
		expect(payload.tuiCmd).toBeNull();
		expect(payload.sandboxRoot).toBeNull();
		expect(payload.dotenvMarker).toBeNull();
		expect(existsSync(poisonMarker)).toBe(false);

		const ctxFlag = payload.args.find((arg) =>
			arg.startsWith("--internal-launch-context="),
		);
		expect(ctxFlag).toBeDefined();
		const ctx = JSON.parse(
			(ctxFlag ?? "").slice("--internal-launch-context=".length),
		);
		expect(ctx.cli_version).not.toBe("0.0.0");
		expect(ctx.cli_build).toMatch(/src$/);
		expect(ctx.runtime?.args).toEqual([
			"--no-env-file",
			`--config=${emptyBunfig}`,
			path.join(rootDir, "packages", "runtime", "src", "index.ts"),
		]);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});
