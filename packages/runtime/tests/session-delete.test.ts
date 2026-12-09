import { afterEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	deleteStoredSessions,
	planStoredSessionDelete,
	resolveStoragePaths,
	SessionDeleteRefusedError,
	SessionStateStoreImpl,
	SessionStoreWriterImpl,
	type TaskRecord,
	TaskRegistryStore,
} from "@codelia/storage";
import { ClientConnection } from "../src/rpc/connection";
import { createHistoryHandlers } from "../src/rpc/history";
import {
	createSessionDeleteHandler,
	type SessionDataDeleter,
} from "../src/rpc/session-delete";
import { withRpcConnection } from "../src/rpc/transport";
import { TaskManager } from "../src/tasks";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await fs.rm(root, { recursive: true, force: true });
});

async function capture(action: () => Promise<void>) {
	const replies: ReturnType<typeof JSON.parse>[] = [];
	const connection = new ClientConnection({
		write: (line, done) => {
			replies.push(JSON.parse(line));
			done();
			return true;
		},
	});
	await withRpcConnection(connection, action);
	return replies;
}

async function fixture() {
	const root = await fs.mkdtemp(
		path.join(os.tmpdir(), "codelia-session-delete-rpc-"),
	);
	roots.push(root);
	const paths = resolveStoragePaths({ rootOverride: root });
	const sessions = new SessionStateStoreImpl({ paths });
	const registry = new TaskRegistryStore(path.join(root, "tasks"));
	const tasks = new TaskManager({ registry, runtimeId: "this-runtime" });
	let deletes = 0;
	const deleter: SessionDataDeleter = {
		isRefusal: (error): error is SessionDeleteRefusedError =>
			error instanceof SessionDeleteRefusedError,
		plan: (sessionId) => planStoredSessionDelete(sessions, sessionId),
		delete: (sessionIds) => {
			deletes++;
			return deleteStoredSessions({ paths, sessions, sessionIds });
		},
	};
	const bound = { sessionId: null as string | null, running: false };
	let cleared = 0;
	const handler = createSessionDeleteHandler({
		deleter,
		tasks,
		serialize: (action) => action(),
		boundSession: () => ({ ...bound }),
		clearBoundSession: () => {
			cleared++;
			bound.sessionId = null;
		},
		log: () => {},
	});
	return {
		paths,
		sessions,
		registry,
		handler,
		bound,
		deletes: () => deletes,
		cleared: () => cleared,
	};
}

async function saveSession(
	sessions: SessionStateStoreImpl,
	sessionId: string,
	ownerSessionId?: string,
) {
	await sessions.save({
		schema_version: 1,
		session_id: sessionId,
		updated_at: new Date().toISOString(),
		messages: [{ role: "user", content: sessionId }],
		...(ownerSessionId
			? { meta: { codelia_subagent: { owner_session_id: ownerSessionId } } }
			: {}),
	});
}

const subagentTask = (
	taskId: string,
	state: TaskRecord["state"],
	childSessionId: string,
): TaskRecord => ({
	version: 1,
	task_id: taskId,
	kind: "subagent",
	workspace_mode: "live_workspace",
	state,
	// Another live runtime owns it, so the record is observed as-is.
	owner_runtime_id: "other-runtime",
	owner_pid: process.pid,
	parent_session_id: "parent",
	child_session_id: childSessionId,
	messages: [
		{
			message_id: "m",
			sender: "parent",
			recipient: taskId,
			created_at: new Date().toISOString(),
			content: "private mailbox text",
		},
	],
	created_at: new Date().toISOString(),
	updated_at: new Date().toISOString(),
});

