import {
	SessionStateSummarySchema,
	wireCount,
	wireInt,
} from "@codelia/shared-types";
import { z } from "zod";

export const SessionListScopeSchema = z
	.enum(["current_workspace", "repository", "all"])
	.meta({ id: "SessionListScope" });

export const SessionListParamsSchema = z
	.object({
		limit: wireCount().optional(),
		scope: SessionListScopeSchema.optional(),
		workspace_root: z.string().optional(),
		include_archived: z.boolean().optional(),
	})
	.meta({ id: "SessionListParams" });
export type SessionListParams = z.infer<typeof SessionListParamsSchema>;

export const SessionUpdateParamsSchema = z
	.object({
		session_id: z.string(),
		pinned: z.boolean().optional(),
		archived: z.boolean().optional(),
	})
	.meta({ id: "SessionUpdateParams" });
export type SessionUpdateParams = z.infer<typeof SessionUpdateParamsSchema>;

export const SessionUpdateResultSchema = z
	.object({ session: SessionStateSummarySchema })
	.meta({ id: "SessionUpdateResult" });
export type SessionUpdateResult = z.infer<typeof SessionUpdateResultSchema>;

export const SessionDeleteParamsSchema = z
	.object({
		session_id: z.string(),
		/**
		 * Must be `true`: the client already confirmed the permanent deletion
		 * with the user. Anything else is refused with `confirmation_required`.
		 */
		confirmed: z.boolean().optional(),
	})
	.meta({ id: "SessionDeleteParams" });
export type SessionDeleteParams = z.infer<typeof SessionDeleteParamsSchema>;

export const SessionDeleteResultSchema = z
	.object({
		/** The requested session first, then its delegated (subagent) child sessions. */
		deleted_session_ids: z.array(z.string()),
		/** True when the deleted session was bound to this runtime and was unbound. */
		session_cleared: z.boolean(),
		/**
		 * Stored files that could not be removed after the session records were
		 * deleted (the session is already gone from `session.list`).
		 */
		failed_file_count: wireInt(),
	})
	.meta({ id: "SessionDeleteResult" });
export type SessionDeleteResult = z.infer<typeof SessionDeleteResultSchema>;

export const SessionDeleteErrorReasonSchema = z
	.enum([
		"confirmation_required",
		"invalid_session_id",
		"session_not_found",
		"delegated_session",
		"session_running",
		"session_in_use",
		"delete_failed",
	])
	.meta({ id: "SessionDeleteErrorReason" });
export type SessionDeleteErrorReason = z.infer<
	typeof SessionDeleteErrorReasonSchema
>;

export const SessionDeleteErrorDataSchema = z
	.object({
		reason: SessionDeleteErrorReasonSchema,
		/** The session that blocked deletion (the target or one of its children). */
		session_id: z.string().optional(),
	})
	.meta({ id: "SessionDeleteErrorData" });
export type SessionDeleteErrorData = z.infer<
	typeof SessionDeleteErrorDataSchema
>;

export const SessionListResultSchema = z
	.object({
		sessions: z.array(SessionStateSummarySchema),
		current_workspace_root: z.string().optional(),
	})
	.meta({ id: "SessionListResult" });
export type SessionListResult = z.infer<typeof SessionListResultSchema>;

export const SessionHistoryParamsSchema = z
	.object({
		session_id: z.string(),
		max_runs: wireCount().optional(),
		max_events: wireCount().optional(),
		/**
		 * Attach user input images to replayed `hidden_user_message.images`
		 * (gated by `supports_session_history_user_images`). Omitted: only the
		 * `[image]` placeholders in `content`.
		 */
		include_user_images: z.boolean().optional(),
	})
	.meta({ id: "SessionHistoryParams" });
export type SessionHistoryParams = z.infer<typeof SessionHistoryParamsSchema>;

export const SessionHistoryResultSchema = z
	.object({
		runs: wireInt(),
		events_sent: wireInt(),
		truncated: z.boolean().optional(),
		/** Status lines describing a material resume-context change. */
		resume_diff: z.string().optional(),
	})
	.meta({ id: "SessionHistoryResult" });
export type SessionHistoryResult = z.infer<typeof SessionHistoryResultSchema>;

/**
 * Bind the runtime to an existing session before its next run, so
 * session-scope `model.set` writes to that session.
 */
export const SessionOpenParamsSchema = z
	.object({ session_id: z.string() })
	.meta({ id: "SessionOpenParams" });
export type SessionOpenParams = z.infer<typeof SessionOpenParamsSchema>;

export const SessionOpenResultSchema = z
	.object({ session_id: z.string() })
	.meta({ id: "SessionOpenResult" });
export type SessionOpenResult = z.infer<typeof SessionOpenResultSchema>;
