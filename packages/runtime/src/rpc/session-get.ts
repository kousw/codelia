import {
	type SessionState,
	type SessionStateStore,
	stringifyContent,
} from "@codelia/core";
import {
	RPC_ERROR_CODE,
	type SessionGetParams,
	type SessionGetResult,
	type SessionModelInfo,
} from "@codelia/protocol";
import {
	isModelFastMode,
	isModelReasoningLevel,
	type SessionStateSummary,
	SessionStateSummarySchema,
} from "@codelia/shared-types";
import {
	readRunLogLines,
	resolveIndexedRunLog,
	type SessionRunEntry,
	type SessionStateSnapshot,
	SessionStateStoreImpl,
} from "@codelia/storage";
import { readSessionModelOverride } from "../effective-model";
import { readContextUsageFromSessionMeta } from "./context-usage";
import { sendRequestResult } from "./protocol";
import { sendError } from "./transport";

const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const SESSION_WORKSPACE_ROOT_META_KEY = "codelia_workspace_root";

/** Read-only index reader for `session.get` (never triggers backfill writes or log scans). */
export type SessionGetRunIndexReader = {
	readonly sessionsDir: string;
	listIndexedSessionRuns: (sessionId: string) => Promise<SessionRunEntry[]>;
};

export type SessionGetHandlersDeps = {
	sessionStateStore: SessionStateStore;
	/**
	 * Read-only state.db `session -> run` index. Defaults to `sessionStateStore`
	 * when it is a `SessionStateStoreImpl`. Never triggers backfill scans/writes;
	 * when absent or unindexed, `last_run_model` is omitted.
	 */
	runIndex?: SessionGetRunIndexReader;
	readRunLogs?: boolean;
	log: (message: string) => void;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const pickNonEmptyString = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
};

/** Safe error tag for normal logs: never emits raw error messages, stacks, or payloads. */
const describeErrorSafely = (error: unknown): string => {
	if (error instanceof Error) {
		const code = (error as NodeJS.ErrnoException).code;
		return typeof code === "string" && code.length > 0
			? `${error.name}(${code})`
			: error.name;
	}
	return typeof error;
};

const parseSessionModelInfo = (
	raw: unknown,
	includeSource: boolean,
): SessionModelInfo | undefined => {
	if (!isRecord(raw)) return undefined;
	const provider = pickNonEmptyString(raw.provider);
	const name = pickNonEmptyString(raw.name);
	if (!provider || !name) return undefined;
	const reasoning = pickNonEmptyString(raw.reasoning);
	const source =
		includeSource && (raw.source === "config" || raw.source === "session")
			? raw.source
			: undefined;
	return {
		provider,
		name,
		// Wire schema restricts reasoning to ModelReasoningLevelSchema; drop
		// unrecognized legacy/corrupt values rather than emitting invalid wire data.
		...(reasoning && isModelReasoningLevel(reasoning) ? { reasoning } : {}),
		...(isModelFastMode(raw.fast) ? { fast: raw.fast } : {}),
		...(source ? { source } : {}),
	};
};

const extractLastUserMessage = (
	messages: SessionState["messages"],
): string | undefined => {
	for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
		const message = messages[idx];
		if (!message || typeof message !== "object") continue;
		if ("role" in message && message.role === "user" && "content" in message) {
			return stringifyContent(message.content, { mode: "display" });
		}
	}
	return undefined;
};

const buildFallbackSummary = (state: SessionState): SessionStateSummary => {
	const rawWorkspace = state.meta?.[SESSION_WORKSPACE_ROOT_META_KEY];
	const workspaceRoot = pickNonEmptyString(rawWorkspace);
	const lastUserMessage = Array.isArray(state.messages)
		? extractLastUserMessage(state.messages)
		: undefined;
	return {
		session_id: state.session_id,
		updated_at: state.updated_at,
		...(state.run_id ? { run_id: state.run_id } : {}),
		...(Array.isArray(state.messages)
			? { message_count: state.messages.length }
			: {}),
		...(lastUserMessage ? { last_user_message: lastUserMessage } : {}),
		...(workspaceRoot ? { workspace_root: workspaceRoot } : {}),
	};
};

