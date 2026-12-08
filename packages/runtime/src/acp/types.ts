export const ACP_PROTOCOL_VERSION = 1;

export const ACP_ERROR_CODE = {
	PARSE_ERROR: -32700,
	INVALID_REQUEST: -32600,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
	INTERNAL_ERROR: -32603,
	AUTH_REQUIRED: -32000,
	SESSION_BUSY: -32001,
	RESOURCE_NOT_FOUND: -32002,
} as const;

export type AcpRpcId = string | number;

export type AcpRpcError = {
	code: number;
	message: string;
	data?: unknown;
};

export type AcpRpcRequest = {
	jsonrpc: "2.0";
	id: AcpRpcId;
	method: string;
	params?: unknown;
};

export type AcpRpcNotification = {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
};

export type AcpRpcResponse = {
	jsonrpc: "2.0";
	id: AcpRpcId | null;
	result?: unknown;
	error?: AcpRpcError;
};

export type AcpRpcMessage = AcpRpcRequest | AcpRpcNotification | AcpRpcResponse;

export type AcpImplementationInfo = {
	name: string;
	title?: string;
	version: string;
};

export type AcpInitializeParams = {
	protocolVersion: number;
	clientCapabilities?: Record<string, unknown>;
	clientInfo?: AcpImplementationInfo;
};

export type AcpInitializeResult = {
	protocolVersion: number;
	agentInfo: AcpImplementationInfo;
	agentCapabilities: {
		loadSession: boolean;
		promptCapabilities: {
			image: boolean;
			audio: boolean;
			embeddedContext: boolean;
		};
		mcpCapabilities: {
			http: boolean;
			sse: boolean;
		};
		sessionCapabilities: {
			list: Record<string, never>;
		};
	};
	authMethods: Array<{
		id: string;
		name: string;
		description?: string;
	}>;
};

export type AcpTextContent = {
	type: "text";
	text: string;
};

export type AcpImageContent = {
	type: "image";
	data: string;
	mimeType: string;
	uri?: string;
};

export type AcpEmbeddedResourceContent = {
	type: "resource";
	resource: {
		uri: string;
		mimeType?: string;
		text?: string;
		blob?: string;
	};
};

export type AcpResourceLinkContent = {
	type: "resource_link";
	uri: string;
	name?: string;
	title?: string;
	description?: string;
	mimeType?: string;
};

export type AcpContentBlock =
	| AcpTextContent
	| AcpImageContent
	| AcpEmbeddedResourceContent
	| AcpResourceLinkContent
	| ({ type: string } & Record<string, unknown>);

export type AcpToolKind =
	| "read"
	| "edit"
	| "delete"
	| "move"
	| "search"
	| "execute"
	| "think"
	| "fetch"
	| "switch_mode"
	| "other";

export type AcpToolCallStatus =
	| "pending"
	| "in_progress"
	| "completed"
	| "failed";

export type AcpToolCallLocation = {
	path: string;
	line?: number;
};

export type AcpToolCallContent = {
	type: "content";
	content: AcpTextContent;
};

export type AcpSessionUpdate =
	| {
			sessionUpdate: "user_message_chunk";
			content: AcpTextContent;
	  }
	| {
			sessionUpdate: "agent_message_chunk";
			content: AcpTextContent;
	  }
	| {
			sessionUpdate: "agent_thought_chunk";
			content: AcpTextContent;
	  }
	| {
			sessionUpdate: "tool_call";
			toolCallId: string;
			title: string;
			kind: AcpToolKind;
			status: AcpToolCallStatus;
			rawInput?: Record<string, unknown>;
			locations?: AcpToolCallLocation[];
			content?: AcpToolCallContent[];
	  }
	| {
			sessionUpdate: "tool_call_update";
			toolCallId: string;
			title?: string;
			kind?: AcpToolKind;
			status?: AcpToolCallStatus;
			rawOutput?: unknown;
			locations?: AcpToolCallLocation[];
			content?: AcpToolCallContent[];
	  }
	| {
			sessionUpdate: "current_mode_update";
			currentModeId: string;
	  };

export type AcpPermissionOptionKind =
	| "allow_once"
	| "allow_always"
	| "reject_once"
	| "reject_always";

export type AcpPermissionOption = {
	optionId: string;
	name: string;
	kind: AcpPermissionOptionKind;
};

export type AcpRequestPermissionParams = {
	sessionId: string;
	toolCall: {
		toolCallId: string;
		title?: string;
		kind?: AcpToolKind;
		status?: AcpToolCallStatus;
		content?: AcpToolCallContent[];
	};
	options: AcpPermissionOption[];
};

export type AcpRequestPermissionOutcome =
	| {
			outcome: "selected";
			optionId: string;
	  }
	| {
			outcome: "cancelled";
	  };

export type AcpRequestPermissionResult = {
	outcome: AcpRequestPermissionOutcome;
};

export type AcpStopReason =
	| "end_turn"
	| "max_tokens"
	| "max_turn_requests"
	| "refusal"
	| "cancelled";

export type AcpSessionModeState = {
	currentModeId: string;
	availableModes: Array<{
		id: string;
		name: string;
		description?: string;
	}>;
};

export type AcpSessionModelState = {
	currentModelId: string;
	availableModels: Array<{
		modelId: string;
		name: string;
		description?: string;
	}>;
};

export type AcpSessionInfo = {
	sessionId: string;
	cwd: string;
	title?: string;
	updatedAt?: string;
};
