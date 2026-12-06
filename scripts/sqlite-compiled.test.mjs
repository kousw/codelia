import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { STANDALONE_COMPILE_FLAGS } from "./build-standalone.mjs";
import {
	assertNoDependencyTree,
	isolatedEnv,
	runProcess,
	startProcess,
} from "./standalone-test-process.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const fixture = "packages/cli/tests/fixtures/sqlite-compiled.ts";
const targets = ["darwin-arm64", "linux-x64", "linux-arm64"];
const skip = !targets.includes(`${process.platform}-${process.arch}`);
const workerCount = 4;
let temp;
let executable;
let options;

before(() => {
	if (skip) return;
	temp = realpathSync(
		mkdtempSync(path.join(tmpdir(), "codelia-sqlite-compiled-")),
	);
	const home = path.join(temp, "home");
	mkdirSync(home, { mode: 0o700 });
	executable = path.join(temp, "sqlite-worker");
	options = { cwd: temp, env: isolatedEnv(home, temp) };
	assertNoDependencyTree(temp);
	execFileSync(
		"bun",
		["build", ...STANDALONE_COMPILE_FLAGS, "--outfile", executable, fixture],
		{ cwd: repo, timeout: 60_000 },
	);
});

after(() => {
	if (temp) rmSync(temp, { recursive: true, force: true });
});

function newFixture(t) {
	const root = mkdtempSync(path.join(temp, "case-"));
	const args = (operation, id) => [operation, root, String(id ?? "")];
	return {
		root,
		start(operation, id) {
			const worker = startProcess(executable, args(operation, id), options);
			t.after(() => worker.stop());
			return worker;
		},
		run(operation, id) {
			return runProcess(executable, args(operation, id), options);
		},
	};
}

function assertSqlite(file) {
	assert.equal(
		readFileSync(file).subarray(0, 16).toString(),
		"SQLite format 3\0",
	);
}

async function parallel(count, run) {
	const results = await Promise.allSettled(
		Array.from({ length: count }, (_, index) => run(index)),
	);
	const failures = results.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
	if (failures.length)
		throw new AggregateError(failures, "compiled workers failed");
}

test("compiled sessions read a WAL snapshot while writers commit and reopen after a crash", {
	skip,
}, async (t) => {
	const { root, start, run } = newFixture(t);
	const state = path.join(root, "data/sessions/state.db");
	await run("session-write", "original");
	assertSqlite(state);
	const reader = start("session-snapshot", workerCount + 2);
	assert.equal(await reader.nextLine(), "snapshot");
	const writer = start("session-crash", "crash");
	assert.equal(await writer.nextLine(), "committed");
	await parallel(workerCount, (index) => run("session-write", index));
	await writer.stop();
	assert.equal((await writer.exited).signal, "SIGKILL");
	assert.ok(
		statSync(`${state}-wal`).size > 32,
		"WAL retains committed frames after SIGKILL",
	);
	await run("session-read", "crash");
	await parallel(workerCount, (index) => run("session-read", index));
	reader.child.stdin.end();
	await reader.finish();
	await run("session-read", "original");
	await run("session-read", "crash");
});

test("compiled auth writers serialize the whole critical section", {
	skip,
}, async (t) => {
	const { root, run } = newFixture(t);
	await run("init");
	await parallel(workerCount, (index) => run("auth", index));
	assert.deepEqual(
		JSON.parse(
			readFileSync(path.join(root, "auth-updates.json"), "utf8"),
		).sort(),
		["0", "1", "2", "3"],
	);
	assert.ok(!existsSync(path.join(root, "auth-critical-section")));
	assertSqlite(path.join(root, "data/credentials/.auth-store-lock.sqlite"));
});

test("compiled SQLite recovers after SIGKILL of the only WAL connection", {
	skip,
}, async (t) => {
	const { root, start, run } = newFixture(t);
	const db = path.join(root, "wal-crash.db");
	const writer = start("wal-crash");
	const committedSize = Number(await writer.nextLine());
	assert.ok(committedSize > 32, "the committed row must be in the WAL");
	assert.equal(await writer.nextLine(), "uncommitted");
	await writer.stop();
	assert.deepEqual(await writer.exited, { code: null, signal: "SIGKILL" });
	assert.ok(
		statSync(`${db}-wal`).size > committedSize,
		"the uncommitted transaction must have spilled pages into the WAL",
	);
	assert.ok(statSync(`${db}-shm`).size > 0, "the WAL index survives SIGKILL");
	await run("wal-recover");
});

test("compiled projects writers preserve concurrent updates to one workspace", {
	skip,
}, async (t) => {
	const { root, run } = newFixture(t);
	await run("init");
	await parallel(workerCount, (index) => run("project", index));
	await run("project-read", workerCount);
	assertSqlite(path.join(root, "data/.projects-policy-lock.sqlite"));
});

test("compiled config writers merge concurrent key updates", {
	skip,
}, async (t) => {
	const { root, run, start } = newFixture(t);
	const holder = start("config-hold");
	assert.equal(await holder.nextLine(), "locked");
	const writers = Array.from({ length: workerCount }, (_, index) =>
		start("config", index),
	);
	await parallel(workerCount, async (index) => {
		assert.equal(await writers[index].nextLine(), "updating");
	});
	// Let every writer encounter the held lock before checking publication.
	await delay(100);
	assert.ok(!existsSync(path.join(root, "data/config.json")));
	holder.child.stdin.end();
	await holder.finish();
	await parallel(workerCount, (index) => writers[index].finish());
	await run("config-read");
	// The file lock may never perform a write to the SQLite database itself.
	assert.ok(existsSync(path.join(root, "data/config.json.lock.sqlite")));
});

test("compiled update cache writers preserve every locked read-modify-write", {
	skip,
}, async (t) => {
	const { root, run } = newFixture(t);
	await parallel(workerCount, (index) => run("update", index));
	await run("update-read", workerCount);
	assert.ok(
		existsSync(path.join(root, "data/cache/update/state.json.lock.sqlite")),
	);
});
