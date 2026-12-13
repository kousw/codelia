import { realpathSync } from "node:fs";
import path from "node:path";
import type { PermissionRule } from "@codelia/config";
import {
	TaskComplete,
	type Tool,
	ToolPermissionDenied,
	type ToolResult,
} from "@codelia/core";
import { resolveShellConfig } from "../config";
import type { HookToolKind, ToolLifecycleHooks } from "../hooks";
import type { RuntimeState } from "../runtime-state";
import { buildPermissionDeniedDisplay } from "../tools/display-helpers";
import { shellPolicySnapshot, shellPolicyVersion } from "./policy-index";
import { matchesExplicitShellDeny } from "./shell-approval";
import {
	type McpPermissionContext,
	matchToolRule,
	parseRawArgsForPrompt,
} from "./utils";

export const isAbortError = (error: unknown): boolean =>
	error instanceof Error &&
	(error.name === "AbortError" || error.message === "Aborted");

export const extractToolResponseForHook = (
	tool: Tool,
	result: ToolResult,
): string => {
	if (typeof result.display_content === "string") {
		return result.display_content;
	}
	if (typeof tool.displayResult === "string") {
		return tool.displayResult;
	}
	if (result.type === "text") {
		return result.text;
	}
	if (result.type === "parts") {
		return result.parts
			.map((part) => (part.type === "text" ? part.text : `[${part.type}]`))
			.join("\n");
	}
	try {
		return JSON.stringify(result.value);
	} catch {
		return String(result.value);
	}
};

export const appendHookFeedbackToToolResult = (
	result: ToolResult,
	feedback: string,
): ToolResult => {
	const display_content =
		result.display_content !== undefined
			? `${result.display_content}\n\n${feedback}`
			: undefined;
	if (result.type === "text") {
		return {
			...result,
			text: result.text ? `${result.text}\n\n${feedback}` : feedback,
			...(display_content !== undefined ? { display_content } : {}),
		};
	}
	if (result.type === "parts") {
		return {
			...result,
			parts: [...result.parts, { type: "text", text: feedback }],
			...(display_content !== undefined ? { display_content } : {}),
		};
	}
	let serialized: string;
	try {
		serialized = JSON.stringify(result.value);
	} catch {
		serialized = String(result.value);
	}
	return {
		type: "text",
		text: serialized ? `${serialized}\n\n${feedback}` : feedback,
		...(display_content !== undefined ? { display_content } : {}),
		...(result.display !== undefined ? { display: result.display } : {}),
		...(result.display_is_error !== undefined
			? { display_is_error: result.display_is_error }
			: {}),
	};
};

export type PreHookGateParams = Readonly<{
	state: RuntimeState;
	lifecycleHooks: ToolLifecycleHooks;
	deny?: readonly PermissionRule[];
	toolName: string;
	toolKind: HookToolKind;
	mcpContext?: McpPermissionContext;
	wrapperToolName?: string;
	toolUseId: string;
	invocationInput: string;
	operatorId?: string;
	parentRunId: string | null;
	signal?: AbortSignal;
}>;

/**
 * Evaluates explicit `permissions.deny` (failing closed if policy cannot be read)
 * and then runs `PreToolUse` hooks. Returns the policy version captured before
 * hooks so the caller can detect policy changes while hooks were waiting.
 */
