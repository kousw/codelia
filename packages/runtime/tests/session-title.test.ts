import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Agent, type BaseMessage, type ChatInvokeInput } from "@codelia/core";
import { resolveStoragePaths, SessionStateStoreImpl } from "@codelia/storage";
import { resolveAutoSessionTitle } from "../src/config";
import { ClientConnection } from "../src/rpc/connection";
import { createModelHandlers } from "../src/rpc/model";
import { createRunHandlers } from "../src/rpc/run";
import { withRpcConnection } from "../src/rpc/transport";
import { RuntimeState } from "../src/runtime-state";

async function waitFor(condition: () => boolean | Promise<boolean>) {
	const deadline = Date.now() + 3000;
	while (!(await condition())) {
		if (Date.now() > deadline)
			throw new Error("Timed out waiting for test condition");
		await Bun.sleep(5);
	}
}

async function fixture() {
	const root = await mkdtemp(path.join(os.tmpdir(), "codelia-title-"));
	const workspace = path.join(root, "workspace");
	await mkdir(workspace);
	const config = path.join(root, "config.json");
	const enabled = JSON.stringify({ version: 1, session: { auto_title: true } });
	await writeFile(config, enabled);
	const previous = process.env.CODELIA_CONFIG_PATH;
	process.env.CODELIA_CONFIG_PATH = config;
	const store = new SessionStateStoreImpl({
		paths: resolveStoragePaths({ rootOverride: root }),
	});
	const output: string[] = [];
	const state = new RuntimeState(
		new ClientConnection({
			write(line, done) {
				output.push(line);
				done();
				return true;
			},
		}),
	);
	state.setRuntimeEnvironment({ workingDir: workspace });
	state.runtimeWorkingDir = workspace;
	state.connection.clientMode = "interactive";
	const requests: ChatInvokeInput[] = [];
	const logs: string[] = [];
	const completion = Promise.withResolvers<string | BaseMessage>();
	const agent = new Agent({
		tools: [],
		llm: {
			provider: "openai",
			model: "gpt-5",
			async ainvoke(input) {
				const isTitle = input.tools === null && input.toolChoice === "none";
				if (isTitle) requests.push(input);
				const content = isTitle ? await completion.promise : "main answer";
				return {
					messages: [
						typeof content === "string"
							? { role: "assistant", content }
							: content,
					],
					usage: {
						model: "gpt-5",
						input_tokens: 4,
						output_tokens: 1,
						total_tokens: 5,
					},
				};
			},
		},
	});
	state.agent = agent;
	const handlers = createRunHandlers({
		state,
		getAgent: async () => agent,
		log: (line) => logs.push(line),
		sessionStateStore: store,
		runEventStoreFactory: { create: () => ({ append: () => undefined }) },
		appendSession: () => undefined,
	});
	const run = async (text: string, sessionId?: string) => {
		const start = output.length;
		await withRpcConnection(state.connection, () =>
			handlers.handleRunStart(crypto.randomUUID(), {
				input: { type: "text", text },
				session_id: sessionId,
			}),
		);
		await waitFor(() => state.activeRunId === null);
		expect(output.slice(start).join("")).toContain('"status":"completed"');
	};
	return {
		workspace,
		enabled,
		config,
		store,
		state,
		requests,
		completion,
		run,
		output,
		logs,
		async close() {
			completion.resolve("");
			await handlers.cancelActiveRun();
			await store.close();
			if (previous === undefined) delete process.env.CODELIA_CONFIG_PATH;
			else process.env.CODELIA_CONFIG_PATH = previous;
			await rm(root, { recursive: true, force: true });
		},
	};
}

test("two turns finish without waiting for the single initial title request", async () => {
	const f = await fixture();
	try {
		await f.run("ビルドを直して");
		await waitFor(() => f.requests.length === 1);
		const id = f.state.sessionId as string;
		expect((await f.store.getSummary(id))?.title).toBe("ビルドを直して");
		await f.run("ありがとう");
		f.completion.resolve("ビルド\n修正");
		await waitFor(
			async () => (await f.store.getSummary(id))?.title === "ビルド 修正",
		);
		expect(f.requests).toHaveLength(1);
		expect(f.requests[0].messages.at(-1)?.content).toBe("ビルドを直して");
		expect(f.state.telemetry.getSessionSummary().total_tokens).toBe(15);
		expect(f.state.telemetry.getRunSummary()?.total_tokens).toBe(5);
		expect((await f.store.getSummary(id))?.last_user_message).toBe(
			"ありがとう",
		);
		expect(JSON.stringify((await f.store.load(id))?.messages)).not.toContain(
			"修正",
		);
		expect(f.output.join("")).not.toContain("修正");
	} finally {
		await f.close();
	}
});

