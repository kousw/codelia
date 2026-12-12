import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StoragePaths } from "@codelia/core";
import {
	ATTACHMENTS_DIRNAME,
	deleteStoredSessions,
	IMAGE_ARTIFACTS_DIRNAME,
	planStoredSessionDelete,
	resolveStoragePaths,
	SessionDeleteRefusedError,
	SessionStateStoreImpl,
	SessionStoreWriterImpl,
} from "../src";

import { activeRunDirectory } from "../src/run-log-paths";
import { acquireSessionRunGuard } from "../src/session-tombstones";
import { openSqlite } from "../src/sqlite";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
	const root = await fs.mkdtemp(
		path.join(os.tmpdir(), "codelia-session-delete-"),
	);
	roots.push(root);
	const paths = resolveStoragePaths({ rootOverride: root });
	const sessions = new SessionStateStoreImpl({ paths });
	return { paths, sessions };
}

const exists = async (file: string) =>
	fs.lstat(file).then(
		() => true,
		() => false,
	);

async function saveSession(
	sessions: SessionStateStoreImpl,
	sessionId: string,
	ownerSessionId?: string,
) {
	await sessions.save({
		schema_version: 1,
		session_id: sessionId,
		updated_at: new Date().toISOString(),
		messages: [{ role: "user", content: `hello from ${sessionId}` }],
		...(ownerSessionId
			? {
					meta: {
						codelia_subagent: {
							owner_session_id: ownerSessionId,
							tree_id: "tree",
							node_id: sessionId,
							parent_node_id: "root",
							depth: 1,
						},
					},
				}
			: {}),
	});
}

/** Writes an indexed run log (plus diagnostic dump and usage); `open` leaves it live. */
async function writeRun(
	paths: StoragePaths,
	sessions: SessionStateStoreImpl,
	sessionId: string,
	options: { open?: boolean } = {},
) {
	const runId = randomUUID();
	const startedAt = new Date().toISOString();
	const writer = new SessionStoreWriterImpl({
		paths,
		runId,
		startedAt,
		dump: true,
		runIndex: sessions,
	});
	await writer.append({
		type: "header",
		schema_version: 1,
		run_id: runId,
		session_id: sessionId,
		started_at: startedAt,
	});
	await writer.append({
		type: "llm.response",
		run_id: runId,
		ts: startedAt,
		seq: 1,
		output: {
			messages: [],
			usage: {
				model: "m",
				input_tokens: 1,
				output_tokens: 1,
				total_tokens: 2,
			},
		},
	});
	if (!options.open)
		await writer.append({
			type: "run.end",
			run_id: runId,
			ts: startedAt,
			outcome: "completed",
		});
	return writer;
}

async function writeAttachment(paths: StoragePaths, sessionId: string) {
	const root = path.join(paths.sessionsDir, ATTACHMENTS_DIRNAME);
	const id = `codelia-attachment-${randomUUID()}`;
	const batch = randomUUID();
	await fs.mkdir(path.join(root, id), { recursive: true });
	await fs.mkdir(path.join(root, "committed"), { recursive: true });
	await fs.writeFile(
		path.join(root, id, "metadata.json"),
		JSON.stringify({ sessionId, batch, ref: { attachment_id: id } }),
	);
	await fs.writeFile(path.join(root, id, "original"), "bytes");
	await fs.writeFile(path.join(root, "committed", batch), "");
	return {
		dir: path.join(root, id),
		marker: path.join(root, "committed", batch),
	};
}

async function writeImage(paths: StoragePaths, ownerSessionId?: string) {
	const dir = path.join(
		paths.sessionsDir,
		IMAGE_ARTIFACTS_DIRNAME,
		"workspace-hash",
		`codelia-image-${randomUUID()}`,
	);
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(
		path.join(dir, "metadata.json"),
		JSON.stringify({
			kind: ownerSessionId ? "attachment" : "generated",
			...(ownerSessionId ? { owner_session_id: ownerSessionId } : {}),
		}),
	);
	return dir;
}

