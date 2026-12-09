import type { Dirent } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
	AgentEvent,
	SessionRecord,
	SessionStateStore,
} from "@codelia/core";
import {
	RPC_ERROR_CODE,
	type RpcNotification,
	type SessionHistoryParams,
	type SessionHistoryResult,
	type SessionListParams,
	type SessionListResult,
} from "@codelia/protocol";
import {
	type UserMessageImagePart,
	UserMessageImagePartSchema,
} from "@codelia/shared-types";
import {
	readRunLogLines,
	resolveIndexedRunLog,
	resolveStoragePaths,
	type SessionRunEntry,
	SessionStateStoreImpl,
} from "@codelia/storage";
import { repositorySessionMatcher } from "../worktree/session-roots";
import { sendRequestResult } from "./protocol";
import { sendAsync, sendError } from "./transport";

export type SessionRunIndexReader = {
	/** Root that entry `rel_path` values are relative to. */
	readonly sessionsDir: string;
	listSessionRuns: (sessionId: string) => Promise<SessionRunEntry[]>;
};

export type HistoryHandlersDeps = {
	sessionStateStore: SessionStateStore;
	log: (message: string) => void;
	/**
	 * state.db `session -> run` index. Defaults to `sessionStateStore` when it is
	 * a `SessionStateStoreImpl`; without one, the legacy header scan is used.
	 */
	runIndex?: SessionRunIndexReader;
	readRunLogs?: boolean;
	getCurrentWorkspaceRoot?: () => string | undefined;
	supportsRepositoryScope?: boolean;
	buildResumeDiffSummary?: (
		meta: Record<string, unknown> | undefined,
	) => Promise<string | undefined>;
	sendHistoryEvent?: (
		runId: string,
		seq: number,
		event: AgentEvent,
	) => Promise<void> | void;
};

const DEFAULT_HISTORY_RUNS = 20;
const DEFAULT_HISTORY_EVENTS = 1500;

type RunFile = {
	path: string;
	run_id: string;
	started_at: string;
};

type HistoryReplayEvent = {
	runId: string;
	seq: number;
	event: AgentEvent;
};

// Archived v0 tool calls can carry a non-object argument value. Project it
// to the same display shape as a new Core event before sending it to the UI.
const projectHistoryEvent = (event: AgentEvent): AgentEvent => {
	if (event.type !== "tool_call") return event;
	const args: unknown = event.args;
	if (args && typeof args === "object" && !Array.isArray(args)) return event;
	const raw =
		typeof event.raw_args === "string"
			? event.raw_args
			: (JSON.stringify(args) ?? "null");
	return { ...event, args: { _raw: raw } };
};

type RunHeader = {
	type?: string;
	run_id?: string;
	session_id?: string;
	started_at?: string;
};

type ReplayedUserMessage = {
	content: string;
	images: UserMessageImagePart[];
};

/**
 * Persisted image parts are either inline `image_url` parts (data URLs when no
 * image store admitted them) or `image_ref` artifacts saved at run admission.
 * Parts that do not match the wire shape are not projected.
 */
const projectUserImage = (part: unknown): UserMessageImagePart | null => {
	const parsed = UserMessageImagePartSchema.safeParse(part);
	return parsed.success ? parsed.data : null;
};

const runStartInputToHiddenMessage = (
	input: Extract<SessionRecord, { type: "run.start" }>["input"] | undefined,
): ReplayedUserMessage => {
	const images: UserMessageImagePart[] = [];
	if (!input) {
		return { content: "", images };
	}
	if (input.type === "text") {
		return { content: input.text, images };
	}
	if (!Array.isArray(input.parts)) {
		return { content: "", images };
	}
	let message = "";
	for (const part of input.parts) {
		if (!part || typeof part !== "object") {
			continue;
		}
		if (part.type === "text") {
			message += part.text;
			continue;
		}
		if (part.type === "attachment_ref") {
			const name = part.attachment_ref?.display_name;
			message += typeof name === "string" ? `[File: ${name}]` : "[file]";
			continue;
		}
		if (part.type === "image_url" || part.type === "image_ref") {
			message += "[image]";
			const image = projectUserImage(part);
			if (image) images.push(image);
		}
	}
	return { content: message, images };
};