test("provider rejection keeps the first preview and does not log raw errors or retry", async () => {
	const f = await fixture();
	try {
		await f.run("one\ntwo");
		await waitFor(() => f.requests.length === 1);
		f.completion.reject(new Error("private-error"));
		await waitFor(() =>
			f.logs.some((line) => line.includes("Session title unavailable")),
		);
		expect(f.logs.join("")).not.toContain("private-error");
		expect((await f.store.list())[0].title).toBe("one two");
		expect(f.requests).toHaveLength(1);
	} finally {
		await f.close();
	}
});

test("session switch aborts an outstanding request and keeps late results out of the new session", async () => {
	const f = await fixture();
	try {
		await f.run("first");
		await waitFor(() => f.requests.length === 1);
		f.state.sessionId = "other";
		expect(f.requests[0].signal?.aborted).toBe(true);
		f.completion.resolve("late result");
		await Bun.sleep(0);
		expect(f.state.telemetry.getSessionSummary().total_tokens).toBe(0);
		expect((await f.store.list())[0].title).toBe("first");
	} finally {
		await f.close();
	}
});

test("titles default on with no global file or an omitted setting", async () => {
	const f = await fixture();
	try {
		await writeFile(f.config, JSON.stringify({ version: 1 }));
		expect(await resolveAutoSessionTitle(f.workspace)).toBe(true);
		await rm(f.config);
		f.completion.resolve("Default title");
		await f.run("first prompt");
		await waitFor(
			async () => (await f.store.list())[0]?.title === "Default title",
		);
		expect(f.requests).toHaveLength(1);
	} finally {
		await f.close();
	}
});

test("global false disables titles even when the project asks for them", async () => {
	const f = await fixture();
	try {
		const project = path.join(f.workspace, ".codelia", "config.json");
		await mkdir(path.dirname(project));
		await writeFile(project, f.enabled);
		await writeFile(
			f.config,
			JSON.stringify({ version: 1, session: { auto_title: false } }),
		);
		expect(await resolveAutoSessionTitle(f.workspace)).toBe(false);
		await f.run("no title");
		expect(f.requests).toHaveLength(0);
		expect((await f.store.list())[0].title).toBeUndefined();
		process.env.CODELIA_CONFIG_PATH = project;
		expect(await resolveAutoSessionTitle(f.workspace)).toBe(false);
	} finally {
		await f.close();
	}
});

test("resuming an untitled conversation does not treat a follow-up as its first prompt", async () => {
	const f = await fixture();
	try {
		await f.store.save({
			schema_version: 1,
			session_id: "resumed",
			updated_at: new Date().toISOString(),
			messages: [{ role: "user", content: "original" }],
		});
		await f.run("follow up", "resumed");
		expect(f.requests).toHaveLength(0);
		expect((await f.store.getSummary("resumed"))?.title).toBeUndefined();
	} finally {
		await f.close();
	}
});

test.each(["headless", undefined] as const)(
	"client mode %s skips titles regardless of client name",
	async (mode) => {
		const f = await fixture();
		try {
			f.state.connection.clientMode = mode;
			f.state.lastClientInfo = { name: "codelia-tui", version: "test" };
			f.state.setUiCapabilities({ supports_prompt: true, supports_pick: true });
			await f.run("headless");
			expect(f.requests).toHaveLength(0);
			expect((await f.store.list())[0].title).toBeUndefined();
		} finally {
			await f.close();
		}
	},
);

