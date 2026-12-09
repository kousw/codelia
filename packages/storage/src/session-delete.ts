import type { Dirent } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { StoragePaths } from "@codelia/core";
import { readImageFileBounded } from "./image-files";
import {
	hasActiveRunWriter,
	removeReusedProcessMarkers,
} from "./run-log-files";
import { activeRunDirectory, validateRunLogId } from "./run-log-paths";
import type { SessionStateStoreImpl } from "./session-state";

/** Copied-file uploads live under `<sessionsDir>/attachments/<attachment_id>/`. */
export const ATTACHMENTS_DIRNAME = "attachments";
/** Image originals live under `<sessionsDir>/image-artifacts/<workspace-hash>/<artifact_id>/`. */
export const IMAGE_ARTIFACTS_DIRNAME = "image-artifacts";

const RUN_LOG_REL_PATH =
	/^\d{4}\/\d{2}\/\d{2}\/[a-zA-Z0-9][a-zA-Z0-9_-]*\.jsonl$/;
const ATTACHMENT_ID = /^codelia-attachment-[0-9a-f-]{36}$/;
const IMAGE_ARTIFACT_ID = /^codelia-image-[0-9a-f-]{36}$/;
const BATCH_ID = /^[0-9a-f-]{36}$/;
const MAX_METADATA_BYTES = 64 * 1024;

export type SessionDeleteRefusalReason =
	| "session_not_found"
	| "delegated_session"
	| "session_in_use";

/** A typed refusal: nothing was removed. */
export class SessionDeleteRefusedError extends Error {
	constructor(
		readonly reason: SessionDeleteRefusalReason,
		readonly sessionId: string,
		message: string,
	) {
		super(message);
		this.name = "SessionDeleteRefusedError";
	}
}

export type StoredSessionDeletePlan = {
	/** The requested session first, then its delegated child sessions. */
	session_ids: string[];
};

export type StoredSessionDeleteResult = StoredSessionDeletePlan & {
	/** Files that could not be removed after the index rows were deleted. */
	failed_files: number;
};

type DeleteErrorReporter = (error: unknown, detail: string) => void;

/**
 * Resolves the sessions a `session.delete` of `sessionId` removes: the root
 * session and every delegated session whose lineage it owns. Refuses unknown
 * sessions and delegated sessions (they are deleted with their owner).
 */
export async function planStoredSessionDelete(
	sessions: SessionStateStoreImpl,
	sessionId: string,
): Promise<StoredSessionDeletePlan> {
	validateRunLogId(sessionId);
	// Metadata only, so a session with a corrupt archive can still be deleted.
	// A legacy state/<id>.json-only session is migrated into the index first.
	const meta =
		(await sessions.getMeta(sessionId)) ??
		((await sessions.load(sessionId))
			? await sessions.getMeta(sessionId)
			: null);
	if (!meta)
		throw new SessionDeleteRefusedError(
			"session_not_found",
			sessionId,
			"Session not found",
		);
	if (meta.codelia_subagent)
		throw new SessionDeleteRefusedError(
			"delegated_session",
			sessionId,
			"Delegated sessions are deleted with the session that owns them",
		);
	const children = await sessions.listDelegatedSessionIds(sessionId);
	return { session_ids: [sessionId, ...children] };
}

/**
 * Permanently removes everything the local store keeps for the sessions:
 * state.db rows (state, run index, goals, approval steers), original archive,
 * active checkpoint, legacy snapshot, run logs (plain/gzip), diagnostic dumps,
 * compact usage, stale live-writer markers, copied-file attachments and image
 * attachments they own. Workspace files, git worktrees and workspace-scoped
 * generated images are never touched.
 *
 * Refuses with `session_in_use` (removing nothing) while any of the sessions
 * has a live run-log writer in any process sharing this store. Rows are deleted
 * in one transaction first, so a later file failure never leaves a listed but
 * partly deleted session; such failures are counted in `failed_files`.
 */