const loadSessionSnapshot = async (
	sessionStateStore: SessionStateStore,
	sessionId: string,
	log: (message: string) => void,
): Promise<SessionStateSnapshot | null> => {
	if (sessionStateStore instanceof SessionStateStoreImpl) {
		return sessionStateStore.getSnapshot(sessionId);
	}
	const state = await sessionStateStore.load(sessionId);
	if (!state) return null;
	if (state.session_id !== sessionId) {
		throw new Error("Loaded session_id mismatch");
	}
	let summary: SessionStateSummary | undefined;
	try {
		const listed = await sessionStateStore.list();
		summary = listed.find((entry) => entry.session_id === sessionId);
	} catch (error) {
		log(
			`session.get list fallback failed for ${sessionId}: ${describeErrorSafely(error)}`,
		);
	}
	return {
		summary: summary ?? buildFallbackSummary(state),
		meta: isRecord(state.meta) ? state.meta : undefined,
	};
};

const readFirstLine = async (filePath: string): Promise<string | null> => {
	for await (const line of readRunLogLines(filePath)) return line;
	return null;
};

const readLatestRunModel = async (
	runIndex: SessionGetRunIndexReader,
	sessionId: string,
	log: (message: string) => void,
): Promise<SessionModelInfo | undefined> => {
	let entries: SessionRunEntry[];
	try {
		entries = await runIndex.listIndexedSessionRuns(sessionId);
	} catch (error) {
		log(
			`session.get run index error for ${sessionId}: ${describeErrorSafely(error)}`,
		);
		return undefined;
	}
	for (const entry of entries) {
		const resolved = resolveIndexedRunLog(runIndex.sessionsDir, entry.rel_path);
		if (!resolved) continue;
		let line: string | null;
		try {
			line = await readFirstLine(resolved);
		} catch (error) {
			log(
				`session.get run header read error for ${entry.run_id}: ${describeErrorSafely(error)}`,
			);
			continue;
		}
		if (!line) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			log(
				`session.get run header parse error for ${entry.run_id}: ${describeErrorSafely(error)}`,
			);
			continue;
		}
		if (
			!isRecord(parsed) ||
			parsed.type !== "header" ||
			parsed.session_id !== sessionId
		) {
			continue;
		}
		// Stop at the newest valid run header for this session: if that run
		// intentionally recorded no model (e.g. a delegated child run), do not
		// misreport an older run's model as the latest run model.
		return parseSessionModelInfo(parsed.model, true);
	}
	return undefined;
};

/**
 * Stateless, read-only `session.get`: returns a persisted session's typed
 * summary, saved context usage, session model override, and latest run model
 * without binding the runtime, constructing an Agent, or triggering onboarding.
 */
export const createSessionGetHandler = ({
	sessionStateStore,
	runIndex = sessionStateStore instanceof SessionStateStoreImpl
		? sessionStateStore
		: undefined,
	readRunLogs = true,
	log,
}: SessionGetHandlersDeps): ((
	id: string,
	params: SessionGetParams,
) => Promise<void>) => {
	return async (id: string, params: SessionGetParams): Promise<void> => {
		const sessionId = params.session_id;
		if (!SESSION_ID.test(sessionId)) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "Invalid session_id",
			});
			return;
		}

		let snapshot: SessionStateSnapshot | null;
		try {
			snapshot = await loadSessionSnapshot(sessionStateStore, sessionId, log);
		} catch (error) {
			log(
				`session.get load failed for ${sessionId}: ${describeErrorSafely(error)}`,
			);
			sendError(id, {
				code: RPC_ERROR_CODE.SESSION_LOAD_FAILED,
				message: "session load failed",
			});
			return;
		}
		if (!snapshot) {
			sendError(id, {
				code: RPC_ERROR_CODE.SESSION_NOT_FOUND,
				message: "session not found",
			});
			return;
		}

		// Strip any extra properties (e.g. raw `meta` or `messages` from custom
		// stores) and validate required summary fields before emitting.
		const parsedSummary = SessionStateSummarySchema.safeParse(snapshot.summary);
		if (!parsedSummary.success || parsedSummary.data.session_id !== sessionId) {
			log(`session.get invalid summary for ${sessionId}`);
			sendError(id, {
				code: RPC_ERROR_CODE.SESSION_LOAD_FAILED,
				message: "session load failed",
			});
			return;
		}

		const contextUsage = readContextUsageFromSessionMeta(snapshot.meta);
		const modelOverride = parseSessionModelInfo(
			readSessionModelOverride(snapshot.meta),
			false,
		);
		const lastRunModel =
			readRunLogs && runIndex
				? await readLatestRunModel(runIndex, sessionId, log)
				: undefined;

		const result: SessionGetResult = {
			session: parsedSummary.data,
			...(contextUsage ? { context_usage: contextUsage } : {}),
			...(modelOverride ? { model_override: modelOverride } : {}),
			...(lastRunModel ? { last_run_model: lastRunModel } : {}),
		};
		sendRequestResult("session.get", id, result);
	};
};