test("a long first request keeps its ending and omits leading shell results from the preview and model input", async () => {
	const f = await fixture();
	try {
		const frame = (id: string) =>
			`<shell_result>\n${JSON.stringify({ id, command_preview: "fixture", stdout: "x".repeat(3000) })}\n</shell_result>`;
		const text = `🐱${"あ".repeat(5000)}\n最後の依頼を要約して`;
		await f.run(`${frame("one")}\n${frame("two")}\n\n${text}`);
		await waitFor(() => f.requests.length === 1);
		expect(f.requests[0].messages.at(-1)?.content).toBe(text);
		expect((await f.store.list())[0].title).toBe(`🐱${"あ".repeat(71)}`);
	} finally {
		await f.close();
	}
});

test("a structured refusal keeps the preview and still counts the request", async () => {
	const f = await fixture();
	try {
		f.completion.resolve({
			role: "assistant",
			content: null,
			refusal: "Refused",
		});
		await f.run("ビルドを直して");
		await waitFor(
			() => f.state.telemetry.getSessionSummary().total_calls === 2,
		);
		expect((await f.store.list())[0].title).toBe("ビルドを直して");
	} finally {
		await f.close();
	}
});

test.each(["switch", "reset"] as const)(
	"model %s cancels the old title only after the change is accepted",
	async (action) => {
		const f = await fixture();
		try {
			await writeFile(
				f.config,
				JSON.stringify({
					version: 1,
					model: {
						provider: "openai",
						name: action === "reset" ? "gpt-5.4" : "gpt-5",
					},
				}),
			);
			if (action === "reset")
				f.state.sessionModelOverride = { provider: "openai", name: "gpt-5" };
			await f.run("first prompt");
			await waitFor(() => f.requests.length === 1);
			const models = createModelHandlers({
				state: f.state,
				sessionStateStore: f.store,
				log: () => {},
			});
			const set = (params: object) =>
				withRpcConnection(f.state.connection, () =>
					models.handleModelSet("model", { scope: "session", ...params }),
				);
			const signal = f.requests[0].signal;
			await set({ provider: "openai", name: "nonexistent-fixture-model" });
			expect(signal?.aborted).toBe(false);
			await set(
				action === "reset"
					? { reset: true }
					: { provider: "openai", name: "gpt-5.4" },
			);
			expect(f.state.currentModelName).toBe("gpt-5.4");
			expect(signal?.aborted).toBe(true);
			f.completion.resolve("late title");
			await Bun.sleep(0);
			expect((await f.store.list())[0].title).toBe("first prompt");
			expect(f.state.telemetry.getSessionSummary().total_calls).toBe(1);
		} finally {
			await f.close();
		}
	},
);

test("multipart title input preserves every text part and omits media", async () => {
	const f = await fixture();
	try {
		const sessionId = "parts";
		await f.store.appendMessages(sessionId, [
			{ role: "user", content: "test" },
		]);
		f.state.sessionId = sessionId;
		let prompt: string | undefined;
		const longText = `あ${"🐱".repeat(2050)}`;
		f.state.sessionTitle.start({
			workspace: f.workspace,
			sessionId,
			store: f.store,
			signal: new AbortController().signal,
			input: {
				type: "parts",
				parts: [
					{
						type: "image_url",
						image_url: { url: "https://example.org/private.png" },
					},
					{ type: "attachment_ref", attachment_id: "file" },
					{ type: "text", text: longText },
					{ type: "text", text: "末尾の依頼" },
				],
			},
			metered: false,
			onUsage: () => {},
			log: () => {},
			agent: {
				getModelCost: () => undefined,
				generateSessionTitle: async (text) => {
					prompt = text;
					return { title: "猫", usage: null };
				},
			},
		});
		await waitFor(
			async () => (await f.store.getSummary(sessionId))?.title === "猫",
		);
		expect(prompt).toBe(`${longText}\n末尾の依頼`);
	} finally {
		await f.close();
	}
});

test("the preview and final title drop whitespace at the display limit", async () => {
	const f = await fixture();
	try {
		const preview = "🐱".repeat(71);
		const title = "あ".repeat(71);
		await f.run(`${preview} 依頼`);
		await waitFor(() => f.requests.length === 1);
		expect((await f.store.list())[0].title).toBe(preview);
		f.completion.resolve(`${title}\n続き`);
		await waitFor(
			async () => (await f.store.list())[0].title?.startsWith(title) === true,
		);
		expect((await f.store.list())[0].title).toBe(title);
	} finally {
		await f.close();
	}
});