test("deletes every stored artifact of a session and its delegated children", async () => {
	const { paths, sessions } = await fixture();
	await saveSession(sessions, "parent");
	await saveSession(sessions, "child", "parent");
	await saveSession(sessions, "other");
	await saveSession(sessions, "other-child", "other");
	const runs = [
		await writeRun(paths, sessions, "parent"),
		await writeRun(paths, sessions, "child"),
	];
	const kept = await writeRun(paths, sessions, "other");
	await sessions.confirmApprovalSteer("parent", "run", "steer");
	await sessions.goals.update("parent", (tx) => {
		tx.entry = { goal: { goal_id: "goal" } } as never;
		tx.consume("continuation", "goal", "run");
	});
	const attachment = await writeAttachment(paths, "parent");
	const childImage = await writeImage(paths, "child");
	const otherAttachment = await writeAttachment(paths, "other");
	const generatedImage = await writeImage(paths);
	const sessionFiles = [
		...sessions.sessionFilePaths("parent"),
		...sessions.sessionFilePaths("child"),
	].filter((file) => !file.includes(`${path.sep}state${path.sep}`));
	for (const file of sessionFiles) expect(await exists(file)).toBe(true);

	const plan = await planStoredSessionDelete(sessions, "parent");
	expect(plan.session_ids).toEqual(["parent", "child"]);
	const result = await deleteStoredSessions({
		paths,
		sessions,
		sessionIds: plan.session_ids,
	});

	expect(result).toEqual({ session_ids: ["parent", "child"], failed_files: 0 });
	expect((await sessions.list()).map((s) => s.session_id).sort()).toEqual([
		"other",
		"other-child",
	]);
	expect(await sessions.load("parent")).toBeNull();
	expect(await sessions.load("child")).toBeNull();
	expect(await sessions.listSessionRuns("parent")).toEqual([]);
	expect(await sessions.listSessionRuns("child")).toEqual([]);
	expect((await sessions.goals.read("parent")).entry).toBeNull();
	for (const file of sessionFiles) expect(await exists(file)).toBe(false);
	for (const writer of runs) {
		expect(await exists(writer.filePath)).toBe(false);
		expect(await exists(writer.usageFilePath)).toBe(false);
		expect(await exists(writer.diagnosticFilePath as string)).toBe(false);
	}
	expect(await exists(attachment.dir)).toBe(false);
	expect(await exists(attachment.marker)).toBe(false);
	expect(await exists(childImage)).toBe(false);
	// Unrelated sessions and workspace-scoped generated images stay.
	expect(await exists(kept.filePath)).toBe(true);
	expect(await exists(kept.usageFilePath)).toBe(true);
	expect(await exists(otherAttachment.dir)).toBe(true);
	expect(await exists(otherAttachment.marker)).toBe(true);
	expect(await exists(generatedImage)).toBe(true);
	expect((await sessions.load("other"))?.messages).toHaveLength(1);
	await sessions.close();
});

test("refuses unknown and delegated sessions without removing anything", async () => {
	const { sessions } = await fixture();
	await saveSession(sessions, "parent");
	await saveSession(sessions, "child", "parent");
	const refusal = (sessionId: string) =>
		planStoredSessionDelete(sessions, sessionId).then(
			() => null,
			(error) => error,
		);
	const missing = await refusal("missing");
	expect(missing).toBeInstanceOf(SessionDeleteRefusedError);
	expect(missing.reason).toBe("session_not_found");
	const delegated = await refusal("child");
	expect(delegated).toBeInstanceOf(SessionDeleteRefusedError);
	expect(delegated.reason).toBe("delegated_session");
	expect((await sessions.list()).map((s) => s.session_id).sort()).toEqual([
		"child",
		"parent",
	]);
	await sessions.close();
});

