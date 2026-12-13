import { describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SessionState } from "@codelia/core";
import {
	deleteStoredSessions,
	openSqlite,
	resolveStoragePaths,
	SessionStateStoreImpl,
} from "../src";

describe("@codelia/storage SessionStateStoreImpl", () => {
	test("save/load uses indexed state + message JSONL and formats summary", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "codelia-storage-"));
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			const store = new SessionStateStoreImpl({ paths });
			const state: SessionState = {
				schema_version: 1,
				session_id: "session_1",
				updated_at: "2026-02-08T00:00:00.000Z",
				run_id: "run_1",
				meta: { codelia_workspace_root: "/repo/main" },
				messages: [
					{ role: "system", content: "system" },
					{
						role: "user",
						content: [
							{ type: "text", text: "hello" },
							{
								type: "image_url",
								image_url: { url: "data:image/png;base64,abc" },
							},
							{
								type: "other",
								provider: "custom",
								kind: "blob",
								payload: { sample: true },
							},
						],
					},
				],
			};

			await store.save(state);
			const reloaded = await store.load("session_1");
			expect(reloaded).toBeTruthy();
			expect(reloaded?.messages).toEqual(state.messages);

			const messageFilePath = path.join(
				paths.sessionsDir,
				"messages",
				"session_1.jsonl",
			);
			const dbPath = path.join(paths.sessionsDir, "state.db");
			const messageFile = await readFile(messageFilePath, "utf8");
			const dbStat = await Bun.file(dbPath).exists();
			expect(dbStat).toBe(true);
			expect(messageFile.split(/\r?\n/).filter(Boolean).length).toBe(2);

			const summaries = await store.list();
			expect(summaries).toHaveLength(1);
			expect(summaries[0]?.session_id).toBe("session_1");
			expect(summaries[0]?.message_count).toBe(2);
			expect(summaries[0]?.workspace_root).toBe("/repo/main");
			expect(summaries[0]?.last_user_message).toBe(
				"hello[image][other:custom/blob]",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("load reads legacy state file and migrates it to indexed/message layout", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "codelia-storage-"));
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			const store = new SessionStateStoreImpl({ paths });
			const legacyState: SessionState = {
				schema_version: 1,
				session_id: "legacy_1",
				updated_at: "2026-02-08T00:00:00.000Z",
				run_id: "run_legacy",
				invoke_seq: 7,
				messages: [
					{ role: "system", content: "system" },
					{ role: "user", content: "legacy hello" },
				],
			};
			const legacyDir = path.join(paths.sessionsDir, "state");
			await mkdir(legacyDir, { recursive: true });
			const legacyPath = path.join(legacyDir, "legacy_1.json");
			await writeFile(legacyPath, `${JSON.stringify(legacyState)}\n`, "utf8");

			const loaded = await store.load("legacy_1");
			expect(loaded).toEqual(legacyState);

			const migratedMessagePath = path.join(
				paths.sessionsDir,
				"messages",
				"legacy_1.jsonl",
			);
			expect(await Bun.file(migratedMessagePath).exists()).toBe(true);

			await unlink(legacyPath);
			const loadedAfterLegacyRemoval = await store.load("legacy_1");
			expect(loadedAfterLegacyRemoval).toEqual(legacyState);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("list merges indexed sessions with remaining legacy sessions", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "codelia-storage-"));
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			const store = new SessionStateStoreImpl({ paths });

			await store.save({
				schema_version: 1,
				session_id: "indexed_session",
				updated_at: "2026-02-08T01:00:00.000Z",
				run_id: "run_indexed",
				messages: [{ role: "user", content: "indexed" }],
			});

			const legacyDir = path.join(paths.sessionsDir, "state");
			await mkdir(legacyDir, { recursive: true });
			await writeFile(
				path.join(legacyDir, "legacy_session.json"),
				`${JSON.stringify({
					schema_version: 1,
					session_id: "legacy_session",
					updated_at: "2026-02-08T00:30:00.000Z",
					run_id: "run_legacy",
					messages: [{ role: "user", content: "legacy" }],
				})}\n`,
				"utf8",
			);
			await writeFile(
				path.join(legacyDir, "indexed_session.json"),
				`${JSON.stringify({
					schema_version: 1,
					session_id: "indexed_session",
					updated_at: "2026-02-08T00:10:00.000Z",
					run_id: "run_old",
					messages: [{ role: "user", content: "old" }],
				})}\n`,
				"utf8",
			);

			const summaries = await store.list();
			expect(summaries).toHaveLength(2);

			const indexed = summaries.find(
				(item) => item.session_id === "indexed_session",
			);
			expect(indexed).toBeTruthy();
			expect(indexed?.run_id).toBe("run_indexed");
			expect(indexed?.last_user_message).toBe("indexed");

			const legacy = summaries.find(
				(item) => item.session_id === "legacy_session",
			);
			expect(legacy).toBeTruthy();
			expect(legacy?.run_id).toBe("run_legacy");
			expect(legacy?.last_user_message).toBe("legacy");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("save throws when sqlite index is unavailable even if legacy snapshot exists", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "codelia-storage-"));
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			const legacyDir = path.join(paths.sessionsDir, "state");
			await mkdir(legacyDir, { recursive: true });
			await writeFile(
				path.join(legacyDir, "fallback_session.json"),
				`${JSON.stringify({
					schema_version: 1,
					session_id: "fallback_session",
					updated_at: "2026-02-08T01:20:00.000Z",
					run_id: "run_old",
					messages: [{ role: "user", content: "old" }],
				})}\n`,
				"utf8",
			);
			await mkdir(path.join(paths.sessionsDir, "state.db"), {
				recursive: true,
			});
			const store = new SessionStateStoreImpl({ paths });

			const state: SessionState = {
				schema_version: 1,
				session_id: "fallback_session",
				updated_at: "2026-02-08T01:30:00.000Z",
				run_id: "run_fallback",
				messages: [{ role: "user", content: "fallback" }],
			};

			await expect(store.save(state)).rejects.toThrow(
				"Session index database unavailable",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("save throws when sqlite is unavailable", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "codelia-storage-"));
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			await mkdir(path.join(paths.sessionsDir, "state.db"), {
				recursive: true,
			});
			const store = new SessionStateStoreImpl({ paths });
			await expect(
				store.save({
					schema_version: 1,
					session_id: "no_legacy_session",
					updated_at: "2026-02-08T01:40:00.000Z",
					run_id: "run_no_legacy",
					messages: [{ role: "user", content: "no legacy" }],
				}),
			).rejects.toThrow("Session index database unavailable");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("resolveStoragePaths(rootOverride) keeps files under given root", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "codelia-storage-"));
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			expect(paths.root).toBe(root);
			expect(paths.configFile).toBe(path.join(root, "config.json"));
			expect(paths.projectsFile).toBe(path.join(root, "projects.json"));
			expect(paths.sessionsDir).toBe(path.join(root, "sessions"));
			expect(paths.toolOutputCacheDir).toBe(
				path.join(root, "cache", "tool-output"),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("SessionStateStoreImpl.close() releases SQLite handle idempotently and allows reopening", async () => {
		const root = await mkdtemp(
			path.join(os.tmpdir(), "codelia-storage-close-"),
		);
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			const store = new SessionStateStoreImpl({ paths });
			// Closing before DB is ever opened is a safe no-op
			await store.close();

			await store.save({
				schema_version: 1,
				session_id: "sess-close-1",
				updated_at: "2026-01-01T00:00:00.000Z",
				messages: [{ role: "user", content: "hello" }],
			});
			await store.close();
			// Calling close() twice is idempotent
			await store.close();

			// Subsequent operations transparently reopen SQLite
			const loaded = await store.load("sess-close-1");
			expect(loaded?.session_id).toBe("sess-close-1");

			// close() drains an in-flight runIndexBackfill before closing SQLite
			const order: string[] = [];
			let releaseBackfill!: () => void;
			const backfillGate = new Promise<void>((resolve) => {
				releaseBackfill = resolve;
			});
			const internal = store as unknown as {
				db: Promise<{ close: () => void }> | null;
				runIndexBackfill: Promise<void> | null;
			};
			const origDb = internal.db;
			internal.db = origDb
				? origDb.then((adapter) => ({
						close: () => {
							order.push("adapter.close");
							adapter.close();
						},
					}))
				: null;
			internal.runIndexBackfill = backfillGate.then(() => {
				order.push("backfill.done");
			});
			const closePromise = store.close();
			await new Promise((resolve) => setTimeout(resolve, 15));
			expect(order).toEqual([]);
			releaseBackfill();
			await closePromise;
			expect(order).toEqual(["backfill.done", "adapter.close"]);

			// close() propagates an actual adapter.close() failure instead of swallowing it
			internal.db = Promise.resolve({
				close: () => {
					throw new Error("sqlite close boom");
				},
			});
			await expect(store.close()).rejects.toThrow("sqlite close boom");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("getSnapshot returns indexed summary and meta without reading message checkpoints", async () => {
		const root = await mkdtemp(
			path.join(os.tmpdir(), "codelia-storage-snapshot-"),
		);
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			const store = new SessionStateStoreImpl({ paths });
			await store.save({
				schema_version: 1,
				session_id: "snap-1",
				updated_at: "2026-12-13T01:00:00.000Z",
				run_id: "run-1",
				messages: [{ role: "user", content: "snapshot hello" }],
				meta: {
					codelia_workspace_root: "/tmp/ws-snap",
					codelia_model_override: {
						provider: "openai",
						name: "gpt-6.3-astra",
						reasoning: "high",
					},
				},
			});
			await store.updateMetadata("snap-1", { pinned: true, archived: true });
			// Removing the active checkpoint proves getSnapshot does not read message files.
			await rm(path.join(paths.sessionsDir, "contexts", "snap-1.json"), {
				force: true,
			});

			const snap = await store.getSnapshot("snap-1");
			expect(snap).not.toBeNull();
			expect(snap?.summary.session_id).toBe("snap-1");
			expect(snap?.summary.pinned).toBe(true);
			expect(snap?.summary.archived_at).toBeTruthy();
			expect(snap?.summary.workspace_root).toBe("/tmp/ws-snap");
			expect(snap?.summary.last_user_message).toBe("snapshot hello");
			expect(snap?.meta?.codelia_model_override).toEqual({
				provider: "openai",
				name: "gpt-6.3-astra",
				reasoning: "high",
			});
			await store.close();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("getSnapshot reads legacy state read-only and refuses invalid IDs or tombstones", async () => {
		const root = await mkdtemp(
			path.join(os.tmpdir(), "codelia-storage-snapshot-legacy-"),
		);
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			const store = new SessionStateStoreImpl({ paths });
			const legacyDir = path.join(paths.sessionsDir, "state");
			await mkdir(legacyDir, { recursive: true });
			await writeFile(
				path.join(legacyDir, "legacy-snap.json"),
				JSON.stringify({
					schema_version: 1,
					session_id: "legacy-snap",
					updated_at: "2026-12-13T01:05:00.000Z",
					messages: [{ role: "user", content: "from legacy" }],
					meta: { codelia_workspace_root: "/tmp/legacy-ws" },
				}),
				"utf8",
			);

			const legacy = await store.getSnapshot("legacy-snap");
			expect(legacy?.summary.session_id).toBe("legacy-snap");
			expect(legacy?.summary.workspace_root).toBe("/tmp/legacy-ws");
			// Read-only: did not migrate into SQLite session_state.
			expect(await store.getSummary("legacy-snap")).toBeNull();

			// Path traversal is refused safely.
			expect(await store.getSnapshot("../legacy-snap")).toBeNull();
			expect(await store.getSnapshot("missing-session")).toBeNull();

			// Deleted tombstone suppresses even a leftover legacy file.
			await store.save({
				schema_version: 1,
				session_id: "tombstoned-snap",
				updated_at: "2026-12-13T01:06:00.000Z",
				messages: [{ role: "user", content: "to delete" }],
			});
			await deleteStoredSessions({
				paths,
				sessions: store,
				sessionIds: ["tombstoned-snap"],
			});
			await writeFile(
				path.join(legacyDir, "tombstoned-snap.json"),
				JSON.stringify({
					schema_version: 1,
					session_id: "tombstoned-snap",
					updated_at: "2026-12-13T01:06:00.000Z",
					messages: [{ role: "user", content: "stale legacy" }],
				}),
				"utf8",
			);
			expect(await store.getSnapshot("tombstoned-snap")).toBeNull();

			// Symlink legacy files are rejected rather than followed.
			const targetFile = path.join(root, "outside.json");
			await writeFile(
				targetFile,
				JSON.stringify({
					schema_version: 1,
					session_id: "symlink-snap",
					updated_at: "2026-12-13T01:07:00.000Z",
					messages: [],
				}),
				"utf8",
			);
			await symlink(targetFile, path.join(legacyDir, "symlink-snap.json"));
			await expect(store.getSnapshot("symlink-snap")).rejects.toThrow(
				"Legacy session state must be a regular file",
			);
			await store.close();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("getSnapshot handles corrupt meta_json and listIndexedSessionRuns does not backfill", async () => {
		const root = await mkdtemp(
			path.join(os.tmpdir(), "codelia-storage-readonly-runs-"),
		);
		const errors: string[] = [];
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			const store = new SessionStateStoreImpl({
				paths,
				onError: (_err, ctx) => errors.push(ctx.action),
			});
			await store.save({
				schema_version: 1,
				session_id: "corrupt-meta-1",
				updated_at: "2026-12-13T01:10:00.000Z",
				run_id: "unindexed-run",
				messages: [{ role: "user", content: "hello" }],
			});
			// Write an unindexed run log on disk; listIndexedSessionRuns must NOT backfill it.
			const runDir = path.join(paths.sessionsDir, "2026", "12", "13");
			await mkdir(runDir, { recursive: true });
			await writeFile(
				path.join(runDir, "unindexed-run.jsonl"),
				`${JSON.stringify({
					type: "header",
					schema_version: 1,
					run_id: "unindexed-run",
					session_id: "corrupt-meta-1",
					started_at: "2026-12-13T01:10:00.000Z",
				})}\n`,
				"utf8",
			);
			await store.close();

			const db = await openSqlite(path.join(paths.sessionsDir, "state.db"));
			db.run("UPDATE session_state SET meta_json = ? WHERE session_id = ?", [
				"{bad-json",
				"corrupt-meta-1",
			]);
			db.close();

			const snap = await store.getSnapshot("corrupt-meta-1");
			expect(snap?.summary.session_id).toBe("corrupt-meta-1");
			expect(snap?.meta).toBeUndefined();
			expect(errors).toContain("index.meta.parse");

			// Pure read-only: returns empty without backfilling disk logs or writing storage_meta.
			expect(await store.listIndexedSessionRuns("corrupt-meta-1")).toEqual([]);
			await store.close();

			const dbCheck = await openSqlite(
				path.join(paths.sessionsDir, "state.db"),
			);
			const backfillFlag = dbCheck.get<{ value: string }>(
				"SELECT value FROM storage_meta WHERE key = 'session_runs_backfilled_at'",
			);
			const indexedRows = dbCheck.all<{ run_id: string }>(
				"SELECT run_id FROM session_runs WHERE session_id = ?",
				["corrupt-meta-1"],
			);
			dbCheck.close();
			expect(backfillFlag).toBeUndefined();
			expect(indexedRows).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

test("late titles preserve newer session state and never recreate deleted sessions", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "codelia-title-"));
	const paths = resolveStoragePaths({ rootOverride: root });
	const store = new SessionStateStoreImpl({ paths });
	try {
		const id = "session-title";
		await store.appendMessages(id, [
			{ role: "user", content: "First request" },
		]);
		expect(await store.replaceTitle(id, null, "First request")).toBe(true);
		const updated = "2026-12-01T00:00:00.000Z";
		await store.save({
			schema_version: 1,
			session_id: id,
			updated_at: updated,
			messages: [{ role: "user", content: "Follow up" }],
		});
		expect(
			await store.replaceTitle(id, "First request", "Generated title"),
		).toBe(true);
		expect(await store.replaceTitle(id, "First request", "Stale title")).toBe(
			false,
		);
		const expected = {
			title: "Generated title",
			last_user_message: "Follow up",
			updated_at: updated,
		};
		expect((await store.list())[0]).toMatchObject(expected);
		expect((await store.getSnapshot(id))?.summary).toMatchObject(expected);
		expect(await store.updateMetadata(id, { archived: true })).toMatchObject(
			expected,
		);
		await deleteStoredSessions({ paths, sessions: store, sessionIds: [id] });
		expect(await store.replaceTitle(id, null, "After deletion")).toBe(false);
		expect(await store.getSummary(id)).toBeNull();
	} finally {
		await store.close();
		await rm(root, { recursive: true, force: true });
	}
});
