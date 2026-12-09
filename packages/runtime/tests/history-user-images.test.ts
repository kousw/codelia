import { afterEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	Agent,
	type AgentEvent,
	type SessionRecord,
	type SessionStateStore,
} from "@codelia/core";
import { HiddenUserMessageEventSchema } from "@codelia/shared-types";
import {
	ensureStorageDirs,
	ImageArtifactStore,
	resolveStoragePaths,
} from "@codelia/storage";
import { persistImageAttachments } from "../src/image-generation/attachments";
import { ClientConnection } from "../src/rpc/connection";
import { createHistoryHandlers } from "../src/rpc/history";
import {
	MAX_REPLAYED_INLINE_IMAGE_BYTES,
	runStartInputToHiddenMessage,
} from "../src/rpc/history-user-message";
import { createRunHandlers } from "../src/rpc/run";
import { withRpcConnection } from "../src/rpc/transport";
import { RuntimeState } from "../src/runtime-state";
import { referencePng64 } from "./image-source-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const withTempStorageEnv = async () => {
	const tempRoot = await fs.mkdtemp(
		path.join(os.tmpdir(), "codelia-history-images-"),
	);
	const snapshot = new Map<string, string | undefined>();
	for (const [key, value] of [
		["CODELIA_LAYOUT", "xdg"],
		["XDG_STATE_HOME", path.join(tempRoot, "state")],
		["XDG_CACHE_HOME", path.join(tempRoot, "cache")],
		["XDG_CONFIG_HOME", path.join(tempRoot, "config")],
	] as const) {
		snapshot.set(key, process.env[key]);
		process.env[key] = value;
	}
	const paths = resolveStoragePaths();
	await ensureStorageDirs(paths);
	cleanups.push(async () => {
		for (const [key, value] of snapshot) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await fs.rm(tempRoot, { recursive: true, force: true });
	});
	return { tempRoot, paths };
};

const silentConnection = () =>
	new ClientConnection({
		write: (_line, done) => {
			done();
			return true;
		},
	});

const pastedImageUrl = `data:image/png;base64,${referencePng64}`;

/** Runs `run.start` with a pasted image and returns the recorded run log. */
const runWithPastedImage = async (
	imageStore: ImageArtifactStore | undefined,
): Promise<{ sessionId: string; records: SessionRecord[] }> => {
	const records: SessionRecord[] = [];
	const state = new RuntimeState();
	if (imageStore)
		state.prepareRunImages = (input) =>
			persistImageAttachments(input, imageStore);
	const agent = new Agent({
		tools: [],
		compaction: null,
		...(imageStore
			? { services: { resolveImage: imageStore.resolve.bind(imageStore) } }
			: {}),
		llm: {
			provider: "openai",
			model: "fixture",
			ainvoke: async () => ({
				messages: [{ role: "assistant", content: "a square" }],
			}),
		},
	});
	const handlers = createRunHandlers({
		state,
		getAgent: async () => agent,
		log: () => {},
		appendSession: (record) => {
			records.push(structuredClone(record));
		},
		runEventStoreFactory: {
			create: () => ({
				append: (record) => {
					records.push(structuredClone(record));
				},
			}),
		},
		sessionStateStore: {
			load: async () => null,
			save: async () => undefined,
			list: async () => [],
		},
	});
	const originalWrite = process.stdout.write;
	process.stdout.write = (() => true) as typeof process.stdout.write;
	try {
		await withRpcConnection(state.connection, () =>
			handlers.handleRunStart("paste", {
				input: {
					type: "parts",
					parts: [
						{ type: "text", text: "what is this " },
						{ type: "image_url", image_url: { url: pastedImageUrl } },
					],
				},
			}),
		);
		const deadline = Date.now() + 4000;
		while (state.activeRunId) {
			if (Date.now() > deadline) throw Error("run did not settle");
			await Bun.sleep(5);
		}
	} finally {
		process.stdout.write = originalWrite;
	}
	const start = records.find(
		(record): record is Extract<SessionRecord, { type: "run.start" }> =>
			record.type === "run.start",
	);
	if (!start?.session_id) throw Error("missing run.start record");
	return { sessionId: start.session_id, records };
};