test("a live run-log writer in any process blocks deletion of the whole tree", async () => {
	const { paths, sessions } = await fixture();
	await saveSession(sessions, "parent");
	await saveSession(sessions, "child", "parent");
	const live = await writeRun(paths, sessions, "child", { open: true });
	const sessionIds = (await planStoredSessionDelete(sessions, "parent"))
		.session_ids;
	const error = await deleteStoredSessions({
		paths,
		sessions,
		sessionIds,
	}).then(
		() => null,
		(caught) => caught,
	);
	expect(error).toBeInstanceOf(SessionDeleteRefusedError);
	expect(error.reason).toBe("session_in_use");
	expect(error.sessionId).toBe("child");
	expect(await sessions.load("parent")).not.toBeNull();
	const [liveRun] = await sessions.listSessionRuns("child");
	expect(liveRun).toBeDefined();
	expect(await exists(live.filePath)).toBe(true);

	await live.append({
		type: "run.end",
		run_id: liveRun.run_id,
		ts: new Date().toISOString(),
		outcome: "completed",
	});
	const result = await deleteStoredSessions({ paths, sessions, sessionIds });
	expect(result.session_ids).toEqual(["parent", "child"]);
	expect(await exists(live.filePath)).toBe(false);
	await sessions.close();
});

test("deletes a legacy snapshot-only session", async () => {
	const { paths, sessions } = await fixture();
	const legacy = path.join(paths.sessionsDir, "state", "legacy.json");
	await sessions.list();
	await fs.writeFile(
		legacy,
		JSON.stringify({
			session_id: "legacy",
			updated_at: new Date().toISOString(),
			messages: [{ role: "user", content: "old" }],
		}),
	);
	const plan = await planStoredSessionDelete(sessions, "legacy");
	await deleteStoredSessions({ paths, sessions, sessionIds: plan.session_ids });
	expect(await exists(legacy)).toBe(false);
	expect(await sessions.load("legacy")).toBeNull();
	await sessions.close();
});

test("stale stores cannot recreate deleted roots, children, originals or side records", async () => {
	const { paths, sessions } = await fixture();
	const stale = new SessionStateStoreImpl({ paths });
	try {
		await saveSession(sessions, "root");
		await saveSession(sessions, "child", "root");
		const snapshot = await stale.load("root");
		if (!snapshot) throw new Error("missing fixture session");
		const plan = await planStoredSessionDelete(sessions, "root");
		await deleteStoredSessions({
			paths,
			sessions,
			sessionIds: plan.session_ids,
		});
		await sessions.close();
		await expect(stale.save(snapshot)).rejects.toThrow("Session deleted");
		await expect(
			stale.appendMessages("child", snapshot.messages),
		).rejects.toThrow("Session deleted");
		await expect(
			stale.confirmApprovalSteer("root", "run", "steer"),
		).rejects.toThrow("Session deleted");
		await expect(
			stale.goals.update("root", (tx) => {
				tx.entry = { goal: { goal_id: "goal" } } as never;
			}),
		).rejects.toThrow("Session deleted");
		await expect(writeRun(paths, stale, "child")).rejects.toThrow(
			"Session deleted",
		);
		for (const id of plan.session_ids) {
			for (const file of stale.sessionFilePaths(id))
				expect(await exists(file)).toBe(false);
			expect(await stale.load(id)).toBeNull();
			expect(await stale.listSessionRuns(id)).toEqual([]);
		}
		await stale.close();
		await expect(stale.save(snapshot)).rejects.toThrow("Session deleted");
		await saveSession(stale, "new");
		expect((await stale.list()).map((s) => s.session_id)).toEqual(["new"]);
	} finally {
		await stale.close();
		await sessions.close();
	}
});

