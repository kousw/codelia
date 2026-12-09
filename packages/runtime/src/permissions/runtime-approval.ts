import { realpathSync } from "node:fs";
import path from "node:path";
import type { ToolCallConcurrency } from "@codelia/core";
import type { SandboxMode } from "@codelia/shared-types";
import { resolveShellConfig } from "../config";
import { debugLog, log } from "../logger";
import {
	ensureRuntimeShellSnapshot,
	supportsShellSnapshot,
} from "../rpc/shell-snapshot";
import { requestUiPick } from "../rpc/ui-requests";
import type { RuntimeState } from "../runtime-state";
import { createDirectoryMutationBroker } from "../sandbox/file-mutations";
import { helperAdditionalWritePaths } from "../sandbox/helper-binary";
import { runtimeSandboxModeSnapshot } from "../sandbox/mode";
import { isWithin } from "../utils/paths";
import { runWorktreeSetupCommand } from "../worktree/setup";
import {
	bindChildWorkspace,
	type VerifyWorktreeLease,
} from "./child-workspace";
import {
	ApprovalDispatcher,
	type ApprovalService,
	type SessionGrant,
} from "./dispatch";
import { LaunchRuleStore } from "./launch-rules";
import { LinuxMxcBackend } from "./linux-mxc-backend";
import { runtimeLocalAutoReview } from "./local-reviewer";
import {
	localShellInstallPaths,
	protectsAdditionalWritePaths,
	standaloneInstallPaths,
} from "./local-shell-installation";
import { NETWORK_CEILING_ANY } from "./network-egress";
import { shellPolicySnapshot, shellPolicyVersion } from "./policy-index";
import { reviewDiagnosticText } from "./review-failure";
import { isUnsandboxedShellResource } from "./route";
import { runtimeResourcePolicy } from "./runtime-resource-policy";
import {
	createShellAuthorizer,
	defaultShellAuthority,
	type ShellApprovalInput,
	type ShellAuthorizer,
	type ShellConcurrencyInput,
} from "./shell-approval";
import {
	directoryIdentity,
	MacSeatbeltBackend,
	mxcAdditionalWriteLauncherPaths,
	selectProtectedShellBackend,
	shellBinPaths,
	UserShellBackend,
	workspacePathProtection,
} from "./shell-backend";

export const parseLinuxShellBackend = (
	raw = process.env.CODELIA_LINUX_SHELL_BACKEND,
): "mxc" | "gvisor" | null => {
	if (raw === undefined || raw === "" || raw === "mxc") return "mxc";
	if (raw === "gvisor") return "gvisor";
	return null;
};

export const runtimeShellBackend = (
	{ sourcePreset, adapters }: RuntimeState["effectiveEnvironment"],
	mode: SandboxMode = "workspace-write",
) => {
	if (
		mode === "full-access" &&
		sourcePreset === "tui-local" &&
		!adapters.shellProtectionBackend
	) {
		return new UserShellBackend();
	}
	const linuxBackend = parseLinuxShellBackend();
	if (
		process.platform === "linux" &&
		!adapters.shellProtectionBackend &&
		linuxBackend === null
	) {
		return undefined;
	}
	return selectProtectedShellBackend({
		macBackend:
			process.env.CODELIA_MAC_SHELL_BACKEND === "mxc" ? "mxc" : "seatbelt",
		linuxBackend: linuxBackend ?? "mxc",
		allowStandard: sourcePreset === "tui-local",
		adapter: adapters.shellProtectionBackend,
	});
};

export const configuredWorkspaceWrite = (
	state: RuntimeState,
	mode: SandboxMode = state.sandboxMode.value,
): "forbid" | "confirm" | "granted" =>
	mode === "readonly"
		? "forbid"
		: (state.effectiveEnvironment.adapters.approvalShellAuthority
				?.workspaceWrite ?? "granted");

const workspaceGrants = new WeakMap<RuntimeState, Map<string, string>>();
export const hasWorkspaceWriteGrant = (
	state: RuntimeState,
	workspace: string,
): boolean =>
	workspaceGrants.get(state)?.get(state.sessionId ?? "operator") === workspace;
