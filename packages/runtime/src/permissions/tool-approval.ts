import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { PermissionRule } from "@codelia/config";
import type { DependencyKey } from "@codelia/core";
import {
	prepareToolInvocation,
	type Tool,
	type ToolContext,
	ToolPermissionDenied,
	type ToolPermissionHook,
	type ToolResult,
} from "@codelia/core";
import { ProjectsPolicyStore } from "@codelia/storage";
import type { ToolLifecycleHooks } from "../hooks";
import {
	configurableToolInvocations,
	localAllowPermitsMcpSource,
	localAllowStillCurrent,
} from "../local-permission-allows";
import { getMcpToolIdentity } from "../mcp/tooling";
import type { RuntimeState } from "../runtime-state";
import { type FileSelection, SandboxContext } from "../sandbox/context";
import { runtimeSandboxModeSnapshot } from "../sandbox/mode";
import type { ChildWorkspaceBinding } from "../subagents/contracts";
import {
	bindPatchAdmission,
	getPatchApprovalTargets,
	isBuiltinApplyPatch,
} from "../tools/apply-patch";
import { isNativeTuiClientTool } from "../tools/client";
import { propagateBuiltinToolConcurrency } from "../tools/concurrency";
import { buildPermissionDeniedDisplay } from "../tools/display-helpers";
import { serializeApprovalInput } from "./approval-input";
import {
	bindChildWorkspace,
	type VerifyWorktreeLease,
} from "./child-workspace";
import { getOperatorContext, setOperatorContext } from "./operator-context";
import { shellPolicySnapshot, shellPolicyVersion } from "./policy-index";
import { comparableResourceName, resourceContainsPath } from "./resource-paths";
import {
	type ApprovalOrigin,
	coversApprovalResource,
	type ExecutionProfile,
	type Resource,
	routeApproval,
} from "./route";
import {
	configuredWorkspaceWrite,
	hasWorkspaceWriteGrant,
	runtimeApprovalDispatcher,
	runtimeWorkspaceGrant,
} from "./runtime-approval";
import { isWithin } from "./shell-backend";
import {
	appendHookFeedbackToToolResult,
	extractToolResponseForHook,
	runPostToolHookOnError,
	runPreToolHookGate,
} from "./tool-hook-bridge";
import { matchToolRule, parseRawArgsForPrompt } from "./utils";

export const immediateBuiltins: ReadonlySet<string> = new Set([
	"read",
	"read_line",
	"attachment_read",
	"conversation_search",
	"conversation_read",
	"agents_resolve",
	"skill_load",
	"skill_search",
	"tool_search",
	"todo_read",
	"todo_new",
	"todo_append",
	"todo_patch",
	"todo_clear",
	"tool_output_cache",
	"tool_output_cache_line",
	"tool_output_cache_grep",
	"task_list",
	"task_status",
	"task_result",
	"task_wait",
	"task_cancel",
	"task_send_message",
	"task_receive_messages",
	"shell_list",
	"shell_status",
	"shell_logs",
	"shell_wait",
	"shell_result",
	"shell_cancel",
	"shell_stdin_write",
	"image_inspect",
	"done",
	"get_goal",
	"update_goal",
]);

export type ToolAuthority = Readonly<{
	ceiling: readonly Resource[];
	granted: readonly Resource[];
	launchRule?: string;
}>;

export type ToolEffect = Readonly<{
	resources: readonly Resource[];
	kind: "external_update" | "dependency_read";
}>;

type Registration = Readonly<{
	id: string;
	name: string;
	kind: "builtin" | "mcp" | "host" | "client";
	mcp?: Readonly<{
		serverId: string;
		toolName: string;
		source?: "global" | "project";
	}>;
	wrapperToolName?: string;
	paidExternal?: true;
	nativeClientUi?: true;
}>;

const fileRequests = (
	name: string,
	raw: string,
): Array<{
	operand: string;
	access: "read" | "write";
	requiresDirectoryMutation?: boolean;
	patchKind?: ReturnType<typeof getPatchApprovalTargets>[number]["kind"];
}> => {
	const args = parseRawArgsForPrompt(raw);
	if (name === "apply_patch" && typeof args?.patch === "string") {
		return getPatchApprovalTargets(args.patch).map((target) => ({
			operand: target.path,
			access: args.dry_run === true ? "read" : "write",
			patchKind: target.kind,
			requiresDirectoryMutation:
				args?.dry_run !== true && target.kind !== "update",
		}));
	}
	if (name === "image_export" && typeof args?.output_path === "string")
		return [
			{
				operand: args.output_path,
				access: "write",
				requiresDirectoryMutation: true,
			},
		];
	if (name === "decision" || name === "image_generate") {
		const fileSource = (
			source: unknown,
		): Array<{ operand: string; access: "read" }> => {
			if (
				!source ||
				typeof source !== "object" ||
				!("type" in source) ||
				source.type !== "file" ||
				!("file_path" in source) ||
				typeof source.file_path !== "string"
			)
				return [];
			return [{ operand: source.file_path, access: "read" }];
		};
		const images = Array.isArray(args?.images)
			? args.images.flatMap(fileSource)
			: [];
		const mask = name === "image_generate" ? fileSource(args?.mask) : [];
		return [...images, ...mask];
	}
	if (typeof args?.file_path !== "string") return [];
	if (name === "read" || name === "read_line" || name === "view_image")
		return [{ operand: args.file_path, access: "read" }];
	if (name === "edit" || name === "write")
		return [{ operand: args.file_path, access: "write" }];
	return [];
};