const writeRunLog = async (
	sessionsDir: string,
	sessionId: string,
	records: SessionRecord[],
) => {
	const start = records.find((record) => record.type === "run.start");
	if (start?.type !== "run.start") throw Error("missing run.start record");
	const runDir = path.join(sessionsDir, "2026", "12", "10");
	await fs.mkdir(runDir, { recursive: true });
	const header = {
		type: "header",
		schema_version: 1,
		run_id: start.run_id,
		session_id: sessionId,
		started_at: start.ts,
		prompts: { system: "test" },
	};
	const lines = [
		header,
		...records.filter((record) => record.type !== "header"),
	].map((record) => JSON.stringify(record));
	await fs.writeFile(
		path.join(runDir, `${start.run_id}.jsonl`),
		`${lines.join("\n")}\n`,
	);
};

const replayUserMessages = async (
	sessionId: string,
	includeUserImages: boolean | undefined,
) => {
	const sessionStateStore: SessionStateStore = {
		load: async () => null,
		save: async () => undefined,
		list: async () => [],
	};
	const events: AgentEvent[] = [];
	const { handleSessionHistory } = createHistoryHandlers({
		sessionStateStore,
		log: () => {},
		sendHistoryEvent: (_runId, _seq, event) => {
			events.push(event);
		},
	});
	await withRpcConnection(silentConnection(), () =>
		handleSessionHistory("history", {
			session_id: sessionId,
			...(includeUserImages === undefined
				? {}
				: { include_user_images: includeUserImages }),
		}),
	);
	return events
		.filter((event) => event.type === "hidden_user_message")
		.map((event) => HiddenUserMessageEventSchema.parse(event));
};

test("session.history returns pasted image artifacts only when include_user_images is set", async () => {
	const { tempRoot, paths } = await withTempStorageEnv();
	const imageStore = new ImageArtifactStore(path.join(tempRoot, "images"));
	const { sessionId, records } = await runWithPastedImage(imageStore);
	// Admission saved the bytes as an artifact; the run log keeps only the ref.
	expect(JSON.stringify(records)).not.toContain(referencePng64);
	await writeRunLog(paths.sessionsDir, sessionId, records);

	const [withImages] = await replayUserMessages(sessionId, true);
	expect(withImages?.content).toContain("what is this ");
	expect(withImages?.content).toEndWith("[image]");
	expect(withImages?.images).toHaveLength(1);
	const image = withImages?.images?.[0];
	if (image?.type !== "image_ref") throw Error("expected an image_ref");
	expect(image.image_ref.media_type).toBe("image/png");
	// The client resolves the ref (image.artifact.get) to the original bytes.
	const { bytes } = await imageStore.read(image.image_ref.artifact_id);
	expect(bytes.toString("base64")).toBe(referencePng64);

	for (const optIn of [undefined, false]) {
		const [placeholderOnly] = await replayUserMessages(sessionId, optIn);
		expect(placeholderOnly?.content).toBe(withImages?.content);
		expect(placeholderOnly).not.toHaveProperty("images");
	}
});

test("session.history returns inline image data URLs persisted without an image store", async () => {
	const { paths } = await withTempStorageEnv();
	const { sessionId, records } = await runWithPastedImage(undefined);
	await writeRunLog(paths.sessionsDir, sessionId, records);

	const [withImages] = await replayUserMessages(sessionId, true);
	expect(withImages).toEqual({
		type: "hidden_user_message",
		content: "what is this [image]",
		images: [{ type: "image_url", image_url: { url: pastedImageUrl } }],
	});

	const [placeholderOnly] = await replayUserMessages(sessionId, undefined);
	expect(placeholderOnly).toEqual({
		type: "hidden_user_message",
		content: "what is this [image]",
	});
});