export const removeWorkspaceWriteGrant = (
	state: RuntimeState,
	workspace: string,
): boolean => {
	if (!hasWorkspaceWriteGrant(state, workspace)) return false;
	const removed =
		workspaceGrants.get(state)?.delete(state.sessionId ?? "operator") === true;
	if (removed) {
		state.reviseApprovalAuthority();
	}
	return removed;
};

export const runtimeWorkspaceGrant = (
	state: RuntimeState,
	workspace: string,
	owner: string,
): SessionGrant => ({
	description: `Workspace writes under ${workspace} for this session.`,
	commit: () => {
		const grants = workspaceGrants.get(state) ?? new Map<string, string>();
		grants.set(owner, workspace);
		workspaceGrants.set(state, grants);
	},
});

const ruleStores = new WeakMap<RuntimeState, LaunchRuleStore>();
export const runtimeLaunchRules = (state: RuntimeState): LaunchRuleStore => {
	const existing = ruleStores.get(state);
	if (existing) return existing;
	const store =
		state.effectiveEnvironment.adapters.approvalLaunchRuleStore ??
		new LaunchRuleStore();
	ruleStores.set(state, store);
	return store;
};

const confirmationReasons: Readonly<Record<string, string>> = {
	additional_resources: "This request needs access that has not been granted.",
	unsandboxed_escalation:
		"The agent asked to run this one command outside the sandbox, with your login user's files, credentials, environment and network.",
	destructive: "This operation can destroy or replace existing state.",
	external_mutation:
		"This operation can change external state or contact another service.",
	policy_change: "Only a user can change this permission.",
	interactive_stdin: "Further input could change what the process runs.",
	indirect_execution:
		"This command can select or evaluate additional code that was not analyzed.",
	unbound_working_directory:
		"The working directory for subsequent commands could not be bound to this workspace.",
	opaque_invocation:
		"The runtime could not resolve all of this invocation's operations.",
	review_denied: "Auto approve declined this command.",
	review_not_delegated: "Auto approve is unavailable for this request.",
	review_evidence_unavailable:
		"The runtime could not provide enough shareable evidence for Auto approve.",
	review_unavailable: "Auto approve did not return a usable decision.",
	review_inconclusive:
		"Auto approve could not determine whether this command fits your request.",
	ask_user: "Auto approve asks you to decide this request.",
	no_launch_rule: "No existing launch permission covers this operation.",
};

const dispatchers = new WeakMap<RuntimeState, ApprovalDispatcher>();

