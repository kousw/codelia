import { describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SessionState } from "@codelia/core";
import { resolveStoragePaths, SessionStateStoreImpl } from "../src";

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
});
