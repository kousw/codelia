import type { HookErrorPolicy, HookEventName } from "@codelia/config";
import type { SandboxMode } from "@codelia/shared-types";

export type HookActor = "parent" | "operator";
export type HookToolKind = "builtin" | "mcp" | "host" | "client";
export type HookNotificationType =
	| "permission_prompt"
	| "auth_prompt"
	| "run_error";
export type HookStopOutcome = "completed" | "cancelled" | "error";
export type HookStopTerminationReason =
	| "normal"
	| "max_steps"
	| "permission_stop_turn"
	| "cancelled"
	| "error";

export type ResolvedHookHandler = Readonly<{
	event: HookEventName;
	matcher?: string;
	command: string;
	timeoutMs: number;
	onError: HookErrorPolicy;
}>;

export type ResolvedRuntimeHooksConfig = Readonly<{
	hooks: Readonly<
		Partial<Record<HookEventName, readonly ResolvedHookHandler[]>>
	>;
	hasEnabledHooks: boolean;
	ignoredProjectHooks?: true;
	untrustedGlobalHooks?: true;
	invalidGlobalHooks?: string;
}>;

export type PreToolUseRequest = Readonly<{
	toolUseId: string;
	toolName: string;
	toolKind: HookToolKind;
	actor: HookActor;
	rawArgs: string;
	sandboxMode: SandboxMode;
	sessionId: string | null;
	runId: string | null;
}>;

export type PreToolUseOutcome =
	| Readonly<{ blocked: false }>
	| Readonly<{ blocked: true; reason: string; stopTurn: boolean }>;

export type PostToolUseRequest = Readonly<{
	toolUseId: string;
	toolName: string;
	toolKind: HookToolKind;
	actor: HookActor;
	rawArgs: string;
	toolResponse: string;
	isError: boolean;
	durationMs: number;
	sandboxMode: SandboxMode;
	sessionId: string | null;
	runId: string | null;
}>;

export type PostToolUseOutcome = Readonly<{
	feedback?: string;
}>;

export type StopHookRequest = Readonly<{
	outcome: HookStopOutcome;
	terminationReason: HookStopTerminationReason;
	sandboxMode: SandboxMode;
	sessionId: string | null;
	runId: string | null;
}>;

export type NotificationHookRequest = Readonly<{
	notificationType: HookNotificationType;
	title: string;
	message: string;
	toolName?: string;
	sandboxMode: SandboxMode;
	sessionId: string | null;
	runId: string | null;
}>;

/** Narrow lifecycle hook contract injected into `createRuntimeToolApproval`. */
export type ToolLifecycleHooks = Readonly<{
	hasHooksForTool: (toolName: string) => boolean;
	hasPreHooksForTool: (toolName: string) => boolean;
	hasPostHooksForTool: (toolName: string) => boolean;
	beforeTool: (
		request: PreToolUseRequest,
		signal?: AbortSignal,
	) => Promise<PreToolUseOutcome>;
	afterTool: (
		request: PostToolUseRequest,
		signal?: AbortSignal,
	) => Promise<PostToolUseOutcome>;
}>;

export type HookService = ToolLifecycleHooks &
	Readonly<{
		runStop: (
			request: StopHookRequest,
			options?: {
				signal?: AbortSignal;
				awaitCompletion?: boolean;
				maxWaitMs?: number;
			},
		) => Promise<void>;
		emitNotification: (
			request: NotificationHookRequest,
			options?: {
				signal?: AbortSignal;
				awaitCompletion?: boolean;
				maxWaitMs?: number;
			},
		) => Promise<void>;
		drain: (timeoutMs?: number) => Promise<void>;
	}>;
