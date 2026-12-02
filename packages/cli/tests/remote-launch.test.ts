import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	resolveTopLevelAction,
	TOP_LEVEL_HELP_TEXT,
} from "../src/basic-options";
import { buildTuiArgs } from "../src/tui/launcher";
import {
	parseRemoteLaunchArgs,
	parseRemoteTarget,
} from "../src/tui/remote-options";

test("SSH identifies the destination without modifying the remote directory", () => {
	for (const [value, host, cwd] of [
		["host", "host", "."],
		["user@host:/a path/[b]", "user@host", "/a path/[b]"],
		["User_1@host-2.local", "User_1@host-2.local", "."],
		["[2001:db8::1]:/a:'; $()", "2001:db8::1", "/a:'; $()"],
		["user@[2001:db8::1]:/a", "user@2001:db8::1", "/a"],
	]) {
		expect(parseRemoteTarget(value)).toEqual({ host, cwd });
	}
	expect(TOP_LEVEL_HELP_TEXT).toContain("--ssh-remote-cmd");
	expect(
		resolveTopLevelAction(["--ssh", "host", "--ssh-remote-cmd", "-p"]),
	).toBe("tui");
});

test("SSH rejects unsafe hosts and launcher mode conflicts", () => {
	for (const target of [
		"",
		"-oProxyCommand=anything",
		"user@-host",
		"-user@host",
		"höst",
		"雪@host",
		"雪@[2001:db8::1]",
		"bad host",
		"a\0b",
		"a\nb",
		"a\u0085b",
		"host:",
		"host:/bad\npath",
		"[invalid]",
	]) {
		expect(() => parseRemoteLaunchArgs(["--ssh", target])).toThrow();
	}
	for (const args of [
		["-w", "--ssh", "host"],
		["-p", "prompt", "--ssh=host"],
		["--ssh", "host", "--prompt=prompt"],
	]) {
		expect(() => parseRemoteLaunchArgs(args)).toThrow(/cannot be combined/);
	}
	expect(() => parseRemoteLaunchArgs(["--ssh-remote-cmd=custom"])).toThrow(
		/requires --ssh/,
	);
});

test("unbracketed IPv6 is rejected before splitting the working directory", () => {
	for (const target of ["2001:db8::1", "me@2001:db8::1:/tmp", "::1"]) {
		expect(() => parseRemoteTarget(target)).toThrow(/brackets/);
	}
});

test("SSH options after the separator are rejected", () => {
	for (const [argument, flag] of [
		["--ssh", "--ssh"],
		["--ssh=buildbox", "--ssh"],
		["--ssh-remote-cmd", "--ssh-remote-cmd"],
		["--ssh-remote-cmd=codelia", "--ssh-remote-cmd"],
	]) {
		expect(() =>
			parseRemoteLaunchArgs([
				"--",
				argument,
				"buildbox",
				"--initial-message=hello",
			]),
		).toThrow(`Place ${flag} before --.`);
	}
	const args = ["--", "--ssh-example", "--initial-message=hello"];
	expect(parseRemoteLaunchArgs(args)).toEqual({ forwardedArgs: args });
	const valueArgs = ["--", "--initial-message", "--ssh"];
	expect(parseRemoteLaunchArgs(valueArgs)).toEqual({
		forwardedArgs: valueArgs,
	});
});

test("the CLI exits before a local launch when SSH is after --", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "../src/index.ts"),
			// Bun consumes the first separator rather than passing it to the script.
			"--",
			"--",
			"--ssh",
			"buildbox",
			"--initial-message=hello",
		],
		{ stdout: "pipe", stderr: "pipe", timeout: 5_000 },
	);
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(code).toBe(1);
	expect(stdout).toBe("");
	expect(stderr).toContain("Place --ssh before --.");
});

test("a bare CODELIA_TUI_ARGS separator cannot swallow the SSH handoff", () => {
	const args = buildTuiArgs(
		{ remote: { host: "host", cwd: "/remote", command: "custom" } },
		["--initial-message=hello"],
		["--"],
	);
	expect(args[0]).toStartWith("--internal-launch-context=");
	expect(args.slice(1)).toEqual([
		"--ssh=host:/remote",
		"--ssh-remote-cmd=custom",
		"--",
		"--initial-message=hello",
	]);
});

