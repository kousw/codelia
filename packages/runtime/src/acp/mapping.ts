import type {
	ModelListResult,
	RunInput,
	SandboxGetResult,
	UiConfirmRequestParams,
	UiPickRequestParams,
} from "@codelia/protocol";
import type { AgentEvent, SandboxMode } from "@codelia/shared-types";
import type {
	AcpContentBlock,
	AcpPermissionOption,
	AcpPermissionOptionKind,
	AcpRequestPermissionParams,
	AcpSessionModeState,
	AcpSessionModelState,
	AcpSessionUpdate,
	AcpStopReason,
	AcpToolCallLocation,
	AcpToolKind,
} from "./types";

const MAX_TOOL_OUTPUT_CHARS = 32_768;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

const normalizeImageMediaType = (
	mimeType: string,
): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | undefined => {
	const normalized = mimeType.trim().toLowerCase();
	if (normalized === "image/jpg") return "image/jpeg";
	if (
		normalized === "image/png" ||
		normalized === "image/jpeg" ||
		normalized === "image/webp" ||
		normalized === "image/gif"
	) {
		return normalized;
	}
	return undefined;
};

const truncateText = (
	text: string,
	maxChars = MAX_TOOL_OUTPUT_CHARS,
): string =>
	text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…(truncated)`;

export const mapAcpPromptToRunInput = (
	blocks: readonly AcpContentBlock[],
): RunInput => {
	const parts: Extract<RunInput, { type: "parts" }>["parts"] = [];
	for (const block of blocks) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "text" && typeof block.text === "string") {
			if (block.text.length > 0) {
				parts.push({ type: "text", text: block.text });
			}
			continue;
		}
		if (
			block.type === "image" &&
			typeof block.data === "string" &&
			typeof block.mimeType === "string"
		) {
			const mediaType = normalizeImageMediaType(block.mimeType);
			parts.push({
				type: "image_url",
				image_url: {
					url: `data:${block.mimeType};base64,${block.data}`,
					...(mediaType ? { media_type: mediaType } : {}),
				},
			});
			continue;
		}
		if (block.type === "resource") {
			const resource = asRecord(block.resource);
			const uri = typeof resource?.uri === "string" ? resource.uri : "resource";
			if (typeof resource?.text === "string") {
				parts.push({
					type: "text",
					text: `[Resource: ${uri}]\n${resource.text}`,
				});
			} else if (
				typeof resource?.blob === "string" &&
				typeof resource?.mimeType === "string" &&
				resource.mimeType.startsWith("image/")
			) {
				const mediaType = normalizeImageMediaType(resource.mimeType);
				parts.push({
					type: "image_url",
					image_url: {
						url: `data:${resource.mimeType};base64,${resource.blob}`,
						...(mediaType ? { media_type: mediaType } : {}),
					},
				});
			} else {
				parts.push({ type: "text", text: `[Resource: ${uri}]` });
			}
			continue;
		}
		if (block.type === "resource_link" && typeof block.uri === "string") {
			const label =
				typeof block.name === "string"
					? block.name
					: typeof block.title === "string"
						? block.title
						: block.uri;
			const desc =
				typeof block.description === "string" ? ` — ${block.description}` : "";
			parts.push({
				type: "text",
				text: `[Resource link: ${label} (${block.uri})${desc}]`,
			});
		}
	}
	if (parts.length === 0) {
		throw new Error("Prompt must contain at least one supported content block");
	}
	if (parts.every((part) => part.type === "text")) {
		return {
			type: "text",
			text: parts
				.map((part) => (part.type === "text" ? part.text : ""))
				.join("\n"),
		};
	}
	return { type: "parts", parts };
};

export const inferAcpToolKind = (toolName: string): AcpToolKind => {
	switch (toolName) {
		case "read":
		case "read_line":
		case "view_image":
		case "conversation_read":
			return "read";
		case "edit":
		case "write":
		case "apply_patch":
			return "edit";
		case "glob_search":
		case "grep_search":
		case "search":
		case "conversation_search":
		case "tool_output_cache_grep":
			return "search";
		case "shell":
		case "shell_wait":
		case "shell_status":
		case "shell_logs":
		case "shell_result":
		case "shell_cancel":
			return "execute";
		case "webfetch":
		case "web_search":
			return "fetch";
		case "todo_read":
		case "todo_write":
		case "todo_clear":
		case "todo_new":
		case "todo_append":
		case "todo_patch":
			return "think";
		default:
			return "other";
	}
};

export const extractToolLocations = (
	toolName: string,
	args: Record<string, unknown>,
): AcpToolCallLocation[] => {
	const candidates = [
		args.file_path,
		args.path,
		args.target_path,
		args.file,
	].filter(
		(value): value is string =>
			typeof value === "string" && value.trim().length > 0,
	);
	if (candidates.length === 0) return [];
	const line =
		typeof args.line === "number"
			? args.line
			: typeof args.start_line === "number"
				? args.start_line
				: typeof args.offset === "number" && toolName === "read_line"
					? args.offset
					: undefined;
	return [
		{
			path: candidates[0],
			...(typeof line === "number" && Number.isFinite(line) && line >= 0
				? { line: Math.floor(line) }
				: {}),
		},
	];
};

export const formatToolTitle = (
	toolName: string,
	displayName: string | undefined,
	args: Record<string, unknown>,
): string => {
	const base = displayName?.trim() || toolName;
	if (toolName === "shell" && typeof args.command === "string") {
		const singleLine = args.command.replace(/\s+/g, " ").trim();
		const short =
			singleLine.length > 80 ? `${singleLine.slice(0, 77)}...` : singleLine;
		return `${base}: ${short}`;
	}
	const filePath =
		typeof args.file_path === "string"
			? args.file_path
			: typeof args.path === "string"
				? args.path
				: undefined;
	if (filePath) {
		return `${base} ${filePath}`;
	}
	return base;
};

const mapApprovalChoiceKind = (
	choiceId: string,
): AcpPermissionOptionKind | null => {
	const suffix = choiceId.includes("/")
		? choiceId.slice(choiceId.lastIndexOf("/") + 1)
		: choiceId;
	switch (suffix) {
		case "allow_once":
			return "allow_once";
		case "save_session":
		case "save_project":
		case "grant_session":
			return "allow_always";
		case "deny_continue":
			return "reject_once";
		case "deny_stop":
			return "reject_always";
		case "setup_allowance":
			// Multi-stage interactive rule setup is TUI-specific; omit in single-step ACP dialogs.
			return null;
		default:
			return null;
	}
};

export const mapUiPickToAcpPermission = (
	params: UiPickRequestParams,
	fallbackToolCallId: string,
): {
	request: Omit<AcpRequestPermissionParams, "sessionId">;
	validOptionIds: Set<string>;
} => {
	const options: AcpPermissionOption[] = [];
	const validOptionIds = new Set<string>();
	for (const item of params.items) {
		const kind = mapApprovalChoiceKind(item.id);
		if (!kind) continue;
		options.push({
			optionId: item.id,
			name: item.detail ? `${item.label} (${item.detail})` : item.label,
			kind,
		});
		validOptionIds.add(item.id);
	}
	if (options.length === 0) {
		for (const item of params.items) {
			options.push({
				optionId: item.id,
				name: item.label,
				kind: "allow_once",
			});
			validOptionIds.add(item.id);
		}
	}
	const subjectMatch = /^Approve\s+([^\s?]+)\??$/i.exec(params.title.trim());
	const inferredKind: AcpToolKind =
		params.escalation === "unsandboxed"
			? "execute"
			: subjectMatch
				? inferAcpToolKind(subjectMatch[1])
				: "other";
	return {
		request: {
			toolCall: {
				toolCallId: fallbackToolCallId,
				title: params.title,
				kind: inferredKind,
				status: "pending",
				...(params.message
					? {
							content: [
								{
									type: "content",
									content: { type: "text", text: params.message },
								},
							],
						}
					: {}),
			},
			options,
		},
		validOptionIds,
	};
};

export const mapUiConfirmToAcpPermission = (
	params: UiConfirmRequestParams,
	fallbackToolCallId: string,
): Omit<AcpRequestPermissionParams, "sessionId"> => ({
	toolCall: {
		toolCallId: fallbackToolCallId,
		title: params.title,
		kind: "other",
		status: "pending",
		content: [
			{
				type: "content",
				content: { type: "text", text: params.message },
			},
		],
	},
	options: [
		{
			optionId: "allow",
			name: params.confirm_label ?? "Allow",
			kind: "allow_once",
		},
		{
			optionId: "reject",
			name: params.cancel_label ?? "Reject",
			kind: "reject_once",
		},
	],
});

export const mapAcpPermissionOutcomeToPickResult = (
	result: unknown,
	validOptionIds: ReadonlySet<string>,
): { ids: string[] } => {
	const record = asRecord(result);
	const outcome = asRecord(record?.outcome);
	if (
		outcome?.outcome === "selected" &&
		typeof outcome.optionId === "string" &&
		validOptionIds.has(outcome.optionId)
	) {
		return { ids: [outcome.optionId] };
	}
	return { ids: [] };
};

export const mapAcpPermissionOutcomeToConfirmResult = (
	result: unknown,
): { ok: boolean } => {
	const record = asRecord(result);
	const outcome = asRecord(record?.outcome);
	return {
		ok: outcome?.outcome === "selected" && outcome.optionId === "allow",
	};
};

const DEFAULT_SANDBOX_MODES: ReadonlyArray<{
	id: SandboxMode;
	name: string;
	description: string;
}> = [
	{
		id: "readonly",
		name: "Read only",
		description:
			"Read permitted local files and write to private scratch space.",
	},
	{
		id: "workspace-write",
		name: "Workspace write",
		description: "Write within the workspace and private scratch space.",
	},
	{
		id: "full-access",
		name: "Full access",
		description:
			"Use the login user's file and network permissions without confirmation (except explicit deny rules).",
	},
];

export const buildAcpModeState = (
	sandboxGet: SandboxGetResult | undefined,
	fallbackMode?: SandboxMode,
): AcpSessionModeState | undefined => {
	const currentModeId = sandboxGet?.effective?.value ?? fallbackMode;
	if (!currentModeId) return undefined;
	const availableModes = sandboxGet?.choices?.length
		? sandboxGet.choices
				.filter((choice) => !choice.unavailable_reason)
				.map((choice) => ({
					id: choice.id,
					name: choice.label,
					description: choice.description,
				}))
		: DEFAULT_SANDBOX_MODES.map((entry) => ({ ...entry }));
	return {
		currentModeId,
		availableModes,
	};
};

export const buildAcpModelState = (
	modelList: ModelListResult | undefined,
): AcpSessionModelState | undefined => {
	if (!modelList?.provider || !modelList.current) return undefined;
	const provider = modelList.provider;
	const currentModelId = `${provider}/${modelList.current}`;
	const availableModels = modelList.models.map((name) => {
		const detail = modelList.details?.[name];
		const descParts: string[] = [];
		if (detail?.context_window) {
			descParts.push(`${Math.round(detail.context_window / 1000)}k ctx`);
		}
		if (detail?.release_date) {
			descParts.push(detail.release_date);
		}
		return {
			modelId: `${provider}/${name}`,
			name: `${provider}/${name}`,
			...(descParts.length > 0 ? { description: descParts.join(" · ") } : {}),
		};
	});
	if (!availableModels.some((entry) => entry.modelId === currentModelId)) {
		availableModels.unshift({
			modelId: currentModelId,
			name: currentModelId,
		});
	}
	return {
		currentModelId,
		availableModels,
	};
};

export const parseModelSelectionId = (
	rawModelId: string,
	knownProviders: readonly string[],
	defaultProvider = "openai",
): { provider: string; name: string } => {
	const trimmed = rawModelId.trim();
	if (!trimmed) {
		throw new Error("modelId must not be empty");
	}
	const slashIndex = trimmed.indexOf("/");
	if (slashIndex > 0) {
		const prefix = trimmed.slice(0, slashIndex);
		const rest = trimmed.slice(slashIndex + 1).trim();
		if (knownProviders.includes(prefix) && rest.length > 0) {
			return { provider: prefix, name: rest };
		}
	}
	return { provider: defaultProvider, name: trimmed };
};

export const mapRunTerminationToStopReason = (
	status: "completed" | "cancelled" | "error",
	terminationReason?: string,
): AcpStopReason => {
	if (status === "cancelled") return "cancelled";
	if (terminationReason === "max_steps") return "max_turn_requests";
	if (terminationReason === "permission_denied") return "refusal";
	return "end_turn";
};

export type AcpEventProjector = {
	project: (
		event: AgentEvent,
		options?: { replayed?: boolean; seq?: number },
	) => AcpSessionUpdate[];
	resetTurn: () => void;
};

export const createAcpEventProjector = (): AcpEventProjector => {
	let streamedTextInStep = false;
	let streamedReasoningInStep = false;
	let emittedTextInTurn = false;

	const resetStepDeltas = (): void => {
		streamedTextInStep = false;
		streamedReasoningInStep = false;
	};

	return {
		resetTurn: () => {
			resetStepDeltas();
			emittedTextInTurn = false;
		},
		project: (event, options = {}) => {
			const replayed = options.replayed === true;
			switch (event.type) {
				case "text.delta":
					if (replayed || !event.delta) return [];
					streamedTextInStep = true;
					emittedTextInTurn = true;
					return [
						{
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: event.delta },
						},
					];
				case "reasoning.delta":
					if (replayed || !event.delta) return [];
					streamedReasoningInStep = true;
					return [
						{
							sessionUpdate: "agent_thought_chunk",
							content: { type: "text", text: event.delta },
						},
					];
				case "llm.retry":
					resetStepDeltas();
					return [];
				case "reasoning": {
					const alreadyStreamed = !replayed && streamedReasoningInStep;
					streamedReasoningInStep = false;
					if (alreadyStreamed || !event.content) return [];
					return [
						{
							sessionUpdate: "agent_thought_chunk",
							content: { type: "text", text: event.content },
						},
					];
				}
				case "text": {
					const alreadyStreamed = !replayed && streamedTextInStep;
					streamedTextInStep = false;
					if (alreadyStreamed || !event.content) return [];
					emittedTextInTurn = true;
					return [
						{
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: event.content },
						},
					];
				}
				case "final": {
					const alreadyStreamed = !replayed && streamedTextInStep;
					resetStepDeltas();
					if (alreadyStreamed || !event.content) return [];
					if (
						!replayed &&
						emittedTextInTurn &&
						event.content.trim().length === 0
					) {
						return [];
					}
					return [
						{
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: event.content },
						},
					];
				}
				case "tool_call": {
					resetStepDeltas();
					const locations = extractToolLocations(event.tool, event.args);
					return [
						{
							sessionUpdate: "tool_call",
							toolCallId: event.tool_call_id,
							title: formatToolTitle(
								event.tool,
								event.display_name,
								event.args,
							),
							kind: inferAcpToolKind(event.tool),
							status: "in_progress",
							rawInput: event.args,
							...(locations.length > 0 ? { locations } : {}),
						},
					];
				}
				case "tool_result":
					return [
						{
							sessionUpdate: "tool_call_update",
							toolCallId: event.tool_call_id,
							status: event.is_error ? "failed" : "completed",
							content: [
								{
									type: "content",
									content: {
										type: "text",
										text: truncateText(event.result),
									},
								},
							],
							rawOutput: truncateText(event.result),
						},
					];
				case "hidden_user_message":
					if (replayed && options.seq === -1 && event.content) {
						return [
							{
								sessionUpdate: "user_message_chunk",
								content: { type: "text", text: event.content },
							},
						];
					}
					return [];
				case "steer_applied":
					if (replayed && typeof event.content === "string" && event.content) {
						return [
							{
								sessionUpdate: "user_message_chunk",
								content: { type: "text", text: event.content },
							},
						];
					}
					return [];
				default:
					return [];
			}
		},
	};
};
