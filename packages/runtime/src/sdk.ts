export { parseSandboxMode } from "@codelia/shared-types";
export type { AttachmentStore, StoredAttachment } from "@codelia/storage";
export {
	type AcpServer,
	type AcpServerOptions,
	createAcpServer,
	startAcpServer,
} from "./acp";
export type { AttachmentUploadPolicy } from "./attachments/service";
export { type ResolvedWorktreeConfig, resolveWorktreeConfig } from "./config";
export {
	type CredentialProvider,
	type EffectiveRuntimeEnvironment,
	type RuntimeConfigProvider,
	type RuntimeEnvironmentContract,
	type RuntimeEnvironmentInput,
	type RuntimeEnvironmentPreset,
	type RuntimeEventSink,
	type RuntimeHostAdapters,
	type RuntimeLifetime,
	type RuntimeOptions,
	type RuntimeStores,
	resolveRuntimeEnvironment,
	type SystemPromptProvider,
	type ToolProvider,
} from "./environment";
export {
	fetchDiscoveredOAuthConfig,
	mcpEntryMatchesServer,
	resolveMcpServerBinding,
} from "./mcp/oauth-helpers";
export { createLocalMcpStdioProbeClient } from "./mcp/protected-stdio";
export {
	type BrokeredMutation,
	type BrokeredMutationAdapter,
	type BrokeredMutationOutcome,
	runBrokeredMutation,
} from "./permissions/brokered-mutation";
export type {
	ApprovalAudit,
	ApprovalService,
	Confirmation,
	ReviewAdapter,
} from "./permissions/dispatch";
export { LaunchRuleStore } from "./permissions/launch-rules";
export type { PublicApprovalReviewerOptions } from "./permissions/public-reviewer";
export { createPublicApprovalReviewer } from "./permissions/reviewer-models";
export {
	runRuntimeWorktreeSetup,
	supportsRuntimeShellEscalation,
} from "./permissions/runtime-approval";
export type { ShellInvocation } from "./permissions/shell-analysis";
export type { ShellAuthority } from "./permissions/shell-approval";
export {
	createLinuxMxcShellBackend,
	createMacMxcShellBackend,
	type ProtectedShellBackend,
	type ShellProtection,
} from "./permissions/shell-backend";
export type { ToolAuthority, ToolEffect } from "./permissions/tool-approval";
export type { RpcTransport } from "./rpc/connection";
export { startRuntime } from "./runtime";
export { readStartupEnvelopeFromStream } from "./startup-envelope";
/** @internal CLI entry point for the private FD 3 subagent bootstrap. */
export { runSubagentChild } from "./subagents/child-main";
export type {
	SubagentChannel,
	SubagentExecutorFactory,
	SubagentLaunchInput,
} from "./subagents/contracts";
export type { PreparedTaskExecution } from "./tasks/prepared";
export type { CreateInput as WorktreeCreateInput } from "./worktree/create";
export {
	findVerifiedManagedCheckoutRoot,
	inspectWorktreeLinkage,
	isManagedWorktreePath,
	type WorktreeLinkage,
} from "./worktree/identity";
export { copyWorktreeIncludes } from "./worktree/includes";
export { WorktreeError, WorktreeService } from "./worktree/service";
export { repositorySessionMatcher } from "./worktree/session-roots";
export type { WorktreeMetadata } from "./worktree/state";
export {
	readWorktreeHead,
	resolveWorktreeRepo,
	type WorktreeCheckout,
} from "./worktree/topology";