test.each([true, false])(
	"remote launch requires TUI SSH support (advertised=%s)",
	async (compatible) => {
		const root = await mkdtemp(path.join(tmpdir(), "codelia-cli-ssh-"));
		try {
			const fakeTui = path.join(root, "print-args.ts");
			await writeFile(
				fakeTui,
				[
					"const args = process.argv.slice(2);",
					"const separator = args.indexOf('--');",
					"const flags = separator === -1 ? args : args.slice(0, separator);",
					"if (flags.includes('--help')) {",
					compatible
						? "  console.log('  --ssh <host>[:<path>]');"
						: "  console.log('  --version');",
					"} else {",
					"  console.log(flags.some((arg) => arg.startsWith('--ssh=')) ? JSON.stringify(args) : 'launched local runtime');",
					"}",
				].join("\n"),
			);
			const remoteCwd = "/workspace with '; $(literal) `literal`";
			const remoteCommand = "/opt/codelia runtime stdio --startup-from-stdin";
			const child = Bun.spawn(
				[
					process.execPath,
					path.join(import.meta.dir, "../src/index.ts"),
					"--ssh",
					`user@[2001:db8::1]:${remoteCwd}`,
					"--ssh-remote-cmd",
					remoteCommand,
					"--initial-message=hello",
				],
				{
					cwd: root,
					env: {
						...process.env,
						HOME: root,
						USERPROFILE: root,
						CODELIA_LAYOUT: "home",
						CODELIA_CONFIG_PATH: undefined,
						CODELIA_AUTO_UPDATE: "off",
						CODELIA_TUI_CMD: process.execPath,
						CODELIA_TUI_ARGS: "print-args.ts --",
					},
					stdout: "pipe",
					stderr: "pipe",
					timeout: 5_000,
				},
			);
			const [code, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			if (!compatible) {
				expect(code).toBe(1);
				expect(stdout).toBe("");
				expect(stderr).toContain("The selected TUI does not support SSH");
				return;
			}
			expect(code, stderr).toBe(0);
			const args = JSON.parse(stdout) as string[];
			const [context, ...forwarded] = args;
			expect(context.startsWith("--internal-launch-context=")).toBe(true);
			expect(
				JSON.parse(context.slice("--internal-launch-context=".length)),
			).toMatchObject({
				remote: {
					host: "user@2001:db8::1",
					cwd: remoteCwd,
					command: remoteCommand,
				},
			});
			expect(forwarded).toEqual([
				`--ssh=user@[2001:db8::1]:${remoteCwd}`,
				`--ssh-remote-cmd=${remoteCommand}`,
				"--",
				"--initial-message=hello",
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test("SSH options passed via CODELIA_TUI_ARGS are rejected before launch", async () => {
	for (const prefixArgs of [
		["--ssh=buildbox"],
		["--ssh", "buildbox"],
		["--", "--ssh=buildbox"],
		["--base", "--ssh=buildbox"],
		["--ssh-remote-cmd=codelia"],
	]) {
		expect(() => buildTuiArgs({}, [], prefixArgs)).toThrow(
			/instead of CODELIA_TUI_ARGS/,
		);
	}
	expect(() =>
		parseRemoteLaunchArgs(["--", "--base", "--ssh=buildbox"]),
	).toThrow("Place --ssh before --.");
	expect(buildTuiArgs({}, [], ["--initial-message", "--ssh"])).toContain(
		"--ssh",
	);

	const root = await mkdtemp(path.join(tmpdir(), "codelia-remote-env-"));
	try {
		await writeFile(
			path.join(root, "fake-tui.ts"),
			'console.log("should-not-run");',
		);
		const child = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "../src/index.ts")],
			{
				cwd: root,
				env: {
					...process.env,
					HOME: root,
					USERPROFILE: root,
					CODELIA_LAYOUT: "home",
					CODELIA_CONFIG_PATH: undefined,
					CODELIA_AUTO_UPDATE: "off",
					CODELIA_TUI_CMD: process.execPath,
					CODELIA_TUI_ARGS: "fake-tui.ts --ssh=buildbox",
				},
				stdout: "pipe",
				stderr: "pipe",
				timeout: 5_000,
			},
		);
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toContain(
			"Pass --ssh to codelia directly instead of CODELIA_TUI_ARGS.",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