export const runPreToolHookGate = async ({
	state,
	lifecycleHooks,
	deny,
	toolName,
	toolKind,
	mcpContext,
	wrapperToolName,
	toolUseId,
	invocationInput,
	operatorId,
	parentRunId,
	signal,
}: PreHookGateParams): Promise<{
	policyRoot?: string;
	prePolicyVersion?: string;
}> => {
	const policyRoot = state.runtimeSandboxRoot ?? state.runtimeWorkingDir;
	const useRuntimeConfig =
		Boolean(policyRoot) &&
		state.effectiveEnvironment.config.source === "runtime-default";

	let prePolicyVersion: string | undefined;
	let policyDeny: readonly PermissionRule[] | undefined;
	if (useRuntimeConfig && policyRoot) {
		prePolicyVersion = shellPolicyVersion(state, policyRoot);
		policyDeny = (
			await shellPolicySnapshot(state, policyRoot, prePolicyVersion)
		).deny;
	}

	const combinedDeny = [...(deny ?? []), ...(policyDeny ?? [])];
	let explicitlyDenied = false;
	const matchesDeny = (rule: PermissionRule): boolean =>
		matchToolRule(rule, toolName, invocationInput, mcpContext, {
			mode: "deny",
		}) ||
		(wrapperToolName !== undefined &&
			matchToolRule(rule, wrapperToolName, invocationInput, undefined, {
				mode: "deny",
			}));
	if (combinedDeny.length > 0) {
		if (toolName === "shell") {
			const parsedArgs = parseRawArgsForPrompt(invocationInput);
			const command =
				typeof parsedArgs?.command === "string" ? parsedArgs.command : "";
			const requestedCwd =
				typeof parsedArgs?.cwd === "string" && parsedArgs.cwd.trim()
					? parsedArgs.cwd
					: undefined;
			let shellCwd = policyRoot ?? undefined;
			if (requestedCwd && policyRoot) {
				const resolvedCwd = path.resolve(policyRoot, requestedCwd);
				try {
					shellCwd = realpathSync(resolvedCwd);
				} catch {
					shellCwd = resolvedCwd;
				}
			}
			const shellEnvPolicy =
				useRuntimeConfig && policyRoot
					? (await resolveShellConfig(policyRoot)).env
					: undefined;
			explicitlyDenied =
				combinedDeny.some(matchesDeny) ||
				matchesExplicitShellDeny(command, combinedDeny, {
					cwd: shellCwd,
					shellPath: state.effectiveEnvironment.adapters.shellPath,
					shellEpoch: state.shellSnapshotResolver?.getEpoch(),
					shellEnvPolicy,
				});
		} else {
			explicitlyDenied = combinedDeny.some(matchesDeny);
		}
	}

	if (explicitlyDenied) {
		const decision = {
			decision: "deny" as const,
			reason: "legacy_deny_rule",
		};
		throw new ToolPermissionDenied({
			...decision,
			display: buildPermissionDeniedDisplay(toolName, decision),
		});
	}

	const pre = await lifecycleHooks.beforeTool(
		{
			toolUseId,
			toolName,
			toolKind,
			actor: operatorId ? "operator" : "parent",
			rawArgs: invocationInput,
			sandboxMode: state.appliedSandboxMode?.value ?? state.sandboxMode.value,
			sessionId: state.sessionId,
			runId: parentRunId,
		},
		signal,
	);
	if (pre.blocked) {
		if (
			pre.stopTurn &&
			!operatorId &&
			parentRunId !== null &&
			state.activeRunId === parentRunId
		) {
			state.stopTurnRunId = parentRunId;
		}
		const decision = {
			decision: "deny" as const,
			reason: pre.reason ?? "[hook:PreToolUse] Blocked by hook",
			...(pre.stopTurn ? { stop_turn: true } : {}),
		};
		throw new ToolPermissionDenied({
			...decision,
			display: buildPermissionDeniedDisplay(toolName, decision),
		});
	}

	return { policyRoot: policyRoot ?? undefined, prePolicyVersion };
};

export const runPostToolHookOnError = async (params: {
	error: unknown;
	executed: boolean;
	operatorId?: string;
	signal?: AbortSignal;
	runPostHook: (
		toolResponse: string,
		isError: boolean,
	) => Promise<string | undefined>;
}): Promise<Error | undefined> => {
	const { error, executed, operatorId, signal, runPostHook } = params;
	if (
		!executed ||
		error instanceof ToolPermissionDenied ||
		(error instanceof Error && error.message === "approval_expired") ||
		signal?.aborted ||
		isAbortError(error)
	) {
		return undefined;
	}
	const isDone = error instanceof TaskComplete;
	const responseText = isDone
		? (error.finalMessage ?? "Task complete")
		: error instanceof Error
			? error.message
			: String(error);
	let errorFeedback: string | undefined;
	try {
		errorFeedback = await runPostHook(responseText, !isDone);
	} catch {
		// Best-effort PostToolUse observer must preserve the original tool error.
	}
	if (!isDone && errorFeedback && !operatorId) {
		const baseMessage = error instanceof Error ? error.message : String(error);
		return new Error(`${baseMessage}\n\n${errorFeedback}`, { cause: error });
	}
	return undefined;
};
