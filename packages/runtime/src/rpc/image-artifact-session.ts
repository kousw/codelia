import { realpath } from "node:fs/promises";
import path from "node:path";
import type { SessionState } from "@codelia/core";
import type { ImageArtifactGetErrorData } from "@codelia/protocol";
import type { ImageArtifactMetadata } from "@codelia/shared-types";
import { type ImageArtifactStore, readRunLogLines } from "@codelia/storage";
import type { RunFile } from "./history-runs";

const SESSION_WORKSPACE_ROOT_META_KEY = "codelia_workspace_root";
/** Session ids are opaque but never path-like; refuse before any store lookup. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const IMAGE_ARTIFACT_ID = /^codelia-image-[0-9a-f-]{36}$/;
const ARTIFACT_ID_MARKER = "codelia-image-";
const MAX_WALK_DEPTH = 64;
const MAX_CACHED_SESSIONS = 8;

export type SessionImageArtifactDeps = {
	loadSession: (sessionId: string) => Promise<SessionState | null>;
	/** Run logs of a session; `maxRuns` bounds how many newest runs are read. */
	collectRuns: (sessionId: string, maxRuns: number) => Promise<RunFile[]>;
	/** Image store of a workspace root (the same scope run admission writes to). */
	openStore: (workspaceRoot: string) => Pick<ImageArtifactStore, "read">;
};

export type SessionImageArtifactResult =
	| { ok: true; metadata: ImageArtifactMetadata; bytes: Buffer }
	| { ok: false; reason: ImageArtifactGetErrorData["reason"] };

export type SessionImageArtifactReader = (
	sessionId: string,
	artifactId: string,
) => Promise<SessionImageArtifactResult>;

/** Adds every structured `{ type: "image_ref", image_ref: { artifact_id } }` id. */
const collectImageRefIds = (
	value: unknown,
	out: Set<string>,
	depth = 0,
): void => {
	if (depth > MAX_WALK_DEPTH || !value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const item of value) collectImageRefIds(item, out, depth + 1);
		return;
	}
	const record = value as Record<string, unknown>;
	if (record.type === "image_ref") {
		const ref = record.image_ref;
		const artifactId =
			ref && typeof ref === "object"
				? (ref as { artifact_id?: unknown }).artifact_id
				: undefined;
		if (typeof artifactId === "string" && IMAGE_ARTIFACT_ID.test(artifactId))
			out.add(artifactId);
	}
	for (const child of Object.values(record))
		collectImageRefIds(child, out, depth + 1);
};

const recordedWorkspaceRoot = (state: SessionState): string | undefined => {
	const value = state.meta?.[SESSION_WORKSPACE_ROOT_META_KEY];
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed && path.isAbsolute(trimmed)
		? path.resolve(trimmed)
		: undefined;
};

/**
 * Store scopes for a recorded root: the root as recorded, then its canonical
 * path when that differs (a runtime may have been started through a symlink).
 */
const workspaceScopes = async (root: string): Promise<string[]> => {
	try {
		const canonical = await realpath(root);
		return canonical === root ? [root] : [root, canonical];
	} catch {
		// A removed worktree keeps its images (they live under the sessions
		// directory), so the recorded root alone is still a valid scope.
		return [root];
	}
};

/**
 * Reads an image artifact on behalf of a recorded session, from the image
 * store of that session's workspace root. An artifact belongs to the session
 * when the session's persisted run logs reference it as a structured
 * `image_ref` (user input, steer, or tool result) and, when the stored
 * artifact records an owner session, that owner is the session itself. Every
 * other case is refused without revealing whether the artifact exists.
 */
export const createSessionImageArtifactReader = ({
	loadSession,
	collectRuns,
	openStore,
}: SessionImageArtifactDeps): SessionImageArtifactReader => {
	// Persisted references are append-only, so a cached hit stays valid; a miss
	// rescans to pick up runs recorded since the last scan.
	const referenceCache = new Map<string, Set<string>>();

	const scanReferences = async (sessionId: string): Promise<Set<string>> => {
		const ids = new Set<string>();
		for (const run of await collectRuns(sessionId, Number.MAX_SAFE_INTEGER)) {
			for await (const line of readRunLogLines(run.path)) {
				if (!line.includes(ARTIFACT_ID_MARKER)) continue;
				let record: unknown;
				try {
					record = JSON.parse(line);
				} catch {
					// A torn trailing line from an interrupted run is not a reference.
					continue;
				}
				collectImageRefIds(record, ids);
			}
		}
		return ids;
	};

	const isReferenced = async (
		sessionId: string,
		artifactId: string,
	): Promise<boolean> => {
		const cached = referenceCache.get(sessionId);
		if (cached?.has(artifactId)) {
			referenceCache.delete(sessionId);
			referenceCache.set(sessionId, cached);
			return true;
		}
		const ids = await scanReferences(sessionId);
		referenceCache.delete(sessionId);
		referenceCache.set(sessionId, ids);
		while (referenceCache.size > MAX_CACHED_SESSIONS) {
			const oldest = referenceCache.keys().next().value;
			if (oldest === undefined) break;
			referenceCache.delete(oldest);
		}
		return ids.has(artifactId);
	};

	return async (sessionId, artifactId) => {
		if (!SESSION_ID.test(sessionId))
			return { ok: false, reason: "session_not_found" };
		const session = await loadSession(sessionId);
		if (!session || session.session_id !== sessionId)
			return { ok: false, reason: "session_not_found" };
		const root = recordedWorkspaceRoot(session);
		if (!root) return { ok: false, reason: "session_workspace_unknown" };
		if (!(await isReferenced(sessionId, artifactId)))
			return { ok: false, reason: "artifact_unavailable" };
		for (const scope of await workspaceScopes(root)) {
			try {
				// `read` with an explicit session enforces recorded ownership.
				const { metadata, bytes } = await openStore(scope).read(
					artifactId,
					sessionId,
				);
				return { ok: true, metadata, bytes };
			} catch {
				// Missing, corrupt, or foreign-owned in this scope: try the next
				// scope, then refuse with `artifact_unavailable` below.
			}
		}
		return { ok: false, reason: "artifact_unavailable" };
	};
};