type BoundFiles = {
	current: () => boolean;
	workspace?: string;
	resources: Resource[];
	enforceable: boolean;
	deferConsumption?: boolean;
	ordinaryPatch?: boolean;
	patchPreview?: boolean;
};
const securedTools = new WeakSet<Tool>();
export const isSecuredRuntimeTool = (tool: Tool): boolean =>
	securedTools.has(tool);

const checkPatchTargetsAreIndependent = (targets: readonly FileSelection[]) => {
	const names = new Map<string, string[]>();
	const existing = new Set<string>();
	for (const { target, identity } of targets) {
		const inode = identity?.split(":", 2).join(":");
		const key = comparableResourceName(target);
		const equivalent = names.get(key) ?? [];
		if (
			(inode !== undefined && existing.has(inode)) ||
			equivalent.some((candidate) => resourceContainsPath(candidate, target))
		)
			throw new Error("Patch applies multiple changes to the same file");
		if (inode !== undefined) existing.add(inode);
		equivalent.push(target);
		names.set(key, equivalent);
	}
	for (const { target } of targets) {
		for (
			let entry = target, parent = path.dirname(entry);
			entry !== parent;
			entry = parent, parent = path.dirname(entry)
		) {
			const candidates = names.get(comparableResourceName(parent));
			if (
				candidates?.some((candidate) => resourceContainsPath(candidate, target))
			)
				throw new Error("Patch targets a file and a path inside it");
		}
	}
};

const sanitizePreviewLabel = (value: string): string => {
	let out = "";
	let lastSpace = false;
	for (const char of value) {
		const code = char.charCodeAt(0);
		const isControl = code < 0x20 || code === 0x7f;
		if (isControl) {
			if (!lastSpace) {
				out += " ";
				lastSpace = true;
			}
		} else {
			out += char;
			lastSpace = char === " ";
		}
		if (out.length >= 256) break;
	}
	return out.trim();
};

const previewInvocation = (
	name: string,
	raw: string,
	builtin: boolean,
	mcp?: Registration["mcp"],
): string => {
	const args = parseRawArgsForPrompt(raw);
	const target =
		args?.file_path ??
		args?.output_path ??
		args?.url ??
		args?.target ??
		args?.path;
	if (mcp) {
		return `MCP ${sanitizePreviewLabel(mcp.serverId)}/${sanitizePreviewLabel(mcp.toolName)} (${sanitizePreviewLabel(name)})\nArguments: ${raw.slice(0, 8192)}`;
	}
	if (name === "decision" && builtin) {
		const model =
			args?.provider === "google" ? "gemini-decision-1" : "gpt-6-luna";
		return `${model} (API-key billing)\nRequest: ${raw.slice(0, 8192)}`;
	}
	if (name === "image_generate" && builtin)
		return `${String(args?.provider)}/${String(args?.requested_model)}\n${String(args?.billing)}\nRequest: ${raw.slice(0, 8192)}`;
	if (["write", "edit", "apply_patch"].includes(name) && builtin)
		return `${name}\nRequest: ${raw.slice(0, 8192)}`;
	if (!builtin)
		return `${name} (host managed)\nArguments: ${raw.slice(0, 8192)}`;
	return typeof target === "string"
		? `${name}\nTarget: ${target.slice(0, 2048)}`
		: name;
};

const executionStartedCallbacks = new WeakMap<ToolContext, () => void>();

/**
 * Marks that an internal-approval tool has passed its admission gate and begun
 * execution, enabling `PostToolUse` error hooks without firing on pre-admission
 * validation or denial errors.
 */
export const markToolExecutionStarted = (ctx: ToolContext): void => {
	executionStartedCallbacks.get(ctx)?.();
};