const parseRunHeader = (headerLine: string): RunHeader | null => {
	try {
		const header = JSON.parse(headerLine) as RunHeader;
		if (!header || typeof header !== "object") return null;
		if (header.type !== "header") return null;
		return header;
	} catch {
		return null;
	}
};

const readFirstLine = async (filePath: string): Promise<string | null> => {
	for await (const line of readRunLogLines(filePath)) return line;
	return null;
};

const collectRunCandidates = async (
	log: (message: string) => void,
): Promise<Array<{ path: string; mtimeMs: number }>> => {
	const paths = resolveStoragePaths();
	const sessionsDir = paths.sessionsDir;
	let yearEntries: Dirent[];
	try {
		yearEntries = (await fs.readdir(sessionsDir, {
			withFileTypes: true,
			encoding: "utf8",
		})) as Dirent[];
	} catch (error) {
		log(`session.history list error: ${String(error)}`);
		return [];
	}
	const candidates: { path: string; mtimeMs: number }[] = [];
	for (const yearEntry of yearEntries) {
		if (!yearEntry.isDirectory()) continue;
		if (!/^\d{4}$/.test(yearEntry.name)) continue;
		const yearPath = path.join(sessionsDir, yearEntry.name);
		let monthEntries: Dirent[];
		try {
			monthEntries = (await fs.readdir(yearPath, {
				withFileTypes: true,
				encoding: "utf8",
			})) as Dirent[];
		} catch {
			continue;
		}
		for (const monthEntry of monthEntries) {
			if (!monthEntry.isDirectory()) continue;
			if (!/^\d{2}$/.test(monthEntry.name)) continue;
			const monthPath = path.join(yearPath, monthEntry.name);
			let dayEntries: Dirent[];
			try {
				dayEntries = (await fs.readdir(monthPath, {
					withFileTypes: true,
					encoding: "utf8",
				})) as Dirent[];
			} catch {
				continue;
			}
			for (const dayEntry of dayEntries) {
				if (!dayEntry.isDirectory()) continue;
				if (!/^\d{2}$/.test(dayEntry.name)) continue;
				const dayPath = path.join(monthPath, dayEntry.name);
				let files: Dirent[];
				try {
					files = (await fs.readdir(dayPath, {
						withFileTypes: true,
						encoding: "utf8",
					})) as Dirent[];
				} catch {
					continue;
				}
				for (const file of files) {
					if (!file.isFile()) continue;
					if (!/\.jsonl(?:\.gz)?$/.test(file.name)) continue;
					const filePath = path.join(dayPath, file.name);
					try {
						const stat = await fs.stat(filePath);
						candidates.push({ path: filePath, mtimeMs: stat.mtimeMs });
					} catch {}
				}
			}
		}
	}
	const plain = new Set(
		candidates
			.filter((entry) => !entry.path.endsWith(".gz"))
			.map((entry) => entry.path),
	);
	return candidates
		.filter(
			(entry) =>
				!entry.path.endsWith(".gz") || !plain.has(entry.path.slice(0, -3)),
		)
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
};

const collectSessionRuns = async (
	sessionId: string,
	maxRuns: number,
	log: (message: string) => void,
): Promise<RunFile[]> => {
	const candidates = await collectRunCandidates(log);
	const runs: RunFile[] = [];
	const seen = new Set<string>();
	for (const candidate of candidates) {
		const canonical = candidate.path.replace(/\.gz$/, "");
		if (seen.has(canonical)) continue;
		seen.add(canonical);
		if (runs.length >= maxRuns) break;
		let headerLine: string | null = null;
		try {
			headerLine = await readFirstLine(candidate.path);
		} catch {
			continue;
		}
		if (!headerLine) continue;
		const header = parseRunHeader(headerLine);
		if (!header) continue;
		if (header.session_id !== sessionId) continue;
		const runId = header.run_id ?? path.basename(canonical, ".jsonl");
		const startedAt =
			header.started_at ?? new Date(candidate.mtimeMs).toISOString();
		runs.push({
			path: candidate.path,
			run_id: runId,
			started_at: startedAt,
		});
	}
	runs.sort((a, b) => a.started_at.localeCompare(b.started_at));
	return runs;
};

