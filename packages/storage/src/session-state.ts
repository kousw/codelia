import {
	closeSync,
	type Dirent,
	existsSync,
	promises as fs,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
	SessionState,
	SessionStateStore,
	SessionStateSummary,
	StoragePaths,
} from "@codelia/core";
import { stringifyContent } from "@codelia/core";
import {
	appendOriginalMessages,
	readOriginalApprovalContext,
	readOriginalMessage,
	searchOriginalMessages,
} from "./conversation-archive";
import { resolveStoragePaths } from "./paths";
import { validateRunLogId } from "./run-log-paths";
import { initSessionGoals, SessionGoalStore } from "./session-goals";
import {
	normalizeRunStartedAt,
	type SessionRunEntry,
	type SessionRunRecorder,
	scanSessionRunLogs,
} from "./session-run-index";
import {
	acquireSessionRunGuard,
	initSessionTombstones,
	isDeletedSession,
	SESSION_ROW_TABLES,
	SessionDeletedError,
} from "./session-tombstones";
import { openSqlite, type SqliteAdapter } from "./sqlite";

const LEGACY_STATE_DIRNAME = "state";
const MESSAGES_DIRNAME = "messages";
const STATE_DB_FILENAME = "state.db";
const SESSION_WORKSPACE_ROOT_META_KEY = "codelia_workspace_root";
/** storage_meta key set once a store-wide header scan has filled session_runs. */
const RUN_INDEX_BACKFILL_KEY = "session_runs_backfilled_at";

const resolveLegacyStateDir = (paths: StoragePaths): string =>
	path.join(paths.sessionsDir, LEGACY_STATE_DIRNAME);

const resolveMessagesDir = (paths: StoragePaths): string =>
	path.join(paths.sessionsDir, MESSAGES_DIRNAME);

const resolveStateDbPath = (paths: StoragePaths): string =>
	path.join(paths.sessionsDir, STATE_DB_FILENAME);

type SessionMessage = SessionState["messages"][number];

type SessionStateDbRow = {
	session_id: string;
	updated_at: string;
	run_id: string | null;
	invoke_seq: number | null;
	schema_version: number;
	meta_json: string | null;
	archive_version: number;
};

type SessionStateSummaryDbRow = {
	session_id: string;
	updated_at: string;
	run_id: string | null;
	message_count: number | null;
	title: string | null;
	last_user_message: string | null;
	workspace_root: string | null;
	pinned: number;
	archived_at: string | null;
};

type SessionStateSnapshotDbRow = SessionStateSummaryDbRow & {
	meta_json: string | null;
};

export type SessionStateSnapshot = {
	summary: SessionStateSummary;
	meta?: Record<string, unknown>;
};

type SqliteTableInfoRow = {
	name?: string;
};

const extractLastUserMessage = (
	messages: SessionState["messages"],
): string | undefined => {
	for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
		const message = messages[idx] as SessionMessage | undefined;
		if (!message || typeof message !== "object") continue;
		if ("role" in message && message.role === "user" && "content" in message) {
			return stringifyContent(message.content as SessionMessage["content"], {
				mode: "display",
			});
		}
	}
	return undefined;
};

const extractWorkspaceRoot = (
	meta: SessionState["meta"],
): string | undefined => {
	const raw = meta?.[SESSION_WORKSPACE_ROOT_META_KEY];
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length ? trimmed : undefined;
};

const toSummary = (state: SessionState): SessionStateSummary => ({
	session_id: state.session_id,
	updated_at: state.updated_at,
	run_id: state.run_id,
	message_count: Array.isArray(state.messages)
		? state.messages.length
		: undefined,
	last_user_message: Array.isArray(state.messages)
		? extractLastUserMessage(state.messages)
		: undefined,
	workspace_root: extractWorkspaceRoot(state.meta),
});

const fromSummaryRow = (
	row: SessionStateSummaryDbRow,
): SessionStateSummary => ({
	session_id: row.session_id,
	updated_at: row.updated_at,
	run_id: row.run_id ?? undefined,
	message_count: row.message_count ?? undefined,
	...(row.title ? { title: row.title } : {}),
	last_user_message: row.last_user_message ?? undefined,
	workspace_root: row.workspace_root ?? undefined,
	...(row.pinned === 1 ? { pinned: true } : {}),
	...(row.archived_at ? { archived_at: row.archived_at } : {}),
});

const deserializeMessages = (payload: string): SessionState["messages"] => {
	if (!payload.trim()) return [];
	const messages: SessionState["messages"] = [];
	const lines = payload.split(/\r?\n/);
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line) continue;
		const parsed = JSON.parse(line) as SessionMessage;
		if (!parsed || typeof parsed !== "object") {
			throw new Error("Invalid session message entry");
		}
		messages.push(parsed);
	}
	return messages;
};

