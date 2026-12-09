import {
	RPC_ERROR_CODE,
	type RpcErrorCode,
	type SessionDeleteErrorData,
	type SessionDeleteResult,
} from "@codelia/protocol";
import { parseRequestParams, sendRequestResult } from "./protocol";
import { sendError } from "./transport";

const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

/** A typed refusal from the store; nothing was removed. */
export type SessionDeleteRefusal = Error & {
	reason: "session_not_found" | "delegated_session" | "session_in_use";
	sessionId: string;
};

/** Store-side deletion, wired by the composition root for the local store. */
export type SessionDataDeleter = {
	isRefusal: (error: unknown) => error is SessionDeleteRefusal;
	/** The requested session first, then its delegated child sessions. */
	plan: (sessionId: string) => Promise<{ session_ids: string[] }>;
	delete: (
		sessionIds: readonly string[],
	) => Promise<{ session_ids: string[]; failed_files: number }>;
};

/** Task records that own or delegate to sessions (shared registry). */
export type SessionTaskRegistry = {
	activeSessionTasks: (
		sessionIds: readonly string[],
	) => Promise<readonly { task_id: string }[]>;
	removeSessionTasks: (sessionIds: readonly string[]) => Promise<number>;
};

const REFUSAL_CODE: Record<SessionDeleteRefusal["reason"], RpcErrorCode> = {
	session_not_found: RPC_ERROR_CODE.SESSION_NOT_FOUND,
	delegated_session: RPC_ERROR_CODE.INVALID_PARAMS,
	session_in_use: RPC_ERROR_CODE.RUNTIME_BUSY,
};

const refuse = (
	id: string,
	code: RpcErrorCode,
	message: string,
	data: SessionDeleteErrorData,
): void => sendError(id, { code, message, data });

/**
 * `session.delete`: user-initiated permanent deletion of a stored session and
 * its delegated child sessions. Never a model-callable tool. Idle-only for the
 * affected sessions and serialized with session.open / run.start admission.
 */
export const createSessionDeleteHandler =
	(options: {
		deleter: SessionDataDeleter;
		tasks?: SessionTaskRegistry;
		serialize: (action: () => Promise<void>) => Promise<void>;
		boundSession: () => { sessionId: string | null; running: boolean };
		clearBoundSession: () => void;
		log: (message: string) => void;
	}) =>
	async (id: string, raw: unknown): Promise<void> => {
		const parsed = parseRequestParams("session.delete", raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		const { session_id: sessionId, confirmed } = parsed.params;
		if (!SESSION_ID.test(sessionId))
			return refuse(id, RPC_ERROR_CODE.INVALID_PARAMS, "Invalid session_id", {
				reason: "invalid_session_id",
			});
		if (confirmed !== true)
			return refuse(
				id,
				RPC_ERROR_CODE.INVALID_PARAMS,
				"Deleting a session requires confirmed: true",
				{ reason: "confirmation_required", session_id: sessionId },
			);
		return options.serialize(async () => {
			try {
				const { session_ids: sessionIds } =
					await options.deleter.plan(sessionId);
				const bound = options.boundSession();
				if (
					bound.running &&
					bound.sessionId &&
					sessionIds.includes(bound.sessionId)
				)
					return refuse(
						id,
						RPC_ERROR_CODE.RUNTIME_BUSY,
						"Wait for the active run before deleting this session",
						{ reason: "session_running", session_id: bound.sessionId },
					);
				const active = await options.tasks?.activeSessionTasks(sessionIds);
				if (active?.length)
					return refuse(
						id,
						RPC_ERROR_CODE.RUNTIME_BUSY,
						"Session has active tasks or subagents",
						{ reason: "session_in_use", session_id: sessionId },
					);
				const deleted = await options.deleter.delete(sessionIds);
				let failedFiles = deleted.failed_files;
				if (options.tasks) {
					try {
						await options.tasks.removeSessionTasks(deleted.session_ids);
					} catch (error) {
						// The sessions are already gone; report leftover task records as failures.
						failedFiles++;
						options.log(`session.delete task cleanup failed: ${String(error)}`);
					}
				}
				const cleared =
					bound.sessionId !== null &&
					deleted.session_ids.includes(bound.sessionId);
				if (cleared) options.clearBoundSession();
				const result: SessionDeleteResult = {
					deleted_session_ids: deleted.session_ids,
					session_cleared: cleared,
					failed_file_count: failedFiles,
				};
				sendRequestResult("session.delete", id, result);
				options.log(
					`session.delete ${sessionId} sessions=${deleted.session_ids.length} failed_files=${failedFiles}`,
				);
			} catch (error) {
				if (options.deleter.isRefusal(error))
					return refuse(id, REFUSAL_CODE[error.reason], error.message, {
						reason: error.reason,
						session_id: error.sessionId,
					});
				options.log(`session.delete ${sessionId} failed: ${String(error)}`);
				refuse(id, RPC_ERROR_CODE.RUNTIME_INTERNAL, "Session delete failed", {
					reason: "delete_failed",
					session_id: sessionId,
				});
			}
		});
	};
