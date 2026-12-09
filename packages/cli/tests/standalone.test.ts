import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { runUpdateCommand } from "../src/commands/update";
import {
	buildTuiLaunchContext,
	resolveBundledRuntimeLaunch,
	resolveTuiCommand,
} from "../src/tui/launcher";
import {
	buildUpdateCommand,
	detectInstallMethod,
} from "../src/update/install-method";
import {
	NOOP_LAUNCH_UPDATE_SESSION,
	prepareTuiLaunch,
} from "../src/update/launch";

const cli = path.resolve(import.meta.dir, "../src/index.ts");
const posix = process.platform !== "win32";
const embeddedLayout = globalThis as typeof globalThis & {
	__CODELIA_INSTALL_LAYOUT__?: string;
};

test.skipIf(!posix)(
	"standalone resolves the version-tree TUI and pins local runtime launches to the real executable",
	() => {
		const root = realpathSync(
			mkdtempSync(path.join(tmpdir(), "codelia-standalone-")),
		);
		const executable = path.join(root, "versions", "1.2.3", "bin", "codelia");
		const version = path.dirname(path.dirname(executable));
		const alias = path.join(root, "codelia");
		const original = process.execPath;
		const originalLayout = embeddedLayout.__CODELIA_INSTALL_LAYOUT__;
		try {
			mkdirSync(path.dirname(executable), { recursive: true });
			mkdirSync(path.join(version, "libexec"));
			writeFileSync(executable, "fixture");
			symlinkSync(executable, alias);
			process.execPath = alias;
			embeddedLayout.__CODELIA_INSTALL_LAYOUT__ = "standalone";
			const unexpected = () => {
				throw new Error("unexpected npm or checkout resolution");
			};
			expect(
				resolveTuiCommand({
					env: {},
					resolveOptionalTuiBinary: unexpected,
					isExecutableCandidate: unexpected,
				}),
			).toBe(path.join(version, "libexec", "codelia-tui"));
			expect(
				resolveTuiCommand({ env: { CODELIA_TUI_CMD: "/custom/tui" } }),
			).toBe(path.join(version, "libexec", "codelia-tui"));
			const runtime = { command: executable, args: ["runtime", "stdio"] };
			expect(
				resolveBundledRuntimeLaunch(
					{ CODELIA_RUNTIME_CMD: "bun", CODELIA_RUNTIME_ARGS: "wrong-entry" },
					unexpected,
				),
			).toEqual(runtime);
			const options = {
				env: {},
				cliVersion: "1.2.3",
				resolveRuntimeEntry: unexpected,
				launcherEntry: alias,
				update: {
					...NOOP_LAUNCH_UPDATE_SESSION,
					noticeFile: "/tmp/standalone-notice.json",
					startupConfirmations: ["update-mode"] as const,
				},
			};
			expect(buildTuiLaunchContext(options)).toEqual({
				cli_version: "1.2.3",
				runtime,
				update_notice_file: "/tmp/standalone-notice.json",
				update_control: { node: executable },
				startup_confirmations: ["update-mode"],
			});
			const remote = { host: "example.test", cwd: "." };
			expect(buildTuiLaunchContext({ ...options, remote })).toEqual({
				cli_version: "1.2.3",
				remote,
				update_notice_file: "/tmp/standalone-notice.json",
				update_control: { node: executable },
				startup_confirmations: ["update-mode"],
			});

			const tui = path.join(version, "libexec", "codelia-tui");
			writeFileSync(
				tui,
				`#!/bin/sh
[ -z "\${BUN_OPTIONS+x}\${BUN_BE_BUN+x}\${CODELIA_RUNTIME_CMD+x}\${CODELIA_RUNTIME_ARGS+x}\${CODELIA_TUI_CMD+x}\${CODELIA_TUI_ARGS+x}" ] || exit 23
[ "$#" -eq 1 ] || exit 24
printf '%s\n' "$1"
`,
				{ mode: 0o700 },
			);
			const launch = Bun.spawnSync(
				[
					original,
					"-e",
					`
						import { runTui } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/tui/launcher.ts"))};
						process.execPath = ${JSON.stringify(alias)};
						globalThis.__CODELIA_INSTALL_LAYOUT__ = "standalone";
						process.env.BUN_OPTIONS = "--fixture";
						process.env.BUN_BE_BUN = "1";
						process.exitCode = await runTui([]);
					`,
				],
				{
					env: {
						HOME: root,
						CODELIA_LAYOUT: "home",
						CODELIA_RUNTIME_CMD: "/ignored/command",
						CODELIA_RUNTIME_ARGS: "/ignored/args",
						CODELIA_TUI_CMD: "/ignored/tui",
						CODELIA_TUI_ARGS: "--help",
					},
					timeout: 5_000,
				},
			);
			expect(launch.exitCode, launch.stderr.toString()).toBe(0);
			const handoff = launch.stdout.toString().trim();
			const prefix = "--internal-launch-context=";
			expect(handoff.startsWith(prefix)).toBe(true);
			const launchContext = JSON.parse(handoff.slice(prefix.length));
			expect(launchContext.runtime).toEqual(runtime);
			expect(launchContext.update_control).toEqual({ node: executable });

			rmSync(path.join(version, "libexec"), { recursive: true });
			expect(() => resolveTuiCommand({ env: {} })).toThrow(
				"Invalid standalone Codelia installation",
			);
		} finally {
			process.execPath = original;
			embeddedLayout.__CODELIA_INSTALL_LAYOUT__ = originalLayout;
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("standalone update commands never touch npm and report manual hint for unmanaged installs", async () => {
	const root = realpathSync(
		mkdtempSync(path.join(tmpdir(), "codelia-standalone-update-")),
	);
	const configFile = path.join(root, "config.json");
	const cacheDir = path.join(root, "cache");
	const assetsDir = path.join(root, "assets");
	const manualVersion = path.join(root, "versions", "1.2.3");
	const executable = path.join(manualVersion, "bin", "codelia");
	const config = '{"update":{"mode":"auto"}}\n';
	const originalExec = process.execPath;
	const originalLayout = embeddedLayout.__CODELIA_INSTALL_LAYOUT__;
	const targetGlobal = globalThis as typeof globalThis & {
		__CODELIA_STANDALONE_TARGET__?: string;
	};
	const originalTarget = targetGlobal.__CODELIA_STANDALONE_TARGET__;
	try {
		mkdirSync(path.dirname(executable), { recursive: true });
		mkdirSync(path.join(manualVersion, "libexec"));
		writeFileSync(executable, "fixture");
		mkdirSync(assetsDir, { recursive: true });
		writeFileSync(
			path.join(assetsDir, "SHA256SUMS"),
			`${"a".repeat(64)}  codelia-v1.2.4-darwin-arm64.tar.gz\n`,
		);
		writeFileSync(configFile, config);
		process.execPath = executable;
		embeddedLayout.__CODELIA_INSTALL_LAYOUT__ = "standalone";
		targetGlobal.__CODELIA_STANDALONE_TARGET__ = "darwin-arm64";
		const unexpected = () => {
			throw new Error("unexpected npm resolution or runner call");
		};
		const env = {
			CODELIA_AUTO_UPDATE: "auto",
			CODELIA_RELEASE_BASE_URL: assetsDir,
		};
		const deps = {
			currentVersion: "1.2.3",
			packageRoot: null,
			configFile,
			cacheDir,
			env,
			resolveNpm: unexpected,
			runner: unexpected,
		};
		const method = detectInstallMethod(deps);
		expect(method).toMatchObject({
			kind: "standalone",
			autoApply: {
				supported: false,
				reason: "manual standalone archive installation",
			},
		});
		expect(buildUpdateCommand(method, { channel: "latest" })).toBeNull();
		const prepared = await prepareTuiLaunch({
			...deps,
			args: [],
			interactive: true,
			reexec: unexpected,
		});
		expect(prepared.kind).toBe("launch");
		if (prepared.kind === "launch") {
			await prepared.session.startBackground();
			prepared.session.dispose();
		}
		const checkLines: string[] = [];
		expect(
			await runUpdateCommand(["--check"], {
				...deps,
				out: (line) => checkLines.push(line),
				err: unexpected,
			}),
		).toBe(0);
		expect(checkLines.join("\n")).toContain(
			"Current: 1.2.3. Latest (latest): 1.2.4.",
		);
		expect(checkLines.join("\n")).toContain("standalone installer");

		const applyErrors: string[] = [];
		expect(
			await runUpdateCommand([], {
				...deps,
				out: () => undefined,
				err: (line) => applyErrors.push(line),
			}),
		).toBe(1);
		expect(applyErrors.join("\n")).toContain(
			"manual standalone archive installation",
		);

		const statusLines: string[] = [];
		expect(
			await runUpdateCommand(["--tui-status"], {
				...deps,
				out: (line) => statusLines.push(line),
				err: unexpected,
			}),
		).toBe(0);
		expect(JSON.parse(statusLines[0] ?? "{}")).toMatchObject({
			current_version: "1.2.3",
			channel: "latest",
			candidate: "1.2.4",
			auto_apply_supported: false,
		});
		expect(readFileSync(configFile, "utf8")).toBe(config);
	} finally {
		process.execPath = originalExec;
		embeddedLayout.__CODELIA_INSTALL_LAYOUT__ = originalLayout;
		targetGlobal.__CODELIA_STANDALONE_TARGET__ = originalTarget;
		rmSync(root, { recursive: true, force: true });
	}
});

test.skipIf(!posix)(
	"standalone prompt launches runtime stdio with CLI sandbox flags and a sanitized environment",
	() => {
		const root = mkdtempSync(path.join(tmpdir(), "codelia-standalone-prompt-"));
		try {
			mkdirSync(path.join(root, "bin"));
			mkdirSync(path.join(root, "libexec"));
			const executable = path.join(root, "bin", "codelia");
			const runtime = path.join(root, "fake-runtime.ts");
			const capture = path.join(root, "runtime-args.json");
			writeFileSync(
				executable,
				'#!/bin/sh\nexec "$FIXTURE_BUN" "$FIXTURE_RUNTIME" "$@"\n',
				{ mode: 0o700 },
			);
			writeFileSync(
				runtime,
				`
			import { writeFileSync } from "node:fs";
			import { createInterface } from "node:readline";
			import { parseRuntimeStdioArgs } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/commands/runtime.ts"))};
			if (process.env.BUN_OPTIONS !== undefined || process.env.BUN_BE_BUN !== undefined) process.exit(23);
			const [command, subcommand, ...args] = process.argv.slice(2);
			if (command !== "runtime" || subcommand !== "stdio") process.exit(24);
			writeFileSync(process.env.FIXTURE_CAPTURE, JSON.stringify(parseRuntimeStdioArgs(args)));
			const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
			createInterface({ input: process.stdin }).on("line", (line) => {
				const { id, method } = JSON.parse(line);
				if (method === "initialize") send({ id, result: {} });
				if (method === "run.start") {
					send({ id, result: { run_id: "standalone-fixture" } });
					send({ method: "agent.event", params: { run_id: "standalone-fixture", event: { type: "final", content: "Completed." } } });
					send({ method: "run.status", params: { run_id: "standalone-fixture", status: "completed" } });
				}
			});
		`,
			);
			const driver = `
			process.execPath = process.env.FIXTURE_EXECUTABLE;
			globalThis.__CODELIA_INSTALL_LAYOUT__ = "standalone";
			process.env.BUN_OPTIONS = "--fixture";
			process.env.BUN_BE_BUN = "1";
			process.argv = [process.execPath, "cli", "-p", "fixture", "--sandbox-mode", "readonly"];
			await import(${JSON.stringify(cli)});
		`;
			const result = Bun.spawnSync([process.execPath, "-e", driver], {
				env: {
					PATH: process.env.PATH,
					FIXTURE_BUN: process.execPath,
					FIXTURE_EXECUTABLE: executable,
					FIXTURE_RUNTIME: runtime,
					FIXTURE_CAPTURE: capture,
					CODELIA_RUNTIME_CMD: "/ignored/runtime-override",
				},
				timeout: 5_000,
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(result.stdout.toString().trim()).toBe("Completed.");
			expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual({
				startupFromStdin: false,
				options: { sandboxMode: "readonly" },
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(!posix)(
	"internal child handles the FD 3 bootstrap and skips ordinary CLI package-root resolution",
	async () => {
		const root = mkdtempSync(path.join(tmpdir(), "codelia-internal-child-"));
		const probe = path.join(root, "preload.ts");
		const marker = path.join(root, "package-root-access");
		const id = randomUUID();
		writeFileSync(
			probe,
			`
		import fs from "node:fs";
		const realpath = fs.realpathSync;
		fs.realpathSync = function (file, ...args) {
			if (file === ${JSON.stringify(cli)}) fs.writeFileSync(${JSON.stringify(marker)}, "");
			return realpath(file, ...args);
		};
		fs.realpathSync.native = realpath.native;
	`,
		);
		const child = spawn(
			process.execPath,
			["--preload", probe, cli, "__internal", "subagent-child"],
			{
				cwd: root,
				stdio: ["pipe", "pipe", "pipe", "pipe"],
			},
		);
		const closed = once(child, "close");
		const deadline = setTimeout(() => child.kill("SIGKILL"), 4_000);
		try {
			const stdout = createInterface({ input: child.stdout });
			const response = once(stdout, "line");
			const bootstrap = {
				version: 1,
				task_id: id,
				prompt: "fixture",
				workspace_root: root,
				model: { provider: "openai", name: "gpt-5" },
				permission: {
					tool_allowlist: [],
					workspace_access: "read-only",
					max_steps: 1,
				},
				lineage: {
					tree_id: "fixture",
					node_id: id,
					parent_node_id: "parent",
					owner_session_id: "owner",
					depth: 1,
					spawn_index: 1,
					context_mode: "fresh",
					effective_policy_id: "fixture",
					workspace_lease_id: id,
				},
			};
			const bootstrapPipe = child.stdio[3] as Writable;
			bootstrapPipe.write(`${JSON.stringify(bootstrap)}\n`);
			child.stdin.write(
				'{"jsonrpc":"2.0","id":"init","method":"initialize","params":{}}\n',
			);
			const line = await Promise.race([
				response.then(([line]) => line),
				closed.then(() => null),
			]);
			expect(line).toBeString();
			expect(JSON.parse(line)).toMatchObject({
				id: "init",
				result: { server_capabilities: { supported_task_kinds: [] } },
			});
			expect(existsSync(marker)).toBe(false);
		} finally {
			clearTimeout(deadline);
			child.kill("SIGKILL");
			await closed;
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("unknown internal commands exit nonzero without launching the TUI", () => {
	const result = Bun.spawnSync(
		[process.execPath, cli, "__internal", "unknown"],
		{ timeout: 4_000 },
	);
	expect(result.exitCode).toBe(1);
	expect(result.stdout.toString()).toBe("");
	expect(result.stderr.toString().trim()).toBe(
		"Unknown internal Codelia command.",
	);
});