export const runtimeApprovalDispatcher = (
	state: RuntimeState,
): ApprovalDispatcher => {
	const cached = dispatchers.get(state);
	if (cached) return cached;
	const adapters = state.effectiveEnvironment.adapters;
	const confirmation: ApprovalService = adapters.approvalService ?? {
		available: () => !!state.uiCapabilities?.supports_structured_approval,
		confirm: async (request, signal) => {
			// Only the shell authorizer sets `escalation`; a host tool whose name
			// resembles the unsandboxed resource must not inherit its labels.
			const unsandboxed =
				request.escalation === "unsandboxed" &&
				request.subject === "shell" &&
				request.route.additional.some(isUnsandboxedShellResource);
			const labels = {
				allow_once: unsandboxed
					? "Run once without sandbox"
					: request.shellStage
						? "Run once"
						: "Allow once",
				setup_allowance: "Always allow…",
				deny_continue: request.shellStage ? "Skip" : "Deny and continue",
				deny_stop: "Deny and stop turn",
				save_session: request.shellStage
					? "Save for this session and run"
					: "Allow and save for this session",
				save_project: request.shellStage
					? "Save for this workspace and run"
					: "Allow and save for this project",
				grant_session: "Allow workspace writes for this session",
			} as const;
			const reason = request.reviewDiagnostic
				? reviewDiagnosticText(request.reviewDiagnostic)
				: (confirmationReasons[
						request.reviewFallback ??
							(unsandboxed ? "unsandboxed_escalation" : request.route.reason)
					] ?? "This operation requires your confirmation.");
			const shell = request.subject === "shell";
			const splitShellPreview = (): [string, string | undefined] => {
				const separator = request.preview.indexOf("\n\n");
				if (separator === -1) return [request.preview, undefined];
				return [
					request.preview.slice(0, separator),
					request.preview.slice(separator + 2),
				];
			};
			const [shellCommandBlock, shellDetailBlock] = shell
				? splitShellPreview()
				: ["", undefined];
			const explanationLines = [
				...(request.justification
					? [`Agent reason: ${request.justification}`]
					: []),
				`Reason: ${
					request.reviewReason
						? `${reason} Reviewer explanation: ${request.reviewReason}`
						: reason
				}`,
				...(request.reviewWithheldForPrivacy
					? ["Review evidence stayed local. Decide this request once."]
					: []),
				...(request.shellStage === "unavailable"
					? ["A reusable rule could not be prepared for this command."]
					: []),
			];
			const preview = shell
				? [
						...(request.shellStage === "rule" && request.saveDescription
							? [`Future allowance: ${request.saveDescription}`, ""]
							: []),
						`Command: ${shellCommandBlock}`,
						"",
						...explanationLines,
						"",
						...(shellDetailBlock ? [shellDetailBlock] : []),
						`Execution profile: ${request.route.profile}`,
						...request.route.additional.map(
							({ operation, target }) => `Once only: ${operation} ${target}`,
						),
						`Expires: ${new Date(request.expiresAt).toISOString()}`,
					].join("\n")
				: [
						...(request.shellStage === "rule" && request.saveDescription
							? [`Future allowance: ${request.saveDescription}`, ""]
							: []),
						...explanationLines,
						request.preview,
						`Execution profile: ${request.route.profile}`,
						...request.route.additional.map(
							({ operation, target }) => `Once only: ${operation} ${target}`,
						),
						`Expires: ${new Date(request.expiresAt).toISOString()}`,
					].join("\n");
			const promptTitle =
				request.shellStage === "rule"
					? "Save this command allowance?"
					: unsandboxed
						? request.protectedPathsEnforced === false
							? "Run shell without sandbox? (protected paths not enforced)"
							: "Run shell without sandbox?"
						: `Approve ${request.subject}?`;
			if (request.origin !== "child_agent") {
				void state.hookRunner?.emitNotification({
					notificationType: "permission_prompt",
					title: promptTitle,
					message: preview,
					toolName: request.subject,
					sandboxMode:
						state.appliedSandboxMode?.value ?? state.sandboxMode.value,
					sessionId: state.sessionId,
					runId: request.origin === "mcp_service" ? null : state.activeRunId,
				});
			}
			const reply = await requestUiPick(
				state,
				{
					run_id:
						request.origin === "mcp_service"
							? undefined
							: (state.activeRunId ?? undefined),
					title: promptTitle,
					message: preview,
					approval: true,
					...(request.shellStage !== "rule"
						? { approval_subject: request.subject }
						: {}),
					...(unsandboxed
						? {
								escalation: "unsandboxed" as const,
								...(request.protectedPathsEnforced === false
									? { protected_paths_enforced: false }
									: {}),
							}
						: {}),
					items: request.choices.map((choice) => ({
						id: `${request.requestId}/${choice}`,
						label: labels[choice],
						...(choice.startsWith("save_") && request.shellStage !== "rule"
							? { detail: request.saveDescription }
							: {}),
					})),
				},
				signal,
			);
			if (!Array.isArray(reply?.ids) || reply.ids.length !== 1) return null;
			const choice = request.choices.find(
				(candidate) => reply.ids[0] === `${request.requestId}/${candidate}`,
			);
			return choice ? { requestId: request.requestId, choice } : null;
		},
	};
	const dispatcher = new ApprovalDispatcher({
		confirmation,
		review:
			adapters.approvalReviewer ??
			(state.effectiveEnvironment.sourcePreset === "tui-local"
				? runtimeLocalAutoReview(state).adapter
				: undefined),
		audit: (entry) => {
			state.recordAutoReviewFailure(entry);
			debugLog(`approval ${JSON.stringify(entry)}`);
			if (entry.state === "save_failed")
				log("The tool was approved once. The launch rule could not be saved.");
			try {
				adapters.approvalAudit?.(entry);
			} catch {
				/* Audit failures do not alter execution. */
			}
		},
	});
	dispatchers.set(state, dispatcher);
	return dispatcher;
};