test("refuses without confirmation, for invalid or unknown ids, and while running", async () => {
	const { sessions, handler, bound, deletes } = await fixture();
	await saveSession(sessions, "parent");
	await saveSession(sessions, "child", "parent");
	bound.sessionId = "parent";
	bound.running = true;
	const replies = await capture(async () => {
		await handler("missing-confirm", { session_id: "parent" });
		await handler("false-confirm", { session_id: "parent", confirmed: false });
		await handler("invalid", { session_id: "../parent", confirmed: true });
		await handler("unknown", { session_id: "missing", confirmed: true });
		await handler("delegated", { session_id: "child", confirmed: true });
		await handler("running", { session_id: "parent", confirmed: true });
	});
	expect(replies.map((reply) => reply.error?.data?.reason)).toEqual([
		"confirmation_required",
		"confirmation_required",
		"invalid_session_id",
		"session_not_found",
		"delegated_session",
		"session_running",
	]);
	expect(replies[3].error.code).toBe(-32004);
	expect(replies[5].error.code).toBe(-32001);
	expect(deletes()).toBe(0);
	expect((await sessions.list()).map((s) => s.session_id).sort()).toEqual([
		"child",
		"parent",
	]);
	await sessions.close();
});

test("an active subagent task keeps the session in use", async () => {
	const { sessions, registry, handler, deletes } = await fixture();
	await saveSession(sessions, "parent");
	await saveSession(sessions, "child", "parent");
	await registry.upsert(subagentTask("task-live", "running", "child"));
	const [reply] = await capture(() =>
		handler("busy", { session_id: "parent", confirmed: true }),
	);
	expect(reply.error.data).toEqual({
		reason: "session_in_use",
		session_id: "parent",
	});
	expect(deletes()).toBe(0);
	expect(await registry.get("task-live")).not.toBeNull();
	await sessions.close();
});

test("delete removes the session, its children, history and task records and unbinds it", async () => {
	const { paths, sessions, registry, handler, bound, cleared } =
		await fixture();
	await saveSession(sessions, "parent");
	await saveSession(sessions, "child", "parent");
	await saveSession(sessions, "other");
	const startedAt = new Date().toISOString();
	const writer = new SessionStoreWriterImpl({
		paths,
		runId: "run-1",
		startedAt,
		dump: false,
		runIndex: sessions,
	});
	await writer.append({
		type: "header",
		schema_version: 1,
		run_id: "run-1",
		session_id: "parent",
		started_at: startedAt,
	});
	await writer.append({
		type: "agent.event",
		run_id: "run-1",
		ts: startedAt,
		seq: 0,
		event: { type: "final", content: "done" },
	});
	await writer.append({
		type: "run.end",
		run_id: "run-1",
		ts: startedAt,
		outcome: "completed",
	});
	await registry.upsert(subagentTask("task-done", "completed", "child"));
	await registry.upsert({
		...subagentTask("task-other", "completed", "other-child"),
		parent_session_id: "other",
	});
	bound.sessionId = "parent";

	const history = createHistoryHandlers({
		sessionStateStore: sessions,
		log: () => {},
		readRunLogs: true,
	});
	const before = await capture(() =>
		history.handleSessionHistory("before", { session_id: "parent" }),
	);
	expect(before.at(-1).result.runs).toBe(1);

	const [reply] = await capture(() =>
		handler("delete", { session_id: "parent", confirmed: true }),
	);
	expect(reply.result).toEqual({
		deleted_session_ids: ["parent", "child"],
		session_cleared: true,
		failed_file_count: 0,
	});
	expect(cleared()).toBe(1);

	const after = await capture(async () => {
		await history.handleSessionList("list", { scope: "all" });
		await history.handleSessionHistory("history", { session_id: "parent" });
	});
	expect(
		after[0].result.sessions.map((s: { session_id: string }) => s.session_id),
	).toEqual(["other"]);
	expect(after.at(-1).result).toEqual({ runs: 0, events_sent: 0 });
	expect(await fs.lstat(writer.filePath).catch(() => null)).toBeNull();
	expect(await registry.get("task-done")).toBeNull();
	expect(await registry.get("task-other")).not.toBeNull();

	const [again] = await capture(() =>
		handler("again", { session_id: "parent", confirmed: true }),
	);
	expect(again.error.data.reason).toBe("session_not_found");
	await sessions.close();
});
