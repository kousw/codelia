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
	readRunLogLines,
	resolveStoragePaths,
	SessionStateStoreImpl,
} from "@codelia/storage";
import { repositorySessionMatcher } from "../worktree/session-roots";
import {
	createSessionRunCollector,
	type SessionRunIndexReader,
} from "./history-runs";
import { runStartInputToHiddenMessage } from "./history-user-message";
import { sendRequestResult } from "./protocol";
import { sendAsync, sendError } from "./transport";

export type { SessionRunIndexReader };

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

	const collectRuns = createSessionRunCollector({ runIndex, log });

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
			let malformedLines = 0;
			for await (const line of readJsonl(run.path)) {
				if (!line.trim()) continue;
				let record: SessionRecord | null = null;
				try {
					record = JSON.parse(line) as SessionRecord;
				} catch {
					// Skip torn/malformed JSONL lines so valid events in the run still replay.
					malformedLines += 1;
					continue;
				}
				if (!record || typeof record !== "object") continue;
				if (record.type === "run.start") {
					if (record.source === "goal") continue;
					const input = runStartInputToHiddenMessage(
						record.input,
						includeUserImages,
					);
					if (input.content) {
						replayEvents.push({
							runId: record.run_id,
							seq: -1,
							event: {
								type: "hidden_user_message",
								content: input.content,
								...(input.images.length > 0 ? { images: input.images } : {}),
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
			if (malformedLines > 0) {
				log(
					`session.history: skipped ${malformedLines} malformed line(s) in run ${run.run_id}`,
				);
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