export const createRuntimeToolApproval = ({
	state,
	builtinNames,
	deny,
	sandboxKey,
	verifyWorktreeLease,
	lifecycleHooks,
}: {
	state: RuntimeState;
	builtinNames: ReadonlySet<string>;
	deny?: readonly PermissionRule[];
	sandboxKey?: DependencyKey<SandboxContext> | null;
	verifyWorktreeLease?: VerifyWorktreeLease;
	lifecycleHooks?: ToolLifecycleHooks;
}) => {
	const dispatcher = runtimeApprovalDispatcher(state);
	const adapters = state.effectiveEnvironment.adapters;
	const internalCalls = new WeakMap<
		ToolContext,
		{ registration: Registration; files?: BoundFiles }
	>();
	const builtinReads = new Map<string, Registration>();
	const prepareApprovalEvaluation = async (
		registration: Registration,
		origin: ApprovalOrigin,
		raw: string,
		files?: BoundFiles,
		extraStillCurrent?: () => boolean,
	) => {
		const tool = registration.name;
		const builtin = registration.kind === "builtin";
		const args = parseRawArgsForPrompt(raw);
		const localRead =
			registration.nativeClientUi === true ||
			(builtin &&
				(immediateBuiltins.has(tool) ||
					files?.patchPreview === true ||
					(tool === "view_image" &&
						typeof args?.file_path === "string" &&
						args.url === undefined)));
		const context = state.approvalContext();
		const owner = state.sessionId ?? "operator";
		const generation = state.approvalConnectionGeneration;
		const target: Resource = { operation: "invoke", target: tool };
		const paidNetwork: Resource[] =
			registration.paidExternal && args
				? [
						{
							operation: "network",
							target:
								tool === "decision"
									? `${String(args.provider)}:decisions`
									: `${String(args.provider)}:image-generation:${String(args.endpoint)}`,
						},
					]
				: [];
		const effect =
			args && !registration.paidExternal
				? adapters.approvalToolEffect?.(registration, args)
				: undefined;
		const effectKind = effect?.kind;
		const effectResources = Object.freeze(
			(effect?.resources ?? []).map((resource) =>
				Object.freeze({ ...resource }),
			),
		);
		const opaque =
			registration.kind !== "builtin" &&
			!registration.nativeClientUi &&
			!effect;
		const policyRevision = adapters.approvalPolicyRevision?.();
		const configuredWorkspaceAccess = configuredWorkspaceWrite(state);
		const root =
			files?.workspace ?? state.runtimeSandboxRoot ?? state.runtimeWorkingDir;
		const workspace = root && !localRead && files ? realpathSync(root) : root;
		const workspaceAccess =
			workspace &&
			configuredWorkspaceAccess !== "forbid" &&
			hasWorkspaceWriteGrant(state, workspace)
				? "granted"
				: configuredWorkspaceAccess;
		const localDevelopment =
			builtin &&
			["write", "edit", "apply_patch", "image_export"].includes(tool) &&
			workspaceAccess === "granted" &&
			!!files?.resources.some((resource) => resource.operation === "write");
		const configuredSandboxMode = state.sandboxMode;
		const sandboxMode = root
			? await runtimeSandboxModeSnapshot(configuredSandboxMode, root)
			: { value: configuredSandboxMode.value, current: () => true };
		const ordinaryPatch =
			files?.ordinaryPatch === true &&
			sandboxMode.value === "workspace-write" &&
			state.effectiveEnvironment.sourcePreset === "tui-local" &&
			!adapters.approvalToolAuthority &&
			!adapters.approvalToolEffect;
		const isFullAccessAutoAllow = sandboxMode.value === "full-access";
		const configuredPolicy =
			root &&
			(origin === "parent_agent" || origin === "operator") &&
			state.effectiveEnvironment.sourcePreset === "tui-local" &&
			state.effectiveEnvironment.config.source === "runtime-default" &&
			!adapters.approvalToolAuthority &&
			!adapters.approvalToolEffect &&
			((isFullAccessAutoAllow && !localRead) ||
				registration.kind === "mcp" ||
				(builtin &&
					builtinNames.has(tool) &&
					configurableToolInvocations.has(tool) &&
					!localRead &&
					!localDevelopment))
				? await shellPolicySnapshot(
						state,
						root,
						shellPolicyVersion(state, root),
					)
				: undefined;
		const matchesAllow = (rule: PermissionRule) =>
			matchToolRule(rule, tool, raw, registration.mcp, { mode: "allow" });
		const matchesDeny = (rule: PermissionRule) =>
			matchToolRule(rule, tool, raw, registration.mcp, { mode: "deny" }) ||
			(registration.wrapperToolName !== undefined &&
				matchToolRule(rule, registration.wrapperToolName, raw, undefined, {
					mode: "deny",
				}));
		const allowed = (rule: PermissionRule) =>
			matchesAllow(rule) &&
			localAllowStillCurrent(rule) &&
			(registration.kind !== "mcp" ||
				localAllowPermitsMcpSource(rule, registration.mcp?.source));
		let configuredInvocation = configuredPolicy?.allow.find(allowed);
		const explicitlyDenied =
			deny?.some(matchesDeny) || configuredPolicy?.deny?.some(matchesDeny);
		let expectedPolicyVersion = configuredPolicy?.version;
		const current = () =>
			state.approvalContext() === context &&
			state.sandboxMode === configuredSandboxMode &&
			sandboxMode.current() &&
			adapters.approvalPolicyRevision?.() === policyRevision &&
			(expectedPolicyVersion === undefined ||
				(!!root &&
					shellPolicyVersion(state, root) === expectedPolicyVersion)) &&
			(!configuredInvocation || localAllowStillCurrent(configuredInvocation)) &&
			(files?.current() ?? true) &&
			(extraStillCurrent?.() ?? true);
		const toolAuthority = () => {
			const provided = adapters.approvalToolAuthority?.(registration);
			if (provided) return provided;
			const localResources = files?.resources ?? [];
			return {
				ceiling: [
					{ operation: "invoke", target: registration.name } as const,
					...paidNetwork,
					...localResources.filter(
						(resource) =>
							resource.operation !== "write" || workspaceAccess !== "forbid",
					),
				],
				granted: [
					...(localRead || localDevelopment || configuredInvocation
						? [{ operation: "invoke", target: registration.name } as const]
						: []),
					...localResources.filter(
						(resource) =>
							resource.operation === "read" || workspaceAccess === "granted",
					),
				],
				launchRule: localRead
					? "builtin_operation_v1"
					: localDevelopment && (tool !== "apply_patch" || ordinaryPatch)
						? "builtin_development_v1"
						: configuredInvocation
							? "configured_tool_allow"
							: undefined,
			};
		};
		const check = () => {
			const authority = toolAuthority();
			return {
				valid: !!args,
				owned: registration.kind !== "client" || state.activeRunId !== null,
				registered: true,
				enforceable: files?.enforceable ?? true,
				explicitDeny: explicitlyDenied
					? "legacy_deny_rule"
					: tool !== "read" &&
							adapters.approvalToolAuthority &&
							builtinReads.has("read") &&
							files?.resources.some(
								({ operation, target }) =>
									operation === "read" && !readAuthority("read", target),
							)
						? "outside_read_authority"
						: undefined,
				profile: (registration.paidExternal
					? "host_managed"
					: localRead
						? "investigation"
						: builtin
							? "development"
							: "host_managed") as ExecutionProfile,
				requested: [
					target,
					...(files?.resources ?? []),
					...paidNetwork,
					...effectResources,
				],
				...(registration.paidExternal || effectKind === "external_update"
					? { humanOnly: "external_mutation" as const }
					: {}),
				...(effectKind === "dependency_read"
					? { reviewCategory: "dependency_read" as const }
					: {}),
				ceiling:
					sandboxMode.value === "readonly"
						? authority.ceiling.filter(({ operation }) => operation !== "write")
						: authority.ceiling,
				granted: authority.granted,
				opaque: opaque && !authority.launchRule,
				launchRule: authority.launchRule,
				...(isFullAccessAutoAllow ? { fullAccessAutoAllow: true } : {}),
			};
		};
		return {
			tool,
			builtin,
			isFullAccessAutoAllow,
			context,
			owner,
			generation,
			root,
			workspace,
			workspaceAccess,
			configuredPolicy,
			matchesDeny,
			allowed,
			explicitlyDenied,
			getConfiguredInvocation: () => configuredInvocation,
			updateSavedInvocation: (version: string, saved: PermissionRule): void => {
				expectedPolicyVersion = version;
				configuredInvocation = saved;
			},
			current,
			check,
		};
	};
	const preflightImmediate = async (
		registration: Registration,
		origin: ApprovalOrigin,
		raw: string,
		files: BoundFiles | undefined,
		signal?: AbortSignal,
	): Promise<boolean> => {
		if (signal?.aborted) return false;
		const evaluated = await prepareApprovalEvaluation(
			registration,
			origin,
			raw,
			files,
		);
		if (signal?.aborted || !evaluated.current()) return false;
		return routeApproval(evaluated.check()).kind === "immediate";
	};
	const dispatch = async <T>(
		registration: Registration,
		origin: ApprovalOrigin,
		raw: string,
		ctx: ToolContext,
		execute: (consume: () => void) => T | Promise<T>,
		files?: BoundFiles,
		extraStillCurrent?: () => boolean,
	): Promise<T> => {
		const evaluated = await prepareApprovalEvaluation(
			registration,
			origin,
			raw,
			files,
			extraStillCurrent,
		);
		const {
			tool,
			builtin,
			isFullAccessAutoAllow,
			context,
			owner,
			generation,
			root,
			workspace,
			workspaceAccess,
			configuredPolicy,
			matchesDeny,
			allowed,
			explicitlyDenied,
			current,
			check,
		} = evaluated;
		const workspaceGrant =
			workspace &&
			workspaceAccess === "confirm" &&
			builtin &&
			origin === "parent_agent" &&
			state.effectiveEnvironment.sourcePreset === "tui-local" &&
			!adapters.approvalToolAuthority &&
			(tool === "write" || tool === "edit" || tool === "apply_patch") &&
			files?.resources.length &&
			files.resources.every(
				({ operation, target }) =>
					operation === "write" && isWithin(workspace, target),
			)
				? runtimeWorkspaceGrant(state, workspace, owner)
				: undefined;
		let save:
			| { description: string; rememberProject: () => Promise<void> }
			| undefined;
		if (
			!isFullAccessAutoAllow &&
			configuredPolicy &&
			builtin &&
			root &&
			!explicitlyDenied &&
			!evaluated.getConfiguredInvocation() &&
			!files?.resources.length
		) {
			const project = realpathSync(root);
			const store = new ProjectsPolicyStore();
			const writable = await store.verifyProjectModeWritable(project).then(
				() => true,
				() => false,
			);
			if (writable)
				save = {
					description: `Remember ${tool} for this workspace in your personal permissions.`,
					rememberProject: async () => {
						await store.updateRememberedTool(project, tool, true, () => {
							if (ctx.signal?.aborted || !current())
								throw new Error("approval_expired");
						});
						const version = shellPolicyVersion(state, root);
						const latest = await shellPolicySnapshot(state, root, version);
						const saved = latest.allow.find(allowed);
						if (latest.deny?.some(matchesDeny) || !saved)
							throw new Error("approval_expired");
						evaluated.updateSavedInvocation(version, saved);
					},
				};
		}
		return dispatcher.dispatch({
			request: {
				id: randomUUID(),
				owner,
				origin,
				subject: tool,
				registration: registration.id,
				input: raw,
				authorityVersion: String(state.approvalAuthorityGeneration),
				intentVersion: context,
				connectionGeneration: String(generation),
				runId: state.activeRunId ?? undefined,
			},
			evaluate: check,
			stillCurrent: current,
			...(save ? { save } : {}),
			preview: () => previewInvocation(tool, raw, builtin, registration.mcp),
			...(workspaceGrant ? { grantSession: workspaceGrant } : {}),
			signal: state.approvalSignal(ctx.signal),
			execute,
			deferConsumption: files?.deferConsumption,
			...(ctx.recordApprovalWaitMs
				? { onApprovalWaitMs: ctx.recordApprovalWaitMs }
				: {}),
		});
	};
	const authorize = async (
		origin: ApprovalOrigin,
		call: Parameters<ToolPermissionHook>[0],
		raw: string,
		ctx: ToolContext,
	) => {
		const name = call.function.name;
		const bound = internalCalls.get(ctx);
		if (
			bound
				? bound.registration.name !== name
				: name !== "task_spawn" || !builtinNames.has(name)
		) {
			const decision = {
				decision: "deny" as const,
				reason: "unregistered_tool",
			};
			return {
				...decision,
				display: buildPermissionDeniedDisplay(name, decision),
			};
		}
		try {
			const decision = await dispatch(
				bound?.registration ?? {
					id: `internal/${name}/1`,
					name,
					kind: "builtin",
				},
				origin,
				raw,
				ctx,
				() => ({ decision: "allow" as const }),
				bound?.files,
			);
			if (decision.decision === "allow" && name !== "task_spawn") {
				markToolExecutionStarted(ctx);
			}
			return decision;
		} catch (error) {
			if (error instanceof ToolPermissionDenied) {
				return error.decision.display
					? error.decision
					: {
							...error.decision,
							display: buildPermissionDeniedDisplay(name, error.decision),
						};
			}
			throw error;
		}
	};
	const resolveInvocationFiles = async (
		mode: "execute" | "preflight",
		tool: Tool,
		kind: Registration["kind"],
		patchUsesRegisteredHandler: boolean,
		invocationInput: string,
		context?: ToolContext,
		operatorId?: string,
	): Promise<{ files?: BoundFiles; ctx?: ToolContext }> => {
		const scope =
			builtinNames.has(tool.name) && kind === "builtin" && sandboxKey
				? fileRequests(tool.name, invocationInput)
				: [];
		if (!scope.length || !sandboxKey) {
			return { ctx: context };
		}
		if (mode === "execute" && !context) {
			throw new Error("Missing execution context for file binding");
		}
		const sandbox = context
			? await context.resolve(sandboxKey)
			: await sandboxKey.create();
		const selected = scope.map((entry) =>
			sandbox.selectFile(
				entry.operand,
				entry.access,
				entry.patchKind === "delete" || entry.patchKind === "move",
			),
		);
		const patchPreview =
			patchUsesRegisteredHandler &&
			selected.every(({ access }) => access === "read");
		if (
			patchPreview &&
			sandbox.sandboxMode !== "full-access" &&
			selected.some(({ target }) => !isWithin(sandbox.rootDir, target))
		)
			throw new Error("Patch preview path escapes the workspace");
		const ordinaryPatch =
			patchUsesRegisteredHandler &&
			sandbox.hasResourceProtection &&
			scope.every(({ patchKind }, index) =>
				patchKind === "add"
					? selected[index].identity === null
					: patchKind === "update" && selected[index].identity !== null,
			);
		if (
			patchUsesRegisteredHandler &&
			sandbox.hasResourceProtection &&
			!patchPreview
		)
			checkPatchTargetsAreIndependent(selected);
		const bound = mode === "execute" ? sandbox.bindFiles(selected) : undefined;
		const needsDirectoryMutation = scope.some(
			(entry, index) =>
				entry.requiresDirectoryMutation ||
				(entry.access === "write" && selected[index].identity === null),
		);
		const enforceable =
			!needsDirectoryMutation ||
			(mode === "execute" && sandbox.supportsDirectoryMutation());
		const files: BoundFiles = {
			current: () =>
				mode === "preflight" ? true : (bound?.fileBindingsCurrent() ?? false),
			resources: selected.map(({ target, access }) => ({
				operation: access,
				target,
			})),
			enforceable,
			...(patchUsesRegisteredHandler
				? {
						deferConsumption: true,
						ordinaryPatch,
						patchPreview,
					}
				: {}),
		};
		if (mode === "preflight" || !context || !bound) {
			return { files };
		}
		const nextCtx: ToolContext = {
			...context,
			resolve: <T>(key: DependencyKey<T>) =>
				key === sandboxKey ? Promise.resolve(bound as T) : context.resolve(key),
		};
		if (operatorId) setOperatorContext(nextCtx, operatorId);
		return { files, ctx: nextCtx };
	};
	const wrap = (
		tool: Tool,
		kind: Registration["kind"],
		internal = false,
	): Tool => {
		const builtinPatch = kind === "builtin" && isBuiltinApplyPatch(tool);
		const mcpIdentity = kind === "mcp" ? getMcpToolIdentity(tool) : undefined;
		const registration: Registration = Object.freeze({
			id: randomUUID(),
			name: tool.name,
			kind,
			...(mcpIdentity
				? {
						mcp: Object.freeze({
							serverId: mcpIdentity.serverId,
							toolName: mcpIdentity.toolName,
							source: mcpIdentity.serverSource,
						}),
					}
				: {}),
			...(kind === "client" && isNativeTuiClientTool(tool)
				? { nativeClientUi: true as const }
				: {}),
			...(kind === "builtin" &&
			internal &&
			(tool.name === "decision" || tool.name === "image_generate")
				? { paidExternal: true as const }
				: {}),
		});
		if (
			kind === "builtin" &&
			(tool.name === "read" || tool.name === "read_line")
		)
			builtinReads.set(tool.name, registration);
		const wrapped: Tool = {
			...tool,
			async executeRaw(raw, context) {
				const operatorId = getOperatorContext(context);
				const invocationContext = state.approvalContext();
				context.signal?.throwIfAborted();
				const prepared = prepareToolInvocation(tool, raw);
				if (!prepared) tool.validateRaw?.(raw);
				const patchUsesRegisteredHandler =
					builtinPatch && prepared !== undefined;
				const invocationInput = prepared
					? serializeApprovalInput(prepared.input)
					: raw;
				const parentRunId = operatorId ? null : state.activeRunId;
				const hasPreHooks =
					lifecycleHooks?.hasPreHooksForTool(tool.name) === true;
				const hasPostHooks =
					lifecycleHooks?.hasPostHooksForTool(tool.name) === true;
				const toolUseId =
					hasPreHooks || hasPostHooks ? randomUUID() : undefined;
				let preHookCheck:
					| { policyRoot?: string; prePolicyVersion?: string }
					| undefined;
				if (lifecycleHooks && hasPreHooks && toolUseId) {
					preHookCheck = await runPreToolHookGate({
						state,
						lifecycleHooks,
						deny,
						toolName: tool.name,
						toolKind: kind,
						mcpContext: registration.mcp,
						wrapperToolName: registration.wrapperToolName,
						toolUseId,
						invocationInput,
						operatorId,
						parentRunId,
						signal: context.signal,
					});
				}
				const resolved = await resolveInvocationFiles(
					"execute",
					tool,
					kind,
					patchUsesRegisteredHandler,
					invocationInput,
					context,
					operatorId,
				);
				let ctx = resolved.ctx ?? context;
				const files = resolved.files;
				if (
					state.approvalContext() !== invocationContext ||
					context.signal?.aborted ||
					(preHookCheck?.prePolicyVersion !== undefined &&
						preHookCheck.policyRoot &&
						shellPolicyVersion(state, preHookCheck.policyRoot) !==
							preHookCheck.prePolicyVersion)
				)
					throw new Error("approval_expired");

				let executed = false;
				const execStartedAt = performance.now();
				const runPostHook = async (
					toolResponse: string,
					isError: boolean,
				): Promise<string | undefined> => {
					if (
						!lifecycleHooks ||
						!toolUseId ||
						!hasPostHooks ||
						context.signal?.aborted
					) {
						return undefined;
					}
					const outcome = await lifecycleHooks.afterTool(
						{
							toolUseId,
							toolName: tool.name,
							toolKind: kind,
							actor: operatorId ? "operator" : "parent",
							rawArgs: invocationInput,
							toolResponse,
							isError,
							durationMs: Math.max(
								0,
								Math.round(performance.now() - execStartedAt),
							),
							sandboxMode:
								state.appliedSandboxMode?.value ?? state.sandboxMode.value,
							sessionId: state.sessionId,
							runId: parentRunId,
						},
						context.signal,
					);
					return outcome.feedback;
				};

				const runInner = async (): Promise<ToolResult> => {
					if (internal) {
						// This exact handler has its own gate and receives the bound operands.
						// `executed` is marked true only after the internal admission gate admits the call.
						ctx = { ...ctx };
						if (operatorId) setOperatorContext(ctx, operatorId);
						internalCalls.set(ctx, { registration, files });
						executionStartedCallbacks.set(ctx, () => {
							executed = true;
						});
						return prepared ? prepared.execute(ctx) : tool.executeRaw(raw, ctx);
					}
					return dispatch(
						registration,
						operatorId ? "operator" : "parent_agent",
						invocationInput,
						ctx,
						(consume) => {
							if (patchUsesRegisteredHandler && files?.deferConsumption) {
								bindPatchAdmission(ctx, () => {
									executed = true;
									consume();
								});
							} else {
								executed = true;
							}
							return prepared
								? prepared.execute(ctx)
								: tool.executeRaw(raw, ctx);
						},
						files,
					);
				};

				try {
					const result = await runInner();
					const feedback = hasPostHooks
						? await runPostHook(extractToolResponseForHook(tool, result), false)
						: undefined;
					return feedback && !operatorId
						? appendHookFeedbackToToolResult(result, feedback)
						: result;
				} catch (error) {
					const normalizedError =
						error instanceof ToolPermissionDenied && !error.decision.display
							? new ToolPermissionDenied({
									...error.decision,
									display: buildPermissionDeniedDisplay(
										tool.name,
										error.decision,
									),
								})
							: error;
					if (
						normalizedError instanceof ToolPermissionDenied &&
						normalizedError.decision.stop_turn &&
						!operatorId &&
						parentRunId !== null &&
						state.activeRunId === parentRunId
					) {
						state.stopTurnRunId = parentRunId;
					}
					const wrappedError = await runPostToolHookOnError({
						error: normalizedError,
						executed,
						operatorId,
						signal: context.signal,
						runPostHook,
					});
					if (wrappedError) throw wrappedError;
					throw normalizedError;
				}
			},
		};
		// Only verified built-ins propagate concurrency classifiers into the
		// Agent scheduling policy (which runs exclusively for parent_agent turns).
		// Tools matching an enabled lifecycle hook remain exclusive so Pre/Post hooks
		// run sequentially without racing concurrent tool executions.
		// If policy/context mutates between preflight and execution (TOCTOU),
		// `executeRaw` still re-evaluates full admission and `requestUiConfirm`
		// serializes any fallback modal dialog.
		const hasLifecycleHooks =
			lifecycleHooks?.hasHooksForTool(tool.name) === true;
		if (!hasLifecycleHooks) {
			if (kind === "builtin" && builtinNames.has(tool.name) && !internal) {
				propagateBuiltinToolConcurrency(tool, wrapped, async (raw, ctx) => {
					if (ctx.signal?.aborted) return false;
					try {
						const prepared = prepareToolInvocation(tool, raw);
						if (!prepared) tool.validateRaw?.(raw);
						const invocationInput = prepared
							? serializeApprovalInput(prepared.input)
							: raw;
						const { files } = await resolveInvocationFiles(
							"preflight",
							tool,
							kind,
							builtinPatch && prepared !== undefined,
							invocationInput,
						);
						return await preflightImmediate(
							registration,
							"parent_agent",
							invocationInput,
							files,
							ctx.signal,
						);
					} catch {
						// Preflight errors fail closed so the call runs exclusively.
						return false;
					}
				});
			} else if (
				kind === "builtin" &&
				builtinNames.has(tool.name) &&
				internal &&
				tool.name === "shell"
			) {
				// `shell` is an internal-approval built-in whose own `authorizeShell.classifyConcurrency`
				// performs the full side-effect-free `routeApproval(...).kind === "immediate"` preflight.
				propagateBuiltinToolConcurrency(tool, wrapped);
			}
		}
		securedTools.add(wrapped);
		return wrapped;
	};
	const dispatchChildFile = async <T>(
		owner: string,
		workspace: ChildWorkspaceBinding,
		name: "write" | "edit",
		raw: string,
		ctx: ToolContext,
		bound: SandboxContext,
		selected: FileSelection,
		execute: (consume: () => void) => T | Promise<T>,
	): Promise<T> => {
		const binding = bindChildWorkspace(
			state,
			owner,
			workspace,
			verifyWorktreeLease,
		);
		const configuredMode = state.sandboxMode;
		const [policy, resources, mode] = await Promise.all([
			binding.policy(),
			binding.resources(),
			runtimeSandboxModeSnapshot(configuredMode, binding.parentRoot),
		]);
		if (
			bound.rootDir !== binding.root ||
			mode.value === "readonly" ||
			bound.sandboxMode === "readonly" ||
			(bound.sandboxMode === "full-access" && mode.value !== "full-access") ||
			selected.access !== "write" ||
			policy.deny.some((rule) => matchToolRule(rule, name, raw))
		)
			throw new Error("Delegated file permission denied");
		const effectiveChildMode =
			mode.value === "full-access" &&
			bound.sandboxMode === "full-access" &&
			!binding.isolated
				? "full-access"
				: "workspace-write";
		const current = () =>
			state.sandboxMode === configuredMode &&
			mode.current() &&
			binding.current() &&
			bound.fileBindingsCurrent();
		if (!current() || ctx.signal?.aborted) throw new Error("approval_expired");
		const protectedSandbox = await SandboxContext.create(binding.root, {
			sandboxMode: effectiveChildMode,
			protectResources: true,
			requireExistingRoot: true,
			extraProtectedPaths: resources.protectedPaths,
			extraReadOnlyPaths: resources.readOnlyPaths,
		});
		if (
			!current() ||
			protectedSandbox.resolvePath(selected.operand, "write") !==
				selected.target
		)
			throw new Error("approval_expired");
		return dispatch(
			{ id: `builtin/child/${name}/1`, name, kind: "builtin" },
			"child_agent",
			raw,
			ctx,
			execute,
			{
				current,
				workspace: binding.root,
				resources: [{ operation: selected.access, target: selected.target }],
				enforceable:
					selected.identity !== null || bound.supportsDirectoryMutation(),
				deferConsumption: true,
			},
		);
	};
	const readAuthority = (
		name: "read" | "read_line",
		target: string,
	): boolean => {
		const registration = builtinReads.get(name);
		if (!registration) return false;
		const authority = adapters.approvalToolAuthority?.(registration);
		return (
			!authority ||
			[
				{ operation: "invoke", target: name } as const,
				{ operation: "read", target } as const,
			].every(
				(resource) =>
					coversApprovalResource(authority.ceiling, resource) &&
					coversApprovalResource(authority.granted, resource),
			)
		);
	};
	const authorizeMcpInvocation = async <T>(params: {
		serverId: string;
		toolName: string;
		publicName: string;
		serverSource?: "global" | "project";
		rawArgs: string;
		wrapperToolName?: string;
		stillCurrent?: () => boolean;
		ctx: ToolContext;
		execute: () => T | Promise<T>;
	}): Promise<T> => {
		const {
			serverId,
			toolName,
			publicName,
			serverSource,
			rawArgs,
			wrapperToolName,
			stillCurrent,
			ctx,
			execute,
		} = params;
		const operatorId = getOperatorContext(ctx);
		ctx.signal?.throwIfAborted();
		const registration: Registration = Object.freeze({
			id: `mcp/${serverId}/${toolName}/1`,
			name: publicName,
			kind: "mcp",
			mcp: Object.freeze({
				serverId,
				toolName,
				...(serverSource ? { source: serverSource } : {}),
			}),
			...(wrapperToolName ? { wrapperToolName } : {}),
		});
		return dispatch(
			registration,
			operatorId ? "operator" : "parent_agent",
			rawArgs,
			ctx,
			() => {
				markToolExecutionStarted(ctx);
				return execute();
			},
			undefined,
			stillCurrent,
		);
	};
	return Object.assign(authorize, {
		wrap,
		dispatchChildFile,
		readAuthority,
		authorizeMcpInvocation,
	});
};