test("a leftover legacy snapshot and archive cannot be imported or read after deletion", async () => {
	const { paths, sessions } = await fixture();
	try {
		await saveSession(sessions, "legacy");
		const [archive, , legacy] = sessions.sessionFilePaths("legacy");
		const prior = await sessions.load("legacy");
		const original = await fs.readFile(archive);
		await deleteStoredSessions({ paths, sessions, sessionIds: ["legacy"] });
		// Simulate failed file cleanup after the row deletion has committed.
		await fs.writeFile(legacy, JSON.stringify(prior));
		await fs.writeFile(archive, original);
		expect(await sessions.load("legacy")).toBeNull();
		expect(await sessions.list()).toEqual([]);
		expect(
			(await sessions.searchMessages("legacy", { query: "hello" })).matches,
		).toEqual([]);
		expect(await sessions.readMessage("legacy", { id: "0" })).toBeNull();
	} finally {
		await sessions.close();
	}
});

test("a later run-index backfill ignores retired IDs while indexing other sessions", async () => {
	const { paths, sessions } = await fixture();
	try {
		await saveSession(sessions, "deleted");
		await deleteStoredSessions({ paths, sessions, sessionIds: ["deleted"] });
		const dir = path.join(paths.sessionsDir, "2026", "01", "01");
		await fs.mkdir(dir, { recursive: true });
		for (const id of ["deleted", "other"]) {
			await fs.writeFile(
				path.join(dir, `${id}.jsonl`),
				JSON.stringify({
					type: "header",
					session_id: id,
					run_id: id,
				}) + "\n",
			);
		}
		// A pre-index writer's unknown latest run forces a store-wide rescan.
		await sessions.save({
			session_id: "other",
			run_id: "other",
			schema_version: 1,
			updated_at: new Date().toISOString(),
			messages: [],
		});
		expect(await sessions.listSessionRuns("other")).toHaveLength(1);
		expect(await sessions.listSessionRuns("deleted")).toEqual([]);
	} finally {
		await sessions.close();
	}
});

test("a checkpoint lost to concurrent deletion is missing, but unexplained loss is an error", async () => {
	const { paths, sessions } = await fixture();
	const peer = new SessionStateStoreImpl({ paths });
	try {
		await saveSession(sessions, "lost");
		await saveSession(sessions, "deleted");
		const [, checkpoint] = sessions.sessionFilePaths("lost");
		await fs.unlink(checkpoint);
		await expect(sessions.load("lost")).rejects.toMatchObject({
			code: "ENOENT",
		});
		// Pause the checkpoint read after the row lookup and let another store delete it.
		const read = spyOn(fs, "readFile").mockImplementationOnce(async () => {
			await deleteStoredSessions({
				paths,
				sessions: peer,
				sessionIds: ["deleted"],
			});
			throw Object.assign(new Error("checkpoint removed"), { code: "ENOENT" });
		});
		try {
			expect(await sessions.load("deleted")).toBeNull();
			expect(await sessions.isDeleted("deleted")).toBe(true);
		} finally {
			read.mockRestore();
		}
	} finally {
		await peer.close();
		await sessions.close();
	}
});

test("guard cleanup survives rollback failure and repeated release", async () => {
	const { paths, sessions } = await fixture();
	const db = await openSqlite(":memory:");
	try {
		await saveSession(sessions, "held");
		const release = await sessions.acquireRunGuard("held");
		if (!release) throw new Error("guard not acquired");
		release();
		release();
		db.exec("CREATE TABLE deleted_sessions (session_id TEXT PRIMARY KEY)");
		const failure = new Error("commit failed");
		const exec = db.exec;
		db.exec = (sql) => {
			exec(sql);
			if (sql === "COMMIT") throw failure;
		};
		await expect(
			acquireSessionRunGuard(db, paths.sessionsDir, "held"),
		).rejects.toBe(failure);
		expect(await fs.readdir(activeRunDirectory(paths, "held"))).toEqual([]);
	} finally {
		db.close();
		await sessions.close();
	}
});