/**
 * Index-backed selection: newest indexed runs whose log (plain or `.gz`)
 * still exists and whose header is readable and names the session (as the
 * legacy selector required). Only the selected logs are opened.
 */
const collectIndexedSessionRuns = async (
	runIndex: SessionRunIndexReader,
	sessionId: string,
	maxRuns: number,
): Promise<RunFile[]> => {
	const runs: RunFile[] = [];
	for (const entry of await runIndex.listSessionRuns(sessionId)) {
		if (runs.length >= maxRuns) break;
		const resolved = resolveIndexedRunLog(runIndex.sessionsDir, entry.rel_path);
		if (!resolved) continue;
		// Unreadable (permissions, corrupt gzip) or replaced logs do not consume
		// max_runs; older logs fill their place, as with the legacy scan.
		let header: RunHeader | null = null;
		try {
			const line = await readFirstLine(resolved);
			header = line ? parseRunHeader(line) : null;
		} catch {
			continue;
		}
		if (header?.session_id !== sessionId) continue;
		runs.push({
			path: resolved,
			run_id: entry.run_id,
			started_at: entry.started_at,
		});
	}
	runs.sort((a, b) => a.started_at.localeCompare(b.started_at));
	return runs;
};

const readJsonl = readRunLogLines;

export const historyEventNotification = (
	runId: string,
	seq: number,
	event: AgentEvent,
): RpcNotification => ({
	jsonrpc: "2.0",
	method: "agent.event",
	params: {
		run_id: runId,
		seq,
		event,
		meta: { replayed: true },
	},
});

