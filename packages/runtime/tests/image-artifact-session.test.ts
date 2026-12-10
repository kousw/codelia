import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ImageArtifactRef } from "@codelia/shared-types";
import { ensureStorageDirs, resolveStoragePaths } from "@codelia/storage";
import { createLocalImageStore } from "../src/image-generation/local-store";
import { createRuntimeHandlers } from "../src/rpc/handlers";
import { createSessionRunCollector } from "../src/rpc/history-runs";
import { createSessionImageArtifactReader } from "../src/rpc/image-artifact-session";
import { RuntimeState } from "../src/runtime-state";
import { VolatileSessionStateStore } from "../src/volatile-stores";
import { referencePng64 } from "./image-source-fixtures";

const ENV_KEYS = [
	"CODELIA_LAYOUT",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"CODELIA_CONFIG_PATH",
	"CODELIA_SANDBOX_ROOT",
] as const;

let tempRoot = "";
/** Folder the runtime itself was started in. */
let runtimeRoot = "";
/** A different folder (e.g. a git worktree) where the session ran. */
let worktreeRoot = "";
const envSnapshot = new Map<string, string | undefined>();

beforeEach(async () => {
	tempRoot = await realpath(
		await mkdtemp(path.join(os.tmpdir(), "codelia-image-session-scope-")),
	);
	runtimeRoot = path.join(tempRoot, "main");
	worktreeRoot = path.join(tempRoot, "worktree");
	await mkdir(runtimeRoot, { recursive: true });
	await mkdir(worktreeRoot, { recursive: true });
	for (const key of ENV_KEYS) envSnapshot.set(key, process.env[key]);
	process.env.CODELIA_LAYOUT = "xdg";
	for (const key of [
		"XDG_STATE_HOME",
		"XDG_CACHE_HOME",
		"XDG_CONFIG_HOME",
		"XDG_DATA_HOME",
	] as const)
		process.env[key] = path.join(tempRoot, key);
	process.env.CODELIA_CONFIG_PATH = path.join(tempRoot, "global.json");
	process.env.CODELIA_SANDBOX_ROOT = runtimeRoot;
	await writeFile(
		process.env.CODELIA_CONFIG_PATH,
		JSON.stringify({ version: 1, skills: { enabled: false } }),
	);
	await ensureStorageDirs(resolveStoragePaths());
});

afterEach(async () => {
	for (const [key, value] of envSnapshot) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	envSnapshot.clear();
	await rm(tempRoot, { recursive: true, force: true });
});

const pngBytes = () => Buffer.from(referencePng64, "base64");

const toRef = (metadata: ImageArtifactRef): ImageArtifactRef => ({
	artifact_id: metadata.artifact_id,
	sha256: metadata.sha256,
	media_type: metadata.media_type,
	byte_size: metadata.byte_size,
	width: metadata.width,
	height: metadata.height,
});

const saveSession = async (
	store: VolatileSessionStateStore,
	sessionId: string,
	workspaceRoot?: string,
) =>
	store.save({
		schema_version: 1,
		session_id: sessionId,
		updated_at: new Date().toISOString(),
		messages: [],
		...(workspaceRoot
			? { meta: { codelia_workspace_root: workspaceRoot } }
			: {}),
	});

