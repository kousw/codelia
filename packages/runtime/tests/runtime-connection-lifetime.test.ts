import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RPC_ERROR_CODE } from "@codelia/protocol";

async function runtimeFixture(script: string) {
	const home = await mkdtemp(
		path.join(tmpdir(), "codelia-runtime-connection-"),
	);
	const runtimeModule = path.join(import.meta.dir, "../src/runtime.ts");
	const tasksModule = path.join(import.meta.dir, "../src/tasks/index.ts");
	try {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			import { PassThrough } from "node:stream";
			import { startRuntime } from ${JSON.stringify(runtimeModule)};
			import { TaskManager } from ${JSON.stringify(tasksModule)};

			const listenerCounts = () => [
				...["SIGINT", "SIGTERM", "SIGHUP", "beforeExit"].map(name => process.listenerCount(name)),
				process.stdout.listenerCount("error"),
			];
			const taskManager = new TaskManager();
			const terminated = Promise.withResolvers();
			let shutdowns = 0;
			taskManager.shutdown = async () => {
				shutdowns++;
				terminated.resolve();
				return { cancelled: 0, errors: [] };
			};
			${script}
			`,
			],
			{
				cwd: home,
				env: {
					...process.env,
					HOME: home,
					USERPROFILE: home,
					CODELIA_LAYOUT: "home",
					CODELIA_CONFIG_PATH: undefined,
					CODELIA_SANDBOX_ROOT: undefined,
				},
				stdout: "pipe",
				stderr: "pipe",
				timeout: 5_000,
				killSignal: "SIGKILL",
			},
		);
		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		if (exit !== 0)
			throw new Error(`Runtime fixture exited ${exit}: ${stderr}`);
		return { stdout, stderr };
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

test.each([
	["connection-bound", undefined, 1],
	["leased", "leased", 0],
] as const)(
	"paused input and EOF preserve queued replies with %s runtime lifetime",
	async (_name, lifetime, expectedShutdowns) => {
		const { stdout } = await runtimeFixture(`
			const input = new PassThrough();
			const frames = [];
			const closes = [];
			const flushed = Promise.withResolvers();
			const ended = new Promise(resolve => input.once("end", resolve));
			input.pause();
			input.end(
				'{"jsonrpc":"1.0","id":"bad"}\\n' +
				'{"jsonrpc":"2.0","id":"good","method":"telemetry.get"}\\n'
			);
			await startRuntime({
				input,
				lifetime: ${JSON.stringify(lifetime)},
				adapters: { stores: { taskManager } },
				transport: {
					write(line, done) {
						frames.push(JSON.parse(line));
						setImmediate(() => {
							done();
							if (frames.at(-1)?.id === "good" && frames.length === 2) flushed.resolve();
						});
						return false;
					},
					close: (reason) => closes.push(reason),
				},
			});
			await Promise.all([ended, flushed.promise${lifetime === undefined ? ", terminated.promise" : ""}]);
			console.log(JSON.stringify({ frames, closes, shutdowns }));
		`);
		expect(JSON.parse(stdout)).toMatchObject({
			frames: [
				{ id: "bad", error: { code: -32600 } },
				{
					id: "good",
					result: {
						runtime: { backpressure_events: 1, dropped_delta_events: 0 },
					},
				},
			],
			shutdowns: expectedShutdowns,
			closes: [],
		});
	},
	8_000,
);

test("two SDK runtimes release their process and stdout listeners after EOF", async () => {
	const { stdout } = await runtimeFixture(`
		const baseline = listenerCounts();
		const started = [];
		const stopped = [];
		for (let index = 0; index < 2; index++) {
			const input = new PassThrough();
			await startRuntime({ input, adapters: { stores: { taskManager } } });
			started.push(listenerCounts().map((count, i) => count - baseline[i]));
			input.end();
			while (listenerCounts().some((count, i) => count > baseline[i])) {
				await new Promise(setImmediate);
			}
			stopped.push(listenerCounts().map((count, i) => count - baseline[i]));
		}
		console.log(JSON.stringify({ started, stopped, shutdowns }));
	`);
	expect(JSON.parse(stdout)).toEqual({
		started: Array.from({ length: 2 }, () => [1, 1, 1, 1, 1]),
		stopped: Array.from({ length: 2 }, () => [0, 0, 0, 0, 0]),
		shutdowns: 2,
	});
}, 8_000);

test("a stdout error during startup shuts down the connection-bound runtime", async () => {
	const { stderr } = await runtimeFixture(`
		const input = new PassThrough();
		const baseline = listenerCounts();
		const originalOn = process.stdout.on;
		process.stdout.on = function (event, listener) {
			const stream = originalOn.call(this, event, listener);
			if (event === "error") this.emit("error", new Error("fixture write failure"));
			return stream;
		};
		await startRuntime({ input, adapters: { stores: { taskManager } } });
		process.stdout.on = originalOn;
		await terminated.promise;
		await new Promise(setImmediate);
		console.error("fixture " + JSON.stringify({ shutdowns, baseline, after: listenerCounts() }));
	`);
	const output = stderr.split("\n").find((line) => line.startsWith("fixture "));
	expect(output).toBeDefined();
	const { shutdowns, baseline, after } = JSON.parse(output?.slice(8) ?? "{}");
	expect(shutdowns).toBe(1);
	expect(after).toEqual(baseline);
}, 8_000);

test("connection-bound EOF aborts and settles the active run and releases pending OAuth", async () => {
	const { stdout } = await runtimeFixture(`
		const { createServer, createConnection } = await import("node:net");
		const { once } = await import("node:events");
		const probe = createServer();
		const listening = once(probe, "listening");
		probe.listen(0);
		await listening;
		const { port } = probe.address();
		await new Promise(resolve => probe.close(resolve));
		process.env.CODELIA_OPENAI_OAUTH_PORT = String(port);
		process.env.CODELIA_CONFIG_PATH = "fixture.json";
		process.env.CODELIA_FIXTURE_API_KEY = "fixture";
		await Bun.write("fixture.json", JSON.stringify({
			version: 1,
			model: { provider: "fixture", name: "model" },
			providers: { fixture: {
				type: "responses", base_url: "https://fixture.invalid/v1",
				api_key_env: "CODELIA_FIXTURE_API_KEY",
				models: { model: { context_window: 131072 } },
			} },
		}));
		const generating = Promise.withResolvers();
		let aborted = false;
		globalThis.fetch = (_request, init) => {
			const signal = init?.signal;
			if (!signal) throw new Error("model request has no abort signal");
			generating.resolve();
			return new Promise((_, reject) => {
				signal.addEventListener("abort", () => {
					setImmediate(() => {
						aborted = true;
						reject(signal.reason);
					});
				}, { once: true });
			});
		};
		const input = new PassThrough();
		const login = Promise.withResolvers();
		const run = Promise.withResolvers();
		const statuses = [];
		let statusAtCleanup;
		taskManager.shutdown = async () => {
			statusAtCleanup = statuses.at(-1);
			terminated.resolve();
			return { cancelled: 0, errors: [] };
		};
		await startRuntime({
			input,
			adapters: { stores: { taskManager } },
			transport: {
				write(line, done) {
					const frame = JSON.parse(line);
					if (frame.id === "login") login.resolve(frame);
					if (frame.id === "run") run.resolve(frame);
					if (frame.method === "run.status") statuses.push(frame.params.status);
					done();
					return true;
				},
			},
		});
		const send = (id, method, params) => input.write(JSON.stringify({
			jsonrpc: "2.0", id, method, params,
		}) + "\\n");
		send("login", "auth.login", { provider: "openai", method: "oauth", callback: "loopback" });
		const loginReply = await login.promise;
		if (loginReply.result?.status !== "pending") throw new Error(JSON.stringify(loginReply));
		const socket = createConnection({ port, host: "127.0.0.1" });
		socket.on("error", () => {});
		await once(socket, "connect");
		const socketClosed = new Promise(resolve => socket.once("close", resolve));
		socket.write("GET /auth/callback HTTP/1.1\\r\\n");

		send("run", "run.start", { input: { type: "text", text: "fixture" } });
		const runReply = await run.promise;
		if (!runReply.result?.run_id) throw new Error(JSON.stringify(runReply));
		await generating.promise;
		input.end();
		await Promise.all([terminated.promise, socketClosed]);

		const released = once(probe, "listening");
		probe.listen(port);
		await released;
		await new Promise(resolve => probe.close(resolve));
		console.log(JSON.stringify({ aborted, statuses, statusAtCleanup }));
	`);
	expect(JSON.parse(stdout)).toEqual({
		aborted: true,
		statuses: ["running", "cancelled"],
		statusAtCleanup: "cancelled",
	});
}, 8_000);

test("leased EOF releases pending connection-scoped OAuth without shutting down the runtime", async () => {
	const { stdout } = await runtimeFixture(`
		const { createServer, createConnection } = await import("node:net");
		const { once } = await import("node:events");
		const probe = createServer();
		const listening = once(probe, "listening");
		probe.listen(0);
		await listening;
		const { port } = probe.address();
		await new Promise(resolve => probe.close(resolve));
		process.env.CODELIA_OPENAI_OAUTH_PORT = String(port);
		const input = new PassThrough();
		const login = Promise.withResolvers();
		await startRuntime({
			input,
			lifetime: "leased",
			adapters: { stores: { taskManager } },
			transport: {
				write(line, done) {
					const frame = JSON.parse(line);
					if (frame.id === "login") login.resolve(frame);
					done();
					return true;
				},
			},
		});
		input.write(JSON.stringify({
			jsonrpc: "2.0",
			id: "login",
			method: "auth.login",
			params: { provider: "openai", method: "oauth", callback: "loopback" },
		}) + "\\n");
		const loginReply = await login.promise;
		if (loginReply.result?.status !== "pending") throw new Error(JSON.stringify(loginReply));
		const socket = createConnection({ port, host: "127.0.0.1" });
		socket.on("error", () => {});
		await once(socket, "connect");
		const socketClosed = new Promise(resolve => socket.once("close", resolve));
		socket.write("GET /auth/callback HTTP/1.1\\r\\n");

		input.end();
		await socketClosed;

		const released = once(probe, "listening");
		probe.listen(port);
		await released;
		await new Promise(resolve => probe.close(resolve));
		console.log(JSON.stringify({ shutdowns, rebound: true }));
	`);
	expect(JSON.parse(stdout)).toEqual({
		shutdowns: 0,
		rebound: true,
	});
}, 8_000);

test("leased EOF aborts in-flight OAuth token exchange in paste mode", async () => {
	const { stdout } = await runtimeFixture(`
		const exchangeStarted = Promise.withResolvers();
		let exchangeAborted = false;
		globalThis.fetch = (_request, init) => {
			const signal = init?.signal;
			if (!signal) throw new Error("token exchange missing abort signal");
			exchangeStarted.resolve();
			return new Promise((_, reject) => {
				signal.addEventListener("abort", () => {
					exchangeAborted = true;
					reject(signal.reason ?? new Error("aborted"));
				}, { once: true });
			});
		};
		const input = new PassThrough();
		const login = Promise.withResolvers();
		await startRuntime({
			input,
			lifetime: "leased",
			adapters: { stores: { taskManager } },
			transport: {
				write(line, done) {
					const frame = JSON.parse(line);
					if (frame.id === "login") login.resolve(frame);
					done();
					return true;
				},
			},
		});
		const send = (id, method, params) => input.write(JSON.stringify({
			jsonrpc: "2.0", id, method, params,
		}) + "\\n");
		send("login", "auth.login", { provider: "openai", method: "oauth", callback: "paste" });
		const loginReply = await login.promise;
		const stateParam = new URL(loginReply.result.auth_url).searchParams.get("state");
		send("complete", "auth.login.complete", {
			login_id: loginReply.result.login_id,
			callback_input: "code=fixture-code&state=" + stateParam,
		});
		await exchangeStarted.promise;
		input.end();
		for (let i = 0; i < 50 && !exchangeAborted; i++) await Bun.sleep(10);
		console.log(JSON.stringify({ exchangeAborted, shutdowns }));
	`);
	expect(JSON.parse(stdout)).toEqual({
		exchangeAborted: true,
		shutdowns: 0,
	});
}, 8_000);

test("leased EOF cancels api_key save waiting on the auth store lock", async () => {
	const { stdout } = await runtimeFixture(`
		const { existsSync } = await import("node:fs");
		const storageMod = await import(${JSON.stringify(path.join(import.meta.dir, "../../storage/src/index.ts"))});
		const authStoreMod = await import(${JSON.stringify(path.join(import.meta.dir, "../src/auth/store.ts"))});
		const paths = storageMod.resolveStoragePaths();
		const lockHeld = Promise.withResolvers();
		const releaseLock = Promise.withResolvers();
		const holder = new authStoreMod.AuthStore().updateV2(async () => {
			lockHeld.resolve();
			await releaseLock.promise;
		});
		await lockHeld.promise;
		const input = new PassThrough();
		const reply = Promise.withResolvers();
		await startRuntime({
			input,
			lifetime: "leased",
			adapters: { stores: { taskManager } },
			transport: {
				write(line, done) {
					const frame = JSON.parse(line);
					if (frame.id === "save") reply.resolve(frame);
					done();
					return true;
				},
			},
		});
		input.write(JSON.stringify({
			jsonrpc: "2.0",
			id: "save",
			method: "auth.login",
			params: { provider: "openai", method: "api_key", api_key: "sk-test-fixture-key" },
		}) + "\\n");
		await Bun.sleep(80);
		input.end();
		const saveReply = await reply.promise;
		releaseLock.resolve();
		await holder;
		console.log(JSON.stringify({
			errorCode: saveReply.error?.code,
			authFileExists: existsSync(paths.authFile),
			shutdowns,
		}));
	`);
	expect(JSON.parse(stdout)).toEqual({
		errorCode: RPC_ERROR_CODE.USER_CANCELLED,
		authFileExists: false,
		shutdowns: 0,
	});
}, 8_000);

test("leased EOF aborts interactive provider auth started during run.start", async () => {
	const { stdout } = await runtimeFixture(`
		const { existsSync } = await import("node:fs");
		const storageMod = await import(${JSON.stringify(path.join(import.meta.dir, "../../storage/src/index.ts"))});
		const paths = storageMod.resolveStoragePaths();
		const pollStarted = Promise.withResolvers();
		let pollAborted = false;
		globalThis.fetch = (request, init) => {
			const url = typeof request === "string" ? request : request.url;
			if (url.includes("/usercode")) {
				return Promise.resolve(new Response(JSON.stringify({
					device_auth_id: "dev_fixture",
					user_code: "ABCD-EFGH",
					interval: "1",
				}), { status: 200, headers: { "content-type": "application/json" } }));
			}
			if (url.includes("/token")) {
				const signal = init?.signal;
				if (!signal) throw new Error("device code poll missing abort signal");
				pollStarted.resolve();
				return new Promise((_, reject) => {
					signal.addEventListener("abort", () => {
						pollAborted = true;
						reject(signal.reason ?? new Error("aborted"));
					}, { once: true });
				});
			}
			return Promise.reject(new Error("unexpected fetch: " + url));
		};
		const input = new PassThrough();
		const initialized = Promise.withResolvers();
		await startRuntime({
			input,
			lifetime: "leased",
			adapters: { stores: { taskManager } },
			transport: {
				write(line, done) {
					const frame = JSON.parse(line);
					if (frame.id === "init") initialized.resolve(frame);
					if (frame.method === "ui.pick.request") {
						input.write(JSON.stringify({
							jsonrpc: "2.0",
							id: frame.id,
							result: { ids: ["device_code"] },
						}) + "\\n");
					} else if (frame.method === "ui.confirm.request") {
						input.write(JSON.stringify({
							jsonrpc: "2.0",
							id: frame.id,
							result: { ok: true },
						}) + "\\n");
					}
					done();
					return true;
				},
			},
		});
		const send = (id, method, params) => input.write(JSON.stringify({
			jsonrpc: "2.0", id, method, params,
		}) + "\\n");
		send("init", "initialize", {
			protocol_version: "0",
			client: { name: "fixture", version: "0.0.0" },
			ui_capabilities: {
				supports_confirm: true,
				supports_prompt: true,
				supports_pick: true,
				can_open_local_browser: false,
			},
		});
		await initialized.promise;
		send("run", "run.start", { input: { type: "text", text: "fixture" } });
		await pollStarted.promise;
		input.end();
		for (let i = 0; i < 50 && !pollAborted; i++) await Bun.sleep(10);
		console.log(JSON.stringify({
			pollAborted,
			authFileExists: existsSync(paths.authFile),
			shutdowns,
		}));
	`);
	expect(JSON.parse(stdout)).toEqual({
		pollAborted: true,
		authFileExists: false,
		shutdowns: 0,
	});
}, 8_000);
