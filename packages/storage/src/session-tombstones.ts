import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getProcessIdentity } from "./process-identity";
import { activeRunDirectory } from "./run-log-paths";
import type { SqliteAdapter } from "./sqlite";

/** Session content tables cleared atomically by session.delete. */
export const SESSION_ROW_TABLES = [
	"session_state",
	"session_approval_steers",
	"session_runs",
	"session_run_checks",
	"session_run_rescans",
	"session_goals",
	"goal_continuations",
] as const;

/** IDs are unique and never recycled. Only the ID survives permanent deletion. */
export function initSessionTombstones(db: SqliteAdapter): void {
	db.exec(
		"CREATE TABLE IF NOT EXISTS deleted_sessions (session_id TEXT PRIMARY KEY)",
	);
	// Index scans can finish after deletion. Skip those rows without aborting
	// backfill of unrelated sessions. Reject writes carrying actual state.
	for (const table of SESSION_ROW_TABLES) {
		const action =
			table === "session_runs" ||
			table === "session_run_checks" ||
			table === "session_run_rescans"
				? "IGNORE"
				: "ABORT, 'Session deleted'";
		db.exec(`CREATE TRIGGER IF NOT EXISTS reject_deleted_${table}
			BEFORE INSERT ON ${table}
			WHEN EXISTS (SELECT 1 FROM deleted_sessions WHERE session_id = NEW.session_id)
			BEGIN SELECT RAISE(${action}); END;`);
	}
}

export function isDeletedSession(
	db: SqliteAdapter,
	sessionId: string,
): boolean {
	return !!db.get("SELECT 1 FROM deleted_sessions WHERE session_id = ?", [
		sessionId,
	]);
}

export class SessionDeletedError extends Error {
	constructor() {
		super("Session deleted");
	}
}

/**
 * The regular log writer starts asynchronously after admission. Protect the
 * interval from admission through the last checkpoint, including any setup waits.
 * Publish under the same SQLite write lock as deletion's live-writer check.
 */
export async function acquireSessionRunGuard(
	db: SqliteAdapter,
	sessionsDir: string,
	sessionId: string,
): Promise<(() => void) | null> {
	const directory = activeRunDirectory({ sessionsDir }, sessionId);
	const marker = path.join(directory, `resume-${crypto.randomUUID()}.json`);
	const identity = await getProcessIdentity(process.pid, {
		canonicalEnvironment: true,
	});
	db.exec("BEGIN IMMEDIATE");
	let published = false;
	try {
		if (isDeletedSession(db, sessionId)) {
			db.exec("ROLLBACK");
			return null;
		}
		mkdirSync(directory, { recursive: true });
		writeFileSync(marker, JSON.stringify({ pid: process.pid, identity }), {
			flag: "wx",
			mode: 0o600,
		});
		published = true;
		db.exec("COMMIT");
		return () => {
			if (!published) return;
			unlinkSync(marker);
			published = false;
		};
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// COMMIT can already have closed the transaction. Preserve the
			// admission failure and still clean up our own marker.
		}
		if (published) {
			try {
				unlinkSync(marker);
			} catch {
				// A leftover live marker conservatively blocks deletion until exit.
				// Preserve the original storage error for the caller.
			}
		}
		throw error;
	}
}