test("session.history skips malformed persisted image parts but keeps the placeholder", async () => {
	const { paths } = await withTempStorageEnv();
	const sessionId = "session-malformed-image";
	await writeRunLog(paths.sessionsDir, sessionId, [
		{
			type: "run.start",
			run_id: "run-malformed-image",
			session_id: sessionId,
			ts: "2026-12-10T00:00:00.000Z",
			input: {
				type: "parts",
				parts: [
					{ type: "image_url", image_url: {} },
					{ type: "image_url", image_url: { url: pastedImageUrl } },
				],
			},
		} as unknown as SessionRecord,
	]);

	const [message] = await replayUserMessages(sessionId, true);
	expect(message?.content).toBe("[image][image]");
	expect(message?.images).toEqual([
		{ type: "image_url", image_url: { url: pastedImageUrl } },
	]);
});

const imageRef = (artifactId: string) => ({
	artifact_id: artifactId,
	sha256: "0".repeat(64),
	media_type: "image/png" as const,
	byte_size: 10,
	width: 2,
	height: 2,
});
const artifactA = "codelia-image-00000000-0000-4000-8000-00000000000a";
const artifactB = "codelia-image-00000000-0000-4000-8000-00000000000b";

test("replayed images keep input order and include uploaded image attachments", () => {
	const message = runStartInputToHiddenMessage(
		{
			type: "parts",
			parts: [
				{ type: "image_ref", image_ref: imageRef(artifactA) },
				{ type: "text", text: " and " },
				{
					type: "attachment_ref",
					attachment_ref: {
						attachment_id: "att_1",
						sha256: "1".repeat(64),
						byte_size: 10,
						media_type: "image/png",
						display_name: "shot.png",
						origin: "file",
					},
					image_ref: imageRef(artifactB),
				},
				{ type: "image_url", image_url: { url: pastedImageUrl } },
			],
		},
		true,
	);
	expect(message.content).toBe("[image] and [File: shot.png][image]");
	expect(message.images).toEqual([
		{ type: "image_ref", image_ref: imageRef(artifactA) },
		{ type: "image_ref", image_ref: imageRef(artifactB) },
		{ type: "image_url", image_url: { url: pastedImageUrl } },
	]);
	expect(
		runStartInputToHiddenMessage(
			{
				type: "parts",
				parts: [{ type: "image_ref", image_ref: imageRef(artifactA) }],
			},
			false,
		).images,
	).toEqual([]);
});

test("replayed images skip remote, non-raster and malformed references", () => {
	const message = runStartInputToHiddenMessage(
		{
			type: "parts",
			parts: [
				"https://example.invalid/pixel.png",
				"file:///etc/passwd",
				"javascript:alert(1)",
				"data:image/svg+xml;base64,PHN2Zy8+",
				"",
			]
				.map((url) => ({ type: "image_url" as const, image_url: { url } }))
				.concat([
					{
						type: "image_ref",
						image_ref: imageRef("../escape"),
					} as never,
				]),
		},
		true,
	);
	expect(message.content).toBe("[image]".repeat(6));
	expect(message.images).toEqual([]);
});

test("replayed inline images stay within the per-message byte budget", () => {
	const half = `data:image/png;base64,${"A".repeat(
		MAX_REPLAYED_INLINE_IMAGE_BYTES / 2,
	)}`;
	const message = runStartInputToHiddenMessage(
		{
			type: "parts",
			parts: [
				{ type: "image_url", image_url: { url: half } },
				{ type: "image_url", image_url: { url: half } },
				{ type: "image_ref", image_ref: imageRef(artifactA) },
			],
		},
		true,
	);
	expect(message.content).toBe("[image][image][image]");
	// The second inline image would exceed the budget; refs carry no bytes.
	expect(message.images).toEqual([
		{ type: "image_url", image_url: { url: half } },
		{ type: "image_ref", image_ref: imageRef(artifactA) },
	]);
});