export const runtimeFileMutations = async (
	state: RuntimeState,
	root: string,
	mode: SandboxMode = state.sandboxMode.value,
) => {
	if (mode === "readonly") return undefined;
	const environment = state.effectiveEnvironment;
	const adapters = environment.adapters;
	const backend = runtimeShellBackend(environment, mode);
	if (!backend) return undefined;
	const workspace = realpathSync(root);
	const resourcePolicy = await runtimeResourcePolicy(state, workspace);
	return createDirectoryMutationBroker({
		backend,
		useFixedSeatbelt: !adapters.shellProtectionBackend,
		resolveProtection: () =>
			Object.freeze({
				profile: mode === "full-access" ? "full-access" : "development",
				root: workspace,
				cwd: workspace,
				writeRoots: Object.freeze([workspace]),
				stdin: "pipe",
				...workspacePathProtection(
					workspace,
					resourcePolicy.protectedPaths,
					[],
					mode,
					false,
					resourcePolicy.readOnlyPaths,
				),
				binPaths: shellBinPaths(adapters.shellPath),
			}),
	});
};

const bindShellDirectory = (requested: string) => {
	const resolved = realpathSync(requested);
	const identity = directoryIdentity(resolved);
	return {
		resolved,
		current: () => {
			try {
				return (
					realpathSync(requested) === resolved &&
					directoryIdentity(resolved) === identity
				);
			} catch {
				return false;
			}
		},
	};
};

/**
 * One-command unsandboxed escalation runs as the login user. Only the local TUI
 * host without custom shell/approval adapters or operator protected paths
 * permits it.
 */
export const supportsRuntimeShellEscalation = (
	environment: RuntimeState["effectiveEnvironment"],
	service: boolean,
	hostProtectedPaths: readonly string[],
): boolean =>
	environment.sourcePreset === "tui-local" &&
	!service &&
	!environment.adapters.shellProtectionBackend &&
	!environment.adapters.approvalService &&
	!environment.adapters.approvalShellAuthority &&
	!environment.adapters.approvalReviewer &&
	!environment.adapters.approvalShellSource &&
	!environment.adapters.approvalRequireAnalysis &&
	!environment.adapters.approvalLaunchRuleStore &&
	hostProtectedPaths.length === 0;

/** Bind worktree setup to the same host configuration as ordinary runtime shell launches. */
export function runRuntimeWorktreeSetup(
	environment: RuntimeState["effectiveEnvironment"],
	options: Pick<
		Parameters<typeof runWorktreeSetupCommand>[0],
		| "worktreeRoot"
		| "baseSha"
		| "setupCommand"
		| "confirm"
		| "storage"
		| "signal"
	>,
) {
	const { adapters } = environment;
	const hostProtectedPaths = adapters.approvalProtectedPaths ?? [];
	const allowHostEscalation = supportsRuntimeShellEscalation(
		environment,
		false,
		hostProtectedPaths,
	);
	return runWorktreeSetupCommand({
		...options,
		backend: runtimeShellBackend(environment, "workspace-write"),
		shellPath: adapters.shellPath,
		hostProtectedPaths,
		hostReadOnlyPaths: adapters.approvalLaunchRuleStore
			? [adapters.approvalLaunchRuleStore.directory]
			: [],
		readLocalPolicy: environment.sourcePreset === "tui-local",
		allowHostEscalation,
		hostEscalationBackend: allowHostEscalation
			? new UserShellBackend()
			: undefined,
	});
}