type SessionStateStoreOptions = {
	paths?: StoragePaths;
	onError?: (
		error: unknown,
		context: { action: string; detail?: string },
	) => void;
};

export class SessionStateStoreImpl
	implements SessionStateStore, SessionRunRecorder
{
	/** Root that `session_runs.rel_path` values are relative to. */
	readonly sessionsDir: string;
	readonly goals = new SessionGoalStore(() => this.requireDb("goals"));
	private readonly legacyStateDir: string;
	private readonly messagesDir: string;
	private readonly contextsDir: string;
	private readonly stateDbPath: string;
	private readonly ensureDirs: Promise<void>;
	private db: Promise<SqliteAdapter> | null;
	private schemaInit: Promise<void> | null;
	private readonly onError?: SessionStateStoreOptions["onError"];
	private lastDbUnavailableError: unknown;
	private runIndexBackfill: Promise<void> | null = null;
	private closing: Promise<void> | null = null;

	constructor(options: SessionStateStoreOptions = {}) {
		const paths = options.paths ?? resolveStoragePaths();
		this.sessionsDir = paths.sessionsDir;
		this.legacyStateDir = resolveLegacyStateDir(paths);
		this.messagesDir = resolveMessagesDir(paths);
		this.contextsDir = path.join(paths.sessionsDir, "contexts");
		this.stateDbPath = resolveStateDbPath(paths);
		this.ensureDirs = Promise.all([
			fs.mkdir(paths.sessionsDir, { recursive: true }),
			fs.mkdir(this.legacyStateDir, { recursive: true }),
			fs.mkdir(this.messagesDir, { recursive: true }),
			fs.mkdir(this.contextsDir, { recursive: true }),
		]).then(() => {});
		this.onError = options.onError;
		this.db = null;
		this.schemaInit = null;
		this.lastDbUnavailableError = null;
	}

	private getOrCreateDb(): Promise<SqliteAdapter> {
		if (!this.db) {
			this.db = this.closing
				? this.closing.then(() => this.openDatabase())
				: this.openDatabase();
		}
		return this.db;
	}

	async close(): Promise<void> {
		if (this.closing) return this.closing;
		const runClose = (async () => {
			const pendingDb = this.db;
			const pendingSchema = this.schemaInit;
			const pendingBackfill = this.runIndexBackfill;
			this.db = null;
			this.schemaInit = null;
			this.runIndexBackfill = null;
			if (!pendingDb) return;
			let adapter: SqliteAdapter;
			try {
				adapter = await pendingDb;
			} catch {
				// If opening the database already failed, there is no open handle to release.
				return;
			}
			// Drain in-flight schema initialization and run-index backfill before closing SQLite.
			await Promise.allSettled(
				[pendingSchema, pendingBackfill].filter(
					(task): task is Promise<void> => task !== null,
				),
			);
			adapter.close();
		})().finally(() => {
			if (this.closing === runClose) {
				this.closing = null;
			}
		});
		this.closing = runClose;
		return runClose;
	}

	private resolveLegacyPath(sessionId: string): string {
		return path.join(this.legacyStateDir, `${sessionId}.json`);
	}

	private resolveMessagePath(sessionId: string): string {
		return path.join(this.messagesDir, `${validateRunLogId(sessionId)}.jsonl`);
	}

	private contextPath(sessionId: string): string {
		return path.join(this.contextsDir, `${validateRunLogId(sessionId)}.json`);
	}

	/** Per-session files: original archive, active checkpoint and legacy snapshot. */
	sessionFilePaths(sessionId: string): string[] {
		return [
			this.resolveMessagePath(sessionId),
			this.contextPath(sessionId),
			this.resolveLegacyPath(validateRunLogId(sessionId)),
		];
	}

	private writeContext(
		sessionId: string,
		messages: SessionState["messages"],
	): void {
		const target = this.contextPath(sessionId);
		const temporary = `${target}.${crypto.randomUUID()}.tmp`;
		const archiveBytes = lstatSync(this.resolveMessagePath(sessionId)).size;
		try {
			const fd = openSync(temporary, "wx", 0o600);
			try {
				writeFileSync(
					fd,
					JSON.stringify({ version: 1, archive_bytes: archiveBytes, messages }),
				);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			renameSync(temporary, target);
		} finally {
			if (existsSync(temporary)) unlinkSync(temporary);
		}
	}

	private ensureArchive(sessionId: string, db: SqliteAdapter): boolean {
		// Called inside BEGIN IMMEDIATE by append, checkpoint and legacy import.
		// Check before even creating files: rolling SQLite back cannot undo I/O.
		if (isDeletedSession(db, sessionId)) throw new SessionDeletedError();
		const row = db.get<{ archive_version: number }>(
			"SELECT archive_version FROM session_state WHERE session_id = ?",
			[sessionId],
		);
		if (row?.archive_version === 1) {
			if (!lstatSync(this.resolveMessagePath(sessionId)).isFile())
				throw new Error("Invalid original conversation archive");
			return false;
		}
		const file = this.resolveMessagePath(sessionId);
		let messages: SessionState["messages"] = [];
		if (existsSync(file)) {
			if (!lstatSync(file).isFile())
				throw new Error("Invalid legacy conversation file");
			messages = deserializeMessages(readFileSync(file, "utf8"));
		} else appendOriginalMessages(file, []);
		this.writeContext(sessionId, messages);
		db.run(
			`INSERT INTO session_state (session_id, updated_at, schema_version, archive_version) VALUES (?, ?, 1, 1)
			ON CONFLICT(session_id) DO UPDATE SET archive_version = 1`,
			[sessionId, new Date().toISOString()],
		);
		return messages.length === 0;
	}

	private async openDatabase(): Promise<SqliteAdapter> {
		await this.ensureDirs;
		return openSqlite(this.stateDbPath);
	}

	private initDatabaseSchema(db: SqliteAdapter): void {
		db.exec("PRAGMA busy_timeout = 5000;");
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("BEGIN IMMEDIATE");
		try {
			db.exec(`
				CREATE TABLE IF NOT EXISTS session_state (
					session_id TEXT PRIMARY KEY,
					updated_at TEXT NOT NULL,
					run_id TEXT,
					invoke_seq INTEGER,
					schema_version INTEGER NOT NULL,
					meta_json TEXT,
					message_count INTEGER,
					last_user_message TEXT,
					workspace_root TEXT
				);
			`);
			const columns = db.all<SqliteTableInfoRow>(
				"PRAGMA table_info(session_state)",
			);
			const columnNames = new Set(
				columns
					.map((column) => column.name)
					.filter((name): name is string => typeof name === "string"),
			);
			if (!columnNames.has("workspace_root")) {
				db.exec("ALTER TABLE session_state ADD COLUMN workspace_root TEXT;");
			}
			if (!columnNames.has("pinned"))
				db.exec(
					"ALTER TABLE session_state ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;",
				);
			if (!columnNames.has("title"))
				db.exec("ALTER TABLE session_state ADD COLUMN title TEXT;");
			if (!columnNames.has("archived_at"))
				db.exec("ALTER TABLE session_state ADD COLUMN archived_at TEXT;");
			if (!columnNames.has("archive_version"))
				db.exec(
					"ALTER TABLE session_state ADD COLUMN archive_version INTEGER NOT NULL DEFAULT 0;",
				);
			db.exec(`
				CREATE INDEX IF NOT EXISTS idx_session_state_updated_at
				ON session_state(updated_at DESC);
				CREATE TABLE IF NOT EXISTS session_approval_steers (
					session_id TEXT NOT NULL,
					run_id TEXT NOT NULL,
					steer_id TEXT NOT NULL,
					PRIMARY KEY (session_id, run_id, steer_id)
				);
			`);
			// One row per run log; written when the run header is appended.
			db.exec(`
				CREATE TABLE IF NOT EXISTS session_runs (
					rel_path TEXT PRIMARY KEY,
					session_id TEXT NOT NULL,
					run_id TEXT NOT NULL,
					started_at TEXT NOT NULL
				);
			`);
			db.exec(`
				CREATE INDEX IF NOT EXISTS idx_session_runs_session
				ON session_runs(session_id, started_at DESC);
			`);
			// Latest run_id already rescanned without finding its log.
			db.exec(`
				CREATE TABLE IF NOT EXISTS session_run_checks (
					session_id TEXT PRIMARY KEY,
					run_id TEXT NOT NULL,
					checked_at TEXT NOT NULL
				);
			`);
			// Sessions whose previous latest run was written without an index row
			// (a pre-index runtime); the next listSessionRuns rescans them.
			db.exec(`
				CREATE TABLE IF NOT EXISTS session_run_rescans (
					session_id TEXT PRIMARY KEY,
					flagged_at TEXT NOT NULL
				);
			`);
			db.exec(`
				CREATE TABLE IF NOT EXISTS storage_meta (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL
				);
			`);
			initSessionGoals(db);
			initSessionTombstones(db);
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	}

	private async tryGetDb(
		action: string,
		detail?: string,
	): Promise<SqliteAdapter | null> {
		try {
			const db = await this.getOrCreateDb();
			if (!this.schemaInit) {
				this.schemaInit = Promise.resolve().then(() => {
					this.initDatabaseSchema(db);
				});
			}
			await this.schemaInit;
			this.lastDbUnavailableError = null;
			return db;
		} catch (error) {
			this.db = null;
			this.schemaInit = null;
			this.lastDbUnavailableError = error;
			this.onError?.(error, { action: `${action}.db_unavailable`, detail });
			return null;
		}
	}

	private async requireDb(
		action: string,
		detail?: string,
	): Promise<SqliteAdapter> {
		const db = await this.tryGetDb(action, detail);
		if (!db) {
			const reason = this.lastDbUnavailableError
				? `: ${String(this.lastDbUnavailableError)}`
				: "";
			throw new Error(`Session index database unavailable${reason}`);
		}
		return db;
	}

	private async loadLegacy(sessionId: string): Promise<SessionState | null> {
		try {
			const legacyPath = this.resolveLegacyPath(sessionId);
			const stat = await fs.lstat(legacyPath);
			if (!stat.isFile() || stat.isSymbolicLink()) {
				throw new Error("Legacy session state must be a regular file");
			}
			const file = await fs.readFile(legacyPath, "utf8");
			const parsed = JSON.parse(file) as Record<string, unknown>;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
				return null;
			if (
				typeof parsed.session_id !== "string" ||
				!parsed.session_id.trim() ||
				typeof parsed.updated_at !== "string" ||
				!parsed.updated_at.trim()
			) {
				return null;
			}
			const messages = Array.isArray(parsed.messages)
				? (parsed.messages as SessionState["messages"])
				: [];
			return {
				schema_version: 1,
				session_id: parsed.session_id,
				updated_at: parsed.updated_at,
				run_id: typeof parsed.run_id === "string" ? parsed.run_id : undefined,
				invoke_seq:
					typeof parsed.invoke_seq === "number" ? parsed.invoke_seq : undefined,
				messages,
				meta:
					parsed.meta &&
					typeof parsed.meta === "object" &&
					!Array.isArray(parsed.meta)
						? (parsed.meta as Record<string, unknown>)
						: undefined,
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return null;
			}
			this.onError?.(error, { action: "legacy.load", detail: sessionId });
			throw error;
		}
	}

	private async loadFromIndex(
		sessionId: string,
		db: SqliteAdapter,
	): Promise<SessionState | null> {
		let row: SessionStateDbRow | undefined;
		try {
			row = db.get<SessionStateDbRow>(
				`SELECT session_id, updated_at, run_id, invoke_seq, schema_version, meta_json, archive_version
				 FROM session_state
				 WHERE session_id = ?`,
				[sessionId],
			);
		} catch (error) {
			this.onError?.(error, { action: "index.load", detail: sessionId });
			throw error;
		}
		if (!row) return null;

		let messages: SessionState["messages"];
		try {
			if (row.archive_version === 1) {
				const checkpoint = JSON.parse(
					await fs.readFile(this.contextPath(sessionId), "utf8"),
				);
				if (checkpoint.version !== 1 || !Array.isArray(checkpoint.messages))
					throw new Error("Invalid active conversation checkpoint");
				messages = checkpoint.messages;
			} else
				messages = deserializeMessages(
					await fs.readFile(this.resolveMessagePath(sessionId), "utf8"),
				);
		} catch (error) {
			// Deletion can commit and remove the checkpoint between the row
			// lookup and readFile. A missing live checkpoint is still an error.
			const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
			if (missing && isDeletedSession(db, sessionId)) return null;
			if (missing && row.archive_version !== 1) {
				messages = [];
			} else {
				this.onError?.(error, { action: "messages.load", detail: sessionId });
				throw error;
			}
		}

		const meta = this.parseMetaJson(row.meta_json, sessionId);

		return {
			schema_version: 1,
			session_id: row.session_id,
			updated_at: row.updated_at,
			run_id: row.run_id ?? undefined,
			invoke_seq: row.invoke_seq ?? undefined,
			messages,
			meta,
		};
	}

	private parseMetaJson(
		metaJson: string | null,
		sessionId: string,
	): Record<string, unknown> | undefined {
		if (!metaJson) return undefined;
		try {
			const parsed = JSON.parse(metaJson) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch (error) {
			this.onError?.(error, {
				action: "index.meta.parse",
				detail: sessionId,
			});
		}
		return undefined;
	}

	private async saveToIndex(
		state: SessionState,
		db: SqliteAdapter,
	): Promise<void> {
		await this.withRetentionGuard(state.session_id, () => {
			const seed = this.ensureArchive(state.session_id, db);
			if (seed)
				appendOriginalMessages(
					this.resolveMessagePath(state.session_id),
					state.messages,
				);
			this.writeContext(state.session_id, state.messages);
			const summary = toSummary(state);
			db.run(
				`INSERT INTO session_state (
				session_id,
				updated_at,
				run_id,
				invoke_seq,
				schema_version,
				meta_json,
				message_count,
				last_user_message,
				workspace_root
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(session_id) DO UPDATE SET
				updated_at = excluded.updated_at,
				run_id = excluded.run_id,
				invoke_seq = excluded.invoke_seq,
				schema_version = excluded.schema_version,
				meta_json = excluded.meta_json,
				message_count = excluded.message_count,
				last_user_message = excluded.last_user_message,
				workspace_root = excluded.workspace_root`,
				[
					state.session_id,
					state.updated_at,
					state.run_id ?? null,
					state.invoke_seq ?? null,
					state.schema_version ?? 1,
					state.meta ? JSON.stringify(state.meta) : null,
					summary.message_count ?? null,
					summary.last_user_message ?? null,
					summary.workspace_root ?? null,
				],
			);
		});
	}

	async appendMessages(
		sessionId: string,
		messages: SessionState["messages"],
		origins?: Parameters<typeof appendOriginalMessages>[2],
	): Promise<void> {
		const db = await this.requireDb("archive.append", sessionId);
		// A state/<id>.json-only session must migrate its available originals and
		// metadata before an append can establish a new archive-version row.
		if (!(await this.getSummary(sessionId))) await this.load(sessionId);
		await this.withRetentionGuard(sessionId, () => {
			this.ensureArchive(sessionId, db);
			appendOriginalMessages(
				this.resolveMessagePath(sessionId),
				messages,
				origins,
			);
		});
	}

	async searchMessages(
		sessionId: string,
		options: Parameters<typeof searchOriginalMessages>[1],
	) {
		if (!(await this.getSummary(sessionId))) await this.load(sessionId);
		if (await this.isDeleted(sessionId))
			return { matches: [], next_cursor: undefined };
		return searchOriginalMessages(this.resolveMessagePath(sessionId), options);
	}

	async readMessage(
		sessionId: string,
		options: Parameters<typeof readOriginalMessage>[1],
	) {
		if (!(await this.getSummary(sessionId))) await this.load(sessionId);
		if (await this.isDeleted(sessionId)) return null;
		return readOriginalMessage(this.resolveMessagePath(sessionId), options);
	}

	async readApprovalContext(
		sessionId: string,
		references: Parameters<typeof readOriginalApprovalContext>[1],
	) {
		if (!(await this.getSummary(sessionId))) return null;
		const db = await this.requireDb("archive.approval", sessionId);
		return readOriginalApprovalContext(
			this.resolveMessagePath(sessionId),
			references,
			(runId, steerId) =>
				!!db.get<{ applied: number }>(
					"SELECT 1 AS applied FROM session_approval_steers WHERE session_id = ? AND run_id = ? AND steer_id = ?",
					[sessionId, runId, steerId],
				),
		);
	}

	async confirmApprovalSteer(
		sessionId: string,
		runId: string,
		steerId: string,
	) {
		const db = await this.requireDb("archive.steer", sessionId);
		db.run(
			"INSERT OR IGNORE INTO session_approval_steers (session_id, run_id, steer_id) VALUES (?, ?, ?)",
			[sessionId, runId, steerId],
		);
	}

	async isDeleted(sessionId: string): Promise<boolean> {
		return isDeletedSession(
			await this.requireDb("deleted", sessionId),
			sessionId,
		);
	}

	async acquireRunGuard(sessionId: string): Promise<(() => void) | null> {
		return acquireSessionRunGuard(
			await this.requireDb("resume", sessionId),
			this.sessionsDir,
			sessionId,
		);
	}

	async load(sessionId: string): Promise<SessionState | null> {
		const db = await this.requireDb("load", sessionId);
		try {
			const indexed = await this.loadFromIndex(sessionId, db);
			if (isDeletedSession(db, sessionId)) return null;
			if (indexed) return indexed;
		} catch (error) {
			this.onError?.(error, { action: "load.index", detail: sessionId });
			throw error;
		}

		const legacy = await this.loadLegacy(sessionId);
		if (!legacy || legacy.session_id !== sessionId) return null;

		if (db) {
			try {
				await this.saveToIndex(legacy, db);
			} catch (error) {
				if (error instanceof SessionDeletedError) return null;
				this.onError?.(error, {
					action: "load.migrate_legacy",
					detail: sessionId,
				});
				throw error;
			}
		}
		return legacy;
	}

	async save(state: SessionState): Promise<void> {
		await this.ensureDirs;
		const db = await this.requireDb("save", state.session_id);

		try {
			await this.saveToIndex(state, db);
		} catch (error) {
			this.onError?.(error, { action: "save.index", detail: state.session_id });
			throw error;
		}
	}

	// A late title must not reorder sessions, replace a newer title, or resurrect a deleted row.
	async replaceTitle(
		sessionId: string,
		expected: string | null,
		title: string,
	): Promise<boolean> {
		const db = await this.requireDb("replaceTitle", sessionId);
		return !!db.get<{ session_id: string }>(
			`UPDATE session_state SET title = ? WHERE session_id = ? AND title IS ?
			 AND NOT EXISTS (SELECT 1 FROM deleted_sessions WHERE session_id = ?)
			 RETURNING session_id`,
			[title, sessionId, expected, sessionId],
		);
	}

	async getSummary(sessionId: string): Promise<SessionStateSummary | null> {
		const db = await this.requireDb("summary", sessionId);
		const row = db.get<SessionStateSummaryDbRow>(
			"SELECT session_id, updated_at, run_id, message_count, title, last_user_message, workspace_root, pinned, archived_at FROM session_state WHERE session_id = ?",
			[sessionId],
		);
		return row ? fromSummaryRow(row) : null;
	}

	/**
	 * Read-only session summary + metadata without loading the message archive
	 * or migrating legacy files. Respects deletion tombstones.
	 */
	async getSnapshot(sessionId: string): Promise<SessionStateSnapshot | null> {
		const db = await this.requireDb("snapshot", sessionId);
		const row = db.get<SessionStateSnapshotDbRow>(
			`SELECT s.session_id, s.updated_at, s.run_id, s.message_count, s.title, s.last_user_message, s.workspace_root, s.pinned, s.archived_at, s.meta_json
			FROM session_state s
			WHERE s.session_id = ?
				AND NOT EXISTS (SELECT 1 FROM deleted_sessions t WHERE t.session_id = s.session_id)`,
			[sessionId],
		);
		if (row) {
			return {
				summary: fromSummaryRow(row),
				meta: this.parseMetaJson(row.meta_json, sessionId),
			};
		}
		if (isDeletedSession(db, sessionId)) return null;
		let safeId: string;
		try {
			safeId = validateRunLogId(sessionId);
		} catch {
			// Invalid IDs cannot match any legacy state file; refuse path traversal.
			return null;
		}
		const legacy = await this.loadLegacy(safeId);
		// Re-check tombstone after async legacy read in case deletion committed mid-read.
		if (isDeletedSession(db, sessionId)) return null;
		if (!legacy || legacy.session_id !== sessionId) return null;
		return {
			summary: toSummary(legacy),
			meta: legacy.meta,
		};
	}

	/** Serializes pin changes with the final, synchronous unlink decision. */
	async withRetentionGuard<T>(
		sessionId: string,
		action: (summary: SessionStateSummary | null) => T,
	): Promise<T> {
		const db = await this.requireDb("retention", sessionId);
		db.exec("BEGIN IMMEDIATE");
		try {
			const row = db.get<SessionStateSummaryDbRow>(
				"SELECT session_id, updated_at, run_id, message_count, title, last_user_message, workspace_root, pinned, archived_at FROM session_state WHERE session_id = ?",
				[sessionId],
			);
			const result = action(row ? fromSummaryRow(row) : null);
			db.exec("COMMIT");
			return result;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	}

	async updateMetadata(
		sessionId: string,
		patch: { pinned?: boolean; archived?: boolean },
	): Promise<SessionStateSummary> {
		if (!(await this.getSummary(sessionId))) await this.load(sessionId);
		const db = await this.requireDb("updateMetadata", sessionId);
		return this.withRetentionGuard(sessionId, (summary) => {
			if (!summary) throw new Error("Session not found");
			if (patch.pinned !== undefined)
				db.run("UPDATE session_state SET pinned = ? WHERE session_id = ?", [
					patch.pinned ? 1 : 0,
					sessionId,
				]);
			const archivedAt =
				patch.archived === undefined
					? summary.archived_at
					: patch.archived
						? (summary.archived_at ?? new Date().toISOString())
						: undefined;
			if (patch.archived !== undefined)
				db.run(
					"UPDATE session_state SET archived_at = ? WHERE session_id = ?",
					[archivedAt ?? null, sessionId],
				);
			return {
				...summary,
				pinned: patch.pinned ?? summary.pinned,
				archived_at: archivedAt,
			};
		});
	}

	/** Indexed session metadata without reading its messages; null when not indexed. */
	async getMeta(sessionId: string): Promise<Record<string, unknown> | null> {
		const db = await this.requireDb("meta", sessionId);
		const row = db.get<{ meta_json: string | null }>(
			"SELECT meta_json FROM session_state WHERE session_id = ?",
			[sessionId],
		);
		if (!row) return null;
		try {
			const meta = row.meta_json ? JSON.parse(row.meta_json) : {};
			return meta && typeof meta === "object" ? meta : {};
		} catch (error) {
			this.onError?.(error, { action: "index.meta.parse", detail: sessionId });
			return {};
		}
	}

	/** Delegated (subagent) sessions whose lineage names `ownerSessionId`. */
	async listDelegatedSessionIds(ownerSessionId: string): Promise<string[]> {
		const db = await this.requireDb("delegated.list", ownerSessionId);
		const rows = db.all<{ session_id: string; meta_json: string | null }>(
			`SELECT session_id, meta_json FROM session_state
			WHERE meta_json LIKE '%codelia_subagent%'
			ORDER BY updated_at DESC, session_id`,
		);
		const ids: string[] = [];
		for (const row of rows) {
			if (row.session_id === ownerSessionId || !row.meta_json) continue;
			try {
				const lineage = (
					JSON.parse(row.meta_json) as {
						codelia_subagent?: { owner_session_id?: unknown };
					}
				)?.codelia_subagent;
				if (lineage?.owner_session_id === ownerSessionId)
					ids.push(row.session_id);
			} catch (error) {
				this.onError?.(error, {
					action: "delegated.meta.parse",
					detail: row.session_id,
				});
			}
		}
		return ids;
	}

	/**
	 * Retires IDs and removes all content rows in one transaction, then
	 * returns their indexed run-log paths. `guard` runs inside the transaction
	 * before anything is removed; throwing from it rolls back and removes nothing.
	 */
	async deleteSessionRows(
		sessionIds: readonly string[],
		guard: () => void,
	): Promise<string[]> {
		const db = await this.requireDb("delete", sessionIds[0]);
		db.exec("BEGIN IMMEDIATE");
		try {
			guard();
			const relPaths: string[] = [];
			for (const sessionId of sessionIds) {
				for (const row of db.all<{ rel_path: string }>(
					"SELECT rel_path FROM session_runs WHERE session_id = ?",
					[sessionId],
				))
					relPaths.push(row.rel_path);
				db.run(
					"INSERT OR IGNORE INTO deleted_sessions (session_id) VALUES (?)",
					[sessionId],
				);
				for (const table of SESSION_ROW_TABLES)
					db.run(`DELETE FROM ${table} WHERE session_id = ?`, [sessionId]);
			}
			db.exec("COMMIT");
			return relPaths;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	}

	/** Records a run log; idempotent, safe across concurrent runtimes. */
	async recordSessionRun(entry: SessionRunEntry): Promise<void> {
		const db = await this.requireDb("runs.record", entry.session_id);
		db.exec("BEGIN IMMEDIATE");
		try {
			if (isDeletedSession(db, entry.session_id))
				throw new SessionDeletedError();
			// The session's latest run so far must be indexed (or already
			// checked). If a pre-index runtime wrote it, this new row would hide
			// it from the latest-run check, so flag the session for one rescan.
			const previous = db.get<{ run_id: string | null }>(
				"SELECT run_id FROM session_state WHERE session_id = ?",
				[entry.session_id],
			)?.run_id;
			if (
				previous &&
				previous !== entry.run_id &&
				!this.isRunKnown(db, entry.session_id, previous)
			)
				db.run(
					`INSERT INTO session_run_rescans (session_id, flagged_at) VALUES (?, ?)
					ON CONFLICT(session_id) DO UPDATE SET flagged_at = excluded.flagged_at`,
					[entry.session_id, new Date().toISOString()],
				);
			db.run(
				`INSERT INTO session_runs (rel_path, session_id, run_id, started_at)
				VALUES (?, ?, ?, ?)
				ON CONFLICT(rel_path) DO NOTHING`,
				[
					entry.rel_path,
					entry.session_id,
					entry.run_id,
					normalizeRunStartedAt(entry.started_at),
				],
			);
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	}

	/** True when run_id is indexed for the session or was already rescanned. */
	private isRunKnown(
		db: SqliteAdapter,
		sessionId: string,
		runId: string,
	): boolean {
		return Boolean(
			db.get(
				"SELECT 1 AS ok FROM session_runs WHERE session_id = ? AND run_id = ? LIMIT 1",
				[sessionId, runId],
			) ??
				db.get(
					"SELECT 1 AS ok FROM session_run_checks WHERE session_id = ? AND run_id = ?",
					[sessionId, runId],
				),
		);
	}

	/**
	 * The index answers for a session once a store-wide backfill finished and
	 * the session's latest run_id is either indexed or was already rescanned.
	 * The run_id check catches logs written by runtimes that predate the index.
	 */
	private isSessionRunIndexComplete(
		db: SqliteAdapter,
		sessionId: string,
	): boolean {
		if (
			!db.get("SELECT 1 AS ok FROM storage_meta WHERE key = ?", [
				RUN_INDEX_BACKFILL_KEY,
			])
		)
			return false;
		if (
			db.get("SELECT 1 AS ok FROM session_run_rescans WHERE session_id = ?", [
				sessionId,
			])
		)
			return false;
		const latest = db.get<{ run_id: string | null }>(
			"SELECT run_id FROM session_state WHERE session_id = ?",
			[sessionId],
		)?.run_id;
		return !latest || this.isRunKnown(db, sessionId, latest);
	}

	/** One store-wide header scan per process at a time; rows are idempotent. */
	private backfillSessionRuns(db: SqliteAdapter): Promise<void> {
		if (!this.runIndexBackfill) {
			this.runIndexBackfill = (async () => {
				// Flags raised before the scan started are satisfied by it.
				const scanStartedAt = new Date().toISOString();
				const entries = await scanSessionRunLogs(this.sessionsDir);
				db.exec("BEGIN IMMEDIATE");
				try {
					for (const entry of entries)
						db.run(
							`INSERT INTO session_runs (rel_path, session_id, run_id, started_at)
							VALUES (?, ?, ?, ?)
							ON CONFLICT(rel_path) DO NOTHING`,
							[
								entry.rel_path,
								entry.session_id,
								entry.run_id,
								entry.started_at,
							],
						);
					db.run(
						`INSERT INTO storage_meta (key, value) VALUES (?, ?)
						ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
						[RUN_INDEX_BACKFILL_KEY, new Date().toISOString()],
					);
					db.run("DELETE FROM session_run_rescans WHERE flagged_at <= ?", [
						scanStartedAt,
					]);
					db.exec("COMMIT");
				} catch (error) {
					db.exec("ROLLBACK");
					throw error;
				}
			})().finally(() => {
				this.runIndexBackfill = null;
			});
		}
		return this.runIndexBackfill;
	}

	/**
	 * Returns the session's run logs, newest first. Falls back to one
	 * store-wide header scan (which indexes every session) only while the
	 * index cannot answer for this session.
	 */
	async listSessionRuns(sessionId: string): Promise<SessionRunEntry[]> {
		const db = await this.requireDb("runs.list", sessionId);
		if (!this.isSessionRunIndexComplete(db, sessionId)) {
			const latest = db.get<{ run_id: string | null }>(
				"SELECT run_id FROM session_state WHERE session_id = ?",
				[sessionId],
			)?.run_id;
			await this.backfillSessionRuns(db);
			if (latest)
				db.run(
					`INSERT INTO session_run_checks (session_id, run_id, checked_at)
					VALUES (?, ?, ?)
					ON CONFLICT(session_id) DO UPDATE SET
						run_id = excluded.run_id,
						checked_at = excluded.checked_at`,
					[sessionId, latest, new Date().toISOString()],
				);
		}
		return db.all<SessionRunEntry>(
			`SELECT session_id, run_id, rel_path, started_at
			FROM session_runs
			WHERE session_id = ?
			ORDER BY started_at DESC, rel_path DESC`,
			[sessionId],
		);
	}

	/**
	 * Read-only query against already-indexed `session_runs` rows. Never scans
	 * run logs on disk or writes backfill metadata to SQLite.
	 */
	async listIndexedSessionRuns(sessionId: string): Promise<SessionRunEntry[]> {
		const db = await this.requireDb("runs.list.readonly", sessionId);
		return db.all<SessionRunEntry>(
			`SELECT session_id, run_id, rel_path, started_at
			FROM session_runs
			WHERE session_id = ?
			ORDER BY started_at DESC, rel_path DESC`,
			[sessionId],
		);
	}

	private async listLegacySummaries(): Promise<SessionStateSummary[]> {
		let entries: Dirent[];
		try {
			entries = (await fs.readdir(this.legacyStateDir, {
				withFileTypes: true,
				encoding: "utf8",
			})) as Dirent[];
		} catch (error) {
			this.onError?.(error, { action: "legacy.list" });
			throw error;
		}
		const summaries: SessionStateSummary[] = [];
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			if (!entry.name.endsWith(".json")) continue;
			const filePath = path.join(this.legacyStateDir, entry.name);
			try {
				const contents = await fs.readFile(filePath, "utf8");
				const parsed = JSON.parse(contents) as SessionState;
				if (!parsed || typeof parsed !== "object") continue;
				if (!parsed.session_id || !parsed.updated_at) continue;
				summaries.push(
					toSummary({
						...parsed,
						schema_version:
							typeof parsed.schema_version === "number"
								? parsed.schema_version
								: 1,
						messages: Array.isArray(parsed.messages) ? parsed.messages : [],
					}),
				);
			} catch (error) {
				this.onError?.(error, { action: "legacy.parse", detail: filePath });
			}
		}
		return summaries;
	}

	async list(): Promise<SessionStateSummary[]> {
		await this.ensureDirs;
		const summaries = new Map<string, SessionStateSummary>();

		const db = await this.requireDb("list");
		try {
			const rows = db.all<SessionStateSummaryDbRow>(
				`SELECT session_id, updated_at, run_id, message_count, title, last_user_message, workspace_root, pinned, archived_at
				 FROM session_state
				 ORDER BY updated_at DESC`,
			);
			for (const row of rows) {
				summaries.set(row.session_id, fromSummaryRow(row));
			}
		} catch (error) {
			this.onError?.(error, { action: "list.index" });
			throw error;
		}

		const legacy = await this.listLegacySummaries();
		for (const item of legacy) {
			if (
				!summaries.has(item.session_id) &&
				!isDeletedSession(db, item.session_id)
			) {
				summaries.set(item.session_id, item);
			}
		}

		return [...summaries.values()];
	}
}