/** Writes a persisted run log whose `run.start` input carries `refs`. */
const writeRunLog = async (sessionId: string, refs: ImageArtifactRef[]) => {
	const runId = randomUUID();
	const dir = path.join(resolveStoragePaths().sessionsDir, "2026", "12", "10");
	await mkdir(dir, { recursive: true });
	const startedAt = new Date().toISOString();
	const lines = [
		{
			type: "header",
			schema_version: 1,
			run_id: runId,
			session_id: sessionId,
			started_at: startedAt,
		},
		{
			type: "run.start",
			run_id: runId,
			session_id: sessionId,
			ts: startedAt,
			input: {
				type: "parts",
				parts: [
					{ type: "text", text: "look " },
					...refs.map((image_ref) => ({ type: "image_ref", image_ref })),
				],
			},
		},
	];
	await writeFile(
		path.join(dir, `${runId}.jsonl`),
		`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
	);
};

const createHarness = (sessions: VolatileSessionStateStore) => {
	const state = new RuntimeState();
	state.runtimeWorkingDir = runtimeRoot;
	state.runtimeSandboxRoot = runtimeRoot;
	const handlers = createRuntimeHandlers({
		state,
		getAgent: async () => {
			throw new Error("agent is not used by image.artifact.get");
		},
		sessionStateStore: sessions,
		log: () => {},
	});
	let sequence = 0;
	const call = async (
		method: string,
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>> => {
		const id = `${method}-${++sequence}`;
		const messages: Record<string, unknown>[] = [];
		const original = process.stdout.write;
		process.stdout.write = ((chunk: string | Uint8Array) => {
			for (const line of String(chunk).trim().split("\n"))
				if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
			return true;
		}) as typeof process.stdout.write;
		try {
			handlers.processMessage({ jsonrpc: "2.0", id, method, params });
			const deadline = Date.now() + 4000;
			for (;;) {
				const response = messages.find((message) => message.id === id);
				if (response) return response;
				if (Date.now() > deadline) throw new Error(`${method} did not settle`);
				await Bun.sleep(5);
			}
		} finally {
			process.stdout.write = original;
		}
	};
	return { state, call };
};

test("image.artifact.get reads a worktree session's image only for that session", async () => {
	const sessions = new VolatileSessionStateStore();
	const owner = "session-owner";
	const other = "session-other";
	const rootless = "session-rootless";
	await saveSession(sessions, owner, worktreeRoot);
	await saveSession(sessions, other, worktreeRoot);
	await saveSession(sessions, rootless);

	const worktreeStore = createLocalImageStore(worktreeRoot);
	const owned = await worktreeStore.saveAttachment(pngBytes(), "image/png", {
		ownerSessionId: owner,
	});
	// Inline images from older runs have no owner; history references decide.
	const unowned = await worktreeStore.saveAttachment(pngBytes(), "image/png");
	await writeRunLog(owner, [toRef(owned), toRef(unowned)]);
	// A forged reference never overrides a recorded owner.
	await writeRunLog(other, [toRef(owned)]);
	await writeRunLog(rootless, [toRef(owned)]);
	const runtimeImage = await createLocalImageStore(runtimeRoot).saveAttachment(
		pngBytes(),
		"image/png",
	);

	const { call } = createHarness(sessions);
	const init = await call("initialize", {
		client: { name: "fixture", version: "1" },
	});
	expect(init).toMatchObject({
		result: {
			server_capabilities: { supports_image_artifact_session_scope: true },
		},
	});

	const get = (artifact_id: string, session_id?: string) =>
		call("image.artifact.get", {
			artifact_id,
			...(session_id !== undefined ? { session_id } : {}),
		});
	const dataUrl = `data:image/png;base64,${referencePng64}`;

	for (const artifact of [owned, unowned])
		expect(await get(artifact.artifact_id, owner)).toMatchObject({
			result: {
				metadata: { artifact_id: artifact.artifact_id, kind: "attachment" },
				data_url: dataUrl,
			},
		});
	const ownedResult = await get(owned.artifact_id, owner);
	expect(ownedResult).not.toHaveProperty("result.metadata.owner_session_id");

	const refused = async (
		artifactId: string,
		sessionId: string,
		reason: string,
	) => {
		const response = await get(artifactId, sessionId);
		expect(response).not.toHaveProperty("result");
		expect(response).toMatchObject({ error: { data: { reason } } });
		const serialized = JSON.stringify(response);
		expect(serialized).not.toContain(worktreeRoot);
		expect(serialized).not.toContain(referencePng64);
		return response;
	};
	// Owned by another session even though that session references it.
	const foreign = await refused(
		owned.artifact_id,
		other,
		"artifact_unavailable",
	);
	// Unowned but never referenced by the other session's history.
	await refused(unowned.artifact_id, other, "artifact_unavailable");
	// Missing artifacts are indistinguishable from foreign ones.
	expect(
		(
			await refused(
				`codelia-image-${randomUUID()}`,
				owner,
				"artifact_unavailable",
			)
		).error,
	).toEqual(foreign.error);
	await refused(owned.artifact_id, "session-unknown", "session_not_found");
	await refused(owned.artifact_id, "../escape", "session_not_found");
	await refused(owned.artifact_id, rootless, "session_workspace_unknown");
	// The runtime's own images are not reachable through a worktree session.
	await refused(runtimeImage.artifact_id, owner, "artifact_unavailable");

	// Without `session_id`, reads stay on the runtime's workspace scope.
	expect(await get(runtimeImage.artifact_id)).toMatchObject({
		result: { data_url: dataUrl },
	});
	const unscoped = await get(unowned.artifact_id);
	expect(unscoped).not.toHaveProperty("result");
	expect(unscoped).toHaveProperty("error");
	expect(unscoped).not.toHaveProperty("error.data.reason");
	// Invalid artifact ids are still rejected before any session lookup.
	expect(await get("not-an-artifact", owner)).not.toHaveProperty(
		"error.data.reason",
	);
});

test("session reader picks up references recorded after a cached scan", async () => {
	const sessions = new VolatileSessionStateStore();
	await saveSession(sessions, "session-a", worktreeRoot);
	const store = createLocalImageStore(worktreeRoot);
	const first = await store.saveAttachment(pngBytes(), "image/png");
	const second = await store.saveAttachment(pngBytes(), "image/png");
	await writeRunLog("session-a", [toRef(first)]);
	const runs: string[][] = [];
	const read = createSessionImageArtifactReader({
		loadSession: (sessionId) => sessions.load(sessionId),
		collectRuns: async (sessionId) => {
			const collected = await createSessionRunCollector({ log: () => {} })(
				sessionId,
				Number.MAX_SAFE_INTEGER,
			);
			runs.push(collected.map((run) => run.run_id));
			return collected;
		},
		openStore: (root) => createLocalImageStore(root),
	});
	expect(await read("session-a", first.artifact_id)).toMatchObject({
		ok: true,
	});
	expect(await read("session-a", second.artifact_id)).toEqual({
		ok: false,
		reason: "artifact_unavailable",
	});
	await writeRunLog("session-a", [toRef(second)]);
	expect(await read("session-a", second.artifact_id)).toMatchObject({
		ok: true,
	});
	// A cached hit does not rescan the run logs.
	const scans = runs.length;
	expect(await read("session-a", first.artifact_id)).toMatchObject({
		ok: true,
	});
	expect(runs.length).toBe(scans);
});