export const authorizeRuntimeShell = (
	state: RuntimeState,
	verifyWorktreeLease?: VerifyWorktreeLease,
): ShellAuthorizer => {
	const prepare = async <TInput extends ShellApprovalInput>(
		input: TInput,
		mode: "execute" | "preflight",
	): Promise<
		| {
				authorizer: ShellAuthorizer;
				resolvedInput: TInput;
		  }
		| undefined
	> => {
		const requestedRoot = state.runtimeSandboxRoot ?? state.runtimeWorkingDir;
		if (!requestedRoot) throw new Error("sandbox_unavailable");
		const environment = state.effectiveEnvironment;
		const service = input.origin === "mcp_service";
		const child =
			input.origin === "child_agent"
				? bindChildWorkspace(
						state,
						input.owner ?? "",
						input.childWorkspace,
						verifyWorktreeLease,
					)
				: undefined;
		const boundCwd =
			service || child ? bindShellDirectory(input.cwd) : undefined;
		if (
			child &&
			boundCwd &&
			(input.escalation ||
				input.pty ||
				input.additionalWriteRoots?.length ||
				input.networkAllowDomains?.length ||
				!isWithin(child.root, boundCwd.resolved))
		)
			throw new Error("Delegated shell permission denied");
		// Resolve both directory operands before any policy lookup can suspend.
		const serviceRoot = service ? bindShellDirectory(requestedRoot) : undefined;
		const root = child?.root ?? serviceRoot?.resolved ?? requestedRoot;
		const scope = service ? "workspace" : "session";
		const context = () => {
			if (
				environment !== state.effectiveEnvironment ||
				child?.current() === false ||
				serviceRoot?.current() === false ||
				boundCwd?.current() === false
			)
				return null;
			return state.approvalContext(scope);
		};
		const snapshot = context();
		if (snapshot === null) throw new Error("approval_expired");
		const receiptScope = state.approvalReceiptScope(scope);
		const signal = state.approvalSignal(input.signal, scope);
		const adapters = environment.adapters;
		const configuredMode = state.sandboxMode;
		const effectiveMode = await runtimeSandboxModeSnapshot(
			configuredMode,
			child?.parentRoot ?? root,
		);
		const modeRank = (mode: SandboxMode): number =>
			mode === "readonly" ? 0 : mode === "workspace-write" ? 1 : 2;
		const childCeiling: SandboxMode | undefined =
			input.origin === "child_agent"
				? child?.isolated
					? input.childSandboxCeiling === "readonly"
						? "readonly"
						: "workspace-write"
					: (input.childSandboxCeiling ?? "full-access")
				: undefined;
		const resolvedMode: SandboxMode =
			childCeiling !== undefined &&
			modeRank(childCeiling) < modeRank(effectiveMode.value)
				? childCeiling
				: effectiveMode.value;
		const sandboxMode =
			resolvedMode === "full-access" &&
			(input.origin === "startup" || input.origin === "mcp_service")
				? "workspace-write"
				: resolvedMode;
		const backend = runtimeShellBackend(environment, sandboxMode);
		if (!backend) throw new Error("sandbox_unavailable");
		if (sandboxMode !== "full-access" && input.escalation !== "unsandboxed")
			standaloneInstallPaths();
		const currentPolicyVersion = () => shellPolicyVersion(state, root, scope);
		const version = currentPolicyVersion();
		const checkedContext = () => {
			if (
				context() !== snapshot ||
				state.sandboxMode !== configuredMode ||
				!effectiveMode.current()
			)
				throw new Error("approval_expired");
			return snapshot;
		};
		const [policy, resourcePolicy, shellConfig] = await Promise.all([
			child?.policy() ?? shellPolicySnapshot(state, root, version),
			child?.resources() ?? runtimeResourcePolicy(state, root),
			environment.config.source === "runtime-default"
				? resolveShellConfig(root)
				: Promise.resolve(undefined),
		]);
		const runtimeShellSnapshotRequested =
			environment.config.source === "runtime-default" &&
			environment.workspace.process === "runtime" &&
			!adapters.approvalShellSource;
		const shellResolver =
			mode === "execute"
				? runtimeShellSnapshotRequested
					? await ensureRuntimeShellSnapshot(state, {
							shellConfig,
							extraProtectedPaths: resourcePolicy.protectedPaths,
						})
					: state.shellSnapshotResolver
				: state.shellSnapshotResolver;
		if (
			mode === "preflight" &&
			runtimeShellSnapshotRequested &&
			supportsShellSnapshot(state) &&
			!shellResolver?.getEpoch()
		) {
			// Avoid spawning a snapshot probe during preflight and never classify
			// without the manifest that `execute` will enforce.
			return undefined;
		}
		const checkedPolicy = () => {
			if (currentPolicyVersion() !== version)
				throw new Error("approval_expired");
			return policy;
		};
		const protectedPaths = child
			? [...resourcePolicy.protectedPaths, ...(input.childProtectedPaths ?? [])]
			: resourcePolicy.protectedPaths;
		if (
			backend instanceof UserShellBackend &&
			resourcePolicy.hostProtectedPaths.length
		)
			throw new Error("protected_paths_require_shell_isolation");
		checkedContext();
		checkedPolicy();
		if (signal.aborted) throw new Error("approval_expired");
		if (
			(input.origin === "child_agent" ||
				(input.origin === "parent_agent" && input.owner !== undefined)) &&
			state.sessionId !== input.owner
		)
			throw new Error("owner_mismatch");
		const store =
			environment.sourcePreset === "tui-local" ||
			adapters.approvalLaunchRuleStore
				? runtimeLaunchRules(state)
				: undefined;
		const workspace = realpathSync(root);
		const owner = service
			? "workspace"
			: (input.owner ?? state.sessionId ?? "operator");
		const hostAuthority =
			adapters.approvalShellAuthority ??
			(environment.sourcePreset === "tui-local"
				? {
						...defaultShellAuthority,
						extraWriteCeiling: [path.parse(workspace).root],
						networkEgressCeiling: [NETWORK_CEILING_ANY],
					}
				: defaultShellAuthority);
		const authority = {
			...hostAuthority,
			workspaceWrite: configuredWorkspaceWrite(state, sandboxMode),
		};
		const workspaceGrant =
			mode === "execute" &&
			sandboxMode === "workspace-write" &&
			input.origin !== "child_agent" &&
			input.origin !== "startup" &&
			input.origin !== "mcp_service" &&
			authority.workspaceWrite === "confirm"
				? runtimeWorkspaceGrant(state, workspace, owner)
				: undefined;
		const localAutoReview =
			environment.sourcePreset === "tui-local" &&
			!service &&
			!adapters.approvalReviewer &&
			state.activeRunId !== null &&
			(!input.runId || input.runId === state.activeRunId)
				? runtimeLocalAutoReview(state)
				: undefined;
		const authorizer = createShellAuthorizer({
			root,
			backend,
			escalationBackend: supportsRuntimeShellEscalation(
				environment,
				service,
				resourcePolicy.hostProtectedPaths,
			)
				? new UserShellBackend()
				: undefined,
			sandboxMode,
			shellPath: adapters.shellPath,
			shellEnvPolicy: shellConfig?.env,
			shellNetworkPolicy: shellConfig?.network,
			shellEpoch: shellResolver?.getEpoch(),
			allowSharedGitObjects:
				!child?.isolated &&
				effectiveMode.value === "workspace-write" &&
				environment.sourcePreset === "tui-local" &&
				!adapters.shellProtectionBackend &&
				backend instanceof MacSeatbeltBackend,
			allowGitWrites:
				!child?.isolated &&
				sandboxMode === "workspace-write" &&
				environment.sourcePreset === "tui-local" &&
				!adapters.shellProtectionBackend &&
				!(backend instanceof UserShellBackend) &&
				backend.supportsAbsentPathDenial === true,
			allowsAdditionalWrite:
				environment.sourcePreset === "tui-local"
					? (protection, additional) =>
							protectsAdditionalWritePaths(additional, [
								...localShellInstallPaths(),
								...helperAdditionalWritePaths(protection),
								...(backend instanceof MacSeatbeltBackend ||
								backend instanceof LinuxMxcBackend
									? mxcAdditionalWriteLauncherPaths(protection)
									: []),
							])
					: undefined,
			requireAnalysis: adapters.approvalRequireAnalysis,
			resolveSource: adapters.approvalShellSource,
			autoReviewEnabled: localAutoReview
				? () => localAutoReview.isEnabled(workspace)
				: undefined,
			confinedLaunchRevision:
				localAutoReview && owner === state.sessionId
					? () => localAutoReview.confinedLaunchRevision(workspace)
					: undefined,
			confinedLaunchUnavailable:
				localAutoReview && owner === state.sessionId
					? () => localAutoReview.confinedLaunchUnavailable(workspace)
					: undefined,
			fullAccessAutoAllow: effectiveMode.value === "full-access" && !service,
			extraProtectedPaths:
				sandboxMode === "full-access"
					? resourcePolicy.hostProtectedPaths
					: protectedPaths,
			extraReadOnlyPaths: resourcePolicy.readOnlyPaths,
			extraReviewPrivatePaths: [
				...protectedPaths,
				...resourcePolicy.readOnlyPaths,
			],
			authority:
				!service &&
				hasWorkspaceWriteGrant(state, workspace) &&
				authority.workspaceWrite !== "forbid"
					? { ...authority, workspaceWrite: "granted" }
					: authority,
			hostWorkspaceWrite: hostAuthority.workspaceWrite,
			launchRules: store,
			proposeLaunchRule:
				mode === "execute" &&
				environment.sourcePreset === "tui-local" &&
				state.uiCapabilities?.supports_structured_approval &&
				!adapters.approvalService &&
				!adapters.approvalReviewer
					? (request, words, signal) =>
							runtimeLocalAutoReview(state).proposeLaunchRule(
								request,
								words,
								signal,
							)
					: undefined,
			dispatcher:
				mode === "execute" ? runtimeApprovalDispatcher(state) : undefined,
			policy: checkedPolicy,
			context: checkedContext,
		});
		return {
			authorizer,
			resolvedInput: {
				...input,
				cwd: boundCwd?.resolved ?? input.cwd,
				receiptScope,
				owner,
				grantWorkspaceForSession: workspaceGrant,
				signal,
				runId: service
					? undefined
					: (input.runId ?? state.activeRunId ?? undefined),
			},
		};
	};

	const authorize = async <T>(
		input: ShellApprovalInput,
		execute: (
			admission: Parameters<Parameters<ShellAuthorizer>[1]>[0],
		) => T | Promise<T>,
	): Promise<T> => {
		const prepared = await prepare(input, "execute");
		if (!prepared) throw new Error("sandbox_unavailable");
		return prepared.authorizer(prepared.resolvedInput, execute);
	};

	const classifyConcurrency = async (
		input: ShellConcurrencyInput,
	): Promise<ToolCallConcurrency> => {
		if (
			input.signal?.aborted ||
			input.detachedWait === true ||
			(input.stdin ?? "closed") !== "closed" ||
			input.pty === true ||
			input.escalation !== undefined ||
			(input.additionalWriteRoots?.length ?? 0) > 0 ||
			(input.networkAllowDomains?.length ?? 0) > 0 ||
			input.mcpServiceEnvironment !== undefined
		) {
			return "exclusive";
		}
		try {
			const prepared = await prepare(input, "preflight");
			if (!prepared?.authorizer.classifyConcurrency) return "exclusive";
			return await prepared.authorizer.classifyConcurrency(
				prepared.resolvedInput,
			);
		} catch {
			// Preflight errors fail closed to exclusive serial execution.
			return "exclusive";
		}
	};

	return Object.assign(authorize, { classifyConcurrency });
};
