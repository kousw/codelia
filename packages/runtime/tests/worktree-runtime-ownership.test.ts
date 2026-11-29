import { expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveStoragePaths } from "@codelia/storage";
import { WorktreeError } from "../src/worktree/git";
import { claimRuntimeWorktreeOwnership } from "../src/worktree/runtime-ownership";
import { WorktreeService } from "../src/worktree/service";
import { WorktreeState } from "../src/worktree/state";
import { git, initRepo, withWorktreeFixture } from "./fixtures/worktree";

const runtimeEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const homeStorage = (home: string) =>
	resolveStoragePaths({ rootOverride: path.join(home, ".codelia") });

function spawnRuntime(cwd: string, home: string, args = [runtimeEntry]) {
	return Bun.spawn([process.execPath, ...args], {
		cwd,
		env: {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			PWD: cwd,
			CODELIA_LAYOUT: "home",
			CODELIA_CONFIG_PATH: undefined,
			CODELIA_SANDBOX_ROOT: undefined,
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 5_000,
		killSignal: "SIGKILL",
	});
}

async function waitForRuntime(runtime: ReturnType<typeof spawnRuntime>) {
	const stderr = new Response(runtime.stderr).text();
	runtime.stdin.write(
		'{"jsonrpc":"2.0","id":"ready","method":"worktree.list","params":{}}\n',
	);
	const reader = runtime.stdout
		.pipeThrough(new TextDecoderStream())
		.getReader();
	let reply = "";
	try {
		while (!reply.includes("\n")) {
			const chunk = await reader.read();
			if (chunk.done)
				throw new Error(
					`Runtime exited before worktree.list replied: ${await stderr}`,
				);
			reply += chunk.value;
		}
		expect(JSON.parse(reply.split("\n")[0])).toMatchObject({
			id: "ready",
			result: { worktrees: expect.any(Array) },
		});
	} finally {
		reader.releaseLock();
	}
}

test(
	"runtime and launcher ownership coexist until each process releases its PID",
	() =>
		withWorktreeFixture(async ({ base, parent, service, storage }) => {
			const { worktreePath } = await service.create({
				workingDir: parent,
				pid: process.pid,
			});
			const cwd = path.join(worktreePath, "subdirectory");
			await mkdir(cwd);
			const state = new WorktreeState(storage);
			const remove = () =>
				service.remove({ workingDir: parent, target: worktreePath });
			const runtime = spawnRuntime(cwd, base);
			try {
				await waitForRuntime(runtime);
				expect(
					(await state.read(worktreePath))?.owners?.map(({ pid }) => pid),
				).toEqual([process.pid, runtime.pid]);

				await service.clearPid(worktreePath, process.pid);
				await expect(remove()).rejects.toMatchObject({
					code: "active_worktree",
				});
				await service.setPid(worktreePath, process.pid);

				runtime.stdin.end();
				expect(await runtime.exited).toBe(0);
				expect(
					(await state.read(worktreePath))?.owners?.map(({ pid }) => pid),
				).toEqual([process.pid]);
				await expect(remove()).rejects.toMatchObject({
					code: "active_worktree",
				});

				await service.clearPid(worktreePath, process.pid);
				await expect(remove()).resolves.toMatchObject({
					removedPath: worktreePath,
				});
			} finally {
				if (runtime.exitCode === null && runtime.signalCode === null)
					runtime.kill("SIGKILL");
				await runtime.exited;
			}
		}, homeStorage),
	8_000,
);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
	test.skipIf(process.platform === "win32")(
		`runtime at the checkout root releases its PID on ${signal}`,
		() =>
			withWorktreeFixture(async ({ base, parent, service, storage }) => {
				const { worktreePath } = await service.create({ workingDir: parent });
				const state = new WorktreeState(storage);
				const runtime = spawnRuntime(worktreePath, base);
				try {
					await waitForRuntime(runtime);
					expect(await state.read(worktreePath)).toMatchObject({
						pid: runtime.pid,
					});
					runtime.kill(signal);
					await runtime.exited;
					expect(runtime.signalCode).toBe(signal);
					expect(await state.read(worktreePath)).toMatchObject({
						pid: null,
						owners: [],
					});
				} finally {
					if (runtime.exitCode === null && runtime.signalCode === null)
						runtime.kill("SIGKILL");
					await runtime.exited;
				}
			}, homeStorage),
		8_000,
	);
}