export const createHistoryHandlers = ({
	sessionStateStore,
	log,
	runIndex = sessionStateStore instanceof SessionStateStoreImpl
		? sessionStateStore
		: undefined,
	readRunLogs = true,
	getCurrentWorkspaceRoot,
	supportsRepositoryScope = false,
	buildResumeDiffSummary,
	sendHistoryEvent: emitHistoryEvent = (runId, seq, event) =>
		sendAsync(historyEventNotification(runId, seq, event)),
}: HistoryHandlersDeps): {
	handleSessionList: (id: string, params: SessionListParams) => Promise<void>;
	handleSessionHistory: (
		id: string,
		params: SessionHistoryParams,
	) => Promise<void>;
} => {
	const normalizeWorkspaceRoot = (
		value: string | undefined,
	): string | undefined => {
		if (typeof value !== "string") return undefined;
		const trimmed = value.trim();
		if (!trimmed) return undefined;
		return path.resolve(trimmed);
	};

	const handleSessionList = async (
		id: string,
		params: SessionListParams,
	): Promise<void> => {
		const limit = params?.limit ?? 50;
		const scope = params?.scope ?? "current_workspace";
		if (scope === "repository") {
			if (!supportsRepositoryScope)
				return sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: "repository scope is unavailable",
				});
			if (params.workspace_root !== undefined && !params.workspace_root.trim())
				return sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: "workspace_root must not be empty",
				});
		}
		const requestedWorkspaceRoot =
			scope === "all"
				? undefined
				: normalizeWorkspaceRoot(
						params?.workspace_root ?? getCurrentWorkspaceRoot?.(),
					);
		if (scope === "repository" && !requestedWorkspaceRoot)
			return sendRequestResult("session.list", id, { sessions: [] });

		let sessions: SessionListResult["sessions"];
		try {
			sessions = await sessionStateStore.list();
		} catch (error) {
			sendError(id, {
				code: RPC_ERROR_CODE.SESSION_LIST_FAILED,
				message: `session list failed: ${String(error)}`,
			});
			return;
		}
		let matchRepository:
			| ReturnType<typeof repositorySessionMatcher>
			| undefined;
		if (requestedWorkspaceRoot && scope === "repository") {
			try {
				matchRepository = repositorySessionMatcher(
					requestedWorkspaceRoot,
					resolveStoragePaths(),
				);
			} catch {
				// Missing or unreadable Git metadata leaves the workspace filter in place.
			}
		}
		const workspaceFiltered =
			requestedWorkspaceRoot === undefined
				? sessions
				: sessions.filter((session) => {
						const root = normalizeWorkspaceRoot(session.workspace_root);
						if (root === requestedWorkspaceRoot) return true;
						return Boolean(root && matchRepository?.(root));
					});
		const sorted = workspaceFiltered
			.filter((session) => params?.include_archived || !session.archived_at)
			.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
		const filtered = limit > 0 ? sorted.slice(0, limit) : sorted.slice();
		const result: SessionListResult = {
			sessions: filtered,
			current_workspace_root: requestedWorkspaceRoot,
		};
		sendRequestResult("session.list", id, result);
	};

	const collectRuns = async (
		sessionId: string,
		maxRuns: number,
	): Promise<RunFile[]> => {
		if (runIndex) {
			try {
				return await collectIndexedSessionRuns(runIndex, sessionId, maxRuns);
			} catch (error) {
				log(`session.history run index error: ${String(error)}`);
			}
		}
		return collectSessionRuns(sessionId, maxRuns, log);
	};

	const handleSessionHistory = async (
		id: string,
		params: SessionHistoryParams,
	): Promise<void> => {
		const sessionId = params?.session_id?.trim();
		if (!sessionId) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "session_id is required",
			});
			return;
		}
		const maxRuns = Math.max(0, params?.max_runs ?? DEFAULT_HISTORY_RUNS);
		const maxEvents = Math.max(0, params?.max_events ?? DEFAULT_HISTORY_EVENTS);
		const includeUserImages = params?.include_user_images === true;
		if (maxRuns === 0 || maxEvents === 0) {
			const result: SessionHistoryResult = {
				runs: 0,
				events_sent: 0,
			};
			sendRequestResult("session.history", id, result);
			return;
		}

		const runs = readRunLogs ? await collectRuns(sessionId, maxRuns) : [];
		const replayEvents: HistoryReplayEvent[] = [];
		for (const run of runs) {
			for await (const line of readJsonl(run.path)) {
				let record: SessionRecord | null = null;
				try {
					record = JSON.parse(line) as SessionRecord;
				} catch {
					continue;
				}
				if (!record || typeof record !== "object") continue;
				if (record.type === "run.start") {
					if (record.source === "goal") continue;
					const input = runStartInputToHiddenMessage(record.input);
					if (input.content) {
						replayEvents.push({
							runId: record.run_id,
							seq: -1,
							event: {
								type: "hidden_user_message",
								content: input.content,
								...(includeUserImages && input.images.length > 0
									? { images: input.images }
									: {}),
							},
						});
					}
					continue;
				}
				if (
					record.type === "agent.event" &&
					// Provisional deltas are never persisted; skip defensively.
					record.event.type !== "text.delta" &&
					record.event.type !== "reasoning.delta"
				) {
					replayEvents.push({
						runId: record.run_id,
						seq: record.seq,
						event: record.event,
					});
				}
			}
		}
		const truncated = replayEvents.length > maxEvents;
		const selectedEvents = truncated
			? replayEvents.slice(replayEvents.length - maxEvents)
			: replayEvents;
		for (const event of selectedEvents) {
			await emitHistoryEvent(
				event.runId,
				event.seq,
				projectHistoryEvent(event.event),
			);
		}
		let resumeDiff: string | undefined;
		if (buildResumeDiffSummary) {
			try {
				const sessionState = await sessionStateStore.load(sessionId);
				resumeDiff = sessionState
					? await buildResumeDiffSummary(
							(sessionState.meta as Record<string, unknown> | undefined) ??
								undefined,
						)
					: undefined;
			} catch (error) {
				log(`session.history resume diff error: ${String(error)}`);
			}
		}

		const result: SessionHistoryResult = {
			runs: runs.length,
			events_sent: selectedEvents.length,
			...(truncated ? { truncated: true } : {}),
			...(resumeDiff ? { resume_diff: resumeDiff } : {}),
		};
		sendRequestResult("session.history", id, result);
	};

	return { handleSessionList, handleSessionHistory };
};
