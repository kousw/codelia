import { expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { Writable } from "node:stream";
import { runParallelTasks } from "./build-workspace.mjs";

const buildWorkspaceScript = path.resolve(
	import.meta.dir,
	"build-workspace.mjs",
);

const createMemoryStream = () => {
	let text = "";
	const stream = new Writable({
		write(chunk, _encoding, callback) {
			text += chunk.toString("utf8");
			callback();
		},
	});
	return {
		stream,
		read: () => text,
	};
};

test("runParallelTasks prefixes stdout/stderr lines including trailing line without newline", async () => {
	const out = createMemoryStream();
	const err = createMemoryStream();
	const code = await runParallelTasks(
		[
			{
				name: "alpha",
				command: process.execPath,
				args: ["-e", 'process.stdout.write("hello\\nworld");'],
			},
			{
				name: "beta",
				command: process.execPath,
				args: ["-e", 'console.error("warn line");'],
			},
		],
		{ stdout: out.stream, stderr: err.stream, handleSignals: false },
	);

	expect(code).toBe(0);
	expect(out.read()).toContain("[alpha] hello\n");
	expect(out.read()).toContain("[alpha] world\n");
	expect(err.read()).toContain("[beta] warn line\n");
});

test("runParallelTasks terminates sibling tasks on failure and propagates first non-zero exit code", async () => {
	const out = createMemoryStream();
	const err = createMemoryStream();
	const startedAt = Date.now();
	const code = await runParallelTasks(
		[
			{
				name: "fast-fail",
				command: process.execPath,
				args: ["-e", 'console.error("boom"); process.exit(7);'],
			},
			{
				name: "slow-sibling",
				command: process.execPath,
				args: ["-e", "setTimeout(() => console.log('never'), 30000);"],
			},
		],
		{
			stdout: out.stream,
			stderr: err.stream,
			handleSignals: false,
			forceKillGraceMs: 500,
		},
	);
	const elapsedMs = Date.now() - startedAt;

	expect(code).toBe(7);
	expect(err.read()).toContain("[fast-fail] boom\n");
	expect(out.read()).not.toContain("never");
	expect(elapsedMs).toBeLessThan(10_000);
});

test("runParallelTasks reports spawn errors and fails fast", async () => {
	const out = createMemoryStream();
	const err = createMemoryStream();
	const code = await runParallelTasks(
		[
			{
				name: "missing",
				command: "codelia-nonexistent-binary-for-test",
				args: [],
			},
			{
				name: "sibling",
				command: process.execPath,
				args: ["-e", "setTimeout(() => {}, 30000);"],
			},
		],
		{
			stdout: out.stream,
			stderr: err.stream,
			handleSignals: false,
			forceKillGraceMs: 500,
		},
	);

	expect(code).toBe(1);
	expect(err.read()).toContain("[missing] Failed to spawn");
});

test("build-workspace CLI rejects unexpected arguments", () => {
	let exitStatus = 0;
	try {
		execFileSync(process.execPath, [buildWorkspaceScript, "--unexpected"], {
			stdio: "pipe",
		});
	} catch (error) {
		exitStatus = error.status ?? 1;
	}
	expect(exitStatus).toBe(1);
});

if (process.platform !== "win32") {
	test("runParallelTasks escalates SIGKILL to process group when grandchild ignores SIGTERM", async () => {
		const out = createMemoryStream();
		const err = createMemoryStream();
		const startedAt = Date.now();
		const code = await runParallelTasks(
			[
				{
					name: "fail",
					command: process.execPath,
					args: ["-e", "setTimeout(() => process.exit(3), 100);"],
				},
				{
					name: "grandchild",
					command: "sh",
					args: [
						"-c",
						"(trap '' TERM; sleep 6; echo grandchild-survived) & wait",
					],
				},
			],
			{
				stdout: out.stream,
				stderr: err.stream,
				handleSignals: false,
				forceKillGraceMs: 250,
			},
		);
		const elapsedMs = Date.now() - startedAt;

		expect(code).toBe(3);
		expect(out.read()).not.toContain("grandchild-survived");
		expect(elapsedMs).toBeLessThan(3_000);
	});

	test("runParallelTasks records first failure on exit even if grandchild holds pipes open", async () => {
		const out = createMemoryStream();
		const err = createMemoryStream();
		const code = await runParallelTasks(
			[
				{
					name: "first-fail",
					command: "sh",
					args: ["-c", "(sleep 5) & exit 7"],
				},
				{
					name: "second-fail",
					command: process.execPath,
					args: ["-e", "setTimeout(() => process.exit(9), 300);"],
				},
			],
			{
				stdout: out.stream,
				stderr: err.stream,
				handleSignals: false,
				forceKillGraceMs: 250,
			},
		);

		expect(code).toBe(7);
	});

	test("runParallelTasks forwards SIGINT to children and returns 130", async () => {
		const harness = `
			import { runParallelTasks } from ${JSON.stringify(buildWorkspaceScript)};
			const code = await runParallelTasks(
				[
					{
						name: "waiter",
						command: process.execPath,
						args: [
							"-e",
							"process.on('SIGINT', () => { console.log('got-sigint'); process.exit(0); }); console.log('ready'); setInterval(() => {}, 1000);",
						],
					},
				],
				{ forceKillGraceMs: 500 },
			);
			process.exit(code);
		`;
		const child = spawn(process.execPath, ["-e", harness], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		await new Promise((resolve, reject) => {
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk) => {
				stdout += chunk;
				if (stdout.includes("[waiter] ready")) {
					child.kill("SIGINT");
				}
			});
			child.once("error", reject);
			child.once("close", (code) => {
				try {
					expect(code).toBe(130);
					expect(stdout).toContain("[waiter] got-sigint");
					resolve();
				} catch (error) {
					reject(error);
				}
			});
		});
	});
}