test.skipIf(process.platform === "win32")(
	"SIGHUP is TUI-local and a second shutdown signal terminates stalled cleanup",
	() =>
		withWorktreeFixture(async ({ base, parent }) => {
			const runtimeModule = path.join(import.meta.dir, "../src/runtime.ts");
			const tasksModule = path.join(import.meta.dir, "../src/tasks/index.ts");
			for (const local of [true, false]) {
				const runtime = spawnRuntime(parent, base, [
					"-e",
					`
					import { startRuntime } from ${JSON.stringify(runtimeModule)};
					import { TaskManager } from ${JSON.stringify(tasksModule)};
					const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
					const before = signals.map(signal => process.listenerCount(signal));
					if (${local}) {
						const taskManager = new TaskManager();
						taskManager.shutdown = () => {
							console.log("shutdown started");
							return new Promise(() => {});
						};
						await startRuntime({ adapters: { stores: { taskManager } } });
					} else {
						await startRuntime({
							environment: { preset: "embedded-no-local-tools" },
							adapters: {
								systemPromptProvider: { loadSystemPrompt: () => "test" },
								configProvider: { resolveModelConfig: () => null },
								credentialProvider: { resolveProvider: () => null, resolveProviderAuth: () => null },
								eventSink: { emit: () => {} },
								toolProviders: [],
							},
						});
					}
					console.log(JSON.stringify(signals.map((signal, i) => process.listenerCount(signal) - before[i])));
					`,
				]);
				const stderr = new Response(runtime.stderr).text();
				const reader = runtime.stdout
					.pipeThrough(new TextDecoderStream())
					.getReader();
				const readLine = async () => {
					let line = "";
					while (!line.includes("\n")) {
						const chunk = await reader.read();
						if (chunk.done)
							throw new Error(`Runtime closed stdout: ${await stderr}`);
						line += chunk.value;
					}
					return line.trimEnd();
				};
				try {
					expect(JSON.parse(await readLine())).toEqual([1, 1, local ? 1 : 0]);
					if (local) {
						runtime.kill("SIGTERM");
						expect(await readLine()).toBe("shutdown started");
						runtime.kill("SIGTERM");
						await runtime.exited;
						expect(runtime.signalCode).toBe("SIGTERM");
					} else {
						runtime.stdin.end();
						expect(await runtime.exited).toBe(0);
					}
				} finally {
					reader.releaseLock();
					if (runtime.exitCode === null && runtime.signalCode === null)
						runtime.kill("SIGKILL");
					await runtime.exited;
				}
			}
		}),
	12_000,
);

test.each(["repository", "linked worktree"])(
	"a nested %s claims the enclosing managed checkout and releases it once",
	(kind) =>
		withWorktreeFixture(async ({ parent, service, storage }) => {
			const { worktreePath } = await service.create({ workingDir: parent });
			const nested = path.join(worktreePath, "nested");
			if (kind === "repository") await initRepo(nested);
			else git(parent, "worktree", "add", "--detach", nested);
			const state = new WorktreeState(storage);
			const release = await claimRuntimeWorktreeOwnership(
				"tui-local",
				nested,
				storage,
			);
			if (!release)
				throw new Error("Enclosing managed checkout was not claimed");
			expect(await state.read(worktreePath)).toMatchObject({
				pid: process.pid,
			});
			await release();
			expect(await state.read(worktreePath)).toMatchObject({
				pid: null,
				owners: [],
			});

			await service.setPid(worktreePath, process.pid);
			await release();
			expect(await state.read(worktreePath)).toMatchObject({
				pid: process.pid,
			});
		}),
);

test("runtime startup fails while a live subagent exclusively owns the checkout", () =>
	withWorktreeFixture(async ({ base, parent, service, storage }) => {
		const { worktreePath } = await service.create({
			workingDir: parent,
			pid: process.pid,
			subagentLease: true,
		});
		const state = new WorktreeState(storage);
		const original = await state.read(worktreePath);
		expect(original).toMatchObject({ pid: process.pid, subagentLease: true });
		const runtime = spawnRuntime(worktreePath, base);
		const stderr = new Response(runtime.stderr).text();
		expect(await runtime.exited).toBe(1);
		expect(await stderr).toContain(
			"runtime startup failed: WorktreeError: active_worktree",
		);
		expect(await state.read(worktreePath)).toEqual(original);
	}, homeStorage));

test.each([
	["a busy worktree state lock", new WorktreeError("worktree_state_busy")],
	["an unexpected storage failure", new Error("storage failure")],
] as const)("runtime PID claim propagates %s", (_case, error) =>
	withWorktreeFixture(async ({ parent, service, storage }) => {
		const { worktreePath } = await service.create({ workingDir: parent });
		const setPid = spyOn(WorktreeService.prototype, "setPid").mockRejectedValue(
			error,
		);
		try {
			await expect(
				claimRuntimeWorktreeOwnership("tui-local", worktreePath, storage),
			).rejects.toBe(error);
		} finally {
			setPid.mockRestore();
		}
	}),
);

test("startup tolerates a primary repo, an unmanaged checkout, a non-Git directory, and missing worktree state", () =>
	withWorktreeFixture(async ({ base, parent, service, storage }) => {
		const unmanaged = path.join(base, "unmanaged");
		git(parent, "worktree", "add", "--detach", unmanaged);
		const { worktreePath } = await service.create({ workingDir: parent });
		const state = new WorktreeState(storage);
		await state.delete(worktreePath);

		for (const cwd of [parent, unmanaged, base, worktreePath]) {
			await expect(
				claimRuntimeWorktreeOwnership("tui-local", cwd, storage),
			).resolves.toBeUndefined();
		}
		expect(await state.list()).toEqual([]);
		const runtime = spawnRuntime(worktreePath, base);
		try {
			await waitForRuntime(runtime);
			runtime.stdin.end();
			expect(await runtime.exited).toBe(0);
			expect(await state.list()).toEqual([]);
		} finally {
			if (runtime.exitCode === null && runtime.signalCode === null)
				runtime.kill("SIGKILL");
			await runtime.exited;
		}
	}, homeStorage));

test("embedded presets and explicit SDK contracts leave managed checkout ownership alone", () =>
	withWorktreeFixture(async ({ parent, service, storage }) => {
		const { worktreePath } = await service.create({ workingDir: parent });
		for (const preset of ["embedded-no-local-tools", undefined] as const) {
			await expect(
				claimRuntimeWorktreeOwnership(preset, worktreePath, storage),
			).resolves.toBeUndefined();
		}
		expect(await new WorktreeState(storage).read(worktreePath)).toMatchObject({
			pid: null,
		});
	}));
