import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

export const poisonedBunEnv = {
	BUN_OPTIONS: "--fixture",
	// Bun intercepts BUN_BE_BUN=1 before the standalone entrypoint.
	BUN_BE_BUN: "0",
	BUN_CONFIG_VERBOSE_FETCH: "1",
	CODELIA_SMOKE_ENV_CANARY: "kept",
};

export function isolatedEnv(home, tmp, extra = {}) {
	return {
		HOME: home,
		USERPROFILE: home,
		TMPDIR: tmp,
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		LANG: "C",
		NODE_PATH: "",
		GIT_CONFIG_NOSYSTEM: "1",
		CODELIA_AUTH_STORAGE: "file",
		...extra,
	};
}

export function assertNoDependencyTree(directory) {
	for (let dir = directory; ; dir = path.dirname(dir)) {
		for (const entry of ["node_modules", ".git"]) {
			assert.ok(
				!existsSync(path.join(dir, entry)),
				`unexpected ${entry} in ${dir}`,
			);
		}
		if (dir === path.dirname(dir)) return;
	}
}

export function startProcess(
	executable,
	args,
	{ fd3 = false, timeout = 15_000, ...options },
) {
	const started = performance.now();
	const child = spawn(executable, args, {
		stdio: ["pipe", "pipe", "pipe", ...(fd3 ? ["pipe"] : [])],
		timeout,
		killSignal: "SIGKILL",
		...options,
	});
	const stdout = [];
	const stderr = [];
	let spawnError;
	child.on("error", (error) => {
		spawnError = error;
	});
	child.stdout.on("data", (chunk) => stdout.push(chunk));
	child.stderr.on("data", (chunk) => stderr.push(chunk));
	// Early process exit can close a pipe before input is flushed. The exit/EOF
	// assertions report the process failure with its captured output.
	for (const stream of [child.stdin, child.stdio[3]].filter(Boolean)) {
		stream.on("error", (error) => {
			if (error.code !== "EPIPE" && error.code !== "ECONNRESET")
				spawnError ??= error;
		});
	}
	const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })[
		Symbol.asyncIterator
	]();
	const exited = new Promise((resolve) => {
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
	const diagnostic = () =>
		`${path.basename(executable)} ${args.join(" ")}\nstdout: ${Buffer.concat(stdout)}\nstderr: ${Buffer.concat(stderr)}`;
	return {
		child,
		exited,
		elapsed: () => Math.round(performance.now() - started),
		async nextLine() {
			const line = await reader.next();
			assert.equal(line.done, false, `unexpected EOF: ${diagnostic()}`);
			return line.value;
		},
		async finish(expected = 0) {
			const { code, signal } = await exited;
			if (spawnError) throw spawnError;
			assert.equal(signal, null, diagnostic());
			assert.equal(code, expected, diagnostic());
			return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
		},
		async stop() {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

export async function runProcess(
	executable,
	args,
	options,
	input,
	expected = 0,
) {
	const process = startProcess(executable, args, options);
	process.child.stdin.end(input);
	return process.finish(expected);
}