export async function deleteStoredSessions(options: {
	paths: StoragePaths;
	sessions: SessionStateStoreImpl;
	sessionIds: readonly string[];
	onError?: DeleteErrorReporter;
}): Promise<StoredSessionDeleteResult> {
	const { paths, sessions } = options;
	const sessionIds = [...new Set(options.sessionIds.map(validateRunLogId))];
	if (!sessionIds.length) return { session_ids: [], failed_files: 0 };
	for (const sessionId of sessionIds) {
		// Completes the run index (one-time backfill) so every log is found below.
		await sessions.listSessionRuns(sessionId);
		await removeReusedProcessMarkers(paths, sessionId);
	}
	const relPaths = await sessions.deleteSessionRows(sessionIds, () => {
		for (const sessionId of sessionIds)
			if (hasActiveRunWriter(paths, sessionId))
				throw new SessionDeleteRefusedError(
					"session_in_use",
					sessionId,
					"Session has an active run in another runtime",
				);
	});
	const failures = { count: 0 };
	const report = (error: unknown, detail: string) => {
		failures.count++;
		options.onError?.(error, detail);
	};
	for (const sessionId of sessionIds) {
		for (const file of sessions.sessionFilePaths(sessionId))
			await removeFile(file, report);
		await removeStaleWriterMarkers(paths, sessionId, report);
	}
	for (const relPath of relPaths) {
		if (!RUN_LOG_REL_PATH.test(relPath)) continue;
		const parts = relPath.split("/");
		for (const base of [
			paths.sessionsDir,
			path.join(paths.sessionsDir, "diagnostics"),
		]) {
			await removeFile(path.join(base, ...parts), report);
			await removeFile(`${path.join(base, ...parts)}.gz`, report);
		}
		await removeFile(path.join(paths.root, "usage", ...parts), report);
	}
	const owners = new Set(sessionIds);
	await removeOwnedAttachments(
		path.join(paths.sessionsDir, ATTACHMENTS_DIRNAME),
		owners,
		report,
	);
	await removeOwnedImageAttachments(
		path.join(paths.sessionsDir, IMAGE_ARTIFACTS_DIRNAME),
		owners,
		report,
	);
	return { session_ids: sessionIds, failed_files: failures.count };
}

const isMissing = (error: unknown): boolean => {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
};

async function removeFile(
	file: string,
	report: DeleteErrorReporter,
): Promise<void> {
	try {
		await fs.unlink(file);
	} catch (error) {
		if (!isMissing(error)) report(error, file);
	}
}

async function readDir(
	dir: string,
	report: DeleteErrorReporter,
): Promise<Dirent[]> {
	try {
		return (await fs.readdir(dir, {
			withFileTypes: true,
			encoding: "utf8",
		})) as Dirent[];
	} catch (error) {
		if (!isMissing(error)) report(error, dir);
		return [];
	}
}

async function readMetadata(
	file: string,
): Promise<Record<string, unknown> | null> {
	try {
		const parsed = JSON.parse(
			(await readImageFileBounded(file, MAX_METADATA_BYTES)).toString(),
		);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		// Unreadable or foreign entries carry no provable ownership; leave them.
		return null;
	}
}

/** The caller already proved no live writer; only dead-process markers remain. */
async function removeStaleWriterMarkers(
	paths: StoragePaths,
	sessionId: string,
	report: DeleteErrorReporter,
): Promise<void> {
	const directory = activeRunDirectory(paths, sessionId);
	for (const entry of await readDir(directory, report)) {
		if (!entry.isFile()) continue;
		const file = path.join(directory, entry.name);
		const marker = await readMetadata(file);
		const pid = marker?.pid;
		if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1)
			continue;
		try {
			process.kill(pid, 0);
			continue; // A writer started after the check keeps its marker.
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
		}
		await removeFile(file, report);
	}
	try {
		await fs.rmdir(directory);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (!isMissing(error) && code !== "ENOTEMPTY" && code !== "EEXIST")
			report(error, directory);
	}
}

async function removeOwnedAttachments(
	root: string,
	owners: ReadonlySet<string>,
	report: DeleteErrorReporter,
): Promise<void> {
	const batches = new Set<string>();
	const dirs: string[] = [];
	for (const entry of await readDir(root, report)) {
		if (!entry.isDirectory() || !ATTACHMENT_ID.test(entry.name)) continue;
		const dir = path.join(root, entry.name);
		const metadata = await readMetadata(path.join(dir, "metadata.json"));
		if (
			typeof metadata?.sessionId !== "string" ||
			!owners.has(metadata.sessionId)
		)
			continue;
		if (typeof metadata.batch === "string" && BATCH_ID.test(metadata.batch))
			batches.add(metadata.batch);
		dirs.push(dir);
	}
	// Dropping a batch marker first hides every member of that batch at once.
	for (const batch of batches)
		await removeFile(path.join(root, "committed", batch), report);
	for (const dir of dirs) await removeTree(dir, report);
}

async function removeOwnedImageAttachments(
	root: string,
	owners: ReadonlySet<string>,
	report: DeleteErrorReporter,
): Promise<void> {
	for (const scope of await readDir(root, report)) {
		if (!scope.isDirectory()) continue;
		const scopeDir = path.join(root, scope.name);
		for (const entry of await readDir(scopeDir, report)) {
			if (!entry.isDirectory() || !IMAGE_ARTIFACT_ID.test(entry.name)) continue;
			const dir = path.join(scopeDir, entry.name);
			const metadata = await readMetadata(path.join(dir, "metadata.json"));
			const owner = metadata?.owner_session_id;
			// Generated images carry no session owner and stay workspace-scoped.
			if (typeof owner === "string" && owners.has(owner))
				await removeTree(dir, report);
		}
	}
}

async function removeTree(
	dir: string,
	report: DeleteErrorReporter,
): Promise<void> {
	try {
		await fs.rm(dir, { recursive: true, force: true });
	} catch (error) {
		report(error, dir);
	}
}
